/**
 * auto-resume —— dsh 重启之后，自己把上一次的会话叫醒，按记下的计划继续干。
 *
 * 解决的问题：dsh 一重启，所有会话的进程内状态全没了；agent 是懒加载的，
 * 冷会话只能被「投递」激活（dsh-schedule 的注释原话：target Session activation
 * is a delivery operation）。所以重启后没人说话，会话就一直躺着。
 *
 * 这个插件**不重启、不排重启、不碰 systemctl**。它只在「进程启动」这一刻动作：
 *
 *   1. 工具 `auto_resume` 让模型在重启前写一张便条（每个会话一张，各自一个文件）。
 *   2. apply 时（= 每次进程启动）扫便条目录，按 armedAt 从早到晚**串行**唤醒，
 *      两张之间隔 wakeGapSeconds，避免几个会话同时起把 J1900 顶爆。
 *   3. 唤醒走 sessionController.resolveAgent(sessionId) —— 和宿主自己投递定时
 *      任务同一条路，preset、工具、cwd 都会还原，不会拉出没工具的裸壳。
 *   4. agent.followup() 投递唤醒消息，再 ctx.sessions.flush() 确认落盘。
 *
 * 稳定性设计（多会话并存时最怕的四件事）：
 *   - 互相覆盖     → 每个会话一个文件，arm 只写自己那张。
 *   - 同时唤醒     → 串行 + wakeGapSeconds 间隔。
 *   - 一次性起太多 → maxWake 上限，超出的标 capacity 跳过，下次启动再说。
 *   - 重复唤醒     → 唤醒成功立即写 resumedAt；再加 .wake.lock 防两个进程同时跑。
 *   - 打扰已活跃的 → ctx.agents.get(sid) 已存在说明主人已经打开了，跳过。
 */

import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { DEFAULTS, DEFAULT_CHECKS, LOCK_NAME, appendAudit, localIso, auditFile, complain, defaultLegacyPath, defaultStateDir, disarmBySession, listStates, makeId, migrateLegacy, normalizeConfig, readAudit, readRestartMarks, readState, readWaits, restartMarkFile, say, serviceOf, shouldResume, snapshot, stateFile, waitFile, writeState, writeStateTo } from './src/state.js'
import { activeRunner, ageSince, busySessions, cancelRestart, clampSeconds, describeBusy, guardVerdict, listRestartUnits, probeBusy, restartArgv, restartUnitName, scheduleRestart, setRestartRunner, startRestartWait, stopAllWaits, stopRestartWait, toPlain } from './src/restart.js'
import { EXPIRY_WARN_RATIO, registerExpiryWarning, registerRoutes } from './src/routes.js'
import { POLICY_TEXT, TOOL_DESCRIPTION, commandTexts, firstVerb, looksLikeDirectRestart, looksLikeExecutedRestart, registerPolicy, registerRestartGuard, stripHeredocs } from './src/tools.js'
export { appendAudit, auditFile, localIso, defaultLegacyPath, defaultStateDir, disarmBySession, listStates, migrateLegacy, normalizeConfig, readAudit, readRestartMarks, readState, readWaits, restartMarkFile, shouldResume, snapshot, stateFile, waitFile, writeState, writeStateTo } from './src/state.js'
export { ageSince, busySessions, cancelRestart, clampSeconds, describeBusy, guardVerdict, listRestartUnits, probeBusy, restartArgv, restartUnitName, scheduleRestart, setRestartRunner, startRestartWait, stopAllWaits, stopRestartWait, toPlain } from './src/restart.js'
export { commandTexts, firstVerb, looksLikeDirectRestart, looksLikeExecutedRestart, registerRestartGuard, stripHeredocs } from './src/tools.js'
export { globalRestartFile, globalRestartUnit } from './src/restart.js'

export const name = 'auto-resume'

// 只声明 tools。别写成 { required, optional } 对象：这个版本的 Cordis 把对象的
// 键当成服务名（会 pending 在 "waiting for services: required, optional"，插件
// 直接不激活）。agents / terminals / workingDirectory / sessions / sessionController
// 一律运行时用 serviceOf() 取——那里第一层直挂访问被 try 包住，最后用 ctx.inject()
// 临时注入，取不到就降级，不会拖累整个插件加载。
export const inject = ['tools']
export function isSessionActive(ctx, sessionId) {
  try {
    const agents = typeof ctx.get === 'function' ? ctx.get('agents') : ctx.agents
    if (agents == null || typeof agents.get !== 'function') return false
    return agents.get(sessionId) !== undefined
  } catch {
    return false
  }
}

/**
 * 抢唤醒锁。两个进程（例如 web 与 headless 同时起来）都想唤醒时，
 * 只有拿到锁的那个动手，另一个直接退出。
 * @param stateDir 便条目录
 * @param cfg 配置
 * @returns 释放函数，或者 undefined 表示锁在别人手里
 */
export function acquireWakeLock(stateDir, cfg) {
  const lockPath = join(stateDir, LOCK_NAME)
  try {
    mkdirSync(stateDir, { recursive: true, mode: 0o700 })
    if (existsSync(lockPath)) {
      // mtime 可能比 Date.now() 略大几毫秒（文件系统时间戳精度），差值为负时
      // 必须夹到 0，否则 lockMinutes=0 的"立刻过期"会被判成"锁还活着"。
      const age = Math.max(0, Date.now() - statSync(lockPath).mtimeMs)
      if (age < cfg.lockMinutes * 60_000) return undefined
    }
    writeFileSync(lockPath, JSON.stringify({ pid: process.pid, at: new Date().toISOString() }), { encoding: 'utf8', mode: 0o600 })
    return () => {
      try {
        rmSync(lockPath, { force: true })
      } catch {
        /* 锁文件删不掉不影响下次启动：它是按 mtime 过期的 */
      }
    }
  } catch {
    // 目录不可写就别拦着自己：宁可冒险唤醒，也不要静默不干活。
    return () => {}
  }
}

/**
 * 拼唤醒消息。要点：明确告诉模型「这是自动唤醒，不是主人发了新任务」，
 * 并把便条里的计划和检查项原样带上，省得它自己猜。
 * @param state 便条
 * @returns 消息正文
 */
export function buildWakeText(state) {
  const checks = state.checks.length > 0 ? state.checks : DEFAULT_CHECKS
  // 便条可以续着守（rearmAfterWake），但从第二次起，note 里躺的是「上一次重启之前」
  // 的计划，早就过期了。这时候必须说清楚：这是值守唤醒，该做什么去看最近的消息。
  const wakes = Number.isInteger(state.wakeCount) ? state.wakeCount : 0
  const relay = wakes >= 1
  const head = relay
    ? `[auto-resume] dsh 刚刚重启过，这条是值守唤醒（这张便条第 ${wakes + 1} 次叫你），不是主人新发的指令。`
    : '[auto-resume] dsh 刚刚重启过，这条消息是插件自动投递的唤醒，不是主人新发的指令。'
  const planLead = relay
    ? '当初留下的计划（已经执行过了，只作参考）：'
    : '重启前留下的计划：'
  const lines = [
    head,
    '',
    planLead,
    state.note.trim() === '' ? '（没写具体计划，按你手上的上下文自己判断）' : state.note.trim(),
    '',
    ...(relay
      ? ['现在该做什么，去看本会话最后一条主人消息，从那里接着做；那张旧计划别照着再跑一遍。', '']
      : []),
    '先按这个顺序自查，把结果说给主人听：',
    ...checks.map((check, index) => `${index + 1}. ${check}`),
    '',
    '自查完直接接着干，别再问主人「要我继续吗」。确实查不到的就直说查不到。',
  ]
  return lines.join('\n')
}

/**
 * 造一条可以被 agent.inbox 接受的用户消息。
 * @param text 正文
 * @returns UserMessage
 */
export function wakeMessage(text) {
  return {
    role: 'user',
    id: makeId(),
    content: [{ type: 'text', text }],
    // 必须是 kind:'user'：宿主 Chat 的节点投影（ui-chat conversation-nodes/message.ts）
    // 只对 source.kind === 'user' 画气泡，其余一律归成 context 折叠条
    // （ContextInjectionRow，样式宿主固定，插件改不动）。归成 user 之后才走
    // conversation.user.text 工厂槽，客户端 client.js 的 wake 规则才能接手排卡片。
    // plugin 字段保留真实来源，kind 只是渲染所需。
    source: { kind: 'user', plugin: 'auto-resume', summary: '重启后自动唤醒' },
  }
}

/**
 * 把会话拉活并投递唤醒消息。这条路和宿主自己投递定时任务走的是同一套
 * sessionController.resolveAgent，所以 preset、工具、cwd 都会还原。
 * @param deps 依赖注入：ctx / cfg / logger
 * @param state 便条
 * @returns 投递结果
 */
/** 取服务：先看本 ctx，再走 ctx.inject 拿 web 子上下文里的那一份。 */
export async function deliverWake({ ctx, cfg }, state) {
  const controller = serviceOf(ctx, 'sessionController')
  if (controller === undefined) {
    return { ok: false, error: 'this profile has no sessionController' }
  }
  const resolved = await controller.resolveAgent(state.sessionId)
  if (resolved != null && resolved.error !== undefined) {
    return { ok: false, error: String(resolved.error?.message ?? resolved.error) }
  }
  const agent = resolved?.agent
  if (agent === undefined) return { ok: false, error: 'resolveAgent returned no agent' }

  agent.followup(wakeMessage(buildWakeText(state)))
  const sessions = serviceOf(ctx, 'sessions')
  if (sessions !== undefined && typeof sessions.flush === 'function') {
    await sessions.flush(agent.session)
  }
  return { ok: true, agent: agent.session?.id ?? state.sessionId }
}

/**
 * 把用过的便条挪进同目录的 done/ 子目录。readStates 只扫顶层，等于从列表里
 * 销毁，但文件还留着，事后能翻；挪不动也不影响，便条已经写了 skipped。
 * @param file 便条文件路径
 */
export function retireNote(file) {
  if (typeof file !== 'string' || file === '') return
  try {
    const doneDir = join(dirname(file), 'done')
    mkdirSync(doneDir, { recursive: true })
    renameSync(file, join(doneDir, basename(file)))
  } catch {
    // 已经在 done/ 或者被并发删掉了，都当收工处理
  }
}

/**
 * 唤醒一张便条，带重试。成功写 resumedAt，失败写 lastError。
 * @param deps 依赖注入
 * @param state 便条（带 file）
 * @returns 是否成功
 */
export async function wakeOne({ ctx, cfg, logger }, state) {
  let attempts = 0
  let lastError
  while (attempts <= cfg.maxAttempts) {
    attempts += 1
    try {
      const result = await deliverWake({ ctx, cfg }, state)
      if (result.ok) {
        const nowIso = new Date().toISOString()
        writeState(state.file, {
          ...state,
          file: undefined,
          resumedAt: nowIso,
          armedAt: nowIso,
          wakeCount: (Number.isInteger(state.wakeCount) ? state.wakeCount : 0) + 1,
          // 一次性便条：唤醒即收工，不再续守，也不再被下一次重启拉活。
          skipped: cfg.rearmAfterWake === true ? undefined : 'resumed',
          attempts,
          lastError: undefined,
        })
        say(`已唤醒会话 ${state.sessionId}`)
        // 一次性便条：唤醒即收工，挪进 done/ 不再被下一次重启认领。
        if (cfg.rearmAfterWake !== true) retireNote(state.file)
        return true
      }
      lastError = result.error ?? 'deliverWake failed'
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error)
    }
    complain(`会话 ${state.sessionId} 第 ${attempts} 次唤醒失败：${lastError}`)
    if (attempts > cfg.maxAttempts) break
    await sleep(cfg.retryDelayMs)
  }
  writeState(state.file, { ...state, file: undefined, attempts, lastError })
  return false
}

/** 不 unref 的睡眠：唤醒流程本来就该走完，但设上限免得挂死。 */
export function sleep(ms) {
  return new Promise(resolve => {
    setTimeout(resolve, ms)
  })
}

/**
 * 启动时的完整唤醒流程：迁移旧文件 → 延时 → 抢锁 → 按序串行唤醒。
 * 全程不抛错，任何一步失败都只写日志。
 * @param deps 依赖注入
 * @param stateDir 便条目录
 * @param legacyPath 旧单便条文件
 * @returns 取消函数
 */
export function runBootWakes({ ctx, cfg, logger }, stateDir, legacyPath = defaultLegacyPath()) {
  if (!cfg.enabled) return () => {}
  let cancelled = false
  let timer

  const run = async () => {
    say(`启动扫描 ${stateDir}（enabled=${cfg.enabled}, delay=${cfg.delaySeconds}s, maxWake=${cfg.maxWake}）`)
    if (cancelled) {
      say('唤醒流程已被取消（插件重载），跳过本次')
      return
    }
    const migrated = migrateLegacy(stateDir, legacyPath)
    if (migrated !== undefined) say(`已把旧便条迁移到 ${stateDir}`)

    const all = listStates(stateDir)
    say(`读到 ${all.length} 张便条`)
    if (all.length === 0) return

    const fresh = []
    for (const state of all) {
      const decision = shouldResume(state, cfg)
      if (decision.resume) {
        fresh.push(state)
        continue
      }
      if (decision.reason === 'stale') {
        writeState(state.file, { ...state, file: undefined, skipped: 'stale' })
        say(`便条已过期（${state.armedAt}），跳过唤醒`)
      }
    }
    if (fresh.length === 0) {
      say('没有待唤醒的便条（已唤醒/已跳过/已过期）')
      return
    }

    const release = acquireWakeLock(stateDir, cfg)
    if (release === undefined) {
      say('另一个进程正在唤醒，本次跳过')
      return
    }

    try {
      const queue = fresh.slice(0, cfg.maxWake)
      for (const state of fresh.slice(cfg.maxWake)) {
        writeState(state.file, { ...state, file: undefined, skipped: 'capacity' })
        say(`超过单次上限 ${cfg.maxWake}，会话 ${state.sessionId} 留到下次启动`)
      }

      const headDelay = (typeof queue[0]?.delaySeconds === 'number' ? queue[0].delaySeconds : cfg.delaySeconds)
      say(`等待 ${headDelay}s 后开始唤醒 ${queue.length} 个会话`)
      await sleep(headDelay * 1000)
      for (let index = 0; index < queue.length; index += 1) {
        if (cancelled) break
        const state = queue[index]
        if (index > 0) await sleep(cfg.wakeGapSeconds * 1000)
        if (cancelled) break
        // 会话在内存里也照样投递：活着的会话不会自己读便条，
        // 之前在这里写 skipped:'already-active' 就跳过了，主人重启后先点开页面
        // 就永远等不到唤醒（14:59 / 15:10 / 15:15 三次都是这样被吞掉的）。
        const alive = isSessionActive(ctx, state.sessionId)
        say(`${alive ? '会话已在内存，直接投递' : '会话不在内存，需要拉活'} ${state.sessionId}`)
        await wakeOne({ ctx, cfg, logger }, state)
      }
    } finally {
      release()
    }
  }

  void run().catch(error => {
    complain(`唤醒流程异常：${error instanceof Error ? error.message : String(error)}`)
  })

  return () => {
    cancelled = true
    if (timer !== undefined && typeof clearTimeout === 'function') clearTimeout(timer)
  }
}

/**
 * 单便条版唤醒（保留旧接口，测试与手工调用用）。
 * @param deps 依赖注入
 * @param statePath 便条路径
 * @returns 取消函数
 */
export function armBootResume({ ctx, cfg, logger }, statePath) {
  if (!cfg.enabled) return undefined
  const state = readState(statePath)
  const decision = shouldResume(state, cfg)
  if (!decision.resume) {
    if (decision.reason === 'stale' && state !== undefined) {
      writeState(statePath, { ...state, skipped: 'stale' })
      say(`便条已过期（${state.armedAt}），跳过唤醒`)
    }
    return undefined
  }

  let cancelled = false
  const timer = setTimeout(() => {
    if (cancelled) return
    void wakeOne({ ctx, cfg, logger }, { ...state, file: statePath })
  }, cfg.delaySeconds * 1000)
  if (typeof timer.unref === 'function') timer.unref()
  return () => {
    cancelled = true
    clearTimeout(timer)
  }
}

/**
 * 把便条目录整理成前端能直接渲染的结构。
 * 纯读，不写盘，随时可以被轮询。
 * @param stateDir 便条目录
 * @param cfg 配置
 * @returns 快照
 */
export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig)
  const stateDir = cfg.stateDir === '' ? defaultStateDir() : cfg.stateDir
  const logger = ctx.logger

  ctx.tools.register({
    name: 'auto_resume',
    description: TOOL_DESCRIPTION,
    parameters: {
      action: {
        type: 'string',
        required: true,
        enum: ['arm', 'disarm', 'status', 'restart', 'cancel'],
        description: 'arm 写下本会话的便条；disarm 撤销本会话那张；status 查看全部便条；restart 写便条并排一次延迟重启；cancel 取消已排的重启。',
      },
      note: {
        type: 'string',
        description: 'arm 时必填：重启后要接着做的计划，写具体（要改哪个文件、验哪个服务）。',
      },
      checks: {
        type: 'string',
        description: 'arm 时可选：唤醒后先自查的项，用中文分号或换行分隔。',
      },
      delaySeconds: {
        type: 'number',
        description: 'arm 时可选：重启后等多少秒再唤醒，默认 30。',
      },
      restart: {
        type: 'boolean',
        description: 'arm 时可选：写完便条顺手排一次延迟重启，等于一条消息搞定。',
      },
      restartDelaySeconds: {
        type: 'number',
        description: '排重启时等多少秒真正执行，默认 45（给主人留反悔窗口）。',
      },
      force: {
        type: 'boolean',
        description: '有别的会话在忙时强行排（默认会被守卫挡住）。只在主人明确说"现在就重启、别管它们"时用。',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        required: ['ok', 'action', 'message'],
        properties: {
          ok: { type: 'boolean' },
          action: { type: 'string' },
          message: { type: 'string' },
          file: { type: 'string' },
          sessionId: { type: 'string' },
          restartUnit: { type: 'string' },
          restartAt: { type: 'string' },
          busy: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              required: ['id', 'reasons'],
              properties: {
                id: { type: 'string' },
                cwd: { type: 'string' },
                reasons: { type: 'array', items: { type: 'string' } },
                since: { type: 'number' },
              },
            },
          },
          guarded: { type: 'string' },
          waitUntil: { type: 'string' },
        },
      },
      render: (_args, value) => [{ type: 'text', text: value.message }],
    },
    async execute(args, exec) {
      // 宿主会对返回值做无损序列化校验，混进服务对象就整条失败，这里统一洗一遍。
      return toPlain(await this.__run(args, exec))
    },
    async __run(args, exec) {
      const action = args?.action
      const callerId = exec?.agent?.session?.id

      if (action === 'status') {
        const all = listStates(stateDir)
        const timers = (await listRestartUnits(cfg)).filter(row => row.unit.endsWith('.timer') && row.active === 'active')
        const timerLines = timers.length === 0
          ? '当前没有排着的重启。'
          : `当前排着 ${timers.length} 次重启：\n${timers.map(row => `- ${row.unit}`).join('\n')}`
        const busy = probeBusy(ctx, callerId)
        const busyLines = busy.length === 0
          ? '别的会话都空着，现在重启不会掐断谁。'
          : `有 ${busy.length} 个会话在忙：${describeBusy(busy)}（守卫 ${cfg.restartGuard}）。`
        const waits = readWaits(stateDir)
        const waitLines = waits.length === 0
          ? ''
          : `\n正在等空闲的重启：${waits.map(item => `${item.sessionId}（${item.seconds}s，最晚 ${item.deadline}）`).join('、')}`
        const tail = `\n\n${busyLines}${waitLines}`
        if (all.length === 0) {
          return { ok: true, action, busy, message: `当前没有便条（${stateDir}）。\n${timerLines}${tail}` }
        }
        const lines = all.map(state => {
          const wakes = Number.isInteger(state.wakeCount) && state.wakeCount > 0 ? state.wakeCount : 1
          const rearmNote = state.resumedAt !== undefined && cfg.rearmAfterWake === true && wakes < cfg.maxWakePerNote
            ? `（续着守，还剩 ${Math.max(0, cfg.maxWakePerNote - wakes)} 次）`
            : ''
          const status = state.resumedAt !== undefined
            ? `已唤醒 ${state.resumedAt}，第 ${wakes} 次${rearmNote}`
            : state.skipped !== undefined
              ? `跳过（${state.skipped}）`
              : '待唤醒'
          const mine = state.sessionId === callerId ? ' ← 本会话' : ''
          return `- ${state.sessionId}${mine}\n  状态：${status}\n  计划：${state.note || '（空）'}`
        })
        return {
          ok: true,
          action,
          busy,
          message: `共 ${all.length} 张便条（上限 ${cfg.maxWake} 张/次启动，目录 ${stateDir}）：\n${lines.join('\n')}\n\n${timerLines}${tail}`,
        }
      }

      if (action === 'cancel') {
        if (typeof callerId !== 'string' || callerId === '') {
          throw new Error('拿不到当前会话 id，没法定位重启任务。')
        }
        const result = await cancelRestart(cfg, activeRunner, callerId, stateDir)
        return {
          ok: result.ok,
          action,
          sessionId: callerId,
          restartUnit: result.unit,
          message: !result.ok
            ? `无法确认 ${result.unit} 已取消，请检查重启状态。`
            : result.cancelled
              ? `已取消全局重启（${result.unit}）。便条还在，需要一起撤就再调 action=disarm。`
              : result.waitCancelled ? '已取消本会话的等待。' : `没有排着的重启（${result.unit} 没在跑）。`,
        }
      }

      if (action === 'disarm') {
        if (typeof callerId !== 'string' || callerId === '') {
          throw new Error('拿不到当前会话 id，没法定位便条。')
        }
        const timer = await cancelRestart(cfg, activeRunner, callerId, stateDir)
        const file = stateFile(stateDir, callerId)
        const state = readState(file)
        if (state === undefined) {
          return {
            ok: true,
            action,
            message: timer.cancelled
              ? `本会话没有便条；顺手取消了排着的重启（${timer.unit}）。`
              : '本会话没有便条，也没有排着的重启，无需撤销。',
            sessionId: callerId,
          }
        }
        writeState(file, { ...state, skipped: 'disarmed' })
        return {
          ok: true,
          action,
          message: `已撤销本会话（${callerId}）的重启唤醒。${timer.cancelled ? `顺带取消了排着的重启（${timer.unit}）。` : ''}`,
          file,
          sessionId: callerId,
        }
      }

      if (action === 'arm' || action === 'restart') {
        if (typeof callerId !== 'string' || callerId === '') {
          throw new Error('拿不到当前会话 id，没法写便条。')
        }
        const wantsRestartEarly = action === 'restart' || args?.restart === true
        const givenNote = typeof args.note === 'string' ? args.note.trim() : ''
        if (givenNote === '' && !wantsRestartEarly) {
          throw new Error('arm 需要 note：说清重启后要接着做什么。')
        }
        // 一步重启不该卡在"先写计划"上：没给 note 就用一句能自我接续的默认计划。
        const note = givenNote === ''
          ? '重启后先读本会话最后一条主人消息，再从那里接着做；先确认 dsh.service active、日志里没有 did not activate。'
          : givenNote
        const checks = typeof args.checks === 'string'
          ? args.checks.split(/[;；\n]/).map(item => item.trim()).filter(Boolean)
          : []
        const delaySeconds = typeof args.delaySeconds === 'number' ? args.delaySeconds : cfg.delaySeconds
        const file = writeStateTo(stateDir, {
          sessionId: callerId,
          note,
          checks,
          cwd: exec?.agent?.session?.cwd,
          armedAt: new Date().toISOString(),
          attempts: 0,
          delaySeconds,
        })
        const total = listStates(stateDir).filter(state =>
          state.resumedAt === undefined && state.skipped === undefined).length
        const capacityNote = total > cfg.maxWake
          ? `\n注意：现在有 ${total} 张待唤醒便条，超过单次上限 ${cfg.maxWake}，按写入时间靠后的要等下一次启动。`
          : ''
        say(`已为 ${callerId} 写下便条，delay=${delaySeconds}s → ${file}`)

        const wantsRestart = action === 'restart' || args?.restart === true
        if (!wantsRestart) {
          return {
            ok: true,
            action,
            file,
            sessionId: callerId,
            message: `已写下便条：重启后 ${delaySeconds} 秒唤醒本会话（${callerId}）。\n计划：${note}\n位置：${file}${capacityNote}\n重启由主人掌握；要我一条消息直接排，就再调 action=restart。`,
          }
        }

        const busy = probeBusy(ctx, callerId)
        const verdict = guardVerdict(cfg, busy)
        const force = args?.force === true
        const seconds = clampSeconds(args?.restartDelaySeconds, cfg.restartDelaySeconds)
        if (verdict === 'block' && !force) {
          appendAudit(stateDir, {
            action: 'restart',
            sessionId: callerId,
            result: 'blocked',
            detail: `${describeBusy(busy)}（探到 ${busy.probed ?? 0} 个 agent${busy.skippedSubagents ? `，其中 ${busy.skippedSubagents} 个是子代理已排除` : ''}）`,
          })
          return {
            ok: false,
            action,
            file,
            sessionId: callerId,
            busy,
            guarded: 'block',
            message: `便条已写好（${file}），但没排重启：还有 ${busy.length} 个会话在忙——${describeBusy(busy)}。\n`
              + '重启是进程级的，它们正在跑的轮次会被一起掐断。\n'
              + '先等它们收尾；确实要硬来就带 force:true 重排，或者把 restartGuard 配成 wait 让我自己等空闲。',
          }
        }
        if (verdict === 'wait' && !force) {
          const waiting = startRestartWait({
            cfg,
            ctx,
            stateDir,
            sessionId: callerId,
            seconds,
            run: activeRunner,
          })
          appendAudit(stateDir, {
            action: 'restart',
            sessionId: callerId,
            result: 'waiting',
            detail: describeBusy(busy),
          })
          return {
            ok: true,
            action,
            file,
            sessionId: callerId,
            busy,
            guarded: 'wait',
            waitUntil: waiting.deadline,
            message: `便条已写好（${file}），重启先挂着等：现在有 ${busy.length} 个会话在忙——${describeBusy(busy)}。\n`
              + `每 ${cfg.waitPollSeconds} 秒探一次，等它们都收尾就立刻排 ${seconds} 秒后的重启；最多等 ${cfg.waitMaxMinutes} 分钟，超时就放弃。\n`
              + '等不下去就 action=cancel。',
          }
        }
        let scheduled
        try {
          scheduled = await scheduleRestart(cfg, activeRunner, { sessionId: callerId, seconds, stateDir, force })
        } catch (error) {
          return {
            ok: false,
            action,
            file,
            sessionId: callerId,
            busy,
            message: `便条已写好（${file}），但排重启失败：${error?.message ?? String(error)}\n主人手动重启即可，便条照样会生效。`,
          }
        }
        if (scheduled.ok !== true) {
          const why = scheduled.reason === 'already-scheduled'
            ? `已经有一次重启排着了（${scheduled.unit}${scheduled.by ? `，由 ${scheduled.by} 排的` : ''}${scheduled.at ? `，${scheduled.at} 到点` : ''}）。重启是全局的，不叠第二个；要改时间先 action=cancel。`
            : scheduled.reason === 'cooldown'
              ? `刚重启过（${scheduled.at}，${scheduled.by || '某个会话'}排的），冷却还剩 ${scheduled.remainSeconds} 秒；确实要立刻再启就带 force:true。`
              : scheduled.reason === 'same-session-cooldown'
                ? `本会话 ${Math.round((cfg.sameSessionRestartMinutes * 60) - scheduled.remainSeconds)} 秒前才排过重启（${scheduled.at}），要等 ${scheduled.remainSeconds} 秒才允许再排；确定要再来一次就带 force:true。`
                : `排重启失败：${scheduled.detail ?? scheduled.reason}`
          return { ok: false, action, file, sessionId: callerId, busy, restartUnit: scheduled.unit, message: `便条已写好（${file}）。${why}` }
        }
        const busyNote = busy.length === 0
          ? ''
          : `\n⚠️ 另外还有 ${busy.length} 个会话在忙（${describeBusy(busy)}），重启会把它们一起掐断。`
        appendAudit(stateDir, {
          action: 'restart',
          sessionId: callerId,
          result: force && busy.length > 0 ? 'forced' : 'scheduled',
          detail: `${scheduled.unit} @ ${scheduled.at}`,
        })
        return {
          ok: true,
          action,
          file,
          sessionId: callerId,
          restartUnit: scheduled.unit,
          restartAt: scheduled.at,
          busy,
          message: `已写下便条并排好重启：${seconds} 秒后（${scheduled.at}）执行，unit=${scheduled.unit}。\n计划：${note}\n位置：${file}${capacityNote}${busyNote}\n反悔就调 action=cancel（只停重启）或 action=disarm（连便条一起撤）。`,
        }
      }

      throw new Error(`未知 action：${String(action)}`)
    },
  })

  // 刻意不用 ctx.effect：profile 分包加载时 effect 会在 setup 结束前被 cleanup，
  // cancelled 被置位，run() 便在第一步静默 return（14:59 / 15:10 两次启动都是这个症状）。
  const bootDelayMs = 1_000
  const bootTimer = setTimeout(() => {
    void runBootWakes({ ctx, cfg, logger }, stateDir)
  }, bootDelayMs)
  if (typeof bootTimer.unref === 'function') bootTimer.unref()

  registerRoutes(ctx, stateDir, cfg)
  registerExpiryWarning(ctx, stateDir, cfg)
  registerPolicy(ctx)
  registerRestartGuard(ctx, cfg)

  // 等待器是个 setInterval：插件卸载/重载时必须停掉，否则它在后台接着探忙闲、
  // 接着排重启，而已经没有任何人知道它存在。effect 提前 cleanup 也只会清一遍空表。
  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => stopAllWaits(stateDir), 'auto-resume: waits')
  }
}

/** 内部函数出口，只给测试用。 */
export const testing = {
  DEFAULTS,
  DEFAULT_CHECKS,
  normalizeConfig,
  defaultStateDir,
  defaultLegacyPath,
  stateFile,
  restartMarkFile,
  readRestartMarks,
  readState,
  writeState,
  writeStateTo,
  listStates,
  migrateLegacy,
  shouldResume,
  isSessionActive,
  acquireWakeLock,
  buildWakeText,
  wakeMessage,
  deliverWake,
  wakeOne,
  armBootResume,
  runBootWakes,
  snapshot,
  disarmBySession,
  restartUnitName,
  restartArgv,
  clampSeconds,
  ageSince,
  listRestartUnits,
  scheduleRestart,
  cancelRestart,
  busySessions,
  looksLikeDirectRestart,
  looksLikeExecutedRestart,
  stripHeredocs,
  firstVerb,
  commandTexts,
  registerRestartGuard,
  probeBusy,
  guardVerdict,
  describeBusy,
  waitFile,
  auditFile,
  appendAudit,
  localIso,
  readAudit,
  readWaits,
  startRestartWait,
  stopRestartWait,
  stopAllWaits,
  setRestartRunner,
  registerExpiryWarning,
  registerPolicy,
  POLICY_TEXT,
  EXPIRY_WARN_RATIO,
}

