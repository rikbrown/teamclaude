import type { AgentStatus } from 'claude-code'
import { expect, test } from 'claude-code/testing'

import { elapsed, shortModel, tokens } from '../hooks/row'

const NOW = 1_800_000_000_000

const row = (status: AgentStatus) => ({
  plugin: 'agent-row-model',
  component: 'AgentRow' as const,
  requestId: 'agent-1',
  surface: 'terminal' as const,
  props: {
    id: 'agent-1',
    description: 'Review the diff',
    type: 'general-purpose',
    status,
    kind: 'local_agent' as const,
    taskStatus: 'running' as const,
    label: 'Reading\nregister.ts',
    startTime: NOW - 125_000,
    cwd: '/',
    model: 'claude-opus-5-6[1m]',
    effort: 'high' as const,
    tokenCount: 12_345,
    tokenSamples: [12_345],
    hasRow: true,
    rowIds: ['agent-1'],
    isHidden: false,
  },
})

test('the row carries the label, model, effort, elapsed time and tokens', async ($, on) => {
  const bodies: (string | undefined)[] = []
  let ticks = 0
  on('clock.now', () => ({ value: NOW }))
  on('clock.after', () => {
    ticks++

    return { deny: 'no timers in this test' }
  })
  on('ui.render', { component: 'AgentRow' }, ($, e) => {
    bodies.push(e.props.body)

    return { type: 'engine', ref: 0 }
  })

  const running = await $.ui.mount(row('running'))
  expect(bodies.at(-1)).toBe('Reading register.ts · opus-5.6-high · 2:05 · ↓ 12.3k')
  expect(ticks).toBe(1)
  await running.unmount()
})

test('an ended agent starts no timer', async ($, on) => {
  let ticks = 0
  on('clock.now', () => ({ value: NOW }))
  on('clock.after', () => {
    ticks++

    return { deny: 'no timers in this test' }
  })

  const ended = await $.ui.mount(row('completed'))
  expect(ticks).toBe(0)
  await ended.unmount()
})

test('model ids are shortened', () => {
  expect(shortModel('claude-opus-5-6[1m]', 'high')).toBe('opus-5.6-high')
  expect(shortModel('claude-haiku-4-5-20251001', undefined)).toBe('haiku-4.5')
  expect(shortModel('gpt-6.2-sol', 'xhigh')).toBe('gpt-6.2-sol-xhigh')
  expect(shortModel(undefined, 'high')).toBe('?')
})

test('elapsed time and tokens are formatted', () => {
  expect(elapsed(59_999)).toBe('59s')
  expect(elapsed(60_000)).toBe('1:00')
  expect(tokens(999)).toBe('999')
  expect(tokens(1_999)).toBe('1.9k')
})
