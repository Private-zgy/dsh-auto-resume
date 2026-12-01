# 安全边界（auto-resume）

这个插件会**真的重启 dsh 进程**，所以它的权限面比一般插件大。下面每一条都写清
「守的是什么 / 靠什么守 / 破了会怎样」，改代码时对着这份清单自查。

## 1. 谁能触发重启

| 入口 | 鉴权 | 说明 |
|---|---|---|
| 工具 `auto_resume` | 宿主工具层 | 只有模型能调，参数走宿主校验与 `toPlain` 清洗 |
| `POST /api/auto-resume.restart` 等 5 条路由 | 宿主 fetch 层 + 反向代理的 `home-auth` | 实测未登录 `curl` 返回 `unauthorized` |
| 面板按钮 | 同上，且要人在浏览器里点 | 只能影响全局那一个 timer |

插件自身**不监听任何端口**，不往外发请求，所有出站只有一条：`systemd-run`（经 sudo）。

## 2. 命令注入面

- 重启命令是固定模板：`sudo -n systemd-run --on-active=N --unit=U --collect`，后面接 systemctl 的重启子命令。
  N 与 U 分别由 `clampSeconds`（1–7200 秒）和 `restartUnitName`（只留字母数字）生成，**不接受任意字符串**。
- `restartCommand` 若被配置成自定义模板，替换后按空白切 argv，不经过 shell。
- `stateDir` 下的文件名一律 `replace(/[^A-Za-z0-9._-]/g, '_')`，`..` 无法穿越目录。

## 3. 文件权限

| 路径 | 权限 | 为什么 |
|---|---|---|
| `~/.dsh/auto-resume.d/` | `0700` | 便条里可能写着路径、待办、片段凭据 |
| `<sessionId>.json`（便条） | `0600` | 同上 |
| `restart.json` / `<id>.restart.json`（记账） | `0600` | 含 unit 与时间 |
| `audit.log` | `0600`，超 512KB 截到最近 400 行 | 由谁、什么时候排了重启，要能查但不必留一辈子 |
| `.wake.lock` | `0600` | 含 pid，用于防并发唤醒 |

## 4. 并发与自伤

- **全局单例**：同一时间只允许一个 `dsh-restart-auto.timer`；已有就不排第二个（`already-scheduled`）。
  单元名比较时会先剥掉 `.timer` / `.service` 后缀——这一处曾经因为直接比整串而静默失效。
- **冷却**：`minRestartMinutes`（默认 10）按「什么时候排的」（`scheduledAt`）算，
  不是按「什么时候执行」（`at`，在未来）；同会话再额外等 `sameSessionRestartMinutes`（默认 15）。
- **等待**：`restartGuard` 默认 `wait`，别的会话在跑轮次或终端有活时先挂起，每 `waitPollSeconds` 探一次，
  最长 `waitMaxMinutes`，超时放弃并写 `wait-timeout` 审计。探不到忙闲时**必须带上计数**，不许当"没人忙"。
- **守卫**：`interceptRestart` 用 `ctx.tools.guard`，分三步判定，宁可漏一点也不能误杀：
  1. **按工具名分流**：只有 bash / terminal / shell / exec 这类真会执行命令的工具才查；
     写文档、写记忆、压缩摘要这类完全不查（第一版不分流，把文档和摘要一起拦了）。
  2. **只取命令字段**：`command`/`cmd`/`script`/`argv`/`args`/`input` 等，挑不到才退回全量字符串。
  3. **按首词判定 + 剥 heredoc**：把命令按 `\n ; && || | &` 切段，跳过 `sudo`/`env`/`VAR=x`/开关，
     看这段第一个词是不是 `systemctl`/`service`/`systemd-run`。所以 `echo "systemctl …"`、
     `cat > README.md <<'EOF' … EOF` 里的说明文字都不会被误判。
- **卸载**：`ctx.effect` 里注册 `stopAllWaits(stateDir)`，插件卸载/重载时把全部 interval 停掉并清记账，
  否则它会继续在后台探忙闲、继续排重启而没人知道。

## 5. 有意留下的口子

- `force: true` 能跳过守卫、冷却、同会话限流。这是给「主人明确说别管它们，现在就重启」用的，
  面板上是一个要人点的按钮。**任何自动逻辑都不许自己带 force。**
- `restartGuard: 'off'` 能关掉守卫。默认不开，开了等于回到「谁都能掐谁」。

## 6. 明确不管的事

- 不拦别的危险命令（`rm -rf`、改配置……），那是别的插件的事；这里只管「重启 dsh」这一类。
- 不做跨机协调：`~/.dsh/auto-resume.d` 是本机的，多机部署各管各的。
- 不校验便条内容真伪：便条是模型写的，`disarm` 之后仍保留在磁盘上（`skipped`），但不再唤醒。

## 7. 回归底线

`npm test`（65 条 + client 静态自检）与 `npm run smoke` 必须全绿才允许上线。
冒烟覆盖：工具注册与输出渲染、连续两次启动都要投递、守卫识别与不误杀、秒数夹取、
排上→连排被拒→取消、便条 `0600`。
