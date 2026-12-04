import { NoteChip } from './chip.js'
import { en, zh } from './locale.js'
import { RestartPulse } from './pulse.js'
import { mountPulseStyles } from './pulse-styles.js'
import { AutoResumeView } from './view.js'
import { createWakeRule, WakeNotice } from './wake.js'

const NS = 'auto-resume'

export const plugin = {
  inject: ['slots', 'uiSession', 'locale', 'uiConversation'],
  apply(ctx) {
    ctx.effect(() => ctx.locale.register(NS, { zh, en }), 'auto-resume: dictionaries')
    ctx.effect(mountPulseStyles, 'auto-resume: countdown styles')
    const t = ctx.locale.bind(NS)
    ctx.slots.inject('conversation.view', () => ctx.slots.register({
      name: 'conversation.view',
      id: 'auto-resume',
      order: 21,
      locale: NS,
      label: () => t('view.label'),
    }, AutoResumeView))

    ctx.effect(() => ctx.uiConversation.userText.register(createWakeRule()), 'auto-resume: wake rule')
    // 重启针对整个进程，倒计时随外壳挂载。
    ctx.slots.inject('shell.overlay', () => ctx.slots.register({
      name: 'shell.overlay',
      id: 'auto-resume-pulse',
      order: 12,
      locale: NS,
    }, props => RestartPulse({ t, ...props })))
    ctx.slots.inject('conversation.composer.dock', () => ctx.slots.register({
      name: 'conversation.composer.dock',
      id: 'auto-resume-chip',
      order: 43,
      locale: NS,
    }, props => NoteChip({ t, ...props })))
    ctx.slots.inject('conversation.user.text.node', () => ctx.slots.register({
      name: 'conversation.user.text.node',
      key: 'wake',
      priority: 100,
      locale: NS,
    }, WakeNotice))

  },
}
