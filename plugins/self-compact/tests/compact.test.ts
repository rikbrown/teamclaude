import { expect, mock, test } from 'claude-code/testing'

const TOOL = 'mcp__self-compact__compact'
const ECHO = 'mcp__fixture__echo'
const IDLE_WAKE_DELAY_MS = 350

const summary = [{ role: 'user' as const, text: 'Summary of the conversation.', toolUses: [] }]
const compactNow = ($: { session: { compact: (input: never) => Promise<unknown> } }, instructions = '') =>
  $.session.compact({ trigger: 'manual', instructions, messages: summary } as never)
const notify = ($: { prompt: { submit: (input: never) => Promise<unknown> } }, text: string) =>
  $.prompt.submit({ text, origin: { kind: 'task-notification' }, wait: false } as never)

type Origin = { kind: string; name?: string }
type Submitted = { text: string; origin: string; wait: boolean | undefined; context: readonly string[] | undefined }

const recordPrompts = (on: never) => {
  const submitted: Submitted[] = []
  ;(on as (event: 'prompt.submit', hook: (_: unknown, e: never) => unknown) => void)(
    'prompt.submit',
    (_, e: { text: string; origin: Origin; wait?: boolean; context?: readonly string[] }) => {
      submitted.push({ text: e.text, origin: e.origin.kind, wait: e.wait, context: e.context })
      return { text: e.text, context: e.context }
    },
  )
  return submitted
}

// Stands for the engine's summariser: records each compaction that it summarises.
const summarise = (on: never) => {
  const compactions: { trigger: string; instructions: string | undefined }[] = []
  ;(on as (event: 'session.compact', hook: (_: unknown, e: { trigger: string; instructions?: string }) => unknown) => void)(
    'session.compact',
    (_, e) => {
      compactions.push({ trigger: e.trigger ?? 'plugin', instructions: e.instructions })
      return { messages: summary }
    },
  )
  return compactions
}

const startTurn = ($: { turn: { start: (input: never) => Promise<unknown> } }, extra: { agentId?: string } = {}) =>
  $.turn.start({ text: '', turnId: 't1', ...extra } as never)

const endTurn = ($: { turn: { complete: (input: never) => Promise<unknown> } }, extra: { agentId?: string } = {}) =>
  $.turn.complete({ answer: '', durationMs: 0, isAborted: false, turnId: 't1', reason: 'answer', ...extra } as never)

const answerTurns = (on: never) => {
  ;(on as (event: 'turn.start', hook: (_: unknown, e: { turnId: string }) => unknown) => void)('turn.start', (_, e) => ({ turnId: e.turnId }))
  ;(on as (event: 'turn.complete', hook: (_: unknown, e: { answer: string }) => unknown) => void)(
    'turn.complete',
    (_, e) => ({ text: e.answer }),
  )
}

const stopTurn = ($: Parameters<typeof endTurn>[0]) =>
  $.turn.complete({ answer: '', durationMs: 0, isAborted: true, turnId: 't1', reason: 'aborted' } as never)

const flushMicrotasks = async () => {
  for (let i = 0; i < 50; i++) await Promise.resolve()
}

const SUMMARY_LIMIT =
  'Keep the summary under 5,000 words. Drop finished work and the history of earlier summaries; keep open tasks, ' +
  'decisions, identifiers and paths that the open work needs.'

const RESUME_CONTEXT = /^The self-compact plugin compacted this conversation\b.*\n\nContinue with step 3\.$/s
const ENGINE_NOTE = /^The self-compact plugin did not compact this conversation: the engine compacted it first\b/

const engineCompact = ($: Parameters<typeof compactNow>[0], extra: { trigger?: string; agentId?: string } = {}) =>
  $.session.compact({ trigger: 'auto', messages: summary, ...extra } as never)

test('the tool runs $.session.compact at turn end, and submits the resume after the idle settle window', async ($, on) => {
  answerTurns(on as never)
  const clock = mock.clock(on)
  const submitted = recordPrompts(on as never)
  const compactions = summarise(on as never)

  const queued = await $.tool.call({ tool: TOOL, instructions: 'keep the plan', resume: 'Continue with step 3.' })
  expect(queued.deny).toBeUndefined()
  await clock.advance(IDLE_WAKE_DELAY_MS)
  expect(compactions).toEqual([])

  await endTurn($)
  await flushMicrotasks()
  expect(compactions).toEqual([{ trigger: 'plugin', instructions: `keep the plan\n\n${SUMMARY_LIMIT}` }])
  // Nothing is placed in the prompt queue during or immediately after compaction.
  expect(submitted).toEqual([])

  await clock.advance(IDLE_WAKE_DELAY_MS)
  await flushMicrotasks()
  expect(submitted).toEqual([{ text: 'Continue with step 3.', origin: 'plugin', wait: false, context: undefined }])
})

test('a notification starting after compaction takes the resume as context and never submits a plugin prompt', async ($, on) => {
  answerTurns(on as never)
  const clock = mock.clock(on)
  const submitted = recordPrompts(on as never)
  summarise(on as never)

  await $.tool.call({ tool: TOOL, resume: 'Continue with step 3.' })
  await endTurn($)
  await flushMicrotasks()

  await notify($, 'Monitor event: PR checks passed.')
  await clock.advance(IDLE_WAKE_DELAY_MS * 2)
  await flushMicrotasks()

  expect(submitted).toHaveLength(1)
  expect(submitted[0]?.text).toBe('Monitor event: PR checks passed.')
  expect(submitted[0]?.context?.at(-1)).toMatch(RESUME_CONTEXT)
})

test('an isMeta peer prompt starting after compaction takes the resume as context', async ($, on) => {
  answerTurns(on as never)
  const clock = mock.clock(on)
  const submitted = recordPrompts(on as never)
  summarise(on as never)

  await $.tool.call({ tool: TOOL, resume: 'Continue with step 3.' })
  await endTurn($)
  await flushMicrotasks()

  await $.prompt.submit({
    text: 'Another Claude session sent a message: PR merged.',
    origin: { kind: 'peer' },
    isMeta: true,
    wait: false,
  } as never)
  await clock.advance(IDLE_WAKE_DELAY_MS * 2)
  await flushMicrotasks()

  expect(submitted).toHaveLength(1)
  expect(submitted[0]?.origin).toBe('peer')
  expect(submitted[0]?.context?.at(-1)).toMatch(RESUME_CONTEXT)
})

test('a slash command after compaction does not consume the resume', async ($, on) => {
  answerTurns(on as never)
  const clock = mock.clock(on)
  const submitted = recordPrompts(on as never)
  summarise(on as never)

  await $.tool.call({ tool: TOOL, resume: 'Continue with step 3.' })
  await endTurn($)
  await flushMicrotasks()

  await $.prompt.submit({
    text: '/status',
    origin: { kind: 'composer' },
    command: { name: 'status', args: '' },
    wait: false,
  } as never)
  await clock.advance(IDLE_WAKE_DELAY_MS)
  await flushMicrotasks()

  expect(submitted).toHaveLength(2)
  expect(submitted[0]?.text).toBe('/status')
  expect(submitted[0]?.context).toBeUndefined()
  expect(submitted[1]?.text).toBe('Continue with step 3.')
  expect(submitted[1]?.origin).toBe('plugin')
})

test('a prompt that starts before the compaction gets no resume', async ($, on) => {
  answerTurns(on as never)
  const clock = mock.clock(on)
  const submitted = recordPrompts(on as never)
  summarise(on as never)

  await $.tool.call({ tool: TOOL, resume: 'Continue with step 3.' })
  await notify($, 'early')
  await endTurn($)
  await flushMicrotasks()
  await clock.advance(IDLE_WAKE_DELAY_MS)
  await flushMicrotasks()

  expect(submitted.map(p => [p.text, p.context])).toEqual([
    ['early', undefined],
    ['Continue with step 3.', undefined],
  ])
})

test('a skipped compaction does not submit a resume prompt', async ($, on) => {
  answerTurns(on as never)
  const clock = mock.clock(on)
  const submitted = recordPrompts(on as never)
  on('session.compact', () => ({ skip: 'vetoed' }))

  await $.tool.call({ tool: TOOL, resume: 'Continue with step 3.' })
  await endTurn($)
  await flushMicrotasks()
  await clock.advance(IDLE_WAKE_DELAY_MS * 2)
  await flushMicrotasks()

  expect(submitted).toEqual([])
})

test('if a turn starts without prompt.submit, the first tool call delivers the pending resume', async ($, on) => {
  answerTurns(on as never)
  const clock = mock.clock(on)
  const submitted = recordPrompts(on as never)
  summarise(on as never)
  on('tool.call', () => ({ result: 'hi' }))

  await $.tool.call({ tool: TOOL, resume: 'Continue with step 3.' })
  await endTurn($)
  await flushMicrotasks()

  await startTurn($)
  await clock.advance(IDLE_WAKE_DELAY_MS * 2)
  await flushMicrotasks()
  expect(submitted).toEqual([])

  const res = await $.tool.call({ tool: ECHO, text: 'hi' } as never)
  expect(res.context?.at(-1)).toMatch(RESUME_CONTEXT)

  await endTurn($)
  await clock.advance(IDLE_WAKE_DELAY_MS * 2)
  await flushMicrotasks()
  expect(submitted).toEqual([])
})

test('if a turn without prompt.submit makes no tool calls, turn.complete re-arms the idle wake', async ($, on) => {
  answerTurns(on as never)
  const clock = mock.clock(on)
  const submitted = recordPrompts(on as never)
  summarise(on as never)

  await $.tool.call({ tool: TOOL, resume: 'Continue with step 3.' })
  await endTurn($)
  await flushMicrotasks()

  await startTurn($)
  await clock.advance(IDLE_WAKE_DELAY_MS * 2)
  await flushMicrotasks()
  expect(submitted).toEqual([])

  await endTurn($)
  await clock.advance(IDLE_WAKE_DELAY_MS)
  await flushMicrotasks()
  expect(submitted.map(p => p.text)).toEqual(['Continue with step 3.'])
})

test('the idle wake waits while session state is waiting and resumes once it clears', async ($, on) => {
  answerTurns(on as never)
  const clock = mock.clock(on)
  const submitted = recordPrompts(on as never)
  summarise(on as never)
  let status: 'idle' | 'busy' | 'waiting' = 'waiting'
  on('session.info', () => ({
    value: { transcriptPath: '', state: { status } },
  }) as never)
  on('session.state', (_, e) => ({ status: e.status }))

  await $.tool.call({ tool: TOOL, resume: 'Continue with step 3.' })
  await endTurn($)
  await flushMicrotasks()

  await clock.advance(IDLE_WAKE_DELAY_MS)
  await flushMicrotasks()
  expect(submitted).toEqual([])

  status = 'idle'
  await $.session.state({ status: 'idle' } as never)
  await clock.advance(IDLE_WAKE_DELAY_MS)
  await flushMicrotasks()
  expect(submitted.map(p => p.text)).toEqual(['Continue with step 3.'])
})

test('the idle wake still submits when a background agent keeps status busy with no main turn running', async ($, on) => {
  answerTurns(on as never)
  const clock = mock.clock(on)
  const submitted = recordPrompts(on as never)
  summarise(on as never)
  on('session.info', () => ({
    value: { transcriptPath: '', state: { status: 'busy' } },
  }) as never)

  await $.tool.call({ tool: TOOL, resume: 'Continue with step 3.' })
  await endTurn($)
  await flushMicrotasks()

  await clock.advance(IDLE_WAKE_DELAY_MS)
  await flushMicrotasks()
  expect(submitted.map(p => p.text)).toEqual(['Continue with step 3.'])
})

test('the tool takes a new call while the pending resume waits', async ($, on) => {
  answerTurns(on as never)
  const clock = mock.clock(on)
  const submitted = recordPrompts(on as never)
  summarise(on as never)

  await $.tool.call({ tool: TOOL, resume: 'Continue with step 3.' })
  await endTurn($)
  await flushMicrotasks()

  expect((await $.tool.call({ tool: TOOL })).deny).toBeUndefined()
  await clock.advance(IDLE_WAKE_DELAY_MS)
  await flushMicrotasks()
  expect(submitted.map(p => p.text)).toEqual(['Continue with step 3.'])
})

test('a second call before the first finishes is refused', async ($, on) => {
  answerTurns(on as never)
  let finishCompact!: () => void
  on('session.compact', () => new Promise(resolve => {
    finishCompact = () => resolve({ messages: summary })
  }))

  expect((await $.tool.call({ tool: TOOL })).deny).toBeUndefined()
  expect((await $.tool.call({ tool: TOOL })).deny).toMatch(/already queued/)

  await endTurn($)
  expect((await $.tool.call({ tool: TOOL })).deny).toMatch(/already queued/)

  finishCompact()
  await new Promise(r => setTimeout(r, 10))
  expect((await $.tool.call({ tool: TOOL })).deny).toBeUndefined()
})

test('a subagent cannot compact the main conversation', async $ => {
  expect((await $.tool.call({ tool: TOOL, agentId: 'a1' })).deny).toMatch(/main conversation/)
})

test("a subagent's turn end does not start compaction, and a stopped turn drops it", async ($, on) => {
  answerTurns(on as never)
  const compactions = summarise(on as never)

  await $.tool.call({ tool: TOOL })
  await endTurn($, { agentId: 'a1' })
  await flushMicrotasks()
  expect(compactions).toEqual([])

  await stopTurn($)
  await endTurn($)
  await flushMicrotasks()
  expect(compactions).toEqual([])
  expect((await $.tool.call({ tool: TOOL })).deny).toBeUndefined()
})

test('without instructions, $.session.compact gets the summary limit alone', async ($, on) => {
  answerTurns(on as never)
  const compactions = summarise(on as never)

  await $.tool.call({ tool: TOOL })
  await endTurn($)
  await flushMicrotasks()
  expect(compactions).toEqual([{ trigger: 'plugin', instructions: SUMMARY_LIMIT }])
})

test('an engine compaction after the call skips calling $.session.compact, and embeds the note in the resume', async ($, on) => {
  answerTurns(on as never)
  const clock = mock.clock(on)
  const submitted = recordPrompts(on as never)
  const compactions = summarise(on as never)

  await $.tool.call({ tool: TOOL, instructions: 'keep the plan', resume: 'Continue with step 3.' })
  await engineCompact($)
  await endTurn($)
  await flushMicrotasks()
  await clock.advance(IDLE_WAKE_DELAY_MS)
  await flushMicrotasks()

  expect(compactions.map(c => c.trigger)).toEqual(['auto'])
  expect(submitted).toHaveLength(1)
  expect(submitted[0]?.text).toMatch(ENGINE_NOTE)
  expect(submitted[0]?.text).toMatch(/`instructions` were not applied/)
  expect(submitted[0]?.text).toMatch(/\n\nContinue with step 3\.$/)
  expect(submitted[0]?.wait).toBe(false)

  // A subsequent prompt does not receive a duplicate copy of the resume.
  await notify($, 'Later notification')
  expect(submitted[1]?.context).toBeUndefined()
  expect((await $.tool.call({ tool: TOOL })).deny).toBeUndefined()
})

test('after an engine compaction, a prompt that starts first takes the resume with the note', async ($, on) => {
  answerTurns(on as never)
  const clock = mock.clock(on)
  const submitted = recordPrompts(on as never)
  const compactions = summarise(on as never)

  await $.tool.call({ tool: TOOL, resume: 'Continue with step 3.' })
  await engineCompact($)
  await endTurn($)
  await flushMicrotasks()

  await notify($, 'Monitor event: PR checks passed.')
  await clock.advance(IDLE_WAKE_DELAY_MS * 2)
  await flushMicrotasks()

  expect(compactions.map(c => c.trigger)).toEqual(['auto'])
  expect(submitted).toHaveLength(1)
  expect(submitted[0]?.text).toBe('Monitor event: PR checks passed.')
  expect(submitted[0]?.context?.at(-1)).toMatch(ENGINE_NOTE)
  expect(submitted[0]?.context?.at(-1)).toMatch(/\n\nContinue with step 3\.$/)
})

test('a precompute, a subagent or a skipped engine compaction does not skip the own one', async ($, on) => {
  answerTurns(on as never)
  const clock = mock.clock(on)
  const submitted = recordPrompts(on as never)
  const compactions: string[] = []
  on('session.compact', (_, e) => {
    if (e.trigger === 'auto' && e.agentId === undefined) return { skip: 'vetoed' }
    const trigger = e.trigger ?? 'plugin'; compactions.push(e.agentId === undefined ? trigger : `${trigger}:${e.agentId}`)
    return { messages: summary }
  })

  await $.tool.call({ tool: TOOL, resume: 'Continue with step 3.' })
  await engineCompact($, { trigger: 'precompute' })
  await engineCompact($, { agentId: 'a1' })
  await engineCompact($)
  await endTurn($)
  await flushMicrotasks()
  await clock.advance(IDLE_WAKE_DELAY_MS)
  await flushMicrotasks()

  expect(compactions).toEqual(['precompute', 'auto:a1', 'plugin'])
  expect(submitted).toEqual([{ text: 'Continue with step 3.', origin: 'plugin', wait: false, context: undefined }])
})

test("the plugin's own compaction runs once, and is not counted as another one", async ($, on) => {
  answerTurns(on as never)
  const clock = mock.clock(on)
  const submitted = recordPrompts(on as never)
  const compactions = summarise(on as never)

  await $.tool.call({ tool: TOOL, resume: 'Continue with step 3.' })
  await endTurn($)
  await flushMicrotasks()
  await clock.advance(IDLE_WAKE_DELAY_MS)
  await flushMicrotasks()

  expect(compactions.map(c => c.trigger)).toEqual(['plugin'])
  expect(submitted).toEqual([{ text: 'Continue with step 3.', origin: 'plugin', wait: false, context: undefined }])
})

// Stands for the engine's prompt queue: the own compaction waits for `releaseCompact`, so a turn can start first, and
// then it rejects; `/compact` waits in `commands` until the test runs it.
const engineQueue = (on: never) => {
  const engine = {
    isTurnRunning: false,
    compactions: [] as { trigger: string; instructions: string | undefined }[],
    commands: [] as { args: string; done: (result: object) => void; fail: (error: Error) => void }[],
    releaseCompact: () => {},
  }
  const hook = on as (event: string, hook: (_: unknown, e: never) => unknown) => void
  hook('turn.start', (_, e: { turnId: string }) => {
    engine.isTurnRunning = true
    return { turnId: e.turnId }
  })
  hook('turn.complete', (_, e: { answer: string }) => {
    engine.isTurnRunning = false
    return { text: e.answer }
  })
  hook('session.compact', async (_, e: { trigger?: string; instructions?: string }) => {
    const trigger = e.trigger ?? 'plugin'
    if (trigger === 'plugin') await new Promise<void>(resolve => (engine.releaseCompact = resolve))
    if (engine.isTurnRunning) throw new Error('$.session.compact: a turn is running')
    engine.compactions.push({ trigger, instructions: e.instructions })
    return { messages: summary }
  })
  hook(
    'command.run',
    (_, e: { args: string }) =>
      new Promise((done, fail) => engine.commands.push({ args: e.args, done, fail })),
  )
  return engine
}

test('a turn that starts before the own compaction queues /compact behind it, and the resume follows once', async ($, on) => {
  const engine = engineQueue(on as never)
  const clock = mock.clock(on)
  const submitted = recordPrompts(on as never)

  await $.tool.call({ tool: TOOL, instructions: 'keep the plan', resume: 'Continue with step 3.' })
  await endTurn($)
  await startTurn($)
  engine.releaseCompact()
  await flushMicrotasks()
  expect(engine.compactions).toEqual([])
  expect(engine.commands.map(c => c.args)).toEqual([`keep the plan\n\n${SUMMARY_LIMIT}`])

  await clock.advance(IDLE_WAKE_DELAY_MS * 2)
  await flushMicrotasks()
  expect(submitted).toEqual([])
  expect((await $.tool.call({ tool: TOOL })).deny).toMatch(/already queued/)

  await endTurn($)
  const [command] = engine.commands
  await compactNow($, command?.args)
  await clock.advance(IDLE_WAKE_DELAY_MS)
  await flushMicrotasks()
  expect(engine.compactions).toEqual([{ trigger: 'manual', instructions: `keep the plan\n\n${SUMMARY_LIMIT}` }])
  expect(submitted).toEqual([{ text: 'Continue with step 3.', origin: 'plugin', wait: false, context: undefined }])

  command?.done({})
  await flushMicrotasks()
  await clock.advance(IDLE_WAKE_DELAY_MS * 2)
  await flushMicrotasks()
  expect(submitted).toHaveLength(1)
  expect((await $.tool.call({ tool: TOOL })).deny).toBeUndefined()
})

test('a waiting prompt that starts after the queued /compact takes the resume as context', async ($, on) => {
  const engine = engineQueue(on as never)
  const clock = mock.clock(on)
  const submitted = recordPrompts(on as never)

  await $.tool.call({ tool: TOOL, resume: 'Continue with step 3.' })
  await endTurn($)
  await startTurn($)
  engine.releaseCompact()
  await flushMicrotasks()
  await endTurn($)

  const [command] = engine.commands
  await compactNow($, command?.args)
  await notify($, 'Monitor event: PR checks passed.')
  command?.done({})
  await clock.advance(IDLE_WAKE_DELAY_MS * 2)
  await flushMicrotasks()

  expect(submitted).toHaveLength(1)
  expect(submitted[0]?.text).toBe('Monitor event: PR checks passed.')
  expect(submitted[0]?.context?.at(-1)).toMatch(RESUME_CONTEXT)
})

test('an engine compaction in the turn that started first skips the queued /compact and delivers the note', async ($, on) => {
  const engine = engineQueue(on as never)
  const clock = mock.clock(on)
  const submitted = recordPrompts(on as never)

  await $.tool.call({ tool: TOOL, resume: 'Continue with step 3.' })
  await endTurn($)
  await startTurn($)
  engine.releaseCompact()
  await flushMicrotasks()
  engine.isTurnRunning = false
  await engineCompact($)
  engine.isTurnRunning = true
  await endTurn($)

  const [command] = engine.commands
  const skipped = await compactNow($, command?.args)
  command?.done({})
  await clock.advance(IDLE_WAKE_DELAY_MS)
  await flushMicrotasks()

  expect(skipped).toEqual({ skip: expect.any(String) })
  expect(engine.compactions.map(c => c.trigger)).toEqual(['auto'])
  expect(submitted).toHaveLength(1)
  expect(submitted[0]?.text).toMatch(ENGINE_NOTE)
  expect(submitted[0]?.text).toMatch(/\n\nContinue with step 3\.$/)
})

test('a failed /compact is not tried again, and the tool takes a new call', async ($, on) => {
  const engine = engineQueue(on as never)
  const clock = mock.clock(on)
  const submitted = recordPrompts(on as never)

  await $.tool.call({ tool: TOOL, resume: 'Continue with step 3.' })
  await endTurn($)
  await startTurn($)
  engine.releaseCompact()
  await flushMicrotasks()
  await endTurn($)
  engine.commands[0]?.fail(new Error('compact failed'))
  await flushMicrotasks()
  await clock.advance(IDLE_WAKE_DELAY_MS * 2)
  await flushMicrotasks()

  expect(engine.commands).toHaveLength(1)
  expect(engine.compactions).toEqual([])
  expect(submitted).toEqual([])
  expect((await $.tool.call({ tool: TOOL })).deny).toBeUndefined()
})

test('a rejected compaction with no turn started first is not tried again', async ($, on) => {
  answerTurns(on as never)
  const clock = mock.clock(on)
  const submitted = recordPrompts(on as never)
  const commands: string[] = []
  on('session.compact', () => {
    throw new Error('compact failed')
  })
  on('command.run', (_, e) => {
    commands.push(e.args)
    return {}
  })

  await $.tool.call({ tool: TOOL, resume: 'Continue with step 3.' })
  await endTurn($)
  await flushMicrotasks()
  await clock.advance(IDLE_WAKE_DELAY_MS * 2)
  await flushMicrotasks()

  expect(commands).toEqual([])
  expect(submitted).toEqual([])
  expect((await $.tool.call({ tool: TOOL })).deny).toBeUndefined()
})

const NUDGE = /^From the self-compact plugin: context is about \d+k tokens\. Auto-compaction runs at about \d+k\. .*`compact` tool/

// Stands for the engine's figures: `tokens` is what the last response of the main conversation read, and `threshold`
// the breakdown's `autoCompactThreshold`, absent when the engine gives none.
const contextOf = (on: (event: 'session.usage', hook: () => unknown) => unknown, threshold?: number) => {
  const context: { tokens: number; threshold: number | undefined } = { tokens: 0, threshold }
  on('session.usage', () => ({
    value: {
      startedAt: 0,
      context: {
        tokens: context.tokens,
        window: 1_000_000,
        ...(context.threshold === undefined ? {} : { breakdown: { autoCompactThreshold: context.threshold } }),
      },
      rateLimits: [],
    },
  }))
  return context
}
const echo = async (
  $: { tool: { call: (input: never) => Promise<{ context?: readonly string[] }> } },
  agentId?: string,
) => {
  const result = await $.tool.call({ tool: ECHO, text: 'hi', ...(agentId === undefined ? {} : { agentId }) } as never)
  return result.context ?? []
}

test('the nudge starts 45k tokens below the threshold, names it, and repeats each 15k tokens', async ($, on) => {
  const context = contextOf(on as never, 267_400)
  on('tool.call', () => ({ result: 'hi' }))

  context.tokens = 222_399
  expect(await echo($ as never)).toEqual([])

  context.tokens = 222_400
  const first = await echo($ as never)
  expect(first).toHaveLength(1)
  expect(first[0]).toMatch(NUDGE)
  expect(first[0]).toMatch(/context is about 222k tokens\. Auto-compaction runs at about 267k\./)

  context.tokens = 237_399
  expect(await echo($ as never)).toEqual([])

  context.tokens = 237_400
  expect((await echo($ as never))[0]).toMatch(/context is about 237k tokens\./)
})

test('the nudge reads the threshold each time', async ($, on) => {
  const context = contextOf(on as never, 267_000)
  on('tool.call', () => ({ result: 'hi' }))

  context.tokens = 130_000
  expect(await echo($ as never)).toEqual([])
  context.threshold = 167_000
  expect((await echo($ as never))[0]).toMatch(/Auto-compaction runs at about 167k\./)
})

test('without a threshold, the nudge starts at 220k tokens and names about 265k', async ($, on) => {
  const context = contextOf(on as never)
  on('tool.call', () => ({ result: 'hi' }))

  context.tokens = 219_999
  expect(await echo($ as never)).toEqual([])
  context.tokens = 220_000
  expect((await echo($ as never))[0]).toMatch(/context is about 220k tokens\. Auto-compaction runs at about 265k\./)
})

test('a prompt past the nudge point carries the nudge', async ($, on) => {
  const context = contextOf(on as never, 267_000)
  const prompts: (readonly string[] | undefined)[] = []
  on('prompt.submit', (_, e) => {
    prompts.push(e.context)
    return { text: e.text, context: e.context }
  })

  context.tokens = 230_000
  await notify($, 'Monitor event: PR checks passed.')
  await notify($, 'Monitor event: PR merged.')

  expect(prompts[0]?.at(-1)).toMatch(NUDGE)
  expect(prompts[1]).toBeUndefined()
})

test('a compaction resets the nudge', async ($, on) => {
  const context = contextOf(on as never, 267_000)
  on('tool.call', () => ({ result: 'hi' }))
  on('session.compact', () => ({ messages: summary }))

  context.tokens = 230_000
  expect(await echo($ as never)).toHaveLength(1)
  await compactNow($)
  context.tokens = 231_000
  expect(await echo($ as never)).toHaveLength(1)
})

test('a subagent tool result gets no nudge', async ($, on) => {
  const context = contextOf(on as never, 267_000)
  on('tool.call', () => ({ result: 'hi' }))

  context.tokens = 240_000
  expect(await echo($ as never, 'a1')).toEqual([])
  expect(await echo($ as never)).toHaveLength(1)
})

test('no nudge while a compaction is queued or running', async ($, on) => {
  answerTurns(on as never)
  const context = contextOf(on as never, 267_000)
  on('tool.call', () => ({ result: 'hi' }))
  summarise(on as never)

  context.tokens = 240_000
  await $.tool.call({ tool: TOOL })
  expect(await echo($ as never)).toEqual([])

  await endTurn($)
  await flushMicrotasks()
  expect(await echo($ as never)).toHaveLength(1)
})
