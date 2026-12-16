# Codex notes

Agents can run on OpenAI's Codex CLI, next to OpenCode, GitHub Copilot CLI and Claude Code. The team
logic talks to runtimes through one interface, `src/server/runtime/types.ts`; this page is what the
Codex side of it relies on.

Symbio drives Codex through **`codex app-server`**, the JSON-RPC protocol (newline-delimited JSON
over stdio) that Codex's IDE extensions use. The Codex TypeScript SDK (`@openai/codex-sdk`) only wraps
`codex exec` one turn at a time, with no approvals for its host, no steering and no notes, so Symbio
doesn't use it. Codex is open source (Apache-2.0); Symbio installs `@openai/codex` (a launcher, and
the platform's native binary as an optional dependency, ~525 MB) and runs the binary directly.
`codex app-server generate-ts --out <dir>` writes the protocol's TypeScript types for the installed
version: read them when updating. Everything below was **verified live against Codex 0.172.0 on
Windows** (2026-11-28), signed in with a free ChatGPT account, with throwaway scripts and
`tests/contract/codex.test.ts`, unless marked otherwise. The app server is marked experimental:
re-verify when Codex changes, and update this page.

## The process

- One `codex app-server` process holds every conversation ("thread"), like Copilot's runtime.
  Requests have ids; the server also sends requests of its own (approvals, questions) that Symbio
  answers by id, and notifications.
- `initialize { clientInfo }` → `{ userAgent: "symbio/0.172.0 (…)", codexHome, … }` (the version is in
  the user agent), then an `initialized` notification.
- It uses the human's own Codex folder (`~/.codex`, `CODEX_HOME`): its sign-in (`auth.json`), config
  and threads. Symbio keeps what Codex doesn't give back (each thread's folder, title, model, level,
  notes, usage) in `~/.symbio/codex/sessions.json`.

## Sign-in

- `account/read` → `{ account: { type: "chatgpt", email, planType: "free" } | { type: "apiKey" } | …
  | null, requiresOpenaiAuth }`.
- **A free ChatGPT account runs Codex**, with a monthly allowance (`account/rateLimits/read`:
  `windowDurationMins: 43200`; about a dozen short turns used 1%). Its models: `gpt-6-luna` (default),
  `gpt-5.6-terra`, `gpt-5.6-luna`.
- `account/login/start { type: "chatgptDeviceCode" }` → `{ loginId, verificationUrl, userCode }`; the
  `account/login/completed` notification says when it's done (`account/login/cancel { loginId }`).
  Settings → Agent runtimes → Codex uses it, like Copilot's device code. (`type: "chatgpt"` gives a
  browser page instead; `"apiKey"` takes a key, which Symbio leaves to `codex login --with-api-key`.)

## Models

`model/list` → `{ data: [{ id, model, displayName, hidden, isDefault, inputModalities,
supportedReasoningEfforts: [{ reasoningEffort, description }], defaultReasoningEffort }], nextCursor }`,
also before signing in. Symbio stores them as `codex/<model>`. The model and level are given with
each turn (`turn/start { model, effort }`; `effort: null` is the model's default).

## Threads and turns

- `thread/start { cwd, model, approvalPolicy, sandbox, developerInstructions, config }` → `{ thread:
  { id, … } }`. `config` overrides Codex's config for the thread: Symbio gives its MCP server there
  (`mcp_servers.symbio: { url, http_headers }`) and the skills it turns off.
- `thread/resume { threadId, …same settings, excludeTurns: true }` loads a thread into a new app
  server: it remembered a note and a file it had read.
- **A thread keeps the instructions it started with**: resuming with other `developerInstructions`
  didn't change them ("ORCHID" stayed). A developer message added with `thread/inject_items` does
  ("TULIP"): Symbio sends its instructions that way whenever they differ from what the thread has
  (a hash in `sessions.json`).
- `thread/inject_items { threadId, items: [{ type: "message", role: "user" | "developer", content: [{
  type: "input_text", text }] }] }` adds to the conversation **without a turn**: Symbio's notes
  (the model read "the color of the day is purple" on its next turn). Injected items aren't listed
  with the turns: Symbio keeps its notes and shows them in the history by time.
- `turn/start { threadId, clientUserMessageId, input: [{ type: "text", text, text_elements: [] }] }`
  → `{ turn: { id } }`. The user message keeps the `clientUserMessageId` (its `clientId`). A
  `turn/start` sent while a turn runs is added to that turn, so Symbio keeps queued prompts itself and
  starts the next turn when one ends (and can take a queued one back).
- `turn/steer { threadId, expectedTurnId, input }` reaches the running turn (it answered STEERED in it).
- `turn/interrupt { threadId, turnId }` stops it: `turn/completed` with `status: "interrupted"`.
- `thread/turns/list { threadId, itemsView: "full", sortDirection: "asc" }` → the stored turns with
  their items. A declined command isn't kept in them.
- `thread/name/set`, `thread/delete`.

## Notifications Symbio translates

| Codex | Symbio's event |
|---|---|
| `turn/started` | `session.execution.started` |
| `item/started` `userMessage` (with `clientId`) | `session.inbox.delivered` |
| `item/started` / `item/completed` `agentMessage`, `item/agentMessage/delta` | `session.text.started` / `.ended` / `.delta` |
| `item/reasoning/summaryTextDelta`, `textDelta` | `session.reasoning.delta` |
| `item/started` / `item/completed` `commandExecution` (`command`, `aggregatedOutput`, `exitCode`, `status`), `fileChange` (`changes: [{ path, kind, diff }]`), `mcpToolCall` (`server`, `tool`, `arguments`, `result`), `webSearch` | `session.tool.called` / `.success` / `.failed` |
| `thread/tokenUsage/updated` (`total`, `last`, `modelContextWindow`) | `session.usage.updated`, `session.context.updated` |
| `error` with `willRetry` ("Reconnecting... 2/5") | `session.retry` |
| `turn/completed` (`status`: `completed`, `interrupted`, `failed` with `error`) | `session.execution.succeeded` / `.failed` |

A quick turn can end before `turn/start` answers: a thread's notifications wait until the prompt
call has returned, as for Copilot.

## Symbio's tools

The MCP server goes in the thread's `config`, with a header. Codex's thread id is only known once the
thread exists, so the header carries a key of Symbio's, mapped to the thread in `mcp.ts`
(`sessionAlias`): verified, Symbio's tool knew which thread called. Codex confirms each MCP tool call
with an `mcpServer/elicitation/request` (`_meta.codex_approval_kind: "mcp_tool_call"`); Symbio
answers `{ action: "accept" }`. The model was told to "call the ping tool of the symbio MCP server"
and did.

## The Codex on the computer

When the human chooses the computer's `codex`, Symbio starts it as it starts its own (`codex
app-server`), with the same `~/.codex` (sign-in and config); an npm shim on Windows (`codex.cmd`)
is started as the script it names (`codex.js`, with the Node running Symbio). Nothing is downloaded.
Verified live with Codex 0.172.0 as a separate program on the PATH: signed in with ChatGPT, and
core answered. The app-server protocol changes between versions, so a much newer or older Codex
may not work: the card then offers Symbio's own copy.

## Permissions

- With `approvalPolicy: "untrusted"`, Codex asks its host before commands and file changes:
  `item/commandExecution/requestApproval { itemId, command }` (on Windows the command is
  `"…\pwsh.exe" -NoProfile -Command '…'`, on Linux `/bin/bash -lc '…'`, or `/bin/bash -lc "…"` with
  `\"` escapes when the command holds a single quote) and
  `item/fileChange/requestApproval { itemId }` (only the item: its files come with `item/started`).
  The answer is `{ decision: "accept" | "decline" }` (a bare string isn't: it was taken as a refusal).
  Symbio's rules (`guard.ts`) decide; "ask" waits for the human. Approvals for threads that aren't
  Symbio's (or have no rules yet) are declined, and a file change's destination (`kind.move_path`)
  counts as an edit too.
- Every command asks, reads included: on Windows `Get-Content`, on Linux (Ubuntu 24.04, Codex
  0.172.0) `ls -la`, `cat notes.txt`, `cat secret.env`, `grep` and `head` each asked. Not tried on
  macOS. Codex's rules (`.codex/rules`) can let commands run without asking, so agents can't change
  them, nor read its sign-in (`auth.json`).
- The model is told only that a step was declined ("blocked by the approval check"), not why: the
  chat shows Symbio's reason, the agent doesn't get it.
- `sandbox: "danger-full-access"`: with `workspace-write`, Codex's own sandbox blocked the network
  (`ping` failed after being approved). Symbio's rules are the guard on every runtime.
- Codex runs hooks and MCP servers from its config (`~/.codex/config.toml`, `hooks.json`, a project's
  `.codex/`) itself, so agents can't edit those files (`guard.ts`).
- `item/tool/requestUserInput` (experimental) would bring the agent's questions to the human as a
  form; the model didn't have that tool in a normal turn, so it's untested live.

## Skills

`skills/extraRoots/set { extraRoots }` adds Symbio's skill folders (for the whole app server); each
thread turns off the ones it wasn't given in its `config` (`skills: { config: [{ name, enabled:
false }] }`): asked to list its skills, a thread given only `review` answered "review". Codex's own
(`imagegen`, `skill-creator`…) and the human's (`~/.agents/skills`) are turned off the same way.
Codex has no skill tool: asked to load one, the model reads its `SKILL.md` with a command
(`Get-Content '<skill folder>\<name>\SKILL.md'`, verified), which Symbio counts as using the skill.

## Changes

A `fileChange` item carries each file's diff (an added file's diff is its content), and
`turn/diff/updated` the turn's git diff: a task's changes are its turns' file changes. A file
written with a shell command (the model sometimes does, e.g. `Set-Content`) isn't one.

## Co-author lines in commits

Codex's own instructions tell the model to end commits with `Co-authored-by: Codex
<noreply@openai.com>`; whether it does is a ChatGPT workspace setting. For projects that don't allow
AI co-authors, Symbio adds Codex's own sentence for that ("Codex commit and pull request attribution
is disabled for the current workspace…") to the instructions it gives (not verified with a commit).

## Not supported (yet)

- Background processes: Codex's commands end with their turn; Symbio lists none (`shells`).
- Taking a message back once Codex has it (Symbio's own queue can).
- Sub-agents' usage apart: it's in the thread's.

## How Symbio maps it (`src/server/codex/runtime.ts`)

| Symbio needs | With Codex |
|---|---|
| A session per agent, in its folder | a thread (`thread/start`, `thread/resume` after a restart) |
| Symbio's tools | the `symbio` MCP server in the thread's config, with a key header mapped to the thread |
| Briefs and private docs | developer messages (`thread/inject_items`) when they change |
| Permission rules | approval requests answered by `guard.ts`'s `evaluate` |
| Notes without a turn | `thread/inject_items` (a user message) |
| Queue / steer | Symbio's queue, then `turn/start` / `turn/steer` |
| Events and history | translated into OpenCode's vocabulary (`runtime/types.ts`) |
| A task's changes | its turns' `fileChange` items |
| Signing in | the human's `~/.codex`, or a ChatGPT device code from Settings |
| Skills | `skills/extraRoots/set`, and the others turned off per thread |
| Model and level | with each turn |
