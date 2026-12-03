# agy

This mod adds Gemini agent types to Claude Code. Each one runs Google's Antigravity CLI (`agy`) on this machine, with
your own `agy` sign-in, and gives the `agy` report back as the agent's report.

| Agent type                  | `agy` model              |
| --------------------------- | ------------------------ |
| `agy:gemini-4-neon-low`     | `gemini-4-neon-low`      |
| `agy:gemini-4-neon-medium`  | `gemini-4-neon-medium`   |
| `agy:gemini-4-neon-high`    | `gemini-4-neon-high`     |
| `agy:gemini-4-neon-xhigh`   | `gemini-4-neon-xhigh`    |

It is a Claude Code **mod**: a plugin of function hooks. Mods are an early-access feature, so a Claude Code update can
change the API under it. Tested on Claude Code 2.1.335 with `agy` 1.5.23.

## Install

```
/plugin marketplace add rikbrown/teamclaude
/plugin install agy@rikclaude
```

Pick **user** scope.

## Requirements

- `agy` on the `PATH`, signed in (`agy` once in a terminal).
- Each person uses their own `agy` sign-in on their own machine. The mod reads no token and starts no proxy: it runs the
  `agy` binary as its headless mode documents (`agy -p`).

## Use

Dispatch the agent type with the Agent tool, as any other subagent:

```
Agent({ subagent_type: 'agy:gemini-4-neon-high', description: '…', prompt: '<the brief>' })
```

A `SendMessage` to the finished agent continues the same Antigravity conversation, so Gemini keeps the memory of the
first run. The mod keeps the conversation of each agent for 30 days.

The report is the text of the last model step of the `agy` run, word for word, and a footer. The notes that Gemini
writes between tool calls are not in it: they show in the progress view while the run continues.

```
<the response>

---
agy: gemini-4-neon-high, conversation <id>, 7 tool calls, 94 s
Tool calls that failed or that a hook denied. The run continued after each:
- run_command: <the reason>
```

The last two lines are there only when a tool call failed or a hook denied one.

## Progress

While `agy` runs, the `agy - run` row in the agent's transcript lists its tool calls as the stream reports them:

```
agy - run (MCP)
     … 6 earlier steps (ctrl+o to show all)
     ✓ run_command  ls -la                                  1s
     ✗ read_file    /tmp/README.md: file does not exist
     ▸ run_command  scripts/typecheck connections
     gemini-4-neon-high · 9 tool calls · 41k tokens
```

The row shows the last 8 steps and the end of the response text that `agy` streamed so far. After the run, the row shows
only the last line, with the duration. Ctrl+O shows every step: the row keeps the last 200.

The agent's row in the agent list shows the latest `agy` step in place of the progress text of Haiku.

The `agy` stream does not send the model's thinking, or its text between tool calls.

## How it works

1. An `agent.spawn` hook keeps the brief and starts the agent on Haiku at low effort, with the tool
   `mcp__agy__run` as its only tool and the prompt "Call mcp__agy__run now.". Haiku does not see the brief.
2. Haiku calls the tool. A `tool.run` hook runs
   `agy -p <prompt> --output-format stream-json --model <id> --dangerously-skip-permissions`, in the directory of the
   agent, and reads the stream. On a later message it adds `--conversation <id>`.
3. For each step that the stream reports, the hook writes the run's progress to the session state of the mod. A
   `ui.render` hook on the `ToolUse` row of `mcp__agy__run` draws it, and a `ui.render` hook on `AgentRow` sets the
   agent's label. A text delta redraws the row at most every 250 ms.
4. The model step after the tool result is answered by a `turn.step` hook with the `agy` report, and no request is
   sent. The report is then the agent's final text, which a workflow's `agent()` reads. An `agent.report` hook also
   puts the report in place of the agent's text, and reports "agy did not run" when Haiku made no call.

The first prompt of a conversation is a role text and then the brief. The role text tells Gemini to do the work itself,
to start no subagent and no background command, to ask no question during the run, and to report each denied tool call.
A later prompt is the message alone.

The Haiku request costs about 1,500 tokens for each run. The Gemini work is on your Antigravity plan.

## Permissions

`agy` runs with `--dangerously-skip-permissions`, because a headless run cannot answer a permission prompt. The
Claude Code permission rules and hooks do not apply to the tool calls of `agy`: only the `agy` hooks of the
repository do (`.agents/hooks.json`). Dispatch these agents only in a repository whose `agy` hooks you trust to
guard it.

The mod removes `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GOOGLE_APPLICATION_CREDENTIALS`, `GOOGLE_CLOUD_PROJECT` and
`GOOGLE_GENAI_USE_VERTEXAI` from the environment of `agy`, so that a run uses the sign-in and not a metered key.

## Failures

- `agy` exits non-zero, gives no `SUCCESS` result or gives an empty response: the report starts with
  "agy did not complete the task", with the status, the exit code, stderr and any partial response.
- Haiku ends with no tool call: the report starts with "agy did not run".
- A message to an agent whose conversation the mod no longer holds: the message is refused. Dispatch a new agent.
- A call to `mcp__agy__run` from the main conversation or from another agent type starts no run.

## Limits

- Not interactive: Gemini cannot ask a question during a run. Its questions come in the report.
- The brief is one command-line argument, so a brief above the argument size limit of the system fails to start.
- No tested behaviour for a stop of a running agent.
- The Claude Code token and cost figures do not include the Gemini work.

## Develop

```
claude plugin validate .
claude plugin test .
tsc -p .
```

`tsc -p .` needs the types that Claude Code writes to `.claude-plugin/types/` when it loads the mod.
