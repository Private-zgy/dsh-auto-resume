import React from 'react'
import { badgeOf, clockOf, countdownOf, elapsedOf, remainingOf, shortId, timeOf } from './format.js'
import { applyRestartResponse, cancelScheduledRestart, restartTask, snapshotHub, taskLabel, useSnapshot } from './snapshot.js'
import { styles } from './styles.js'

const DISARM_ROUTE = '/api/auto-resume.disarm'
const RESTART_ROUTE = '/api/auto-resume.restart'
const WAIT_ROUTE = '/api/auto-resume.wait'
const h = React.createElement

function PrimaryButton({ label, onClick, disabled, warn }) {
  const base = warn === true ? styles.buttonPrimaryWarn : styles.buttonPrimary
  const rest = warn === true ? 'transparent' : 'var(--dsw-alias-button-primary-fill)'
  const hover = warn === true ? 'var(--dsw-alias-interactive-bg-hover-danger)' : 'var(--dsw-alias-button-primary-hover)'
  return h('button', {
    type: 'button',
    disabled: disabled === true,
    style: { ...base, opacity: disabled === true ? 0.5 : 1 },
    onClick,
    onMouseEnter: event => { if (disabled !== true) event.currentTarget.style.background = hover },
    onMouseLeave: event => { event.currentTarget.style.background = rest },
  }, label)
}

/** 折叠区：默认收起，点标题展开——次要信息不抢焦点。 */
function Fold({ title, count, children }) {
  const [open, setOpen] = React.useState(false)
  return h('div', { style: styles.fold },
    h('button', {
      type: 'button',
      style: styles.foldHead,
      onClick: () => setOpen(value => !value),
    },
      h('span', null, title),
      count !== undefined ? h('span', { style: styles.foldCount }, String(count)) : null,
      h('span', { style: styles.foldArrow }, open ? '▾' : '▸')),
    open ? h('div', { style: styles.foldBody }, children) : null)
}

function NoteCard({ entry, t, now, onDisarm, busy }) {
  const badge = badgeOf(entry.status, t)
  const canDisarm = entry.status === 'armed'
  const checks = entry.checks !== undefined && Array.isArray(entry.checks) ? entry.checks : []
  return h('div', { style: styles.card },
    h('span', { style: styles.label }, t('field.note')),
    h('span', { style: styles.value }, entry.note || '—'),

    h('span', { style: styles.label }, t('field.checks')),
    h('span', { style: styles.value },
      checks.length > 0
        ? checks.map((check, index) => h('div', { key: index }, `${index + 1}. ${check}`))
        : t('noChecks')),

    h('span', { style: styles.label }, t('field.armedAt')),
    h('span', { style: styles.mono },
      `${timeOf(entry.armedAt)} · ${entry.status === 'armed' ? remainingOf(entry.expiresAt, now, t) : badge.text}`),

    entry.lastError !== undefined
      ? h('span', { style: styles.label }, t('field.error'))
      : null,
    entry.lastError !== undefined
      ? h('span', { style: styles.mono }, entry.lastError)
      : null,

    h('span', { style: styles.label }, ''),
    h('span', { style: { display: 'flex', gap: 8, alignItems: 'center', flexWrap: 'wrap' } },
      canDisarm
        ? h('button', {
            type: 'button',
            style: styles.buttonDanger,
            disabled: busy,
            onClick: () => onDisarm(entry.sessionId),
          }, t('action.disarm'))
        : h('span', { style: badge.style }, badge.text)),
  )
}

// ── 唤醒卡片 ────────────────────────────────────────────────────────────
// 宿主把用户消息的原文交给 `conversation.user.text` 的规则链解析，命中后
// 由 `conversation.user.text.node` 里同 key 的组件渲染。我们只认领
// 「[auto-resume] dsh 刚刚重启过」开头的那一条，把它排成卡片；原文一个字
// 都不删，只是重新排版。

/** 会话视图里的「重启续航」标签页。 */
export function AutoResumeView(props) {
  const { sessionId, t } = props
  const { data, pending, error, reload } = useSnapshot()
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState(undefined)
  const [, tick] = React.useState(0)
  const now = Date.now()

  // 秒级 tick：倒计时要动，不能等 30 秒才刷一次。
  React.useEffect(() => {
    const timer = setInterval(() => tick(value => value + 1), 1000)
    return () => clearInterval(timer)
  }, [])

  const entries = data !== undefined && Array.isArray(data.entries) ? data.entries : []
  const mine = entries.find(entry => entry.sessionId === sessionId)
  const others = entries.filter(entry => entry.sessionId !== sessionId)
  const config = data !== undefined ? data.config : undefined

  const disarm = React.useCallback(async target => {
    setBusy(true)
    try {
      await fetch(DISARM_ROUTE, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ sessionId: target }),
      })
      reload()
    } finally {
      setBusy(false)
    }
  }, [reload])

  const post = React.useCallback(async (route, body) => {
    setBusy(true)
    try {
      const response = await fetch(route, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      })
      const payload = await response.json().catch(() => undefined)
      setNotice(payload !== undefined && typeof payload.message === 'string'
        ? payload.message
        : payload !== undefined && payload.ok === false
          ? `失败：${payload.reason ?? payload.error ?? '未知原因'}`
          : undefined)
      return payload
    } catch (failure) {
      setNotice(`请求失败：${failure instanceof Error ? failure.message : String(failure)}`)
      return undefined
    } finally {
      setBusy(false)
    }
  }, [])

  const scheduleRestart = React.useCallback(async () => {
    const payload = await post(RESTART_ROUTE, {
      sessionId,
      delaySeconds: config !== undefined ? config.restartDelaySeconds : 45,
      // 是主人亲手点的，就别让 10 分钟冷却把人拦住；忙会话的守卫照旧生效。
      manual: true,
    })
    applyRestartResponse(payload, sessionId)
    reload()
  }, [post, sessionId, config, reload])

  const serverNow = now + snapshotHub.clockOffset
  const task = restartTask(data, pending, serverNow)
  const liveTimer = task?.phase === 'scheduled' ? task : undefined
  const inProgress = ['waiting', 'preparing', 'cancelling'].includes(task?.phase)
  const cancelRestart = async () => {
    setBusy(true)
    setNotice(undefined)
    try {
      if (!await cancelScheduledRestart(sessionId, task)) {
        setNotice(t('pulse.cancelFail'))
      }
    } finally {
      setBusy(false)
    }
  }

  const waitRestart = React.useCallback(() => {
    void post(WAIT_ROUTE, {
      sessionId,
      delaySeconds: config !== undefined ? config.restartDelaySeconds : 45,
      manual: true,
    }).then(payload => {
      applyRestartResponse(payload, sessionId)
      reload()
    })
  }, [post, sessionId, config, reload])

  const status = mine === undefined ? 'none' : mine.status
  const badge = badgeOf(status, t)

  const restarts = data !== undefined && Array.isArray(data.restarts) ? data.restarts : []
  const myRestart = restarts.find(item => item.sessionId === sessionId)
  const busyList = data !== undefined && Array.isArray(data.busy) ? data.busy : []
  const waitLeft = task?.phase === 'waiting' ? Math.max(0, Math.ceil((Date.parse(task.deadline) - serverNow) / 1000)) : 0
  const secondsLeft = liveTimer === undefined
    ? 0
    : Math.max(0, Math.ceil((Date.parse(liveTimer.at) - serverNow) / 1000))
  const canSchedule = config !== undefined && config.allowScheduleRestart !== false
  const waitSeconds = config !== undefined ? config.restartDelaySeconds : 45
  const auditRows = data !== undefined && Array.isArray(data.audit) ? data.audit : []
  // 进度条的分母：排的时候记下的总秒数；老记录没带就用默认值兜底。
  const totalSeconds = liveTimer !== undefined && typeof liveTimer.seconds === 'number' && liveTimer.seconds > 0
    ? liveTimer.seconds
    : waitSeconds
  const leftRatio = liveTimer === undefined
    ? 0
    : Math.min(1, Math.max(0, secondsLeft / Math.max(1, totalSeconds)))

  // ── 顶部状态卡：一屏只讲一件事，三种形态互斥 ──
  const hero = liveTimer !== undefined && Number.isFinite(secondsLeft)
    ? h('div', { style: styles.heroLive },
        h('div', { style: styles.heroTop },
          h('span', { style: styles.heroDotLive }),
          h('span', { style: styles.heroKicker }, t('restart.countdown', { seconds: secondsLeft })),
          h('span', { style: styles.heroAt }, t('hero.at', { time: clockOf(liveTimer.at) }))),
        h('div', { style: styles.heroClock },
          countdownOf(secondsLeft),
          h('span', { style: styles.heroClockUnit }, t('hero.until'))),
        h('div', { style: styles.heroBar },
          h('div', { style: { ...styles.heroBarFill, width: `${Math.round(leftRatio * 100)}%` } })),
        h('p', { style: styles.heroNote },
          liveTimer.sessionId !== undefined && liveTimer.sessionId !== ''
            ? `${liveTimer.unit} · ${t('hero.owner', { id: shortId(liveTimer.sessionId) })}`
            : liveTimer.unit),
        h('div', { style: styles.heroActions },
          h(PrimaryButton, {
            label: t('action.cancelRestart'),
            onClick: cancelRestart,
            disabled: busy,
            warn: true,
          })))
    : inProgress || liveTimer
      ? h('div', { style: styles.heroLive },
          h('div', { style: styles.heroTop },
            h('span', { style: styles.heroDotLive }),
            h('span', { style: styles.heroKicker }, taskLabel(task, t))),
          task.phase === 'waiting' ? h('div', { style: styles.heroClock }, countdownOf(waitLeft)) : null,
          task.phase === 'waiting' ? h('p', { style: styles.heroNote }, t('wait.detail', { poll: task.pollSeconds ?? config?.waitPollSeconds ?? 10 })) : null,
          h('div', { style: styles.heroActions },
            h(PrimaryButton, {
              label: t('action.cancelRestart'),
              onClick: cancelRestart,
              disabled: busy || task.phase === 'cancelling',
              warn: true,
            })))
      : h('div', { style: styles.hero },
          h('div', { style: styles.heroTop },
            h('span', { style: styles.heroDotIdle }),
            h('span', { style: styles.heroKicker }, task ? taskLabel(task, t)
              : data?.restartUnitsAvailable === false ? t('restart.stateUnavailable') : t('hero.idle'))),
          h('p', { style: styles.heroNote },
            myRestart !== undefined && myRestart.live !== true
              ? t('restart.done')
              : canSchedule
                ? t('hero.idleHint', { seconds: waitSeconds })
                : t('restart.off')),
          h('div', { style: styles.heroActions },
            canSchedule
              ? h(PrimaryButton, {
                  label: t('action.restartAfter', { seconds: waitSeconds }),
                  onClick: scheduleRestart,
                  disabled: busy,
                })
              : null,
            canSchedule && busyList.length > 0
              ? h('button', {
                  type: 'button',
                  style: styles.button,
                  disabled: busy,
                  onClick: waitRestart,
                }, t('action.waitRestart'))
              : null),
          data?.busyAvailable === false
            ? h('p', { style: styles.heroNote }, t('busy.unavailable'))
            : busyList.length > 0
            ? h('p', { style: styles.heroNote }, t('busy.title', { count: busyList.length }))
            : null)

  return h('div', { style: styles.root },
    h('div', { style: styles.inner },
      h('div', { style: styles.headRow },
        h('h2', { style: styles.title }, t('view.label')),
        h('span', { style: badge.style }, badge.text),
        h('button', {
          type: 'button',
          style: { ...styles.button, marginLeft: 'auto' },
          onClick: reload,
        }, t('action.reload'))),

      // 上次重启与已运行时长：回答「下一次之前，上一次是什么时候」。
      data !== undefined && typeof data.bootAt === 'string'
        ? h('p', { style: { ...styles.hint, margin: '8px 0 14px' } },
            t('hero.boot', { time: clockOf(data.bootAt), uptime: elapsedOf(data.uptimeSeconds) }))
        : null,

      error !== undefined ? h('p', { style: styles.hint }, t('failed')) : null,

      notice !== undefined ? h('p', { style: styles.notice }, notice) : null,

      hero,

      h('section', { style: { marginTop: 6 } },
        h('h3', { style: styles.sectionTitle }, t('section.mine')),
        mine !== undefined
          ? h(NoteCard, { entry: mine, t, now, onDisarm: disarm, busy })
          : h('div', { style: styles.empty },
              h('div', null, t('empty.mine')),
              h('div', { style: { color: 'var(--dsw-alias-label-tertiary)', marginTop: 8 } }, t('empty.hint')))),

      // 次要信息全部收进折叠区，默认不占视觉重量。
      busyList.length > 0
        ? h(Fold, { title: t('fold.busy'), count: busyList.length },
            busyList.map(item => h('div', { key: item.id, style: styles.auditRow },
              h('span', { style: styles.auditTs }, shortId(item.id)),
              h('span', null, `${(item.reasons ?? []).map(reason => t(`reason.${reason}`)).join('+')} · ${item.cwd === '' ? '—' : item.cwd}`))))
        : null,

      others.length > 0
        ? h(Fold, { title: t('fold.others'), count: others.length },
            others.map(entry => h('div', { key: entry.sessionId, style: { display: 'flex', flexDirection: 'column', gap: 4 } },
              h('div', { style: styles.rowHead },
                h('span', { style: styles.mono }, entry.sessionId),
                h('span', { style: badgeOf(entry.status, t).style }, badgeOf(entry.status, t).text),
                entry.status === 'armed'
                  ? h('button', {
                      type: 'button',
                      style: { ...styles.buttonDanger, marginLeft: 'auto' },
                      disabled: busy,
                      onClick: () => disarm(entry.sessionId),
                    }, t('action.disarm'))
                  : null),
              h('div', { style: styles.hint }, entry.note || '—'))))
        : null,

      auditRows.length > 0
        ? h(Fold, { title: t('fold.audit'), count: auditRows.length },
            auditRows.slice(-12).reverse().map((row, index) => h('div', { key: index, style: styles.auditRow },
              h('span', { style: styles.auditTs }, clockOf(row.ts)),
              h('span', null, `${shortId(row.sessionId)} · ${row.result ?? ''}${row.detail !== undefined ? ` · ${row.detail}` : ''}`))))
        : null,

      data === undefined && error === undefined
        ? h('p', { style: styles.hint }, t('loading'))
        : null,
    ))
}
