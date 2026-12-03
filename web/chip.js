import React from 'react'
import { restartTask, snapshotHub, taskLabel, useSnapshot } from './snapshot.js'

const h = React.createElement

/** 底部便签：把「排着的重启 / 等待空闲 / 便条数」聚成一行，窄、只给结论。 */
export function NoteChip({ t }) {
  const { data, pending } = useSnapshot()
  const [now, setNow] = React.useState(Date.now())
  React.useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])
  if (data === undefined) return null
  const fill = (key, vars) => {
    let text = t(key)
    Object.keys(vars).forEach(name => { text = text.split(`{${name}}`).join(String(vars[name])) })
    return text
  }
  const serverNow = now + snapshotHub.clockOffset
  const task = restartTask(data, pending, serverNow)
  const entries = Array.isArray(data.entries) ? data.entries : []
  const armed = entries.filter(entry => entry.status === 'armed')
  let text = ''
  let tone = 'idle'
  if (task?.phase === 'scheduled' && Number.isFinite(Date.parse(task.at))) {
    const left = Math.max(0, Math.ceil((Date.parse(task.at) - serverNow) / 1000))
    text = fill('chip.restarting', { left })
    tone = 'live'
  } else if (task && ['waiting', 'preparing', 'scheduled', 'cancelling'].includes(task.phase)) {
    text = taskLabel(task, t)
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
