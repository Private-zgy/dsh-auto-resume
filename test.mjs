import { test } from 'node:test'
import assert from 'node:assert/strict'
import { appendFileSync, mkdtempSync, writeFileSync, readFileSync, existsSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, join } from 'node:path'

const mod = await import('./index.js')
const t = mod.testing

const tmp = () => mkdtempSync(join(tmpdir(), 'auto-resume-'))
const statMode = path => statSync(path).mode
const statSize = path => statSync(path).size

function fakeCtx({ controller, sessions } = {}) {
  const services = new Map()
  if (controller !== undefined) services.set('sessionController', controller)
  if (sessions !== undefined) services.set('sessions', sessions)
  const registered = []
  const sections = []
  const ctx = {
    services,
    registered,
    sections,
    logger: { info() {}, warn() {} },
    get: key => services.get(key),
    tools: { register: def => { registered.push(def); return () => {} } },
    effect: fn => { const cleanup = fn(); return () => cleanup?.() },
    inject: (names, run) => {
      const scoped = {
        ...ctx,
        systemPrompt: { section: spec => { sections.push(spec); return () => {} } },
        connection: { fetch: { register: route => { ctx.routes?.push?.(route); return () => {} } } },
      }
      run(scoped)
    },
  }
  return ctx
}

test('配置合并：只认已知键，非法值忽略', () => {
  const cfg = t.normalizeConfig({ delaySeconds: 12, staleMinutes: -5, enabled: false, nope: 1 })
  assert.equal(cfg.delaySeconds, 12)
  assert.equal(cfg.staleMinutes, t.DEFAULTS.staleMinutes)
  assert.equal(cfg.enabled, false)
  assert.ok(!('nope' in cfg))
})

test('读便条：坏 JSON / 缺 sessionId 都当没有', () => {
  const dir = tmp()
  const p = join(dir, 's.json')
  assert.equal(t.readState(p), undefined)
  writeFileSync(p, '{not json')
  assert.equal(t.readState(p), undefined)
  writeFileSync(p, JSON.stringify({ note: 'x' }))
  assert.equal(t.readState(p), undefined)
})

test('写便条：原子写并能原样读回', () => {
  const dir = tmp()
  const p = join(dir, 'nested', 's.json')
  t.writeState(p, { sessionId: 's1', note: '干活', checks: ['a'], armedAt: new Date().toISOString(), attempts: 0 })
  const back = t.readState(p)
  assert.equal(back.sessionId, 's1')
  assert.deepEqual(back.checks, ['a'])
  assert.ok(existsSync(p))
  assert.ok(!existsSync(`${p}.tmp-${process.pid}`))
})

test('该不该唤醒：已唤醒 / 已撤销 / 过期都跳过', () => {
  const cfg = t.normalizeConfig({})
  const now = Date.parse('2026-11-30T12:00:00Z')
  const base = { sessionId: 's1', note: '', checks: [], armedAt: '2026-11-30T11:59:00Z', attempts: 0 }
  assert.equal(t.shouldResume(base, cfg, now).resume, true)
  // 默认一次性：唤醒过的便条不再叫醒，免得已结束的会话被反复拉活
  assert.equal(t.shouldResume({ ...base, resumedAt: '2026-11-30T11:59:30Z' }, cfg, now).reason, 'already-resumed')
  // 显式打开续条才会再叫醒
  const rearm = { ...cfg, rearmAfterWake: true }
  assert.equal(t.shouldResume({ ...base, resumedAt: '2026-11-30T11:59:30Z' }, rearm, now).reason, 'rearmed')
  // 续条有次数上限，防止几周前的会话被无限拉活
  assert.equal(t.shouldResume({ ...base, resumedAt: '2026-11-30T11:59:30Z', wakeCount: cfg.maxWakePerNote }, rearm, now).reason, 'max-wakes')
  // 上次唤醒太久远也算过期
  assert.equal(t.shouldResume({ ...base, resumedAt: '2026-11-30T08:00:00Z' }, { ...rearm, staleMinutes: 60 }, now).reason, 'stale')
  assert.equal(t.shouldResume({ ...base, skipped: 'disarmed' }, cfg, now).reason, 'skipped')
  const tight = { ...cfg, staleMinutes: 60 }
  assert.equal(t.shouldResume({ ...base, armedAt: '2026-11-30T10:00:00Z' }, tight, now).reason, 'stale')
  assert.equal(t.shouldResume(undefined, cfg, now).reason, 'no-state')
})

test('该不该唤醒：撤销过的便条即使续条还允许也不许再叫醒', () => {
  const cfg = t.normalizeConfig({})
  const now = Date.parse('2026-11-30T12:00:00Z')
  const state = { sessionId: 's', note: '', checks: [], armedAt: '2026-11-30T11:59:00Z', attempted: 0, resumedAt: '2026-11-30T11:59:30Z', wakeCount: 1, skipped: 'disarmed' }
  assert.equal(t.shouldResume(state, cfg, now).resume, false)
  assert.equal(t.shouldResume(state, cfg, now).reason, 'skipped')
})

test('唤醒消息：续着守的第二次必须说清「这是值守、旧计划只作参考」', () => {
  const relay = t.buildWakeText({ sessionId: 's', note: '旧的计划 A', checks: [], wakeCount: 1 })
  assert.ok(relay.includes('值守唤醒'), '第二次唤醒要标明是值守')
  assert.ok(relay.includes('第 2 次叫你'))
  assert.ok(relay.includes('只作参考'), '旧计划不能再被当成当前任务')
  assert.ok(relay.includes('看本会话最后一条主人消息'), '要指回当前上下文')
  const first = t.buildWakeText({ sessionId: 's', note: '新的计划 B', checks: [], wakeCount: 0 })
  assert.ok(!first.includes('值守唤醒'), '第一次唤醒是正经计划，不该降级')
  assert.ok(first.includes('重启前留下的计划'))
})

test('排重启：同一个会话 15 分钟内不许连排第二个', async () => {
  const dir = tmp()
  const cfg = t.normalizeConfig({ stateDir: dir })
  const mine = 'sess-loop'
  // 伪造一条 1 分钟前的记账：说明本会话刚排过
  const file = t.restartMarkFile(dir, mine)
  t.writeState(file, { sessionId: mine, unit: 'dsh-' + 'restart-auto.timer', // 11 分钟前：已经过了全局冷却（10 分钟），但还没过同会话限流（15 分钟）
    at: new Date(Date.now() - 11 * 60_000).toISOString(), seconds: 40 })
  const stub = stubRunner()
  const out = await t.scheduleRestart(cfg, stub.run, { sessionId: mine, seconds: 40, stateDir: dir })
  assert.equal(out.ok, false)
  assert.equal(out.reason, 'same-session-cooldown')
  assert.ok(out.remainSeconds > 0)
  assert.equal(stub.calls.filter(c => c.includes('systemd-run')).length, 0, '被限流时不许真去排')
  // force 可以绕
  const forced = await t.scheduleRestart(cfg, stub.run, { sessionId: mine, seconds: 40, stateDir: dir, force: true })
  assert.equal(forced.ok, true)
  assert.equal(stub.calls.filter(c => c.includes('systemd-run')).length, 1)
})

test('硬拦：命令藏在非 command 字段里也不放过', () => {
  const guards = []
  const ctx = { tools: { guard: fn => { guards.push(fn); return () => {} } }, get: () => undefined, inject: () => {} }
  t.registerRestartGuard(ctx, t.normalizeConfig({}))
  assert.equal(guards.length, 1)
  const sneaky = 'sudo systemd-run --on-active=25 ' + '--unit=dsh-' + 'restart-auto' + ' --collect /bin/systemctl ' + 'restart' + ' ' + 'dsh' + '.service'
  const deny = guards[0]({ name: 'terminal', arguments: { input: sneaky } })
  assert.ok(typeof deny === 'object' && typeof deny.reason === 'string', 'terminal 的 input 字段也要拦')
  const allow = guards[0]({ name: 'terminal', arguments: { input: 'ls -la /tmp' } })
  assert.equal(allow, undefined)
})

test('唤醒消息：带上计划、自带默认检查项、声明不是新指令', () => {
  const text = t.buildWakeText({ sessionId: 's', note: '把 thinking-guard 重启生效', checks: [] })
  assert.ok(text.includes('把 thinking-guard 重启生效'))
  assert.ok(text.includes('不是主人新发的指令'))
  assert.ok(text.includes(t.DEFAULT_CHECKS[0]))
  const custom = t.buildWakeText({ sessionId: 's', note: 'n', checks: ['查 A', '查 B'] })
  assert.ok(custom.includes('1. 查 A'))
  assert.ok(custom.includes('2. 查 B'))
})

test('唤醒消息：不带 form:notice，否则宿主折成灰条、卡片插槽接不到', () => {
  const message = t.wakeMessage('正文')
  assert.equal(message.role, 'user')
  assert.equal(message.source.kind, 'user', 'user 气泡才排得出卡片')
  assert.equal(message.source.plugin, 'auto-resume')
  assert.equal(message.source.form, undefined)
  assert.equal(message.content[0].text, '正文')
})

test('投递唤醒：resolveAgent 拿到 agent 后 followup 并 flush', async () => {
  const calls = []
  const agent = {
    session: { id: 'sess-1' },
    followup: message => calls.push(['followup', message.content[0].text]),
  }
  const ctx = fakeCtx({
    controller: { resolveAgent: async id => { calls.push(['resolve', id]); return { agent } } },
    sessions: { flush: async session => { calls.push(['flush', session.id]); return true } },
  })
  const result = await t.deliverWake({ ctx, cfg: t.normalizeConfig({}) }, { sessionId: 'sess-1', note: '继续', checks: [] })
  assert.equal(result.ok, true)
  assert.deepEqual(calls.map(c => c[0]), ['resolve', 'followup', 'flush'])
  assert.ok(calls[1][1].includes('继续'))
})

test('投递唤醒：resolveAgent 报错时返回 ok:false 不抛', async () => {
  const ctx = fakeCtx({ controller: { resolveAgent: async () => ({ error: { message: 'session/not-found' } }) } })
  const result = await t.deliverWake({ ctx, cfg: t.normalizeConfig({}) }, { sessionId: 'gone', note: '', checks: [] })
  assert.equal(result.ok, false)
  assert.ok(result.error.includes('session/not-found'))
})

test('投递唤醒：没有 sessionController 的 profile 直接放弃', async () => {
  const result = await t.deliverWake({ ctx: fakeCtx({}), cfg: t.normalizeConfig({}) }, { sessionId: 's', note: '', checks: [] })
  assert.equal(result.ok, false)
  assert.ok(result.error.includes('sessionController'))
})

test('启动唤醒：投递成功后续条，下一次重启仍然会投递', async () => {
  const dir = tmp()
  const p = join(dir, 's.json')
  t.writeState(p, { sessionId: 'sess-9', note: '继续干活', checks: [], armedAt: new Date().toISOString(), attempts: 0 })
  let followed = 0
  const ctx = fakeCtx({
    controller: { resolveAgent: async () => ({ agent: { session: { id: 'sess-9' }, followup: () => { followed += 1 } } }) },
    sessions: { flush: async () => true },
  })
  const cfg = t.normalizeConfig({ delaySeconds: 0, rearmAfterWake: true })
  const cancel = t.armBootResume({ ctx, cfg, logger: ctx.logger }, p)
  assert.equal(typeof cancel, 'function')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(followed, 1)
  assert.ok(typeof t.readState(p).resumedAt === 'string')

  assert.equal(t.readState(p).wakeCount, 1)

  // 第二次启动：默认续条，所以必须再投递一次（主人报的就是这里静默了）
  const cancel2 = t.armBootResume({ ctx, cfg, logger: ctx.logger }, p)
  assert.equal(typeof cancel2, 'function')
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(followed, 2)
  assert.equal(t.readState(p).wakeCount, 2)
})

test('启动唤醒：次数到顶之后不再投递', async () => {
  const dir = tmp()
  const p = join(dir, 's.json')
  const cfg = t.normalizeConfig({ delaySeconds: 0, maxWakePerNote: 2 })
  t.writeState(p, { sessionId: 'sess-top', note: '', checks: [], armedAt: new Date().toISOString(), resumedAt: new Date().toISOString(), attempts: 0, wakeCount: 2 })
  let followed = 0
  const ctx = fakeCtx({
    controller: { resolveAgent: async () => ({ agent: { session: { id: 'sess-top' }, followup: () => { followed += 1 } } }) },
    sessions: { flush: async () => true },
  })
  const cancel = t.armBootResume({ ctx, cfg, logger: ctx.logger }, p)
  assert.equal(cancel, undefined)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(followed, 0)
})

test('启动唤醒：关掉续条后恢复一次性，第二次重启静默', async () => {
  const dir = tmp()
  const p = join(dir, 's.json')
  const cfg = t.normalizeConfig({ delaySeconds: 0, rearmAfterWake: false })
  t.writeState(p, { sessionId: 'sess-once', note: '', checks: [], armedAt: new Date().toISOString(), attempts: 0 })
  let followed = 0
  const ctx = fakeCtx({
    controller: { resolveAgent: async () => ({ agent: { session: { id: 'sess-once' }, followup: () => { followed += 1 } } }) },
    sessions: { flush: async () => true },
  })
  t.armBootResume({ ctx, cfg, logger: ctx.logger }, p)
  await new Promise(resolve => setTimeout(resolve, 30))
  assert.equal(followed, 1)
  const cancel2 = t.armBootResume({ ctx, cfg, logger: ctx.logger }, p)
  assert.equal(cancel2, undefined)
  await new Promise(resolve => setTimeout(resolve, 20))
  assert.equal(followed, 1)
})

test('启动唤醒：过期便条被标 skipped', async () => {
  const dir = tmp()
  const p = join(dir, 's.json')
  t.writeState(p, { sessionId: 's', note: '', checks: [], armedAt: '2020-01-01T00:00:00Z', attempts: 0 })
  const ctx = fakeCtx({})
  const cancel = t.armBootResume({ ctx, cfg: t.normalizeConfig({}), logger: ctx.logger }, p)
  assert.equal(cancel, undefined)
  assert.equal(t.readState(p).skipped, 'stale')
})

test('工具：arm 写便条，status 能读，disarm 标 skipped', async () => {
  const dir = tmp()
  const ctx = fakeCtx({})
  mod.apply(ctx, { stateDir: dir, delaySeconds: 0 })
  assert.equal(ctx.registered.length, 1)
  const tool = ctx.registered[0]
  assert.equal(tool.name, 'auto_resume')
  assert.match(tool.name, /^[a-zA-Z0-9_-]+$/)

  const exec = { agent: { session: { id: 'sess-x', cwd: '/tmp' } } }
  const armed = await tool.execute({ action: 'arm', note: '重启后查面板', checks: '看日志;看进程' }, exec)
  assert.ok(tool.output.render({}, armed)[0].text.includes('已写下便条'))
  const p = t.stateFile(dir, 'sess-x')
  const state = t.readState(p)
  assert.equal(state.sessionId, 'sess-x')
  assert.deepEqual(state.checks, ['看日志', '看进程'])

  const status = await tool.execute({ action: 'status' }, exec)
  assert.ok(tool.output.render({}, status)[0].text.includes('sess-x'))

  await tool.execute({ action: 'disarm' }, exec)
  assert.equal(t.readState(p).skipped, 'disarmed')
})

test('工具：arm 缺 note 或拿不到 session 时报错', async () => {
  const dir = tmp()
  const ctx = fakeCtx({})
  mod.apply(ctx, { stateDir: dir, delaySeconds: 0 })
  const tool = ctx.registered[0]
  // 宿主把 execute 的异常转成 isError 结果，所以这里断言 throw。
  await assert.rejects(tool.execute({ action: 'arm' }, { agent: { session: { id: 's' } } }), /需要 note/)
  await assert.rejects(tool.execute({ action: 'arm', note: 'x' }, { agent: {} }), /拿不到当前会话 id/)
  // 工具必须带 output，否则宿主 register() 直接 TypeError、整个插件不激活。
  assert.equal(typeof tool.output.render, 'function')
  assert.equal(tool.output.schema.type, 'object')
})

// ── 多会话并存时的稳定性 ──────────────────────────────────────────

test('多便条：两个会话各写各的，互不覆盖', async () => {
  const dir = tmp()
  const ctx = fakeCtx({})
  mod.apply(ctx, { stateDir: dir, delaySeconds: 0 })
  const tool = ctx.registered[0]
  await tool.execute({ action: 'arm', note: 'A 的计划' }, { agent: { session: { id: 'sess-A' } } })
  await tool.execute({ action: 'arm', note: 'B 的计划' }, { agent: { session: { id: 'sess-B' } } })
  const all = t.listStates(dir)
  assert.equal(all.length, 2)
  assert.equal(t.readState(t.stateFile(dir, 'sess-A')).note, 'A 的计划')
  assert.equal(t.readState(t.stateFile(dir, 'sess-B')).note, 'B 的计划')

  // disarm 只撤自己那张
  await tool.execute({ action: 'disarm' }, { agent: { session: { id: 'sess-A' } } })
  assert.equal(t.readState(t.stateFile(dir, 'sess-A')).skipped, 'disarmed')
  assert.equal(t.readState(t.stateFile(dir, 'sess-B')).skipped, undefined)
})

test('容量上限：超过 maxWake 的标 capacity，不丢、留到下次', async () => {
  const dir = tmp()
  const now = Date.now()
  for (let i = 0; i < 5; i += 1) {
    t.writeStateTo(dir, {
      sessionId: `s${i}`, note: 'x', checks: [], attempts: 0,
      armedAt: new Date(now - (5 - i) * 1000).toISOString(),
    })
  }
  const woken = []
  const ctx = fakeCtx({
    controller: { resolveAgent: async id => { woken.push(id); return { agent: { followup() {}, session: { id } } } } },
    sessions: { flush: async () => {} },
  })
  t.runBootWakes({ ctx, cfg: t.normalizeConfig({ delaySeconds: 0, wakeGapSeconds: 0, maxWake: 3 }), logger: ctx.logger }, dir)
  await new Promise(r => setTimeout(r, 120))
  assert.deepEqual(woken, ['s0', 's1', 's2'])
  assert.equal(t.readState(t.stateFile(dir, 's3')).skipped, 'capacity')
  assert.equal(t.readState(t.stateFile(dir, 's4')).skipped, 'capacity')
})

test('会话已在内存：照样投递唤醒，不做 already-active 跳过', async () => {
  const dir = tmp()
  t.writeStateTo(dir, { sessionId: 'live', note: 'x', checks: [], attempts: 0, armedAt: new Date().toISOString() })
  let called = 0
  let delivered = 0
  const services = new Map()
  const controller = { resolveAgent: async () => { called += 1; return { agent: { followup() { delivered += 1 }, session: { id: 'live' } } } } }
  const ctx = fakeCtx({ controller, sessions: { flush: async () => {} } })
  services.set('sessionController', controller)
  services.set('sessions', { flush: async () => {} })
  services.set('agents', { get: id => (id === 'live' ? { session: { id } } : undefined) })
  ctx.get = key => services.get(key)
  t.runBootWakes({ ctx, cfg: t.normalizeConfig({ delaySeconds: 0, wakeGapSeconds: 0, rearmAfterWake: true }), logger: ctx.logger }, dir)
  await new Promise(r => setTimeout(r, 100))
  assert.equal(called, 1, '活着的会话也要 resolve 一次')
  assert.equal(delivered, 1, '唤醒消息必须真的投递出去')
  const after = t.readState(t.stateFile(dir, 'live'))
  assert.equal(after.skipped, undefined)
  assert.ok(after.resumedAt, '投递成功后写 resumedAt')
})

test('唤醒锁：别的进程正在唤醒时本次直接退出', async () => {
  const dir = tmp()
  t.writeStateTo(dir, { sessionId: 's', note: 'x', checks: [], attempts: 0, armedAt: new Date().toISOString() })
  writeFileSync(join(dir, '.wake.lock'), JSON.stringify({ pid: 999, at: new Date().toISOString() }))
  let called = 0
  const ctx = fakeCtx({
    controller: { resolveAgent: async () => { called += 1; return { agent: { followup() {}, session: { id: 's' } } } } },
    sessions: { flush: async () => {} },
  })
  t.runBootWakes({ ctx, cfg: t.normalizeConfig({ delaySeconds: 0, wakeGapSeconds: 0 }), logger: ctx.logger }, dir)
  await new Promise(r => setTimeout(r, 100))
  assert.equal(called, 0)
  assert.equal(t.readState(t.stateFile(dir, 's')).resumedAt, undefined)
})

test('唤醒锁会过期：上个进程崩溃留下的锁不永久拦住', () => {
  const dir = tmp()
  writeFileSync(join(dir, '.wake.lock'), '{"pid":1}')
  const cfg = t.normalizeConfig({ lockMinutes: 0 })
  const release = t.acquireWakeLock(dir, cfg)
  assert.equal(typeof release, 'function')
  release()
  assert.ok(!existsSync(join(dir, '.wake.lock')))
})

test('旧单便条文件会被迁移进目录并留档', () => {
  const dir = tmp()
  const legacy = join(dir, 'auto-resume.json')
  t.writeState(legacy, { sessionId: 'old-sess', note: '旧计划', checks: [], attempts: 0, armedAt: new Date().toISOString() })
  const migrated = t.migrateLegacy(join(dir, 'd'), legacy)
  assert.equal(migrated, 'old-sess')
  assert.equal(t.readState(t.stateFile(join(dir, 'd'), 'old-sess')).note, '旧计划')
  assert.ok(existsSync(`${legacy}.migrated`))
  assert.ok(!existsSync(legacy))
})

test('单张唤醒失败不阻塞后面的：前一张写 lastError，后一张照常醒', async () => {
  const dir = tmp()
  const now = Date.now()
  t.writeStateTo(dir, { sessionId: 'bad', note: 'x', checks: [], attempts: 0, armedAt: new Date(now - 2000).toISOString() })
  t.writeStateTo(dir, { sessionId: 'good', note: 'y', checks: [], attempts: 0, armedAt: new Date(now - 1000).toISOString() })
  const woken = []
  const ctx = fakeCtx({
    controller: {
      resolveAgent: async id => (id === 'bad'
        ? { error: { message: 'session/writer-held' } }
        : (woken.push(id), { agent: { followup() {}, session: { id } } })),
    },
    sessions: { flush: async () => {} },
  })
  t.runBootWakes({
    ctx,
    cfg: t.normalizeConfig({ delaySeconds: 0, wakeGapSeconds: 0, maxAttempts: 0, rearmAfterWake: true }),
    logger: ctx.logger,
  }, dir)
  await new Promise(r => setTimeout(r, 150))
  assert.match(t.readState(t.stateFile(dir, 'bad')).lastError, /writer-held/)
  assert.deepEqual(woken, ['good'])
  assert.ok(typeof t.readState(t.stateFile(dir, 'good')).resumedAt === 'string')
})

test('一次性便条：唤醒后挪进 done/，下一次启动不再认领', async () => {
  const dir = tmp()
  const file = t.stateFile(dir, 'once')
  t.writeStateTo(dir, { sessionId: 'once', note: 'x', checks: [], attempts: 0, armedAt: new Date().toISOString() })
  const ctx = fakeCtx({
    controller: { resolveAgent: async () => ({ agent: { followup() {}, session: { id: 'once' } } }) },
    sessions: { flush: async () => {} },
  })
  t.runBootWakes({ ctx, cfg: t.normalizeConfig({ delaySeconds: 0, wakeGapSeconds: 0 }), logger: ctx.logger }, dir)
  await new Promise(r => setTimeout(r, 120))
  assert.equal(existsSync(file), false, '用过的便条要从列表里消失')
  const archived = t.readState(join(dir, 'done', basename(file)))
  if (process.platform !== 'win32') {
    assert.equal(statSync(join(dir, 'done')).mode & 0o777, 0o700)
    assert.equal(statSync(join(dir, 'done', basename(file))).mode & 0o777, 0o600)
  }
  assert.equal(archived.skipped, 'resumed', '留下一次性标记')
  assert.ok(typeof archived.resumedAt === 'string')
})

/** 造一个只收 on 的 ctx，返回触发 pre-step 的函数。 */
function hookCtx() {
  const listeners = new Map()
  return {
    on(name, handler) { listeners.set(name, handler); return () => {} },
    /** 触发 pre-step，next() 返回一条干净的 enter。 */
    async fire(sessionId) {
      const handler = listeners.get('agent/pre-step')
      assert.ok(typeof handler === 'function', 'pre-step listener missing')
      return handler(
        { agent: { session: { id: sessionId } }, messages: [], turn: 1, step: 1 },
        () => Promise.resolve({ kind: 'enter', messages: [] }),
      )
    },
  }
}

test('过期预警：便条还年轻时不打扰', async () => {
  const dir = tmp()
  const ctx = hookCtx()
  t.registerExpiryWarning(ctx, dir, t.normalizeConfig({}))
  t.writeStateTo(dir, { sessionId: 'fresh', note: '刚写的', checks: [], attempts: 0, armedAt: new Date().toISOString() })
  const decision = await ctx.fire('fresh')
  assert.deepEqual(decision.messages, [])
})

test('过期预警：剩不到三成时插一条通知，点名剩余分钟', async () => {
  const dir = tmp()
  const cfg = t.normalizeConfig({ staleMinutes: 60 })
  const ctx = hookCtx()
  t.registerExpiryWarning(ctx, dir, cfg)
  t.writeStateTo(dir, {
    sessionId: 'old', note: '继续修 index.js', checks: [], attempts: 0,
    armedAt: new Date(Date.now() - 50 * 60_000).toISOString(),
  })
  const decision = await ctx.fire('old')
  assert.equal(decision.messages.length, 1)
  const message = decision.messages[0]
  assert.equal(message.source.kind, 'auto-resume')
  assert.equal(message.source.form, 'notice')
  assert.match(message.source.summary, /约 10 分钟后过期/)
  assert.match(message.content[0].text, /继续修 index\.js/)
  assert.match(message.content[0].text, /disarm/)
})

test('过期预警：同一条便条只提醒一次', async () => {
  const dir = tmp()
  const ctx = hookCtx()
  t.registerExpiryWarning(ctx, dir, t.normalizeConfig({ staleMinutes: 60 }))
  t.writeStateTo(dir, {
    sessionId: 'once', note: 'x', checks: [], attempts: 0,
    armedAt: new Date(Date.now() - 55 * 60_000).toISOString(),
  })
  assert.equal((await ctx.fire('once')).messages.length, 1)
  assert.equal((await ctx.fire('once')).messages.length, 0)
})

test('过期预警：已唤醒或已撤销的便条不再提', async () => {
  const dir = tmp()
  const ctx = hookCtx()
  t.registerExpiryWarning(ctx, dir, t.normalizeConfig({ staleMinutes: 60 }))
  const old = new Date(Date.now() - 59 * 60_000).toISOString()
  t.writeStateTo(dir, { sessionId: 'done', note: 'x', checks: [], attempts: 0, armedAt: old, resumedAt: old })
  t.writeStateTo(dir, { sessionId: 'gone', note: 'x', checks: [], attempts: 0, armedAt: old, skipped: 'disarmed' })
  assert.equal((await ctx.fire('done')).messages.length, 0)
  assert.equal((await ctx.fire('gone')).messages.length, 0)
})

test('常驻规则：所有会话都能看到「重启前先 arm」', () => {
  const ctx = fakeCtx()
  mod.apply(ctx, { stateDir: tmp(), delaySeconds: 0 })
  const sec = ctx.sections.find(x => x.name === 'auto-resume-policy')
  assert.ok(sec, 'policy section registered')
  assert.equal(sec.order, 700)
  assert.equal(sec.interpolate, false)
  assert.match(sec.text, /auto_resume\(\{ action: 'arm'/)
  assert.match(sec.text, /不要凭空 arm/)
  assert.match(sec.text, /disarm/)
})

test('常驻规则：没有 systemPrompt 服务时安静跳过', () => {
  const ctx = fakeCtx()
  ctx.inject = () => { throw new Error('should not be reached without systemPrompt') }
  assert.doesNotThrow(() => t.registerPolicy({ ...ctx, inject: undefined }))
})

/* ───────────────────── 延迟重启 ───────────────────── */

/** 桩执行器：记下每次调用，按脚本返回。 */
function stubRunner(script = {}) {
  const calls = []
  const run = async (command, args) => {
    calls.push([command, ...args].join(' '))
    const key = `${command} ${args[0] ?? ''}`
    const out = script[key] ?? script[command]
    if (out instanceof Error) throw out
    if (typeof out === 'function') return out(command, args) ?? { stdout: '', stderr: '' }
    return { stdout: out ?? '', stderr: '' }
  }
  return { run, calls }
}

test('unit 名：剔除非法字符，只留末 10 位', () => {
  // 'abc-123-def-456-ghi-789' 去掉非字母数字 = abc123def456ghi789，末 10 位 = f456ghi789
  assert.equal(t.restartUnitName('p', 'abc-123-def-456-ghi-789'), 'p-f456ghi789')
  assert.equal(t.restartUnitName('p', 'sess::001'), 'p-sess001')
  assert.equal(t.restartUnitName('p', ''), 'p-session')
})

test('argv：默认模板替换 seconds/unit/service，自定义模板照换', () => {
  const cfg = t.normalizeConfig({})
  const def = t.restartArgv(cfg, 45, 'u1')
  assert.equal(def.command, 'sudo')
  assert.deepEqual(def.args, ['-n', 'systemd-run', '--on-active=45', '--unit=u1', '--collect', '/bin/systemctl', 'restart', 'dsh.service'])
  const custom = t.restartArgv(t.normalizeConfig({ restartCommand: 'reboot-helper --in {seconds}s --unit {unit}', serviceUnit: 'x.service' }), 7, 'u2')
  assert.equal(custom.command, 'reboot-helper')
  assert.deepEqual(custom.args, ['--in', '7s', '--unit', 'u2'])
})

test('列 timer：只留前缀匹配的行', async () => {
  const cfg = t.normalizeConfig({})
  const stub = stubRunner({
    'systemctl list-units': [
      'dsh-restart-auto-a1.timer loaded active waiting 排着的重启',
      'dsh.service loaded active running dsh',
      'dsh-restart-auto-a1.service loaded inactive dead 已跑过',
    ].join('\n'),
  })
  const rows = await t.listRestartUnits(cfg, stub.run)
  assert.deepEqual(rows.map(r => r.unit), ['dsh-restart-auto-a1.timer', 'dsh-restart-auto-a1.service'])
  assert.equal(rows[0].active, 'active')
})

test('列 timer：全局那个不带会话后缀的也要收下（曾经被自己的过滤丢掉）', async () => {
  const cfg = t.normalizeConfig({})
  const stub = stubRunner({
    'systemctl list-units': [
      'dsh-restart-auto.timer loaded active waiting 排着的重启',
      'dsh-restart-autoprobe.timer loaded inactive dead 探测残留',
    ].join('\n'),
  })
  const rows = await t.listRestartUnits(cfg, stub.run)
  assert.deepEqual(rows.map(r => r.unit), ['dsh-restart-auto.timer'], '别的单元不能误收')
  assert.equal(rows[0].active, 'active')
})

test('列 timer：systemctl 报错时安静返回空', async () => {
  const rows = await t.listRestartUnits(t.normalizeConfig({}), async () => { throw new Error('no systemd') })
  assert.deepEqual(rows, [])
})

test('排重启：已有同名 timer 就拒绝重排', async () => {
  const cfg = t.normalizeConfig({})
  const unit = t.restartUnitName(cfg.restartUnitPrefix, 's1')
  const stub = stubRunner({ 'systemctl list-units': `${unit}.timer loaded active waiting x` })
  const result = await t.scheduleRestart(cfg, stub.run, { sessionId: 's1', seconds: 30 })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'already-scheduled')
  assert.equal(stub.calls.filter(c => c.startsWith('sudo')).length, 0)
})

test('排重启：正常时调 sudo systemd-run 并给出时间', async () => {
  const cfg = t.normalizeConfig({ restartDelaySeconds: 45 })
  const stub = stubRunner({ 'systemctl list-units': '' })
  const result = await t.scheduleRestart(cfg, stub.run, { sessionId: 's1' })
  assert.equal(result.ok, true)
  assert.equal(result.seconds, 45)
  assert.match(result.unit, /^dsh-restart-auto\.timer$/)
  assert.ok(Math.abs(Date.parse(result.at) - Date.now() - 45_000) < 5_000)
  assert.equal(stub.calls.at(-1).startsWith('sudo -n systemd-run --on-active=45 --unit='), true)
  assert.match(stub.calls.at(-1), /restart dsh\.service$/)
})

test('排重启：命令失败时把 stderr 带回来', async () => {
  const cfg = t.normalizeConfig({})
  const stub = stubRunner({
    'systemctl list-units': '',
    sudo: Object.assign(new Error('boom'), { stderr: 'polkit denied' }),
  })
  const result = await t.scheduleRestart(cfg, stub.run, { sessionId: 's1' })
  assert.equal(result.ok, false)
  assert.equal(result.reason, 'command-failed')
  assert.equal(result.detail, 'polkit denied')
})

test('排重启：配置关掉时直接抛', async () => {
  const cfg = t.normalizeConfig({ allowScheduleRestart: false })
  await assert.rejects(() => t.scheduleRestart(cfg, async () => ({ stdout: '' }), { sessionId: 's1' }), /allowScheduleRestart/)
})

test('取消重启：stop 成功算取消，失败不抛', async () => {
  const cfg = t.normalizeConfig({})
  const ok = stubRunner({})
  const r1 = await t.cancelRestart(cfg, ok.run, 's1')
  assert.equal(r1.cancelled, true)
  assert.match(ok.calls[0], /^sudo -n systemctl stop dsh-restart-auto\.timer$/)
  assert.equal(ok.calls.some(c => c.includes('reset-failed')), true)

  const bad = stubRunner({ sudo: new Error('nope') })
  const r2 = await t.cancelRestart(cfg, bad.run, 's1')
  assert.equal(r2.cancelled, false)
})

test('忙会话：只报有打开轮次的，排除自己', () => {
  const ctx = {
    agents: {
      list: () => [
        { session: { id: 's1' } },
        { session: { id: 's2' } },
        { session: { id: 's3' } },
      ],
      turnBoundaryOf: session => (session.id === 's2' ? { openTurnStartSeq: 5 } : { openTurnStartSeq: null }),
    },
  }
  assert.deepEqual(t.busySessions(ctx, 's1'), ['s2'])
  assert.deepEqual(t.busySessions(ctx, 's2'), [])
  assert.deepEqual(t.busySessions({}, 's1'), [])
})

test('工具 restart：写便条 + 排重启，busy 一起报出来', async () => {
  const dir = tmp()
  const calls = []
  const stub = stubRunner({ 'systemctl list-units': '' })
  t.setRestartRunner(stub.run)
  const ctx = fakeCtx()
  ctx.agents = {
    list: () => [{ session: { id: 'other-1' } }],
    turnBoundaryOf: () => ({ openTurnStartSeq: 1 }),
  }
  mod.apply(ctx, { stateDir: dir, restartGuard: 'block' })
  const tool = ctx.registered.find(def => def.name === 'auto_resume')
  try {
    const value = await tool.execute(
      { action: 'restart', note: '重启后验 x', checks: 'a;b', restartDelaySeconds: 30 },
      { agent: { session: { id: 's1', cwd: '/tmp' } } },
    )
    // block 守卫：有人在忙就拒绝排，但便条照样写。
    assert.equal(value.ok, false)
    assert.equal(value.guarded, 'block')
    assert.deepEqual(value.busy.map(item => item.id), ['other-1'])
    assert.match(value.message, /other-1/)
    assert.equal(stub.calls.some(c => c.includes('--on-active')), false)
    const saved = t.readState(t.stateFile(dir, 's1'))
    assert.equal(saved.note, '重启后验 x')
    assert.deepEqual(saved.checks, ['a', 'b'])

    // 主人说"别管它们"：带 force 才真排。
    const forced = await tool.execute(
      { action: 'restart', note: '重启后验 x', checks: 'a;b', restartDelaySeconds: 30, force: true },
      { agent: { session: { id: 's1', cwd: '/tmp' } } },
    )
    assert.equal(forced.ok, true)
    assert.equal(forced.restartUnit, 'dsh-restart-auto.timer')
    assert.match(forced.message, /30 秒后/)
    assert.equal(stub.calls.some(c => c.includes('--on-active=30')), true)
  } finally {
    t.setRestartRunner(null)
  }
})

test('工具 arm 不带 restart 时不碰 systemd', async () => {
  const dir = tmp()
  const stub = stubRunner({ 'systemctl list-units': '' })
  t.setRestartRunner(stub.run)
  const ctx = fakeCtx()
  mod.apply(ctx, { stateDir: dir })
  const tool = ctx.registered.find(def => def.name === 'auto_resume')
  try {
    const value = await tool.execute({ action: 'arm', note: '只留便条' }, { agent: { session: { id: 's9' } } })
    assert.equal(value.ok, true)
    assert.equal(value.restartUnit, undefined)
    assert.equal(stub.calls.length, 0)
  } finally {
    t.setRestartRunner(null)
  }
})

test('工具 disarm：顺带取消排着的重启', async () => {
  const dir = tmp()
  const stub = stubRunner({ 'systemctl list-units': '' })
  t.setRestartRunner(stub.run)
  const ctx = fakeCtx()
  mod.apply(ctx, { stateDir: dir })
  const tool = ctx.registered.find(def => def.name === 'auto_resume')
  try {
    t.writeStateTo(dir, { sessionId: 's5', note: 'x', checks: [], armedAt: new Date().toISOString(), attempts: 0 })
    const value = await tool.execute({ action: 'disarm' }, { agent: { session: { id: 's5' } } })
    assert.equal(value.ok, true)
    assert.match(value.message, /取消了排着的重启/)
    assert.equal(t.readState(t.stateFile(dir, 's5')).skipped, 'disarmed')
  } finally {
    t.setRestartRunner(null)
  }
})

test('工具 cancel：没有 timer 时如实说没在跑', async () => {
  const dir = tmp()
  const stub = stubRunner({ sudo: new Error('not found') })
  t.setRestartRunner(stub.run)
  const ctx = fakeCtx()
  mod.apply(ctx, { stateDir: dir })
  const tool = ctx.registered.find(def => def.name === 'auto_resume')
  try {
    const value = await tool.execute({ action: 'cancel' }, { agent: { session: { id: 's7' } } })
    assert.equal(value.ok, true)
    assert.match(value.message, /没有排着的重启/)
  } finally {
    t.setRestartRunner(null)
  }
})

test('guardVerdict：三档与无忙会话', () => {
  const busy = [{ id: 'a', reasons: ['turn'] }]
  assert.equal(t.guardVerdict({ restartGuard: 'block' }, busy), 'block')
  assert.equal(t.guardVerdict({ restartGuard: 'wait' }, busy), 'wait')
  assert.equal(t.guardVerdict({ restartGuard: 'off' }, busy), 'allow')
  assert.equal(t.guardVerdict({ restartGuard: 'block' }, []), 'allow')
})

test('probeBusy：轮次 / 终端 / 工作区都报出来', () => {
  const ctx = {
    agents: {
      list: () => [{ session: { id: 's2' } }, { session: { id: 's3' } }],
      turnBoundaryOf: session => ({ openTurnStartSeq: session.id === 's2' ? 7 : null }),
    },
    terminals: { hasOwnerActivity: agent => agent.session.id === 's3' },
    workingDirectory: { get: session => `/work/${session.id}` },
  }
  const busy = t.probeBusy(ctx, 's1')
  assert.equal(busy.length, 2)
  const two = busy.find(item => item.id === 's2')
  assert.deepEqual(two.reasons, ['turn'])
  assert.equal(two.cwd, '/work/s2')
  assert.equal(two.since, 7)
  const three = busy.find(item => item.id === 's3')
  assert.deepEqual(three.reasons, ['terminal'])
  assert.equal(t.describeBusy(busy).includes('/work/s2'), true)
})

test('probeBusy：子代理不算"会被掐断的会话"', () => {
  const ctx = {
    agents: {
      list: () => [
        { session: { id: 's2', meta: {} } },
        { session: { id: 'sub-a', meta: { origin: 'subagent', parentSession: 's2' } } },
        { session: { id: 'sub-b', meta: { parentSession: 's2' } } },
      ],
      turnBoundaryOf: () => ({ openTurnStartSeq: 5 }),
    },
    terminals: { hasOwnerActivity: () => false },
    workingDirectory: { get: session => `/work/${session.id}` },
  }
  const busy = t.probeBusy(ctx, 's1')
  assert.deepEqual(busy.map(item => item.id), ['s2'])
  assert.equal(busy.probed, 3)
  assert.equal(busy.skippedSubagents, 2)
})

test('工具 restart：restartGuard=wait 时不排 timer，只写等待记账', async () => {
  const dir = tmp()
  const stub = stubRunner({ 'systemctl list-units': '' })
  t.setRestartRunner(stub.run)
  const ctx = fakeCtx()
  ctx.agents = {
    list: () => [{ session: { id: 'other-1' } }],
    turnBoundaryOf: () => ({ openTurnStartSeq: 3 }),
  }
  mod.apply(ctx, { stateDir: dir, restartGuard: 'wait', waitPollSeconds: 60 })
  const tool = ctx.registered.find(def => def.name === 'auto_resume')
  try {
    const value = await tool.execute(
      { action: 'restart', note: '等空闲', restartDelaySeconds: 20 },
      { agent: { session: { id: 's1', cwd: '/tmp' } } },
    )
    assert.equal(value.ok, true)
    assert.equal(value.guarded, 'wait')
    assert.equal(typeof value.waitUntil, 'string')
    assert.equal(stub.calls.some(c => c.includes('--on-active')), false)
    assert.equal(t.readWaits(dir).length, 1)
    t.stopRestartWait('s1', dir)
    assert.equal(t.readWaits(dir).length, 0)
  } finally {
    t.stopAllWaits()
    t.setRestartRunner(null)
  }
})

test('等待到空闲后自动排上重启', async () => {
  const dir = tmp()
  const stub = stubRunner({ 'systemctl list-units': '' })
  t.setRestartRunner(stub.run)
  let running = true
  const ctx = {
    agents: {
      list: () => (running ? [{ session: { id: 'other-1' } }] : []),
      turnBoundaryOf: () => ({ openTurnStartSeq: running ? 1 : null }),
    },
  }
  t.startRestartWait({ cfg: t.normalizeConfig({ stateDir: dir, waitPollSeconds: 1, waitMaxMinutes: 5 }), ctx, stateDir: dir, sessionId: 's1', seconds: 25 })
  await new Promise(resolve => setTimeout(resolve, 1100))
  running = false
  await new Promise(resolve => setTimeout(resolve, 1300))
  t.stopAllWaits()
  t.setRestartRunner(null)
  assert.equal(stub.calls.some(c => c.includes('--on-active=25')), true)
})

test('等待超时放弃，不排重启', async () => {
  const dir = tmp()
  const stub = stubRunner({ 'systemctl list-units': '' })
  t.setRestartRunner(stub.run)
  const ctx = {
    agents: {
      list: () => [{ session: { id: 'other-1' } }],
      turnBoundaryOf: () => ({ openTurnStartSeq: 1 }),
    },
  }
  t.startRestartWait({ cfg: t.normalizeConfig({ stateDir: dir, waitPollSeconds: 1, waitMaxMinutes: 0.02 }), ctx, stateDir: dir, sessionId: 's1', seconds: 25 })
  await new Promise(resolve => setTimeout(resolve, 2600))
  t.stopAllWaits()
  t.setRestartRunner(null)
  assert.equal(stub.calls.some(c => c.includes('--on-active')), false)
  const audit = t.readAudit(dir, 5)
  assert.equal(audit.some(row => row.result === 'wait-timeout'), true)
})

test('审计日志：写进去能读回来，坏行跳过', () => {
  const dir = tmp()
  t.appendAudit(dir, { action: 'restart', sessionId: 's1', result: 'blocked', detail: 'other-1' })
  t.appendAudit(dir, { action: 'cancel', sessionId: 's1', result: 'cancelled' })
  const rows = t.readAudit(dir, 10)
  assert.equal(rows.length, 2)
  assert.equal(rows[0].result, 'blocked')
  appendFileSync(t.auditFile(dir), 'not json\n')
  assert.equal(t.readAudit(dir, 10).length, 2)
})

test('硬拦：直接 systemctl restart dsh 的命令被识别', () => {
  const hit = t.looksLikeDirectRestart
  assert.equal(hit('sudo systemctl restart dsh.service'), true)
  assert.equal(hit('systemctl restart dsh'), true)
  assert.equal(hit('sudo -n systemd-run --on-active=45 --unit=dsh-restart-auto /bin/systemctl restart dsh.service'), true)
  assert.equal(hit('systemd-run --on-active=30 /bin/systemctl restart dsh.service'), true)
  assert.equal(hit('service dsh restart'), true)
  assert.equal(hit('systemctl --no-block restart dsh.service'), true)
  // 不相关的命令不能被误杀
  assert.equal(hit('systemctl status dsh.service'), false)
  assert.equal(hit('systemctl restart nginx'), false)
  assert.equal(hit('ls /home/zgy/.dsh/auto-resume.d'), false)
  assert.equal(hit(''), false)
})

test('硬拦：guard 拒绝直接重启，放行别的命令', () => {
  const guards = []
  const ctx = {
    tools: { guard: fn => { guards.push(fn); return () => {} } },
  }
  t.registerRestartGuard(ctx, t.normalizeConfig({}))
  assert.equal(guards.length, 1)
  const deny = guards[0]({ name: 'bash', arguments: { command: 'sudo systemctl restart dsh.service' } })
  assert.equal(typeof deny?.reason, 'string')
  assert.equal(deny.reason.includes('auto_resume'), true)
  const pass = guards[0]({ name: 'bash', arguments: { command: 'systemctl status dsh.service' } })
  assert.equal(pass, undefined)
  // 关掉开关就不注册
  const off = []
  t.registerRestartGuard({ tools: { guard: fn => { off.push(fn); return () => {} } } }, t.normalizeConfig({ interceptRestart: false }))
  assert.equal(off.length, 0)
})

test('安全边界：延迟秒数被夹在 1 秒到 2 小时', () => {
  assert.equal(t.clampSeconds(45, 30), 45)
  assert.equal(t.clampSeconds(0.4, 30), 1)
  assert.equal(t.clampSeconds(-5, 30), 1)
  assert.equal(t.clampSeconds(NaN, 30), 30)
  assert.equal(t.clampSeconds(undefined, 30), 30)
  assert.equal(t.clampSeconds(Infinity, 30), 30)
  assert.equal(t.clampSeconds(1e9, 30), 7200)
  // 兜底也荒唐时回到 45
  assert.equal(t.clampSeconds(undefined, NaN), 45)
})

test('安全边界：便条落盘是 0600、目录是 0700', {
  skip: process.platform === 'win32' && 'Windows 不提供 POSIX 文件权限位',
}, () => {
  const dir = tmp()
  const file = t.writeStateTo(dir, { sessionId: 'perm-test', note: 'x', checks: [] })
  const fileMode = mod.testing.writeState && statMode(file)
  assert.equal(fileMode & 0o777, 0o600, `便条权限应为 600，实际 ${(fileMode & 0o777).toString(8)}`)
  const dirMode = statMode(dir)
  assert.equal(dirMode & 0o777, 0o700, `目录权限应为 700，实际 ${(dirMode & 0o777).toString(8)}`)
})

test('安全边界：审计日志超限会截尾，不会无限增长', () => {
  const dir = tmp()
  const pad = 'x'.repeat(400)
  for (let i = 0; i < 1400; i += 1) t.appendAudit(dir, { action: 'pad', sessionId: `s${i}`, result: 'ok', detail: pad })
  const size = statSize(t.auditFile(dir))
  assert.equal(size < 512 * 1024 + 4096, true, `审计日志应被截尾，实际 ${size} 字节`)
  const rows = t.readAudit(dir, 1000)
  assert.equal(rows.length <= 900, true, `截尾后应只留最近一段，实际 ${rows.length}`)
})

test('安全边界：等空闲必须带会话 id，否则直接拒绝', () => {
  const dir = tmp()
  assert.throws(() => t.startRestartWait({ cfg: t.normalizeConfig({}), ctx: {}, stateDir: dir, sessionId: '', seconds: 10, run: async () => ({}) }), /会话 id/)
  assert.throws(() => t.startRestartWait({ cfg: t.normalizeConfig({}), ctx: {}, stateDir: dir, sessionId: undefined, seconds: 10, run: async () => ({}) }), /会话 id/)
})

test('安全边界：等待器随插件卸载一起停掉', () => {
  const dir = tmp()
  const disposers = []
  const ctx = {
    tools: { register: () => {}, guard: () => () => {} },
    effect: fn => { disposers.push(fn()); return () => {} },
    logger: { info: () => {}, warn: () => {}, error: () => {} },
    get: () => undefined,
  }
  mod.apply(ctx, { stateDir: dir })
  assert.equal(disposers.length >= 1, true, '应注册一个 cleanup')
  t.startRestartWait({ cfg: t.normalizeConfig({}), ctx, stateDir: dir, sessionId: 'wait-unload', seconds: 10, run: async () => ({}) })
  assert.equal(existsSync(t.waitFile(dir, 'wait-unload')), true)
  for (const dispose of disposers) dispose()
  assert.equal(existsSync(t.waitFile(dir, 'wait-unload')), false, '卸载后等待记账应被清掉')
})

test('冷却按“排的时刻”算，排完立刻再排必须被拦住', async () => {
  const dir = tmp()
  const calls = []
  t.setRestartRunner(async (cmd, argv) => { calls.push([cmd, ...argv].join(' ')); return { stdout: '', stderr: '' } })
  try {
    const cfg = t.normalizeConfig({ stateDir: dir, restartGuard: 'off', minRestartMinutes: 10 })
    const first = await t.scheduleRestart(cfg, undefined, { sessionId: 'cool-a', seconds: 30, stateDir: dir })
    assert.equal(first.ok, true, `第一次应排上，实际 ${JSON.stringify(first)}`)
    // 记账里的 at 是未来执行时刻，如果冷却拿它当基准，时间差永远为负、永远拦不住。
    const again = await t.scheduleRestart(cfg, undefined, { sessionId: 'cool-b', seconds: 30, stateDir: dir })
    assert.equal(again.ok, false, '排完立刻再排必须被冷却拦住')
    assert.equal(again.reason, 'cooldown')
    assert.equal(again.remainSeconds > 500, true, `剩余冷却秒数应该接近 600，实际 ${again.remainSeconds}`)
    const forced = await t.scheduleRestart(cfg, undefined, { sessionId: 'cool-b', seconds: 30, stateDir: dir, force: true })
    assert.equal(forced.ok, true, 'force 应该能跳过冷却')
  } finally {
    t.setRestartRunner(null)
  }
})

test('冷却：记账被 cancel 清掉后，审计仍能拦住连排', async () => {
  const dir = tmp()
  t.setRestartRunner(async () => ({ stdout: '', stderr: '' }))
  try {
    const cfg = t.normalizeConfig({ stateDir: dir, restartGuard: 'off', minRestartMinutes: 10 })
    const first = await t.scheduleRestart(cfg, undefined, { sessionId: 'gone-a', seconds: 30, stateDir: dir })
    assert.equal(first.ok, true, `第一次应排上，实际 ${JSON.stringify(first)}`)
    // 真实链路里审计由工具层写，这里补上同一条。
    t.appendAudit(dir, { action: 'restart', sessionId: 'gone-a', result: 'scheduled', detail: 'test' })
    // 模拟：重启执行后，被唤醒的会话调了一次 cancel，记账被 rmSync 掉（cancel 不写审计）。
    const ledger = join(dir, 'restart.json')
    rmSync(ledger)
    assert.equal(existsSync(ledger), false)
    const again = await t.scheduleRestart(cfg, undefined, { sessionId: 'gone-b', seconds: 30, stateDir: dir })
    assert.equal(again.ok, false, '记账没了也要靠 audit.log 拦住')
    assert.equal(again.reason, 'cooldown')
  } finally {
    t.setRestartRunner(null)
  }
})

test('手动点击排重启：冷却拦不住，但自动路径照样被拦', async () => {
  const dir = tmp()
  t.setRestartRunner(async () => ({ stdout: '', stderr: '' }))
  try {
    const cfg = t.normalizeConfig({ stateDir: dir, restartGuard: 'off', minRestartMinutes: 10, sameSessionRestartMinutes: 15 })
    const first = await t.scheduleRestart(cfg, undefined, { sessionId: 'u1', seconds: 30, stateDir: dir })
    assert.equal(first.ok, true, `第一次应排上，实际 ${JSON.stringify(first)}`)
    const auto = await t.scheduleRestart(cfg, undefined, { sessionId: 'u1', seconds: 30, stateDir: dir })
    assert.equal(auto.reason, 'cooldown', '自动路径仍要被冷却拦住')
    const manual = await t.scheduleRestart(cfg, undefined, { sessionId: 'u1', seconds: 30, stateDir: dir, manual: true })
    assert.equal(manual.ok, true, `主人亲手点的不该被冷却拦住，实际 ${JSON.stringify(manual)}`)
  } finally {
    t.setRestartRunner(null)
  }
})

test('localIso：带时区偏移，且能被 Date.parse 解析回来', () => {
  const iso = t.localIso(new Date('2026-12-02T03:05:06.789Z'))
  assert.match(iso, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/, `格式不对：${iso}`)
  assert.equal(Number.isFinite(Date.parse(iso)), true, `解析失败：${iso}`)
  assert.equal(new Date(Date.parse(iso)).getTime(), Date.parse('2026-12-02T03:05:06.789Z'), '往返时间必须一致')
})

test('ageSince：解析不出来就当很久以前，绝不给 NaN', () => {
  assert.equal(t.ageSince(new Date().toISOString()) < 2000, true)
  assert.equal(t.ageSince(''), Infinity)
  assert.equal(t.ageSince('not-a-date'), Infinity)
  assert.equal(t.ageSince(new Date(Date.now() + 60_000).toISOString()), 0)
})

test('守卫不再误伤：文档、echo、heredoc 里提到重启命令都放行', () => {
  const direct = 'sudo systemctl ' + 'restart ' + 'dsh' + '.service'
  const run = t.looksLikeExecutedRestart
  // 真会执行的，照拦
  assert.equal(run(direct), true)
  assert.equal(run(`cd /tmp && ${direct}`), true)
  assert.equal(run('nohup ' + 'systemd-run --on-active=30 /bin/systemctl ' + 'restart ' + 'dsh' + '.service'), true)
  // 只是提到、不会执行的，放行
  assert.equal(run(`echo "${direct}"`), false)
  assert.equal(run(`cat > README.md <<'EOF'\n${direct}\nEOF`), false)
  assert.equal(run(`printf '%s\\n' "${direct}"`), false)
  assert.equal(run('# 这里记一笔：' + direct), false)
  assert.equal(run('systemctl status ' + 'dsh' + '.service'), false)
})

test('守卫按工具名分流：写文档/写记忆类工具完全不做检查', () => {
  const guards = []
  const ctx = { tools: { guard: fn => { guards.push(fn); return () => {} } } }
  t.registerRestartGuard(ctx, t.normalizeConfig({}))
  const guard = guards[0]
  const danger = 'sudo systemctl ' + 'restart ' + 'dsh' + '.service'
  // 文档正文里写着这条命令，但工具是 write：不该拦
  assert.equal(guard({ name: 'write', arguments: { path: '/tmp/x.md', content: danger } }), undefined)
  assert.equal(guard({ name: 'compress', arguments: { content: danger } }), undefined)
  assert.equal(guard({ name: 'mem_remember', arguments: { content: danger } }), undefined)
  // bash 里真的执行：必须拦
  const deny = guard({ name: 'bash', arguments: { command: danger } })
  assert.equal(typeof deny?.reason, 'string')
  // 命令藏在别的字段名里也要拦
  const sneak = guard({ name: 'terminal', arguments: { payload: { raw: danger } } })
  assert.equal(typeof sneak?.reason, 'string')
})

test('commandTexts 优先取命令字段，取不到才退回全量字符串', () => {
  assert.deepEqual(t.commandTexts({ command: 'ls', other: 'ignore-me' }), ['ls'])
  assert.deepEqual(t.commandTexts({ foo: { bar: 'x' } }), ['x'])
  assert.deepEqual(t.commandTexts(null), [])
})
