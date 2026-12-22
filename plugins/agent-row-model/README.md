# agent-row-model

Claude Code lists running subagents under the prompt. This mod draws each row as:

```
Reading register.ts · opus-5.6-high · 2:05 · ↓ 12.3k
```

The parts are the agent's current activity, its model and effort, its elapsed time and its tokens. A row with no effort
in it takes the session's effort, or runs on a model with a fixed one.

It is a Claude Code **mod**: a plugin of function hooks. Mods are an early-access feature, so a Claude Code update can
change the API under it. Tested on Claude Code 2.1.355.

## Install

```
/plugin marketplace add rikbrown/teamclaude
/plugin install agent-row-model@rikclaude
```

Pick **user** scope. The mod replaces a `subagentStatusLine` command, which Claude Code has deprecated: remove that key
from `settings.json`.
