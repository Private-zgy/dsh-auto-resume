import { existsSync, mkdirSync, renameSync, rmSync, statSync, writeFileSync } from 'node:fs'
import { basename, dirname, join, resolve } from 'node:path'
import { DEFAULT_CHECKS, LOCK_NAME, complain, defaultLegacyPath, listStates, makeId, migrateLegacy, readState, say, serviceOf, shouldResume, writeState } from './state.js'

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
    mkdirSync(doneDir, { recursive: true, mode: 0o700 })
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
