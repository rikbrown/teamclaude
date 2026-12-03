import type { AgyRun, AgyStep, AgyStepState } from '../types'

export type StreamEvent = {
  event?: string
  conversation_id?: string
  step_update?: {
    step_index?: number
    step_type?: string
    state?: string
    tool_name?: string
    text_delta?: string
    duration_seconds?: number
    usage?: { total_tokens?: number }
    tool_info?: { parameters?: Record<string, unknown>; error?: { message?: string } }
  }
  result?: { status?: string; response?: string; error?: unknown; conversation_id?: string; duration_seconds?: number }
}

const MAX_STEPS = 200
const RESPONSE_TAIL = 600
const DETAIL_KEYS = [
  'CommandLine',
  'TargetFile',
  'AbsolutePath',
  'Path',
  'SearchPath',
  'DirectoryPath',
  'Query',
  'Pattern',
  'Url',
]
const STATES = new Set<string>(['ACTIVE', 'DONE', 'ERROR'])

// The text of the latest model step that wrote text, by its step_index.
export type Reply = { index: number; text: string }

export const emptyReply = (): Reply => ({ index: -1, text: '' })

export const trackReply = (reply: Reply, event: StreamEvent) => {
  const step = event.step_update
  if (step?.step_type !== 'agent_response' || !step.text_delta) return
  const index = step.step_index ?? -1
  if (index !== reply.index) {
    reply.index = index
    reply.text = ''
  }
  reply.text += step.text_delta
}

// agy's result.response joins the text of every model step, notes written between tool calls too. The report is the text
// of the last step; the whole response stays where the stream does not end with that text.
export const reportOf = (response: string, reply: Reply) => {
  const whole = response.trim()
  const last = reply.text.trim()
  return last && whole.endsWith(last) ? last : whole
}

export const emptyRun = (model: string): AgyRun => ({
  model,
  steps: [],
  dropped: 0,
  toolCalls: 0,
  tokens: 0,
  response: '',
  isEnded: false,
})

// agy output can echo file or command text: drop escape sequences and control characters before the terminal draws it.
const CONTROL = /\u001b\[[0-?]*[ -/]*[@-~]|\u001b\][^\u0007\u001b]*(?:\u0007|\u001b\\)?|[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/g

export const printable = (text: string) => text.replace(CONTROL, '')

export const oneLine = (text: string) => printable(text).replace(/\s+/g, ' ').trim()

export const detailOf = (parameters: Record<string, unknown> | undefined) => {
  if (!parameters) return ''
  const key = DETAIL_KEYS.find(name => typeof parameters[name] === 'string')
  const value = key ? parameters[key] : Object.values(parameters).find(item => typeof item === 'string')
  return typeof value === 'string' ? oneLine(value) : ''
}

// Applies one stream event to the run. Returns true when the change is a step that started or ended, which the row
// draws at once; a text delta or a usage figure can wait for the next flush.
export const applyEvent = (run: AgyRun, event: StreamEvent): boolean => {
  const step = event.step_update
  if (!step) return false
  if (step.step_type === 'agent_response') {
    if (step.text_delta) run.response = (run.response + printable(step.text_delta)).slice(-RESPONSE_TAIL)
    if (step.state === 'DONE') run.tokens += step.usage?.total_tokens ?? 0
    return false
  }
  if (step.step_type !== 'tool' || !step.state || !STATES.has(step.state)) return false
  const state = step.state as AgyStepState
  const index = step.step_index ?? -1
  const found = run.steps.findLast(item => item.index === index)
  const next: AgyStep = {
    ...(found ?? { index, tool: oneLine(step.tool_name ?? '') || 'tool', detail: '' }),
    state,
    detail: detailOf(step.tool_info?.parameters) || found?.detail || '',
    ...(state === 'ERROR' ? { error: oneLine(step.tool_info?.error?.message ?? 'error') } : {}),
    ...(step.duration_seconds === undefined ? {} : { seconds: step.duration_seconds }),
  }
  if (found) run.steps[run.steps.indexOf(found)] = next
  else run.steps.push(next)
  if (state === 'DONE') run.toolCalls += 1
  if (run.steps.length > MAX_STEPS) {
    run.dropped += run.steps.length - MAX_STEPS
    run.steps = run.steps.slice(-MAX_STEPS)
  }
  return true
}

export const activityOf = (run: AgyRun) => {
  const last = run.steps.at(-1)
  if (!last) return `${run.model}: working`
  return oneLine(`${last.tool} ${last.detail}`)
}

export const clip = (text: string, width: number) =>
  text.length <= width ? text : `${text.slice(0, Math.max(0, width - 1))}…`

export const formatSeconds = (seconds: number) => {
  const whole = Math.round(seconds)
  if (whole < 60) return `${whole}s`
  return `${Math.floor(whole / 60)}m ${whole % 60}s`
}

export const formatTokens = (tokens: number) => (tokens < 1000 ? `${tokens}` : `${Math.round(tokens / 1000)}k`)

export const summaryOf = (run: AgyRun) =>
  [
    run.model,
    `${run.toolCalls} tool ${run.toolCalls === 1 ? 'call' : 'calls'}`,
    `${formatTokens(run.tokens)} tokens`,
    ...(run.seconds === undefined ? [] : [formatSeconds(run.seconds)]),
  ].join(' · ')
