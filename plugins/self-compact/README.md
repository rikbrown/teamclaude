# self-compact

This mod gives Claude a `compact` tool (`mcp__self-compact__compact`). Claude calls it to compact its own session,
the same as when you type `/compact`. Then a prompt that Claude wrote continues the work without you.

When the main conversation comes within 45,000 tokens of the engine's auto-compaction point, the mod also tells Claude
to compact itself at the next quiet point, before auto-compaction starts in the middle of a task.

It is a Claude Code **mod**: a plugin of function hooks. Mods are an early-access feature, so a Claude
Code update can change the API under it. Tested on Claude Code 2.1.334.

## Install

```
/plugin marketplace add rikbrown/teamclaude
/plugin install self-compact@rikclaude
```

Pick **user** scope.

## Use

The tool has two optional inputs:

- `instructions`: what the summary must keep and drop, as typed after `/compact`.
- `resume`: the prompt that continues the work after the compaction. Without it, the session waits for you.

## Summary length

A compaction takes the time that the summarizer needs to write the summary, about 290 characters a second. Each summary
also keeps the one before it, so in a long session the summary grows unless something drops the old parts. The tool's
description tells Claude to ask for a summary of at most 5,000 words, to say what to keep and what to drop, to keep
`instructions` under about 1,500 characters, and to write facts that must outlive the session to a ticket, a notes file
or memory before the call. The mod also adds this sentence after the `instructions` it passes to the compaction:

> Keep the summary under 5,000 words. Drop finished work and the history of earlier summaries; keep open tasks,
> decisions, identifiers and paths that the open work needs.

You can ask for it in plain words, for example "compact yourself, keep the plan, then carry on with step 3".

## How it works

A compaction cannot start while a turn runs, and a tool call always runs inside a turn. The tool records the request
and tells Claude to write one short line and end its turn. An empty reply would also end the turn, but
claude-code-proxy reads an empty Codex reply as a lost one, retries it 11 times and then fails with a 503. When the
main conversation's turn ends, the mod calls `$.session.compact` synchronously before the session goes idle, so the
compaction starts ahead of any prompt waiting in the queue. If you stop the turn, the compaction does not run.

A prompt that waits at turn end can still start first. Then `$.session.compact` fails because a turn runs, and the mod
runs `/compact` with the same instructions. The engine runs that command when the turn ends. The mod tries it once.

### Resume delivery

The mod does not place a resume prompt in the queue while the compaction runs. The engine starts no prompt, typed or
submitted, until the `SessionStart` hooks with the `compact` matcher end, and the mod's `session.compact` hook gets the
result only then. So slow hooks of that kind delay the resume. Once the compaction finishes, the mod waits briefly
(350 ms) for any queued prompt to start:

- If another prompt starts first — a task notification, a cross-session peer message, a scheduled trigger, or a prompt
  you typed — the mod attaches the resume to that prompt as hidden context and never submits a separate plugin prompt.
  Nothing sits stuck in the prompt queue during a busy loop. A slash command does not consume the resume.
- If no other prompt starts and no dialog waits on you, the mod submits the resume with `wait: false`. When idle,
  that starts a new turn at once; if a turn started in the same millisecond, it enters that running turn instead of
  waiting in the idle queue.

### A compaction by the engine first

The engine can compact the main conversation after the tool call and before the turn ends, for example when the context
passes its auto-compaction point. When the turn ends, the mod does not start a second compaction: it would only
summarise the new summary again, which takes minutes. The resume still delivers once, with a note that the engine
compacted first and that the `instructions` were not applied.

The same applies when the engine compacts in a turn that started before the mod's `/compact`: the mod skips that
`/compact`.

A precompute, a subagent's compaction and a compaction that a hook skipped do not count as an engine compaction.

## Context size reminder

A model cannot see its own token count. From 45,000 tokens below the engine's auto-compaction point, the mod adds this
line after a tool result or a prompt of the main conversation:

> From the self-compact plugin: context is about 225k tokens. Auto-compaction runs at about 267k. At the next quiet
> point, call the self-compact `compact` tool with `instructions` and a `resume` prompt. Do not stop in the middle of a
> step.

- The count is the status line's figure: the input tokens of the last response of the main conversation.
- The auto-compaction point is `autoCompactThreshold` of the context breakdown (`$.session.usage({ breakdown:
  'summary' })`). The mod reads it each time, because it can change in a session, for example with the model. With
  `CLAUDE_CODE_AUTO_COMPACT_WINDOW=300000` it is 267,000.
- If the engine gives no point, for example when auto-compaction is off, the line comes from 220,000 tokens and says
  "about 265k".
- The line comes once at that point, then at most once for each further 15,000 tokens.
- A compaction resets it. No line comes while a compaction is queued or running, or in a subagent. The mod has no
  settings.

## Limits

- Only the main conversation can use it. A subagent's call is refused.
- One compaction at a time: a second call before the first compaction ends is refused.
- If the compaction fails or a hook skips it, no resume prompt is sent. A failure also shows a toast. A `/compact`
  that the mod ran after a failure is not run again.
