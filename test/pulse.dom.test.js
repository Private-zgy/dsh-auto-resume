import { test } from 'node:test'
import assert from 'node:assert/strict'

/**
 * 卡片是原生 DOM，不渲染 React，所以可以拿最小 DOM stub 真跑一遍：
 * 加载 client bundle、执行 apply、拿到 RestartPulse 组件、喂一份「别的会话排了重启」的快照，
 * 断言卡片真的被建出来、显示出来、并且描边进度有值。
 *
 * 上一版取消按钮和 activeRunner 都是这么漏掉的（只跑语法和单测，没真驱动一次）。
 */
const makeEl = tag => ({
  tagName: tag,
  children: [],
  style: {},
  attrs: {},
  disabled: false,
  textContent: '',
  setAttribute(key, value) { this.attrs[key] = value },
  appendChild(child) { this.children.push(child); return child },
  addEventListener() {},
  getBoundingClientRect: () => ({ left: 0, top: 0, width: 0, height: 0 }),
})

test('卡片：别的会话排了重启，原生卡片会被建出来并显示', async t => {
  const realSetTimeout = globalThis.setTimeout
  const realSetInterval = globalThis.setInterval
  // 轮询与绘制的长定时器会把测试进程挂住；400ms 的量测重试要留着。
  globalThis.setTimeout = (fn, ms, ...rest) => (ms > 1000 ? 0 : realSetTimeout(fn, ms, ...rest))
  globalThis.setInterval = () => 0
  t.after(() => {
    globalThis.setTimeout = realSetTimeout
    globalThis.setInterval = realSetInterval
  })

  const body = makeEl('body')
  const content = makeEl('div')
  content.getBoundingClientRect = () => ({ left: 220, top: 60, width: 900, height: 700 })
  body.children.push(content)

  globalThis.document = {
    body,
    documentElement: { clientWidth: 1440 },
    createElement: makeEl,
    createElementNS: (_ns, tag) => makeEl(tag),
    querySelector: () => null,
  }

  const restarts = [{
    sessionId: 'session-other',
    unit: 'dsh-restart-auto.timer',
    at: new Date(Date.now() + 45_000).toISOString(),
    seconds: 45,
    live: true,
  }]
  globalThis.fetch = async () => ({
    ok: true,
    json: async () => ({ entries: [], config: {}, restarts, busy: [], waits: [], audit: [] }),
  })

  let captured
  globalThis.window = { __ModuleLoader__: { load(def) { captured = def } } }
  await import('../client.js')
  assert.equal(captured?.id, '@local/auto-resume')

  const fakeReact = {
    createElement: (...args) => ({ args }),
    Fragment: Symbol('fragment'),
    useState: init => [typeof init === 'function' ? init() : init, () => {}],
    useEffect: fn => { fn() },
    useLayoutEffect: fn => { fn() },
    useRef: value => ({ current: value }),
    useMemo: fn => fn(),
    useCallback: fn => fn(),
  }

  const mod = captured.factory(name => {
    if (name === 'react') return fakeReact
    throw new Error(`unexpected require: ${name}`)
  })

  let Pulse
  const ctx = {
    effect: fn => { fn() },
    locale: { register() {}, bind: () => key => key },
    slots: {
      inject: (_name, fn) => fn(),
      register: (def, component) => {
        if (def.id === 'auto-resume-pulse') Pulse = component
        return {}
      },
    },
    uiConversation: { userText: { register: () => ({}) } },
  }
  mod.apply(ctx)
  assert.equal(typeof Pulse, 'function', '应注册 conversation.session.header.utilities 卡片')

  Pulse({ t: key => key })
  await new Promise(resolve => setTimeout(resolve, 20))
  Pulse({ t: key => key })

  const card = body.children.find(el => el.attrs['data-auto-resume'] === 'pulse')
  assert.ok(card !== undefined, '卡片应被 append 到 document.body（而不是留在插槽里）')
  assert.equal(card.style.display, 'flex', '有 timer 时应显示')
  assert.equal(card.style.left, '670px', '应居中到内容区（220 + 900/2）')
  assert.equal(card.style.top, '70px', '应贴在内容区顶边 + 10')
  // 原生 DOM 不补 px：width/height/borderRadius 必须是带单位的字符串，否则背景只裹住文字。
  assert.equal(card.style.width, '300px', '卡片宽度要带单位')
  assert.equal(card.style.height, '124px', '卡片高度要带单位')
  assert.equal(card.style.borderRadius, '14px', '圆角要带单位')
  assert.equal(card.style.gap, '4px', 'gap 要带单位')
  assert.equal(String(card.style.zIndex), '2147483000', 'zIndex 不能带单位')

  const svg = card.children[0]
  const ring = svg.children[1]
  assert.ok(Number(ring.style.strokeDashoffset) >= 0, '描边应有剩余量')
  assert.ok(typeof ring.style.stroke === 'string' && ring.style.stroke.startsWith('hsl('), '描边颜色应按比例算')
})
