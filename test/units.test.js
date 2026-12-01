/**
 * 纯函数单测：不碰磁盘、不碰 systemd、不碰宿主 ctx，只喂值看返回值。
 * test.mjs 里那些是流程测试（要临时目录、要假 ctx），这里只补边界。
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { ageSince, clampSeconds, firstVerb, toPlain } from '../index.js'

test('toPlain：普通对象原样深拷贝', () => {
  const out = toPlain({ a: 1, b: { c: [1, 2] } })
  assert.deepEqual(out, { a: 1, b: { c: [1, 2] } })
  assert.notEqual(out.b, undefined)
})

test('toPlain：循环引用不递归、不挂死，环上的键被丢掉', () => {
  const a = { x: 1, name: 'n' }
  a.self = a
  assert.deepEqual(toPlain(a), { x: 1, name: 'n' })
})

test('toPlain：数组里的函数与 undefined 变 null（JSON.stringify 的行为），对象数组保留', () => {
  assert.deepEqual(toPlain([1, undefined, () => 1, { k: 1 }]), [1, null, null, { k: 1 }])
})

test('toPlain：getter 抛错时整块丢掉，不把异常带出去', () => {
  const c = {}
  Object.defineProperty(c, 'bad', { enumerable: true, get() { throw new Error('boom') } })
  assert.equal(toPlain(c), undefined)
})

test('toPlain：BigInt 这类序列化不了的值被丢掉，兄弟字段留下', () => {
  assert.deepEqual(toPlain({ n: 1n, m: 2 }), { m: 2 })
})

test('toPlain：null / undefined 原样返回', () => {
  assert.equal(toPlain(null), null)
  assert.equal(toPlain(undefined), undefined)
})

test('firstVerb：跳过 sudo / env 前缀 / 短横线参数，取真正的命令', () => {
  assert.equal(firstVerb('sudo -n systemctl restart dsh'), 'systemctl')
  assert.equal(firstVerb('FOO=1 BAR=2 node app.js'), 'node')
  assert.equal(firstVerb('  -x   ls  '), 'ls')
  assert.equal(firstVerb(''), '')
  assert.equal(firstVerb(undefined), '')
})

test('clampSeconds：夹在 1..7200，非数字回落 fallback', () => {
  assert.equal(clampSeconds(0.2), 1)
  assert.equal(clampSeconds(-3), 1)
  assert.equal(clampSeconds(1e9), 7200)
  assert.equal(clampSeconds(7200), 7200)
  assert.equal(clampSeconds('abc'), 45)
  assert.equal(clampSeconds('abc', 90), 90)
  assert.equal(clampSeconds(NaN, 0), 45)
})

test('ageSince：解析不出来算「很久以前」，未来时间归零，绝不给 NaN', () => {
  assert.equal(ageSince('not-a-date'), Infinity)
  assert.equal(ageSince(undefined), Infinity)
  assert.equal(ageSince(new Date(Date.now() + 60_000).toISOString()), 0)
  const age = ageSince(new Date(Date.now() - 5_000).toISOString())
  assert.ok(Number.isFinite(age) && age >= 4_000 && age < 60_000, `age=${age}`)
})
