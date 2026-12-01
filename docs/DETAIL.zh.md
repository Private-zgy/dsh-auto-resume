# 重启续航（Auto Resume）

## 它治的是什么

dsh 重启后，上个进程里的会话对象全没了。DSH 的 agent 是**懒加载**的——`ctx.agents.get(id)` 只返回内存里已经存在的那个，没有就 `undefined`（`dsh-agent/src/index.ts:580`）。冷会话要活过来，只能被「投递」一次消息。`dsh-schedule/src/runtime.ts` 开头的注释把这件事说得很直：

> target Session activation is a delivery operation

于是重启之后没人说话，会话就一直躺着。人隔了几个小时回来，第一件事是回忆「刚才查到哪了」。

这个插件就是补这一段：重启前把「接着做什么」写下来，重启后自己把会话叫醒。

## 它不做什么（先说清，免得误会）

- **不悄悄重启**。`arm` 只写便条，一个字节的系统服务都不碰；只有显式的 `action: 'restart'`（或臂带 `restart: true`）才会调 `sudo -n systemd-run --on-active=N` 起一个 transient timer，默认 45 秒后执行，窗口内 `cancel` 随时可撤。配置里 `allowScheduleRestart: false` 就彻底关掉这条路。
- **不拦截、不改写**模型的任何请求或回复。
- **不发额外模型调用**。唤醒消息是一条普通的 user 消息，投进去之后由会话自己跑。
- 不叫醒「已经活着」的会话（主人已经打开在用的，跳过）。

所以「别的对话还在工作时会不会被重启」——只有主人在明确的 `restart` 动作里点了头才会。排之前工具会用 `busySessions()` 扫一遍 `ctx.agents.list()`，把正在跑轮次的会话 id 放进返回值的 `busy` 里点名，由模型转告主人；要不要等由主人决定，插件不替他拍板。

## 多个会话同时挂便条，怎么才不打架

这是设计上最需要小心的地方，四条一起用：

| 风险 | 对策 |
|---|---|
| 两个会话 arm 互相覆盖 | 一个会话一个文件：`~/.dsh/auto-resume.d/<sessionId>.json`，arm 只写自己那张 |
| 重启后几个会话同时抢 CPU | **串行**唤醒，两张之间隔 `wakeGapSeconds`（默认 10 秒） |
| 挂了十张便条，一次性全起来把机器顶爆 | `maxWake`（默认 3）上限，超出的标 `capacity`，留到下一次启动 |
| 两个 dsh 进程（web + headless）同时唤醒 | `.wake.lock` 单实例锁，只有拿到锁的进程动手 |
| 上次唤醒崩了，锁一直留着 | 锁按 mtime 过期（`lockMinutes`，默认 10 分钟） |
| 重复投递同一条唤醒 | 成功立即写 `resumedAt`，下次启动读到就跳过 |
| 打扰主人正在用的会话 | 唤醒前查 `ctx.agents.get(sid)`，已存在就标 `already-active` 跳过 |
| 一张便条唤醒失败拖垮后面所有 | 每张独立 try/catch，失败写 `lastError`，队列继续 |

唤醒顺序按 `armedAt` 从早到晚——最早写下的最急着要。

## 界面入口：会话里那个「重启续航」标签页

除了让模型调工具，Web 界面还有一处人肉可见、人肉可操作的入口：会话视图的标签栏里多一个 **重启续航**（`conversation.view` 槽位，`id=auto-resume`，`order=21`，排在 `session-view` 的 20 之后）。

另有一个**不用切标签页就看得见**的入口：`conversation.session.header.utilities` 槽位（`id=auto-resume-pulse`，`order=12`）。平时它什么都不画；一旦排上重启，就在会话流顶部浮一张 300×140 的卡片——`dsh 即将重启` + 34px 大号倒计时 + 进度条 + `取消重启` / `收起`。点「收起」缩成标题栏右侧的胶囊，继续每秒走秒。卡片和标签页共用同一条 4 秒轮询（`snapshotHub`），不会因为插槽多开就多打请求。

打开从上到下是这几层，越往上越该先看：

| 区域 | 显示什么 | 能做什么 |
|---|---|---|
| 一行摘要 | 「上次重启 10:56:00 · 已运行 12m」，进程起来多久一眼可见 | — |
| 状态卡（hero） | 三种形态互斥：① 有 timer 活着 → 42px 大号倒计时（每秒走）+ 进度条 + 是谁排的；② 本会话在等空闲 → 等待倒计时；③ 都没有 → 一句「当前没有排着的重启」 | 排了就能「取消重启」；没排就给主按钮「N 秒后重启 dsh」，有别的会话在忙时再加一个「等空闲后重启」 |
| 本会话便条 | 计划原文、唤醒后自查的每一项、开始计时、**剩余有效期**（随页面走） | 点「撤销便条」直接撤，不必让模型代劳 |
| 正在忙（默认折叠） | 除自己以外还在跑轮次、或终端里还有活的会话 id 与原因 | — |
| 其它会话便条（默认折叠） | 每一个挂了便条的其他会话 id + 状态 + 计划摘要 | 同样可以一键撤销 |
| 最近记录（默认折叠） | 审计流倒序 12 条：排重启、取消、等待超时、唤醒跳过… | — |

- 数据来自四条 Host 路由，客户端每 4 秒轮询一次（倒计时每秒在本地重算）：`GET /api/auto-resume.state` 返回 `{entries, config, restartUnits, restarts, busy, waits, audit, bootAt, uptimeSeconds}`，`POST /api/auto-resume.disarm` 收 `{sessionId}`，`POST /api/auto-resume.restart` 收 `{sessionId, delaySeconds}`，`POST /api/auto-resume.cancel` 收 `{sessionId}`。
- 倒计时不用等服务端：点完「重启 dsh」拿到 `{ok, at, unit, seconds}` 就立刻在本地起表，最长 4 秒的轮询空窗由这份本地记账撑着；到期或点「取消」自动清掉。
- `bootAt` / `uptimeSeconds` 由 `src/routes.js` 用 `process.uptime()` 反推，专供顶部那行「已运行多久」；`audit` 是 `readAudit(stateDir, 20)` 的最近切片，前端只取前 12 条渲染。
- 两条路由只在有 `connection` 服务的 Web profile 下注册；headless / TUI 里 `ctx.inject(['connection'])` 不成立，插件照常跑，只是没有界面。
- 写有两处：撤销与重启。界面**不能**替你 arm——写计划需要上下文，那件事留给模型；「现在重启」按钮只排 timer，不写便条，所以按它之前先让模型把便条写好。
- 状态徽标和工具 `status` 完全同源（都来自 `snapshot()` / `listStates()`），不会出现「界面说挂着、工具说没有」。

## 会话里那条唤醒消息长什么样

唤醒消息本体是一条角色为 `user` 的消息，`source = {kind:'user', plugin:'auto-resume', summary:'重启后自动唤醒'}`。**`kind` 必须是 `user`**：宿主在 `dsh-client-ui-chat/src/client/conversation-nodes/message.ts:93` 按 source.kind 投影节点，凡不是 `kind === 'user'` 的一律归成 `context`，交给宿主固定的 `ContextInjectionRow` 折叠条（`ContextBody`／`NoticeBody` 都没导出、也没有插槽，插件改不动它的样式，带不带 `form:'notice'` 都一样）。只有 `kind:'user'` 才走 `user`/`steering` → `UserMessageBubble` → `conversation.user.text` → 我们注册的 `conversation.user.text.node` 卡片。真实来源留在 `source.plugin='auto-resume'`，正文首行也写着 `[auto-resume]` 并声明不是主人发的。

`client.js` 把它认领成卡片，做法是宿主提供的那套用户文本规则：

```js
ctx.uiConversation.userText.register({ id: 'wake', order: 5, match(text, from) {
  if (from !== 0) return undefined
  const head = ['[auto-resume] dsh 刚刚重启过', '[auto-resume] dsh has just restarted']
    .find(candidate => text.startsWith(candidate))
  return head === undefined ? undefined : { id: 'wake', start: 0, end: text.length, data: { head } }
} })
ctx.slots.inject('conversation.user.text.node', () => ctx.slots.register({
  name: 'conversation.user.text.node', key: 'wake', priority: 100, locale: NS,
}, WakeNotice))
```

### 默认是收起的一条灰胶囊

唤醒消息由宿主画成用户气泡。早先的版本在气泡里又套了一张自绘绿卡（成功色 12% 混色 + 绿边框），于是双层背景叠在一起——那就是主人说的「不好看 + 异常」。

现在照记忆插件（`dsh-server-memory` 的 `MemoryFoldDock`）的做法，把折叠条搬到 `conversation.composer.dock`：

1. dock 组件返回一个 `display:none` 的哨兵；`sentinel.closest('[data-conversation-scroll]')` 拿不到就退回 `document.querySelector`。
2. 用 `props.useChat(s => s)` 读 chat 快照，`chat.nodes` 里筛出以 `[auto-resume] dsh 刚刚重启过` 开头的消息，拿到它的 key。
3. `rowOfKey()` 找宿主那一行：先精确 `[data-chat-flow-key="KEY"]`，再解开 JSON 数组形式的 key，最后按正文前 24 字兜底。
4. 给行打 `data-ar-folded="true"`（`display:none!important`），在它前面 `insertBefore` 一条锚点 `div`。
5. 锚点里是 `<button>`：`rgba(127,127,127,.07)` 底、`rgba(127,127,127,.14)` 边框、`border-radius:999px`、`min-height:40px`、`font-size:12.5px`、18px 循环箭头 mask 图标，`hover` 提到 `.12`。
6. 展开不放出原行，而是把原行 `cloneNode(true)` 进下方的浅灰卡（去掉 `data-ar-folded`、`data-chat-flow-key`、`data-chat-anchor-key`、`data-chat-flow-kind`，并剔掉 `data-chat-call-id` 宿主元素），`max-height:70vh` 可滚动；用 `data-sig` 内容签名防重建。
7. `MutationObserver`（80ms 去抖）+ 1200ms 补一次；`cleanup` 删掉所有锚点与 `data-ar-folded`。

`WakeNotice`（`conversation.user.text.node`，`key='wake'`）只剩兜底：dock 没跑到时渲染一行灰字，没有任何边框和底色，不会再和气泡叠成双层。

两条纪律：

1. **原文一个字都不删**。只把「重启前留下的计划：」「先按这个顺序自查，把结果说给主人听：」这两行标题换成随界面语言变化的标签，正文、清单、收尾全部照排。
2. **只认领唤醒消息**。规则要求 `text` 从第 0 个字符就是 `[auto-resume] dsh …`，普通用户消息、thinking-guard 的提醒条都不会被吞。

## 五个动作

1. **arm（写便条）**：模型调用工具 `auto_resume({ action: 'arm', note, checks })`，把当前会话 id、计划、要自查的项写进自己那个文件。不碰任何服务。
2. **restart（排一次延迟重启）**：`action: 'restart'` 等于 arm + 排 timer，**一次调用搞定，`note` 可省**（省了自动填「重启后先读本会话最后一条消息再接着做」）。unit 名是固定的 `dsh-restart-auto`，`sudo -n systemd-run --on-active=N --unit=dsh-restart-auto --collect /bin/systemctl restart dsh.service`。
   - **全局单例**：排之前先 `systemctl list-units --all '<prefix>*'`，只要有任何 active 的 timer 就返回 `already-scheduled`（带是谁排的、几点到点），不重排——一台机器永远只有一次排着的重启。
   - **默认等空闲**（`restartGuard: 'wait'`）：`probeBusy(ctx)` 探到别的会话在跑轮次（`turnBoundaryOf(session).openTurnStartSeq`）或终端有活（`terminals.hasOwnerActivity`），就写 `<sessionId>.wait.json` 挂一个 `setInterval` 探针，每 `waitPollSeconds` 秒探一次，空了再排；超 `waitMaxMinutes` 分钟审计 `wait-timeout` 放弃。`block` 直接拒，`off` 不管。
   - **冷却**：刚重启过 `minRestartMinutes` 内再排返回 `cooldown`（带剩余秒数），`force: true` 可跳。
   - 成功时把 `{unit, at, seconds, sessionId}` 写进 `<stateDir>/restart.json`（全局一份），并追一条 `audit.log`；页面刷新后倒计时还能接着走。
3. **cancel / disarm（撤）**：`cancel` 只 `systemctl stop dsh-restart-auto.timer` + `reset-failed`、顺手停掉等待、删全局记账，便条留着；任何会话都能撤。`disarm` 除了撤便条，也会连带 cancel。
4. **wake（启动时唤醒）**：插件 `apply` 每进程只跑一次，所以「启动时」天然等价于「重启后」。迁移旧文件 → 扫目录 → 过滤 → 抢锁 → 串行投递。
5. **consume（只消费一次）**：投递成功写 `resumedAt`，下次启动跳过。

## 目录长什么样

```
~/.dsh/auto-resume.d/
├── session-31d4c826-....json      当前会话的便条
├── session-773d4ac1-....json      另一个会话的便条
└── .wake.lock                     唤醒期间才有，结束就删
```

旧版的单文件 `~/.dsh/auto-resume.json` 会在第一次启动时自动搬进目录，并改名成 `.migrated` 留档（不删）。

单张便条：

```json
{
  "sessionId": "session-31d4c826-...",
  "note": "重启后确认 thinking-guard 有没有挂上，然后继续改 fragment 判据",
  "checks": ["看启动日志", "看 dump-config"],
  "armedAt": "2026-11-30T06:34:51.527Z",
  "attempts": 0
}
```

`resumedAt` 一旦写上就跳过；`skipped` 记着为什么没醒（`stale` / `disarmed` / `capacity` / `already-active`）。

## 为什么不用自己拼 preset

早期的想法是自己 `ctx.agents.resume()` 再 `agent.followup()`，难点是要复刻 Web 端的 `agentOptions` + `setup`，写错会拉出一个**没有工具的裸壳**——会话活了但什么也干不了。

后来在 `dsh-schedule/lib/index.js:2117` 找到宿主的做法：

```js
ctx.inject(['sessionController'], (webCtx) => {
  webCtx.effect(() => {
    this.resolveWebAgent = async (sessionId) => {
      const resolved = await webCtx.sessionController.resolveAgent(sessionId)
      if ('error' in resolved) throw resolved.error
      return resolved.agent
    }
  })
})
```

`resolveAgent` 内部走 `ApiSessionAgentController.resolve`（`dsh-api-session-controller/src/agent.ts:151`），自己完成 resume、preset 解析、cwd 还原，还对并发 resume 做了去重。所以插件只需要：

```js
const controller = ctx.get('sessionController')
const resolved = await controller.resolveAgent(state.sessionId)
if (resolved.error !== undefined) throw resolved.error
resolved.agent.followup(wakeMessage(text))
await ctx.sessions.flush(resolved.agent.session)
```

`flush` 不能省——`dsh-schedule` 的 `send()` 里如果 `flush` 不确认，它会把这次投递判成失败（`lib/index.js:1391`）。消息只进了内存队列而没落盘，重启一次就丢了。

## 唤醒消息长什么样

```
[auto-resume] dsh 刚刚重启过，这条消息是插件自动投递的唤醒，不是主人新发的指令。

重启前留下的计划：
把 thinking-guard 的 reminderText 改成按 stats.aborted 分支

先按这个顺序自查，把结果说给主人听：
1. dsh.service 现在是 active 吗（systemctl is-active dsh.service）
2. 你想验证的那个插件/服务是不是真的挂上了（启动日志里有没有 did not activate）
3. 重启前正在跑的那个任务，现在到哪一步了

自查完直接接着干，别再问主人「要我继续吗」。确实查不到的就直说查不到。
```

第一句「不是主人新发的指令」很重要：否则模型会把它当成一个新的用户请求，从头问一遍「你想做什么」。

自带三条默认自查项也是一样的道理——重启后最常犯的错是「以为自己改的东西生效了」，其实服务根本没起来。

## 便条的状态机

```
         arm
          ↓
      ┌────────┐  staleMinutes 超时   ┌─────────┐
      │ fresh  │ ───────────────────→ │ stale   │
      └────────┘                      └─────────┘
          │
          ├─ 超过 maxWake ───────────→ capacity
          ├─ 会话已经活着 ───────────→ already-active
          │ 投递成功
          ↓
      ┌──────────┐
      │ resumed  │  ← 下次启动看到它就跳过
      └──────────┘
```

`shouldResume()` 是纯函数，四个分支各有单测：`no-state` / `already-resumed` / `skipped` / `stale`。

## 失败怎么办

`resolveAgent` 可能返回 `session/not-found`（会话被删了）、`session/writer-held`（另一个写者持有，通常就是主人在同一个会话里打字）。这两种都不抛，包成 `{ ok: false, error }` 往上走，重试 `maxAttempts` 次（默认 2）仍失败就把 `lastError` 写进便条，下次启动还能看到当时为什么没醒。

**绝不在 `apply` 阶段抛异常**——插件启动期抛错会让整条 bundle 挂不上，那才是真麻烦。所以 `readState` 里所有 JSON 解析都包了 try/catch，坏文件当作「没有便条」。

## 便条快过期时，会话里会响一次

便条不是永久的：`staleMinutes`（默认 240 分钟）一过就作废，免得三天后重启把你诈起来。问题是主人常常「打算晚点重启」，一拖就过点。

所以到了有效期的 **70%**（`EXPIRY_WARN_RATIO = 0.7`，默认 168 分钟处），下一次模型思考前会往会话里插一条提示：

```
重启便条还有约 72 分钟过期（写于 2026-11-30T06:34:51.527Z，有效期 240 分钟）。
如果还要靠它在重启后醒来，现在就可以让主人重启；如果不打算重启了，调 auto_resume({ action: 'disarm' }) 撤掉，别留一张会作废的票。
计划原文：验证 auto-resume 是否真的能把自己叫醒……
```

| 规矩 | 为什么 |
|---|---|
| 同一条便条只响一次（按 `armedAt` 认） | 每个 step 都经过 pre-step，重复提醒就是新的噪音 |
| 已唤醒（`resumedAt`）或已撤销（`skipped`）的不响 | 票已经用掉或作废，没必要再提醒 |
| 只对**本会话**那张响 | 别人的便条跟你这个对话无关，想看列表去标签页 |
| 走 `kind:'notice'` 折叠条 | 一行摘要，但那条灰条宿主写死，挂不了卡片 |

## 和 schedule 的分工

| | auto-resume | schedule_create |
|---|---|---|
| 触发 | 进程启动一次 | rrule 周期 |
| 用途 | 重启后续上 | 定时提醒/巡检 |
| 成本 | 零常驻开销 | 每次投递要建任务 |
| 粒度 | 每个会话一张便条 | 每条计划一个任务 |

要周期性检查就用 `schedule_create`；只是「重启后别忘了」，用这个。

## 参数

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `stateDir` | `~/.dsh/auto-resume.d` | 便条目录 |
| `delaySeconds` | `30` | 重启后等多久唤醒第一张 |
| `wakeGapSeconds` | `10` | 两张之间的间隔 |
| `maxWake` | `3` | 单次启动最多唤醒几张 |
| `staleMinutes` | `240` | 便条有效期 |
| `maxAttempts` | `2` | 单张唤醒重试次数 |
| `retryDelayMs` | `15000` | 重试间隔 |
| `lockMinutes` | `10` | 唤醒锁过期时间 |
| `allowScheduleRestart` | `true` | 允许插件排延迟重启 |
| `restartDelaySeconds` | `45` | 排重启时等多少秒真正执行（反悔窗口） |
| `restartUnitPrefix` | `dsh-restart-auto` | transient unit 前缀 |
| `restartCommand` | 空 | 自定义重启命令，可用 `{seconds}` `{unit}` `{service}` |
| `serviceUnit` | `dsh.service` | 要重启的 systemd 单元 |
| `restartGuard` | `wait` | 有会话在忙时：`wait` 等空闲 / `block` 直接拒 / `off` 不管 |
| `waitPollSeconds` | `10` | 等待时多久探一次空闲 |
| `waitMaxMinutes` | `60` | 最多等多久，超时放弃 |
| `minRestartMinutes` | `5` | 两次重启之间的冷却 |
| `auditLog` | `true` | 排/撤/超时写 `audit.log`（JSONL） |
| `interceptRestart` | `true` | 硬拦绕过插件的直接重启命令（`ctx.tools.guard`） |
| `rearmAfterWake` | `true` | 唤醒后自动续条，下次重启仍会叫醒 |
| `maxWakePerNote` | `5` | 单张便条最多唤醒次数 |

## 为什么别的会话「不会忘记」

光在 `systemPrompt.section` 里写「重启前请调用 auto_resume」是不够的——模型完全可以自己敲 `systemctl restart dsh.service`，把便条、忙闲探测、取消窗口全部绕过去。所以 0.7.1 加了一道硬门：`ctx.tools.guard(execution => …)` 在**任何工具执行前**检查参数里的命令行，命中 `systemctl (… )?restart dsh[.service]`、`systemctl kill dsh`、`service dsh restart`、`systemd-run … dsh.service`、`systemd-run … dsh-restart-` 就返回 `{reason}` 拒绝，理由原样交给模型。模型看到「这条命令在绕过重启续航插件」后，下一次就会走 `auto_resume({ action: 'restart' })`。插件自己排重启用 `execFile`，不经过工具层，所以不受影响；关掉用 `interceptRestart: false`。

## 边界

- 只对 Web profile 有效。headless / CLI 下没有 `sessionController`，`deliverWake` 返回 `ok: false`，不抛。
- **重启要主人点头才排**。`arm` 不碰服务；`restart` 才排 timer，且默认留 45 秒反悔窗口，`cancel` 随时撤。`sudo -n` 过不去就退回「便条已写好，主人手动重启」。
- 已经在跑的会话**默认会被等**（`restartGuard: 'wait'`）：挂等待而不是硬重启，等它们收尾再排，超时就放弃。要立刻重启得主人明说，才用 `force: true`。
- 一张便条只对应一个会话；同一会话重复 arm 覆盖自己那张。
- 不做「叫醒后自动继续跑多轮」，只投递一条消息，剩下的交给模型自己。
- 超过 `maxWake` 的便条不会丢，只是这一轮不醒；它们保持 `fresh`，下一次启动还会被扫到。

## 测试

```bash
npm test               # client 静态自检 + 65 条流程测试 + 9 条纯函数单测
npm run smoke          # 假 ctx 端到端
```

并发相关的用例是真实跑出来的，不是断言出来的：容量上限那条断言 `woken` 严格等于 `['s0','s1','s2']`，锁那条断言 `called === 0`。

## 怎么保证每个会话都记得用

工具注册进去只是「能看见」，不等于「会想起」。这里做了三层：

| 层 | 落点 | 对谁生效 | 生效时机 |
|---|---|---|---|
| 常驻规矩 | `~/.dsh/AGENTS.md` §2 的一条准则 | 所有会话、每轮 | 存盘即热加载 |
| 系统提示段 | `systemPrompt.section({ name:'auto-resume-policy', order:700 })` | 所有会话、每轮 | 插件重启后 |
| 工具自述 | `auto_resume` 的 `description` | 模型读工具表时 | 插件重启后 |

系统提示段的内容（节选）：

> 只要本轮打算做「重启 dsh / 更新 dsh / 重载 profile / restart dsh.service」，先调 `auto_resume({ action:'arm', ... })` 写便条。
> 主人明确说要重启时，直接 `action:'restart'`（一条消息连 timer 排好），排之前说清几秒后重启、会掐断哪几个会话。
> 不要凭空 arm。本轮没有重启需求就不写便条。
> 收到唤醒消息时：那不是主人新发的指令，是重启前的你留下的便条。先按 checks 自查，再接着 note 做，做完 `disarm`。

为什么三层都要：AGENTS.md 是每轮全量注入的，最不容易被忽略；系统提示段跟着插件走，换机器/换 profile 时跟着 `package.json` 一起搬家；工具描述则是模型在挑选工具那一刻能看到的最后一道提醒。
