import React from 'react'

const STATE_ROUTE = '/api/auto-resume.state'
const CANCEL_ROUTE = '/api/auto-resume.cancel'
const POLL_MS = 4000

// 快照单例：标签页和会话里的卡片共用一条轮询，免得每个插槽实例各开一份。
export const snapshotHub = {
  data: undefined,
  clockOffset: 0,
  // 手动排上后本地先起表的那一条（标签页与卡片共用，取消时两边一起清）。
  pending: undefined,
  error: undefined,
  listeners: new Set(),
  timer: undefined,
  controller: undefined,
  publish() {
    for (const listener of this.listeners) listener()
  },
  start() {
    if (this.controller !== undefined || this.listeners.size === 0) return
    const controller = new AbortController()
    this.controller = controller
    const load = async () => {
      try {
        const response = await fetch(STATE_ROUTE, { signal: controller.signal, headers: { accept: 'application/json' } })
        if (!response.ok) throw new Error(`HTTP ${response.status}`)
        const data = await response.json()
        if (controller.signal.aborted) return
        this.data = data
        if (Number.isFinite(data.serverNow)) this.clockOffset = data.serverNow - Date.now()
        if (Object.hasOwn(data, 'task') || (this.pending !== undefined && data.restartUnitsAvailable === true &&
            Array.isArray(data.restartUnits) &&
            !data.restartUnits.some(row => row.unit === this.pending.unit && row.active === 'active'))) {
          this.pending = undefined
        }
        this.error = undefined
      } catch (failure) {
        if (controller.signal.aborted) return
        this.error = failure instanceof Error ? failure.message : String(failure)
      }
      this.publish()
      if (!controller.signal.aborted) this.timer = setTimeout(load, POLL_MS)
    }
    void load()
  },
  refresh() {
    clearTimeout(this.timer)
    this.timer = undefined
    if (this.controller !== undefined) {
      this.controller.abort()
      this.controller = undefined
    }
    this.start()
  },
  subscribe(listener) {
    this.listeners.add(listener)
    this.start()
    return () => {
      this.listeners.delete(listener)
      if (this.listeners.size === 0) {
        if (this.controller !== undefined) this.controller.abort()
        this.controller = undefined
        clearTimeout(this.timer)
        this.timer = undefined
      }
    }
  },
}

export function scheduledRestart(data, pending, now) {
  const restarts = Array.isArray(data?.restarts) ? data.restarts : []
  const future = item => item !== undefined && Date.parse(item.at) > now
  return restarts.find(item => item.live === true && future(item))
    ?? (future(pending) ? pending : undefined)
    ?? (data?.restartUnitsAvailable !== true ? restarts.find(future) : undefined)
}

export function restartTask(data, pending, now) {
  if (pending?.phase) return pending
  if (data && Object.hasOwn(data, 'task')) return data.task ?? undefined
  const scheduled = scheduledRestart(data, pending, now)
  if (scheduled) return { ...scheduled, phase: 'scheduled' }
  const waiting = data?.waits?.[0]
  if (waiting) return { ...waiting, phase: 'waiting' }
}

export function taskLabel(task, t) {
  switch (task?.phase) {
    case 'waiting': return t('hero.waiting')
    case 'preparing': return t('restart.preparing')
    case 'cancelling': return t('restart.cancelling')
    case 'cancelled': return t('restart.cancelled')
    case 'timed-out': return t('restart.timedOut')
    case 'failed': return t('restart.failed')
    case 'finished': return t('restart.done')
    default: return t('pulse.pending')
  }
}

export function applyRestartResponse(payload, sessionId) {
  if (payload?.task) {
    snapshotHub.pending = payload.task
  } else if (payload?.ok && typeof payload.at === 'string') {
    const { at, unit, seconds } = payload
    snapshotHub.pending = { sessionId, unit, at, seconds }
  } else return
  snapshotHub.publish()
}

export async function cancelScheduledRestart(sessionId, restart) {
  try {
    const response = await fetch(CANCEL_ROUTE, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sessionId, taskId: restart?.id }),
    })
    const payload = await response.json()
    if (!response.ok || payload?.ok !== true) return false
    snapshotHub.pending = payload.task ?? undefined
    const data = snapshotHub.data
    if (data !== undefined) {
      snapshotHub.data = {
        ...data,
        ...(Object.hasOwn(payload, 'task') ? { task: payload.task } : {}),
        restarts: (data.restarts ?? []).filter(item => restart === undefined || item.at !== restart.at),
        waits: (data.waits ?? []).filter(item => item.sessionId !== sessionId),
      }
    }
    snapshotHub.publish()
    return true
  } catch {
    return false
  } finally {
    snapshotHub.refresh()
  }
}

const reloadSnapshot = () => snapshotHub.refresh()

/**
 * 轮询便条快照（全页共用一份轮询）。
 * @returns 快照状态
 */
export function useSnapshot() {
  const [, bump] = React.useState(0)
  React.useEffect(() => {
    const update = () => bump(value => value + 1)
    const unsubscribe = snapshotHub.subscribe(update)
    update()
    return unsubscribe
  }, [])
  return {
    data: snapshotHub.data,
    pending: snapshotHub.pending,
    error: snapshotHub.error,
    reload: reloadSnapshot,
  }
}
