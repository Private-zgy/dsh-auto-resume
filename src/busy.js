import { serviceOf } from './state.js'

/**
 * 探一遍"除了我以外谁还在忙"。重启是进程级的，别的会话正在跑的轮次
 * 会被一起掐断，所以排之前必须知道这些。
 * @param ctx 宿主上下文
 * @param exceptId 排除本会话
 * @returns [{ id, cwd, reasons: ('turn'|'terminal')[], since }]
 */
export function probeBusy(ctx, exceptId) {
  const out = []
  // 注意：插件 inject 里没有 agents/terminals，直接读 ctx.agents 永远是 undefined，
  // 那样 probeBusy 会一直返回空数组 = "永远没人忙"，守卫形同虚设。必须走 serviceOf。
  let agentSvc
  let terminalSvc
  let wdSvc
  try {
    agentSvc = serviceOf(ctx, 'agents')
    terminalSvc = serviceOf(ctx, 'terminals')
    wdSvc = serviceOf(ctx, 'workingDirectory')
  } catch {
    agentSvc = undefined
    terminalSvc = undefined
    wdSvc = undefined
  }
  let agents = []
  out.available = typeof agentSvc?.list === 'function' && typeof agentSvc?.turnBoundaryOf === 'function'
  try {
    agents = typeof agentSvc?.list === 'function' ? agentSvc.list() : []
    if (!Array.isArray(agents)) {
      agents = []
      out.available = false
    }
  } catch {
    agents = []
    out.available = false
  }
  out.probed = agents.length
  let skippedSubagents = 0
  for (const agent of agents) {
    const session = agent?.session ?? agent
    const id = session?.id
    if (typeof id !== 'string' || id === '' || id === exceptId) continue
    // 子代理是挂在某个会话底下的（meta.parentSession / origin === 'subagent'），
    // 重启时跟着父会话一起没，不该单独算一个"会被掐断的会话"。不排掉它们，
    // 一个会话带六个子代理就会显示"有 6 个会话正在忙"。
    const meta = session?.meta
    if (meta && (meta.origin === 'subagent' || meta.parentSession !== undefined)) {
      skippedSubagents += 1
      continue
    }
    const reasons = []
    let since = 0
    try {
      const boundary = agentSvc?.turnBoundaryOf?.(session)
      if (typeof boundary?.openTurnStartSeq === 'number') {
        reasons.push('turn')
        since = boundary.openTurnStartSeq
      }
    } catch {
      out.available = false
    }
    try {
      if (typeof terminalSvc?.hasOwnerActivity === 'function' && terminalSvc.hasOwnerActivity(agent)) {
        reasons.push('terminal')
      }
    } catch {
      out.available = false
    }
    if (reasons.length === 0) continue
    let cwd = ''
    try {
      const raw = typeof wdSvc?.get === 'function' ? wdSvc.get(session) : undefined
      // get 可能回一个 WorkingDirectory 对象而不是路径字符串；工具输出必须是
      // 纯 JSON，塞对象进去会被宿主判成 "value is not lossless JSON"。
      if (typeof raw === 'string') cwd = raw
      else if (raw && typeof raw.path === 'string') cwd = raw.path
      else if (raw && typeof raw.cwd === 'string') cwd = raw.cwd
      else if (raw && typeof raw.root === 'string') cwd = raw.root
    } catch {
      cwd = ''
    }
    out.push({
      id,
      cwd,
      reasons,
      since: Number.isFinite(since) ? since : 0,
    })
  }
  out.skippedSubagents = skippedSubagents
  return out
}


/**
 * 只留会话 id 的简版，给旧测试与状态摘要用。
 * @param ctx 宿主上下文
 * @param exceptId 排除本会话
 */
export function busySessions(ctx, exceptId) {
  return probeBusy(ctx, exceptId).map(item => item.id)
}

/**
 * 守卫判决：block 就直接拒，wait 就挂等，off 不管。
 * 没有忙会话时一律 allow。
 * @param cfg 配置
 * @param busy probeBusy 的结果
 */
export function guardVerdict(cfg, busy) {
  if (cfg.restartGuard === 'off') return 'allow'
  if (Array.isArray(busy) && busy.length === 0 && busy.available !== false) return 'allow'
  if (cfg.restartGuard === 'wait') return 'wait'
  return 'block'
}

/**
 * 一句话说清"谁在忙、忙在哪"，直接进工具返回给主人看。
 * @param busy probeBusy 的结果
 */
export function describeBusy(busy) {
  const label = new Map([['turn', '在跑轮次'], ['terminal', '终端有活']])
  return busy.map(item => {
    const who = item.id.length > 20 ? `${item.id.slice(0, 13)}…${item.id.slice(-6)}` : item.id
    const why = item.reasons.map(reason => label.get(reason) ?? reason).join('+')
    return item.cwd === '' ? `${who}（${why}）` : `${who}（${why}，${item.cwd}）`
  }).join('、')
}
