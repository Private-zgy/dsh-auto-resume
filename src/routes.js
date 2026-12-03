/** auto-resume · routes 模块（自 index.js 拆出；导出面保持不变以兼容 test.mjs） */
import { disarmBySession, readAudit, readRestartMarks, readState, readWaits, snapshot, stateFile } from './state.js'
import { activeRunner, cancelRestart, clampSeconds, describeBusy, guardVerdict, probeBusy, queryRestartUnits, scheduleRestart, startRestartWait } from './restart.js'

export function registerRoutes(ctx, stateDir, cfg) {
  if (typeof ctx.inject !== 'function') return
  ctx.inject(['connection'], scoped => {
    const register = route => scoped.effect(
      () => scoped.connection.fetch.register(route),
      `auto-resume: ${route.path}`,
    )
    register({
      path: '/api/auto-resume.state',
      methods: ['GET'],
      requestBody: 'buffered',
      fetch: async () => {
        const data = snapshot(stateDir, cfg)
        const units = await queryRestartUnits(cfg)
        const live = units ?? []
        const liveNames = new Set(live.filter(row => row.active === 'active').map(row => row.unit))
        const restarts = readRestartMarks(stateDir).map(mark => ({
          ...mark,
          live: liveNames.has(mark.unit),
        }))
        const busy = probeBusy(ctx, '')
        const waits = readWaits(stateDir)
        // 本题宿主进程的启动时刻：页面上要能回答「上次什么时候重启的、已经跑了多久」。
        const uptimeSeconds = Math.max(0, Math.round(process.uptime()))
        const serverNow = Date.now()
        return Response.json({
          ...data,
          serverNow,
          bootAt: new Date(serverNow - uptimeSeconds * 1000).toISOString(),
          uptimeSeconds,
          restartUnits: live,
          restartUnitsAvailable: units !== undefined,
          restarts,
          busy,
          waits,
          audit: readAudit(stateDir, 20),
        }, {
          headers: { 'cache-control': 'no-store' },
        })
      },
    })
    register({
      path: '/api/auto-resume.restart',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        let body
        try {
          body = await request.json()
        } catch {
          return Response.json({ ok: false, error: 'bad-json' }, { status: 400 })
        }
        try {
          const seconds = clampSeconds(body?.delaySeconds, cfg.restartDelaySeconds)
          const sessionId = body?.sessionId
          const busy = probeBusy(ctx, sessionId)
          const verdict = guardVerdict(cfg, busy)
          const force = body?.force === true
          if (verdict === 'block' && !force) {
            return Response.json({
              ok: false,
              reason: 'busy',
              guarded: 'block',
              busy,
              message: describeBusy(busy),
            }, { status: 409 })
          }
          if (verdict === 'wait' && !force) {
            const waiting = startRestartWait({ cfg, ctx, stateDir, sessionId, seconds, run: activeRunner })
            return Response.json({
              ok: true,
              reason: 'waiting',
              guarded: 'wait',
              busy,
              waitUntil: waiting.deadline,
              seconds,
              message: `有 ${busy.length} 个会话在忙（${describeBusy(busy)}），先等着；它们一空就在 ${seconds} 秒后重启，最多等到 ${waiting.deadline}。`,
            })
          }
          const manual = body?.manual === true
          const result = await scheduleRestart(cfg, activeRunner, { sessionId, seconds, stateDir, force, manual })
          return Response.json(result, { status: result.ok ? 200 : 409 })
        } catch (error) {
          return Response.json({ ok: false, error: error?.message ?? String(error) }, { status: 400 })
        }
      },
    })
    register({
      path: '/api/auto-resume.cancel',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        let body
        try {
          body = await request.json()
        } catch {
          return Response.json({ ok: false, error: 'bad-json' }, { status: 400 })
        }
        try {
          const result = await cancelRestart(cfg, activeRunner, body?.sessionId, stateDir)
          return Response.json(result, { status: result.ok ? 200 : 409 })
        } catch (error) {
          return Response.json({ ok: false, error: error?.message ?? String(error) }, { status: 400 })
        }
      },
    })
    register({
      path: '/api/auto-resume.wait',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        let body
        try {
          body = await request.json()
        } catch {
          return Response.json({ ok: false, error: 'bad-json' }, { status: 400 })
        }
        try {
          const sessionId = body?.sessionId
          const seconds = clampSeconds(body?.delaySeconds, cfg.restartDelaySeconds)
          const waiting = startRestartWait({ cfg, ctx, stateDir, sessionId, seconds, run: activeRunner })
          return Response.json({ ok: true, ...waiting })
        } catch (error) {
          return Response.json({ ok: false, error: error?.message ?? String(error) }, { status: 400 })
        }
      },
    })
    register({
      path: '/api/auto-resume.disarm',
      methods: ['POST'],
      requestBody: 'buffered',
      fetch: async request => {
        let body
        try {
          body = await request.json()
        } catch {
          return Response.json({ ok: false, error: 'bad-json' }, { status: 400 })
        }
        const sessionId = body?.sessionId
        if (typeof sessionId !== 'string' || sessionId === '') {
          return Response.json({ ok: false, error: 'need-sessionId' }, { status: 400 })
        }
        const ok = disarmBySession(stateDir, sessionId)
        return Response.json({ ok })
      },
    })
  })
}

/** 便条用到这么多比例的有效期时，在会话里提醒一次。0.7 是「还剩三成」的直觉位置。 */
export const EXPIRY_WARN_RATIO = 0.7

/**
 * 便条快过期时，在本会话里插一条提示，免得主人挑好时间重启、却发现便条早已作废。
 * 同一条便条（按 armedAt 认）只提醒一次；每个 step 都会经过这里，重复提醒就是噪音。
 * @param ctx 宿主上下文
 * @param stateDir 便条目录
 * @param cfg 配置
 */
export function registerExpiryWarning(ctx, stateDir, cfg) {
  if (typeof ctx.on !== 'function') return
  const warned = new Map()
  let counter = 0
  ctx.on('agent/pre-step', async (payload, next) => {
    const decision = await next()
    if (decision === undefined || decision.kind !== 'enter') return decision
    const sessionId = payload?.agent?.session?.id
    if (typeof sessionId !== 'string' || sessionId === '') return decision
    const state = readState(stateFile(stateDir, sessionId))
    if (state === undefined) return decision
    if (state.resumedAt !== undefined || state.skipped !== undefined) return decision
    const armedAt = Date.parse(state.armedAt)
    if (!Number.isFinite(armedAt)) return decision
    const life = cfg.staleMinutes * 60_000
    const age = Date.now() - armedAt
    if (age < life * EXPIRY_WARN_RATIO) return decision
    if (warned.get(sessionId) === state.armedAt) return decision
    warned.set(sessionId, state.armedAt)
    const left = Math.max(0, Math.round((life - age) / 60_000))
    const text = [
      `重启便条还有约 ${left} 分钟过期（写于 ${state.armedAt}，有效期 ${cfg.staleMinutes} 分钟）。`,
      `如果还要靠它在重启后醒来，现在就可以让主人重启；如果不打算重启了，调 auto_resume({ action: 'disarm' }) 撤掉，别留一张会作废的票。`,
      `计划原文：${state.note || '（空）'}`,
    ].join('\n')
    return {
      ...decision,
      messages: [...decision.messages, {
        role: 'user',
        id: `auto-resume-expiry-${Date.now().toString(36)}-${(counter += 1).toString(36)}`,
        content: [{ type: 'text', text }],
        source: { kind: 'auto-resume', form: 'notice', summary: `重启便条约 ${left} 分钟后过期` },
      }],
    }
  })
}

