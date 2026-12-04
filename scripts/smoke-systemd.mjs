import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { normalizeConfig } from '../src/state.js'
import { cancelRestart, scheduleRestart } from '../src/restart.js'
import { queryRestartUnits } from '../src/systemd.js'

const stateDir = mkdtempSync(join(tmpdir(), 'auto-resume-systemd-'))
const sessionId = 'session-example'
const prefix = `dsh-auto-resume-test-${randomUUID().slice(0, 8)}`
const cfg = normalizeConfig({
  restartUnitPrefix: prefix,
  restartCommand: 'sudo -n systemd-run --on-active={seconds} --unit={unit} --collect /usr/bin/true',
})

try {
  const scheduled = await scheduleRestart(cfg, undefined, { sessionId, stateDir, seconds: 300 })
  assert.equal(scheduled.ok, true, scheduled.reason)
  const units = await queryRestartUnits(cfg)
  assert.ok(units?.some(row => row.unit === scheduled.unit && row.active === 'active'))
  assert.equal((await cancelRestart(cfg, undefined, sessionId, stateDir)).ok, true)
  const remaining = await queryRestartUnits(cfg)
  assert.ok(remaining?.every(row => row.unit !== scheduled.unit || row.active !== 'active'))
  console.log('systemd no-op timer: scheduled, observed and cancelled')
} finally {
  await cancelRestart(cfg, undefined, sessionId, stateDir)
  rmSync(stateDir, { recursive: true, force: true })
}
