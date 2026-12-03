export type AgyStepState = 'ACTIVE' | 'DONE' | 'ERROR'

// One tool call of an agy run, by its step_index in the stream.
export type AgyStep = {
  index: number
  tool: string
  // The main argument of the call on one line, such as the command or the path.
  detail: string
  state: AgyStepState
  error?: string
  seconds?: number
}

// What the run row draws while agy runs and after it ends.
export type AgyRun = {
  model: string
  // The newest steps only. `dropped` counts the older steps that the list does not keep.
  steps: AgyStep[]
  dropped: number
  toolCalls: number
  tokens: number
  // The end of the response text that agy streamed so far.
  response: string
  seconds?: number
  isEnded: boolean
}

declare module 'claude-code' {
  interface PluginState {
    agy: {
      // By the tool_use_id of the mcp__agy__run call.
      run: StateFamily<AgyRun | null>
      // By the agent id: the label of the agent's row while its agy run continues.
      activity: StateFamily<string | null>
    }
  }
}
