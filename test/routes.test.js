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
