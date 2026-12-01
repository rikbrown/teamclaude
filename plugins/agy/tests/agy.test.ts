import type { AgentReportInput, AgentSpawnInput, On, ProcessSpawnChunk, ProcessSpawnRequest } from 'claude-code'
import { expect, mock, test } from 'claude-code/testing'

const TOOL = 'mcp__agy__run'
const TYPE = 'agy:gemini-4-neon-high'
const MODEL = 'gemini-4-neon-high'
const CONVERSATION = '00000000-0000-4000-8000-000000000001'
const DAY_MS = 24 * 60 * 60 * 1000
const PROVIDER = { plugin: 'agy', tier: 'user' } as const
const ENV_FLAGS = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_GENAI_USE_VERTEXAI',
].flatMap(name => ['-u', name])

const line = (event: object) => JSON.stringify(event) + '\n'
const started = line({ event: 'init', conversation_id: CONVERSATION, init: { model: MODEL } })
const toolStep = (state: 'ACTIVE' | 'DONE' | 'ERROR', tool_name: string, message?: string) =>
  line({
    event: 'step_update',
    step_update: { step_type: 'tool', state, tool_name, ...(message ? { tool_info: { error: { message } } } : {}) },
  })
const result = (response: string, extra: object = {}) =>
  line({
    event: 'result',
    result: { status: 'SUCCESS', response, conversation_id: CONVERSATION, duration_seconds: 12.4, ...extra },
  })

const spawnInput = (extra: Partial<AgentSpawnInput> = {}): AgentSpawnInput => ({
  tool_use_id: 'toolu_1',
  prompt: 'Do the task.',
  description: 'A task',
  subagentType: TYPE,
  provider: PROVIDER,
  parentModel: 'claude-fable-5-2',
  background: false,
  fork: false,
  ...extra,
})
const reportInput = (agentId: string, extra: Partial<AgentReportInput> = {}): AgentReportInput => ({
  agentId,
  subagentType: TYPE,
  provider: PROVIDER,
  status: 'completed',
  text: 'Text that the wrapper model wrote.',
  ...extra,
})

const memoryStore = (on: On, entries: Record<string, unknown>) => {
  const kept = new Map(Object.entries(entries))
  on('store.get', (_, e) => ({ value: kept.get(e.key) }))
  on('store.set', (_, e) => {
    kept.set(e.key, e.value)
    return { value: undefined }
  })
  on('store.delete', (_, e) => {
    kept.delete(e.key)
    return { value: undefined }
  })
  on('store.keys', () => ({ value: [...kept.keys()] }))
  return kept
}

type World = { agentIds?: string[]; stored?: Record<string, unknown>; now?: number }

// Stands for the engine: it starts each agent under the next id of agentIds, and answers each agy run with child.
const engine = (on: On, { agentIds = [], stored = {}, now = 0 }: World = {}) => {
  mock.clock(on, { now })
  const kept = memoryStore(on, stored)
  const spawns: AgentSpawnInput[] = []
  const runs: ProcessSpawnRequest[] = []
  const child: { stdout: string[]; stderr: string; code: number | null; signal: string | null } = {
    stdout: [],
    stderr: '',
    code: 0,
    signal: null,
  }
  on('agent.spawn', (_, e) => {
    spawns.push(e)
    return { model: e.model ?? e.parentModel, agentId: e.resume?.agentId ?? agentIds.shift() }
  })
  on('agent.report', (_, e) => ({ text: e.text }))
  on('process.spawn', async function* (_, e) {
    runs.push(e)
    for (const text of child.stdout) yield { stream: 'stdout', text } satisfies ProcessSpawnChunk
    if (child.stderr) yield { stream: 'stderr', text: child.stderr } satisfies ProcessSpawnChunk
    return { value: { code: child.code, signal: child.signal } }
  })
  return { spawns, runs, child, kept }
}

// The typed call does not type-check in a session with several hundred MCP tools (TS2589, 2026-12-01).
const callRun = ($: { tool: { call: (input: never) => Promise<{ result?: unknown }> } }, agentId?: string) =>
  $.tool.call({ tool: TOOL, ...(agentId === undefined ? {} : { agentId }) } as never)

const promptOf = (run: ProcessSpawnRequest | undefined) => run?.argv[run.argv.indexOf('-p') + 1]

test('session start registers the tool and one agent type for each effort', async ($, on) => {
  const registeredTools: string[] = []
  const agents: { name: string; tools: unknown; model: unknown }[] = []
  engine(on)
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('tool.register', (_, e) => {
    registeredTools.push(e.name)
    return { value: { tool: 'mcp__agy__' + e.name } }
  })
  on('agent.register', (_, e) => {
    agents.push({ name: e.name, tools: e.tools, model: e.model })
    return { value: { agent: 'agy:' + e.name } }
  })

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  expect(registeredTools).toEqual(['run'])
  expect(agents).toEqual(
    ['low', 'medium', 'high', 'xhigh'].map(effort => ({
      name: 'gemini-4-neon-' + effort,
      tools: [TOOL],
      model: 'haiku',
    })),
  )
})

test('session start deletes a stored conversation after 30 days', async ($, on) => {
  const now = 100 * DAY_MS
  const { kept } = engine(on, {
    now,
    stored: {
      'conversation:old': { model: MODEL, conversationId: 'c-old', at: now - 30 * DAY_MS - 1 },
      'conversation:recent': { model: MODEL, conversationId: 'c-recent', at: now - 30 * DAY_MS },
      unrelated: 1,
    },
  })
  on('session.start', (_, e) => ({ cwd: e.cwd }))
  on('tool.register', () => ({ value: { tool: TOOL } }))
  on('agent.register', (_, e) => ({ value: { agent: 'agy:' + e.name } }))

  await $.session.start({ cwd: '/', surface: 'terminal', isInteractive: true })

  expect([...kept.keys()]).toEqual(['conversation:recent', 'unrelated'])
})

test('a new agent runs agy on the brief, and its report is the agy response with a footer', async ($, on) => {
  const { spawns, runs, child, kept } = engine(on, { agentIds: ['first-1'], now: 5000 })
  child.stdout = [
    started,
    toolStep('ACTIVE', 'run_command'),
    toolStep('DONE', 'run_command'),
    result('  The work is done.\n'),
  ]

  const spawned = await $.agent.spawn(spawnInput({ cwd: '/repo' }))
  expect(spawned.deny).toBeUndefined()
  expect(spawns[0]?.model).toBe('haiku')
  expect(spawns[0]?.prompt).toBe('Call ' + TOOL + ' now.')

  const called = await callRun($ as never, 'first-1')
  const report = 'The work is done.\n\n---\nagy: ' + MODEL + ', conversation ' + CONVERSATION + ', 1 tool calls, 12 s'
  expect(called.result).toBe(report)

  const prompt = promptOf(runs[0])
  expect(runs).toHaveLength(1)
  expect(runs[0]?.argv).toEqual([
    '/usr/bin/env',
    ...ENV_FLAGS,
    'agy',
    '-p',
    prompt,
    '--output-format',
    'stream-json',
    '--model',
    MODEL,
    '--dangerously-skip-permissions',
  ])
  expect(prompt).toMatch(/^You are an engineering subagent that runs on gemini-4-neon-high\./)
  expect(prompt?.endsWith('Brief:\n\nDo the task.')).toBe(true)
  expect(runs[0]?.cwd).toBe('/repo')
  expect(runs[0]?.env).toEqual({ AGY_CLI_DISABLE_AUTO_UPDATE: '1' })

  expect((await $.agent.report(reportInput('first-1'))).text).toBe(report)
  expect(kept.get('conversation:first-1')).toEqual({
    model: MODEL,
    cwd: '/repo',
    conversationId: CONVERSATION,
    at: 5000,
  })
})

test('a message to a finished agent continues its conversation with the message alone', async ($, on) => {
  const { runs, child } = engine(on, { agentIds: ['second-1'] })
  child.stdout = [started, result('First report.')]
  await $.agent.spawn(spawnInput())
  await callRun($ as never, 'second-1')

  child.stdout = [result('Second report.')]
  const resumed = await $.agent.spawn(spawnInput({ prompt: 'Now do the next part.', resume: { agentId: 'second-1' } }))
  expect(resumed.deny).toBeUndefined()
  const called = await callRun($ as never, 'second-1')

  expect(runs[1]?.argv.slice(-2)).toEqual(['--conversation', CONVERSATION])
  expect(promptOf(runs[1])).toBe('Now do the next part.')
  expect(called.result).toMatch(/^Second report\.\n\n---\nagy: /)
  expect((await $.agent.report(reportInput('second-1'))).text).toBe(called.result)
})

test('after a reload, a message continues the conversation that the store holds', async ($, on) => {
  const { runs, child } = engine(on, {
    stored: { 'conversation:kept-1': { model: MODEL, cwd: '/repo', conversationId: 'c-kept', at: 0 } },
  })
  child.stdout = [result('Report after the reload.', { conversation_id: 'c-kept' })]

  const resumed = await $.agent.spawn(spawnInput({ prompt: 'Continue.', resume: { agentId: 'kept-1' } }))
  expect(resumed.deny).toBeUndefined()
  await callRun($ as never, 'kept-1')

  expect(runs[0]?.argv.slice(-2)).toEqual(['--conversation', 'c-kept'])
  expect(runs[0]?.argv.slice(-5, -3)).toEqual(['--model', MODEL])
  expect(promptOf(runs[0])).toBe('Continue.')
  expect(runs[0]?.cwd).toBe('/repo')
})

test('a message to an agent with no stored conversation is refused', async ($, on) => {
  const { spawns } = engine(on)

  const resumed = await $.agent.spawn(spawnInput({ prompt: 'Continue.', resume: { agentId: 'unknown-1' } }))

  expect(resumed.deny).toMatch(/no Antigravity conversation is stored/)
  expect(spawns).toEqual([])
})

test('the footer lists each tool call that failed or that a hook denied', async ($, on) => {
  const { child } = engine(on, { agentIds: ['denied-1'] })
  child.stdout = [
    started,
    toolStep('ERROR', 'run_command', 'Denied by a hook: the command names a credential file.'),
    toolStep('DONE', 'view_file'),
    result('I could not read the file. The rest is done.'),
  ]
  await $.agent.spawn(spawnInput())

  const called = await callRun($ as never, 'denied-1')

  expect(called.result).toBe(
    [
      'I could not read the file. The rest is done.',
      '',
      '---',
      'agy: ' + MODEL + ', conversation ' + CONVERSATION + ', 1 tool calls, 12 s',
      'Tool calls that failed or that a hook denied. The run continued after each:',
      '- run_command: Denied by a hook: the command names a credential file.',
    ].join('\n'),
  )
})

test('a stream line that spans two pieces of output is read as one line', async ($, on) => {
  const { child } = engine(on, { agentIds: ['split-1'] })
  const whole = started + toolStep('DONE', 'view_file') + result('Done.').trimEnd()
  child.stdout = [whole.slice(0, 70), whole.slice(70, 200), whole.slice(200)]
  await $.agent.spawn(spawnInput())

  const called = await callRun($ as never, 'split-1')

  expect(called.result).toBe('Done.\n\n---\nagy: ' + MODEL + ', conversation ' + CONVERSATION + ', 1 tool calls, 12 s')
})

test('a run that fails gives the status, the exit code and stderr as the report', async ($, on) => {
  const { child } = engine(on, { agentIds: ['failed-1'] })
  child.stdout = [started]
  child.stderr = 'Error: not signed in.\n'
  child.code = 1
  await $.agent.spawn(spawnInput())

  const called = await callRun($ as never, 'failed-1')

  expect(called.result).toBe(
    [
      'agy did not complete the task: status none, exit code 1, signal null.',
      'stderr: Error: not signed in.',
      '---\nagy: ' + MODEL + ', conversation ' + CONVERSATION + ', 0 tool calls, 0 s',
    ].join('\n\n'),
  )
  expect((await $.agent.report(reportInput('failed-1'))).text).toBe(called.result)
})

test('a run that exits 0 with an empty response is not complete', async ($, on) => {
  const { child } = engine(on, { agentIds: ['empty-1'] })
  child.stdout = [started, result('  ', { status: 'ERROR', error: { message: 'quota' } })]
  await $.agent.spawn(spawnInput())

  const called = await callRun($ as never, 'empty-1')

  expect(called.result).toMatch(
    /^agy did not complete the task: status ERROR, exit code 0, signal null\.\n\nError: \{"message":"quota"\}\n\n---\n/,
  )
})

test('a run that exits non-zero after a response is not complete, and the report keeps the response', async ($, on) => {
  const { child } = engine(on, { agentIds: ['killed-1'] })
  child.stdout = [started, result('Half of the work is done.')]
  child.code = null
  child.signal = 'SIGTERM'
  await $.agent.spawn(spawnInput())

  const called = await callRun($ as never, 'killed-1')

  expect(called.result).toMatch(
    /^agy did not complete the task: status SUCCESS, exit code null, signal SIGTERM\.\n\nPartial response:\nHalf of the work is done\.\n\n---\n/,
  )
})

test('an agent that ends with no tool call reports that agy did not run', async ($, on) => {
  const { runs } = engine(on, { agentIds: ['idle-1'] })
  await $.agent.spawn(spawnInput())

  const reported = await $.agent.report(reportInput('idle-1'))

  expect(reported.text).toBe(
    'agy did not run: the agent ended without a call to ' + TOOL + '.\n\nText that the wrapper model wrote.',
  )
  expect(runs).toEqual([])
})

test('a call from the main conversation or from another agent starts no run', async ($, on) => {
  const { runs } = engine(on)

  const fromMain = await callRun($ as never)
  const fromOther = await callRun($ as never, 'other-1')

  expect(fromMain.result).toMatch(/^agy: only an agy:gemini-4-neon-<effort> agent can call this tool\./)
  expect(fromOther.result).toBe(fromMain.result)
  expect(runs).toEqual([])
})

test('the spawn and the report of another agent type pass unchanged', async ($, on) => {
  const { spawns } = engine(on, { agentIds: ['explore-1'] })
  const input = spawnInput({ subagentType: 'Explore', provider: { plugin: 'engine', tier: 'core' } })

  await $.agent.spawn(input)
  const reported = await $.agent.report(reportInput('explore-1', { subagentType: 'Explore', text: 'Found it.' }))

  expect(spawns).toEqual([input])
  expect(reported.text).toBe('Found it.')
})
