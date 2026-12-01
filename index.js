/**
 * auto-resume —— dsh 重启之后，自己把上一次的会话叫醒，按记下的计划继续干。
 *
 * 解决的问题：dsh 一重启，所有会话的进程内状态全没了；agent 是懒加载的，
 * 冷会话只能被「投递」激活（dsh-schedule 的注释原话：target Session activation
 * is a delivery operation）。所以重启后没人说话，会话就一直躺着。
 *
 * 这个插件**不重启、不排重启、不碰 systemctl**。它只在「进程启动」这一刻动作：
 *
 *   1. 工具 `auto_resume` 让模型在重启前写一张便条（每个会话一张，各自一个文件）。
 *   2. apply 时（= 每次进程启动）扫便条目录，按 armedAt 从早到晚**串行**唤醒，
 *      两张之间隔 wakeGapSeconds，避免几个会话同时起把 J1900 顶爆。
 *   3. 唤醒走 sessionController.resolveAgent(sessionId) —— 和宿主自己投递定时
 *      任务同一条路，preset、工具、cwd 都会还原，不会拉出没工具的裸壳。
 *   4. agent.followup() 投递唤醒消息，再 ctx.sessions.flush() 确认落盘。
 *
 * 稳定性设计（多会话并存时最怕的四件事）：
 *   - 互相覆盖     → 每个会话一个文件，arm 只写自己那张。
 *   - 同时唤醒     → 串行 + wakeGapSeconds 间隔。
 *   - 一次性起太多 → maxWake 上限，超出的标 capacity 跳过，下次启动再说。
 *   - 重复唤醒     → 唤醒成功立即写 resumedAt；再加 .wake.lock 防两个进程同时跑。
 *   - 打扰已活跃的 → ctx.agents.get(sid) 已存在说明主人已经打开了，跳过。
 */

import { execFile } from 'node:child_process'
import { existsSync, mkdirSync, readFileSync, readdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { homedir } from 'node:os'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

const LOG_PREFIX = '[auto-resume]'

/** dsh 的 ctx.logger.info 不进 journal，所以直写 stdout/stderr，和同机其他插件一致。 */
function say(message) {
  console.log(`${LOG_PREFIX} ${message}`)
}

function complain(message) {
  console.warn(`${LOG_PREFIX} ${message}`)
}

export const name = 'auto-resume'

// 只声明 tools。别写成 { required, optional } 对象：这个版本的 Cordis 把对象的
// 键当成服务名（会 pending 在 "waiting for services: required, optional"，插件
// 直接不激活）。agents / terminals / workingDirectory / sessions / sessionController
// 一律运行时用 serviceOf() 取——那里第一层直挂访问被 try 包住，最后用 ctx.inject()
// 临时注入，取不到就降级，不会拖累整个插件加载。
export const inject = ['tools']

const DEFAULTS = {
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
  /** 唤醒成功后自动续条：不然便条是一次性的，下一次重启就不认它了。 */
  rearmAfterWake: true,
  /** 同一张便条最多能被唤醒几次，防止旧会话被无限拉活。 */
  maxWakePerNote: 5,
}

/** 这些键必须是字符串，剩下的数字键走数值校验。 */
const STRING_KEYS = new Set(['stateDir', 'restartCommand', 'restartUnitPrefix', 'serviceUnit'])
/** 这些键必须是布尔。 */
const BOOLEAN_KEYS = new Set(['enabled', 'allowScheduleRestart', 'auditLog', 'interceptRestart', 'rearmAfterWake'])
/** 枚举键：只接受列出的值。 */
const ENUM_KEYS = new Map([['restartGuard', ['block', 'wait', 'off']]])

/** 唤醒消息的默认检查项：重启后第一轮先确认这几件事，再谈干活。 */
const DEFAULT_CHECKS = [
  'dsh.service 现在是 active 吗（systemctl is-active dsh.service）',
  '你想验证的那个插件/服务是不是真的挂上了（启动日志里有没有 did not activate）',
  '重启前正在跑的那个任务，现在到哪一步了',
]

const LOCK_NAME = '.wake.lock'
const LEGACY_NAME = 'auto-resume.json'

let counter = 0
const makeId = () => `auto-resume-${Date.now().toString(36)}-${(counter += 1).toString(36)}`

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
export function appendAudit(stateDir, entry) {
  if (typeof stateDir !== 'string' || stateDir === '') return
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    const line = JSON.stringify({ ts: new Date().toISOString(), ...entry })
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
export function isSessionActive(ctx, sessionId) {
  try {
    const agents = typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents
    if (agents == null || typeof agents.get !== 'function') return false
    return agents.get(sessionId) !== undefined
  } catch {
    return false
  }
}

/**
 * 抢唤醒锁。两个进程（例如 web 与 headless 同时起来）都想唤醒时，
 * 只有拿到锁的那个动手，另一个直接退出。
 * @param stateDir 便条目录
 * @param cfg 配置
 * @returns 释放函数，或者 undefined 表示锁在别人手里
 */
export function acquireWakeLock(stateDir, cfg) {
  const lockPath = join(stateDir, LOCK_NAME)
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    if (existsSync(lockPath)) {
      // mtime 可能比 Date.now() 略大几毫秒（文件系统时间戳精度），差值为负时
      // 必须夹到 0，否则 lockMinutes=0 的"立刻过期"会被判成"锁还活着"。
      const age = Math.max(0, Date.now() - statSync(lockPath).mtimeMs)
      if (age < cfg.lockMinutes * 60_000) return undefined
    }
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { encoding: 'utf8', mode: 0o600 })
    return () => {
      try {
        rmSync(lockPath, { force: true })
      } catch {
        /* 锁文件删不掉不影响下次启动：它是按 mtime 过期的 */
      }
    }
  } catch {
    // 目录不可写就别拦着自己：宁可冒险唤醒，也不要静默不干活。
    return () => {}
  }
}

/**
 * 拼唤醒消息。要点：明确告诉模型「这是自动唤醒，不是主人发了新任务」，
 * 并把便条里的计划和检查项原样带上，省得它自己猜。
 * @param state 便条
 * @returns 消息正文
 */
export function buildWakeText(state) {
  const checks = state.checks.length > 0 ? state.checks : DEFAULT_CHECKS
  // 便条可以续着守（rearmAfterWake），但从第二次起，note 里躺的是「上一次重启之前」
  // 的计划，早就过期了。这时候必须说清楚：这是值守唤醒，该做什么去看最近的消息。
  const wakes = Number.isInteger(state.wakeCount) ? state.wakeCount : 0
  const relay = wakes >= 1
  const head = relay
    ? `[auto-resume] dsh 刚刚重启过，这条是值守唤醒（这张便条第 ${wakes + 1} 次叫你），不是主人新发的指令。`
    : '[auto-resume] dsh 刚刚重启过，这条消息是插件自动投递的唤醒，不是主人新发的指令。'
  const planLead = relay
    ? '当初留下的计划（已经执行过了，只作参考）：'
    : '重启前留下的计划：'
  const lines = [
    head,
    '',
    planLead,
    state.note.trim() === '' ? '（没写具体计划，按你手上的上下文自己判断）' : state.note.trim(),
    '',
    ...(relay
      ? ['现在该做什么，去看本会话最后一条主人消息，从那里接着做；那张旧计划别照着再跑一遍。', '']
      : []),
    '先按这个顺序自查，把结果说给主人听：',
    ...checks.map((check, index) => `${index + 1}. ${check}`),
    '',
    '自查完直接接着干，别再问主人「要我继续吗」。确实查不到的就直说查不到。',
  ]
  return lines.join('\n')
}

/**
 * 造一条可以被 agent.inbox 接受的用户消息。
 * @param text 正文
 * @returns UserMessage
 */
export function wakeMessage(text) {
  return {
    role: 'user',
    id: makeId(),
    content: [{ type: 'text', text }],
    // 必须是 kind:'user'：宿主 Chat 的节点投影（ui-chat conversation-nodes/message.ts）
    // 只对 source.kind === 'user' 画气泡，其余一律归成 context 折叠条
    // （ContextInjectionRow，样式宿主固定，插件改不动）。归成 user 之后才走
    // conversation.user.text 工厂槽，客户端 client.js 的 wake 规则才能接手排卡片。
    // plugin 字段保留真实来源，kind 只是渲染所需。
    source: { kind: 'user', plugin: 'auto-resume', summary: '重启后自动唤醒' },
  }
}

/**
 * 把会话拉活并投递唤醒消息。这条路和宿主自己投递定时任务走的是同一套
 * sessionController.resolveAgent，所以 preset、工具、cwd 都会还原。
 * @param deps 依赖注入：ctx / cfg / logger
 * @param state 便条
 * @returns 投递结果
 */
/** 取服务：先看本 ctx，再走 ctx.inject 拿 web 子上下文里的那一份。 */
function serviceOf(ctx, name) {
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

export async function deliverWake({ ctx, cfg }, state) {
  const controller = serviceOf(ctx, 'sessionController')
  if (controller === undefined) {
    return { ok: false, error: 'this profile has no sessionController' }
  }
  const resolved = await controller.resolveAgent(state.sessionId)
  if (resolved != null && resolved.error !== undefined) {
    return { ok: false, error: String(resolved.error?.message ?? resolved.error) }
  }
  const agent = resolved?.agent
  if (agent === undefined) return { ok: false, error: 'resolveAgent returned no agent' }

  agent.followup(wakeMessage(buildWakeText(state)))
  const sessions = serviceOf(ctx, 'sessions')
  if (sessions !== undefined && typeof sessions.flush === 'function') {
    await sessions.flush(agent.session)
  }
  return { ok: true, agent: agent.session?.id ?? state.sessionId }
}

/**
 * 唤醒一张便条，带重试。成功写 resumedAt，失败写 lastError。
 * @param deps 依赖注入
 * @param state 便条（带 file）
 * @returns 是否成功
 */
export async function wakeOne({ ctx, cfg, logger }, state) {
  let attempts = 0
  let lastError
  while (attempts <= cfg.maxAttempts) {
    attempts += 1
    try {
      const result = await deliverWake({ ctx, cfg }, state)
      if (result.ok) {
        const nowIso = new Date().toISOString()
        writeState(state.file, {
          ...state,
          file: undefined,
          resumedAt: nowIso,
          armedAt: nowIso,
          wakeCount: (Number.isInteger(state.wakeCount) ? state.wakeCount : 0) + 1,
          attempts,
          lastError: undefined,
        })
        say(`已唤醒会话 ${state.sessionId}`)
        return true
      }
      lastError = result.error ?? 'deliverWake failed'
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    complain(`会话 ${state.sessionId} 第 ${attempts} 次唤醒失败：${lastError}`)
    if (attempts > cfg.maxAttempts) break
    await sleep(cfg.retryDelayMs)
  }
  writeState(state.file, { ...state, file: undefined, attempts, lastError })
  return false
}

/** 不 unref 的睡眠：唤醒流程本来就该走完，但设上限免得挂死。 */
function sleep(ms) {
  return new Promise(resolve => {
    setTimeout(resolve, ms)
  })
}

/**
 * 启动时的完整唤醒流程：迁移旧文件 → 延时 → 抢锁 → 按序串行唤醒。
 * 全程不抛错，任何一步失败都只写日志。
 * @param deps 依赖注入
 * @param stateDir 便条目录
 * @param legacyPath 旧单便条文件
 * @returns 取消函数
 */
export function runBootWakes({ ctx, cfg, logger }, stateDir, legacyPath = defaultLegacyPath()) {
  if (!cfg.enabled) return () => {}
  let cancelled = false
  let timer

  const run = async () => {
    say(`启动扫描 ${stateDir}（enabled=${cfg.enabled}, delay=${cfg.delaySeconds}s, maxWake=${cfg.maxWake}）`)
    if (cancelled) {
      say('唤醒流程已被取消（插件重载），跳过本次')
      return
    }
    const migrated = migrateLegacy(stateDir, legacyPath)
    if (migrated !== undefined) say(`已把旧便条迁移到 ${stateDir}`)

    const all = listStates(stateDir)
    say(`读到 ${all.length} 张便条`)
    if (all.length === 0) return

    const fresh = []
    for (const state of all) {
      const decision = shouldResume(state, cfg)
      if (decision.resume) {
        fresh.push(state)
        continue
      }
      if (decision.reason === 'stale') {
        writeState(state.file, { ...state, file: undefined, skipped: 'stale' })
        say(`便条已过期（${state.armedAt}），跳过唤醒`)
      }
    }
    if (fresh.length === 0) {
      say('没有待唤醒的便条（已唤醒/已跳过/已过期）')
      return
    }

    const release = acquireWakeLock(stateDir, cfg)
    if (release === undefined) {
      say('另一个进程正在唤醒，本次跳过')
      return
    }

    try {
      const queue = fresh.slice(0, cfg.maxWake)
      for (const state of fresh.slice(cfg.maxWake)) {
        writeState(state.file, { ...state, file: undefined, skipped: 'capacity' })
        say(`超过单次上限 ${cfg.maxWake}，会话 ${state.sessionId} 留到下次启动`)
      }

      const headDelay = (typeof queue[0]?.delaySeconds === 'number' ? queue[0].delaySeconds : cfg.delaySeconds)
      say(`等待 ${headDelay}s 后开始唤醒 ${queue.length} 个会话`)
      await sleep(headDelay * 1000)
      for (let index = 0; index < queue.length; index += 1) {
        if (cancelled) break
        const state = queue[index]
        if (index > 0) await sleep(cfg.wakeGapSeconds * 1000)
        if (cancelled) break
        // 会话在内存里也照样投递：活着的会话不会自己读便条，
        // 之前在这里写 skipped:'already-active' 就跳过了，主人重启后先点开页面
        // 就永远等不到唤醒（14:59 / 15:10 / 15:15 三次都是这样被吞掉的）。
        const alive = isSessionActive(ctx, state.sessionId)
        say(`${alive ? '会话已在内存，直接投递' : '会话不在内存，需要拉活'} ${state.sessionId}`)
        await wakeOne({ ctx, cfg, logger }, state)
      }
    } finally {
      release()
    }
  }

  void run().catch(error => {
    complain(`唤醒流程异常：${error instanceof Error ? error.message : String(error)}`)
  })

  return () => {
    cancelled = true
    if (timer !== undefined && typeof clearTimeout === 'function') clearTimeout(timer)
  }
}

/**
 * 单便条版唤醒（保留旧接口，测试与手工调用用）。
 * @param deps 依赖注入
 * @param statePath 便条路径
 * @returns 取消函数
 */
export function armBootResume({ ctx, cfg, logger }, statePath) {
  if (!cfg.enabled) return undefined
  const state = readState(statePath)
  const decision = shouldResume(state, cfg)
  if (!decision.resume) {
    if (decision.reason === 'stale' && state !== undefined) {
      writeState(statePath, { ...state, skipped: 'stale' })
      say(`便条已过期（${state.armedAt}），跳过唤醒`)
    }
    return undefined
  }

  let cancelled = false
  const timer = setTimeout(() => {
    if (cancelled) return
    void wakeOne({ ctx, cfg, logger }, { ...state, file: statePath })
  }, cfg.delaySeconds * 1000)
  if (typeof timer.unref === 'function') timer.unref()
  return () => {
    cancelled = true
    clearTimeout(timer)
  }
}

/**
 * 把便条目录整理成前端能直接渲染的结构。
 * 纯读，不写盘，随时可以被轮询。
 * @param stateDir 便条目录
 * @param cfg 配置
 * @returns 快照
 */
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
export function restartUnitName(prefix, sessionId) {
  const tail = String(sessionId ?? '').replace(/[^A-Za-z0-9]/g, '').slice(-10) || 'session'
  return `${prefix}-${tail}`
}

/**
 * 全局唯一的重启单元名。重启是进程级的，一台机器只能有一次排着的重启，
 * 所以不再按会话各排一个 timer——谁先排谁的，别人看到的就是这一次。
 * @param cfg 配置
 */
export function globalRestartUnit(cfg) {
  return cfg.restartUnitPrefix
}

/** 全局重启记账文件：记着这次是谁排的、什么时候到点。 */
export function globalRestartFile(stateDir) {
  return join(stateDir, 'restart.json')
}

/** 默认执行器：真正起进程；测试会换成桩。 */
async function defaultRun(command, args) {
  const { stdout, stderr } = await execFileAsync(command, args, { timeout: 15_000 })
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }
}

/** 当前执行器。测试会用 setRestartRunner 换成桩，避免真去动 systemd。 */
let activeRunner = defaultRun

/**
 * 换执行器，只给测试用。
 * @param fn (command, args) => Promise<{stdout,stderr}>，传 null 恢复默认
 */
export function setRestartRunner(fn) {
  activeRunner = typeof fn === 'function' ? fn : defaultRun
}

/**
 * 把重启命令模板切成 argv。模板里只可能出现空格分隔的普通参数，
 * 所以按空白切就够；真要带空格路径就用 restartCommand 自己写全。
 * @param cfg 配置
 * @param seconds 延迟秒数
 * @param unit transient unit 名
 */
/**
 * 「多久之前排的」。时间戳解析不出来就当没见过这个文件（返回 Infinity），
 * 比返回 NaN 更安全：NaN 会让所有比较都变成 false，冷却与限流会一起静默失效。
 */
export function ageSince(stamp) {
  const ms = Date.parse(String(stamp ?? ''))
  if (!Number.isFinite(ms)) return Infinity
  return Math.max(0, Date.now() - ms)
}

/**
 * 延迟秒数只接受 1 秒到 2 小时。路由是 HTTP 入口，不能信 body 里的数字：
 * NaN / 负数 / 1e9 都会让 systemd-run 收到一个荒唐的 --on-active。
 */
export function clampSeconds(value, fallback) {
  const floor = 1
  const ceiling = 7200
  const base = Number.isFinite(fallback) && fallback > 0 ? fallback : 45
  if (typeof value !== 'number' || !Number.isFinite(value)) return Math.min(ceiling, Math.max(floor, Math.round(base)))
  return Math.min(ceiling, Math.max(floor, Math.round(value)))
}

export function restartArgv(cfg, seconds, unit) {
  const template = cfg.restartCommand.trim() === ''
    ? 'sudo -n systemd-run --on-active={seconds} --unit={unit} --collect /bin/systemctl restart {service}'
    : cfg.restartCommand
  const filled = template
    .split('{seconds}').join(String(seconds))
    .split('{unit}').join(unit)
    .split('{service}').join(cfg.serviceUnit)
  const parts = filled.split(/\s+/).filter(Boolean)
  if (parts.length === 0) throw new Error('restartCommand 是空的，没法排重启。')
  return { command: parts[0], args: parts.slice(1) }
}

/**
 * 列出当前挂着的重启 timer。用 `list-units --all` 而不是 `list-timers`，
 * 因为后者会按 NEXT 排序并截断，还需要 root 才能看全。
 * @param cfg 配置
 * @param run 执行器
 * @returns [{ unit, active, state, description }]
 */
export async function listRestartUnits(cfg, run = activeRunner) {
  const execute = typeof run === 'function' ? run : activeRunner
  let stdout = ''
  try {
    const result = await execute('systemctl', [
      'list-units', '--all', '--no-legend', '--plain', `${cfg.restartUnitPrefix}-*`,
    ])
    stdout = result.stdout
  } catch {
    return []
  }
  const rows = []
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const fields = trimmed.split(/\s+/)
    const unit = fields[0]
    // systemctl 列出来的是 `dsh-restart-auto.timer` / `.service`，带后缀。
    // 早先这里直接拿整串跟前缀比，结果全局那个 timer 被自己的过滤丢掉，
    // already-scheduled 永远探测不到 → 多个会话能连着排好几次重启。
    const base = String(unit ?? '').replace(/\.(timer|service)$/, '')
    if (base !== cfg.restartUnitPrefix && !base.startsWith(`${cfg.restartUnitPrefix}-`)) continue
    rows.push({
      unit,
      load: fields[1] ?? '',
      active: fields[2] ?? '',
      state: fields[3] ?? '',
      description: fields.slice(4).join(' '),
    })
  }
  return rows
}

/**
 * 排一次延迟重启：`systemd-run --on-active=N` 起个一次性 timer，
 * 到点执行 `systemctl restart dsh.service`。故意留 N 秒（默认 45）给主人反悔，
 * 也给当前这轮回复一点时间落地。
 * @param cfg 配置
 * @param run 执行器
 * @param options { sessionId, seconds }
 */
export async function scheduleRestart(cfg, run, options) {
  const execute = typeof run === 'function' ? run : activeRunner
  const sessionId = options?.sessionId
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new Error('拿不到会话 id，没法排重启。')
  }
  if (cfg.allowScheduleRestart !== true) {
    throw new Error('配置里 allowScheduleRestart 是关的，这个插件不排重启。')
  }
  const seconds = Number.isFinite(options?.seconds) && options.seconds > 0
    ? Math.round(options.seconds)
    : cfg.restartDelaySeconds
  const unit = globalRestartUnit(cfg)

  // 全局只允许一次排着的重启：别的会话已经排了就不再叠第二个。
  const existing = await listRestartUnits(cfg, run)
  const live = existing.filter(row => row.unit.endsWith('.timer') && row.active === 'active')
  if (live.length > 0) {
    const owner = readRestartMarks(options?.stateDir ?? '').find(mark => mark.unit === live[0].unit)
    return {
      ok: false,
      reason: 'already-scheduled',
      unit: live[0].unit,
      seconds,
      by: owner?.sessionId ?? '',
      at: owner?.at ?? '',
      existing: existing.map(r => r.unit),
    }
  }

  // 冷却：刚重启过就不要再排，免得两个会话把 dsh 反复重启。
  if (options?.force !== true && cfg.minRestartMinutes > 0) {
    const last = readRestartMarks(options?.stateDir ?? '')
      .filter(mark => typeof mark.at === 'string')
      .sort((a, b) => String(b.scheduledAt || b.at).localeCompare(String(a.scheduledAt || a.at)))[0]
    if (last !== undefined) {
      const ageMs = ageSince(last.scheduledAt || last.at)
      const coolMs = cfg.minRestartMinutes * 60_000
      if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < coolMs) {
        return {
          ok: false,
          reason: 'cooldown',
          unit: `${unit}.timer`,
          seconds,
          by: last.sessionId ?? '',
          at: last.at,
          remainSeconds: Math.ceil((coolMs - ageMs) / 1000),
        }
      }
    }
  }

  // 同会话限流：一个会话反复排重启最烦人，它自己更该被限。
  if (options?.force !== true && cfg.sameSessionRestartMinutes > 0) {
    const mine = readRestartMarks(options?.stateDir ?? '')
      .filter(mark => mark.sessionId === sessionId && typeof mark.at === 'string')
      .sort((a, b) => String(b.scheduledAt || b.at).localeCompare(String(a.scheduledAt || a.at)))[0]
    if (mine !== undefined) {
      const ageMs = ageSince(mine.scheduledAt || mine.at)
      const coolMs = cfg.sameSessionRestartMinutes * 60_000
      if (Number.isFinite(ageMs) && ageMs >= 0 && ageMs < coolMs) {
        return {
          ok: false,
          reason: 'same-session-cooldown',
          unit: `${unit}.timer`,
          seconds,
          by: sessionId,
          at: mine.at,
          remainSeconds: Math.ceil((coolMs - ageMs) / 1000),
        }
      }
    }
  }

  const { command, args } = restartArgv(cfg, seconds, unit)
  const at = new Date(Date.now() + seconds * 1000).toISOString()
  try {
    await execute(command, args)
  } catch (error) {
    const detail = error?.stderr ? String(error.stderr).trim() : (error?.message ?? String(error))
    return { ok: false, reason: 'command-failed', unit: `${unit}.timer`, detail }
  }
  say(`已排重启：${unit}.timer → ${seconds}s 后（${at}）`)
  if (typeof options?.stateDir === 'string' && options.stateDir !== '') {
    try {
      writeState(globalRestartFile(options.stateDir), {
        sessionId,
        unit: `${unit}.timer`,
        at,
        // at 是"将来执行"的时刻，冷却得按"什么时候排的"算，否则时间差永远是负的。
        scheduledAt: new Date().toISOString(),
        seconds,
      })
    } catch {
      // 记账失败不影响真排上的重启，倒计时少一份而已。
    }
  }
  return { ok: true, unit: `${unit}.timer`, serviceUnit: `${unit}.service`, seconds, at }
}

/**
 * 取消本会话排的重启。stop 掉 timer 再 reset-failed 清掉残留单元。
 * @param cfg 配置
 * @param run 执行器
 * @param sessionId 会话 id
 */
export async function cancelRestart(cfg, run, sessionId, stateDir = '') {
  const execute = typeof run === 'function' ? run : activeRunner
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new Error('拿不到会话 id，没法定位重启任务。')
  }
  const unit = globalRestartUnit(cfg)
  let cancelled = false
  try {
    await execute('sudo', ['-n', 'systemctl', 'stop', `${unit}.timer`])
    cancelled = true
  } catch {
    cancelled = false
  }
  for (const suffix of ['.timer', '.service']) {
    try {
      await execute('sudo', ['-n', 'systemctl', 'reset-failed', `${unit}${suffix}`])
    } catch {
      // 没有这个单元就没什么可清的，忽略。
    }
  }
  stopRestartWait(sessionId, stateDir)
  if (typeof stateDir === 'string' && stateDir !== '') {
    for (const file of [globalRestartFile(stateDir), restartMarkFile(stateDir, sessionId)]) {
      try {
        rmSync(file, { force: true })
      } catch {
        // 记账删不掉不影响取消结果。
      }
    }
  }
  if (cancelled) say(`已取消重启：${unit}.timer`)
  return { ok: true, cancelled, unit: `${unit}.timer` }
}

/** 正在等空闲的那些 waiter：sessionId → { timer, deadline, seconds }。 */
const waiters = new Map()

/** 停掉某个会话的等待（不动已经排上的 timer）。 */
export function stopRestartWait(sessionId, stateDir = '') {
  const entry = waiters.get(sessionId)
  if (entry !== undefined) {
    clearInterval(entry.timer)
    waiters.delete(sessionId)
  }
  if (typeof stateDir === 'string' && stateDir !== '') {
    try {
      rmSync(waitFile(stateDir, sessionId), { force: true })
    } catch {
      // 删不掉等待记账不影响内存里的停止。
    }
  }
  return entry !== undefined
}

/**
 * 挂一个"等别的会话都空了再排"的等待。每 waitPollSeconds 探一次，
 * 超时 waitMaxMinutes 就放弃；中途 cancel 会连它一起停。
 * @param deps { cfg, ctx, stateDir, sessionId, seconds, run, onScheduled, onTimeout }
 */
export function startRestartWait(deps) {
  const { cfg, ctx, stateDir } = deps
  const sessionId = deps.sessionId
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new Error('拿不到会话 id，没法排队等空闲。')
  }
  const seconds = clampSeconds(deps.seconds, cfg.restartDelaySeconds)
  const run = deps.run ?? activeRunner
  // 同一个会话重复排队：先把上一只 interval 与它留下的记账清掉。
  stopRestartWait(sessionId, stateDir)
  const startedAt = new Date()
  // 允许小数分钟：测试里用 0.02 分钟就能验证超时分支。
  const deadline = startedAt.getTime() + Math.max(0.02, cfg.waitMaxMinutes) * 60_000
  try {
    writeState(waitFile(stateDir, sessionId), {
      sessionId,
      seconds,
      startedAt: startedAt.toISOString(),
      deadline: new Date(deadline).toISOString(),
      pollSeconds: cfg.waitPollSeconds,
    })
  } catch {
    // 记账失败也照等，只是页面看不到。
  }
  const tick = async () => {
    if (!waiters.has(sessionId)) return
    const busy = probeBusy(ctx, sessionId)
    if (busy.length === 0) {
      stopRestartWait(sessionId, stateDir)
      const scheduled = await scheduleRestart(cfg, run, { sessionId, seconds, stateDir })
      appendAudit(stateDir, {
        action: 'restart',
        sessionId,
        result: scheduled.ok === true ? 'scheduled-after-wait' : `failed:${scheduled.reason}`,
        detail: scheduled.ok === true ? scheduled.unit : scheduled.detail,
      })
      if (typeof deps.onScheduled === 'function') deps.onScheduled(scheduled)
      return
    }
    if (Date.now() >= deadline) {
      stopRestartWait(sessionId, stateDir)
      appendAudit(stateDir, {
        action: 'restart',
        sessionId,
        result: 'wait-timeout',
        detail: describeBusy(busy),
      })
      if (typeof deps.onTimeout === 'function') deps.onTimeout(busy)
    }
  }
  const timer = setInterval(() => { void tick() }, Math.max(1, cfg.waitPollSeconds) * 1000)
  if (typeof timer.unref === 'function') timer.unref()
  waiters.set(sessionId, { timer, deadline, seconds })
  say(`有会话在忙，先等着：每 ${cfg.waitPollSeconds}s 探一次，最多等 ${cfg.waitMaxMinutes} 分钟`)
  return { waiting: true, deadline: new Date(deadline).toISOString(), seconds }
}

/**
 * 应用卸载时把等待都停掉，别留下悬着的 interval。
 */
export function stopAllWaits(stateDir = '') {
  for (const sessionId of Array.from(waiters.keys())) stopRestartWait(sessionId, stateDir)
}

/**
 * 探一遍"除了我以外谁还在忙"。重启是进程级的，别的会话正在跑的轮次
 * 会被一起掐断，所以排之前必须知道这些。
 * @param ctx 宿主上下文
 * @param exceptId 排除本会话
 * @returns [{ id, cwd, reasons: ('turn'|'terminal')[], since }]
 */
export function probeBusy(ctx, exceptId) {
  const out = []
  // 注意：插件 inject 里没有 agents/terminals，直接读 ctx.agents 永远是 undefined，
  // 那样 probeBusy 会一直返回空数组 = "永远没人忙"，守卫形同虚设。必须走 serviceOf。
  let agentSvc
  let terminalSvc
  let wdSvc
  try {
    agentSvc = serviceOf(ctx, 'agents')
    terminalSvc = serviceOf(ctx, 'terminals')
    wdSvc = serviceOf(ctx, 'workingDirectory')
  } catch {
    agentSvc = undefined
    terminalSvc = undefined
    wdSvc = undefined
  }
  let agents = []
  try {
    agents = typeof agentSvc?.list === 'function' ? agentSvc.list() : []
  } catch {
    agents = []
  }
  out.probed = agents.length
  for (const agent of agents) {
    const session = agent?.session ?? agent
    const id = session?.id
    if (typeof id !== 'string' || id === '' || id === exceptId) continue
    const reasons = []
    let since = 0
    try {
      const boundary = agentSvc?.turnBoundaryOf?.(session)
      if (typeof boundary?.openTurnStartSeq === 'number') {
        reasons.push('turn')
        since = boundary.openTurnStartSeq
      }
    } catch {
      // 读不到边界就当它没在跑。
    }
    try {
      if (typeof terminalSvc?.hasOwnerActivity === 'function' && terminalSvc.hasOwnerActivity(agent)) {
        reasons.push('terminal')
      }
    } catch {
      // 终端服务没挂或不支持，忽略。
    }
    if (reasons.length === 0) continue
    let cwd = ''
    try {
      const raw = typeof wdSvc?.get === 'function' ? wdSvc.get(session) : undefined
      // get 可能回一个 WorkingDirectory 对象而不是路径字符串；工具输出必须是
      // 纯 JSON，塞对象进去会被宿主判成 "value is not lossless JSON"。
      if (typeof raw === 'string') cwd = raw
      else if (raw && typeof raw.path === 'string') cwd = raw.path
      else if (raw && typeof raw.cwd === 'string') cwd = raw.cwd
      else if (raw && typeof raw.root === 'string') cwd = raw.root
    } catch {
      cwd = ''
    }
    out.push({
      id,
      cwd,
      reasons,
      since: Number.isFinite(since) ? since : 0,
    })
  }
  return out
}


/**
 * 把工具返回值洗成纯 JSON：宿主对输出做无损序列化校验，任何 Date/Symbol/
 * 类实例/undefined 都会让整次调用失败（`value is not lossless JSON`）。
 * 洗不掉的字段直接丢掉，宁可少一个字段也不能整条报错。
 * @param value 任意返回值
 * @returns 纯 JSON 值
 */
export function toPlain(value) {
  if (value === undefined || value === null) return value
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    if (Array.isArray(value)) return value.map(item => toPlain(item)).filter(item => item !== undefined)
    if (typeof value === 'object') {
      const out = {}
      for (const [key, item] of Object.entries(value)) {
        const plain = toPlain(item)
        if (plain !== undefined) out[key] = plain
      }
      return out
    }
    return undefined
  }
}

/**
 * 只留会话 id 的简版，给旧测试与状态摘要用。
 * @param ctx 宿主上下文
 * @param exceptId 排除本会话
 */
export function busySessions(ctx, exceptId) {
  return probeBusy(ctx, exceptId).map(item => item.id)
}

/**
 * 守卫判决：block 就直接拒，wait 就挂等，off 不管。
 * 没有忙会话时一律 allow。
 * @param cfg 配置
 * @param busy probeBusy 的结果
 */
export function guardVerdict(cfg, busy) {
  if (!Array.isArray(busy) || busy.length === 0) return 'allow'
  if (cfg.restartGuard === 'off') return 'allow'
  if (cfg.restartGuard === 'wait') return 'wait'
  return 'block'
}

/**
 * 一句话说清"谁在忙、忙在哪"，直接进工具返回给主人看。
 * @param busy probeBusy 的结果
 */
export function describeBusy(busy) {
  const label = new Map([['turn', '在跑轮次'], ['terminal', '终端有活']])
  return busy.map(item => {
    const who = item.id.length > 20 ? `${item.id.slice(0, 13)}…${item.id.slice(-6)}` : item.id
    const why = item.reasons.map(reason => label.get(reason) ?? reason).join('+')
    return item.cwd === '' ? `${who}（${why}）` : `${who}（${why}，${item.cwd}）`
  }).join('、')
}

/**
 * 注册 Web 界面用的两条接口。只有 Web profile 才有 connection 服务，
 * 其它 profile 下静默跳过，不影响插件本身。
 * @param ctx 宿主上下文
 * @param stateDir 便条目录
 * @param cfg 配置
 */
function registerRoutes(ctx, stateDir, cfg) {
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['connection'], scoped => {
    const register = route => scoped.effect(
      () => scoped.connection.fetch.register(route),
      `auto-resume: ${route.path}`,
    )
    register({
      path: '/api/auto-resume.state',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => {
        const data = snapshot(stateDir, cfg)
        const live = await listRestartUnits(cfg)
        const liveNames = new Set(live.filter(row => row.active === 'active').map(row => row.unit))
        const restarts = readRestartMarks(stateDir).map(mark => ({
          ...mark,
          live: liveNames.has(mark.unit),
        }))
        const busy = probeBusy(ctx, '')
        const waits = readWaits(stateDir)
        // 本题宿主进程的启动时刻：页面上要能回答「上次什么时候重启的、已经跑了多久」。
        const uptimeSeconds = Math.max(0, Math.round(process.uptime()))
        return Response.json({
          ...data,
          bootAt: new Date(Date.now() - uptimeSeconds * 1000).toISOString(),
          uptimeSeconds,
          restartUnits: live,
          restarts,
          busy,
          waits,
          audit: readAudit(stateDir, 20),
        }, {
          headers: { 'cache-control': 'no-store' },
        })
      },
    })
    register({
      path: '/api/auto-resume.restart',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        let body
        try {
          body = await request.json()
        } catch {
          return Response.json({ ok: false, error: 'bad-json' }, { status: 400 })
        }
        try {
          const seconds = clampSeconds(body?.delaySeconds, cfg.restartDelaySeconds)
          const sessionId = body?.sessionId
          const busy = probeBusy(ctx, sessionId)
          const verdict = guardVerdict(cfg, busy)
          const force = body?.force === true
          if (verdict === 'block' && !force) {
            return Response.json({
              ok: false,
              reason: 'busy',
              guarded: 'block',
              busy,
              message: describeBusy(busy),
            }, { status: 409 })
          }
          if (verdict === 'wait' && !force) {
            const waiting = startRestartWait({ cfg, ctx, stateDir, sessionId, seconds, run: activeRunner })
            return Response.json({
              ok: true,
              reason: 'waiting',
              guarded: 'wait',
              busy,
              waitUntil: waiting.deadline,
              seconds,
              message: `有 ${busy.length} 个会话在忙（${describeBusy(busy)}），先等着；它们一空就在 ${seconds} 秒后重启，最多等到 ${waiting.deadline}。`,
            })
          }
          const result = await scheduleRestart(cfg, activeRunner, { sessionId, seconds, stateDir, force })
          return Response.json(result, { status: result.ok ? 200 : 409 })
        } catch (error) {
          return Response.json({ ok: false, error: error?.message ?? String(error) }, { status: 400 })
        }
      },
    })
    register({
      path: '/api/auto-resume.cancel',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        let body
        try {
          body = await request.json()
        } catch {
          return Response.json({ ok: false, error: 'bad-json' }, { status: 400 })
        }
        try {
          const result = await cancelRestart(cfg, activeRunner, body?.sessionId, stateDir)
          return Response.json(result)
        } catch (error) {
          return Response.json({ ok: false, error: error?.message ?? String(error) }, { status: 400 })
        }
      },
    })
    register({
      path: '/api/auto-resume.wait',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        let body
        try {
          body = await request.json()
        } catch {
          return Response.json({ ok: false, error: 'bad-json' }, { status: 400 })
        }
        try {
          const sessionId = body?.sessionId
          const seconds = clampSeconds(body?.delaySeconds, cfg.restartDelaySeconds)
          const waiting = startRestartWait({ cfg, ctx, stateDir, sessionId, seconds, run: activeRunner })
          return Response.json({ ok: true, ...waiting })
        } catch (error) {
          return Response.json({ ok: false, error: error?.message ?? String(error) }, { status: 400 })
        }
      },
    })
    register({
      path: '/api/auto-resume.disarm',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        let body
        try {
          body = await request.json()
        } catch {
          return Response.json({ ok: false, error: 'bad-json' }, { status: 400 })
        }
        const sessionId = body?.sessionId
        if (typeof sessionId !== 'string' || sessionId === '') {
          return Response.json({ ok: false, error: 'need-sessionId' }, { status: 400 })
        }
        const ok = disarmBySession(stateDir, sessionId)
        return Response.json({ ok })
      },
    })
  })
}

/** 便条用到这么多比例的有效期时，在会话里提醒一次。0.7 是「还剩三成」的直觉位置。 */
const EXPIRY_WARN_RATIO = 0.7

/**
 * 便条快过期时，在本会话里插一条提示，免得主人挑好时间重启、却发现便条早已作废。
 * 同一条便条（按 armedAt 认）只提醒一次；每个 step 都会经过这里，重复提醒就是噪音。
 * @param ctx 宿主上下文
 * @param stateDir 便条目录
 * @param cfg 配置
 */
function registerExpiryWarning(ctx, stateDir, cfg) {
  if (typeof ctx.on !== 'function') return
  const warned = new Map()
  let counter = 0
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision === undefined || decision.kind !== 'enter') return decision
    const sessionId = payload?.agent?.session?.id
    if (typeof sessionId !== 'string' || sessionId === '') return decision
    const state = readState(stateFile(stateDir, sessionId))
    if (state === undefined) return decision
    if (state.resumedAt !== undefined || state.skipped !== undefined) return decision
    const armedAt = Date.parse(state.armedAt)
    if (!Number.isFinite(armedAt)) return decision
    const life = cfg.staleMinutes * 60_000
    const age = Date.now() - armedAt
    if (age < life * EXPIRY_WARN_RATIO) return decision
    if (warned.get(sessionId) === state.armedAt) return decision
    warned.set(sessionId, state.armedAt)
    const left = Math.max(0, Math.round((life - age) / 60_000))
    const text = [
      `重启便条还有约 ${left} 分钟过期（写于 ${state.armedAt}，有效期 ${cfg.staleMinutes} 分钟）。`,
      `如果还要靠它在重启后醒来，现在就可以让主人重启；如果不打算重启了，调 auto_resume({ action: 'disarm' }) 撤掉，别留一张会作废的票。`,
      `计划原文：${state.note || '（空）'}`,
    ].join('\n')
    return {
      ...decision,
      messages: [...decision.messages, {
        role: 'user',
        id: `auto-resume-expiry-${Date.now().toString(36)}-${(counter += 1).toString(36)}`,
        content: [{ type: 'text', text }],
        source: { kind: 'auto-resume', form: 'notice', summary: `重启便条约 ${left} 分钟后过期` },
      }],
    }
  })
}

const TOOL_DESCRIPTION = [
  '安排「重启后自动唤醒本会话」。写一张便条到磁盘（~/.dsh/auto-resume.d/<会话id>.json），',
  'dsh 下次启动时插件会自己把本会话拉活，并按便条里的计划与检查项继续。',
  '每个会话各存一张，互不覆盖；启动时最多唤醒 maxWake 张，串行执行不会同时抢 CPU。',
  '一条消息搞定重启：action=restart（或 arm 时带 restart=true）写完便条顺手排一次延迟重启，',
  '默认 45 秒后执行 systemd-run 的 transient timer；到点前随时可以 action=cancel 取消。',
  '排之前会探一遍别的会话：有轮次还在跑就按 restartGuard 处理（block 拒绝并点名 / wait 等它们空了再排 / off 不管），',
  '主人明确说「别管它们、现在就重启」时带 force=true 绕过守卫。',
  'action=arm 只写便条不动服务；action=status 看便条与排着的重启；',
  'action=disarm 撤销本会话便条并顺带取消排着的重启；action=cancel 只取消重启、保留便条。',
].join('')

/**
 * 插件入口。
 * @param ctx 宿主上下文
 * @param rawConfig 插件配置
 */
const POLICY_TEXT = `**重启前先留便条。** dsh 重启会掐断所有会话，正在跑的任务当场失联，而重启后没人会替它接着做。所以只要本轮打算做「重启 dsh / 更新 dsh / 重载 profile / restart dsh.service」，先调 \`auto_resume({ action: 'arm', note: '...', checks: '...;...' })\` 写便条：
- note 写重启后第一件要做的事，具体到文件路径、要跑的命令、要验证的服务；不要写「继续之前的工作」这类空话。
- checks 写唤醒后先自查的 2–3 项，例如「服务是否 active」「启动日志有没有 did not activate」。
- 一张便条只属于本会话；别的会话各写各的，互不覆盖。启动时最多唤醒 maxWake 张（默认 3），串行执行，不会同时抢 CPU。

**一条消息重启**：主人明确说要重启时，直接 \`auto_resume({ action: 'restart', note: ..., checks: ..., restartDelaySeconds: 45 })\` —— 便条与延迟重启一起排好，不用再让主人手动敲命令。默认 45 秒后才真正执行，窗口内可 \`action: 'cancel'\` 反悔。

**守卫：别人在忙就先别掐。** 重启是进程级的，别的会话正在跑的轮次会被一起掐断。所以 restart 之前插件会自己探一遍（\`probeBusy\`：轮次未结束、终端还有活都算忙），结果写在返回的 busy 里：
- \`restartGuard: 'block'\`（默认）→ 有人在忙就**不排**，返回里点名谁在忙、在哪个工作区；等它们收尾再排。
- \`restartGuard: 'wait'\` → 挂一个等待，每 \`waitPollSeconds\` 秒探一次，都空了立刻排；最多等 \`waitMaxMinutes\` 分钟，超时放弃。等待期可以用 action=cancel 撤。
- \`restartGuard: 'off'\` → 不检查（不建议）。
- 主人明确说「别管它们，现在就重启」才带 \`force: true\`，并说明会掐断哪几个会话。
- 主人说「先别重启」「等我叫」就只 \`action: 'arm'\`，别排 timer。

**不要凭空 arm。** 本轮没有重启需求就不写便条——它会占名额，过期前还会在会话里打扰主人。

**收到唤醒消息时**：那不是主人新发的指令，是重启前的你留下的便条。先按 checks 自查，再接着 note 做；事情做完用 \`auto_resume({ action: 'disarm' })\` 撤掉。便条超过 staleMinutes（默认 240 分钟）作废，过期就重新判断要不要 arm。`

/** 看起来像「直接重启 dsh」的 shell 命令：绕过插件的那条路。 */
const RESTART_PATTERNS = [
  /\bsystemctl\s+(?:[^\s|;&]+\s+)*restart\s+dsh(?:\.service)?(?:[\s;|&]|$)/,
  /\bsystemctl\s+(?:[^\s|;&]+\s+)*kill\s+dsh(?:\.service)?(?:[\s;|&]|$)/,
  /\bservice\s+dsh(?:\.service)?\s+restart\b/,
  /\bsystemd-run\b[^;|&]*\bdsh\.service\b/,
  /\bsystemd-run\b[^;|&]*\bdsh-restart-/,
  /\bsystemctl\s+(?:[^\s|;&]+\s+)*restart\s+\S*dsh\b/,
]


/** 会"真的执行命令"的工具名。写文档、写记忆、压缩这类工具不该被扫。 */
const EXEC_TOOL_RE = /(bash|shell|exec|terminal|powershell|pwsh|command|cmd|script|run|process|spawn)/i
/** 参数里真正装命令的字段名（按优先级）。 */
const COMMAND_KEYS = ['command', 'cmd', 'script', 'argv', 'args', 'input', 'line', 'shell', 'bash']
/** 命令前缀里会出现、但不改变"真正被执行的是谁"的词。 */
const WRAPPERS = new Set(['sudo', 'doas', 'env', 'command', 'nohup', 'time', 'nice', 'exec', 'builtin', 'xargs', '/usr/bin/sudo', '/bin/sudo'])
/** 可能是"重启 dsh"那句话的第一个词。 */
const VERBS = new Set(['systemctl', '/bin/systemctl', '/usr/bin/systemctl', 'service', '/usr/sbin/service', '/bin/service', 'systemd-run', '/bin/systemd-run', '/usr/bin/systemd-run'])

/**
 * 把 heredoc 里的内容整段丢掉。`cat > README.md <<'EOF' … EOF` 里写着一行
 * systemctl 的命令说明，那是文档，不是要执行的命令——按行首词判定才不会误杀。
 */
export function stripHeredocs(text) {
  const lines = String(text ?? '').split('\n')
  const out = []
  let skipUntil = null
  for (const line of lines) {
    if (skipUntil !== null) {
      if (line.trim() === skipUntil) skipUntil = null
      continue
    }
    const match = line.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/)
    if (match !== null) {
      skipUntil = match[1]
      out.push(line.slice(0, match.index))
      continue
    }
    out.push(line)
  }
  return out.join('\n')
}

/** 一段命令里第一个真正被执行的词：跳过 sudo/env/VAR=x/开关。 */
export function firstVerb(segment) {
  const tokens = String(segment ?? '').trim().split(/\s+/)
  for (const token of tokens) {
    if (token === '') continue
    if (WRAPPERS.has(token)) continue
    if (token.startsWith('-')) continue
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue
    return token
  }
  return ''
}

/**
 * 「这条命令会去重启 dsh 吗」——只认真正会被执行的那一段。
 * 与 looksLikeDirectRestart 的区别：这个要求该段首词是 systemctl/service/systemd-run，
 * 所以 `echo "..."`、写文档、heredoc 里的说明文字都不会被误判。
 */
export function looksLikeExecutedRestart(text) {
  if (typeof text !== 'string' || text.trim() === '') return false
  const body = stripHeredocs(text)
  for (const raw of body.split(/\n|;|&&|\|\||\||&/)) {
    const segment = raw.trim()
    if (segment === '' || segment.startsWith('#')) continue
    if (!VERBS.has(firstVerb(segment))) continue
    if (RESTART_PATTERNS.some(pattern => pattern.test(segment))) return true
  }
  return false
}

/** 从工具参数里挑出命令文本：优先已知字段，挑不到才退回全量字符串。 */
export function commandTexts(args) {
  if (args === null || typeof args !== 'object') return []
  const out = []
  for (const key of COMMAND_KEYS) {
    if (!(key in args)) continue
    for (const text of collectStrings(args[key])) out.push(text)
  }
  return out.length > 0 ? out : collectStrings(args)
}

/**
 * 递归收出参数里所有字符串（深度有上限，免得遇到巨型对象卡住）。
 * guard 要的是「不管模型把命令塞进哪个字段都能看见」。
 * @param value 工具参数
 * @param depth 当前深度
 * @returns 字符串数组
 */
function collectStrings(value, depth = 0) {
  if (depth > 4 || value === null || typeof value !== 'object') {
    return typeof value === 'string' ? [value] : []
  }
  if (Array.isArray(value)) return value.flatMap(item => collectStrings(item, depth + 1))
  const out = []
  for (const key of Object.keys(value)) {
    const piece = collectStrings(value[key], depth + 1)
    for (const text of piece) out.push(text)
    if (out.length > 64) break
  }
  return out
}

/**
 * 这条命令是不是在绕过插件重启 dsh。
 * @param command 工具参数里的命令行
 * @returns 是否命中
 */
export function looksLikeDirectRestart(command) {
  const text = String(command ?? '')
  if (text === '') return false
  return RESTART_PATTERNS.some(pattern => pattern.test(text))
}

/**
 * 在工具执行前拦下「自己敲 systemctl restart dsh」这条路。
 * 拦下来之后模型只能走 auto_resume：它会先写便条、探谁在忙、留反悔窗口。
 * @param ctx 插件上下文
 * @param cfg 归一化后的配置
 */
export function registerRestartGuard(ctx, cfg) {
  if (cfg.interceptRestart !== true) return
  if (typeof ctx?.tools?.guard !== 'function') return
  ctx.tools.guard(execution => {
    const args = execution?.arguments
    if (args === null || typeof args !== 'object') return undefined
    // 先按工具名分流：写文件、写记忆、压缩摘要这类根本不会执行命令，扫它们只会误伤
    // （实测把文档与摘要一并拦了）。名字认不出来才退回全量字符串。
    const name = String(execution?.name ?? '')
    if (name !== '' && !EXEC_TOOL_RE.test(name)) return undefined
    const texts = commandTexts(args)
    if (!texts.some(text => looksLikeExecutedRestart(text))) return undefined
    return {
      reason: '这条命令在绕过重启续航插件直接重启 dsh：没有便条，重启后没有任何会话会接着做，'
        + '上一轮正在跑的东西就地失联，也不会先探别的会话忙不忙。\n'
        + '改用 auto_resume({ action: \'restart\', note: \'重启后第一件事…\', checks: \'自查项…\' })：'
        + '一次调用就写好便条并排好重启（默认 45 秒后执行，窗口内可 cancel），'
        + '有人在忙时会按 restartGuard 等空闲或拒绝。\n'
        + '只想留便条、重启由主人自己挑时间，就用 action: \'arm\'。',
    }
  })
}

/**
 * 把「重启前先 arm」写成常驻规则，所有会话的系统提示里都有。
 * @param {any} ctx
 */
function registerPolicy(ctx) {
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['systemPrompt'], scoped => {
    if (typeof scoped.systemPrompt?.section !== 'function') return
    scoped.effect(() =>
      scoped.systemPrompt.section({
        name: 'auto-resume-policy',
        order: 700,
        text: POLICY_TEXT,
        interpolate: false,
      }),
    )
  })
}

export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig)
  const stateDir = cfg.stateDir === '' ? defaultStateDir() : cfg.stateDir
  const logger = ctx.logger

  ctx.tools.register({
    name: 'auto_resume',
    description: TOOL_DESCRIPTION,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['arm', 'disarm', 'status', 'restart', 'cancel'],
        description: 'arm 写下本会话的便条；disarm 撤销本会话那张；status 查看全部便条；restart 写便条并排一次延迟重启；cancel 取消已排的重启。',
      },
      note: {
        type: 'string',
        description: 'arm 时必填：重启后要接着做的计划，写具体（要改哪个文件、验哪个服务）。',
      },
      checks: {
        type: 'string',
        description: 'arm 时可选：唤醒后先自查的项，用中文分号或换行分隔。',
      },
      delaySeconds: {
        type: 'number',
        description: 'arm 时可选：重启后等多少秒再唤醒，默认 30。',
      },
      restart: {
        type: 'boolean',
        description: 'arm 时可选：写完便条顺手排一次延迟重启，等于一条消息搞定。',
      },
      restartDelaySeconds: {
        type: 'number',
        description: '排重启时等多少秒真正执行，默认 45（给主人留反悔窗口）。',
      },
      force: {
        type: 'boolean',
        description: '有别的会话在忙时强行排（默认会被守卫挡住）。只在主人明确说"现在就重启、别管它们"时用。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'action', 'message'],
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          message: { type: 'string' },
          file: { type: 'string' },
          sessionId: { type: 'string' },
          restartUnit: { type: 'string' },
          restartAt: { type: 'string' },
          busy: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'reasons'],
              properties: {
                id: { type: 'string' },
                cwd: { type: 'string' },
                reasons: { type: 'array', items: { type: 'string' } },
                since: { type: 'number' },
              },
            },
          },
          guarded: { type: 'string' },
          waitUntil: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      // 宿主会对返回值做无损序列化校验，混进服务对象就整条失败，这里统一洗一遍。
      return toPlain(await this.__run(args, exec))
    },
    async __run(args, exec) {
      const action = args?.action
      const callerId = exec?.agent?.session?.id

      if (action === 'status') {
        const all = listStates(stateDir)
        const timers = (await listRestartUnits(cfg)).filter(row => row.unit.endsWith('.timer') && row.active === 'active')
        const timerLines = timers.length === 0
          ? '当前没有排着的重启。'
          : `当前排着 ${timers.length} 次重启：\n${timers.map(row => `- ${row.unit}`).join('\n')}`
        const busy = probeBusy(ctx, callerId)
        const busyLines = busy.length === 0
          ? '别的会话都空着，现在重启不会掐断谁。'
          : `有 ${busy.length} 个会话在忙：${describeBusy(busy)}（守卫 ${cfg.restartGuard}）。`
        const waits = readWaits(stateDir)
        const waitLines = waits.length === 0
          ? ''
          : `\n正在等空闲的重启：${waits.map(item => `${item.sessionId}（${item.seconds}s，最晚 ${item.deadline}）`).join('、')}`
        const tail = `\n\n${busyLines}${waitLines}`
        if (all.length === 0) {
          return { ok: true, action, busy, message: `当前没有便条（${stateDir}）。\n${timerLines}${tail}` }
        }
        const lines = all.map(state => {
          const wakes = Number.isInteger(state.wakeCount) && state.wakeCount > 0 ? state.wakeCount : 1
          const rearmNote = state.resumedAt !== undefined && cfg.rearmAfterWake === true && wakes < cfg.maxWakePerNote
            ? `（续着守，还剩 ${Math.max(0, cfg.maxWakePerNote - wakes)} 次）`
            : ''
          const status = state.resumedAt !== undefined
            ? `已唤醒 ${state.resumedAt}，第 ${wakes} 次${rearmNote}`
            : state.skipped !== undefined
              ? `跳过（${state.skipped}）`
              : '待唤醒'
          const mine = state.sessionId === callerId ? ' ← 本会话' : ''
          return `- ${state.sessionId}${mine}\n  状态：${status}\n  计划：${state.note || '（空）'}`
        })
        return {
          ok: true,
          action,
          busy,
          message: `共 ${all.length} 张便条（上限 ${cfg.maxWake} 张/次启动，目录 ${stateDir}）：\n${lines.join('\n')}\n\n${timerLines}${tail}`,
        }
      }

      if (action === 'cancel') {
        if (typeof callerId !== 'string' || callerId === '') {
          throw new Error('拿不到当前会话 id，没法定位重启任务。')
        }
        const result = await cancelRestart(cfg, activeRunner, callerId, stateDir)
        return {
          ok: true,
          action,
          sessionId: callerId,
          restartUnit: result.unit,
          message: result.cancelled
            ? `已取消本会话排的重启（${result.unit}）。便条还在，需要一起撤就再调 action=disarm。`
            : `本会话没有排着的重启（${result.unit} 没在跑）。`,
        }
      }

      if (action === 'disarm') {
        if (typeof callerId !== 'string' || callerId === '') {
          throw new Error('拿不到当前会话 id，没法定位便条。')
        }
        const timer = await cancelRestart(cfg, activeRunner, callerId, stateDir)
        const file = stateFile(stateDir, callerId)
        const state = readState(file)
        if (state === undefined) {
          return {
            ok: true,
            action,
            message: timer.cancelled
              ? `本会话没有便条；顺手取消了排着的重启（${timer.unit}）。`
              : '本会话没有便条，也没有排着的重启，无需撤销。',
            sessionId: callerId,
          }
        }
        writeState(file, { ...state, skipped: 'disarmed' })
        return {
          ok: true,
          action,
          message: `已撤销本会话（${callerId}）的重启唤醒。${timer.cancelled ? `顺带取消了排着的重启（${timer.unit}）。` : ''}`,
          file,
          sessionId: callerId,
        }
      }

      if (action === 'arm' || action === 'restart') {
        if (typeof callerId !== 'string' || callerId === '') {
          throw new Error('拿不到当前会话 id，没法写便条。')
        }
        const wantsRestartEarly = action === 'restart' || args?.restart === true
        const givenNote = typeof args.note === 'string' ? args.note.trim() : ''
        if (givenNote === '' && !wantsRestartEarly) {
          throw new Error('arm 需要 note：说清重启后要接着做什么。')
        }
        // 一步重启不该卡在"先写计划"上：没给 note 就用一句能自我接续的默认计划。
        const note = givenNote === ''
          ? '重启后先读本会话最后一条主人消息，再从那里接着做；先确认 dsh.service active、日志里没有 did not activate。'
          : givenNote
        const checks = typeof args.checks === 'string'
          ? args.checks.split(/[;；\n]/).map(item => item.trim()).filter(Boolean)
          : []
        const delaySeconds = typeof args.delaySeconds === 'number' ? args.delaySeconds : cfg.delaySeconds
        const file = writeStateTo(stateDir, {
          sessionId: callerId,
          note,
          checks,
          cwd: exec?.agent?.session?.cwd,
          armedAt: new Date().toISOString(),
          attempts: 0,
          delaySeconds,
        })
        const total = listStates(stateDir).filter(state =>
          state.resumedAt === undefined && state.skipped === undefined).length
        const capacityNote = total > cfg.maxWake
          ? `\n注意：现在有 ${total} 张待唤醒便条，超过单次上限 ${cfg.maxWake}，按写入时间靠后的要等下一次启动。`
          : ''
        say(`已为 ${callerId} 写下便条，delay=${delaySeconds}s → ${file}`)

        const wantsRestart = action === 'restart' || args?.restart === true
        if (!wantsRestart) {
          return {
            ok: true,
            action,
            file,
            sessionId: callerId,
            message: `已写下便条：重启后 ${delaySeconds} 秒唤醒本会话（${callerId}）。\n计划：${note}\n位置：${file}${capacityNote}\n重启由主人掌握；要我一条消息直接排，就再调 action=restart。`,
          }
        }

        const busy = probeBusy(ctx, callerId)
        const verdict = guardVerdict(cfg, busy)
        const force = args?.force === true
        const seconds = clampSeconds(args?.restartDelaySeconds, cfg.restartDelaySeconds)
        if (verdict === 'block' && !force) {
          appendAudit(stateDir, {
            action: 'restart',
            sessionId: callerId,
            result: 'blocked',
            detail: `${describeBusy(busy)}（探到 ${busy.probed ?? 0} 个 agent）`,
          })
          return {
            ok: false,
            action,
            file,
            sessionId: callerId,
            busy,
            guarded: 'block',
            message: `便条已写好（${file}），但没排重启：还有 ${busy.length} 个会话在忙——${describeBusy(busy)}。\n`
              + '重启是进程级的，它们正在跑的轮次会被一起掐断。\n'
              + '先等它们收尾；确实要硬来就带 force:true 重排，或者把 restartGuard 配成 wait 让我自己等空闲。',
          }
        }
        if (verdict === 'wait' && !force) {
          const waiting = startRestartWait({
            cfg,
            ctx,
            stateDir,
            sessionId: callerId,
            seconds,
            run: activeRunner,
          })
          appendAudit(stateDir, {
            action: 'restart',
            sessionId: callerId,
            result: 'waiting',
            detail: describeBusy(busy),
          })
          return {
            ok: true,
            action,
            file,
            sessionId: callerId,
            busy,
            guarded: 'wait',
            waitUntil: waiting.deadline,
            message: `便条已写好（${file}），重启先挂着等：现在有 ${busy.length} 个会话在忙——${describeBusy(busy)}。\n`
              + `每 ${cfg.waitPollSeconds} 秒探一次，等它们都收尾就立刻排 ${seconds} 秒后的重启；最多等 ${cfg.waitMaxMinutes} 分钟，超时就放弃。\n`
              + '等不下去就 action=cancel。',
          }
        }
        let scheduled
        try {
          scheduled = await scheduleRestart(cfg, activeRunner, { sessionId: callerId, seconds, stateDir, force })
        } catch (error) {
          return {
            ok: false,
            action,
            file,
            sessionId: callerId,
            busy,
            message: `便条已写好（${file}），但排重启失败：${error?.message ?? String(error)}\n主人手动重启即可，便条照样会生效。`,
          }
        }
        if (scheduled.ok !== true) {
          const why = scheduled.reason === 'already-scheduled'
            ? `已经有一次重启排着了（${scheduled.unit}${scheduled.by ? `，由 ${scheduled.by} 排的` : ''}${scheduled.at ? `，${scheduled.at} 到点` : ''}）。重启是全局的，不叠第二个；要改时间先 action=cancel。`
            : scheduled.reason === 'cooldown'
              ? `刚重启过（${scheduled.at}，${scheduled.by || '某个会话'}排的），冷却还剩 ${scheduled.remainSeconds} 秒；确实要立刻再启就带 force:true。`
              : scheduled.reason === 'same-session-cooldown'
                ? `本会话 ${Math.round((cfg.sameSessionRestartMinutes * 60) - scheduled.remainSeconds)} 秒前才排过重启（${scheduled.at}），要等 ${scheduled.remainSeconds} 秒才允许再排；确定要再来一次就带 force:true。`
                : `排重启失败：${scheduled.detail ?? scheduled.reason}`
          return { ok: false, action, file, sessionId: callerId, busy, restartUnit: scheduled.unit, message: `便条已写好（${file}）。${why}` }
        }
        const busyNote = busy.length === 0
          ? ''
          : `\n⚠️ 另外还有 ${busy.length} 个会话在忙（${describeBusy(busy)}），重启会把它们一起掐断。`
        appendAudit(stateDir, {
          action: 'restart',
          sessionId: callerId,
          result: force && busy.length > 0 ? 'forced' : 'scheduled',
          detail: `${scheduled.unit} @ ${scheduled.at}`,
        })
        return {
          ok: true,
          action,
          file,
          sessionId: callerId,
          restartUnit: scheduled.unit,
          restartAt: scheduled.at,
          busy,
          message: `已写下便条并排好重启：${seconds} 秒后（${scheduled.at}）执行，unit=${scheduled.unit}。\n计划：${note}\n位置：${file}${capacityNote}${busyNote}\n反悔就调 action=cancel（只停重启）或 action=disarm（连便条一起撤）。`,
        }
      }

      throw new Error(`未知 action：${String(action)}`)
    },
  })

  // 刻意不用 ctx.effect：profile 分包加载时 effect 会在 setup 结束前被 cleanup，
  // cancelled 被置位，run() 便在第一步静默 return（14:59 / 15:10 两次启动都是这个症状）。
  const bootDelayMs = 1_000
  const bootTimer = setTimeout(() => {
    void runBootWakes({ ctx, cfg, logger }, stateDir)
  }, bootDelayMs)
  if (typeof bootTimer.unref === 'function') bootTimer.unref()

  registerRoutes(ctx, stateDir, cfg)
  registerExpiryWarning(ctx, stateDir, cfg)
  registerPolicy(ctx)
  registerRestartGuard(ctx, cfg)

  // 等待器是个 setInterval：插件卸载/重载时必须停掉，否则它在后台接着探忙闲、
  // 接着排重启，而已经没有任何人知道它存在。effect 提前 cleanup 也只会清一遍空表。
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => stopAllWaits(stateDir), 'auto-resume: waits')
  }
}

/** 内部函数出口，只给测试用。 */
export const testing = {
  DEFAULTS,
  DEFAULT_CHECKS,
  normalizeConfig,
  defaultStateDir,
  defaultLegacyPath,
  stateFile,
  restartMarkFile,
  readRestartMarks,
  readState,
  writeState,
  writeStateTo,
  listStates,
  migrateLegacy,
  shouldResume,
  isSessionActive,
  acquireWakeLock,
  buildWakeText,
  wakeMessage,
  deliverWake,
  wakeOne,
  armBootResume,
  runBootWakes,
  snapshot,
  disarmBySession,
  restartUnitName,
  restartArgv,
  clampSeconds,
  ageSince,
  listRestartUnits,
  scheduleRestart,
  cancelRestart,
  busySessions,
  looksLikeDirectRestart,
  looksLikeExecutedRestart,
  stripHeredocs,
  firstVerb,
  commandTexts,
  registerRestartGuard,
  probeBusy,
  guardVerdict,
  describeBusy,
  waitFile,
  auditFile,
  appendAudit,
  readAudit,
  readWaits,
  startRestartWait,
  stopRestartWait,
  stopAllWaits,
  setRestartRunner,
  registerExpiryWarning,
  registerPolicy,
  POLICY_TEXT,
  EXPIRY_WARN_RATIO,
}
