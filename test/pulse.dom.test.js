import { test } from 'node:test'
import assert from 'node:assert/strict'

function renderWithHooks(component) {
  const hooks = []
  return {
    render(props) {
      let index = 0
      const effects = []
      react.useState = initial => {
        const i = index++
        const state = hooks[i] ??= { value: initial }
        return [state.value, next => {
          state.value = typeof next === 'function' ? next(state.value) : next
        }]
      }
      react.useEffect = (effect, deps) => {
        const i = index++
        const previous = hooks[i]
        if (previous !== undefined && deps.every((dep, j) => dep === previous.deps[j])) return
        effects.push(() => {
          previous?.cleanup?.()
          hooks[i] = { deps, cleanup: effect() }
        })
      }
      react.useLayoutEffect = react.useEffect
      react.useRef = value => hooks[index++] ??= { current: value }
      const tree = component(props)
      for (const effect of effects) effect()
      return tree
    },
    unmount() {
      for (const hook of hooks) hook?.cleanup?.()
    },
  }
}

const react = {
  createElement: (type, props, ...children) => ({ type, props: props ?? {}, children }),
  useCallback: fn => fn,
}

function find(tree, matches) {
  if (tree == null || typeof tree !== 'object') return undefined
  if (matches(tree)) return tree
  for (const child of tree.children) {
    const node = find(child, matches)
    if (node !== undefined) return node
  }
}

const settle = () => new Promise(resolve => setImmediate(resolve))

test('浮层与标签页共享倒计时，收起可恢复，取消失败后仍可重试', async t => {
  const clockSkew = 300_000
  let now = Date.parse('2026-12-03T00:00:00Z') + clockSkew
  t.mock.method(Date, 'now', () => now)
  const unit = 'dsh-restart-auto.timer'
  const restart = { sessionId: 'session-a', unit, at: new Date(now - clockSkew + 45_000).toISOString(), seconds: 45 }
  const snapshot = {
    entries: [], config: { restartDelaySeconds: 45 }, restarts: [],
    restartUnitsAvailable: true, restartUnits: [],
  }
  let deferSnapshot = false
  let allowCancel = false
  t.mock.method(globalThis, 'fetch', async (route, options) => {
    switch (route) {
      case '/api/auto-resume.state':
        if (deferSnapshot) return new Promise(() => {})
        return Response.json({ ...snapshot, serverNow: now - clockSkew })
      case '/api/auto-resume.restart':
        return Response.json({ ok: true, ...restart })
      case '/api/auto-resume.cancel':
        assert.equal(JSON.parse(options.body).sessionId, restart.sessionId)
        if (!allowCancel) return Response.json({ ok: false }, { status: 409 })
        snapshot.restarts = []
        snapshot.restartUnits = []
        return Response.json({ ok: true, cancelled: true })
      default:
        throw new Error(`Unexpected route: ${route}`)
    }
  })

  let bundle
  globalThis.window = { __ModuleLoader__: { load(definition) { bundle = definition } } }
  t.after(() => { delete globalThis.window })
  await import('../client.js')
  const slots = new Map()
  const translate = key => key
  bundle.factory(() => react).apply({
    effect: fn => fn(),
    locale: { register() {}, bind: () => translate },
    slots: {
      inject: (_name, fn) => fn(),
      register: (options, component) => slots.set(options.name, component),
    },
    uiConversation: { userText: { register() {} } },
  })

  const pulse = renderWithHooks(slots.get('shell.overlay'))
  const tab = renderWithHooks(slots.get('conversation.view'))
  t.after(() => { pulse.unmount(); tab.unmount() })
  const renderPulse = () => pulse.render({ t: translate })
  const renderTab = () => tab.render({ t: translate, sessionId: restart.sessionId })

  assert.equal(renderPulse(), null)
  await settle()
  deferSnapshot = true
  const schedule = find(renderTab(), node => node.props.label === 'action.restartAfter')
  await schedule.props.onClick()
  let card = renderPulse()
  assert.equal(card.props['data-auto-resume'], 'pulse')
  assert.ok(find(card, node => node.children.includes('00:45')))
  assert.ok(find(renderTab(), node => node.children.includes('00:45')))

  now += 2000
  card = renderPulse()
  assert.ok(find(card, node => node.children.includes('00:43')))
  assert.ok(find(card, node => node.props.strokeDashoffset > 0))
  find(card, node => node.children.includes('pulse.dismiss')).props.onClick()
  const pill = renderPulse()
  assert.equal(pill.props['data-auto-resume'], 'pulse-pill')
  pill.props.onClick()

  deferSnapshot = false
  snapshot.restarts = [{ ...restart, live: true }]
  snapshot.restartUnits = [{ unit, active: 'active' }]
  await find(renderPulse(), node => node.children.includes('pulse.cancel')).props.onClick()
  await settle()
  now += 1000
  card = renderPulse()
  assert.ok(find(card, node => node.props.role === 'alert' && node.children.includes('pulse.cancelFail')))
  assert.ok(find(card, node => node.children.includes('00:42')))

  allowCancel = true
  await find(card, node => node.children.includes('pulse.cancel')).props.onClick()
  assert.equal(renderPulse(), null)
  assert.ok(find(renderTab(), node => node.children.includes('hero.idle')))

  // 同步后的历史记账即使到点时间还在未来，也不能让浮层回来。
  snapshot.restarts = [{ ...restart, live: false }]
  await find(renderTab(), node => node.children.includes('action.reload')).props.onClick()
  await settle()
  assert.equal(renderPulse(), null)

  const task = { id: 'task-example', sessionId: 'session-b', deadline: new Date(now - clockSkew + 9000).toISOString() }
  snapshot.task = { ...task, phase: 'waiting' }
  const reload = () => find(renderTab(), node => node.children.includes('action.reload')).props.onClick()
  await reload()
  await settle()
  assert.ok(find(renderPulse(), node => node.children.includes('hero.waiting')))
  assert.ok(find(renderTab(), node => node.children.includes('hero.waiting')))
  find(renderPulse(), node => node.children.includes('pulse.dismiss')).props.onClick()

  snapshot.task = { ...task, phase: 'preparing' }
  await reload()
  await settle()
  assert.equal(renderPulse().props['data-auto-resume'], 'pulse-pill')
  assert.ok(find(renderPulse(), node => node.children.includes('restart.preparing')))
  assert.ok(find(renderTab(), node => node.children.includes('restart.preparing')))
  renderPulse().props.onClick()

  snapshot.task = { ...task, phase: 'timed-out' }
  await reload()
  await settle()
  assert.ok(find(renderPulse(), node => node.children.includes('restart.timedOut')))
  assert.ok(find(renderTab(), node => node.children.includes('restart.timedOut')))
  assert.equal(find(renderPulse(), node => node.children.includes('pulse.cancel')), undefined)
})
