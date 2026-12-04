import { randomUUID } from 'node:crypto'
import { rmSync } from 'node:fs'
import { resolve } from 'node:path'
import { appendAudit, localIso, readAudit, readRestartMarks, restartMarkFile, say, waitFile, writeState } from './state.js'
import { describeBusy, guardVerdict, probeBusy } from './busy.js'
import { activeRunner, clampSeconds, globalRestartFile, globalRestartUnit, queryRestartUnits, restartArgv } from './systemd.js'

export { busySessions, describeBusy, guardVerdict, probeBusy } from './busy.js'
export { toPlain } from './tools.js'
export { activeRunner, clampSeconds, defaultRun, globalRestartFile, globalRestartUnit, listRestartUnits, queryRestartUnits, restartArgv, restartUnitName, setRestartRunner } from './systemd.js'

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
  const existing = await queryRestartUnits(cfg, execute)
  if (existing === undefined) return { ok: false, reason: 'state-unavailable' }
  const live = existing.filter(row => row.unit.endsWith('.timer') && WHILE_SCHEDULED.includes(row.active))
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

  if (options?.maySchedule?.() === false) return { ok: false, reason: 'cancelled' }
  const { command, args } = restartArgv(cfg, seconds, unit)
  try {
    await execute(command, args)
  } catch (error) {
    const detail = error?.stderr ? String(error.stderr).trim() : (error?.message ?? String(error))
    return { ok: false, reason: 'command-failed', unit: `${unit}.timer`, detail }
  }
  const now = new Date()
  const at = localIso(new Date(now.getTime() + seconds * 1000))
  say(`已排重启：${unit}.timer → ${seconds}s 后（${at}）`)
  if (typeof options?.stateDir === 'string' && options.stateDir !== '') {
    try {
      writeState(globalRestartFile(options.stateDir), {
        id: options?.id,
        sessionId,
        unit: `${unit}.timer`,
        at,
        // at 是"将来执行"的时刻，冷却得按"什么时候排的"算，否则时间差永远是负的。
        scheduledAt: localIso(now),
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
export async function cancelTimer(cfg, run, sessionId, stateDir = '', timer = `${globalRestartUnit(cfg)}.timer`) {
  const execute = typeof run === 'function' ? run : activeRunner
  if (typeof sessionId !== 'string' || sessionId === '') {
    throw new Error('拿不到会话 id，没法定位重启任务。')
  }
  const unit = timer.slice(0, -'.timer'.length)
  let cancelled = false
  try {
    await execute('sudo', ['-n', 'systemctl', 'stop', timer])
    cancelled = true
  } catch {
    const remaining = await queryRestartUnits(cfg, execute)
    if (remaining === undefined || remaining.some(row => row.unit === timer && WHILE_SCHEDULED.includes(row.active))) {
      return { ok: false, reason: 'cancel-failed', cancelled, waitCancelled: false, unit: timer }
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
    const owners = readRestartMarks(stateDir).filter(mark => mark.unit === timer)
    const files = owners.map(mark => restartMarkFile(stateDir, mark.sessionId))
    if (unit === globalRestartUnit(cfg)) files.push(globalRestartFile(stateDir))
    for (const file of files) {
      try {
        rmSync(file, { force: true })
      } catch {
        // 记账删不掉不影响取消结果。
      }
    }
  }
  if (cancelled) say(`已取消重启：${unit}.timer`)
  return { ok: true, cancelled, waitCancelled: false, unit: timer }
}


const coordinators = new Map()
const activePhases = new Set(['waiting', 'preparing', 'scheduled', 'cancelling'])
const WHILE_SCHEDULED = ['active', 'activating']

function assertSession(sessionId) {
  if (typeof sessionId !== 'string' || sessionId === '') throw new Error('拿不到会话 id。')
}

function createCoordinator(ctx, stateDir, cfg) {
  let task = null
  let timer
  let scheduling
  let cancelling
  let lastUnits
  let disposed = false

  function transition(phase, fields = {}) {
    task = { ...task, ...fields, phase, updatedAt: localIso() }
    return task
  }

  function stopPolling() {
    clearInterval(timer)
    timer = undefined
    if (task?.deadline && stateDir) {
      try {
        rmSync(waitFile(stateDir, task.sessionId), { force: true })
      } catch {
        // The coordinator owns the live wait. The file is a compatibility record.
      }
    }
  }

  function audit(action, result, sessionId = task?.sessionId) {
    if (cfg.auditLog !== false) appendAudit(stateDir, { action, result, sessionId, taskId: task?.id })
  }

  function knownTimer(units) {
    const row = units?.find(row => row.unit.endsWith('.timer') && WHILE_SCHEDULED.includes(row.active))
    if (!row) return null
    const mark = readRestartMarks(stateDir).find(mark => mark.unit === row.unit)
    return {
      ...mark,
      id: mark?.id ?? `timer:${row.unit}:${mark?.scheduledAt || mark?.at || ''}`,
      phase: 'scheduled',
      unit: row.unit,
    }
  }

  function observe(units) {
    if (cancelling || task?.phase === 'preparing') return task
    const live = knownTimer(units)
    if (live) {
      if (task?.phase === 'scheduled' && task.unit === live.unit) return task
      if (task?.phase === 'waiting') stopPolling()
      task = live
    } else if (task?.phase === 'scheduled' && units) {
      transition('finished')
    } else if (!task && units === undefined) {
      const mark = readRestartMarks(stateDir).find(mark => Date.parse(mark.at) > Date.now())
      if (mark) return { ...mark, id: mark.id ?? `timer:${mark.unit}:${mark.at}`, phase: 'scheduled' }
    }
    return task
  }

  function duplicate(busy) {
    return {
      ok: false, reason: task?.phase === 'scheduled' ? 'already-scheduled' : 'restart-in-progress',
      task, busy, unit: task?.unit, at: task?.at, by: task?.sessionId,
    }
  }

  async function schedule(options, run) {
    stopPolling()
    transition('preparing')
    const id = task.id
    scheduling = scheduleRestart(cfg, run, {
      ...options, stateDir, id, maySchedule: () => !disposed && task?.id === id && task.phase === 'preparing',
    }).catch(() => ({ ok: false, reason: 'schedule-failed' }))
    const result = await scheduling
    scheduling = undefined
    if (task.id !== id || task.phase !== 'preparing') return { ok: false, reason: 'cancelled', task }
    if (result.ok) {
      transition('scheduled', { unit: result.unit, at: result.at })
      audit('restart', options.force ? 'forced' : 'scheduled')
    } else if (result.reason === 'already-scheduled') {
      task = knownTimer([{ unit: result.unit, active: 'active' }])
    } else {
      transition(result.reason === 'cancelled' ? 'cancelled' : 'failed', { reason: result.reason })
      audit('restart', result.reason)
    }
    return { ...result, task }
  }

  function beginWait(options, run) {
    const { sessionId, seconds } = options
    const deadline = Date.now() + Math.max(0.02, cfg.waitMaxMinutes) * 60_000
    const pollSeconds = Math.max(1, cfg.waitPollSeconds)
    transition('waiting', { deadline: new Date(deadline).toISOString(), pollSeconds })
    if (stateDir) {
      try {
        writeState(waitFile(stateDir, sessionId), task)
      } catch {
        // The live state remains visible through the route and tool.
      }
    }
    const id = task.id
    const tick = async () => {
      if (disposed || task?.id !== id || task.phase !== 'waiting') return
      if (Date.now() >= deadline) {
        stopPolling()
        transition('timed-out')
        audit('restart', 'wait-timeout')
        options.onTimeout?.(probeBusy(ctx, sessionId))
      } else {
        const busy = probeBusy(ctx, sessionId)
        if (busy.length === 0 && busy.available !== false) {
          const scheduled = await schedule(options, run)
          options.onScheduled?.(scheduled)
        }
      }
    }
    timer = setInterval(() => { void tick() }, pollSeconds * 1000)
    timer.unref?.()
    audit('restart', 'waiting')
    return { waiting: true, deadline: task.deadline, seconds, task }
  }

  function start(options, busy, wait, run = activeRunner) {
    assertSession(options.sessionId)
    if (disposed) return { ok: false, reason: 'unavailable', busy, task }
    if (cancelling || activePhases.has(task?.phase)) return duplicate(busy)
    if (!cfg.allowScheduleRestart) return { ok: false, reason: 'disabled', busy, task }

    const seconds = clampSeconds(options.seconds, cfg.restartDelaySeconds)
    task = { id: randomUUID(), sessionId: options.sessionId, seconds, startedAt: localIso() }
    const request = { ...options, seconds }
    if (wait) {
      const waiting = beginWait(request, run)
      return { ok: true, reason: 'waiting', guarded: 'wait', busy, waitUntil: waiting.deadline, ...waiting }
    }
    return schedule(request, run).then(result => ({ ...result, busy }))
  }

  return {
    async state() {
      if (scheduling || cancelling) return { units: lastUnits, task }
      const before = task
      const units = await queryRestartUnits(cfg)
      if (before !== task) return { units: lastUnits, task }
      lastUnits = units
      return { units, task: observe(units) }
    },
    async request(options) {
      assertSession(options.sessionId)
      const busy = probeBusy(ctx, options.sessionId)
      if (task?.phase === 'scheduled' && (!task.at || Date.parse(task.at) <= Date.now())) await this.state()
      if (cancelling || activePhases.has(task?.phase)) return duplicate(busy)
      const verdict = guardVerdict(cfg, busy)
      if (verdict === 'block' && options.force !== true && options.wait !== true) {
        const reason = busy.available === false ? 'busy-state-unavailable' : 'busy'
        audit('restart', reason, options.sessionId)
        const message = busy.available === false ? '暂时无法读取会话忙闲状态。' : describeBusy(busy)
        return { ok: false, reason, guarded: 'block', busy, message, task }
      }
      return start(options, busy, options.wait === true || (verdict === 'wait' && options.force !== true))
    },
    wait(options) {
      return start(options, [], true, options.run)
    },
    async cancel(sessionId, id) {
      assertSession(sessionId)
      if (cancelling) return { ok: false, reason: 'cancel-in-progress', task }
      if (!activePhases.has(task?.phase)) await this.state()
      if (cancelling) return { ok: false, reason: 'cancel-in-progress', task }
      if (id && id !== task?.id) return { ok: false, reason: 'task-changed', task }
      if (task?.phase === 'waiting') {
        stopPolling()
        transition('cancelled')
        audit('cancel', 'cancelled', sessionId)
        return { ok: true, cancelled: false, waitCancelled: true, task }
      }

      const pending = scheduling
      const previous = task
      const unit = task?.phase === 'scheduled' ? task.unit : undefined
      if (task) transition('cancelling')
      let scheduled
      const operation = async () => {
        scheduled = await pending
        if (scheduled?.reason === 'cancelled') return { ok: true, cancelled: false, waitCancelled: false }
        return cancelTimer(cfg, activeRunner, sessionId, stateDir, unit ?? scheduled?.unit)
      }
      cancelling = operation()
      const result = await cancelling.finally(() => { cancelling = undefined })
      if (task?.phase === 'cancelling') {
        if (result.ok) transition('cancelled')
        else if (previous.phase === 'scheduled' || pending) {
          transition('scheduled', { unit: scheduled?.unit ?? result.unit, at: scheduled?.at ?? previous.at, reason: result.reason })
        } else task = previous
      }
      audit('cancel', result.ok ? 'cancelled' : result.reason, sessionId)
      return { ...result, task }
    },
    stopWait(sessionId) {
      if (task?.phase !== 'waiting' || (sessionId && task.sessionId !== sessionId)) return false
      stopPolling()
      transition('cancelled')
      return true
    },
    dispose() {
      disposed = true
      stopPolling()
      if (task?.phase === 'waiting') transition('cancelled')
      return cancelling ?? scheduling
    },
  }
}

export function restartService(ctx, stateDir, cfg) {
  const key = resolve(stateDir || '.')
  if (!coordinators.has(key)) {
    const service = createCoordinator(ctx, stateDir, cfg)
    coordinators.set(key, service)
    const dispose = service.dispose
    service.dispose = () => {
      const release = () => {
        if (coordinators.get(key) === service) coordinators.delete(key)
      }
      const pending = dispose()
      if (pending) void pending.then(release, release)
      else release()
    }
  }
  return coordinators.get(key)
}

// Compatibility exports for callers that use the host-side helpers directly.
export function startRestartWait(options) {
  return restartService(options.ctx, options.stateDir, options.cfg).wait(options)
}

export function stopRestartWait(sessionId, stateDir = '') {
  return coordinators.get(resolve(stateDir || '.'))?.stopWait(sessionId) ?? false
}

export function stopAllWaits(stateDir = '') {
  coordinators.get(resolve(stateDir || '.'))?.dispose()
}

export async function cancelRestart(cfg, run, sessionId, stateDir = '') {
  const service = coordinators.get(resolve(stateDir || '.'))
  if (service && (run === undefined || run === activeRunner)) return service.cancel(sessionId)
  return cancelTimer(cfg, run, sessionId, stateDir)
}
