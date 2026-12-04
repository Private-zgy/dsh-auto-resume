import { listStates, readState, say, stateFile, writeState, writeStateTo } from './state.js'
import { describeBusy, probeBusy } from './busy.js'
import { clampSeconds } from './systemd.js'
import { TOOL_DESCRIPTION, toPlain } from './tools.js'

export function registerTool(ctx, cfg, stateDir, restart) {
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
          busyAvailable: { type: 'boolean' },
          waitUntil: { type: 'string' },
          task: {
            type: 'object',
            additionalProperties: false,
            required: ['id', 'phase'],
            properties: {
              id: { type: 'string' },
              phase: { type: 'string' },
              sessionId: { type: 'string' },
              unit: { type: 'string' },
              reason: { type: 'string' },
              at: { type: 'string' },
              startedAt: { type: 'string' },
              scheduledAt: { type: 'string' },
              updatedAt: { type: 'string' },
              deadline: { type: 'string' },
              seconds: { type: 'number' },
              pollSeconds: { type: 'number' },
            },
          },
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
        const { task, units } = await restart.state()
        const timerLines = task
          ? `全局重启任务 ${task.id}（${task.phase}）${task.at ? `，计划 ${task.at} 执行` : ''}${task.deadline && task.phase === 'waiting' ? `，最晚等到 ${task.deadline}` : ''}。`
          : units === undefined ? '无法读取重启状态。' : '当前没有排着的重启。'
        const busy = probeBusy(ctx, callerId)
        const busyLines = busy.available === false
          ? '会话忙闲状态暂不可用。'
          : busy.length === 0
          ? '当前没有检测到其他忙碌会话。'
          : `有 ${busy.length} 个会话在忙：${describeBusy(busy)}（守卫 ${cfg.restartGuard}）。`
        const tail = `\n\n${busyLines}`
        if (all.length === 0) {
          return { ok: true, action, busy, busyAvailable: busy.available, task: task ?? undefined, message: `当前没有便条（${stateDir}）。\n${timerLines}${tail}` }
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
          busyAvailable: busy.available,
          task: task ?? undefined,
          message: `共 ${all.length} 张便条（上限 ${cfg.maxWake} 张/次启动，目录 ${stateDir}）：\n${lines.join('\n')}\n\n${timerLines}${tail}`,
        }
      }

      if (action === 'cancel') {
        if (typeof callerId !== 'string' || callerId === '') {
          throw new Error('拿不到当前会话 id，没法定位重启任务。')
        }
        const result = await restart.cancel(callerId)
        return {
          ok: result.ok,
          action,
          sessionId: callerId,
          restartUnit: result.unit,
          task: result.task ?? undefined,
          message: !result.ok
            ? `无法确认 ${result.unit} 已取消，请检查重启状态。`
            : result.cancelled
              ? `已取消全局重启（${result.unit}）。便条还在，需要一起撤就再调 action=disarm。`
              : result.waitCancelled ? '已取消全局重启等待。' : `没有排着的重启（${result.unit} 没在跑）。`,
        }
      }

      if (action === 'disarm') {
        if (typeof callerId !== 'string' || callerId === '') {
          throw new Error('拿不到当前会话 id，没法定位便条。')
        }
        const timer = await restart.cancel(callerId)
        const cancelMessage = !timer.ok
          ? '无法确认全局重启已取消，请检查重启状态。'
          : timer.waitCancelled ? '已取消全局重启等待。'
            : timer.cancelled ? `顺带取消了排着的重启（${timer.unit}）。` : ''
        const file = stateFile(stateDir, callerId)
        const state = readState(file)
        if (state === undefined) {
          return {
            ok: timer.ok,
            action,
            message: `本会话没有便条。${cancelMessage}`,
            task: timer.task ?? undefined,
            sessionId: callerId,
          }
        }
        writeState(file, { ...state, skipped: 'disarmed' })
        return {
          ok: timer.ok,
          action,
          message: `已撤销本会话（${callerId}）的重启唤醒。${cancelMessage}`,
          task: timer.task ?? undefined,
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

        const force = args?.force === true
        const seconds = clampSeconds(args?.restartDelaySeconds, cfg.restartDelaySeconds)
        const scheduled = await restart.request({ sessionId: callerId, seconds, force })
        const { busy, guarded, task } = scheduled
        if (guarded === 'block') {
          return {
            ok: false, action, file, sessionId: callerId, busy, busyAvailable: busy.available, guarded,
            message: `便条已写好（${file}），但重启被守卫拦下：${scheduled.message}。`,
          }
        }
        if (guarded === 'wait') {
          return {
            ok: true, action, file, sessionId: callerId, busy, busyAvailable: busy.available, guarded, task, waitUntil: scheduled.deadline,
            message: `便条已写好（${file}），重启先挂着等：${describeBusy(busy)}。最晚等到 ${scheduled.deadline}。`,
          }
        }
        if (scheduled.ok !== true) {
          const why = scheduled.reason === 'already-scheduled'
            ? `已经有一次重启排着了（${scheduled.unit}${scheduled.by ? `，由 ${scheduled.by} 排的` : ''}${scheduled.at ? `，${scheduled.at} 到点` : ''}）。重启是全局的，不叠第二个；要改时间先 action=cancel。`
            : scheduled.reason === 'restart-in-progress'
              ? `已有全局重启任务（${task.id}，${task.phase}），本次请求已跳过。`
            : scheduled.reason === 'cooldown'
              ? `刚重启过（${scheduled.at}，${scheduled.by || '某个会话'}排的），冷却还剩 ${scheduled.remainSeconds} 秒；确实要立刻再启就带 force:true。`
              : scheduled.reason === 'same-session-cooldown'
                ? `本会话 ${Math.round((cfg.sameSessionRestartMinutes * 60) - scheduled.remainSeconds)} 秒前才排过重启（${scheduled.at}），要等 ${scheduled.remainSeconds} 秒才允许再排；确定要再来一次就带 force:true。`
                : `排重启失败：${scheduled.detail ?? scheduled.reason}`
          return { ok: false, action, file, sessionId: callerId, busy, busyAvailable: busy.available, task: task ?? undefined, restartUnit: scheduled.unit, message: `便条已写好（${file}）。${why}` }
        }
        const busyNote = busy.length === 0
          ? ''
          : `\n⚠️ 另外还有 ${busy.length} 个会话在忙（${describeBusy(busy)}），重启会把它们一起掐断。`
        return {
          ok: true,
          action,
          file,
          sessionId: callerId,
          restartUnit: scheduled.unit,
          restartAt: scheduled.at,
          task,
          busy,
          busyAvailable: busy.available,
          message: `已写下便条并排好重启：${seconds} 秒后（${scheduled.at}）执行，unit=${scheduled.unit}。\n计划：${note}\n位置：${file}${capacityNote}${busyNote}\n反悔就调 action=cancel（只停重启）或 action=disarm（连便条一起撤）。`,
        }
      }

      throw new Error(`未知 action：${String(action)}`)
    },
  })
}
