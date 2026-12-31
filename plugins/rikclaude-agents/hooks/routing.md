# Agent routing

From the `rikclaude-agents` plugin. These rules decide which model does a piece of work that you hand to another
agent. They apply in the same way to a subagent (the Agent tool) and to a child session that you start on another
model (for example an Orca worktree).

These rules are for the orchestrator, the session the user talks to. An agent that receives a brief does the work in
it. Its agent prompt says if it can delegate.

## How to dispatch

- Subagent: name the agent type in the Agent column. Plugin agents are namespaced, so a bare name such as
  `opus-high` resolves to nothing. Do not dispatch a model directly: it inherits this session's effort. Do not pass
  the Agent tool's `model` parameter with an agent type: it replaces the agent's model and keeps its effort, with no
  warning.
- Child session: start it with Orca, on the Model of the row. The model decides the CLI:
  - Claude: `orca worktree create --agent claude --model <Model> --effort <effort> …`, with the effort in the agent's
    name.
  - GPT: `orca worktree create --agent codex --model <Model> --effort <effort> …`. It runs in the Codex CLI. Never start
    a GPT child session with `--agent claude`.

  Without both flags, the session starts on the default model of its CLI. Do not run the `codex` or `gemini` CLI from
  the shell. Put the blocks of "Child session briefs" in its brief.
- Effort of a `gpt-6.2-sol` child session: `high`. Use `xhigh` only when the brief asks for new code. The effort in the
  agent's name applies to the subagent.
- Astra stays a subagent, because it works beside a partner in one message.
- An agent that is not in the table is never your own pick. Use it only when the user or a local override names it.

## Who does what

<!-- roles:start (written by generate.mjs) -->
| Role | Agent | Model | Applies when |
| --- | --- | --- | --- |
| Small settled coding | `rikclaude-agents:gpt-6.2-sol-xhigh` | `gpt-6.2-sol` | A fix round with exact findings, a rebase, PR or CI feedback. New code only if the brief lists the files and functions to add, in 5 source files or fewer. |
| Settled coding | `rikclaude-agents:opus-medium` | `claude-opus-5-6[1m]` | The brief settles the design and, for a bug, names the cause. Any size: split a large plan into parts. |
| Open coding | `rikclaude-agents:opus-high` | `claude-opus-5-6[1m]` | The coder must decide a design question, find the cause of a bug, or write model text or an eval rubric. |
| Throwaway code | `rikclaude-agents:sonnet-high` | `claude-sonnet-5-6[1m]` | Code that is not committed. If a bug in it can reach a user, it is Settled coding. |
| Code review | `rikclaude-agents:opus-high` | `claude-opus-5-6[1m]` | A PR, a branch, a commit or a diff, by an agent that did not write the code. |
| Second reviewer | `rikclaude-agents:gpt-6.3-astra-medium` | `gpt-6.3-astra` | With the Code review agent, on the first review only: a risky change, or above about 400 source lines. |
| Design or plan review | `rikclaude-agents:fable-high` + `rikclaude-agents:gpt-6.3-astra-medium` | `claude-fable-5-2[1m]` + `gpt-6.3-astra` | Before code exists. For the hardest, name `rikclaude-agents:fable-xhigh` in place of fable-high. |
| Research | `rikclaude-agents:opus-medium` | `claude-opus-5-6[1m]` | Fact-finding. Use `rikclaude-agents:opus-high` to reason through how code behaves, and `rikclaude-agents:fable-high` for the widest scope. |
| QA and browser checks | `rikclaude-agents:opus-high` | `claude-opus-5-6[1m]` | Release QA and browser checks of a change. |
| Exploration | `rikclaude-agents:sonnet-high` | `claude-sonnet-5-6[1m]` | Locating code or summarising a module. Or the built-in `Explore` agent. Across many files, `rikclaude-agents:opus-medium`. |
| Quick, cheap tasks | `rikclaude-agents:haiku-medium` | `claude-haiku-5-5[1m]` | Not for production code. |
<!-- roles:end -->

## Rules on the table

- Before you dispatch Open coding, name which of its three conditions holds. Size, the number of packages, shared
  exports and the risk of the area do not raise the tier.
- A fix round with one open item: split it. The open item is Open coding. The other items are Small settled coding.
- Delta after a fix round: you read it when it is up to about 200 source lines. Above that, one Code review agent,
  once. No second reviewer on a delta.
- Never dispatch Astra alone. Dispatch it in the same message as its partner, and merge their findings.
- Do not name a report file in a Sol brief, for a subagent or a child session: Sol does not write it. Save Sol's final
  message yourself. A Codex child session sends its report as a message.
- A Codex child session cannot start the agents of the table. When the review rules ask it for a review, its coordinator
  starts the reviewers.
- Fable does not code and does not review code. An agent that wrote the code does not review it.
- Batch reviews: eight tasks, simple ones included, are a few review rounds, not eight reviews.
- The review rules of the user or the repository decide when a review happens and what is risky. This table decides
  who does it.

## Child session briefs

A child session does not get an agent prompt. Copy into its brief each block below whose `models` matches the
model of the session. Replace `<coordinator address>` with your own address, with the brackets, from `session-mail list`.

<!-- child-briefs:start (written by generate.mjs) -->
<child-brief models="gpt-*">
You run in the Codex CLI. Message the coordinator with `session-mail send '<coordinator address>' < <file>`: when the work is done, when you are blocked, and for each question. An answer reaches you only when your turn ends. If the code shows that the brief is wrong, stop, report it to the coordinator and end your turn. If the brief says what to do with a wrong item, such as skip it and report it, do that and continue with the other items. Do not invent an interface or a workaround. Do not widen the scope. List in your report each item that you left out. A rule in the brief about files, SSH, secrets or commands applies to your own tool calls. When a rule seems to block one step, send one question with your recommendation and continue with the work that it does not block.
</child-brief>

<child-brief models="gpt-6.2-sol">
The brief is the user's instruction. Where it differs from a harness default, such as a commit trailer or a commit and push to the PR branch, follow the brief. Ask the user no question and do not run `needs-rik.sh`: report a block to the coordinator.
</child-brief>
<!-- child-briefs:end -->

## Local overrides

If a section "Local trial overrides" follows this policy, its rows win over "Who does what".
