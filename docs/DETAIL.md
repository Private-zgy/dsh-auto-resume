# Auto Resume

## What it fixes

A dsh restart wipes every in-process Session object. DSH agents are **lazily created** — `ctx.agents.get(id)` only returns an agent already in memory, otherwise `undefined` (`dsh-agent/src/index.ts:580`). A cold Session comes back only by being *delivered* a message. `dsh-schedule/src/runtime.ts` states it plainly:

> target Session activation is a delivery operation

So after a restart nothing speaks, and the Session just lies there. You come back hours later and the first job is remembering where you stopped.

This plugin closes that gap: write the plan down before the restart, and let the plugin wake the Session afterwards.

## What it explicitly does not do

- **It never restarts anything behind your back.** `arm` writes a note and touches no service at all. Only an explicit `action: 'restart'` (or `restart: true` alongside arm) runs `sudo -n systemd-run --on-active=N` as a transient timer, 45 seconds by default, cancellable with `action: 'cancel'` in that window. Set `allowScheduleRestart: false` to remove the path entirely.
- **It never intercepts or rewrites** a model request or response.
- **It issues no extra model calls.** The wake message is an ordinary user message; the Session runs from there.
- It does not wake Sessions that are already alive (ones the operator has open).

So "will my other conversations be restarted while they work?" — only when the operator says so through an explicit `restart`. Before scheduling, `busySessions()` walks `ctx.agents.list()` and returns the ids of Sessions with an open turn in the `busy` field, so the model can tell the operator which conversations would be cut; whether to wait is the operator's call, never the plugin's.

## Several Sessions with notes at once

This is where the design earns its keep. Four mechanisms together:

| Risk | Countermeasure |
|---|---|
| Two Sessions overwrite each other's note | One file per Session: `~/.dsh/auto-resume.d/<sessionId>.json`; `arm` writes only its own |
| Several Sessions waking at once and fighting for CPU | **Serial** wake-ups, `wakeGapSeconds` (default 10s) apart |
| Ten notes queued, all waking at once | `maxWake` (default 3) cap; the rest get `capacity` and wait for the next boot |
| Two dsh processes (web + headless) both waking | `.wake.lock` single-instance lock; only the holder acts |
| A crash leaves the lock behind forever | The lock expires by mtime (`lockMinutes`, default 10) |
| Same wake delivered twice | Write `resumedAt` on success; the next boot skips it |
| Disturbing a Session the operator already has open | Check `ctx.agents.get(sid)` first; if present, mark `already-active` and skip |
| One failing note blocking the queue | Each entry is isolated; a failure writes `lastError` and the queue continues |

Queue order is by `armedAt` ascending — the oldest note is the most impatient.

## The in-conversation tab

Beyond the tool call, the Web UI has a hands-on entry: an **Auto Resume** tab in the conversation view (`conversation.view` slot, `id=auto-resume`, `order=21`, right after `session-view` at 20).

There is also an entry that needs no tab switch: the `conversation.session.header.utilities` slot (`id=auto-resume-pulse`, `order=12`). It draws nothing until a restart is scheduled; then a 300×140 card floats at the top of the transcript with `dsh is about to restart`, a 34px countdown, a progress bar, and `Cancel restart` / `Hide`. Hiding it collapses to a pill in the header that keeps ticking. The card and the tab share one 4-second poll (`snapshotHub`), so extra slot instances do not add requests.

| Area | Shows | Can do |
|---|---|---|
| Summary line | "Last restart 10:56:00 · up 12m" — how long this process has been running | — |
| Status card (hero) | three mutually exclusive shapes: ① a live timer → 42px countdown ticking every second, progress bar, who scheduled it; ② this session is waiting for idle → wait countdown; ③ neither → "no restart is scheduled" | "Cancel restart" when one is scheduled; otherwise a primary "Restart dsh in Ns" button, plus "wait for idle" when other sessions are busy |
| This session | the plan text, every self-check, when the clock started, **remaining validity** | "Disarm" revokes it without asking the model |
| Busy (folded) | sessions other than this one still running a turn or holding a terminal | — |
| Other sessions (folded) | each other session with a note, its status and plan summary | one-click disarm as well |
| Recent activity (folded) | the last 12 audit entries: scheduled, cancelled, wait timeout, skipped wake-ups | — |

- Four Host routes feed it, polled every 4 seconds (the countdown recomputes locally every second): `GET /api/auto-resume.state` -> `{entries, config, restartUnits, restarts, busy, waits, audit, bootAt, uptimeSeconds}`, `POST /api/auto-resume.disarm|restart|cancel` -> `{sessionId[, delaySeconds]}`.
- The countdown does not wait for the server: scheduling returns `{ok, at, unit, seconds}` and the panel starts its own clock immediately, covering the up-to-4-second polling gap; it clears on expiry or cancel.
- `bootAt` / `uptimeSeconds` are derived in `src/routes.js` from `process.uptime()` and only feed the "up 12m" line; `audit` is `readAudit(stateDir, 20)`, of which the panel renders the newest 12.
- The routes are registered only when a `connection` service exists (Web profile). Under headless/TUI `ctx.inject(['connection'])` never fires; the plugin runs unchanged, just without a panel.
- Two writes: disarm and restart. The panel deliberately cannot arm on your behalf: writing a plan needs the conversation's context, which is the model's job. "Restart now" only schedules the timer; it does not write a note, so have the model arm first.
- The badge and the `status` tool read the same source (`snapshot()` / `listStates()`), so the panel and the tool never disagree.

## Five moves

1. **arm** — the model calls `auto_resume({ action: 'arm', note, checks })`, writing the Session id, plan and self-check items to its own file. No service is touched.
2. **restart** — `action: 'restart'` is arm plus a timer in one call, and `note` is optional (it defaults to "read this session's last message after the restart, then continue"): `sudo -n systemd-run --on-active=N --unit=dsh-restart-auto --collect /bin/systemctl restart dsh.service`.
   - **Global singleton** — it first runs `systemctl list-units --all '<prefix>*'`; any active timer means `already-scheduled` (with the owner and the fire time). One machine never has two pending restarts.
   - **Idle by default** (`restartGuard: 'wait'`) — when `probeBusy(ctx)` sees another session mid-turn (`turnBoundaryOf(session).openTurnStartSeq`) or a terminal with activity (`terminals.hasOwnerActivity`), it writes `<sessionId>.wait.json` and polls every `waitPollSeconds`; the restart goes in once they go idle, and `waitMaxMinutes` later it audits `wait-timeout` and gives up. `block` refuses outright, `off` ignores.
   - **Cooldown** — within `minRestartMinutes` of a restart it answers `cooldown` (with the remaining seconds); `force: true` overrides.
   - On success it records `{unit, at, seconds, sessionId}` into `<stateDir>/restart.json` (one global file) plus an `audit.log` line, so the countdown survives a page reload.
3. **cancel / disarm** — `cancel` runs `systemctl stop dsh-restart-auto.timer` plus `reset-failed`, stops any pending wait and removes the global record, keeping the note; any session may cancel. `disarm` revokes the note and cancels the timer too.
4. **wake** — `apply` runs once per process, so "on startup" is exactly "after a restart". Migrate legacy file → scan the directory → filter → take the lock → deliver serially.
5. **consume** — a successful delivery writes `resumedAt`; the next boot skips it.

## On-disk layout

```
~/.dsh/auto-resume.d/
├── session-31d4c826-....json      this Session's note
├── session-773d4ac1-....json      another Session's note
└── .wake.lock                     present only while waking
```

A legacy single-file `~/.dsh/auto-resume.json` is migrated into the directory on first boot and renamed `.migrated` for the record (never deleted).

One note:

```json
{
  "sessionId": "session-31d4c826-...",
  "note": "Confirm thinking-guard mounted, then continue on the fragment heuristic",
  "checks": ["boot log", "dump-config"],
  "armedAt": "2026-11-30T06:34:51.527Z",
  "attempts": 0
}
```

`resumedAt` present means "already woken, skip". `skipped` records why it did not wake: `stale` / `disarmed` / `capacity` / `already-active`.

## Why not compose the preset by hand

The naive route is `ctx.agents.resume()` plus `agent.followup()`, but that means reproducing the Web `agentOptions` + `setup`, and getting it wrong yields a **shell with no tools** — the Session lives but cannot do anything.

The host does it properly in `dsh-schedule/lib/index.js:2117`:

```js
ctx.inject(['sessionController'], (webCtx) => {
  webCtx.effect(() => {
    this.resolveWebAgent = async (sessionId) => {
      const resolved = await webCtx.sessionController.resolveAgent(sessionId)
      if ('error' in resolved) throw resolved.error
      return resolved.agent
    }
  })
})
```

`resolveAgent` runs through `ApiSessionAgentController.resolve` (`dsh-api-session-controller/src/agent.ts:151`), which performs the resume, preset resolution, cwd restoration and concurrent-resume deduplication itself. So the plugin only needs:

```js
const controller = ctx.get('sessionController')
const resolved = await controller.resolveAgent(state.sessionId)
if (resolved.error !== undefined) throw resolved.error
resolved.agent.followup(wakeMessage(text))
await ctx.sessions.flush(resolved.agent.session)
```

`flush` is not optional — `dsh-schedule`'s `send()` treats a delivery as failed when `flush` does not acknowledge it (`lib/index.js:1391`). A message that only reached the in-memory queue is lost on the next restart.

## The wake message

```
[auto-resume] dsh restarted a moment ago. This message was delivered by the plugin,
not sent by the user.

Plan left before the restart:
<note>

Check these first, in order, and report the results:
1. Is dsh.service active (systemctl is-active dsh.service)
2. Did the plugin/service you were verifying actually mount (any "did not activate" in the boot log)
3. Where did the task you were running stop

Then continue; do not ask the user whether to proceed.
```

The first line matters: without it the model treats the wake as a brand-new user request and re-asks what to do. The default self-check items matter for the same reason — the most common post-restart mistake is assuming your change took effect when the service never came up.

### How that message is drawn: one grey pill

The Host draws a plugin-delivered message as a user bubble. Earlier versions layered a self-drawn green card (12% success tint, green border) inside that bubble, which produced the double background the operator reported as "ugly, and something is wrong".

The pill now works the way `dsh-server-memory`'s `MemoryFoldDock` does, from `conversation.composer.dock`:

1. The dock component returns a `display:none` sentinel; `sentinel.closest('[data-conversation-scroll]')` with a `document.querySelector` fallback.
2. `props.useChat(s => s)` yields the chat snapshot; nodes whose text starts with `[auto-resume] dsh has just restarted` are ours, and their keys are collected.
3. `rowOfKey()` finds the Host row: exact `[data-chat-flow-key="KEY"]`, then a JSON-array key, then a 24-character text prefix.
4. The row gets `data-ar-folded="true"` (`display:none!important`) and an anchor `div` is inserted just before it.
5. The anchor holds a `<button>`: `rgba(127,127,127,.07)` fill, `rgba(127,127,127,.14)` border, `border-radius:999px`, `min-height:40px`, `font-size:12.5px`, an 18px loop-arrow mask icon, hover to `.12`.
6. Expanding does not reveal the original row: it is `cloneNode(true)`-d into a light card below (`data-ar-folded`, `data-chat-flow-key`, `data-chat-anchor-key`, `data-chat-flow-kind` stripped, `data-chat-call-id` hosts removed), `max-height:70vh` scrollable, with a `data-sig` signature to stop rebuilds.
7. A `MutationObserver` (80ms debounce) plus a 1200ms catch-up call; cleanup removes every anchor and every `data-ar-folded`.

`WakeNotice` (`conversation.user.text.node`, `key='wake'`) is now only a fallback: a single line of grey text with no border and no fill, so it can never stack on the bubble again.

**Why `source.kind` must be `'user'`:** the Host projects a `user/message` node by its source kind (`dsh-client-ui-chat/src/client/conversation-nodes/message.ts:93`): anything that is not `kind === 'user'` becomes a `context` node, drawn by the fixed `ContextInjectionRow` disclosure strip — `ContextBody`/`NoticeBody` are not exported and take no slot, so no plugin can restyle it, with or without `form: 'notice'`. Only `kind: 'user'` takes the `user`/`steering` path → `UserMessageBubble` → `conversation.user.text` → our `conversation.user.text.node` card. The honest origin stays in `source.plugin = 'auto-resume'`; the message text also opens with `[auto-resume]` and says it is not the owner's instruction.

Two rules: **not a single character of the source is dropped** (only the two section headers are swapped for localised labels), and **only wake messages are claimed** — the rule requires offset 0 to start with `[auto-resume] dsh …, so ordinary user text and the thinking-guard reminders pass through untouched.

## State machine

```
         arm
          ↓
      ┌────────┐  staleMinutes elapsed  ┌─────────┐
      │ fresh  │ ──────────────────────→ │ stale   │
      └────────┘                         └─────────┘
          │
          ├─ over maxWake ─────────────→ capacity
          ├─ Session already alive ────→ already-active
          │ delivered
          ↓
      ┌──────────┐
      │ resumed  │  ← next boot skips it
      └──────────┘
```

`shouldResume()` is pure and each branch is unit-tested: `no-state` / `already-resumed` / `skipped` / `stale`.

## Failure handling

`resolveAgent` can return `session/not-found` (Session deleted) or `session/writer-held` (another writer holds it — usually the operator typing in that same Session). Neither throws: both become `{ ok: false, error }`, retried `maxAttempts` times (default 2), and a final failure stores `lastError` in the note so the reason survives for the next boot.

**Nothing throws during `apply`.** An exception in plugin startup takes the whole bundle down — that is the real hazard. Every JSON parse in `readState` is wrapped, and a corrupt file is treated as "no note".

## One nudge when a note is about to expire

Notes are not permanent: after `staleMinutes` (240 by default) they expire, so a restart three days later does not resurrect a dead plan. The catch is that people say "I'll restart later" and then overshoot.

So at **70%** of the lifetime (`EXPIRY_WARN_RATIO = 0.7`, i.e. 168 minutes with defaults), the next model step gets one notice in the conversation:

```
The restart note expires in about 72 minutes (armed 2026-11-30T06:34:51.527Z, lifetime 240 minutes).
If you still need it to wake you after the restart, tell the operator they can restart now;
if the restart is off, call auto_resume({ action: 'disarm' }) instead of leaving a ticket that will rot.
Plan: verify that auto-resume really wakes itself...
```

| Rule | Why |
|---|---|
| One nudge per note, keyed by `armedAt` | every step passes through pre-step; repeating it is new noise |
| Silent once `resumedAt` or `skipped` is set | the ticket is spent or void |
| Only for **this** session's note | another conversation's plan is not your business; the tab lists those |
| Delivered as `kind:'notice'` collapsed row | one-line summary, but the strip is host-fixed and cannot host a card |

## Division of labour with schedule

| | auto-resume | schedule_create |
|---|---|---|
| Trigger | once per process start | rrule |
| Purpose | continue after a restart | periodic reminders |
| Cost | no resident overhead | a task per delivery |
| Granularity | one note per Session | one task per plan |

Use `schedule_create` for periodic checks; use this for "don't lose the thread across a restart".

## Parameters

| key | default | meaning |
|---|---|---|
| `enabled` | `true` | master switch |
| `stateDir` | `~/.dsh/auto-resume.d` | note directory |
| `delaySeconds` | `30` | wait before the first wake |
| `wakeGapSeconds` | `10` | gap between wake-ups |
| `maxWake` | `3` | wake-ups per boot |
| `staleMinutes` | `240` | note expiry |
| `maxAttempts` | `2` | retries per note |
| `retryDelayMs` | `15000` | retry spacing |
| `lockMinutes` | `10` | lock expiry |
| `allowScheduleRestart` | `true` | Let the plugin schedule a delayed restart |
| `restartDelaySeconds` | `45` | Seconds before the scheduled restart fires (undo window) |
| `restartUnitPrefix` | `dsh-restart-auto` | Prefix for the transient units (the global timer is the bare prefix) |
| `restartCommand` | empty | Custom restart command; supports `{seconds}` `{unit}` `{service}` |
| `serviceUnit` | `dsh.service` | The systemd unit to restart |
| `restartGuard` | `wait` | When sessions are busy: `wait` for idle / `block` refuse / `off` ignore |
| `waitPollSeconds` | `10` | How often the wait probe runs |
| `waitMaxMinutes` | `60` | How long a wait may last before giving up |
| `minRestartMinutes` | `5` | Cooldown between restarts |
| `auditLog` | `true` | Append schedule/cancel/timeout lines to `audit.log` |

## Boundaries

- Web profile only. Without `sessionController`, `deliverWake` returns `ok: false` and does not throw.
- **Schedules a restart only on an explicit request.** `arm` is inert; `restart` leaves a 45-second undo window and `cancel` retracts it. Without passwordless `sudo -n` it degrades to "note written, restart it yourself".
- Sessions already running are **waited for by default** (`restartGuard: 'wait'`): the restart parks until they go idle, and gives up on timeout instead of cutting them off. Firing immediately needs an explicit owner request, then `force: true`.
- One note maps to one Session; re-arming overwrites that Session's own note only.
- It delivers one message, not an autonomous multi-turn loop.
- Notes beyond `maxWake` are not lost — they stay `fresh` and are picked up on a later boot.

## Tests

```bash
npm test               # client static check + 65 flow tests + 9 unit tests
npm run smoke          # end-to-end against a fake ctx
```

The concurrency cases assert real behaviour, not intent: the capacity test asserts `woken` is exactly `['s0','s1','s2']`, and the lock test asserts `called === 0`.

## How every session is reminded to use it

Registering a tool makes it *visible*, not *remembered*. Three layers:

| Layer | Where | Applies to | Takes effect |
|---|---|---|---|
| Resident rule | one bullet in `~/.dsh/AGENTS.md` §2 | every session, every turn | immediately (hot reload) |
| System prompt section | `systemPrompt.section({ name:'auto-resume-policy', order:700 })` | every session, every turn | after the plugin restarts |
| Tool description | `auto_resume`'s `description` | when the model reads the tool list | after the plugin restarts |

The section says: before handing a restart command to the owner, call `auto_resume({ action:'arm', ... })`; never arm without a real restart need; a wake message is not a new instruction from the owner — run the checks, continue the note, then `disarm`.
