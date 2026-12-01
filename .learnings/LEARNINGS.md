# Learnings

Corrections, insights, and knowledge gaps captured during development.

**Categories**: correction | insight | knowledge_gap | best_practice

---

## [LRN-20261201-001] correction

**Logged**: 2026-12-01
**Priority**: medium
**Status**: resolved
**Area**: frontend

### Summary
用跨块正则批量删 `styles` 对象里的样式时会误伤相邻定义，单行定义的块匹配不上终止符。

### Details
删除 `client.js` 里不再使用的样式时用了 `\n      list: \{.*?\n      \},`。`list` 本身是单行定义（`list: { ... },`），不含 `\n      },` 终止符，于是非贪婪匹配一路吃到后面第一个多行块的结尾，连带删掉了 `rowHead`、`restartBox`、`restartTitle`、`notice`、`hero` 五块。症状不是语法错，而是运行时 `styles.hero` 为 `undefined`——React 会静默忽略，页面只是"少了样式"。

### Suggested Action
删 JS 对象字面量里的成员一律逐块 `edit`（带完整原文），或用 AST 工具；改完必须跑"定义集合 vs 引用集合"的差集校验，而不是只看 `node --check`。

### Metadata
- Source: conversation
- Pattern-Key: simplify.dead_code
- Recurrence-Count: 1
- First-Seen: 2026-12-01
- Last-Seen: 2026-12-01

### Maintenance
- Claim: 批量改写结构化源码（对象字面量、样式表）时，正则整块替换会跨块误伤，必须逐块编辑并做集合级校验
- Scope: 任何手写 JS/TS 源码的批量清理，尤其单行与多行混排的对象
- Authority: 本次 client.js 事故实测
- Decay: reality / durable
- Revalidate: 再次做批量源码清理前复查；若引入 AST 工具则可收窄该结论
- Validation: verified — 2026-12-01 误删五块，补回后 `/tmp/check-client.mjs` 校验 40 定义 / 40 引用全对齐
- Disposition: retain
- Guidance: `.learnings/LEARNINGS.md`（本条）；可提升到项目 AGENTS 规则的"改样式前先跑差集校验"

---

## [LRN-20261201-002] insight

**Logged**: 2026-12-01
**Priority**: high
**Status**: pending
**Area**: infra

### Summary
本机 dsh 的 client 插件改动必须重启 `dsh.service` 才生效，没有常驻 HMR 通道。

### Details
`client.js` 由宿主在启动时打包进内存，`~/.dsh/cache` 下没有构建产物。只有 `pnpm run dev:web` 在跑时 client-plugin 才会热重载；本机 `ps aux` 无 vite/dev:web 进程。验证新代码是否已加载的最快办法：比较源文件 `mtime` 与 `systemctl show dsh.service -p ActiveEnterTimestamp`——源文件早于进程启动即说明新代码已进包。

### Suggested Action
改完 client 侧代码后，先自查"有没有 dev:web 在跑"，没有就明确告知主人需要重启；重启前按规矩写 auto_resume 便条。

### Metadata
- Source: conversation
- Pattern-Key: config.missing-env
- Recurrence-Count: 1
- First-Seen: 2026-12-01
- Last-Seen: 2026-12-01

### Maintenance
- Claim: 本机 dsh 的 web client 插件无热重载，改动需重启服务；mtime 对比可判定是否已加载
- Scope: 本机 `/mnt/data/apps/DSH/*` 下的 client.js 插件（平台 web）
- Authority: `~/.dsh/profiles/web` 加载链 + `ps aux` 无 dev server + 重启前后实测
- Decay: dependency / medium
- Revalidate: dsh 升级或开始常跑 `dev:web` 时重测
- Validation: verified — 2026-12-01 重启后日志无模块错误，页面加载新 bundle
- Disposition: retain
- Guidance: 已同步进 `~/.dsh/AGENTS.md` 的重启规矩

---

## [LRN-20261201-003] best_practice

**Logged**: 2026-12-01
**Priority**: medium
**Status**: promoted
**Area**: infra

### Summary
link 型 dsh 插件迁移到新目录的安全顺序。

### Details
顺序：`rsync -a --exclude node_modules` → 逐文件 sha256 比对 → 改 profile `package.json` 的 `link:` 路径 → 同步 `pnpm-lock.yaml` 与 `node_modules/.pnpm/lock.yaml` 的 specifier/version → 重指 `node_modules/@local/<name>` 软链 → 新工作区建 `.dsh-meow` 软链 → `node --test` → 重启验证 → 确认无进程持有旧路径后再删旧目录。

### Suggested Action
沿用该顺序；删旧目录前必须查 `/proc/<pid>/fd` 与 `/proc/<pid>/maps`，因为运行中的进程可能按旧绝对路径懒加载 `client.js`。

### Metadata
- Source: conversation
- Pattern-Key: config.invalid-json
- Recurrence-Count: 1
- First-Seen: 2026-12-01
- Last-Seen: 2026-12-01

### Maintenance
- Claim: link 型插件迁移需同步四处锁文件与软链，删旧路径前先查进程句柄
- Scope: 本机 dsh profile（pnpm workspace + link: 依赖）
- Authority: 2026-12-01 迁移实测（65 测试全过、重启后解析落到新路径）
- Decay: dependency / slow
- Revalidate: pnpm 或 dsh 插件加载方式变更时
- Validation: verified — `require.resolve('@local/auto-resume/package.json')` 落在新目录
- Disposition: retain
- Guidance: 已写入 meow lesson `mx43p4r1-c5e30d8e5ae44d8bb47c48d0`

---

## [LRN-20261201-004] insight

**Logged**: 2026-12-01
**Priority**: high
**Status**: resolved
**Area**: backend

### Summary
把单文件 ESM 模块拆成 `src/` 子模块时，只有「原样 re-export 全部导出名」这一条能保住调用方；拆完必须过三关：模块级 `let`、工具函数依赖的 node 内置 import、注释被误判成引用。

### Details
`index.js`（2085 行）按职责切成 state / restart / routes / tools 后，`test.mjs` 一行没改就应当能跑。实际踩到四个坑：
1. 自动生成的 `import { existsSync } from 'node:fs'` 与 HEAD 段自带的那行重复 → `SyntaxError: Identifier 'existsSync' has already been declared`。
2. 子模块把注释里出现的词（`inject`、`name`）当成真实引用，生成 `from './index.js'`，造成反向环。
3. `restart.js` 用了 `execFileAsync` 却没 import `promisify` / `execFile`（原文件里它们在同文件顶部，切走后没人补）。
4. `apply` 里读的 `activeRunner` 是 restart.js 的模块级 `let`，拆走后成了未定义（`ReferenceError: activeRunner is not defined`，`index.js:460`、`index.js:573`）。

### Suggested Action
拆完按这个顺序验：① `grep "from './index.js'" src/` 必须为空（有就是反向依赖，全是注释误判）；② 逐个子模块跑 `node --check`；③ 写脚本对比「原导出名集合」与「新 index.js 实际导出集合」，差集必须为空；④ 直接 `import('./index.js')` 打印 `Object.keys(m).length`，再跑完整测试。模块级 `let` 要么 `export let`（ESM live binding 能读到最新值），要么在 index 里留一个 getter 函数。

### Metadata
- Source: conversation
- Pattern-Key: refactor.split_module
- Recurrence-Count: 1
- First-Seen: 2026-12-01
- Last-Seen: 2026-12-01

### Maintenance
- Claim: 单文件模块拆分的安全边界是「导出面不变」，任何一次拆分都必须做导出集合差集校验，并单独检查模块级可变状态与内置模块 import
- Scope: ESM 单文件模块按职责拆分，尤其带测试套件且测试直接 import 顶层文件的仓库
- Authority: 本次 index.js → src/ 拆分实测（65 条测试全绿后确认）
- Decay: reality / durable
- Revalidate: 下次拆分前复查；若改用 AST 拆分工具（不靠行区间）可放宽注释误判那条
- Validation: verified — 拆分后 65/65 通过，`import('./index.js')` 导出 56 个（原 55 + 内部 `sleep`）
- Disposition: retain
- Guidance: 可直接提升为项目规则「拆模块后先跑导出差集，再跑测试」

---

## [LRN-20261201-005] correction

**Logged**: 2026-12-01
**Priority**: high
**Status**: resolved
**Area**: backend

### Summary
`toPlain()` 的 fallback 分支对带环对象会无限递归——`JSON.stringify` 抛错后它又对 `Object.entries` 递归，环上没有任何终止条件；实测表现为**卡住不返回**（不是抛 RangeError）。

### Details
原实现：
```js
try { return JSON.parse(JSON.stringify(value)) }
catch {
  if (Array.isArray(value)) return value.map(item => toPlain(item)).filter(...)
  if (typeof value === 'object') { for (const [key, item] of Object.entries(value)) ... }
}
```
`ctx`、`agent` 这类对象几乎都带环。`node -e` 喂 `const a = {x:1}; a.self = a` 后进程 15 秒超时被杀（exit 124），不报错、不退出——排查时很容易误判成「插件挂了」。

### Suggested Action
递归 fallback 里带 `WeakSet` 记录已访问对象，重复出现就返回 `undefined`；`Object.entries` 和 getter 都要包 `try/catch`（getter 抛错会在 entries 阶段把异常带出去）。补一条回归测试：环对象洗出来是 `{x:1,name:'n'}`，不挂死。

### Metadata
- Source: conversation
- Pattern-Key: bug.infinite_recursion
- Recurrence-Count: 1
- First-Seen: 2026-12-01
- Last-Seen: 2026-12-01

### Maintenance
- Claim: 任何「序列化失败后手写递归降级」的兜底都必须自带环检测，否则兜底比原路径更危险
- Scope: 所有 JSON 洗值 / 深拷贝 / 日志序列化工具函数
- Authority: 本次 toPlain 实测（15s 超时被杀）
- Decay: reality / durable
- Revalidate: 新增任何递归降级逻辑时复查
- Validation: verified — 修复后 `toPlain({x:1,name:'n',self:该对象})` 返回 `{x:1,name:'n'}`，`test/units.test.js` 覆盖
- Disposition: retain
- Guidance: 已修复并加测试；同类函数（deep clone / sanitize）以后都要先想环

## LRN-20261201-006 — 限流/冷却别只依赖可被删的记账文件

- Type: correction
- Context: `scheduleRestart` 的 10 分钟冷却只读 `~/.dsh/auto-resume.d/restart.json`。
- Symptom: 2026-12-01 11:50:12 与 11:53:17 两次重启间隔仅 3 分钟，audit 里都是 `scheduled`（没带 force）。旧记账在重启后被唤醒的会话 cancel 掉（`cancelRestart` 会 `rmSync` 记账，而 cancel 不写审计），冷却读到空就放行。
- Root cause: 判断依据是可变的、单文件的、且会被正常业务操作清除的状态。单文件还有一个问题：第二次写会覆盖第一次，历史直接消失。
- Fix: 新增 `recentRestartStamps(stateDir)`，把 `restart.json` 与只追加的 `audit.log` 合并后按时刻倒序；冷却与同会话限流都改用它。回归用例「冷却：记账被 cancel 清掉后，审计仍能拦住连排」。
- Authority: 本机 audit.log 22 条 restart 记录 + restart.json mtime 11:52:32
- Decay: reality / durable
- Revalidate: 任何限流、去重、幂等判断都先问「依据会不会被正常流程删掉/覆盖」
- Validation: verified — `test.mjs` 75 条全绿，新用例单跑通过
- Disposition: retain
- Guidance: 限流依据要选**只追加**的日志，不要选可被业务操作重置的游标文件；两者都有时合并取最新。
