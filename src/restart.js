/** auto-resume · restart 模块（自 index.js 拆出；导出面保持不变以兼容 test.mjs） */
import { promisify } from 'node:util'
import { execFile } from 'node:child_process'
import { rmSync } from 'node:fs'
import { join } from 'node:path'
import { appendAudit, localIso, readAudit, readRestartMarks, restartMarkFile, say, serviceOf, waitFile, writeState } from './state.js'

const execFileAsync = promisify(execFile)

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
export async function defaultRun(command, args) {
  const { stdout, stderr } = await execFileAsync(command, args, { timeout: 15_000 })
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }
}

/** 当前执行器。测试会用 setRestartRunner 换成桩，避免真去动 systemd。 */
export let activeRunner = defaultRun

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
  return await queryRestartUnits(cfg, run) ?? []
}

export async function queryRestartUnits(cfg, run = activeRunner) {
  const execute = typeof run === 'function' ? run : activeRunner
  let stdout = ''
  try {
    const result = await execute('systemctl', [
      'list-units', '--all', '--no-legend', '--plain',
      `${cfg.restartUnitPrefix}.timer`, `${cfg.restartUnitPrefix}.service`, `${cfg.restartUnitPrefix}-*`,
    ])
    stdout = result.stdout
  } catch {
    return undefined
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
 * 最近排过重启的时刻，按时间倒序。
 * 光看 `restart.json` 不够：重启执行完之后，被唤醒的会话若调过一次 cancel，
 * 记账就被 rmSync 掉了（cancel 不写审计），冷却会读到空、直接放行——
 * 2026-12-01 11:50 / 11:53 那两次三分钟内连排就是这么来的。
 * `audit.log` 只追加不删，用它兜底。
 * @param stateDir 便条目录
 */
export function recentRestartStamps(stateDir) {
  const stamps = []
  for (const mark of readRestartMarks(stateDir)) {
    const at = mark.scheduledAt || mark.at
    if (typeof at === 'string' && at !== '') {
      stamps.push({ at, sessionId: mark.sessionId ?? '', unit: mark.unit ?? '' })
    }
  }
  for (const row of readAudit(stateDir, 100)) {
    if (row.action !== 'restart') continue
    if (typeof row.ts !== 'string' || row.ts === '') continue
    if (typeof row.result === 'string' && row.result !== 'scheduled' && row.result !== 'forced') continue
    stamps.push({ at: row.ts, sessionId: row.sessionId ?? '', unit: '' })
  }
  return stamps.sort((a, b) => String(b.at).localeCompare(String(a.at)))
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
  if (options?.force !== true && options?.manual !== true && cfg.minRestartMinutes > 0) {
    const last = recentRestartStamps(options?.stateDir ?? '')[0]
    if (last !== undefined) {
      const ageMs = ageSince(last.at)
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
  if (options?.force !== true && options?.manual !== true && cfg.sameSessionRestartMinutes > 0) {
    const mine = recentRestartStamps(options?.stateDir ?? '')
      .find(stamp => stamp.sessionId === sessionId)
    if (mine !== undefined) {
      const ageMs = ageSince(mine.at)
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
  const at = localIso(new Date(Date.now() + seconds * 1000))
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
        scheduledAt: localIso(),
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
  const timer = `${unit}.timer`
  const waitCancelled = stopRestartWait(sessionId, stateDir)
  let cancelled = false
  try {
    await execute('sudo', ['-n', 'systemctl', 'stop', timer])
    cancelled = true
  } catch {
    const remaining = await queryRestartUnits(cfg, execute)
    if (remaining === undefined || remaining.some(row => row.unit === timer && row.active === 'active')) {
      return { ok: false, reason: 'cancel-failed', cancelled, waitCancelled, unit: timer }
    }
  }
  for (const suffix of ['.timer', '.service']) {
    try {
      await execute('sudo', ['-n', 'systemctl', 'reset-failed', `${unit}${suffix}`])
    } catch {
      // 没有这个单元就没什么可清的，忽略。
    }
  }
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
  return { ok: true, cancelled, waitCancelled, unit: timer }
}

/** 正在等空闲的那些 waiter：sessionId → { timer, deadline, seconds }。 */
export const waiters = new Map()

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
  let skippedSubagents = 0
  for (const agent of agents) {
    const session = agent?.session ?? agent
    const id = session?.id
    if (typeof id !== 'string' || id === '' || id === exceptId) continue
    // 子代理是挂在某个会话底下的（meta.parentSession / origin === 'subagent'），
    // 重启时跟着父会话一起没，不该单独算一个"会被掐断的会话"。不排掉它们，
    // 一个会话带六个子代理就会显示"有 6 个会话正在忙"。
    const meta = session?.meta
    if (meta !== undefined && (meta.origin === 'subagent' || meta.parentSession !== undefined)) {
      skippedSubagents += 1
      continue
    }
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
  out.skippedSubagents = skippedSubagents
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
  return plainWalk(value, new WeakSet())
}

/**
 * 内部递归。`seen` 专治循环引用：ctx / agent 这类对象几乎都是带环的，
 * 旧版在 JSON.stringify 抛错后直接对 entries 递归，环上会一路走到
 * RangeError（实测卡住不返回），所以这里先把见过的对象记下来，再遇到就丢。
 */
function plainWalk(value, seen) {
  if (value === undefined || value === null) return value
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    if (typeof value === 'object' && value !== null) {
      if (seen.has(value)) return undefined
      seen.add(value)
    }
    if (Array.isArray(value)) {
      return value.map(item => plainWalk(item, seen)).filter(item => item !== undefined)
    }
    if (typeof value === 'object') {
      let entries
      try {
        entries = Object.entries(value)
      } catch {
        return undefined
      }
      const out = {}
      for (const [key, item] of entries) {
        const plain = plainWalk(item, seen)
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
