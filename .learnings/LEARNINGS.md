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
