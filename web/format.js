import { styles } from './styles.js'

/** 把 ISO 时间变成「3 小时 12 分」这种剩余量。 */
export function remainingOf(expiresAt, now, t) {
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
export function timeOf(iso) {
  const value = Date.parse(iso)
  if (!Number.isFinite(value)) return '—'
  return new Date(value).toLocaleString()
}

/** 状态 → 徽标文案与样式。 */
/** 会话 id 太长，面板里只留尾巴。 */
export function shortId(id) {
  const text = String(id ?? '')
  return text === '' ? '—' : text.slice(-8)
}

export function badgeOf(status, t) {
  if (status === 'armed') return { text: t('status.armed'), style: styles.pillArmed }
  if (status === 'resumed') return { text: t('status.resumed'), style: styles.pill }
  if (status === 'expired') return { text: t('status.expired'), style: styles.pillMuted }
  if (typeof status === 'string' && status.startsWith('skipped:')) {
    return { text: `${t('status.skipped')} · ${status.slice(8)}`, style: styles.pillMuted }
  }
  return { text: t('status.none'), style: styles.pillMuted }
}

/** 秒数 → mm:ss（超过 1 小时变 h:mm:ss）。 */
export function countdownOf(seconds) {
  const total = Math.max(0, Math.floor(seconds))
  const hours = Math.floor(total / 3600)
  const minutes = Math.floor((total % 3600) / 60)
  const secs = total % 60
  const pad = value => String(value).padStart(2, '0')
  return hours > 0 ? `${hours}:${pad(minutes)}:${pad(secs)}` : `${pad(minutes)}:${pad(secs)}`
}

/** ISO 时刻 → HH:MM:SS，倒计时旁边那句「什么时候执行」。 */
export function clockOf(iso) {
  const value = Date.parse(iso)
  if (!Number.isFinite(value)) return '—'
  const at = new Date(value)
  const pad = number => String(number).padStart(2, '0')
  return `${pad(at.getHours())}:${pad(at.getMinutes())}:${pad(at.getSeconds())}`
}

/** 秒数 → 「3h 12m」/「45s」，用来讲已经跑了多久。 */
export function elapsedOf(seconds) {
  const total = Math.max(0, Math.floor(seconds))
  if (total < 60) return `${total}s`
  const minutes = Math.floor(total / 60)
  if (minutes < 60) return `${minutes}m`
  const hours = Math.floor(minutes / 60)
  const rest = minutes % 60
  return rest === 0 ? `${hours}h` : `${hours}h ${rest}m`
}
