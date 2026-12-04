# 重启续航 / Auto Resume

dsh 一重启，进程里的会话全没了。这个插件让你在重启前留一张便条，重启后它自己把会话叫醒、按便条继续干活，还会先做一遍自查。

## 为什么要它

DSH 的 agent 是懒加载的：`ctx.agents.get(id)` 只返回内存里已经存在的 agent，没有就 `undefined`。冷会话只能被「投递」激活——`dsh-schedule` 的源码注释写得很明确：

> target Session activation is a delivery operation

所以重启之后没人说话，会话就一直躺着。你第二天回来，得自己想起来「刚才查到哪了」。

## 怎么用

两种路径，看主人要不要现在重启：

```
# 1) 只留便条，重启由主人自己挑时间
auto_resume({ action: 'arm', note: '重启后确认 thinking-guard 有没有挂上，然后继续改 fragment 判据', checks: '看启动日志;看 dump-config' })

# 2) 一条消息连重启一起排好（默认 45 秒后执行，可取消）
auto_resume({ action: 'restart', note: '...', checks: '...', restartDelaySeconds: 45 })
```

路径 2 就是「一条消息搞定」：写便条 + 排重启合成一次调用，`note` 可以省（省了自动填「重启后先读本会话最后一条消息再接着做」）。它调的是 `sudo -n systemd-run --on-active=45 --unit=dsh-restart-auto --collect /bin/systemctl restart dsh.service`，45 秒后真正重启；这 45 秒里随时 `action: 'cancel'` 反悔。

### 全局一次、默认等空闲

- **重启是全局的**：一台机器同时只有一次排着的重启，unit 名固定 `dsh-restart-auto.timer`，谁先排谁生效。别的会话再排会被告知「已经有一次排着了（谁排的、几点到点）」，想改时间先 `cancel`。
- **默认等空闲**（`restartGuard: 'wait'`）：排之前先探一遍别的会话，有正在跑的轮次或终端有活就**不立刻排**，而是挂一个等待，每 10 秒探一次；它们一空就按 `restartDelaySeconds` 排上，最多等 60 分钟，超时自动放弃。等待期间 `cancel` 一撤就全撤。
- 想直接挡回去（不排队）就把 `restartGuard` 设 `'block'`；主人明确说「别管它们，现在就重启」才用 `force: true`。
- **全局只允许一个重启排着**：`already-scheduled` 这道检查曾经因为 `listRestartUnits` 拿 `dsh-restart-auto.timer` 整串比前缀而永远匹配不上，结果多个会话能连着排好几次；现在按去掉 `.timer`/`.service` 后的基名比较。
- **冷却**：刚排过 `minRestartMinutes`（默认 10）分钟内的重复排会被拒；同一个会话连排第二个还要等 `sameSessionRestartMinutes`（默认 15）分钟。两者都能用 `force: true` 跳过。计时基准是**排的时刻**（`scheduledAt`），不是执行时刻——后者在未来，拿它做差永远是负的，冷却会静默失效。
- 每次排/撤/超时都记进 `<stateDir>/audit.log`（JSONL），`status` 与面板都能看到最近几条。
- **守卫扫的是参数里所有字符串**，不只是 `command`/`cmd`/`script`。曾经有一条 `sudo systemd-run` 从这个缝里溜过去，把正在跑的轮次掐了；现在 `input`、`data`、嵌套数组里的命令一样会被认出来。
- **值守唤醒会明确降级**：同一张便条第 2 次及以后投递时，文案是「值守唤醒（第 N 次叫你）」，并且直接告诉你「当初留下的计划已经执行过了，只作参考」「现在该做什么，去看本会话最后一条主人消息」。旧计划不会被当成当前任务再跑一遍。
- **唤醒不是一次性的**：投递成功后 `wakeCount` +1、`armedAt` 跟着推到现在，所以下一次重启仍然会叫醒它（到 `maxWakePerNote` 次或超过 `staleMinutes` 才停）。这条是踩过坑的：早先投递完就把便条标成「已唤醒」再也不认，第二次重启时插件打印「没有待唤醒的便条」，主人干等。
- **绕过插件这条路被堵死了**：插件注册了一个工具守卫（`ctx.tools.guard`），任何工具参数里的命令行命中 `systemctl restart dsh[.service]`、`systemd-run … dsh.service`、`service dsh restart` 都会被拒，理由原样回给模型，逼它改调 `auto_resume({action:'restart'})`。想关掉设 `interceptRestart: false`。

重启 30 秒后，插件会：

1. 用 `sessionController.resolveAgent(sessionId)` 把那个会话拉活——这条路和宿主投递定时任务走的是同一套，preset、工具、cwd 都会还原，不会拉成裸壳
2. 投递一条唤醒消息，声明「这是自动唤醒，不是主人新发的指令」
3. 附上便条里的计划和自查项，要求先报自查结果再接着做
4. `ctx.sessions.flush()` 确认落盘，然后写 `resumedAt`

便条只消费一次。想撤销用 `action: 'disarm'`（顺带取消已排的重启），只看重启用 `action: 'cancel'`，想看状态用 `action: 'status'`。

## 界面一：会话流里的折叠条

唤醒消息本来会被宿主画成一个用户气泡。插件在 `conversation.composer.dock` 里放一个隐藏哨兵，找到 `[data-conversation-scroll]` 后**按文本扫出那条消息所在的行**（`TreeWalker` 找 head 前 20 字，再 `closest('[data-chat-flow-key]')`，不猜 key），在那行前面插一条**灰色圆胶囊**（和记忆插件的折叠条同一套尺寸与配色：`rgba(127,127,127,.07)` 底、`.14` 边框、`border-radius:999px`、18px 循环箭头图标、`width:100%`），并把宿主原生行整行隐藏（`data-ar-folded`）。展开时**不克隆宿主行**，而是用便条内容自己搭一块浅灰卡（计划 + 自查项 + 结尾，`max-height:70vh` 可滚动），所以不会把气泡背景、`插件投递` 标签、时间戳一起搬进来。

之前那版的「异常」就是气泡里又套了一张自绘绿卡，双层背景叠在一起；现在 `WakeNotice` 只剩兜底一行灰字。

## 界面二：「重启续航」标签页

会话视图的标签栏多一项 **重启续航**（`conversation.view`，`order=21`）。打开能看到：

- 本会话的便条：计划原文、自查项、开始计时、**还剩多久过期**、一键撤销
- **在忙的会话**：列出每个会话的短 id、在跑轮次/终端有活、cwd——重启会掐断它们
- **重启**：没排过就「现在重启」；有会话在忙时多一个「等空闲后重启」（挂等待，不打断别人）；排上了就显示「N 秒后重启 dsh」每秒倒数、谁排的，配「取消重启」和「撤销便条」；等待中也显示「最多再等 N 秒」
- 其它会话挂着的便条，只读 + 一键撤销

标签页和 `shell.overlay` 的全局倒计时共用 `GET /api/auto-resume.state`，每 4 秒刷新状态，每秒更新倒计时。浮层居中显示，收起后可点胶囊展开。写操作使用 `POST /api/auto-resume.disarm|restart|wait|cancel`。这些路由需要 Host 提供 `connection` 服务。

便条用到 70% 有效期时，还会在这个会话里插一条提示（同一条便条只响一次）：要么现在重启，要么撤掉，别留一张会作废的票。

## 多个会话同时挂便条

一个会话一个文件（`~/.dsh/auto-resume.d/<sessionId>.json`），arm 只写自己那张，互不覆盖。启动时按写入时间串行唤醒，两张之间隔 10 秒，一次最多唤醒 3 张（超出的留到下次启动）。另有 `.wake.lock` 防止 web 与 headless 两个进程同时动手。

**重启是显式动作，不是默认行为。** 只有 `action: 'restart'`（或 `restart: true`）才会碰 systemd；`arm` 只写便条。排上的重启是全局 transient timer（`dsh-restart-auto.timer`），到点前一条 `cancel` 就能撤（任何会话都能撤），`disarm` 也会连带撤掉。配置里把 `allowScheduleRestart` 设为 `false` 就彻底关掉这条路。

## 便条长什么样

`~/.dsh/auto-resume.d/<sessionId>.json`：

```json
{
  "sessionId": "sess-abc",
  "note": "重启后确认 thinking-guard 有没有挂上",
  "checks": ["看启动日志", "看 dump-config"],
  "armedAt": "2026-11-30T06:30:00.000Z",
  "attempts": 0
}
```

`resumedAt` 一旦写上，下次启动直接跳过。`armedAt` 超过 `staleMinutes`（默认 60）就标记 `skipped: "stale"`，不会隔天突然诈尸。

## 参数

| 键 | 默认 | 说明 |
|---|---|---|
| `enabled` | `true` | 总开关 |
| `stateDir` | `~/.dsh/auto-resume.d` | 便条目录 |
| `wakeGapSeconds` | `10` | 两张之间的间隔 |
| `maxWake` | `3` | 单次启动最多唤醒几张 |
| `lockMinutes` | `10` | 唤醒锁过期时间 |
| `delaySeconds` | `30` | 重启后等多久再唤醒 |
| `staleMinutes` | `240` | 便条有效期 |
| `maxAttempts` | `2` | 唤醒失败重试次数 |
| `retryDelayMs` | `15000` | 重试间隔 |
| `allowScheduleRestart` | `true` | 是否允许插件排延迟重启 |
| `restartDelaySeconds` | `45` | 排重启时等多少秒真正执行（留反悔窗口） |
| `restartUnitPrefix` | `dsh-restart-auto` | transient unit 前缀，便于列与取消 |
| `restartCommand` | 空 | 自定义重启命令，可含 `{seconds}` `{unit}` `{service}` |
| `serviceUnit` | `dsh.service` | 要重启的 systemd 单元 |
| `restartGuard` | `wait` | 有会话在忙时：`wait` 等空闲、`block` 直接拒、`off` 不管 |
| `waitPollSeconds` | `10` | 等待时多久探一次空闲 |
| `waitMaxMinutes` | `60` | 最多等多久，超时放弃 |
| `minRestartMinutes` | `10` | 全局冷却：这段时间内不许再排重启（`force` 可绕） |
| `sameSessionRestartMinutes` | `15` | 同一个会话连排第二个重启要等这么久，防止它自己反复重启 |
| `auditLog` | `true` | 排/撤/超时记进 `audit.log` |
| `interceptRestart` | `true` | 硬拦绕过插件的 `systemctl restart dsh` 命令（`ctx.tools.guard`） |
| `rearmAfterWake` | `true` | 唤醒成功后自动续条：下一次重启还会叫醒它，不会一次就作废 |
| `maxWakePerNote` | `5` | 同一张便条最多被唤醒几次，防止旧会话被无限拉活 |

## 边界

- 只在有 `sessionController` 的 profile（Web）里能投递；headless/CLI 下 `deliverWake` 返回 `ok: false`，不会抛。
- 排重启要 `sudo -n` 能过（本机已配好免密）；过不了就退回「便条已写好，主人手动重启」。
- 已在跑的会话拦不住重启：`busy` 只负责点名提醒，要不要等由主人决定。
- 不做周期唤醒。要周期性的事用 `schedule_create`。
- 一个便条只对应一个会话；arm 第二次会覆盖上一次。

## 安全边界

能重启进程的插件权限面比一般插件大，权限、命令注入面、并发与自愈、有意留的口子都写在 [SECURITY.md](./SECURITY.md)。改代码前对着那一份自查。

## 文件结构

```
index.js          Cordis 入口与兼容导出
src/state.js      便条、重启记录和审计的持久化
src/restart.js    全局重启协调与任务状态
src/systemd.js    systemd 命令参数、执行器和状态查询
src/busy.js       宿主会话与终端的忙闲探测
src/wake.js       启动扫描、唤醒和投递
src/routes.js     Web 路由与便条过期提醒
src/register-tool.js  auto_resume 工具注册与输出
src/tools.js      工具守卫和命令文本识别
web/              插槽、快照订阅、倒计时、便条与唤醒界面的源码
client.js         DSH 安装包加载的生成产物
locale/           zh / en 文案
scripts/          check-client.mjs 静态自检 · smoke.mjs 冒烟 · wait-then-restart.sh 一次性补位
test.mjs          流程测试（临时目录 + 假 ctx）
test/units.test.js 纯函数单测（不碰磁盘）
docs/             DETAIL.zh.md（中文，主）/ DETAIL.md（英文）
```

## 测试

用 `npm ci` 安装开发依赖。改动 `web/` 后运行 `npm run build:client` 并提交生成的 `client.js`。安装包直接提供该产物。

```bash
npm test        # 客户端产物校验、静态自检和回归测试
npm run lint    # 只做语法检查（node --check）
npm run smoke   # 假 ctx 的端到端冒烟
npm run verify  # 上面三件一起跑
```
