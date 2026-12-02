# Changelog

## 0.8.6 — 2026-12-02

### 修复

- 「重启续航」标签页里能看见对话页的东西（例如分栏的拖拽条）：宿主 `viewArea` 本身没有背景色，我们的视图根节点也是透明的，于是下层内容透了上来。视图根加 `background: var(--dsw-alias-bg-layer-1)` + `position: relative; z-index: 1`，自己铺一层底。

## 0.8.5 — 2026-12-02

### 修复

- 卡片上点了「取消重启」，标签页那边还挂着倒计时，得再取消一次：卡片是原生 DOM，`pending`（排上后本地先起表的那条）原来只存在标签页组件的 state 里，卡片取消时清不到它，`liveTimer` 就继续拿它兜底。改成 `snapshotHub.pending` 一份数据两边共用，卡片取消时一并清掉。

### 界面

- 卡片视觉重做：底部渐变 + 1px 内描边、更沉的投影；标题加一个发光小圆点、字距放宽；倒计时数字 34 → 38px 并带一点白光；「取消重启 / 收起」从纯文字改成描边胶囊按钮，鼠标移上去有底色反馈。高度 112 → 124。

## 0.8.4 — 2026-12-02

### 修复

- 手动点「重启 dsh」被 10 分钟冷却拦下（报 `失败：cooldown`）：冷却本来是防会话之间互相把 dsh 反复重启的，主人亲手点的这一下不该被它拦住。请求体加 `manual: true`，自动排程仍然走冷却与同会话限流，忙会话的 `block`/`wait` 守卫照旧生效。
- 日志时间看不清是哪个时区：`audit.log` 的 `ts` 原来是 `toISOString()` 的 UTC（末尾 `Z`），比本地时间差 8 小时，对日志时容易错位。新增 `localIso()` 统一写带偏移的本地时间（`2026-12-02T11:05:00.123+08:00`），`at` / `scheduledAt` 一并改过来，`Date.parse` 仍然可解析。

### 测试

- 新增「手动点击排重启：冷却拦不住，但自动路径照样被拦」与「localIso：带时区偏移，且能被 Date.parse 解析回来」，共 83 条。

## 0.8.3 — 2026-12-02

### 修复

- 手动点「重启 dsh」报 `activeRunner is not defined`：`src/routes.js` 拆分时漏 import `activeRunner`，`cancel` / `restart` / `wait` 三条路由一调就 500。补上导入，并新增路由层用例（直接调用注册出来的 handler，撞到未定义标识符当场抛错）。
- 卡片「取消」点了没反应：根因同上，路由 500 被前端当普通失败静默吞掉。现在按钮点下即禁用防连点，失败时文案改成「取消失败」，成功后立刻 `snapshotHub.refresh()` 收回卡片。
- 别的会话排了重启、卡片却不出现：`pulseUnit` 原先把**单元名**当身份，而单元名永远是 `dsh-restart-auto.timer`，「收起」过一次就把以后每一轮重启的卡片全静音。改用 `at` 当身份，新一轮自然解除。
- 窗口缩放后卡片偏位：补 `resize` 监听，缩放时解除 `pulseLocked` 重新量一次内容区。
- 卡片背景只裹住文字一小块：原生 DOM 里给 CSS 赋**数字**是无效的（React 才会自动补 `px`），`width: 300` / `height: 112` / `borderRadius: 14` 全被浏览器丢弃，而绿框靠 SVG 的 `setAttribute` 仍是完整 300×112，看起来像卡片被一块深色挡了一半。新增 `applyStyle()` 统一把数字补成 `px`（`opacity` / `zIndex` / `lineHeight` / `fontWeight` 等无单位属性除外）。

### 测试

- 新增 `test/routes.test.js`（3 条）与 `test/pulse.dom.test.js`（1 条）。后者用最小 DOM stub 真驱动一遍原生卡片：加载 bundle → 执行 `apply` → 取到 `RestartPulse` → 喂「别的会话排了重启」的快照 → 断言卡片被 append 到 `document.body`、居中到内容区、描边有剩余量。现在共 81 条。

## 0.8.2 — 2026-12-01

### 新增

- 会话头部常驻倒计时：一旦排了重启，就在会话流顶部浮一张卡片（大号倒计时 + 进度条 + 取消 / 收起），任何会话都看得见，不用切到「重启续航」标签页；收起后缩成顶部工具位的胶囊，继续走秒。卡片按**会话内容区**（右侧会话栏）居中、贴 header 底边，不是按窗口中心；侧栏折叠或窗口缩放时会重新量。
- 卡片压在最上层：浮层改成插件自己 `document.createElement`、挂到 `document.body` 的原生单例，`z-index` 给到 `2147483000`。此前用 `react-dom` 的 `createPortal`，但宿主只给 client 插件暴露 `react`、没暴露 `react-dom`，`createPortal` 一直是 `undefined`、静默退回原位渲染——卡片仍挂在 header 工具位里，被宿主的层叠上下文和祖先 `transform` 困住，既会被会话消息盖住，切会话时位置也跟着跳。
- 全局快照轮询：标签页与卡片共用一条 4 秒轮询，多个插槽实例不再各开一份请求。
- 卡片进度改成沿边流光：换成 SVG `<rect>` 描边环（`stroke-dasharray` 铺满周长、`stroke-dashoffset` 表示剩余比例），色相从绿 `140°` 随剩余时间收敛到红 `0°`。
- 流光走连续但不卡：JS 每秒只改一次 `stroke-dashoffset`，靠 CSS `transition: 1s linear` 补成连续推进。上一版用 100ms 重绘带 `blur(7px)` + mask 的 `conic-gradient`，每帧都要重新光栅化两层模糊，页面明显卡顿——这条路径已删掉。
- 倒计时居中：卡片内容改 `alignItems: center`，标题与数字 `textAlign: center`；底部不再显示「剩余 X」那行小字，只留取消/收起。卡片尺寸固定为 300×112，描边周长按 `2(w+h) - 8r + 2πr` 算。
- 切换会话时卡片不再跳位置：根因是 `createPortal` 从没生效、卡片仍在 header 内联位置；现在卡片是挂在 `document.body` 的原生单例，`position: fixed` 相对视口，位置与当前会话的 DOM 无关；测量也改成按会话内容区矩形、并缓存在模块级 `lastPulseBox`，`pulseLocked` 量准一次就锁住，只有窗口 `resize` 才重测（不再用 `ResizeObserver`，它会被每次 DOM 变化触发，等于把锁重新打开）。

### 修复

- 便条改一次性：唤醒成功后写 `skipped: 'resumed'`，并把文件挪进 `~/.dsh/auto-resume.d/done/`。此前 `rearmAfterWake` 默认开、最多续 5 次，已经聊完的会话会在每次重启时被 `resolveAgent` 重新拉回内存，看着像「异常激活已经结束的会话」。
- 新增回归用例「一次性便条：唤醒后挪进 done/，下一次启动不再认领」。

## 0.8.1 — 2026-12-01

### 修复

- 倒计时：空闲态按钮原先写死「45 秒后重启 dsh」，那个 45 是延迟常量、永远不动，看着像倒计时却不是。现在按钮只写「重启 dsh」，倒计时只在本机真的排了这一轮之后出现。
- 点完立刻走：排上之后拿返回值 `{ok, at, unit, seconds}` 就地起表，不再等最长 4 秒的轮询空窗；`at` 到点或点「取消」自动清掉。
- 判定兜底：systemd 一时没把 timer 列进 `list-units` 时，退回 `restart.json` 的记账继续倒数——只要 `at` 还没到，就是还没执行。
- 冷却：`restart.json` 被 cancel 清掉后冷却形同失效，两个会话能在三分钟内连排两次重启（实见于 11:50 / 11:53）。现在冷却同时读只追加的 `audit.log`，新增回归用例「记账被 cancel 清掉后，审计仍能拦住连排」。
- 忙碌判定：`probeBusy` 把子代理也当成独立会话，一个会话带几个子代理就会显示「有 N 个会话正在忙」，而真正在跑的其实只有一个。现在按 `session.meta.origin === 'subagent'` 或 `meta.parentSession` 跳过子代理，并把跳过的数量记在 `skippedSubagents` 里；守卫详情的后缀会写明「其中 N 个是子代理已排除」。

## 0.8.0 — 2026-12-01

### 界面（「重启续航」标签页）

- 重排成「越往上越该先看」：顶部一张状态卡承担焦点——排了重启就是 42px 大号倒计时 + 进度条 + 是谁排的；本会话在等空闲就显示等待倒计时；都没有才显示「当前没有排着的重启」和主按钮「N 秒后重启 dsh」。
- 新增一行 `上次重启 10:56:00 · 已运行 12m`，回答「这次是什么时候起的」。
- 正在忙 / 其它会话便条 / 最近记录改为默认折叠的三个区，主信息不再被列表淹没。
- state 接口补齐 `bootAt`、`uptimeSeconds`，并把 `busy` / `waits` / `audit` 一起返回，界面不再需要二次拼装。

### 代码结构

- 单文件 `index.js`（2085 行）按职责拆成 `src/state.js`、`src/restart.js`、`src/routes.js`、`src/tools.js`；`index.js` 只剩入口、启动唤醒与工具定义，并从 `src/` 原样 re-export，**导出面 55 个名字一个不少**，`test.mjs` 不用改。
- `smoke.mjs`、`wait-then-restart.sh` 移入 `scripts/`；新增 `scripts/check-client.mjs`（字典 key、样式引用、文案占位符三件事的静态自检）。

### 修复

- `toPlain()` 遇到循环引用会一路递归到栈溢出（实测是卡住不返回，不是抛错）。现在用 `WeakSet` 挡环，环上的键直接丢掉；`getter` 抛错也收进 catch，整块丢弃而不是把异常带出去。
- 拆模块后 `apply` 里读的 `activeRunner` 成了未定义（`ReferenceError: activeRunner is not defined`），改为 `export let activeRunner` + ESM live binding 读取。

### 测试

- 新增 9 条纯函数单测（`test/units.test.js`）：`toPlain` 的环 / getter / BigInt、`firstVerb` 的前缀跳过、`clampSeconds` 的边界、`ageSince` 的非法与未来时间。
- `npm test` 现在先跑 client 静态自检，再跑 65 条流程测试 + 9 条单测；另加 `npm run lint`（语法检查）、`npm run smoke`（假 ctx 端到端）、`npm run verify`（三件一起）。
