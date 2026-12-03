/** 用假 ctx 端到端跑一遍 apply：注册工具 + 输出渲染 + 注册启动钩子，确认启动期不抛错。 */
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import assert from 'node:assert/strict'

const mod = await import('../index.js')
const dir = mkdtempSync(join(tmpdir(), 'auto-resume-smoke-'))
const registered = []
const services = new Map()
const ctx = {
  logger: { info: m => console.log('[info]', m), warn: m => console.log('[warn]', m) },
  get: k => services.get(k),
  tools: { register: d => { registered.push(d); return () => {} } },
  effect: fn => { const c = fn(); return () => c?.() },
}
mod.apply(ctx, { stateDir: dir, delaySeconds: 0 })

// 宿主在 register() 里就会查 output，缺了直接 TypeError 并让整个插件 did not activate。
const tool = registered[0]
assert.equal(typeof tool.output?.render, 'function', 'output.render missing')
assert.equal(tool.output.schema?.type, 'object', 'output.schema missing')
console.log('tools:', registered.map(d => d.name).join(','))
console.log('params:', Object.keys(tool.parameters).join(','))

/** 走一遍宿主同款路径：execute → schema 必填项 → render。 */
const run = async params => {
  const value = await tool.execute(params, { agent: { session: { id: 'smoke-sess', cwd: dir } } })
  for (const key of tool.output.schema.required) {
    assert.ok(key in value, `output missing required key: ${key}`)
  }
  return tool.output.render(params, value)[0].text
}

console.log('arm:', await run({ action: 'arm', note: 'smoke 用的假计划', checks: '看日志;看进程' }).then(t => t.split('\n')[0]))
console.log('status:', await run({ action: 'status' }).then(t => t.split('\n')[0]))
await assert.rejects(tool.execute({ action: 'arm', note: '  ' }, { agent: { session: { id: 'smoke-sess' } } }), /需要 note/)
// ── 回归：便条被唤醒后必须续条，下一次重启仍然要投递 ──
// 这条 bug 曾经真实发生：第 2 次重启时插件打印「没有待唤醒的便条」，主人干等。
const { armBootResume, writeState, readState, normalizeConfig } = mod.testing
const notePath = join(dir, 'smoke-note.json')
writeState(notePath, {
  sessionId: 'smoke-wake',
  note: 'smoke 回归',
  checks: [],
  armedAt: new Date().toISOString(),
  attempts: 0,
})
let deliveries = 0
const bootCtx = {
  logger: { info: () => {}, warn: () => {} },
  get: key => ({
    sessionController: {
      resolveAgent: async () => ({
        agent: { session: { id: 'smoke-wake' }, followup: () => { deliveries += 1 } },
      }),
    },
    sessions: { flush: async () => true },
  })[key],
}
const bootCfg = normalizeConfig({ stateDir: dir, delaySeconds: 0, rearmAfterWake: true })
const wait = ms => new Promise(resolve => setTimeout(resolve, ms))

armBootResume({ ctx: bootCtx, cfg: bootCfg, logger: bootCtx.logger }, notePath)
await wait(80)
assert.equal(deliveries, 1, '第一次启动没投递')
assert.equal(readState(notePath).wakeCount, 1, 'wakeCount 没记上')

armBootResume({ ctx: bootCtx, cfg: bootCfg, logger: bootCtx.logger }, notePath)
await wait(80)
assert.equal(deliveries, 2, '第二次启动没投递：便条又被当成一次性了')
assert.equal(readState(notePath).wakeCount, 2)
console.log('rearm: 连续两次启动都投递了（wakeCount=2）')

// ── 回归：守卫必须硬拦"绕过插件直排重启"，且不误杀无关命令 ──
// 这条也曾真实发生：别的会话直接敲命令，把正在跑轮次的会话掐了，audit.log 里一条记录都没有。
const { looksLikeDirectRestart, clampSeconds, scheduleRestart, cancelRestart, setRestartRunner, stateFile } = mod.testing
const directCmd = ['sudo systemctl', 'restart', 'dsh' + '.service'].join(' ')
assert.equal(looksLikeDirectRestart(directCmd), true, '守卫没认出直排重启')
assert.equal(looksLikeDirectRestart('systemctl status ' + 'dsh' + '.service'), false, '守卫误杀了 status')
assert.equal(looksLikeDirectRestart('ls /tmp'), false, '守卫误杀了普通命令')
console.log('guard: 直排重启被识别，status/ls 不被误杀')

// ── 回归：延迟秒数夹取（路由的 body 不可信）──
assert.equal(clampSeconds(0.2, 45), 1)
assert.equal(clampSeconds(-3, 45), 1)
assert.equal(clampSeconds(1e9, 45), 7200)
assert.equal(clampSeconds('abc', 30), 30)
console.log('clamp: 0.2→1 / -3→1 / 1e9→7200 / 非数字→兜底')

// ── 回归：全局只排一个重启 + 同会话限流 + 取消 ──
let sudoCalls = []
setRestartRunner(async (cmd, argv) => {
  sudoCalls.push([cmd, ...argv].join(' '))
  if (String(argv[0]) === 'list-units') return { stdout: '', stderr: '' }
  return { stdout: '', stderr: '' }
})
const flowCfg = normalizeConfig({ stateDir: dir, restartGuard: 'off', minRestartMinutes: 10, sameSessionRestartMinutes: 15 })
const first = await scheduleRestart(flowCfg, undefined, { sessionId: 'smoke-sess', seconds: 30, stateDir: dir })
assert.equal(first.ok, true, '第一次排重启没成功')
const again = await scheduleRestart(flowCfg, undefined, { sessionId: 'smoke-sess', seconds: 30, stateDir: dir })
assert.equal(again.ok, false, '同会话连排没被拦住')
assert.equal(['cooldown', 'same-session-cooldown'].includes(again.reason), true, `连排应被冷却拦住，实际 ${again.reason}`)
const cancelled = await cancelRestart(flowCfg, undefined, 'smoke-sess', dir)
assert.equal(cancelled.ok, true, '取消失败')
console.log(`flow: 排上 → 连排被拒（${again.reason}，还剩 ${again.remainSeconds}s）→ 取消成功`)

// ── 回归：便条权限必须是 0600（便条里可能写着路径与待办）──
if (process.platform === 'win32') {
  console.log('perm: Windows 不提供 POSIX 文件权限位，跳过 0600 检查')
} else {
  const { statSync } = await import('node:fs')
  const noteMode = statSync(stateFile(dir, 'smoke-sess')).mode & 0o777
  assert.equal(noteMode, 0o600, `便条权限应为 600，实际 ${noteMode.toString(8)}`)
  console.log('perm: 便条 0600 ✓')
}

setRestartRunner(null)
console.log('SMOKE OK')
