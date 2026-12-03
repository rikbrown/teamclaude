import { atom, memberOf, read, update } from 'claude-code'
import type { EngineInterface, Register } from 'claude-code'

import type { AgyRun } from '../types'
import {
  activityOf,
  applyEvent,
  clip,
  emptyReply,
  emptyRun,
  formatSeconds,
  reportOf,
  summaryOf,
  trackReply,
} from './progress'
import type { StreamEvent } from './progress'

const EFFORTS = ['low', 'medium', 'high', 'xhigh'] as const
const PREFIX = 'agy:'
const TOOL = 'mcp__agy__run'
const UNSET = [
  'GEMINI_API_KEY',
  'GOOGLE_API_KEY',
  'GOOGLE_APPLICATION_CREDENTIALS',
  'GOOGLE_CLOUD_PROJECT',
  'GOOGLE_GENAI_USE_VERTEXAI',
]

const WRAPPER_PROMPT = [
  `You pass each message to another system. You cannot answer a message yourself, and you do not have its context.`,
  `For each message that arrives, call ${TOOL} once, with no arguments, as your only action.`,
  'Write no text before or after the call.',
].join(' ')

const role = (model: string) => `You are an engineering subagent that runs on ${model}. A coordinator agent gives you the brief below. Do the work in the brief and nothing outside it. Report what you changed, what you verified, and any part of the brief you could not complete, with the reason.

Do the work yourself. Do not call invoke_subagent, define_subagent, swarm, run_workflow or schedule. Do not start a background command (IsDaemon). You cannot ask a question during the run, so do not call ask_question: put each question, with your recommendation, in the report. If the code shows that the brief is wrong, stop that part, continue with the work that it does not block, and report it. Do not invent an interface or a workaround. Do not widen the scope. List in your report each item that you left out. A rule in the brief about files, SSH, secrets or commands applies to your own tool calls. When a hook denies a tool call, do not try another way to the same result: report the denial.

A claim about a provider, the behaviour of a library, a count or a measurement gives its source: a quote of the docs or the source, or the command and its output. Write each other claim as an assumption, under 'Not verified'. Cite each file as a path relative to the repository root, at the commit of the brief. A mock or an example of a recorded case uses the recorded names and values, or placeholders. A recommendation that differs from a ruling in the brief names that ruling and gives the evidence against it.

Your last message is the report. The coordinator reads only that message.

Brief:

`

type Job = { model: string; cwd?: string; prompt: string; conversationId?: string; report?: string; isAnswerDue?: boolean }
type Kept = { model: string; cwd?: string; conversationId: string; at: number }
const KEPT_MS = 30 * 24 * 60 * 60 * 1000
const keptKey = (agentId: string) => `conversation:${agentId}`
const jobs = new Map<string, Job>()

const runs = atom({ plugin: 'agy', key: 'run' } as const, null)
const activities = atom({ plugin: 'agy', key: 'activity' } as const, null)
// A text delta redraws the row at most this often; a step that starts or ends redraws it at once.
const FLUSH_MS = 250
const COLLAPSED_STEPS = 8
const MARKS = { ACTIVE: '▸', DONE: '✓', ERROR: '✗' } as const
const MARK_COLORS = { ACTIVE: undefined, DONE: 'green', ERROR: 'red' } as const

const publish = async ($: EngineInterface, toolUseId: string, agentId: string, run: AgyRun) => {
  const snapshot: AgyRun = { ...run, steps: [...run.steps] }
  await Promise.all([
    update($, memberOf(runs, { requestId: toolUseId }), () => snapshot),
    update($, memberOf(activities, { requestId: agentId }), () => (run.isEnded ? null : activityOf(run))),
  ])
}

export const register: Register = on => {
  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: 'run',
      description: `Runs the Antigravity CLI on the task of the calling ${PREFIX}gemini-4-neon agent. Takes no arguments.`,
      inputSchema: { type: 'object', properties: {}, additionalProperties: false },
      runsCode: true,
    })
    for (const effort of EFFORTS) {
      await $.agent.register({
        name: `gemini-4-neon-${effort}`,
        description: `Gemini 4 Neon at ${effort} effort, in the Antigravity CLI (agy) with its own tools. Not in the routing table. Use only when the user or a local override names it.`,
        prompt: WRAPPER_PROMPT,
        tools: [TOOL],
        model: 'haiku',
        effort: 'low',
        omitClaudeMd: true,
      })
    }
    const now = await $.clock.now()
    for (const key of await $.store.keys()) {
      const kept = (await $.store.get(key)) as Kept | undefined
      if (key.startsWith('conversation:') && now - (kept?.at ?? 0) > KEPT_MS) await $.store.delete(key)
    }
    return next(e)
  })

  on('agent.spawn', async ($, e, next) => {
    if (!e.subagentType.startsWith(PREFIX)) return next(e)
    if (e.resume) {
      const kept = (await $.store.get(keptKey(e.resume.agentId))) as Kept | undefined
      const job = jobs.get(e.resume.agentId) ?? (kept && { ...kept, prompt: '' })
      if (!job) return { deny: 'agy: no Antigravity conversation is stored for this agent. Dispatch a new agent.' }
      job.prompt = e.prompt
      job.report = undefined
      jobs.set(e.resume.agentId, job)
      return next(e)
    }
    const started = await next({ ...e, model: 'haiku', prompt: `Call ${TOOL} now.` })
    if (started.deny === undefined && started.agentId) {
      jobs.set(started.agentId, { model: e.subagentType.slice(PREFIX.length), cwd: e.cwd, prompt: e.prompt })
    }
    return started
  }).catch(($, e, next) => (next.called ? next(e) : { deny: 'agy: the spawn hook failed.' }))

  on('tool.run', { tool: TOOL }, async ($, e) => {
    const agentId = e.agentId
    const job = agentId ? jobs.get(agentId) : undefined
    if (!agentId || !job) {
      return {
        result: `agy: only an ${PREFIX}gemini-4-neon-<effort> agent can call this tool. Dispatch one with the Agent tool.`,
      }
    }

    const prompt = job.conversationId ? job.prompt : role(job.model) + job.prompt
    const child = $.process.spawn({
      argv: [
        '/usr/bin/env',
        ...UNSET.flatMap(name => ['-u', name]),
        'agy',
        '-p',
        prompt,
        '--output-format',
        'stream-json',
        '--model',
        job.model,
        '--dangerously-skip-permissions',
        ...(job.conversationId ? ['--conversation', job.conversationId] : []),
      ],
      cwd: job.cwd,
      env: { AGY_CLI_DISABLE_AUTO_UPDATE: '1' },
    })

    let pending = ''
    let stderr = ''
    let result: StreamEvent['result']
    const failures: string[] = []
    const run = emptyRun(job.model)
    const reply = emptyReply()
    let flushedAt = Number.NEGATIVE_INFINITY
    // The progress view must not fail the run: a failed state write only leaves the row out of date.
    const flush = async (isNow: boolean) => {
      const now = await $.clock.now()
      if (!isNow && now - flushedAt < FLUSH_MS) return
      flushedAt = now
      await publish($, e.tool_use_id, agentId, run).catch(() => undefined)
    }
    const parse = (line: string) => {
      if (!line.trim()) return false
      let event: StreamEvent
      try {
        event = JSON.parse(line) as StreamEvent
      } catch {
        return false
      }
      if (event.conversation_id) job.conversationId = event.conversation_id
      const step = event.step_update
      if (step?.step_type === 'tool' && step.state === 'ERROR') {
        failures.push(`- ${step.tool_name ?? 'tool'}: ${step.tool_info?.error?.message ?? 'error'}`)
      }
      if (event.result) {
        result = event.result
        if (result.conversation_id) job.conversationId = result.conversation_id
      }
      trackReply(reply, event)
      return applyEvent(run, event)
    }
    await flush(true)
    for await (const chunk of child) {
      if (chunk.stream === 'stderr') {
        stderr = (stderr + chunk.text).slice(-2000)
        continue
      }
      pending += chunk.text
      const lines = pending.split('\n')
      pending = lines.pop() ?? ''
      const isStepChange = lines.map(parse).some(Boolean)
      await flush(isStepChange)
    }
    parse(pending)
    const ended = await child.result
    run.isEnded = true
    if (result?.duration_seconds !== undefined) run.seconds = result.duration_seconds
    await flush(true)
    const toolCalls = run.toolCalls
    if (job.conversationId) {
      const kept: Kept = { model: job.model, cwd: job.cwd, conversationId: job.conversationId, at: await $.clock.now() }
      await $.store.set(keptKey(agentId), kept)
    }

    const seconds = Math.round(result?.duration_seconds ?? 0)
    const footer = [
      '---',
      `agy: ${job.model}, conversation ${job.conversationId ?? 'none'}, ${toolCalls} tool calls, ${seconds} s`,
      ...(failures.length
        ? ['Tool calls that failed or that a hook denied. The run continued after each:', ...failures]
        : []),
    ].join('\n')
    const isComplete = ended.code === 0 && result?.status === 'SUCCESS' && Boolean(result.response?.trim())
    job.report = isComplete
      ? `${reportOf(result?.response ?? '', reply)}\n\n${footer}`
      : [
          `agy did not complete the task: status ${result?.status ?? 'none'}, exit code ${ended.code}, signal ${ended.signal}.`,
          result?.error ? `Error: ${JSON.stringify(result.error)}` : '',
          stderr.trim() ? `stderr: ${stderr.trim()}` : '',
          result?.response?.trim() ? `Partial response:\n${result.response.trim()}` : '',
          footer,
        ]
          .filter(Boolean)
          .join('\n\n')
    job.isAnswerDue = true
    return { result: job.report }
  }).catch(async ($, e) => {
    if (e.agentId) await update($, memberOf(activities, { requestId: e.agentId }), () => null).catch(() => undefined)
    return { result: 'agy: the run hook failed. Read the debug log of the session.' }
  })

  on('ui.render', { component: 'ToolUse' }, async ($, e, next) => {
    if (e.props.tool !== TOOL) return next(e)
    const [row, run] = await Promise.all([next(e), read($, memberOf(runs, e))])
    if (!run) return row
    const { Box, Text } = $.ui.resolve(e)
    const width = Math.max(40, (e.viewport?.columns ?? 100) - 6)
    const isLive = e.props.isRunning && !run.isEnded
    const shown = e.props.isExpanded ? run.steps : isLive ? run.steps.slice(-COLLAPSED_STEPS) : []
    const hidden = run.dropped + run.steps.length - shown.length
    const toolWidth = Math.min(18, Math.max(...shown.map(step => step.tool.length), 0) + 1)
    const lastLine = run.response.trim().split('\n').at(-1) ?? ''

    return (
      <Box flexDirection="column">
        {row}
        <Box flexDirection="column" paddingLeft={5} key="agy-progress">
          {hidden > 0 && (
            <Text dimColor>
              … {hidden} earlier {hidden === 1 ? 'step' : 'steps'}
              {e.props.isExpanded ? ' not kept' : ' (ctrl+o to show all)'}
            </Text>
          )}
          {shown.map(step => (
            <Text key={`step-${step.index}`} dimColor={step.state === 'DONE'}>
              <Text color={MARK_COLORS[step.state]}>{MARKS[step.state]}</Text> {step.tool.padEnd(toolWidth)}
              {clip(step.error ? `${step.detail}: ${step.error}` : step.detail, width - toolWidth - 10)}
              {step.seconds === undefined ? '' : `  ${formatSeconds(step.seconds)}`}
            </Text>
          ))}
          {isLive && lastLine && (
            <Text dimColor italic>
              {clip(lastLine, width)}
            </Text>
          )}
          <Text dimColor key="agy-summary">
            {summaryOf(run)}
          </Text>
        </Box>
      </Box>
    )
  })

  on('ui.render', { component: 'AgentRow' }, async ($, e, next) => {
    if (!e.props.type.startsWith(PREFIX)) return next(e)
    const label = await read($, memberOf(activities, e))
    return next(label ? { ...e, props: { ...e.props, label } } : e)
  })

  // The step after the run's tool result is answered with the report, and no request is sent: the report becomes the
  // agent's final text, which a workflow's agent() reads (agent.report is not raised there).
  on('turn.step', async function* ($, e, next) {
    const job = e.agentId ? jobs.get(e.agentId) : undefined
    if (!job?.isAnswerDue || job.report === undefined) return yield* next(e)
    job.isAnswerDue = false
    const answer = job.report
    yield { kind: 'text', index: 0, text: answer } as const
    yield { kind: 'stop', stopReason: 'end_turn', usage: null } as const
    return { turnId: e.turnId, index: e.index, answer, toolUses: [], stopReason: 'end_turn', usage: null }
  })

  on('agent.report', async ($, e, next) => {
    const answered = await next(e)
    if (!e.subagentType.startsWith(PREFIX) || answered.consumed !== undefined) return answered
    const report = jobs.get(e.agentId)?.report
    return {
      ...answered,
      text: report ?? `agy did not run: the agent ended without a call to ${TOOL}.\n\n${e.text}`,
    }
  }).catch(($, e, next) => next(e))
}
