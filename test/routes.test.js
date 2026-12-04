import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'

const mod = await import('../index.js')
const t = mod.testing
const { registerRoutes } = await import('../src/routes.js')

/**
 * 路由层此前完全没有用例：`src/routes.js` 漏 import `activeRunner`，
 * cancel / restart / wait 三条路由在真实点按下一律 500，而 77 条测试全绿。
 * 这里直接调用注册出来的 handler，撞到未定义标识符就会当场抛错。
 */
function ctxWithRoutes() {
  const routes = new Map()
  const scoped = {
    effect: fn => fn(),
    connection: { fetch: { register: route => routes.set(route.path, route) } },
  }
  const ctx = {
    inject: (deps, fn) => fn(scoped),
    service: () => undefined,
  }
  return { ctx, routes }
}

const req = body => ({ json: async () => body })

function stubRunner() {
  const calls = []
  t.setRestartRunner(async (command, args = []) => {
    calls.push([command, ...args].join(' '))
    return { code: 0, stdout: '', stderr: '' }
  })
  return calls
}

test('路由：cancel 不再因 activeRunner 未定义而 500', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-resume-routes-'))
  const calls = stubRunner()
  try {
    const { ctx, routes } = ctxWithRoutes()
    registerRoutes(ctx, dir, t.normalizeConfig({ restartGuard: 'off' }))
    const route = routes.get('/api/auto-resume.cancel')
    assert.ok(route !== undefined, 'cancel 路由应已注册')
    const res = await route.fetch(req({ sessionId: 'sess-a' }))
    const payload = await res.json()
    assert.equal(res.status, 200)
    assert.equal(payload.ok, true, `cancel 应成功，实际 ${JSON.stringify(payload)}`)
    assert.ok(calls.some(argv => argv.includes('stop')), '应真的调用 systemctl stop')
  } finally {
    t.setRestartRunner(undefined)
  }
})

test('路由：restart 能排上并返回 unit / at', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-resume-routes-'))
  const calls = stubRunner()
  try {
    const { ctx, routes } = ctxWithRoutes()
    registerRoutes(ctx, dir, t.normalizeConfig({ restartGuard: 'off' }))
    const route = routes.get('/api/auto-resume.restart')
    assert.ok(route !== undefined, 'restart 路由应已注册')
    const res = await route.fetch(req({ sessionId: 'sess-b', delaySeconds: 45 }))
    const payload = await res.json()
    assert.equal(payload.ok, true, `restart 应成功，实际 ${JSON.stringify(payload)}`)
    assert.equal(typeof payload.at, 'string', '应返回执行时刻')
    assert.ok(calls.some(argv => argv.includes('systemd-run')), '应真的调用 systemd-run')
  } finally {
    t.setRestartRunner(undefined)
  }
})

test('路由：bad-json 走 400 而不是 500', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-resume-routes-'))
  const { ctx, routes } = ctxWithRoutes()
  registerRoutes(ctx, dir, t.normalizeConfig({}))
  const route = routes.get('/api/auto-resume.cancel')
  const res = await route.fetch({ json: async () => { throw new Error('nope') } })
  assert.equal(res.status, 400)
  assert.equal((await res.json()).error, 'bad-json')
})

test('路由：查询全局 timer，取消失败时保留正在运行的倒计时', async context => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-resume-routes-'))
  context.after(() => {
    t.setRestartRunner(undefined)
    rmSync(dir, { recursive: true, force: true })
  })
  const cfg = t.normalizeConfig({ restartGuard: 'off' })
  const unit = `${cfg.restartUnitPrefix}.timer`
  let active = false
  let allowCancel = false
  t.setRestartRunner(async (command, args) => {
    if (command === 'systemctl') {
      return { stdout: active && args.includes(unit) ? `${unit} loaded active waiting restart` : '' }
    }
    if (args.includes('systemd-run')) active = true
    if (args.includes('stop')) {
      if (!allowCancel) throw new Error('stop failed')
      active = false
    }
    return { stdout: '' }
  })

  const { ctx, routes } = ctxWithRoutes()
  registerRoutes(ctx, dir, cfg)
  const state = () => routes.get('/api/auto-resume.state').fetch().then(response => response.json())
  const restart = routes.get('/api/auto-resume.restart').fetch
  const cancel = routes.get('/api/auto-resume.cancel').fetch
  const body = req({ sessionId: 'sess-a' })

  assert.equal((await restart(body)).status, 200)
  const before = await state()
  assert.equal(before.restartUnitsAvailable, true)
  assert.equal(before.restarts[0].live, true)
  assert.equal((await restart(body)).status, 409)
  assert.equal((await cancel(body)).status, 409)
  assert.deepEqual((await state()).restarts, before.restarts)
  allowCancel = true
  assert.equal((await cancel(body)).status, 200)
  assert.deepEqual((await state()).restarts, [])
})

function deferred() {
  let resolve
  const promise = new Promise(done => { resolve = done })
  return { promise, resolve }
}

function coordinatedRoutes(context, config) {
  const dir = mkdtempSync(join(tmpdir(), 'auto-resume-coordinator-'))
  const { ctx, routes } = ctxWithRoutes()
  const cfg = t.normalizeConfig({ waitPollSeconds: 1, waitMaxMinutes: 2, ...config })
  context.mock.timers.enable({ apis: ['Date', 'setInterval'], now: new Date('2026-01-01T00:00:00Z') })
  context.after(() => {
    t.stopAllWaits(dir)
    t.setRestartRunner(undefined)
    rmSync(dir, { recursive: true, force: true })
  })
  const busy = new Set(['session-b', 'session-c'])
  ctx.agents = {
    list: () => [...busy].map(id => ({ session: { id } })),
    turnBoundaryOf: () => ({ openTurnStartSeq: 1 }),
  }
  registerRoutes(ctx, dir, cfg)
  const call = async (endpoint, body) => {
    const response = await routes.get(`/api/auto-resume.${endpoint}`).fetch(req(body))
    return { code: response.status, ...(await response.json()) }
  }
  return { busy, call, cfg, ctx, dir }
}

for (const [description, batches] of [
  ['B 先结束', [['session-b'], ['session-c']]],
  ['C 先结束', [['session-c'], ['session-b']]],
  ['同时结束', [['session-b', 'session-c']]],
]) {
  test(`全局等待：${description}时只排一次，延迟排程期间任务 ID 保持不变`, async context => {
    const { busy, call, cfg } = coordinatedRoutes(context)
    const scheduling = deferred()
    const entered = deferred()
    const unit = `${cfg.restartUnitPrefix}.timer`
    let active = false
    let launchCount = 0
    t.setRestartRunner(async (command, args) => {
      if (command === 'systemctl') return { stdout: active ? `${unit} loaded active waiting restart` : '' }
      if (args.includes('systemd-run')) {
        launchCount += 1
        entered.resolve()
        await scheduling.promise
        active = true
      }
      if (args.includes('stop')) active = false
      return { stdout: '' }
    })
    const [first, second] = await Promise.all([
      call('restart', { sessionId: 'session-a' }),
      call('wait', { sessionId: 'session-b' }),
    ])
    assert.equal(first.task.phase, 'waiting')
    assert.equal(second.code, 409)
    assert.equal(second.reason, 'restart-in-progress')
    assert.equal(second.task.id, first.task.id)
    for (const batch of batches) {
      for (const id of batch) busy.delete(id)
      context.mock.timers.tick(1000)
      if (busy.size) assert.equal((await call('state')).task.phase, 'waiting')
    }
    await entered.promise
    const preparing = await call('state')
    assert.equal(preparing.task.phase, 'preparing')
    assert.equal(preparing.task.id, first.task.id)
    const duplicate = await call('restart', { sessionId: 'session-c', force: true })
    assert.equal(duplicate.code, 409)
    context.mock.timers.tick(1000)
    scheduling.resolve()
    await new Promise(resolve => setImmediate(resolve))
    const ready = await call('state')
    assert.equal(ready.task.phase, 'scheduled')
    assert.equal(ready.task.id, first.task.id)
    assert.equal(launchCount, 1)
    const cancelled = await call('cancel', { sessionId: 'session-c', taskId: first.task.id })
    assert.equal(cancelled.task.phase, 'cancelled')
    assert.equal(cancelled.task.id, first.task.id)
  })
}

test('全局等待：截止时刚空闲仍然超时，其它会话可取消新的等待', async context => {
  const { busy, call } = coordinatedRoutes(context, { waitPollSeconds: 2, waitMaxMinutes: 0.02 })
  let launched = false
  t.setRestartRunner(async (_command, args) => {
    if (args.includes('systemd-run')) launched = true
    return { stdout: '' }
  })
  const waiting = await call('wait', { sessionId: 'session-a' })
  context.mock.timers.tick(1199)
  busy.clear()
  context.mock.timers.tick(801)
  const expired = await call('state')
  assert.equal(expired.task.phase, 'timed-out')
  assert.equal(expired.task.id, waiting.task.id)
  const next = await call('wait', { sessionId: 'session-b' })
  assert.notEqual(next.task.id, waiting.task.id)
  assert.equal((await call('cancel', { sessionId: 'session-c', taskId: waiting.task.id })).reason, 'task-changed')
  assert.equal((await call('cancel', { sessionId: 'session-c', taskId: next.task.id })).waitCancelled, true)
  context.mock.timers.tick(2000)
  assert.equal((await call('state')).task.phase, 'cancelled')
  assert.equal(launched, false)
})

test('全局等待：查询卡住时状态仍可读取，取消后不会提交过期命令', async context => {
  const { busy, call } = coordinatedRoutes(context)
  const lookup = deferred()
  let launches = 0
  t.setRestartRunner(async (command, args) => {
    if (command === 'systemctl') await lookup.promise
    if (args.includes('systemd-run')) launches += 1
    return { stdout: '' }
  })
  const waiting = await call('wait', { sessionId: 'session-a' })
  busy.clear()
  context.mock.timers.tick(1000)
  assert.equal((await call('state')).task.phase, 'preparing')
  const cancellation = call('cancel', { sessionId: 'session-b', taskId: waiting.task.id })
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await call('state')).task.phase, 'cancelling')
  lookup.resolve()
  assert.equal((await cancellation).task.phase, 'cancelled')
  assert.equal(launches, 0)
})

test('忙闲读取失败时继续等待，恢复后方可排程', async context => {
  const { busy, call, ctx, cfg } = coordinatedRoutes(context)
  const { list } = ctx.agents
  const unit = `${cfg.restartUnitPrefix}.timer`
  let launched = false
  ctx.agents.list = () => { throw new Error('probe error') }
  t.setRestartRunner(async (command, args) => {
    if (args.includes('systemd-run')) launched = true
    return { stdout: command === 'systemctl' && launched ? `${unit} loaded active waiting restart` : '' }
  })
  const waiting = await call('restart', { sessionId: 'session-a' })
  assert.equal(waiting.busyAvailable, false)
  assert.equal(waiting.task.phase, 'waiting')
  context.mock.timers.tick(1000)
  assert.equal((await call('state')).task.phase, 'waiting')
  assert.equal(launched, false)
  ctx.agents.list = list
  busy.clear()
  context.mock.timers.tick(1000)
  await new Promise(resolve => setImmediate(resolve))
  assert.equal((await call('state')).task.phase, 'scheduled')
  assert.equal(launched, true)
})

test('排程状态不可用或命令出错时返回可审计的原因码', async context => {
  const { call, dir } = coordinatedRoutes(context, { restartGuard: 'off' })
  let stateAvailable = false
  let commandCalls = 0
  t.setRestartRunner(async command => {
    if (command === 'systemctl') {
      if (!stateAvailable) throw new Error('service state unavailable')
      return { stdout: '' }
    }
    commandCalls += 1
    throw new Error('synthetic internal command failure')
  })
  const request = { sessionId: 'session-example' }
  const unavailable = await call('restart', request)
  assert.equal(unavailable.code, 409)
  assert.equal(unavailable.reason, 'state-unavailable')
  assert.equal(unavailable.task.phase, 'failed')
  assert.equal(commandCalls, 0)
  stateAvailable = true
  const failed = await call('restart', request)
  assert.equal(failed.code, 409)
  assert.equal(failed.reason, 'command-failed')
  assert.equal(failed.task.phase, 'failed')
  assert.equal(failed.detail, undefined)
  assert.equal(commandCalls, 1)
  assert.deepEqual(t.readAudit(dir).map(entry => [entry.taskId, entry.result]), [
    [unavailable.task.id, 'state-unavailable'],
    [failed.task.id, 'command-failed'],
  ])
})

test('模型工具和 Web 读写同一个全局任务', async context => {
  const dir = mkdtempSync(join(tmpdir(), 'auto-resume-tool-route-'))
  const { ctx, routes } = ctxWithRoutes()
  let tool
  ctx.tools = { register(value) { tool = value } }
  ctx.agents = {
    list: () => [{ session: { id: 'session-b' } }],
    turnBoundaryOf: () => ({ openTurnStartSeq: 1 }),
  }
  t.setRestartRunner(async () => ({ stdout: '' }))
  context.after(() => {
    t.stopAllWaits(dir)
    t.setRestartRunner(undefined)
    rmSync(dir, { recursive: true, force: true })
  })
  mod.apply(ctx, { enabled: false, stateDir: dir })
  const session = id => ({ agent: { session: { id } } })
  const wait = await tool.execute({ action: 'restart', note: 'Example task' }, session('session-a'))
  assert.equal(wait.task.phase, 'waiting')
  const read = await routes.get('/api/auto-resume.state').fetch()
  assert.equal((await read.json()).task.id, wait.task.id)
  const status = await tool.execute({ action: 'status' }, session('session-b'))
  assert.equal(status.task.id, wait.task.id)
  const cancel = await routes.get('/api/auto-resume.cancel').fetch(req({
    sessionId: 'session-b', taskId: wait.task.id,
  }))
  assert.equal((await cancel.json()).task.phase, 'cancelled')
  assert.equal((await tool.execute({ action: 'status' }, session('session-a'))).task.phase, 'cancelled')
})
