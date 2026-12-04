import { DEFAULTS, DEFAULT_CHECKS, appendAudit, localIso, auditFile, defaultLegacyPath, defaultStateDir, disarmBySession, listStates, migrateLegacy, normalizeConfig, readAudit, readRestartMarks, readState, readWaits, restartMarkFile, shouldResume, snapshot, stateFile, waitFile, writeState, writeStateTo } from './src/state.js'
import { ageSince, busySessions, cancelRestart, clampSeconds, describeBusy, guardVerdict, listRestartUnits, probeBusy, restartArgv, restartUnitName, scheduleRestart, setRestartRunner, startRestartWait, stopAllWaits, stopRestartWait, toPlain, restartService } from './src/restart.js'
import { EXPIRY_WARN_RATIO, registerExpiryWarning, registerRoutes } from './src/routes.js'
import { POLICY_TEXT, commandTexts, firstVerb, looksLikeDirectRestart, looksLikeExecutedRestart, registerPolicy, registerRestartGuard, stripHeredocs } from './src/tools.js'
import { acquireWakeLock, armBootResume, buildWakeText, deliverWake, isSessionActive, runBootWakes, wakeMessage, wakeOne } from './src/wake.js'
import { registerTool } from './src/register-tool.js'
export { appendAudit, auditFile, localIso, defaultLegacyPath, defaultStateDir, disarmBySession, listStates, migrateLegacy, normalizeConfig, readAudit, readRestartMarks, readState, readWaits, restartMarkFile, shouldResume, snapshot, stateFile, waitFile, writeState, writeStateTo } from './src/state.js'
export { ageSince, busySessions, cancelRestart, clampSeconds, describeBusy, guardVerdict, listRestartUnits, probeBusy, restartArgv, restartUnitName, scheduleRestart, setRestartRunner, startRestartWait, stopAllWaits, stopRestartWait, toPlain } from './src/restart.js'
export { commandTexts, firstVerb, looksLikeDirectRestart, looksLikeExecutedRestart, registerRestartGuard, stripHeredocs } from './src/tools.js'
export { globalRestartFile, globalRestartUnit } from './src/restart.js'

export const name = 'auto-resume'

// 只声明 tools。别写成 { required, optional } 对象：这个版本的 Cordis 把对象的
// 键当成服务名（会 pending 在 "waiting for services: required, optional"，插件
// 直接不激活）。agents / terminals / workingDirectory / sessions / sessionController
// 一律运行时用 serviceOf() 取——那里第一层直挂访问被 try 包住，最后用 ctx.inject()
// 临时注入，取不到就降级，不会拖累整个插件加载。
export const inject = ['tools']
export { acquireWakeLock, armBootResume, buildWakeText, deliverWake, isSessionActive, retireNote, runBootWakes, sleep, wakeMessage, wakeOne } from './src/wake.js'

export function apply(ctx, rawConfig) {
  const cfg = normalizeConfig(rawConfig)
  const stateDir = cfg.stateDir === '' ? defaultStateDir() : cfg.stateDir
  const logger = ctx.logger
  const restart = restartService(ctx, stateDir, cfg)
  registerTool(ctx, cfg, stateDir, restart)

  // 刻意不用 ctx.effect：profile 分包加载时 effect 会在 setup 结束前被 cleanup，
  // cancelled 被置位，run() 便在第一步静默 return（14:59 / 15:10 两次启动都是这个症状）。
  const bootDelayMs = 1_000
  const bootTimer = setTimeout(() => {
    void runBootWakes({ ctx, cfg, logger }, stateDir)
  }, bootDelayMs)
  if (typeof bootTimer.unref === 'function') bootTimer.unref()

  registerRoutes(ctx, stateDir, cfg, restart)
  registerExpiryWarning(ctx, stateDir, cfg)
  registerPolicy(ctx)
  registerRestartGuard(ctx, cfg)

  if (typeof ctx.effect === 'function') {
    ctx.effect(() => () => restart.dispose(), 'auto-resume: restart coordinator')
  }
}

/** 内部函数出口，只给测试用。 */
export const testing = {
  DEFAULTS,
  DEFAULT_CHECKS,
  normalizeConfig,
  defaultStateDir,
  defaultLegacyPath,
  stateFile,
  restartMarkFile,
  readRestartMarks,
  readState,
  writeState,
  writeStateTo,
  listStates,
  migrateLegacy,
  shouldResume,
  isSessionActive,
  acquireWakeLock,
  buildWakeText,
  wakeMessage,
  deliverWake,
  wakeOne,
  armBootResume,
  runBootWakes,
  snapshot,
  disarmBySession,
  restartUnitName,
  restartArgv,
  clampSeconds,
  ageSince,
  listRestartUnits,
  scheduleRestart,
  cancelRestart,
  busySessions,
  looksLikeDirectRestart,
  looksLikeExecutedRestart,
  stripHeredocs,
  firstVerb,
  commandTexts,
  registerRestartGuard,
  probeBusy,
  guardVerdict,
  describeBusy,
  waitFile,
  auditFile,
  appendAudit,
  localIso,
  readAudit,
  readWaits,
  startRestartWait,
  stopRestartWait,
  stopAllWaits,
  setRestartRunner,
  registerExpiryWarning,
  registerPolicy,
  POLICY_TEXT,
  EXPIRY_WARN_RATIO,
}

