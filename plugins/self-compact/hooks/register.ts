import type { EngineInterface, Register, Timer } from 'claude-code'

const TOOL = 'compact'
const COMPACT_TOOL = 'mcp__self-compact__compact'
const PLUGIN = 'self-compact'

// The reminder starts this many tokens below the engine's auto-compaction threshold, and repeats after each step.
const NUDGE_MARGIN_TOKENS = 45_000
const NUDGE_STEP_TOKENS = 15_000
// When the engine does not give its threshold. With `CLAUDE_CODE_AUTO_COMPACT_WINDOW=300000` it compacts at about 267k.
const FALLBACK_NUDGE_TOKENS = 220_000
const FALLBACK_AUTO_COMPACT_TOKENS = 265_000

// Queued prompts (task notifications, peer messages, typed prompts) start within about 20–270 ms of compaction end.
// Waiting briefly before submitting our own wake-up lets any queued prompt take the resume as context, so nothing is
// ever placed in the visible prompt queue during a busy loop.
const IDLE_WAKE_DELAY_MS = 350

// The summary is written at about 290 characters per second, so its length sets the time that a compaction takes.
const SUMMARY_LIMIT_INSTRUCTION =
  'Keep the summary under 5,000 words. Drop finished work and the history of earlier summaries; keep open tasks, ' +
  'decisions, identifiers and paths that the open work needs.'

const TOOL_DESCRIPTION =
  'Compacts this conversation, the same as the person typing /compact. The compaction runs after the current turn ' +
  'ends, so after the call write one short line, such as "Compacting.", and end your turn. Use it when the context ' +
  'is large and the work so far can be summarised. A long summary takes minutes to write, so ask for a short one. ' +
  'Before the call, write each fact that must outlive this session to a ticket, a notes file or memory: do not keep ' +
  'it only in the summary. `instructions` tells the summariser what to keep and what to drop. `resume` is a prompt ' +
  'sent to you as a new turn after the compaction, so you can continue the work; leave it out to wait for the person.'

const INSTRUCTIONS_DESCRIPTION =
  'What the summary must keep and drop, as typed after /compact. Keep the open tasks, decisions, identifiers and ' +
  'paths that the open work needs. Drop finished work, merged pull requests, resolved questions and the history of ' +
  'earlier summaries. Ask for a summary of at most 5,000 words. Write at most about 1,500 characters.'

const optionalText = (value: unknown) =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined

const compactArgs = (instructions: string | undefined) =>
  instructions === undefined ? SUMMARY_LIMIT_INSTRUCTION : `${instructions}\n\n${SUMMARY_LIMIT_INSTRUCTION}`

const ENGINE_COMPACTED_NOTE =
  'The self-compact plugin did not compact this conversation: the engine compacted it first, after your call. Your ' +
  'compact `instructions` were not applied.'

const resumeContext = (resume: string) =>
  `The self-compact plugin compacted this conversation at your request. Your resume prompt follows. Do it after you ` +
  `deal with the message above:\n\n${resume}`

const engineResumeContext = (resume: string) =>
  `${ENGINE_COMPACTED_NOTE} Your resume prompt follows. Do it after you deal with the message above:\n\n${resume}`

const formatResumeContext = (resume: PendingResume) =>
  resume.isEngineCompaction ? engineResumeContext(resume.text) : resumeContext(resume.text)

const formatOwnResume = (resume: PendingResume) =>
  resume.isEngineCompaction ? `${ENGINE_COMPACTED_NOTE}\n\n${resume.text}` : resume.text

const contextNudge = (tokens: number, autoCompactTokens: number) =>
  `From the self-compact plugin: context is about ${Math.round(tokens / 1000)}k tokens. Auto-compaction runs at ` +
  `about ${Math.round(autoCompactTokens / 1000)}k. At the next quiet point, call the self-compact \`compact\` tool ` +
  `with \`instructions\` and a \`resume\` prompt. Do not stop in the middle of a step.`

type ContextReading = { tokens: number | undefined; autoCompactTokens: number | undefined }

// `tokens` is the status line's figure: the input tokens of the main conversation's last response; absent before one.
// The threshold can change in a session, for example with the model, so each reading asks for it again.
async function readContext($: EngineInterface): Promise<ContextReading> {
  try {
    const { context } = await $.session.usage({ breakdown: 'summary' })
    return { tokens: context.tokens, autoCompactTokens: context.breakdown?.autoCompactThreshold }
  } catch {
    return { tokens: undefined, autoCompactTokens: undefined }
  }
}

const toastError = ($: EngineInterface, error: unknown) =>
  $.ui.toast(`self-compact: ${error instanceof Error ? error.message : String(error)}`)

type Queued = {
  args: string
  resume: string | undefined
  // Another compaction of the main conversation completed before this one started.
  isPreempted: boolean
  isOvertaken: boolean
  isViaCommand: boolean
}

type PendingResume = {
  text: string
  isEngineCompaction: boolean
}

type State = {
  // Set between the tool call and turn end. Mutually exclusive with `runningCompact`.
  queued: Queued | undefined
  // Set while this plugin's own compaction is in flight, until the compaction itself ends.
  runningCompact: Queued | undefined
  // Armed once compaction ends, until delivered as context or submitted after the settle window.
  pendingResume: PendingResume | undefined
  idleTimer: Timer | undefined
  isTurnRunning: boolean
  // The context size at the last nudge, until the context drops below the nudge point or compacts.
  nudgedAtTokens: number | undefined
}

function cancelIdleWake(state: State) {
  if (state.idleTimer === undefined) return
  state.idleTimer.cancel()
  state.idleTimer = undefined
}

function takePendingResume(state: State): PendingResume | undefined {
  const resume = state.pendingResume
  if (resume === undefined) return undefined
  state.pendingResume = undefined
  cancelIdleWake(state)
  return resume
}

function scheduleIdleWake($: EngineInterface, state: State) {
  cancelIdleWake(state)
  const expected = state.pendingResume
  if (expected === undefined || state.isTurnRunning || state.runningCompact !== undefined) return
  state.idleTimer = $.clock.after(IDLE_WAKE_DELAY_MS, () => {
    state.idleTimer = undefined
    void submitPendingIfIdle($, state, expected)
  })
}

async function submitPendingIfIdle($: EngineInterface, state: State, expected: PendingResume) {
  if (state.pendingResume !== expected || state.isTurnRunning || state.runningCompact !== undefined) return
  const info = await $.session.info().catch(() => undefined)
  if (state.pendingResume !== expected || state.isTurnRunning || state.runningCompact !== undefined) return
  // `waiting` means a permission prompt or dialog waits on the person; `session.state` re-schedules once it clears.
  // Do not gate on `status === 'idle'`: a running background agent reports `busy` even with no main turn running.
  if (info?.state?.status === 'waiting') return
  // Clear before calling `$.prompt.submit`: on Claude Code 2.1.333, a plugin prompt started when idle skips this
  // plugin's own `prompt.submit` hook. `wait: false` starts a new turn when idle, or enters a turn that started in
  // the last millisecond instead of lingering in the idle queue.
  state.pendingResume = undefined
  $.prompt
    .submit({ text: formatOwnResume(expected), wait: false })
    .catch((error: unknown) => toastError($, error))
}

function armResume($: EngineInterface, state: State, resume: PendingResume) {
  state.pendingResume = resume
  scheduleIdleWake($, state)
}

async function takeContextNudge($: EngineInterface, state: State) {
  if (state.queued !== undefined || state.runningCompact !== undefined) return undefined
  const { tokens, autoCompactTokens } = await readContext($)
  if (state.queued !== undefined || state.runningCompact !== undefined) return undefined
  const nudgeAt = autoCompactTokens === undefined ? FALLBACK_NUDGE_TOKENS : autoCompactTokens - NUDGE_MARGIN_TOKENS
  if (tokens === undefined || tokens < nudgeAt) {
    state.nudgedAtTokens = undefined
    return undefined
  }
  if (state.nudgedAtTokens !== undefined && tokens < state.nudgedAtTokens + NUDGE_STEP_TOKENS) return undefined
  state.nudgedAtTokens = tokens
  return contextNudge(tokens, autoCompactTokens ?? FALLBACK_AUTO_COMPACT_TOKENS)
}

const ENGINE_PREEMPTED_SKIP = 'self-compact: the conversation was compacted after the compact tool call.'

function finishOwnCompact($: EngineInterface, state: State, own: Queued, isEngineCompaction: boolean) {
  state.runningCompact = undefined
  state.nudgedAtTokens = undefined
  if (own.resume !== undefined) armResume($, state, { text: own.resume, isEngineCompaction })
}

// Claude Code 2.1.334, 2026-12-02: a prompt waiting at turn end can start first, and `$.session.compact` then rejects.
function startCompact($: EngineInterface, state: State, queued: Queued) {
  state.runningCompact = queued
  $.session
    .compact({ instructions: queued.args })
    .then(result => {
      if (state.runningCompact !== queued) return
      if (result.messages === undefined) state.runningCompact = undefined
      else finishOwnCompact($, state, queued, false)
    })
    .catch((error: unknown) => {
      if (state.runningCompact === queued && queued.isOvertaken) {
        queueCompactCommand($, state, queued)
        return
      }
      if (state.runningCompact === queued) state.runningCompact = undefined
      toastError($, error)
    })
}

function queueCompactCommand($: EngineInterface, state: State, queued: Queued) {
  queued.isViaCommand = true
  $.command
    .run({ command: 'compact', args: queued.args })
    .catch((error: unknown) => toastError($, error))
    .finally(() => {
      if (state.runningCompact === queued) state.runningCompact = undefined
    })
}

export const register: Register = on => {
  const state: State = {
    queued: undefined,
    runningCompact: undefined,
    pendingResume: undefined,
    idleTimer: undefined,
    isTurnRunning: false,
    nudgedAtTokens: undefined,
  }

  on('session.start', async ($, e, next) => {
    await $.tool.register({
      name: TOOL,
      description: TOOL_DESCRIPTION,
      inputSchema: {
        type: 'object',
        properties: {
          instructions: { type: 'string', description: INSTRUCTIONS_DESCRIPTION },
          resume: { type: 'string', description: 'The prompt to send to yourself after the compaction.' },
        },
      },
      isDeferred: false,
    })
    return next(e)
  })

  on('session.state', ($, e, next) => {
    if (
      e.status !== 'waiting' &&
      state.pendingResume !== undefined &&
      !state.isTurnRunning &&
      state.runningCompact === undefined &&
      state.idleTimer === undefined
    ) {
      scheduleIdleWake($, state)
    }
    return next(e)
  })

  on('turn.start', ($, e, next) => {
    if (e.agentId === undefined) {
      state.isTurnRunning = true
      cancelIdleWake(state)
      if (state.runningCompact !== undefined) state.runningCompact.isOvertaken = true
    }
    return next(e)
  })

  // Start `$.session.compact` synchronously on turn end so it runs before the session goes idle and dequeues any
  // waiting prompt. If a waiting prompt starts first, `/compact` queues behind it. If the engine already compacted
  // between the tool call and turn end, skip compacting again and deliver the resume with a note.
  on('turn.complete', ($, e, next) => {
    if (e.agentId !== undefined) return next(e)
    state.isTurnRunning = false
    const queued = state.queued
    if (queued !== undefined) {
      state.queued = undefined
      if (e.isAborted) {
        $.ui.toast('self-compact: the turn was stopped, so the compaction did not run.')
        return next(e)
      }
      if (queued.isPreempted) {
        if (queued.resume !== undefined) {
          armResume($, state, { text: queued.resume, isEngineCompaction: true })
        }
        return next(e)
      }
      startCompact($, state, queued)
      return next(e)
    }
    if (state.pendingResume !== undefined && state.idleTimer === undefined) {
      scheduleIdleWake($, state)
    }
    return next(e)
  })

  // Claude Code 2.1.334, 2026-12-02: `next` resolves only after the `SessionStart:compact` hooks end.
  on('session.compact', async ($, e, next) => {
    if (e.agentId !== undefined || e.trigger === 'precompute') return next(e)
    const running = state.runningCompact
    const own =
      running !== undefined && (running.isViaCommand ? e.instructions === running.args : e.trigger === 'plugin')
        ? running
        : undefined
    if (own?.isPreempted === true) {
      finishOwnCompact($, state, own, true)
      return { skip: ENGINE_PREEMPTED_SKIP }
    }
    const result = await next(e)
    if (result.messages === undefined) return result
    state.nudgedAtTokens = undefined
    if (own !== undefined) {
      if (state.runningCompact === own) finishOwnCompact($, state, own, false)
      return result
    }
    if (state.queued !== undefined) state.queued.isPreempted = true
    if (state.runningCompact !== undefined) state.runningCompact.isPreempted = true
    return result
  })

  // Any non-command prompt that starts after compaction takes the pending resume as context — including `isMeta`
  // prompts such as cross-session peer messages and scheduled triggers — so the plugin never needs to submit a
  // separate wake-up prompt during a busy loop.
  on('prompt.submit', async ($, e, next) => {
    if (e.command) return next(e)
    const isOwn = e.origin.kind === 'plugin' && e.origin.name === PLUGIN
    const context: string[] = []
    if (!isOwn) {
      const due = takePendingResume(state)
      if (due !== undefined) context.push(formatResumeContext(due))
    }
    const nudge = await takeContextNudge($, state)
    if (nudge !== undefined) context.push(nudge)
    return context.length === 0 ? next(e) : next({ ...e, context: [...(e.context ?? []), ...context] })
  })

  // Each tool result of a long turn reaches the model, so the nudge does not wait for the next prompt. If a main
  // turn somehow started without firing `prompt.submit`, the first tool result also delivers any pending resume.
  on('tool.call', async ($, e, next) => {
    const result = await next(e)
    if (e.agentId !== undefined || result.deny !== undefined || e.tool === COMPACT_TOOL) return result
    const context: string[] = []
    const due = takePendingResume(state)
    if (due !== undefined) context.push(formatResumeContext(due))
    const nudge = await takeContextNudge($, state)
    if (nudge !== undefined) context.push(nudge)
    return context.length === 0 ? result : { ...result, context: [...(result.context ?? []), ...context] }
  })

  on('tool.call', { tool: COMPACT_TOOL }, ($, e) => {
    if (e.agentId !== undefined) return { deny: 'Only the main conversation can compact itself.' }
    if (state.queued !== undefined || state.runningCompact !== undefined) {
      return { deny: 'A compaction is already queued for the end of this turn.' }
    }

    const instructions = optionalText(e.instructions)
    const resume = optionalText(e.resume)
    state.queued = {
      args: compactArgs(instructions),
      resume,
      isPreempted: false,
      isOvertaken: false,
      isViaCommand: false,
    }

    // claude-code-proxy reads an empty Codex reply as a lost one: 11 retries, then a 503 (seen 2026-12-18).
    return {
      result:
        'Compaction queued. It runs when this turn ends. Write one short line, such as "Compacting.", then end your ' +
        'turn and start no other work.' +
        (resume === undefined ? '' : ' Your resume prompt follows the compaction as a new turn.'),
    }
  }).catch(($, e, next) => (next.called ? next(e) : { deny: 'self-compact: the compaction could not be queued.' }))
}
