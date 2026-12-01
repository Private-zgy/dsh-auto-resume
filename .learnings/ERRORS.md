# Errors

Command failures and integration errors.

---

## [ERR-20261201-001] styles 成员被误删导致运行时 undefined

**Logged**: 2026-12-01
**Priority**: medium
**Status**: resolved
**Area**: frontend

### Summary
用 python 正则批量删除 `client.js` 的 `styles` 成员时，误删了仍在使用的 `hero`、`rowHead`、`notice`，以及 `empty` 之后的多块内容。

### Error
```
check-client.mjs → styles 缺失引用: [ 'hero', 'notice', 'rowHead' ]
（无语法错误，node --check 通过）
```

### Context
- 命令：`python3` 中对 `\n      list: \{.*?\n      \},` 做 `subn`
- 文件：`/mnt/data/apps/DSH/dsh-auto-resume/client.js`
- 触发条件：`list` 是单行定义，不含 `\n      },` 终止符，正则跨块吞并后续成员

### Resolution
- **Resolved**: 2026-12-01
- **Notes**: 手工补回 `hero`、`rowHead`、`notice` 三块定义；复跑 `/tmp/check-client.mjs` 得 40 定义 / 40 引用、无缺失无冗余；`node --test` 65/65 通过。

### Metadata
- Source: conversation
- Pattern-Key: simplify.dead_code
- Related: LRN-20261201-001
- Recurrence-Count: 1
