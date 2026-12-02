/**
 * Browser half of the Auto Resume bundle: a `conversation.view` tab that shows
 * whether this Session is armed for the next restart, how long the note stays
 * valid, and lets the operator disarm it with one click.
 *
 * All data comes from two Host routes registered by the server half:
 * - `GET  /api/auto-resume.state`  → notes + effective config
 * - `POST /api/auto-resume.disarm` → { sessionId }
 * The tab polls the state route every few seconds; nothing else is fetched.
 */
window.__ModuleLoader__.load({
  id: '@local/auto-resume',
  factory(require) {
    const React = require('react')
    const h = React.createElement
    const NS = 'auto-resume'
    const STATE_ROUTE = '/api/auto-resume.state'
    const DISARM_ROUTE = '/api/auto-resume.disarm'
    const RESTART_ROUTE = '/api/auto-resume.restart'
    const CANCEL_ROUTE = '/api/auto-resume.cancel'
    const WAIT_ROUTE = '/api/auto-resume.wait'
    const POLL_MS = 4000

    /** 宿主若暴露 react-dom，就用 portal 把浮层挂到 body，摆脱 header 的层叠上下文。 */
    let createPortal
    try {
      createPortal = require('react-dom').createPortal
    } catch {
      createPortal = undefined
    }

    const zh = {
      'view.label': '重启续航',
      'section.mine': '本会话',
      'section.others': '其它会话的便条',
      'status.armed': '已挂便条',
      'status.resumed': '已唤醒过',
      'status.expired': '已过期',
      'status.skipped': '已跳过',
      'status.none': '未挂便条',
      'field.note': '重启后要做的事',
      'field.checks': '唤醒后先自查',
      'field.armedAt': '开始计时',
      'field.expiresAt': '有效期至',
      'field.remaining': '剩余',
      'field.session': '会话',
      'field.error': '上次失败原因',
      'field.attempts': '尝试次数',
      'action.disarm': '撤销便条',
      'action.reload': '刷新',
      'action.restartNow': '现在重启',
      'action.waitRestart': '等空闲后重启',
      'restart.global': '重启是全局的：一台机器同时只排一次，谁先排谁生效，别的会话想排会被告知已经排着。',
      'restart.owner': '这次是会话 {id} 排的，任何会话都能取消。',
      'busy.title': '有 {count} 个会话正在忙，重启会掐断它们',
      'busy.item': '{id} · {why} · {cwd}',
      'busy.none': '现在没有别的会话在跑，重启不会打断谁。',
      'wait.countdown': '等到空闲就重启，最多再等 {seconds} 秒',
      'wait.detail': '每 {poll} 秒探一次；别的会话一空就排上，超时自动放弃，期间重启不会打断任何人。',
      'reason.turn': '在跑轮次',
      'reason.terminal': '终端有活',
      'action.cancelRestart': '取消重启',
      'section.restart': '重启',
      'restart.countdown': '{seconds} 秒后重启 dsh',
      'restart.hint': '点一下就在 {seconds} 秒后重启 dsh（顺带给本会话留便条）；到点前可以取消。',
      'restart.off': '配置里关掉了排重启（allowScheduleRestart=false），只能由主人手动重启。',
      'restart.done': '这次重启已经执行过了。',
      'restart.needNote': '先在「重启后要做的事」里写清计划，重启后本会话才会自己醒来。',
      'empty.mine': '本会话还没有挂便条。dsh 重启后它会一直躺着，直到你或某个任务来投递消息。',
      'empty.hint': '想让它重启后自己醒来，让模型调用 auto_resume（action=arm）写下计划即可。',
      'empty.others': '没有其它会话挂着便条。',
      'loading': '读取中…',
      'failed': '读取失败，稍后自动重试。',
      'remaining.forever': '不限',
      'remaining.expired': '已过期',
      'count': '单次启动最多唤醒 {max} 张，便条有效期 {minutes} 分钟',
      'noChecks': '（用默认的自查三项）',
      'checksMore': '另有 {count} 项',
      'mine.tag': '本会话',
      'wake.title': '重启后的自动唤醒',
      'fold.plan': '重启前留下的计划',
      'fold.checks': '先按这个顺序自查',
      'fold.empty': '（这条唤醒的正文没挂载上来）',
      'chip.restarting': '{left} 秒后重启',
      'chip.waiting': '等 {count} 个会话空下来',
      'chip.armed': '{count} 张便条待唤醒',
      'pulse.pending': 'dsh 即将重启',
      'pulse.left': '还有 {time}',
      'pulse.cancel': '取消重启',
      'pulse.cancelFail': '取消失败',
      'pulse.dismiss': '收起',
      'wake.tag': '插件投递',
      'wake.plan': '重启前留下的计划',
      'wake.checks': '唤醒后先自查',
      'hero.idle': '当前没有排着的重启',
      'hero.until': '后重启 dsh',
      'hero.idleHint': '点下面按钮就在 {seconds} 秒后重启 dsh，到点前随时能撤。',
      'hero.waiting': '等空闲后重启',
      'hero.waitLeft': '最多再等 {seconds} 秒',
      'hero.owner': '由会话 {id} 排的，任何会话都能取消',
      'hero.at': '{time} 执行',
      'hero.boot': '上次重启 {time} · 已运行 {uptime}',
      'action.restartAfter': '重启 dsh',
      'fold.busy': '正在忙的会话',
      'fold.others': '其它会话的便条',
      'fold.audit': '最近记录',
      'fold.more': '展开',
      'fold.less': '收起',
      'meta.title': '重启续航',
      'meta.description': '在会话里显示重启便条的状态：本会话是否已安排重启后自动唤醒、有效期还剩多久，并可一键撤销。',
      'meta.detail': 'docs/DETAIL.md',
    }

    const en = {
      'view.label': 'Auto Resume',
      'section.mine': 'This session',
      'section.others': 'Notes from other sessions',
      'status.armed': 'Armed',
      'status.resumed': 'Already woken',
      'status.expired': 'Expired',
      'status.skipped': 'Skipped',
      'status.none': 'Not armed',
      'field.note': 'Plan for after the restart',
      'field.checks': 'Self-checks before continuing',
      'field.armedAt': 'Armed at',
      'field.expiresAt': 'Valid until',
      'field.remaining': 'Remaining',
      'field.session': 'Session',
      'field.error': 'Last failure',
      'field.attempts': 'Attempts',
      'action.disarm': 'Disarm',
      'action.reload': 'Refresh',
      'action.restartNow': 'Restart now',
      'action.waitRestart': 'Restart when idle',
      'restart.global': 'One restart for the whole machine: whoever schedules first owns it; others are told it is taken.',
      'restart.owner': 'Scheduled by session {id}; any session can cancel it.',
      'busy.title': '{count} session(s) are busy — a restart would cut them off',
      'busy.item': '{id} · {why} · {cwd}',
      'busy.none': 'No other session is running; a restart would interrupt nobody.',
      'wait.countdown': 'Restarting once idle; up to {seconds}s more',
      'wait.detail': 'Probing every {poll}s; it fires as soon as the others go idle, gives up on timeout.',
      'reason.turn': 'turn running',
      'reason.terminal': 'terminal busy',
      'action.cancelRestart': 'Cancel restart',
      'section.restart': 'Restart',
      'restart.countdown': 'dsh restarts in {seconds}s',
      'restart.hint': 'One click schedules a restart of dsh in {seconds}s (and leaves a note for this session); cancel any time before it fires.',
      'restart.off': 'Scheduling is disabled (allowScheduleRestart=false); restart dsh manually.',
      'restart.done': 'That restart already ran.',
      'restart.needNote': 'Write the plan first so this session wakes itself after the restart.',
      'empty.mine': 'This session has no note. After a dsh restart it stays dormant until you or a task delivers a message.',
      'empty.hint': 'To have it wake itself, let the model call auto_resume (action=arm) with a plan.',
      'empty.others': 'No other session has a note.',
      'loading': 'Loading…',
      'failed': 'Read failed; retrying shortly.',
      'remaining.forever': 'no limit',
      'remaining.expired': 'expired',
      'count': 'At most {max} wake-ups per boot; notes stay valid for {minutes} minutes',
      'noChecks': '(the default three checks)',
      'checksMore': '{count} more',
      'mine.tag': 'this session',
      'wake.title': 'Woke itself after a restart',
      'fold.plan': 'The plan left before the restart',
      'fold.checks': 'Self-checks, in order',
      'fold.empty': '(this wake message has no loaded body)',
      'chip.restarting': 'restart in {left}s',
      'chip.waiting': 'waiting on {count} session(s)',
      'chip.armed': '{count} note(s) armed',
      'pulse.pending': 'dsh is about to restart',
      'pulse.left': '{time} left',
      'pulse.cancel': 'Cancel restart',
      'pulse.cancelFail': 'Cancel failed',
      'pulse.dismiss': 'Hide',
      'wake.tag': 'delivered by plugin',
      'wake.plan': 'Plan left before the restart',
      'wake.checks': 'Self-check first',
      'hero.idle': 'No restart scheduled',
      'hero.until': 'until dsh restarts',
      'hero.idleHint': 'The button below restarts dsh in {seconds}s; you can cancel any time before it fires.',
      'hero.waiting': 'Restart once idle',
      'hero.waitLeft': 'waiting up to {seconds}s more',
      'hero.owner': 'Scheduled by session {id}; any session can cancel',
      'hero.at': 'fires at {time}',
      'hero.boot': 'Last restart {time} · up {uptime}',
      'action.restartAfter': 'Restart dsh',
      'fold.busy': 'Busy sessions',
      'fold.others': 'Notes from other sessions',
      'fold.audit': 'Recent activity',
      'fold.more': 'show',
      'fold.less': 'hide',
      'meta.title': 'Auto Resume',
      'meta.description': 'Shows restart-note status inside a conversation: whether this session will wake itself after a restart, how long the note stays valid, and a one-click disarm.',
      'meta.detail': 'docs/DETAIL.md',
    }

    /** 卡片尺寸固定，描边环的周长才好算：rect 周长 = 2(w+h) - 8r + 2πr。 */
    const PULSE_W = 300
    const PULSE_H = 124
    const PULSE_R = 14
    const PULSE_LEN = 2 * (PULSE_W + PULSE_H) - 8 * PULSE_R + 2 * Math.PI * PULSE_R

    const styles = {
      root: {
        height: '100%',
        overflowY: 'auto',
        padding: '20px 24px 40px',
        // 视图区是叠在宿主的对话页上渲染的，这里不铺底就会透出下面的分栏拖拽条。
        background: 'var(--dsw-alias-bg-layer-1, #121214)',
        position: 'relative',
        zIndex: 1,
        color: 'var(--dsw-alias-label-primary)',
        fontSize: 'var(--dsh-content-font-size, 14px)',
        boxSizing: 'border-box',
      },
      inner: { maxWidth: 880, margin: '0 auto', display: 'flex', flexDirection: 'column', gap: 20 },
      headRow: { display: 'flex', alignItems: 'center', gap: 12, flexWrap: 'wrap' },
      title: { margin: 0, fontSize: 18, fontWeight: 600 },
      pill: {
        borderRadius: 999,
        padding: '2px 10px',
        fontSize: 12,
        border: '1px solid var(--dsw-alias-border-l2)',
        color: 'var(--dsw-alias-label-secondary)',
      },
      pillArmed: {
        borderRadius: 999,
        padding: '2px 10px',
        fontSize: 12,
        border: '1px solid var(--dsw-alias-state-success-primary)',
        color: 'var(--dsw-alias-state-success-primary)',
      },
      pillMuted: {
        borderRadius: 999,
        padding: '2px 10px',
        fontSize: 12,
        border: '1px solid var(--dsw-alias-border-l2)',
        color: 'var(--dsw-alias-label-tertiary)',
      },
      button: {
        cursor: 'pointer',
        borderRadius: 8,
        padding: '4px 12px',
        fontSize: 12,
        color: 'var(--dsw-alias-label-primary)',
        background: 'var(--dsw-alias-bg-layer-1)',
        border: '1px solid var(--dsw-alias-border-l2)',
      },
      buttonDanger: {
        cursor: 'pointer',
        borderRadius: 8,
        padding: '4px 12px',
        fontSize: 12,
        color: 'var(--dsw-alias-state-error-primary)',
        background: 'transparent',
        border: '1px solid var(--dsw-alias-state-error-primary)',
      },
      sectionTitle: {
        margin: '0 0 8px',
        fontSize: 12,
        fontWeight: 600,
        letterSpacing: '0.04em',
        textTransform: 'uppercase',
        color: 'var(--dsw-alias-label-tertiary)',
      },
      card: {
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        borderRadius: 12,
        padding: '12px 16px',
        display: 'grid',
        gridTemplateColumns: 'minmax(96px, max-content) 1fr',
        gap: '8px 16px',
      },
      label: { color: 'var(--dsw-alias-label-tertiary)', fontSize: 13 },
      value: { color: 'var(--dsw-alias-label-primary)', fontSize: 13, overflowWrap: 'anywhere' },
      mono: {
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 12,
        fontFamily: 'var(--dsh-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
        overflowWrap: 'anywhere',
      },
      hint: { color: 'var(--dsw-alias-label-tertiary)', fontSize: 12, lineHeight: 1.7, margin: 0 },
      empty: {
        border: '1px dashed var(--dsw-alias-border-l2)',
        borderRadius: 12,
        padding: '18px 20px',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 13,
        lineHeight: 1.8,
      },
      hero: {
        border: '1px solid var(--dsw-alias-border-l2)',
        background: 'var(--dsw-alias-bg-layer-1)',
        borderRadius: 14,
        padding: '15px 18px',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        marginBottom: 18,
      },
      rowHead: { display: 'flex', alignItems: 'center', gap: 10, marginBottom: 6 },
      notice: { color: 'var(--dsw-alias-label-secondary)', fontSize: 12, lineHeight: 1.6, margin: 0 },
      heroLive: {
        border: '1px solid var(--dsw-alias-state-warn-primary)',
        background: 'var(--dsw-alias-bg-layer-1)',
        borderRadius: 14,
        padding: '15px 18px',
        display: 'flex',
        flexDirection: 'column',
        gap: 10,
        marginBottom: 18,
      },
      heroTop: { display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' },
      heroDotLive: {
        width: 8, height: 8, borderRadius: 999, flex: '0 0 auto',
        background: 'var(--dsw-alias-state-warn-primary)',
      },
      heroDotIdle: {
        width: 8, height: 8, borderRadius: 999, flex: '0 0 auto',
        background: 'var(--dsw-alias-label-tertiary)',
      },
      heroKicker: {
        fontSize: 12,
        letterSpacing: '0.06em',
        textTransform: 'uppercase',
        fontWeight: 600,
        color: 'var(--dsw-alias-label-secondary)',
      },
      heroAt: { marginLeft: 'auto', fontSize: 12, color: 'var(--dsw-alias-label-tertiary)' },
      heroClock: {
        fontSize: 42,
        lineHeight: 1.05,
        fontWeight: 600,
        letterSpacing: '0.02em',
        fontVariantNumeric: 'tabular-nums',
        fontFamily: 'var(--dsh-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
        color: 'var(--dsw-alias-label-primary)',
        display: 'flex',
        alignItems: 'baseline',
        gap: 8,
      },
      heroClockUnit: { fontSize: 13, fontWeight: 400, color: 'var(--dsw-alias-label-tertiary)', fontFamily: 'inherit' },
      heroBar: {
        height: 4,
        borderRadius: 999,
        background: 'var(--dsw-alias-bg-layer-3)',
        overflow: 'hidden',
      },
      heroBarFill: {
        height: '100%',
        borderRadius: 999,
        background: 'var(--dsw-alias-state-warn-primary)',
        transition: 'width 0.9s linear',
      },
      heroNote: { margin: 0, fontSize: 12, lineHeight: 1.7, color: 'var(--dsw-alias-label-tertiary)' },
      heroActions: { display: 'flex', gap: 8, flexWrap: 'wrap', alignItems: 'center' },
      buttonPrimary: {
        cursor: 'pointer',
        borderRadius: 8,
        padding: '7px 16px',
        fontSize: 13,
        fontWeight: 600,
        color: 'var(--dsw-alias-label-primary-foreground)',
        background: 'var(--dsw-alias-button-primary-fill)',
        border: '1px solid transparent',
      },
      buttonPrimaryWarn: {
        cursor: 'pointer',
        borderRadius: 8,
        padding: '7px 16px',
        fontSize: 13,
        fontWeight: 600,
        color: 'var(--dsw-alias-state-error-primary)',
        background: 'transparent',
        border: '1px solid var(--dsw-alias-state-error-primary)',
      },

      // ── 折叠区：把次要信息收起来，默认不占视觉重量 ──
      fold: {
        border: '1px solid var(--dsw-alias-border-l2)',
        borderRadius: 12,
        marginTop: 12,
        overflow: 'hidden',
      },
      foldHead: {
        display: 'flex',
        alignItems: 'center',
        gap: 8,
        width: '100%',
        boxSizing: 'border-box',
        padding: '9px 14px',
        cursor: 'pointer',
        background: 'transparent',
        border: 'none',
        color: 'var(--dsw-alias-label-secondary)',
        fontSize: 12,
        fontWeight: 600,
        textAlign: 'left',
      },
      foldCount: {
        borderRadius: 999,
        padding: '0 7px',
        fontSize: 11,
        lineHeight: '17px',
        color: 'var(--dsw-alias-label-tertiary)',
        border: '1px solid var(--dsw-alias-border-l2)',
      },
      foldArrow: { marginLeft: 'auto', fontSize: 11, color: 'var(--dsw-alias-label-tertiary)' },
      foldBody: {
        padding: '4px 14px 14px',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        borderTop: '1px solid var(--dsw-alias-border-l2)',
      },
      auditRow: {
        display: 'flex',
        gap: 8,
        alignItems: 'baseline',
        fontSize: 12,
        color: 'var(--dsw-alias-label-secondary)',
        lineHeight: 1.6,
      },
      auditTs: {
        flex: '0 0 auto',
        fontSize: 11,
        color: 'var(--dsw-alias-label-tertiary)',
        fontVariantNumeric: 'tabular-nums',
        fontFamily: 'var(--dsh-font-mono, ui-monospace, SFMono-Regular, Menlo, monospace)',
      },
      pulse: {
        display: 'inline-flex',
        alignItems: 'center',
        gap: 6,
        padding: '3px 10px',
        borderRadius: 999,
        fontSize: 11.5,
        lineHeight: 1.45,
        whiteSpace: 'nowrap',
        color: 'var(--dsw-alias-state-warn-label, #e8b339)',
        background: 'rgba(232,179,57,.10)',
        border: '1px solid rgba(232,179,57,.32)',
        userSelect: 'none',
      },
      glow: {
        position: 'fixed',
        top: 92,
        left: '50%',
        transform: 'translateX(-50%)',
        width: PULSE_W,
        height: PULSE_H,
        boxSizing: 'border-box',
        padding: '12px 18px 10px',
        borderRadius: 14,
        background: 'linear-gradient(180deg, rgba(255,255,255,.055), rgba(255,255,255,0) 62%), var(--dsw-alias-bg-layer-2, #1b1b1e)',
        boxShadow: '0 22px 56px rgba(0,0,0,.52), inset 0 0 0 1px rgba(255,255,255,.055)',
        zIndex: 2147483000,
        display: 'flex',
        flexDirection: 'column',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 4,
      },
      glowTitle: {
        display: 'flex',
        alignItems: 'center',
        gap: 6,
        fontSize: 11,
        fontWeight: 500,
        letterSpacing: '.09em',
        textAlign: 'center',
        color: 'var(--dsw-alias-state-warn-label, #e8b339)',
      },
      glowDot: {
        width: 6,
        height: 6,
        borderRadius: 999,
        background: 'currentColor',
        boxShadow: '0 0 9px currentColor',
      },
      glowClock: {
        fontSize: 38,
        lineHeight: 1.05,
        fontWeight: 650,
        letterSpacing: '-.01em',
        fontVariantNumeric: 'tabular-nums',
        textAlign: 'center',
        color: 'var(--dsw-alias-label-primary, #f2f2f2)',
        textShadow: '0 0 22px rgba(255,255,255,.16)',
      },
      glowSvg: {
        position: 'absolute',
        top: 0,
        left: 0,
        pointerEvents: 'none',
        overflow: 'visible',
      },
      glowFoot: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 8,
        marginTop: 2,
        fontSize: 11.5,
        color: 'var(--dsw-alias-label-tertiary, rgba(127,127,127,.85))',
      },
      glowLink: {
        appearance: 'none',
        border: '1px solid rgba(255,255,255,.12)',
        background: 'rgba(255,255,255,.045)',
        padding: '4px 12px',
        borderRadius: 999,
        font: 'inherit',
        fontSize: 11.5,
        lineHeight: 1.45,
        color: 'var(--dsw-alias-state-warn-label, #e8b339)',
        cursor: 'pointer',
        transition: 'background .15s ease, border-color .15s ease',
      },
    }

    /** 把 ISO 时间变成「3 小时 12 分」这种剩余量。 */
    function remainingOf(expiresAt, now, t) {
      if (typeof expiresAt !== 'string') return t('remaining.forever')
      const end = Date.parse(expiresAt)
      if (!Number.isFinite(end)) return t('remaining.forever')
      const left = end - now
      if (left <= 0) return t('remaining.expired')
      const minutes = Math.floor(left / 60000)
      if (minutes < 1) return '<1m'
      if (minutes < 60) return `${minutes}m`
      const hours = Math.floor(minutes / 60)
      const rest = minutes % 60
      return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`
    }

    /** 时间戳 → 本地时间字符串。 */
    function timeOf(iso) {
      const value = Date.parse(iso)
      if (!Number.isFinite(value)) return '—'
      return new Date(value).toLocaleString()
    }

    /** 状态 → 徽标文案与样式。 */
    /** 会话 id 太长，面板里只留尾巴。 */
    function shortId(id) {
      const text = String(id ?? '')
      return text === '' ? '—' : text.slice(-8)
    }

    function badgeOf(status, t) {
      if (status === 'armed') return { text: t('status.armed'), style: styles.pillArmed }
      if (status === 'resumed') return { text: t('status.resumed'), style: styles.pill }
      if (status === 'expired') return { text: t('status.expired'), style: styles.pillMuted }
      if (typeof status === 'string' && status.startsWith('skipped:')) {
        return { text: `${t('status.skipped')} · ${status.slice(8)}`, style: styles.pillMuted }
      }
      return { text: t('status.none'), style: styles.pillMuted }
    }

    /** 秒数 → mm:ss（超过 1 小时变 h:mm:ss）。 */
    function countdownOf(seconds) {
      const total = Math.max(0, Math.floor(seconds))
      const hours = Math.floor(total / 3600)
      const minutes = Math.floor((total % 3600) / 60)
      const secs = total % 60
      const pad = value => String(value).padStart(2, '0')
      return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${pad(minutes)}:${pad(secs)}`
    }

    /** ISO 时刻 → HH:MM:SS，倒计时旁边那句「什么时候执行」。 */
    function clockOf(iso) {
      const value = Date.parse(iso)
      if (!Number.isFinite(value)) return '—'
      const at = new Date(value)
      const pad = number => String(number).padStart(2, '0')
      return `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`
    }

    /** 秒数 → 「3h 12m」/「45s」，用来讲已经跑了多久。 */
    function elapsedOf(seconds) {
      const total = Math.max(0, Math.floor(seconds))
      if (total < 60) return `${total}s`
      const minutes = Math.floor(total / 60)
      if (minutes < 60) return `${minutes}m`
      const hours = Math.floor(minutes / 60)
      const rest = minutes % 60
      return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`
    }

    /** 宿主风格的主按钮；inline style 拿不到 :hover，用事件补上反馈。 */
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

    // 快照单例：标签页和会话里的卡片共用一条轮询，免得每个插槽实例各开一份。
    const snapshotHub = {
      data: undefined,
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
        if (this.controller !== undefined) return
        const controller = new AbortController()
        this.controller = controller
        const load = async () => {
          try {
            const response = await fetch(STATE_ROUTE, { signal: controller.signal, headers: { accept: 'application/json' } })
            if (!response.ok) throw new Error(`HTTP ${response.status}`)
            this.data = await response.json()
            this.error = undefined
          } catch (failure) {
            if (controller.signal.aborted) return
            this.error = failure instanceof Error ? failure.message : String(failure)
          }
          this.publish()
          this.timer = setTimeout(load, POLL_MS)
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

    /**
     * 轮询便条快照（全页共用一份轮询）。返回 {data, error, reload}。
     * @returns 快照状态
     */
    function useSnapshot() {
      const [, bump] = React.useState(0)
      React.useEffect(() => snapshotHub.subscribe(() => bump(value => value + 1)), [])
      return {
        data: snapshotHub.data,
        error: snapshotHub.error,
        reload: () => snapshotHub.refresh(),
      }
    }

    /** 一张便条的详情卡。字段压到三行，按钮只留一个。 */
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

    const WAKE_HEADS = [
      '[auto-resume] dsh 刚刚重启过',
      '[auto-resume] dsh has just restarted',
    ]
    const PLAN_HEAD = /^重启前留下的计划：|^Plan left before the restart:/
    const CHECK_HEAD = /^先按这个顺序自查|^Self-check in this order/

    /** 只在整条消息以唤醒标记开头时认领。 */
    function createWakeRule() {
      return {
        id: 'wake',
        order: 5,
        match(text, from) {
          if (from !== 0) return undefined
          const head = WAKE_HEADS.find(candidate => text.startsWith(candidate))
          if (head === undefined) return undefined
          return { id: 'wake', start: 0, end: text.length, data: { head } }
        },
      }
    }

    /** 把唤醒正文拆成 标题 / 计划 / 自查项 / 收尾 四块，丢掉空段。 */
    function parseWake(raw) {
      const paragraphs = String(raw).split(/\n{2,}/).map(part => part.trim()).filter(part => part !== '')
      const head = paragraphs.length > 0 ? paragraphs[0].replace(/^\[auto-resume\]\s*/, '') : ''
      const rest = paragraphs.slice(1)
      let plan = ''
      let checks = []
      const tail = []
      for (const paragraph of rest) {
        if (PLAN_HEAD.test(paragraph)) {
          plan = paragraph.replace(PLAN_HEAD, '').trim()
          continue
        }
        if (CHECK_HEAD.test(paragraph)) {
          const lines = paragraph.split('\n').slice(1)
          checks = lines.map(line => line.replace(/^\s*\d+\.\s*/, '').trim()).filter(line => line !== '')
          continue
        }
        if (/^\d+\.\s/.test(paragraph)) {
          checks = paragraph.split('\n').map(line => line.replace(/^\s*\d+\.\s*/, '').trim()).filter(line => line !== '')
          continue
        }
        tail.push(paragraph)
      }
      // 「重启前留下的计划：」和正文常在同一段里（单换行不切段），兜底再拆一次。
      if (plan === '' && rest.length > 0) {
        const joined = rest.join('\n')
        const index = joined.search(PLAN_HEAD)
        if (index >= 0) plan = joined.slice(index).replace(PLAN_HEAD, '').split('\n')[0].trim()
      }
      return { head, plan, checks, tail }
    }

    /* ── 会话流里的折叠条 ──
     * 宿主把插件的唤醒消息画成一个用户气泡；早先我们又在这个气泡里套了一张自绘绿卡，
     * 于是重叠出双层背景和边框——这就是「不好看 + 异常」的来源。
     * 现在照记忆插件（dsh-server-memory 的 MemoryFoldDock）的做法：dock 里放一个隐藏哨兵，
     * 找到 [data-conversation-scroll] 后在那条消息本来的位置插一条灰色胶囊，把宿主原生行
     * 整行隐藏（data-ar-folded）；展开也不放出原行，而是把原行克隆进胶囊下方的浅灰卡，
     * 以免 turn 里的工具卡片把整页撑开。WakeNotice 只当兜底：dock 没跑到时仍有一行灰字。
     */
    /** apply() 里绑定到当前语言；dock 在 DOM 层自绘，拿不到 props.t。 */
    let activeT = key => key

    const AR_FOLD_ATTR = 'data-ar-folded'
    const AR_ANCHOR_ATTR = 'data-ar-anchor'
    const AR_BODY_ATTR = 'data-ar-body'
    const AR_CSS_ID = 'auto-resume-fold-css'
    const AR_ICON = 'data:image/svg+xml,%3Csvg%20xmlns%3D%22http%3A%2F%2Fwww.w3.org%2F2000%2Fsvg%22%20viewBox%3D%220%200%2024%2024%22%20width%3D%2224%22%20height%3D%2224%22%20fill%3D%22none%22%20stroke%3D%22%23000%22%20stroke-width%3D%222%22%20stroke-linecap%3D%22round%22%20stroke-linejoin%3D%22round%22%3E%3Cpath%20d%3D%22M20.5%2012a8.5%208.5%200%201%201-2.6-6.1%22%2F%3E%3Cpath%20d%3D%22M20.5%203.5v5.2h-5.2%22%2F%3E%3C%2Fsvg%3E'
    // 视觉照记忆插件：一条灰色细胶囊，展开是同一色系的浅灰卡，不再给绿色边框。
    const AR_CSS = `
[${AR_FOLD_ATTR}="true"]{display:none!important}
[${AR_ANCHOR_ATTR}]{display:block;width:100%;margin:6px 0;box-sizing:border-box}
[${AR_ANCHOR_ATTR}]>button{display:flex;align-items:center;justify-content:center;
 width:100%;min-height:40px;margin:0;padding:9px 20px;box-sizing:border-box;
 font-family:inherit;font-size:12.5px;line-height:1.5;text-align:center;cursor:pointer;
 color:var(--dsw-alias-label-secondary,rgba(127,127,127,.9));
 background:rgba(127,127,127,.07);border:1px solid rgba(127,127,127,.14);
 border-radius:999px;transition:background .15s ease}
[${AR_ANCHOR_ATTR}]>button::before{content:'';flex:0 0 auto;width:18px;height:18px;
 margin-right:8px;background-color:currentColor;opacity:.72;
 -webkit-mask:url("${AR_ICON}") center/contain no-repeat;
 mask:url("${AR_ICON}") center/contain no-repeat}
[${AR_ANCHOR_ATTR}]>button:hover{background:rgba(127,127,127,.12)}
[${AR_ANCHOR_ATTR}][data-open="true"]>button{background:rgba(127,127,127,.12);
 border-color:rgba(127,127,127,.22)}
[${AR_ANCHOR_ATTR}][data-open="true"]>button::before{opacity:1}
[${AR_ANCHOR_ATTR}]>[${AR_BODY_ATTR}]{display:none;width:100%;box-sizing:border-box;
 margin:4px 0 8px;padding:10px 14px;
 max-height:70vh;overflow-y:auto;background:rgba(127,127,127,.05);
 border:1px solid rgba(127,127,127,.12);border-radius:12px}
`

    function ensureFoldCss() {
      if (document.getElementById(AR_CSS_ID) !== null) return
      const el = document.createElement('style')
      el.id = AR_CSS_ID
      el.textContent = AR_CSS
      document.head.appendChild(el)
    }

    function cssEscape(value) {
      const text = String(value ?? '')
      if (window.CSS && typeof window.CSS.escape === 'function') return window.CSS.escape(text)
      return text.replace(/["\\\]]/g, '\\$&')
    }

    /** 会话滚动容器；dock 的哨兵可能挂在别的子树里，取不到就退回第一个。 */
    function foldRoot(sentinel) {
      const own = sentinel && typeof sentinel.closest === 'function'
        ? sentinel.closest('[data-conversation-scroll]')
        : null
      if (own !== null && own !== undefined) return own
      return document.querySelector('[data-conversation-scroll]')
    }

    /**
     * 按 chat 里的 key 找宿主那一行。
     * 宿主的 data-chat-flow-key 有时是 JSON 数组（多个 key 共用一行），精确匹配会漏，
     * 所以解开数组再比一次，最后还有一条「按正文前 24 字」的兜底。
     */
    function rowOfKey(root, key, text) {
      if (key !== undefined && key !== null && key !== '') {
        const exact = root.querySelector('[data-chat-flow-key="' + cssEscape(key) + '"]')
        if (exact !== null) return exact
      }
      const rows = Array.from(root.querySelectorAll('[data-chat-flow-key]'))
      if (key !== undefined && key !== null && key !== '') {
        for (const row of rows) {
          const raw = String(row.getAttribute('data-chat-flow-key') || '')
          if (raw.charAt(0) !== '[') continue
          try {
            const parsed = JSON.parse(raw)
            if (Array.isArray(parsed) && parsed.indexOf(key) !== -1) return row
          } catch {
            // 不是合法 JSON 就跳过。
          }
        }
      }
      const needle = String(text || '').replace(/\s+/g, ' ').trim().slice(0, 24)
      if (needle.length < 6) return null
      for (const row of rows) {
        const own = String(row.textContent || '').replace(/\s+/g, ' ').trim()
        if (own.indexOf(needle) !== -1) return row
      }
      return null
    }

    /**
     * 从正文里取一段用于在 DOM 里认领的文本：唤醒条开头那句（去掉 [auto-resume] 前缀）。
     * 宿主渲染时 WakeNotice 已经把前缀吃掉了，所以 needle 里也不能带它。
     */
    function wakeNeedle(text) {
      const head = parseWake(text).head.replace(/\s+/g, ' ').trim()
      return head.slice(0, 20)
    }

    /**
     * 找唤醒消息在会话流里的那一行。
     * 优先按正文扫描文本节点——宿主的 data-chat-flow-key 有时挂在容器上、有时是 JSON 数组，
     * 按 key 猜容易命中错层（上一版就因此插出了两条）；文本是唯一认得出的东西。
     */
    function findWakeRow(root, wake) {
      const needle = wakeNeedle(wake.text)
      if (needle.length >= 6) {
        const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null)
        let node = walker.nextNode()
        while (node !== null) {
          const flat = String(node.nodeValue || '').replace(/\s+/g, ' ')
          if (flat.indexOf(needle) !== -1) {
            const el = node.parentElement
            if (el !== null && el !== undefined) {
              const row = el.closest('[data-chat-flow-key]')
              if (row !== null && row !== undefined) return row
              return el
            }
          }
          node = walker.nextNode()
        }
      }
      return rowOfKey(root, wake.key, wake.text)
    }

    /** 展开体：用解析出来的段落自己搭，不克隆宿主行——克隆会把气泡背景和用户名那套 UI 一起搬进来。 */
    function renderWakeBody(body, wake) {
      body.replaceChildren()
      const parsed = parseWake(wake.text)
      const small = (text, css) => {
        const el = document.createElement('div')
        el.textContent = text
        el.style.cssText = css
        return el
      }
      if (parsed.head !== '') {
        body.appendChild(small(parsed.head, 'color:var(--dsw-alias-label-primary);line-height:1.6;font-size:13px'))
      }
      if (parsed.plan !== '') {
        const label = small(activeT('fold.plan'), 'color:var(--dsw-alias-label-tertiary);font-size:11.5px;margin:10px 0 4px')
        body.appendChild(label)
        const plan = document.createElement('div')
        plan.textContent = parsed.plan
        plan.style.cssText = 'border-left:2px solid rgba(127,127,127,.28);padding:2px 0 2px 10px;'
          + 'color:var(--dsw-alias-label-primary);line-height:1.65;white-space:pre-wrap;font-size:13px'
        body.appendChild(plan)
      }
      if (parsed.checks.length > 0) {
        const label = small(activeT('fold.checks'), 'color:var(--dsw-alias-label-tertiary);font-size:11.5px;margin:10px 0 4px')
        body.appendChild(label)
        const list = document.createElement('ol')
        list.style.cssText = 'margin:0;padding:0 0 0 18px;color:var(--dsw-alias-label-secondary);font-size:12.5px;line-height:1.6'
        for (const item of parsed.checks) {
          const li = document.createElement('li')
          li.textContent = item
          list.appendChild(li)
        }
        body.appendChild(list)
      }
      if (parsed.tail.length > 0) {
        const tail = document.createElement('div')
        tail.textContent = parsed.tail.join(' ')
        tail.style.cssText = 'color:var(--dsw-alias-label-tertiary);font-size:12px;line-height:1.6;margin-top:10px'
        body.appendChild(tail)
      }
      if (body.childElementCount === 0) {
        body.appendChild(small(activeT('fold.empty'), 'color:var(--dsw-alias-label-secondary);font-size:12px'))
      }
    }

    /** 胶囊文案：收起时带上计划首句，展开时只留标题。 */
    function foldLabel(text, open) {
      const head = oneLine(String(text || '').replace(/^\[auto-resume\]\s*/, ''), 42)
      const title = activeT('wake.title')
      return open || head === '' ? title : `${title} · ${head}`
    }

    /** 画一条胶囊（含展开体）。属性/文案没变就不写，免得自触发 MutationObserver。 */
    function paintAnchor(anchor, wake, open, onToggle) {
      anchor.setAttribute('data-open', open ? 'true' : 'false')
      let bar = anchor.querySelector(':scope > button')
      if (bar === null) {
        bar = document.createElement('button')
        bar.type = 'button'
        anchor.appendChild(bar)
      }
      const label = foldLabel(wake.text, open)
      if (bar.textContent !== label) bar.textContent = label
      const tip = open ? '收起这条唤醒' : '展开这条唤醒'
      if (bar.title !== tip) bar.title = tip
      bar.setAttribute('aria-expanded', open ? 'true' : 'false')
      bar.onclick = event => {
        if (event) {
          event.preventDefault()
          event.stopPropagation()
        }
        onToggle()
      }
      let body = anchor.querySelector(':scope > [' + AR_BODY_ATTR + ']')
      if (body === null) {
        body = document.createElement('div')
        body.setAttribute(AR_BODY_ATTR, 'true')
        anchor.appendChild(body)
      }
      body.style.display = open ? 'block' : 'none'
      if (open) {
        // 唤醒正文不会变，用长度 + 首段做签名，避免每次 observer 回调都重建 DOM。
        const sig = `${wake.text.length}:${wake.text.slice(0, 40)}`
        if (body.getAttribute('data-sig') !== sig) {
          renderWakeBody(body, wake)
          body.setAttribute('data-sig', sig)
        }
      } else if (body.childElementCount > 0) {
        body.replaceChildren()
        body.removeAttribute('data-sig')
      }
    }

    /** 从 chat 快照里挑出唤醒消息（正文以 WAKE_HEADS 开头）。 */
    function chatOf(snap) {
      if (snap === null || snap === undefined) return null
      const candidates = [snap.chat, snap, snap.state, snap.snapshot]
      for (const candidate of candidates) {
        if (candidate && candidate.nodes && typeof candidate.nodes.values === 'function') return candidate
      }
      for (const candidate of candidates) {
        if (candidate && candidate.nodes) return candidate
      }
      return null
    }

    function flatText(content) {
      if (typeof content === 'string') return content
      if (!Array.isArray(content)) return ''
      return content.map(block => (block && typeof block.text === 'string' ? block.text : '')).join('')
    }

    function textOfNode(node) {
      if (node === null || node === undefined) return ''
      const fromBlocks = flatText(node.data && node.data.content)
      const direct = typeof node.text === 'string' ? node.text : ''
      return fromBlocks.length >= direct.length ? fromBlocks : direct
    }

    function collectWakes(snap) {
      const chat = chatOf(snap)
      if (chat === null) return []
      const nodes = chat.nodes
      const keys = Array.isArray(chat.order) && chat.order.length > 0
        ? chat.order.slice()
        : (typeof nodes.values === 'function'
            ? Array.from(nodes.values()).map(node => node && node.key).filter(key => typeof key === 'string')
            : [])
      const out = []
      for (const key of keys) {
        const node = typeof nodes.get === 'function' ? nodes.get(key) : undefined
        const text = textOfNode(node).trimStart()
        if (text === '') continue
        if (!WAKE_HEADS.some(head => text.startsWith(head))) continue
        out.push({ key, text })
      }
      return out
    }

    /** dock 里的隐藏哨兵：负责把唤醒行换成胶囊。 */
    function WakeFoldDock(props) {
      const useChat = props && props.useChat
      const snap = typeof useChat === 'function' ? useChat(state => state) : undefined
      const sentinel = React.useRef(null)
      const latest = React.useRef([])
      const openKeys = React.useRef(new Set())
      const applyRef = React.useRef(null)
      const [, bump] = React.useState(0)
      latest.current = collectWakes(snap)

      const toggle = key => {
        const set = openKeys.current
        if (set.has(key)) set.delete(key)
        else set.add(key)
        bump(value => value + 1)
        if (applyRef.current !== null) applyRef.current()
      }

      const applyInner = () => {
        const root = foldRoot(sentinel.current)
        if (root === null) return
        ensureFoldCss()
        const list = latest.current
        const live = new Set(list.map(wake => wake.key))
        for (const anchor of Array.from(root.querySelectorAll('[' + AR_ANCHOR_ATTR + ']'))) {
          if (!live.has(anchor.getAttribute(AR_ANCHOR_ATTR) ?? '')) anchor.remove()
        }
        for (const row of Array.from(root.querySelectorAll('[' + AR_FOLD_ATTR + ']'))) row.removeAttribute(AR_FOLD_ATTR)
        const debug = typeof window.localStorage !== 'undefined'
          && window.localStorage.getItem('auto-resume.debug') === '1'
        if (debug) console.info('[auto-resume] fold scan', list.length, 'wake(s)')
        for (const wake of list) {
          const row = findWakeRow(root, wake)
          if (debug) console.info('[auto-resume] row', wake.key, row === null ? 'MISS' : row.getAttribute('data-chat-flow-key') ?? row.tagName)
          if (row === null) {
            const stale = root.querySelector('[' + AR_ANCHOR_ATTR + '="' + cssEscape(wake.key) + '"]')
            if (stale !== null) stale.remove()
            continue
          }
          wake.row = row
          row.setAttribute(AR_FOLD_ATTR, 'true')
          let anchor = root.querySelector('[' + AR_ANCHOR_ATTR + '="' + cssEscape(wake.key) + '"]')
          if (anchor === null) {
            anchor = document.createElement('div')
            anchor.setAttribute(AR_ANCHOR_ATTR, wake.key)
            if (row.parentElement !== null) row.parentElement.insertBefore(anchor, row)
          } else if (row.parentElement !== null
            && (anchor.parentElement !== row.parentElement || anchor.nextElementSibling !== row)) {
            row.parentElement.insertBefore(anchor, row)
          }
          paintAnchor(anchor, wake, openKeys.current.has(wake.key), () => toggle(wake.key))
        }
      }

      const apply = () => {
        try {
          applyInner()
        } catch (error) {
          console.warn('[auto-resume] fold failed', error)
        }
      }
      applyRef.current = apply

      React.useEffect(() => {
        ensureFoldCss()
        let timer = 0
        const observer = new MutationObserver(() => {
          window.clearTimeout(timer)
          timer = window.setTimeout(() => {
            if (applyRef.current !== null) applyRef.current()
          }, 80)
        })
        const watch = foldRoot(sentinel.current)
        observer.observe(watch === null ? document.body : watch, { childList: true, subtree: true })
        apply()
        const late = window.setTimeout(apply, 1200)
        return () => {
          window.clearTimeout(timer)
          window.clearTimeout(late)
          observer.disconnect()
          for (const anchor of Array.from(document.querySelectorAll('[' + AR_ANCHOR_ATTR + ']'))) anchor.remove()
          for (const row of Array.from(document.querySelectorAll('[' + AR_FOLD_ATTR + ']'))) row.removeAttribute(AR_FOLD_ATTR)
        }
      }, [])

      React.useEffect(() => {
        if (applyRef.current !== null) applyRef.current()
      }, [snap])

      return h('span', { ref: sentinel, 'data-auto-resume-dock': '', style: { display: 'none' } })
    }

    // dock 之外的兜底样式：没有边框、没有背景，就是一行灰字，绝不会再出现「气泡套卡片」。
    /** 底部便签：把「排着的重启 / 等待空闲 / 便条数」聚成一行，窄、只给结论。 */
    function NoteChip() {
      const { data } = useSnapshot()
      const [now, setNow] = React.useState(Date.now())
      React.useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [])
      if (data === undefined) return null
      const fill = (key, vars) => {
        let text = activeT(key)
        Object.keys(vars).forEach(name => { text = text.split(`{${name}}`).join(String(vars[name])) })
        return text
      }
      const restarts = Array.isArray(data.restarts) ? data.restarts : []
      const live = restarts.find(item => item.live === true)
      const waits = Array.isArray(data.waits) ? data.waits : []
      const entries = Array.isArray(data.entries) ? data.entries : []
      const armed = entries.filter(entry => entry.status === 'armed')
      let text = ''
      let tone = 'idle'
      if (live !== undefined) {
        const at = Date.parse(live.at)
        const left = Number.isFinite(at) ? Math.max(0, Math.round((at - now) / 1000)) : 0
        text = fill('chip.restarting', { left })
        tone = 'live'
      } else if (waits.length > 0) {
        text = fill('chip.waiting', { count: waits.length })
        tone = 'live'
      } else if (armed.length > 0) {
        text = fill('chip.armed', { count: armed.length })
      }
      if (text === '') return null
      return h('div', { style: chipStyles.wrap },
        h('span', { style: chipStyles.chip, 'data-tone': tone, title: text }, '⟳ ' + text))
    }

    const chipStyles = {
      wrap: { display: 'flex', justifyContent: 'flex-end', padding: '2px 2px 0', lineHeight: 1 },
      chip: {
        display: 'inline-flex',
        alignItems: 'center',
        maxWidth: 'min(320px, 100%)',
        padding: '3px 10px',
        borderRadius: 999,
        fontSize: 11.5,
        lineHeight: 1.45,
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        color: 'var(--dsw-alias-label-tertiary, rgba(127,127,127,.8))',
        background: 'rgba(127,127,127,.06)',
        border: '1px solid rgba(127,127,127,.12)',
        userSelect: 'none',
      },
    }

    const wakeStyles = {
      card: {
        margin: '6px 0',
        fontSize: 'var(--dsh-content-font-size)',
        color: 'var(--dsw-alias-label-secondary)',
      },
      bar: {
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'center',
        gap: 6,
        minHeight: 40,
        padding: '9px 20px',
        boxSizing: 'border-box',
        cursor: 'pointer',
        userSelect: 'none',
        fontSize: 12.5,
        lineHeight: 1.5,
        color: 'var(--dsw-alias-label-secondary, rgba(127,127,127,.9))',
        background: 'rgba(127,127,127,.07)',
        border: '1px solid rgba(127,127,127,.14)',
        borderRadius: 999,
        transition: 'background .15s ease',
      },
      chevron: { fontSize: 10, color: 'var(--dsw-alias-label-tertiary)', width: 10, flexShrink: 0 },
      glyph: { color: 'var(--dsw-alias-label-tertiary)', fontSize: '1em', lineHeight: 1 },
      tag: {
        padding: '0 6px',
        borderRadius: 999,
        border: '1px solid var(--dsw-alias-border-l2)',
        color: 'var(--dsw-alias-label-tertiary)',
        fontSize: '0.78em',
      },
      summary: {
        marginLeft: 'auto',
        color: 'var(--dsw-alias-label-tertiary)',
        fontSize: '0.86em',
        whiteSpace: 'nowrap',
        overflow: 'hidden',
        textOverflow: 'ellipsis',
        maxWidth: '46%',
      },
      body: {
        marginTop: 6,
        padding: '12px 16px',
        display: 'flex',
        flexDirection: 'column',
        gap: 8,
        maxHeight: '70vh',
        overflowY: 'auto',
        background: 'rgba(127,127,127,.05)',
        border: '1px solid rgba(127,127,127,.12)',
        borderRadius: 12,
      },
      head: { color: 'var(--dsw-alias-label-primary)', lineHeight: 1.55 },
      plan: {
        borderLeft: '2px solid var(--dsw-alias-border-l2)',
        padding: '2px 0 2px 10px',
        color: 'var(--dsw-alias-label-primary)',
        lineHeight: 1.6,
        whiteSpace: 'pre-wrap',
      },
      label: {
        color: 'var(--dsw-alias-label-tertiary)',
        fontSize: '0.82em',
        letterSpacing: '0.02em',
        marginBottom: 4,
      },
      list: { margin: 0, padding: '0 0 0 18px', display: 'flex', flexDirection: 'column', gap: 4 },
      item: { color: 'var(--dsw-alias-label-secondary)', lineHeight: 1.55 },
      tail: { color: 'var(--dsw-alias-label-tertiary)', fontSize: '0.88em', lineHeight: 1.5 },
    }

    /** 把一段正文压成单行，用于折叠时的标题右侧。 */
    function oneLine(text, max) {
      const flat = String(text || '').replace(/\s*\n\s*/g, ' ').trim()
      return flat.length > max ? flat.slice(0, max - 1) + '…' : flat
    }

    /**
     * 兜底渲染器：dock 没接管时（非 Web 端、或宿主没给 useChat）显示一行灰字，
     * 点开才展开计划与自查项。它不再画卡片，避免和宿主气泡叠成双层背景。
     */
    /**
     * 会话头部常驻的倒计时。没排重启时什么都不画；一旦排上，就在会话流顶部
     * 浮一张卡片，任何会话都看得见，不用切到「重启续航」标签页。
     * @param props 插槽 props（可能有 t）
     * @returns React 元素
     */
    /** 找内容区（右侧会话区）的矩形：左边有偏移、宽度小于视口的那个大容器。 */
    function contentBox() {
      const viewport = document.documentElement.clientWidth
      let best = null
      const walk = (node, depth) => {
        if (node === null || node === undefined || depth > 6) return
        const children = Array.from(node.children ?? [])
        for (const child of children) {
          const rect = child.getBoundingClientRect()
          if (rect.width < 200 || rect.height < 100) continue
          if (rect.left > 4 && rect.width < viewport - 40) {
            if (best === null || rect.width > best.width) best = rect
          }
          if (rect.width > viewport * 0.4) walk(child, depth + 1)
        }
      }
      walk(document.body, 0)
      return best
    }

    /** 上一次量到的位置：切会话时先用它开局，免得卡片从默认位置闪一下。 */
    let lastPulseBox
    /** 量准一次就锁住，之后切会话不再重算——各会话头部高度不同，重算就会上下跳。 */
    let pulseLocked = false
    /** resize 只绑一次：卡片是跨会话的单例，重复绑会叠出多个重测。 */
    let pulseBound = false

    /** 原生 DOM 里给 CSS 赋数字是无效的（React 才会自动补 px），这里手动补。 */
    const UNITLESS = new Set(['opacity', 'zIndex', 'fontWeight', 'lineHeight', 'flex', 'flexGrow', 'flexShrink', 'order', 'zoom', 'aspectRatio'])
    function applyStyle(el, rules) {
      for (const [key, value] of Object.entries(rules)) {
        el.style[key] = typeof value === 'number' && !UNITLESS.has(key) ? `${value}px` : value
      }
      return el
    }

    let pulseEls
    let pulseTimer
    let pulseView = { t: undefined, live: undefined, muted: undefined }

    function pulseUnit(live) {
      // 用 at 当身份：单元名永远是 dsh-restart-auto.timer，拿它当 key 的话
      // 「收起」一次就会把以后每一轮重启的卡片全部静音。
      return String(live.at ?? live.unit ?? 'restart')
    }

    /** 只量一次：各会话头部高度不同，重算就会上下跳，所以量准就锁死。 */
    function measurePulseBox() {
      if (pulseLocked && lastPulseBox !== undefined) return
      const rect = contentBox()
      if (rect === null || rect === undefined || rect.width <= 200) {
        setTimeout(measurePulseBox, 400)
        return
      }
      const top = Number.isFinite(rect.top) ? rect.top + 10 : 92
      lastPulseBox = { x: Math.round(rect.left + rect.width / 2), y: Math.round(top) }
      pulseLocked = true
    }

    function ensurePulseEls() {
      if (pulseEls !== undefined) return pulseEls
      if (typeof document === 'undefined' || document.body === null) return undefined
      measurePulseBox()
      // 窗口尺寸变了内容区中心就变了，这时必须重测一次，否则卡片会偏到一边。
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function' && !pulseBound) {
        pulseBound = true
        window.addEventListener('resize', () => {
          pulseLocked = false
          measurePulseBox()
          paintPulse()
        })
      }

      const card = document.createElement('div')
      applyStyle(card, styles.glow)
      card.style.display = 'none'
      card.setAttribute('data-auto-resume', 'pulse')

      const svg = document.createElementNS('http://www.w3.org/2000/svg', 'svg')
      svg.setAttribute('width', String(PULSE_W))
      svg.setAttribute('height', String(PULSE_H))
      svg.setAttribute('viewBox', `0 0 ${PULSE_W} ${PULSE_H}`)
      svg.setAttribute('aria-hidden', 'true')
      applyStyle(svg, styles.glowSvg)

      const base = document.createElementNS('http://www.w3.org/2000/svg', 'rect')
      base.setAttribute('x', '1')
      base.setAttribute('y', '1')
      base.setAttribute('width', String(PULSE_W - 2))
      base.setAttribute('height', String(PULSE_H - 2))
      base.setAttribute('rx', String(PULSE_R))
      base.setAttribute('ry', String(PULSE_R))
      base.setAttribute('fill', 'none')
      Object.assign(base.style, { stroke: 'rgba(127,127,127,.16)', strokeWidth: '1' })

      const ring = document.createElementNS('http://www.w3.org/2000/svg', 'rect')
      ring.setAttribute('x', '1')
      ring.setAttribute('y', '1')
      ring.setAttribute('width', String(PULSE_W - 2))
      ring.setAttribute('height', String(PULSE_H - 2))
      ring.setAttribute('rx', String(PULSE_R))
      ring.setAttribute('ry', String(PULSE_R))
      ring.setAttribute('fill', 'none')
      ring.setAttribute('stroke-dasharray', `${PULSE_LEN} ${PULSE_LEN}`)
      ring.setAttribute('stroke-linecap', 'round')
      Object.assign(ring.style, { strokeWidth: '2', transition: 'stroke-dashoffset 1s linear, stroke 1s linear' })

      svg.appendChild(base)
      svg.appendChild(ring)

      const title = document.createElement('span')
      applyStyle(title, styles.glowTitle)
      const dot = document.createElement('span')
      applyStyle(dot, styles.glowDot)
      const titleText = document.createElement('span')
      title.appendChild(dot)
      title.appendChild(titleText)
      const clock = document.createElement('span')
      applyStyle(clock, styles.glowClock)
      const foot = document.createElement('div')
      applyStyle(foot, styles.glowFoot)
      const group = document.createElement('span')
      applyStyle(group, { display: 'flex', gap: '12px' })
      const cancel = document.createElement('button')
      cancel.setAttribute('type', 'button')
      applyStyle(cancel, styles.glowLink)
      const dismiss = document.createElement('button')
      dismiss.setAttribute('type', 'button')
      applyStyle(dismiss, styles.glowLink)
      const wireHover = el => {
        el.addEventListener('mouseenter', () => { el.style.background = 'rgba(255,255,255,.10)' })
        el.addEventListener('mouseleave', () => { el.style.background = 'rgba(255,255,255,.045)' })
      }
      wireHover(cancel)
      wireHover(dismiss)
      group.appendChild(cancel)
      group.appendChild(dismiss)
      foot.appendChild(group)

      card.appendChild(svg)
      card.appendChild(title)
      card.appendChild(clock)
      card.appendChild(foot)

      const pill = document.createElement('span')
      applyStyle(pill, styles.pulse)
      pill.style.position = 'fixed'
      pill.style.zIndex = '2147483000'
      pill.style.transform = 'translateX(-50%)'
      pill.style.display = 'none'
      pill.setAttribute('data-auto-resume', 'pulse-pill')

      cancel.addEventListener('click', () => {
        const live = pulseView.live
        if (live === undefined) return
        cancel.disabled = true
        void (async () => {
          try {
            const response = await fetch(CANCEL_ROUTE, {
              method: 'POST',
              headers: { 'content-type': 'application/json' },
              body: JSON.stringify({ sessionId: live.sessionId }),
            })
            const payload = await response.json().catch(() => ({}))
            if (!response.ok || payload?.ok !== true) {
              cancel.textContent = t('pulse.cancelFail')
            }
          } catch {
            cancel.textContent = t('pulse.cancelFail')
          } finally {
            cancel.disabled = false
            // 卡片这边取消了，标签页就不该还挂着倒计时——两边共用同一份 pending。
            snapshotHub.pending = undefined
            snapshotHub.refresh()
          }
        })()
      })
      dismiss.addEventListener('click', () => {
        const live = pulseView.live
        if (live === undefined) return
        pulseView.muted = pulseUnit(live)
        paintPulse()
      })

      document.body.appendChild(card)
      document.body.appendChild(pill)
      pulseEls = { card, pill, ring, title, titleText, clock, cancel, dismiss }
      return pulseEls
    }

    function paintPulse() {
      const els = pulseEls
      const live = pulseView.live
      const t = typeof pulseView.t === 'function' ? pulseView.t : activeT
      if (els === undefined) return
      if (live === undefined) {
        els.card.style.display = 'none'
        els.pill.style.display = 'none'
        return
      }
      const now = Date.now()
      const at = Date.parse(live.at)
      const left = Number.isFinite(at) ? Math.max(0, Math.round((at - now) / 1000)) : 0
      const total = Number.isFinite(Number(live.seconds)) && Number(live.seconds) > 0 ? Number(live.seconds) : 45
      const ratio = Math.max(0, Math.min(1, left / total))
      const hue = Math.round(140 * ratio)
      const box = lastPulseBox !== undefined
        ? lastPulseBox
        : { x: Math.round(document.documentElement.clientWidth / 2), y: 92 }
      const x = `${box.x}px`
      const y = `${box.y}px`

      if (pulseView.muted === pulseUnit(live)) {
        els.card.style.display = 'none'
        els.pill.style.display = 'inline-flex'
        els.pill.style.left = x
        els.pill.style.top = y
        els.pill.textContent = `${t('pulse.pending')} ${countdownOf(left)}`
        return
      }
      els.pill.style.display = 'none'
      els.card.style.display = 'flex'
      els.card.style.left = x
      els.card.style.top = y
      els.ring.style.stroke = `hsl(${hue} 85% 58%)`
      els.ring.style.strokeDashoffset = String(PULSE_LEN * (1 - ratio))
      els.titleText.textContent = t('pulse.pending')
      els.clock.textContent = countdownOf(left)
      els.cancel.textContent = t('pulse.cancel')
      els.dismiss.textContent = t('pulse.dismiss')
    }

    function ensurePulseTimer() {
      if (pulseTimer !== undefined) return
      pulseTimer = setInterval(paintPulse, 1000)
    }

    function syncPulse(data, t) {
      const restarts = Array.isArray(data?.restarts) ? data.restarts : []
      const now = Date.now()
      const live = restarts.find(item => item.live === true)
        ?? restarts.find(item => typeof item.at === 'string' && Date.parse(item.at) > now)
      pulseView.t = t
      if (live === undefined) {
        pulseView.live = undefined
        if (pulseEls !== undefined) {
          pulseEls.card.style.display = 'none'
          pulseEls.pill.style.display = 'none'
        }
        return
      }
      if (pulseView.live !== undefined && pulseUnit(pulseView.live) !== pulseUnit(live)) {
        pulseView.muted = undefined
      }
      pulseView.live = live
      ensurePulseEls()
      ensurePulseTimer()
      paintPulse()
    }

    function RestartPulse(props) {
      const t = typeof props?.t === 'function' ? props.t : activeT
      const { data } = useSnapshot()
      React.useEffect(() => {
        syncPulse(data, t)
      }, [data, t])
      return null
    }

    function WakeNotice(props) {
      const { raw, t } = props
      const parsed = parseWake(raw)
      const [open, setOpen] = React.useState(false)
      const toggle = () => setOpen(value => !value)
      return h('div', { style: wakeStyles.card, 'data-auto-resume': 'wake', 'data-open': open ? 'true' : 'false' },
        h('div', {
          style: wakeStyles.bar,
          role: 'button',
          tabIndex: 0,
          'aria-expanded': open ? 'true' : 'false',
          onClick: toggle,
          onKeyDown: event => {
            if (event.key === 'Enter' || event.key === ' ') {
              event.preventDefault()
              toggle()
            }
          },
        },
          h('span', { style: wakeStyles.chevron }, open ? '▾' : '▸'),
          h('span', { style: wakeStyles.glyph }, '⟳'),
          h('span', null, t('wake.title')),
          h('span', { style: wakeStyles.tag }, t('wake.tag'))),
        open ? h('div', { style: wakeStyles.body },
          h('div', { style: wakeStyles.head }, parsed.head),
          parsed.plan !== ''
            ? h('div', null,
                h('div', { style: wakeStyles.label }, t('wake.plan')),
                h('div', { style: wakeStyles.plan }, parsed.plan))
            : null,
          parsed.checks.length > 0
            ? h('div', null,
                h('div', { style: wakeStyles.label }, t('wake.checks')),
                h('ol', { style: wakeStyles.list },
                  parsed.checks.map((check, index) => h('li', { key: index, style: wakeStyles.item }, check))))
            : null,
          parsed.tail.map((paragraph, index) => h('div', { key: index, style: wakeStyles.tail }, paragraph)))
          : null)
    }

    /** 会话视图里的「重启续航」标签页。 */
    function AutoResumeView(props) {
      const { sessionId, t } = props
      const { data, error, reload } = useSnapshot()
      const [busy, setBusy] = React.useState(false)
      const [notice, setNotice] = React.useState(undefined)
      // 点完「重启 dsh」到服务端把 timer 列出来之间有几秒空窗，这段倒计时靠它撑着。
      const pending = snapshotHub.pending
      const setPending = React.useCallback(value => {
        snapshotHub.pending = value
        snapshotHub.publish()
      }, [])
      const [now, setNow] = React.useState(Date.now())

      // 秒级 tick：倒计时要动，不能等 30 秒才刷一次。
      React.useEffect(() => {
        const timer = setInterval(() => setNow(Date.now()), 1000)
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
          reload()
          return payload
        } catch (failure) {
          setNotice(`请求失败：${failure instanceof Error ? failure.message : String(failure)}`)
          return undefined
        } finally {
          setBusy(false)
        }
      }, [reload])

      const scheduleRestart = React.useCallback(async () => {
        const payload = await post(RESTART_ROUTE, {
          sessionId,
          delaySeconds: config !== undefined ? config.restartDelaySeconds : 45,
          // 是主人亲手点的，就别让 10 分钟冷却把人拦住；忙会话的守卫照旧生效。
          manual: true,
        })
        // 排上之后立刻在本地起倒计时：不等下一轮轮询（最长 4 秒），
        // 否则按钮点下去像没反应，主人会以为又是个死数字。
        if (payload !== undefined && payload.ok === true && typeof payload.at === 'string') {
          setPending({
            sessionId,
            unit: payload.unit,
            at: payload.at,
            seconds: typeof payload.seconds === 'number' ? payload.seconds : 45,
          })
        }
      }, [post, sessionId, config])

      const cancelRestart = React.useCallback(async () => {
        setPending(undefined)
        await post(CANCEL_ROUTE, { sessionId })
      }, [post, sessionId])

      const waitRestart = React.useCallback(() => {
        void post(WAIT_ROUTE, {
          sessionId,
          delaySeconds: config !== undefined ? config.restartDelaySeconds : 45,
        })
      }, [post, sessionId, config])

      const status = mine === undefined ? 'none' : mine.status
      const badge = badgeOf(status, t)

      const restarts = data !== undefined && Array.isArray(data.restarts) ? data.restarts : []
      // 重启是全局的：一台机器同时只有一次排着的，先到先得。
      // 先认 systemd 说的 live；systemd 一时没列出来（或 timer 刚起还没进 list-units），
      // 就退回插件自己写的那份记账——只要 at 还没到，它就是真的还没执行。
      const scheduledTimer = restarts.find(item => item.live === true)
        ?? restarts.find(item => typeof item.at === 'string' && Date.parse(item.at) > now)
      const liveTimer = scheduledTimer !== undefined
        ? scheduledTimer
        : pending !== undefined && Date.parse(pending.at) > now
          ? pending
          : undefined
      const myRestart = restarts.find(item => item.sessionId === sessionId)
      const busyList = data !== undefined && Array.isArray(data.busy) ? data.busy : []
      const waits = data !== undefined && Array.isArray(data.waits) ? data.waits : []
      const myWait = waits.find(item => item.sessionId === sessionId)
      const waitLeft = myWait === undefined ? 0 : Math.max(0, Math.round((Date.parse(myWait.deadline) - now) / 1000))
      const secondsLeft = liveTimer === undefined
        ? 0
        : Math.max(0, Math.round((Date.parse(liveTimer.at) - now) / 1000))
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
      const hero = liveTimer !== undefined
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
        : myWait !== undefined
          ? h('div', { style: styles.heroLive },
              h('div', { style: styles.heroTop },
                h('span', { style: styles.heroDotLive }),
                h('span', { style: styles.heroKicker }, t('hero.waiting')),
                h('span', { style: styles.heroAt }, t('hero.waitLeft', { seconds: waitLeft }))),
              h('div', { style: styles.heroClock }, countdownOf(waitLeft)),
              h('p', { style: styles.heroNote }, t('wait.detail', { poll: config !== undefined ? config.waitPollSeconds : 10 })),
              h('div', { style: styles.heroActions },
                h(PrimaryButton, {
                  label: t('action.cancelRestart'),
                  onClick: cancelRestart,
                  disabled: busy,
                  warn: true,
                })))
          : h('div', { style: styles.hero },
              h('div', { style: styles.heroTop },
                h('span', { style: styles.heroDotIdle }),
                h('span', { style: styles.heroKicker }, t('hero.idle'))),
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
              busyList.length > 0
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

    return {
      inject: ['slots', 'uiSession', 'locale', 'uiConversation'],
      apply(ctx) {
        ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'auto-resume: dictionaries')
        const t = ctx.locale.bind(NS)
        // dock 在 DOM 层自绘胶囊，拿不到 props.t，把当前语言绑到模块级。
        activeT = t
        ctx.slots.inject('conversation.view', () => ctx.slots.register({
          name: 'conversation.view',
          id: 'auto-resume',
          order: 21,
          locale: NS,
          label: () => t('view.label'),
        }, AutoResumeView))

        // 唤醒消息原本是一条折叠的 notice；认领之后交给 dock 换成灰色胶囊。
        ctx.effect(() => ctx.uiConversation.userText.register(createWakeRule()), 'auto-resume: wake rule')
        // 会话头部常驻倒计时：不切标签页也能看见「什么时候重启」。
        ctx.slots.inject('conversation.session.header.utilities', () => ctx.slots.register({
          name: 'conversation.session.header.utilities',
          id: 'auto-resume-pulse',
          order: 12,
          locale: NS,
        }, RestartPulse))
        ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
          name: 'conversation.composer.dock',
          id: 'auto-resume-chip',
          order: 43,
          locale: NS,
        }, NoteChip))
        ctx.slots.inject('conversation.user.text.node', () => ctx.slots.register({
          name: 'conversation.user.text.node',
          key: 'wake',
          priority: 100,
          locale: NS,
        }, WakeNotice))

        // 折叠条不走 conversation.composer.dock：那条路要把宿主原生行 display:none
        // 再自己插锚点，虚拟滚动一重渲染锚点就没了，消息会凭空消失。
        // 唤醒消息是我们自己投递的、有专属 text 规则，直接用规则渲染最稳。
      },
    }
  },
})
