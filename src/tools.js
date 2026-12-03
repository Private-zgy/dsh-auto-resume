/** auto-resume · tools 模块（自 index.js 拆出；导出面保持不变以兼容 test.mjs） */
import { join } from 'node:path'
import { probeBusy } from './restart.js'

export const TOOL_DESCRIPTION = [
  '安排「重启后自动唤醒本会话」。写一张便条到磁盘（~/.dsh/auto-resume.d/<会话id>.json），',
  'dsh 下次启动时插件会自己把本会话拉活，并按便条里的计划与检查项继续。',
  '每个会话各存一张，互不覆盖；启动时最多唤醒 maxWake 张，串行执行不会同时抢 CPU。',
  '一条消息搞定重启：action=restart（或 arm 时带 restart=true）写完便条顺手排一次延迟重启，',
  '默认 45 秒后执行 systemd-run 的 transient timer；到点前随时可以 action=cancel 取消。',
  '排之前会探一遍别的会话：有轮次还在跑就按 restartGuard 处理（block 拒绝并点名 / wait 等它们空了再排 / off 不管），',
  '主人明确说「别管它们、现在就重启」时带 force=true 绕过守卫。',
  'action=arm 只写便条不动服务；action=status 看便条与排着的重启；',
  'action=disarm 撤销本会话便条并顺带取消排着的重启；action=cancel 只取消重启、保留便条。',
].join('')

/**
 * 插件入口。
 * @param ctx 宿主上下文
 * @param rawConfig 插件配置
 */
export const POLICY_TEXT = `**重启前先留便条。** dsh 重启会掐断所有会话，正在跑的任务当场失联，而重启后没人会替它接着做。所以只要本轮打算做「重启 dsh / 更新 dsh / 重载 profile / restart dsh.service」，先调 \`auto_resume({ action: 'arm', note: '...', checks: '...;...' })\` 写便条：
- note 写重启后第一件要做的事，具体到文件路径、要跑的命令、要验证的服务；不要写「继续之前的工作」这类空话。
- checks 写唤醒后先自查的 2–3 项，例如「服务是否 active」「启动日志有没有 did not activate」。
- 一张便条只属于本会话；别的会话各写各的，互不覆盖。启动时最多唤醒 maxWake 张（默认 3），串行执行，不会同时抢 CPU。

**一条消息重启**：主人明确说要重启时，直接 \`auto_resume({ action: 'restart', note: ..., checks: ..., restartDelaySeconds: 45 })\` —— 便条与延迟重启一起排好，不用再让主人手动敲命令。默认 45 秒后才真正执行，窗口内可 \`action: 'cancel'\` 反悔。

**守卫：别人在忙就先别掐。** 重启是进程级的，别的会话正在跑的轮次会被一起掐断。所以 restart 之前插件会自己探一遍（\`probeBusy\`：轮次未结束、终端还有活都算忙），结果写在返回的 busy 里：
- \`restartGuard: 'block'\`（默认）→ 有人在忙就**不排**，返回里点名谁在忙、在哪个工作区；等它们收尾再排。
- \`restartGuard: 'wait'\` → 挂一个等待，每 \`waitPollSeconds\` 秒探一次，都空了立刻排；最多等 \`waitMaxMinutes\` 分钟，超时放弃。等待期可以用 action=cancel 撤。
- \`restartGuard: 'off'\` → 不检查（不建议）。
- 主人明确说「别管它们，现在就重启」才带 \`force: true\`，并说明会掐断哪几个会话。
- 主人说「先别重启」「等我叫」就只 \`action: 'arm'\`，别排 timer。

**不要凭空 arm。** 本轮没有重启需求就不写便条——它会占名额，过期前还会在会话里打扰主人。

**收到唤醒消息时**：那不是主人新发的指令，是重启前的你留下的便条。先按 checks 自查，再接着 note 做；事情做完用 \`auto_resume({ action: 'disarm' })\` 撤掉。便条超过 staleMinutes（默认 240 分钟）作废，过期就重新判断要不要 arm。`

/** 看起来像「直接重启 dsh」的 shell 命令：绕过插件的那条路。 */
export const RESTART_PATTERNS = [
  /\bsystemctl\s+(?:[^\s|;&]+\s+)*restart\s+dsh(?:\.service)?(?:[\s;|&]|$)/,
  /\bsystemctl\s+(?:[^\s|;&]+\s+)*kill\s+dsh(?:\.service)?(?:[\s;|&]|$)/,
  /\bservice\s+dsh(?:\.service)?\s+restart\b/,
  /\bsystemd-run\b[^;|&]*\bdsh\.service\b/,
  /\bsystemd-run\b[^;|&]*\bdsh-restart-/,
  /\bsystemctl\s+(?:[^\s|;&]+\s+)*restart\s+\S*dsh\b/,
]


/** 会"真的执行命令"的工具名。写文档、写记忆、压缩这类工具不该被扫。 */
export const EXEC_TOOL_RE = /(bash|shell|exec|terminal|powershell|pwsh|command|cmd|script|run|process|spawn)/i
/** 参数里真正装命令的字段名（按优先级）。 */
export const COMMAND_KEYS = ['command', 'cmd', 'script', 'argv', 'args', 'input', 'line', 'shell', 'bash']
/** 命令前缀里会出现、但不改变"真正被执行的是谁"的词。 */
export const WRAPPERS = new Set(['sudo', 'doas', 'env', 'command', 'nohup', 'time', 'nice', 'exec', 'builtin', 'xargs', '/usr/bin/sudo', '/bin/sudo'])
/** 可能是"重启 dsh"那句话的第一个词。 */
export const VERBS = new Set(['systemctl', '/bin/systemctl', '/usr/bin/systemctl', 'service', '/usr/sbin/service', '/bin/service', 'systemd-run', '/bin/systemd-run', '/usr/bin/systemd-run'])

/**
 * 把 heredoc 里的内容整段丢掉。`cat > README.md <<'EOF' … EOF` 里写着一行
 * systemctl 的命令说明，那是文档，不是要执行的命令——按行首词判定才不会误杀。
 */
export function stripHeredocs(text) {
  const lines = String(text ?? '').split('\n')
  const out = []
  let skipUntil = null
  for (const line of lines) {
    if (skipUntil !== null) {
      if (line.trim() === skipUntil) skipUntil = null
      continue
    }
    const match = line.match(/<<-?\s*['"]?([A-Za-z_][A-Za-z0-9_]*)['"]?/)
    if (match !== null) {
      skipUntil = match[1]
      out.push(line.slice(0, match.index))
      continue
    }
    out.push(line)
  }
  return out.join('\n')
}

/** 一段命令里第一个真正被执行的词：跳过 sudo/env/VAR=x/开关。 */
export function firstVerb(segment) {
  const tokens = String(segment ?? '').trim().split(/\s+/)
  for (const token of tokens) {
    if (token === '') continue
    if (WRAPPERS.has(token)) continue
    if (token.startsWith('-')) continue
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(token)) continue
    return token
  }
  return ''
}

/**
 * 「这条命令会去重启 dsh 吗」——只认真正会被执行的那一段。
 * 与 looksLikeDirectRestart 的区别：这个要求该段首词是 systemctl/service/systemd-run，
 * 所以 `echo "..."`、写文档、heredoc 里的说明文字都不会被误判。
 */
export function looksLikeExecutedRestart(text) {
  if (typeof text !== 'string' || text.trim() === '') return false
  const body = stripHeredocs(text)
  for (const raw of body.split(/\n|;|&&|\|\||\||&/)) {
    const segment = raw.trim()
    if (segment === '' || segment.startsWith('#')) continue
    if (!VERBS.has(firstVerb(segment))) continue
    if (RESTART_PATTERNS.some(pattern => pattern.test(segment))) return true
  }
  return false
}

/** 从工具参数里挑出命令文本：优先已知字段，挑不到才退回全量字符串。 */
export function commandTexts(args) {
  if (args === null || typeof args !== 'object') return []
  const out = []
  for (const key of COMMAND_KEYS) {
    if (!(key in args)) continue
    for (const text of collectStrings(args[key])) out.push(text)
  }
  return out.length > 0 ? out : collectStrings(args)
}

/**
 * 递归收出参数里所有字符串（深度有上限，免得遇到巨型对象卡住）。
 * guard 要的是「不管模型把命令塞进哪个字段都能看见」。
 * @param value 工具参数
 * @param depth 当前深度
 * @returns 字符串数组
 */
export function collectStrings(value, depth = 0) {
  if (depth > 4 || value === null || typeof value !== 'object') {
    return typeof value === 'string' ? [value] : []
  }
  if (Array.isArray(value)) return value.flatMap(item => collectStrings(item, depth + 1))
  const out = []
  for (const key of Object.keys(value)) {
    const piece = collectStrings(value[key], depth + 1)
    for (const text of piece) out.push(text)
    if (out.length > 64) break
  }
  return out
}

/**
 * 这条命令是不是在绕过插件重启 dsh。
 * @param command 工具参数里的命令行
 * @returns 是否命中
 */
export function looksLikeDirectRestart(command) {
  const text = String(command ?? '')
  if (text === '') return false
  return RESTART_PATTERNS.some(pattern => pattern.test(text))
}

/**
 * 在工具执行前拦下「自己敲 systemctl restart dsh」这条路。
 * 拦下来之后模型只能走 auto_resume：它会先写便条、探谁在忙、留反悔窗口。
 * @param ctx 插件上下文
 * @param cfg 归一化后的配置
 */
export function registerRestartGuard(ctx, cfg) {
  if (cfg.interceptRestart !== true) return
  if (typeof ctx?.tools?.guard !== 'function') return
  ctx.tools.guard(execution => {
    const args = execution?.arguments
    if (args === null || typeof args !== 'object') return undefined
    // 先按工具名分流：写文件、写记忆、压缩摘要这类根本不会执行命令，扫它们只会误伤
    // （实测把文档与摘要一并拦了）。名字认不出来才退回全量字符串。
    const name = String(execution?.name ?? '')
    if (name !== '' && !EXEC_TOOL_RE.test(name)) return undefined
    const texts = commandTexts(args)
    if (!texts.some(text => looksLikeExecutedRestart(text))) return undefined
    return {
      reason: '这条命令在绕过重启续航插件直接重启 dsh：没有便条，重启后没有任何会话会接着做，'
        + '上一轮正在跑的东西就地失联，也不会先探别的会话忙不忙。\n'
        + '改用 auto_resume({ action: \'restart\', note: \'重启后第一件事…\', checks: \'自查项…\' })：'
        + '一次调用就写好便条并排好重启（默认 45 秒后执行，窗口内可 cancel），'
        + '有人在忙时会按 restartGuard 等空闲或拒绝。\n'
        + '只想留便条、重启由主人自己挑时间，就用 action: \'arm\'。',
    }
  })
}

/**
 * 把「重启前先 arm」写成常驻规则，所有会话的系统提示里都有。
 * @param {any} ctx
 */
export function registerPolicy(ctx) {
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['systemPrompt'], scoped => {
    if (typeof scoped.systemPrompt?.section !== 'function') return
    scoped.effect(() =>
      scoped.systemPrompt.section({
        name: 'auto-resume-policy',
        order: 700,
        text: POLICY_TEXT,
        interpolate: false,
      }),
    )
  })
}

/**
 * 把工具返回值洗成纯 JSON：宿主对输出做无损序列化校验，任何 Date/Symbol/
 * 类实例/undefined 都会让整次调用失败（`value is not lossless JSON`）。
 * 洗不掉的字段直接丢掉，宁可少一个字段也不能整条报错。
 * @param value 任意返回值
 * @returns 纯 JSON 值
 */
export function toPlain(value) {
  return plainWalk(value, new WeakSet())
}

/**
 * 内部递归。`seen` 专治循环引用：ctx / agent 这类对象几乎都是带环的，
 * 旧版在 JSON.stringify 抛错后直接对 entries 递归，环上会一路走到
 * RangeError（实测卡住不返回），所以这里先把见过的对象记下来，再遇到就丢。
 */
function plainWalk(value, seen) {
  if (value === undefined || value === null) return value
  try {
    return JSON.parse(JSON.stringify(value))
  } catch {
    if (typeof value === 'object' && value !== null) {
      if (seen.has(value)) return undefined
      seen.add(value)
    }
    if (Array.isArray(value)) {
      return value.map(item => plainWalk(item, seen)).filter(item => item !== undefined)
    }
    if (typeof value === 'object') {
      let entries
      try {
        entries = Object.entries(value)
      } catch {
        return undefined
      }
      const out = {}
      for (const [key, item] of entries) {
        const plain = plainWalk(item, seen)
        if (plain !== undefined) out[key] = plain
      }
      return out
    }
    return undefined
  }
}
