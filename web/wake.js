import React from 'react'

const h = React.createElement

const WAKE_HEADS = [
  '[auto-resume] dsh 刚刚重启过',
  '[auto-resume] dsh has just restarted',
]
const PLAN_HEAD = /^重启前留下的计划：|^Plan left before the restart:/
const CHECK_HEAD = /^先按这个顺序自查|^Self-check in this order/

/** 只在整条消息以唤醒标记开头时认领。 */
export function createWakeRule() {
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

export function WakeNotice(props) {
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
