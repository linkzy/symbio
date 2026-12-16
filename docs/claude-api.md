# Claude Code notes

Agents can run on Claude Code, next to OpenCode and GitHub Copilot CLI. The team logic talks to
runtimes through one interface, `src/server/runtime/types.ts`; this page is what the Claude Code side
of it relies on.

Symbio drives Claude Code through the official **Claude Agent SDK** (`@anthropic-ai/claude-agent-sdk`,
Anthropic's license: Symbio doesn't ship it, the human installs it from Settings). The SDK's
`query()` starts Claude Code (a native binary in a platform package, e.g.
`@anthropic-ai/claude-agent-sdk-win32-x64`, ~385 MB) and talks to it over stdio. Everything below
was **verified live against SDK 0.3.332 / Claude Code 2.1.332 on Windows** (2026-11-28), on Claude
models on Microsoft Foundry, with throwaway scripts and `tests/contract/claude.test.ts`, unless
marked otherwise. Re-verify when either changes, and update this page.

## A process per session

There is no runtime process holding every session, as OpenCode and Copilot have: each `query()` is a
Claude Code process of its own (about 165 MB when idle), for one conversation. Its input is streamed
(an async iterable of user messages), so one process serves a session's turns for as long as it's
open.

- Symbio opens a session's process when it's needed (its first message, a prompt after a restart)
  and closes it after it has been idle 10 minutes (`SYMBIO_CLAUDE_IDLE_SECONDS`), unless a command
  it started still runs or it waits on the human; the next message resumes it.
- **Breaking out of the `for await` over a query ends it** (the generator's `return()` closes the
  process, and a running tool call is refused). Symbio reads each query in one loop for its life.
- `spawnClaudeCodeProcess` lets the host start the process itself: Symbio does, to know its PID
  (memory, the low priority of agents' programs, the machine view).

## Sign-in

Symbio uses the human's own Claude Code setup: its folder (`~/.claude`, where Claude Code keeps
conversations and its login) and their environment. So any way Claude Code is set up works: a
Claude account (`claude auth login`), an Anthropic API key, or Claude on Microsoft Foundry, Amazon
Bedrock or Google Vertex AI (`CLAUDE_CODE_USE_FOUNDRY=1` and `ANTHROPIC_FOUNDRY_*`, etc.). Symbio's
conversations are in that folder too, under their working folder, like the human's own.

- `query.accountInfo()` answers before any prompt: `{ apiProvider: "foundry" }` on Foundry, an
  `email` with a Claude login, and `{ tokenSource: "none", apiProvider: "firstParty" }` when nothing
  is set up (a turn then fails with "Not logged in · Please run /login", `error:
  "authentication_failed"`).
- `query.initializationResult()` → `{ claude_code_version, models, account, commands, … }`, also
  before any prompt. Symbio reads the sign-in, version and models from a query it opens and closes
  without a prompt (`persistSession: false`).
- **Signing in from Settings**: `claude auth login` (the platform binary next to the SDK) prints
  "If the browser didn't open, visit: https://claude.ai/oauth/authorize?…" and "Paste code here if
  prompted >". Symbio shows the page as a link, sends a pasted code to its input, and reads the
  sign-in again when it exits. `claude auth status --json` → `{ loggedIn, authMethod, apiProvider,
  configDirectory }`.
- An inherited environment variable `ANTHROPIC_FOUNDRY_BASE_URL` together with
  `ANTHROPIC_FOUNDRY_RESOURCE` fails every turn ("baseURL and resource are mutually exclusive"):
  that's the human's setup to fix, not Symbio's.

## Models

`query.supportedModels()` lists aliases with what they resolve to: `{ value: "sonnet",
resolvedModel: "code-claude-sonnet-5-5", displayName, description, supportsEffort,
supportedEffortLevels: ["low","medium","high","xhigh","max"] }`, plus `default` and some full ids.
On Foundry the aliases resolve to the deployments named in `ANTHROPIC_DEFAULT_{OPUS,SONNET,HAIKU}_MODEL`.
Symbio lists each resolved model once (not `default`) as `claude/<resolved id>`, so a stored
model doesn't move when an alias does, and prices can be suggested by name. A model that doesn't
exist fails the turn (Claude Code's own assistant message, `model: "<synthetic>"`, then a result
with `is_error: true`); the prompt stays in the conversation.

Options `model` and `effort` set them when a session opens; `query.setModel(id)` and
`query.applyFlagSettings({ effortLevel })` (null: the model's default) change an open one.

## Sessions and conversations

- `sessionId` (a UUID the host chooses) starts a conversation with that id; `resume: id` continues
  one, also in a new process (it remembered a note and a file it read). A session exists once its
  first message is sent: before, `resume` fails. Resuming an id with no conversation ends at once
  with a result `error_during_execution`, `errors: ["No conversation found with session ID: …"]`
  (Symbio fails the turn, says so, and starts a new conversation with the next message, carrying what
  was sent).
- `getSessionMessages(id, { dir })` is the stored conversation: `{ type: "user" | "assistant", uuid,
  message, parent_tool_use_id }`. A message sent with a `uuid` keeps it. Each content block of a
  model call is a message of its own (same `message.id`, the call's `usage` repeated).
  `getSessionInfo`, `deleteSession(id, { dir })`, `listSubagents` / `getSubagentMessages` (the
  Task tool's sub-agents, with their own conversations and usage).
- Symbio keeps, per session, what Claude Code doesn't give back: its folder, title, model and
  effort, and whether its conversation exists (`~/.symbio/claude/sessions.json`).

## Turns and messages

- A user message's `priority: "now"` reaches the running turn after its current step (asked
  mid-command to add STEERED to its reply, it did, in the same turn): Symbio's "steer". Without it a
  message waits for the turn to end; messages waiting together are joined into one ("FIRST\nSECOND").
- `shouldQuery: false` adds a message to the conversation **without a turn** (OpenCode's notes):
  when idle, it ends at once with an empty result (`num_turns: 0`); while a turn runs, the model
  reads it in that turn. Symbio wraps notes in `<symbio-note>` so the history shows them as notes.
- `extraArgs: { "replay-user-messages": null }` echoes each message as it joins the conversation
  (`isReplay: true`, with its `uuid`): a queued prompt being delivered.
- `query.interrupt()` stops the turn: the running tool's result says it was rejected, a user message
  "[Request interrupted by user for tool use]" is stored, and the result is `error_during_execution`.
- There's no public way to take back a message already sent (the CLI has `cancel_async_message`,
  not in the SDK's `Query`): Symbio's `cancelQueued` answers false.
- The result message: `{ subtype: "success" | "error_during_execution" | …, is_error, result,
  errors, num_turns, user_message_uuid, total_cost_usd (cumulative for the process), usage,
  modelUsage: { <model>: { …, contextWindow, costUSD } } }`.

## Messages Symbio translates

| Claude Code | Symbio's event |
|---|---|
| `user` with `isReplay` | `session.inbox.delivered` (its uuid) and `session.execution.started` |
| `stream_event` (`includePartialMessages: true`): `content_block_start` text, `text_delta`, `thinking_delta` | `session.text.started` / `.delta`, `session.reasoning.delta` |
| `assistant` (`message.content`: `text`, `thinking`, `tool_use`; `message.usage`; `error`) | `session.text.ended`, `session.tool.called`, `session.usage.updated`, `session.context.updated` |
| `user` with `tool_result` blocks (`is_error`) | `session.tool.success` / `.failed` |
| `system` `api_retry` | `session.retry` |
| `system` `task_started` / `task_notification` | background processes (`shells`); `query.stopTask(id)` stops one |
| `result` | `session.execution.succeeded` / `.failed` (`aborted` after an interrupt) |

Messages with a `parent_tool_use_id` are a sub-agent's own steps: left out (its result comes as
the Task tool's). MCP tools are named `mcp__<server>__<tool>`, and Claude Code may keep them out of
the model's list until its `ToolSearch` loads them (`select:mcp__symbio__ping`): the brief says so.

## Symbio's tools

`mcpServers: { symbio: { type: "http", url, headers: { "x-symbio-session": id } } }`: the header
arrived on every call (`server/discover`, `initialize`, `tools/list`, `tools/call`).

## Instructions

`systemPrompt: { type: "preset", preset: "claude_code", append }` adds Symbio's brief to Claude Code's
own. **A resumed session keeps the system prompt it started with** unless `snapshot: false`: with
it, new instructions apply from the next turn ("ORCHID" → resumed with "LOTUS" → it said LOTUS).
Symbio reopens a session before its next turn when its brief, docs, skills or tools change.
`settingSources: ["user", "project", "local"]` loads the human's Claude Code settings and the
project's (`CLAUDE.md`, `.claude/`), as Claude Code would.

## Permissions and questions

- A `PreToolUse` hook runs before **every** tool, also the ones Claude Code doesn't ask about (reads
  in the folder, `echo`). Returning `{ hookSpecificOutput: { hookEventName: "PreToolUse",
  permissionDecision: "deny", permissionDecisionReason } }` refuses it: the model sees
  "PreToolUse:Read hook error: <reason>" and acts on it; `"allow"` runs it without asking. Symbio
  applies its rules (`guard.ts`) there: Bash and PowerShell commands as `shell`, Edit / MultiEdit /
  Write / NotebookEdit as `edit`, Read as `read`; "ask" waits for the human. A hook that throws or
  times out (60 s by default) lets the tool run unless its matcher says `onFailure: "block"`
  (SDK typings): Symbio's says so, with a week's timeout. Claude Code also runs hooks from its
  settings files itself, so agents can't edit `.claude/settings*.json` (`guard.ts`).
- `canUseTool(name, input)` is called when Claude Code would ask: with the hook allowing, only for
  `AskUserQuestion` (the hook leaves it alone). Its input is `{ questions: [{ question, header,
  options: [{ label, description }], multiSelect }] }`; returning `{ behavior: "allow",
  updatedInput: { questions, answers: { <question>: <answer> } } }` answers it (the model reads
  "The user answered: "…"="…""). Symbio shows it as a form.

## Skills

Symbio's skills reach Claude Code as a local plugin (`plugins: [{ type: "local", path }]`): a folder
with `.claude-plugin/plugin.json` and `skills/<name>` (links to each skill's folder: Claude Code
follows them). They're then `symbio:<name>`, and `skills: ["symbio:review", …]` limits what the
model is offered to those (Claude Code's built-in skills and the human's own are hidden: "the only
skill I can see is symbio:zebra-facts"). It's a filter, not a sandbox: the files stay readable. A
plugin manifest pointing at other folders (`"skills": ["C:/…"]`) loaded nothing. In a real turn the
model loads one with the `Skill` tool, input `{skill: "symbio:<name>"}`, result `Launching skill:
symbio:<name>` (verified); Symbio counts it as used.

## Co-author lines in commits

Claude Code adds its attribution to commits unless `settings: { attribution: { commit: "", pr: "" } }`
(SDK `Settings`; not verified with a commit). Symbio passes it unless the project allows AI co-authors.

## Usage and cost

Each model call's `message.usage` (`input_tokens`, `output_tokens`, `cache_read_input_tokens`,
`cache_creation_input_tokens`), counted once per `message.id`; read back from the stored
conversation after a restart. `modelUsage[model].contextWindow` gives the context limit. Claude Code
computes `costUSD` itself (list prices; `costBasis: "list"`), but Symbio prices usage like the other
runtimes, from the price book (suggested from OpenCode's catalog by name).

## Changes

Claude Code keeps no diff of a session (`enableFileCheckpointing` / `rewindFiles` restore files,
they don't diff them). A task's changes are the edit tools' calls that worked in its turns, each
edit as a hunk of what it replaced (Write's "File created successfully" marks a new file).

## The Claude Code on the computer

The SDK runs the Claude Code that comes with it (an optional dependency: the platform's binary),
or the one `pathToClaudeCodeExecutable` names. When the human chooses the computer's `claude`,
Symbio installs the SDK alone (`npm install --omit=optional --ignore-scripts`: 41 MB on disk) and
names the computer's program there; a script (npm's `cli.js`) runs with the Node running Symbio.
Verified live with Claude Code 2.1.332 as a separate program on the PATH and SDK 0.3.332: it
started, read the user's setup (Microsoft Foundry from the environment), and core answered and
called Symbio's tools. The user's settings and sign-in are the same either way (`~/.claude`).

MCP servers reach Claude Code on its command line unless `mcpServersDelivery: "initialize"` (over
its input); the SDK warns (`CLAUDE_SDK_MCP_SERVERS_ARGV_DEPRECATED`) when a host starts its own
Claude Code without choosing. Symbio's MCP entry is a URL with a token, so Symbio uses
`"initialize"` except for a computer's Claude Code known to be older than the SDK's
(`claudeCodeVersion` in its package.json), which can't read it there and gets `"argv"`. When the
version can't be read, `"initialize"`: one really too old then stops with the SDK's own error
("Claude Code too old to read MCP servers from initialize") instead of exposing the token.
Verified: with `"initialize"` the warning is gone and Symbio's tools work.

## How Symbio maps it (`src/server/claude/runtime.ts`)

| Symbio needs | With Claude Code |
|---|---|
| A session per agent, in its folder | a `query()` per open session, `sessionId` then `resume`, `cwd` |
| Symbio's tools | the `symbio` MCP server, with an `x-symbio-session` header |
| Briefs and private docs | `systemPrompt.append`, `snapshot: false`; reopened before the next turn when they change |
| Permission rules | the `PreToolUse` hook: `guard.ts`'s `evaluate` decides |
| Notes without a turn | `shouldQuery: false` |
| Queue / steer | a message waits for the turn / `priority: "now"` |
| Questions to the human | `canUseTool` for `AskUserQuestion` → a form |
| Events and history | translated into OpenCode's vocabulary (`runtime/types.ts`) |
| A task's changes | its turns' edit calls |
| Signing in | the human's Claude Code setup; `claude auth login` from Settings |
| Skills | a local plugin of links, and `skills: ["symbio:<name>"]` |
| Sub-agents' usage | `listSubagents` / `getSubagentMessages` |
| Memory | the open sessions' processes; idle ones are closed |
