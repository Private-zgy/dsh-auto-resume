# Changelog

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
