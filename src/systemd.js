import { execFile } from 'node:child_process'
import { join } from 'node:path'
import { promisify } from 'node:util'

const execFileAsync = promisify(execFile)

export function restartUnitName(prefix, sessionId) {
  const tail = String(sessionId ?? '').replace(/[^A-Za-z0-9]/g, '').slice(-10) || 'session'
  return `${prefix}-${tail}`
}

/**
 * 全局唯一的重启单元名。重启是进程级的，一台机器只能有一次排着的重启，
 * 所以不再按会话各排一个 timer——谁先排谁的，别人看到的就是这一次。
 * @param cfg 配置
 */
export function globalRestartUnit(cfg) {
  return cfg.restartUnitPrefix
}

/** 全局重启记账文件：记着这次是谁排的、什么时候到点。 */
export function globalRestartFile(stateDir) {
  return join(stateDir, 'restart.json')
}

/** 默认执行器：真正起进程；测试会换成桩。 */
export async function defaultRun(command, args) {
  const { stdout, stderr } = await execFileAsync(command, args, { timeout: 15_000 })
  return { stdout: String(stdout ?? ''), stderr: String(stderr ?? '') }
}

/** 当前执行器。测试会用 setRestartRunner 换成桩，避免真去动 systemd。 */
export let activeRunner = defaultRun

/**
 * 换执行器，只给测试用。
 * @param fn (command, args) => Promise<{stdout,stderr}>，传 null 恢复默认
 */
export function setRestartRunner(fn) {
  activeRunner = typeof fn === 'function' ? fn : defaultRun
}

/**
 * 把重启命令模板切成 argv。模板里只可能出现空格分隔的普通参数，
 * 所以按空白切就够；真要带空格路径就用 restartCommand 自己写全。
 * @param cfg 配置
 * @param seconds 延迟秒数
 * @param unit transient unit 名
 */
/**
 * 延迟秒数只接受 1 秒到 2 小时。路由是 HTTP 入口，不能信 body 里的数字：
 * NaN / 负数 / 1e9 都会让 systemd-run 收到一个荒唐的 --on-active。
 */
export function clampSeconds(value, fallback) {
  const floor = 1
  const ceiling = 7200
  const base = Number.isFinite(fallback) && fallback > 0 ? fallback : 45
  if (typeof value !== 'number' || !Number.isFinite(value)) return Math.min(ceiling, Math.max(floor, Math.round(base)))
  return Math.min(ceiling, Math.max(floor, Math.round(value)))
}

export function restartArgv(cfg, seconds, unit) {
  const template = cfg.restartCommand.trim() === ''
    ? 'sudo -n systemd-run --on-active={seconds} --unit={unit} --collect /bin/systemctl restart {service}'
    : cfg.restartCommand
  const filled = template
    .split('{seconds}').join(String(seconds))
    .split('{unit}').join(unit)
    .split('{service}').join(cfg.serviceUnit)
  const parts = filled.split(/\s+/).filter(Boolean)
  if (parts.length === 0) throw new Error('restartCommand 是空的，没法排重启。')
  return { command: parts[0], args: parts.slice(1) }
}

/**
 * 列出当前挂着的重启 timer。用 `list-units --all` 而不是 `list-timers`，
 * 因为后者会按 NEXT 排序并截断，还需要 root 才能看全。
 * @param cfg 配置
 * @param run 执行器
 * @returns [{ unit, active, state, description }]
 */
export async function listRestartUnits(cfg, run = activeRunner) {
  return await queryRestartUnits(cfg, run) ?? []
}

export async function queryRestartUnits(cfg, run = activeRunner) {
  const execute = typeof run === 'function' ? run : activeRunner
  let stdout = ''
  try {
    const result = await execute('systemctl', [
      'list-units', '--all', '--no-legend', '--plain',
      `${cfg.restartUnitPrefix}.timer`, `${cfg.restartUnitPrefix}.service`, `${cfg.restartUnitPrefix}-*`,
    ])
    if (typeof result?.stdout !== 'string') return undefined
    stdout = result.stdout
  } catch {
    return undefined
  }
  const rows = []
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim()
    if (trimmed === '') continue
    const fields = trimmed.split(/\s+/)
    const unit = fields[0]
    // systemctl 列出来的是 `dsh-restart-auto.timer` / `.service`，带后缀。
    // 早先这里直接拿整串跟前缀比，结果全局那个 timer 被自己的过滤丢掉，
    // already-scheduled 永远探测不到 → 多个会话能连着排好几次重启。
    const base = String(unit ?? '').replace(/\.(timer|service)$/, '')
    if (base !== cfg.restartUnitPrefix && !base.startsWith(`${cfg.restartUnitPrefix}-`)) continue
    rows.push({
      unit,
      load: fields[1] ?? '',
      active: fields[2] ?? '',
      state: fields[3] ?? '',
      description: fields.slice(4).join(' '),
    })
  }
  return rows
}
