/** auto-resume · state 模块（自 index.js 拆出；导出面保持不变以兼容 test.mjs） */
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'

export const LOG_PREFIX = '[auto-resume]'

/** dsh 的 ctx.logger.info 不进 journal，所以直写 stdout/stderr，和同机其他插件一致。 */
export function say(message) {
  console.log(`${LOG_PREFIX} ${message}`)
}

export function complain(message) {
  console.warn(`${LOG_PREFIX} ${message}`)
}
export const DEFAULTS = {
  enabled: true,
  /** 便条目录；空串表示 ~/.dsh/auto-resume.d。 */
  stateDir: '',
  /** 重启后等多久再唤醒第一张。等太久主人已经在用机器了，等太短服务还没起来。 */
  delaySeconds: 30,
  /** 两张便条之间的间隔：串行唤醒，别让几个会话同时抢 CPU。 */
  wakeGapSeconds: 10,
  /** 单次启动最多唤醒几张。J1900 8G，同时起三个 agent 已经到顶了。 */
  maxWake: 3,
  /** 便条超过这个分钟数就作废，避免几天后突然诈尸。 */
  staleMinutes: 240,
  /** resolveAgent 失败时的重试次数。 */
  maxAttempts: 2,
  /** 重试间隔（毫秒）。 */
  retryDelayMs: 15000,
  /** 唤醒锁的存活时间：超过这个分钟数视为上个进程崩了留下的死锁。 */
  lockMinutes: 10,
  /** 允许 auto_resume 与面板直接排一次延迟重启（主人要的「一条消息就重启」）。 */
  allowScheduleRestart: true,
  /** 排重启时 systemd-run 的 --on-active 秒数：留给主人拦一下的窗口。 */
  restartDelaySeconds: 45,
  /** transient unit 名前缀，便于一次性列出与取消。 */
  restartUnitPrefix: 'dsh-restart-auto',
  /**
   * 自定义重启命令；`{seconds}` / `{unit}` / `{service}` 会被替换。
   * 空串用内置默认：sudo -n systemd-run --on-active={seconds} --unit={unit} --collect /bin/systemctl restart {service}
   */
  restartCommand: '',
  /** dsh 的 systemd 单元名。 */
  serviceUnit: 'dsh.service',
  /**
   * 有别的会话正在跑的时候怎么办：
   * block = 直接拒绝并点名谁在忙；wait = 等到都空了再排；off = 不检查。
   */
  restartGuard: 'wait',
  /** wait 模式下多久探一次忙。 */
  waitPollSeconds: 10,
  /** wait 模式最多等多少分钟，超时就放弃（不会突然在半夜重启）。 */
  waitMaxMinutes: 60,
  /** 每次排/撤/等待都往 audit.log 记一行，事后能查是谁什么时候动的。 */
  auditLog: true,
  /** 上一次重启之后多少分钟内不许再排，免得两个会话把 dsh 反复重启。 */
  minRestartMinutes: 10,
  /** 同一个会话在这段时间内不许排第二个重启（force 可绕），防止它自己反复重启。 */
  sameSessionRestartMinutes: 15,
  /** 硬拦「绕过插件直接重启 dsh」的 shell 命令，逼模型走 auto_resume。 */
  interceptRestart: true,
  /**
   * 唤醒成功后是否续条。默认关：便条是一次性的，唤过一次就收工，
   * 免得已经聊完的会话在每次重启时被反复 resolveAgent 拉回内存。
   */
  rearmAfterWake: false,
  /** 同一张便条最多能被唤醒几次，防止旧会话被无限拉活。 */
  maxWakePerNote: 5,
}

/** 这些键必须是字符串，剩下的数字键走数值校验。 */
export const STRING_KEYS = new Set(['stateDir', 'restartCommand', 'restartUnitPrefix', 'serviceUnit'])
/** 这些键必须是布尔。 */
export const BOOLEAN_KEYS = new Set(['enabled', 'allowScheduleRestart', 'auditLog', 'interceptRestart', 'rearmAfterWake'])
/** 枚举键：只接受列出的值。 */
export const ENUM_KEYS = new Map([['restartGuard', ['block', 'wait', 'off']]])

/** 唤醒消息的默认检查项：重启后第一轮先确认这几件事，再谈干活。 */
export const DEFAULT_CHECKS = [
  'dsh.service 现在是 active 吗（systemctl is-active dsh.service）',
  '你想验证的那个插件/服务是不是真的挂上了（启动日志里有没有 did not activate）',
  '重启前正在跑的那个任务，现在到哪一步了',
]

export const LOCK_NAME = '.wake.lock'
export const LEGACY_NAME = 'auto-resume.json'

let counter = 0
export const makeId = () => `auto-resume-${Date.now().toString(36)}-${(counter += 1).toString(36)}`

/**
 * 合并用户配置与默认值，并做最基本的类型校验。
 * @param input 插件配置对象（可能为空）
 * @returns 完整配置
 */
export function normalizeConfig(input) {
  const cfg = { ...DEFAULTS }
  if (input == null || typeof input !== 'object') return cfg
  for (const [key, value] of Object.entries(input)) {
    if (!(key in DEFAULTS)) continue
    if (STRING_KEYS.has(key)) {
      if (typeof value === 'string') cfg[key] = value
      continue
    }
    if (BOOLEAN_KEYS.has(key)) {
      if (typeof value === 'boolean') cfg[key] = value
      continue
    }
    if (ENUM_KEYS.has(key)) {
      const allowed = ENUM_KEYS.get(key)
      if (typeof value === 'string' && allowed.includes(value)) cfg[key] = value
      continue
    }
    if (typeof value === 'number' && Number.isFinite(value) && value >= 0) cfg[key] = value
  }
  return cfg
}

/** 便条目录的默认落点。 */
export function defaultStateDir() {
  return join(homedir(), '.dsh', 'auto-resume.d')
}

/** 旧版单便条文件的位置，只用于迁移。 */
export function defaultLegacyPath() {
  return join(homedir(), '.dsh', LEGACY_NAME)
}

/** 便条文件路径（单张）。sessionId 里的非法字符换成下划线。 */
export function stateFile(stateDir, sessionId) {
  const safe = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_')
  return join(stateDir, `${safe}.json`)
}

/**
 * 「这个会话排过哪次重启」的记账文件。systemd 的 list-units 只能看到 unit 名，
 * 看不到到点时间，所以把 at/seconds 自己存一份，页面刷新后倒计时还能接着走。
 * @param stateDir 便条目录
 * @param sessionId 会话 id
 */
export function restartMarkFile(stateDir, sessionId) {
  const safe = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_')
  return join(stateDir, `${safe}.restart.json`)
}

/** 「排了重启要在等空闲」的记账文件；重启后读它把等待接着挂回去。 */
export function waitFile(stateDir, sessionId) {
  const safe = String(sessionId).replace(/[^A-Za-z0-9._-]/g, '_')
  return join(stateDir, `${safe}.wait.json`)
}

/** 审计日志：一行一个 JSON，谁在什么时候排了/撤了/等了多久。 */
export function auditFile(stateDir) {
  return join(stateDir, 'audit.log')
}

/**
 * 往审计日志追加一行。失败一律吞掉——记账不能反过来影响重启本身。
 * @param stateDir 便条目录
 * @param entry { action, sessionId, result, detail }
 */
/**
 * 本地时区的 ISO 时间（带偏移）：`2026-12-02T11:05:00.123+08:00`。
 * 比直接 toISOString() 的 UTC 好读——日志里不会和本地时间差 8 小时，
 * 又能被 Date.parse 正常解析，排序、算 age 都不受影响。
 */
export function localIso(date = new Date()) {
  const pad = n => String(n).padStart(2, '0')
  const offset = -date.getTimezoneOffset()
  const sign = offset >= 0 ? '+' : '-'
  const abs = Math.abs(offset)
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())}`
    + `T${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`
    + `.${String(date.getMilliseconds()).padStart(3, '0')}`
    + `${sign}${pad(Math.floor(abs / 60))}:${pad(abs % 60)}`
}

export function appendAudit(stateDir, entry) {
  if (typeof stateDir !== 'string' || stateDir === '') return
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    const line = JSON.stringify({ ts: localIso(), ...entry })
    const file = auditFile(stateDir)
    // 审计只留最近一段：超过 512KB 就截到最近 400 行，免得天长日久撑爆磁盘。
    try {
      const info = statSync(file)
      if (info.size > 512 * 1024) {
        const kept = readFileSync(file, 'utf8').split('\n').slice(-400).join('\n')
        writeFileSync(file, kept.endsWith('\n') ? kept : `${kept}\n`, { encoding: 'utf8', mode: 0o600 })
      }
    } catch {
      // 文件还不存在就算了。
    }
    writeFileSync(file, `${line}\n`, { flag: 'a', mode: 0o600 })
  } catch {
    // 写不进去就算了。
  }
}

/** 读最近若干行审计，页面用来显示"上次是谁排的"。 */
export function readAudit(stateDir, limit = 20) {
  if (typeof stateDir !== 'string' || stateDir === '') return []
  let text = ''
  try {
    text = readFileSync(auditFile(stateDir), 'utf8')
  } catch {
    return []
  }
  const lines = text.split('\n').filter(line => line.trim() !== '')
  return lines.slice(-limit).map(line => {
    try {
      return JSON.parse(line)
    } catch {
      return null
    }
  }).filter(entry => entry !== null)
}

/** 读全部等待记账。 */
export function readWaits(stateDir) {
  let names = []
  try {
    names = readdirSync(stateDir)
  } catch {
    return []
  }
  const out = []
  for (const name of names) {
    if (!name.endsWith('.wait.json')) continue
    try {
      const parsed = JSON.parse(readFileSync(join(stateDir, name), 'utf8'))
      if (parsed !== null && typeof parsed === 'object') out.push(parsed)
    } catch {
      // 坏文件跳过。
    }
  }
  return out
}

/**
 * 读全部重启记账。坏文件直接跳过，绝不让一条烂记录炸掉整个 state 接口。
 * @param stateDir 便条目录
 * @returns [{ sessionId, unit, at, seconds }]
 */
export function readRestartMarks(stateDir) {
  let names = []
  try {
    names = readdirSync(stateDir)
  } catch {
    return []
  }
  const marks = []
  for (const name of names) {
    if (name !== 'restart.json' && !name.endsWith('.restart.json')) continue
    try {
      const parsed = JSON.parse(readFileSync(join(stateDir, name), 'utf8'))
      if (parsed === null || typeof parsed !== 'object') continue
      if (typeof parsed.sessionId !== 'string' || typeof parsed.unit !== 'string') continue
      if (typeof parsed.at !== 'string') continue
      marks.push({
        ...(typeof parsed.id === 'string' ? { id: parsed.id } : {}),
        sessionId: parsed.sessionId,
        unit: parsed.unit,
        at: parsed.at,
        scheduledAt: typeof parsed.scheduledAt === 'string' ? parsed.scheduledAt : '',
        seconds: typeof parsed.seconds === 'number' ? parsed.seconds : 0,
      })
    } catch {
      // 坏文件就当没有。
    }
  }
  return marks
}

/**
 * 读便条。文件不存在、坏掉、结构不对都当作「没有便条」，绝不抛错——
 * 插件启动期抛异常会让整条 bundle 挂不上。
 * @param statePath 便条路径
 * @returns 便条对象或 undefined
 */
export function readState(statePath) {
  try {
    if (!existsSync(statePath)) return undefined
    const parsed = JSON.parse(readFileSync(statePath, 'utf8'))
    if (parsed == null || typeof parsed !== 'object') return undefined
    if (typeof parsed.sessionId !== 'string' || parsed.sessionId.length === 0) return undefined
    return {
      sessionId: parsed.sessionId,
      note: typeof parsed.note === 'string' ? parsed.note : '',
      checks: Array.isArray(parsed.checks) ? parsed.checks.filter(c => typeof c === 'string') : [],
      cwd: typeof parsed.cwd === 'string' ? parsed.cwd : undefined,
      armedAt: typeof parsed.armedAt === 'string' ? parsed.armedAt : new Date(0).toISOString(),
      resumedAt: typeof parsed.resumedAt === 'string' ? parsed.resumedAt : undefined,
      wakeCount: Number.isInteger(parsed.wakeCount) ? parsed.wakeCount : 0,
      attempts: Number.isInteger(parsed.attempts) ? parsed.attempts : 0,
      lastError: typeof parsed.lastError === 'string' ? parsed.lastError : undefined,
      skipped: typeof parsed.skipped === 'string' ? parsed.skipped : undefined,
    }
  } catch {
    return undefined
  }
}

/**
 * 原子写便条：先写临时文件再 rename，避免重启正好落在半截 JSON 上。
 * @param statePath 便条路径
 * @param state 便条内容
 */
export function writeState(statePath, state) {
  // 0700 / 0600：便条里可能写着路径、待办甚至片段凭据，同机别的用户不该看见。
  mkdirSync(dirname(statePath), { recursive: true, mode: 0o700 })
  const tmp = `${statePath}.tmp-${process.pid}`
  writeFileSync(tmp, `${JSON.stringify(state, null, 2)}\n`, { encoding: 'utf8', mode: 0o600 })
  renameSync(tmp, statePath)
}

/**
 * 写一张便条到目录里。同一个会话重复 arm 只会覆盖自己那张。
 * @param stateDir 便条目录
 * @param state 便条内容
 * @returns 写到的文件路径
 */
export function writeStateTo(stateDir, state) {
  const file = stateFile(stateDir, state.sessionId)
  writeState(file, state)
  return file
}

/**
 * 列出目录里所有便条，按 armedAt 从早到晚排序（最早的最急着唤醒）。
 * 坏文件直接跳过，不影响其它便条。
 * @param stateDir 便条目录
 * @returns 便条数组
 */
export function listStates(stateDir) {
  let names
  try {
    names = readdirSync(stateDir)
  } catch {
    return []
  }
  const states = []
  for (const entry of names) {
    if (!entry.endsWith('.json')) continue
    if (entry.startsWith('.')) continue
    if (entry.endsWith('.restart.json')) continue
    if (entry === 'restart.json') continue
    const state = readState(join(stateDir, entry))
    if (state !== undefined) states.push({ ...state, file: join(stateDir, entry) })
  }
  states.sort((a, b) => Date.parse(a.armedAt) - Date.parse(b.armedAt))
  return states
}

/**
 * 把旧版单便条文件搬进目录，搬完把旧文件改名成 .migrated 留档（不删）。
 * @param stateDir 便条目录
 * @param legacyPath 旧文件路径
 * @returns 迁移后的会话 id，没迁移则 undefined
 */
export function migrateLegacy(stateDir, legacyPath = defaultLegacyPath()) {
  const legacy = readState(legacyPath)
  if (legacy === undefined) return undefined
  try {
    const target = stateFile(stateDir, legacy.sessionId)
    if (!existsSync(target)) writeStateTo(stateDir, legacy)
    renameSync(legacyPath, `${legacyPath}.migrated`)
    return legacy.sessionId
  } catch {
    return undefined
  }
}

/**
 * 判断一张便条现在该不该唤醒。
 * @param state 便条
 * @param cfg 配置
 * @param now 当前时间戳（测试注入用）
 * @returns `{ resume: true }` 或 `{ resume: false, reason }`
 */
export function shouldResume(state, cfg, now = Date.now()) {
  if (state === undefined) return { resume: false, reason: 'no-state' }
  // 撤销优先：disarm 过的便条哪怕唤醒过、续条还允许，也不许再叫醒。
  // （曾经把这段放在 resumedAt 之后，结果 rearm 分支直接返回 resume:true，
  //  skipped 永远看不到 —— 主人撤了便条还是被叫醒第 4 次。）
  if (state.skipped !== undefined) return { resume: false, reason: 'skipped' }
  if (state.resumedAt !== undefined) {
    // 便条默认是一次性的：唤醒过就收工。rearmAfterWake 打开后改成"续着守"，
    // 但最多守 maxWakePerNote 次，避免几周前的会话被反复拉活。
    if (cfg.rearmAfterWake !== true) return { resume: false, reason: 'already-resumed' }
    const wakes = Number.isInteger(state.wakeCount) && state.wakeCount > 0 ? state.wakeCount : 1
    if (wakes >= cfg.maxWakePerNote) return { resume: false, reason: 'max-wakes' }
    const lastWake = Date.parse(state.resumedAt)
    if (!Number.isFinite(lastWake)) return { resume: false, reason: 'bad-resumed-at' }
    if (now - lastWake > cfg.staleMinutes * 60_000) return { resume: false, reason: 'stale' }
    return { resume: true, reason: 'rearmed' }
  }
  const armedAt = Date.parse(state.armedAt)
  if (!Number.isFinite(armedAt)) return { resume: false, reason: 'bad-armed-at' }
  const ageMs = now - armedAt
  if (ageMs > cfg.staleMinutes * 60_000) return { resume: false, reason: 'stale' }
  return { resume: true, reason: 'fresh' }
}

/**
 * 会话是不是已经活着。重启后正常情况下都是冷的；如果它已经在了，
 * 说明主人自己打开过了，别去打扰。
 * @param ctx 宿主上下文
 * @param sessionId 会话 id
 * @returns 是否已活跃
 */
export function serviceOf(ctx, name) {
  // Cordis 的 ctx 是 Proxy：访问没 inject 过的服务会直接抛
  // `cannot get property "agents" without inject`，所以这里必须自己吞掉。
  let own
  try {
    own = ctx?.[name]
  } catch {
    own = undefined
  }
  if (own !== undefined) return own
  let direct
  try {
    direct = ctx.get?.(name)
  } catch {
    direct = undefined
  }
  if (direct !== undefined) return direct
  if (typeof ctx.inject !== 'function') return undefined
  let found
  try {
    ctx.inject([name], scoped => {
      found = scoped.get?.(name) ?? scoped[name]
    })
  } catch {
    return undefined
  }
  return found
}

export function snapshot(stateDir, cfg) {
  const now = Date.now()
  const entries = listStates(stateDir).map(state => {
    const armedAt = Date.parse(state.armedAt)
    const alive = Number.isFinite(armedAt)
    const expiresAt = alive ? new Date(armedAt + cfg.staleMinutes * 60_000).toISOString() : undefined
    let status = 'armed'
    if (state.resumedAt !== undefined) status = 'resumed'
    else if (state.skipped !== undefined) status = `skipped:${state.skipped}`
    else if (alive && now - armedAt > cfg.staleMinutes * 60_000) status = 'expired'
    return {
      sessionId: state.sessionId,
      note: state.note,
      checks: state.checks,
      status,
      armedAt: state.armedAt,
      expiresAt,
      resumedAt: state.resumedAt,
      skipped: state.skipped,
      attempts: state.attempts,
      lastError: state.lastError,
      cwd: state.cwd,
    }
  })
  return {
    entries,
    config: {
      maxWake: cfg.maxWake,
      staleMinutes: cfg.staleMinutes,
      wakeGapSeconds: cfg.wakeGapSeconds,
      delaySeconds: cfg.delaySeconds,
      allowScheduleRestart: cfg.allowScheduleRestart,
      restartDelaySeconds: cfg.restartDelaySeconds,
      waitPollSeconds: cfg.waitPollSeconds,
      restartUnitPrefix: cfg.restartUnitPrefix,
      serviceUnit: cfg.serviceUnit,
    },
  }
}

/**
 * 撤销某张便条。供 Web 界面直接点按钮用，不用让模型代劳。
 * @param stateDir 便条目录
 * @param sessionId 会话 id
 * @returns 是否真的改了一张
 */
export function disarmBySession(stateDir, sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') return false
  const file = stateFile(stateDir, sessionId)
  const state = readState(file)
  if (state === undefined) return false
  writeState(file, { ...state, skipped: 'disarmed' })
  return true
}

/* ─────────────────────────── 延迟重启 ─────────────────────────── */

/**
 * 会话对应的 transient unit 名。systemd unit 名只允许 [A-Za-z0-9:_.\-]，
 * 所以把会话 id 里其它字符全去掉，只留末 10 位够区分就行。
 * @param prefix 配置里的前缀
 * @param sessionId 会话 id
 */
