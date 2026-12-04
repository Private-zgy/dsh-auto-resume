#!/usr/bin/env node
import { readFileSync, readdirSync } from 'node:fs'
const web = new URL('../web/', import.meta.url)
const read = name => readFileSync(new URL(name, web), 'utf8')
const src = readdirSync(web).filter(name => name.endsWith('.js')).map(read).join('\n')

const [zh, en] = read('locale.js').split('export const en =')
const stylesSrc = read('styles.js')
const keysOf = text => new Set([...text.matchAll(/'([a-zA-Z][\w.]*)':/g)].map(m => m[1]))
const zhKeys = keysOf(zh)
const enKeys = keysOf(en)

const used = new Set([...src.matchAll(/\bt\('([^'`]+)'/g)].map(m => m[1]))
const missingZh = [...used].filter(k => !zhKeys.has(k))
const missingEn = [...used].filter(k => !enKeys.has(k))
const onlyZh = [...zhKeys].filter(k => !enKeys.has(k))
const onlyEn = [...enKeys].filter(k => !zhKeys.has(k))

const definedStyles = new Set([...stylesSrc.matchAll(/^\s{2}(\w+):/gm)].map(m => m[1]))
const usedStyles = new Set([...src.matchAll(/(?<![\w/-])styles\.(\w+)/g)].map(m => m[1]))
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
