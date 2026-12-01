#!/usr/bin/env node
/**
 * client.js 静态自检：字典 key、样式引用、文案占位符三件事。
 *
 * 为什么要有它：client.js 是单文件的大字典 + 大样式表，宿主没有 HMR，
 * 改完不重启看不到效果；而这些错误（少一个 key、引用不存在的样式、
 * 文案里 {seconds} 没传参）在界面上只表现为「一片空白」或「字面量」，
 * 靠肉眼很难发现，所以先用脚本拦住。
 *
 * 用法：node scripts/check-client.mjs   （npm test 会带上它）
 */
import { readFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const src = readFileSync(join(here, '..', 'client.js'), 'utf8')

const block = (startMarker, endMarker) => {
  const start = src.indexOf(startMarker)
  const end = src.indexOf(endMarker, start)
  return src.slice(start, end)
}

const zh = block('const zh = {', '\n    const en = {')
const en = block('const en = {', '\n    const styles = {')
const stylesSrc = block('const styles = {', '\n    /** 把 ISO 时间变成')

const keysOf = text => new Set([...text.matchAll(/'([a-zA-Z][\w.]*)':/g)].map(m => m[1]))
const zhKeys = keysOf(zh)
const enKeys = keysOf(en)

const used = new Set([...src.matchAll(/\bt\('([^'`]+)'/g)].map(m => m[1]))
const missingZh = [...used].filter(k => !zhKeys.has(k))
const missingEn = [...used].filter(k => !enKeys.has(k))
const onlyZh = [...zhKeys].filter(k => !enKeys.has(k))
const onlyEn = [...enKeys].filter(k => !zhKeys.has(k))

const definedStyles = new Set([...stylesSrc.matchAll(/^\s{6}(\w+):/gm)].map(m => m[1]))
const usedStyles = new Set([...src.matchAll(/styles\.(\w+)/g)].map(m => m[1]))
const missingStyles = [...usedStyles].filter(k => !definedStyles.has(k))
const unusedStyles = [...definedStyles].filter(k => !usedStyles.has(k))

console.log('字典 key：zh', zhKeys.size, '/ en', enKeys.size)
console.log('t() 用到', used.size, '个 key')
console.log('zh 缺:', missingZh.length ? missingZh : '无')
console.log('en 缺:', missingEn.length ? missingEn : '无')
console.log('只有 zh:', onlyZh.length ? onlyZh : '无')
console.log('只有 en:', onlyEn.length ? onlyEn : '无')
console.log('styles 定义', definedStyles.size, '用到', usedStyles.size)
console.log('styles 缺失引用:', missingStyles.length ? missingStyles : '无')
console.log('styles 未被引用:', unusedStyles.length ? unusedStyles : '无')

// 占位符校验：文案里的 {x} 与调用处传的参数对不上会显示字面量 {seconds}
const placeholdersOf = text => {
  const out = new Map()
  for (const m of text.matchAll(/'([a-zA-Z][\w.]*)':\s*'([^']*)'/g)) {
    const holes = [...m[2].matchAll(/\{(\w+)\}/g)].map(h => h[1])
    if (holes.length > 0) out.set(m[1], holes)
  }
  return out
}
const zhHoles = placeholdersOf(zh)
const calls = [...src.matchAll(/\bt\('([\w.]+)',\s*\{([^}]*)\}/g)]
const holeIssues = []
for (const call of calls) {
  const [, key, args] = call
  const need = zhHoles.get(key) ?? []
  for (const hole of need) {
    if (!new RegExp(`\\b${hole}\\s*:`).test(args)) holeIssues.push(`${key} 缺参数 ${hole}`)
  }
}
console.log('占位符问题:', holeIssues.length ? holeIssues : '无')

const problems = missingZh.length + missingEn.length + onlyZh.length + onlyEn.length
  + missingStyles.length + holeIssues.length
if (problems > 0) {
  console.error(`\n✖ 共 ${problems} 处问题`)
  process.exitCode = 1
} else {
  console.log('\n✔ 静态自检通过')
}
