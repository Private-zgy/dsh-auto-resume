import React from 'react'
import { countdownOf } from './format.js'
import { usePulseAnchor } from './pulse-anchor.js'
import { PULSE_W, PULSE_H, PULSE_R, PULSE_LEN, pulseStyles } from './pulse-styles.js'
import { cancelScheduledRestart, restartTask, snapshotHub, taskLabel, useSnapshot } from './snapshot.js'

const h = React.createElement

/** 显示全局重启倒计时，生命周期由 DSH 外壳插槽管理。 */
export function RestartPulse({ t }) {
  const { data, pending } = useSnapshot()
  const [, tick] = React.useState(0)
  const [mutedAt, setMutedAt] = React.useState(undefined)
  const [cancelling, setCancelling] = React.useState(false)
  const [failedAt, setFailedAt] = React.useState(undefined)
  const now = Date.now() + snapshotHub.clockOffset
  const live = restartTask(data, pending, now)
  const visible = live !== undefined && live.phase !== 'cancelled' && live.phase !== 'finished'
  const ticking = visible && (live.phase === 'scheduled' || live.phase === 'waiting')
  const identity = live?.id ?? live?.at ?? live?.deadline ?? live?.phase
  const collapsed = identity !== undefined && mutedAt === identity
  const anchor = usePulseAnchor(visible, collapsed)
  const focusControl = React.useRef(false)
  React.useLayoutEffect(() => {
    if (!focusControl.current || !anchor.current) return
    focusControl.current = false
    const control = collapsed ? anchor.current : anchor.current.querySelector('[data-ar-dismiss]')
    control?.focus({ preventScroll: true })
  }, [collapsed, anchor])

  React.useEffect(() => {
    if (!ticking) return
    const timer = setInterval(() => tick(value => value + 1), 1000)
    return () => clearInterval(timer)
  }, [ticking])

  if (!visible) return null
  const terminal = live.phase === 'failed' || live.phase === 'timed-out'
  const end = Date.parse(live.phase === 'waiting' ? live.deadline : live.at)
  const left = Number.isFinite(end) ? Math.max(0, Math.ceil((end - now) / 1000)) : undefined
  const label = taskLabel(live, t)
  const total = live.seconds > 0 ? live.seconds : data?.config?.restartDelaySeconds ?? 45
  const ratio = Math.min(1, (left ?? 0) / total)

  if (collapsed) {
    return h('button', {
      type: 'button',
      ref: anchor,
      className: 'ar-restart-surface',
      style: pulseStyles.pulse,
      'data-auto-resume': 'pulse-pill',
      'aria-expanded': false,
      onClick: () => {
        focusControl.current = true
        setMutedAt(undefined)
      },
    }, left === undefined ? label : `${label} ${countdownOf(left)}`)
  }

  const cancel = async () => {
    setCancelling(true)
    setFailedAt(undefined)
    try {
      if (!await cancelScheduledRestart(live.sessionId || 'global', live)) setFailedAt(identity)
    } finally {
      setCancelling(false)
    }
  }

  const rect = {
    x: 1, y: 1, width: PULSE_W - 2, height: PULSE_H - 2,
    rx: PULSE_R, ry: PULSE_R, fill: 'none',
  }
  return h('div', { ref: anchor, className: 'ar-restart-surface', style: pulseStyles.glow, 'data-auto-resume': 'pulse' },
    h('svg', {
      width: '100%', height: '100%', viewBox: `0 0 ${PULSE_W} ${PULSE_H}`,
      preserveAspectRatio: 'none', 'aria-hidden': true, style: pulseStyles.glowSvg,
    },
    h('rect', { ...rect, stroke: 'rgba(127,127,127,.16)' }),
    h('rect', {
      ...rect,
      stroke: `hsl(${Math.round(140 * ratio)} 85% 58%)`,
      strokeWidth: 2,
      strokeDasharray: `${PULSE_LEN} ${PULSE_LEN}`,
      strokeDashoffset: PULSE_LEN * (1 - ratio),
      strokeLinecap: 'round',
      className: 'ar-restart-progress',
    })),
    h('span', { style: pulseStyles.glowTitle, role: 'status' },
      h('span', { style: pulseStyles.glowDot }),
      label),
    left !== undefined ? h('span', { style: pulseStyles.glowClock, className: 'ar-restart-clock' }, countdownOf(left)) : null,
    h('div', { style: pulseStyles.glowFoot },
      h('span', { className: 'ar-restart-actions' },
        terminal ? null : h('button', {
          type: 'button', style: pulseStyles.glowLink, disabled: cancelling || live.phase === 'cancelling', onClick: cancel,
        }, t('pulse.cancel')),
        h('button', {
          type: 'button', style: pulseStyles.glowLink, 'data-ar-dismiss': true, 'aria-expanded': true,
          onClick: () => {
            focusControl.current = true
            setMutedAt(identity)
          },
        }, t('pulse.dismiss'))),
      failedAt === identity
        ? h('span', { role: 'alert', style: { color: 'var(--dsw-alias-state-warn-label)' } }, t('pulse.cancelFail'))
        : null))
}
