# Agent protocol

How the agents Symbio runs are organized, what they're told, and the tools they use. The briefs
themselves are in `src/server/prompts.ts`; the tools in `src/server/tools.ts`.

## Roles

There are no predefined roles like "frontend" or "writer". There are two kinds of agent, plus
reviewers:

- **core** (the coordinator): one per project, working in the project folder. It scopes the work
  with the human, proposes the plan, creates and directs helpers, gatekeeps shared assets, reviews
  and merges. It **coordinates rather than doing the work**: work, including the human's follow-up
  requests, goes to helpers so core stays responsive. core does work itself only for reading and
  review, project docs, merging, trivial setup, or when the human explicitly asks it to.
- **Helpers** (workers): created by core for a piece of work, named for what they do in *this*
  project. In a git project a helper works either in its own git worktree on branch `symbio/<name>`
  ("own": parallel work, merged by core) or in the project folder itself ("shared": what it
  writes is there at once for the next step, nothing to merge, no commits). The project setting
  (Settings → Team, default "own") decides unless core passes `workspace` to `spawn_agent`; without
  git, helpers always share the project folder. In a folder of several repositories (not one
  itself; `repos.ts`), an "own" helper needs `repo` on `spawn_agent`: its worktree comes from
  that repository, and its work is merged there; shared helpers may get a `repo` as their default
  for pushes. A project folder that is itself a repository holding others (older Symbio versions
  created one on top) can be switched to the inner ones (`subRepositories`): after the update,
  Symbio wakes core in such projects to check and switch on its own when the outer repository is
  Symbio's and has no remote, or ask the human otherwise. One helper is the default; each extra helper must be justified by
  independent work. Idle helpers cost nothing and know their area, so they're reused for
  follow-ups and stopped only when their area is finished. With a fresh session after each task
  (the default for new projects) their conversation doesn't carry over: the project's documents,
  glossary, rules and specs do.
- **Reviewers**: one-off helpers (`review-t3`) that check one task's work in the folder of the
  helper who did it, can't edit files, and are stopped after their verdict (see Plan and tasks).

## Messages

Every message goes through Symbio, is logged, and wakes its recipient. Agents see messages from
others as `[from: <name> · <kind>]` followed by the text.

| Kind | Use |
|---|---|
| `info` | FYI, no answer needed |
| `request` | The sender needs something |
| `blocking` | The sender can't continue without an answer |
| `urgent` | Interrupts the recipient mid-turn (`steer` delivery); use rarely |

Symbio also sends system notices (prefixed `Symbio:`): a model switch, a resume after a crash or
pause, a restart, results of approved remote actions. Messages that arrive while an agent is
working are handed over with its next Symbio tool call, so it doesn't have to finish its turn to
see them.

**Loop guard:** conversational messages between the same two agents are limited per 30 minutes
(20 by default; Settings → Team, 0 = off). Task assignments, shared-asset traffic and review
reports don't count. Past the limit, further messages are refused, the agents are told to use
`ask_human`, and the human is notified.

**Renaming:** the human can rename a helper. Its branch and folder keep their names, the old name
keeps reaching it, and every agent is told (without being woken up).

## Shared assets

A **shared asset** is anything more than one agent could change: a file or folder pattern
(`chapters/03/**`, `brand/palette.json`) or something outside the folder (a database, a
spreadsheet, a mailing list), identified by name. Symbio tracks only ownership and never interprets
what the asset is.

core is the gatekeeper:

1. core declares the assets (`declare_asset`, or in the plan) and holds any asset nobody else holds.
2. A helper that needs one calls `request_asset(asset, reason)`. If nobody holds it and nobody else
   is waiting, Symbio grants it immediately (the answer comes back in the tool result) and leaves
   core a note without waking it. Otherwise the request goes to core.
3. The helper does **not** touch the asset until granted. It continues with other work or ends its
   turn.
4. core answers contended requests with `grant_asset` or `deny_asset` (with a reason), or leaves
   them queued. The decision is delivered as a message and wakes the helper.
5. When done, the helper calls `release_asset(asset, summary)`. core is woken only if someone is
   waiting for the asset; otherwise it just gets a note.

At merge, changes to path-pattern assets the helper wasn't granted are reported to core instead of
being merged (unless core forces the merge).

## Plan and tasks

- core proposes the plan with `submit_plan`: a goal and tasks with dependencies. The human
  approves or requests changes in the Plan tab, and no work is assigned before approval. When the
  project lets core decide (*Decide and tell me*, below), the plan is approved as it's made: the
  human sees it in the Plan tab and can ask for changes.
- **Done when** (`done_when` on a task): how its work will be judged finished, as checks someone who
  didn't do it can verify. core writes it when planning (`submit_plan`, `add_task`) and can change it
  (`update_task` `done_when`, core only); the human sees and edits it on the board. The helper gets it
  with the task and reports against it; when it changes, the helper (and, for the human's changes,
  core) is told.
- **Priority** (`priority` on a task: *urgent*, *high*, *normal*, the default, or *low*): core sets it
  when planning (`submit_plan`, `add_task`; a revision that leaves it out keeps it) and can change it
  (`update_task` `priority`, core only). The board sorts its columns by it (done in plan order) and
  marks the tasks that aren't normal; `list_tasks` and the tasks ready after a merge list the most
  urgent first. The human changes it in the task's drawer: core is told, and woken when the task
  became urgent or high and hasn't started. The helper gets it with the task (and a note when it
  changes).
- **The glossary** (`docs/glossary.md`, or `glossary.md` in private docs): the project's terms, what
  each means and the words not to use. core keeps it; Symbio gives it to every agent with its
  instructions (`symbio-glossary`) and sends it again when it changes. Helpers tell core about terms
  instead of editing it.
- `spawn_agent` with a `task_id`, or `assign_task`, gives a task to a helper and moves it to
  *in progress*. Tasks with unfinished dependencies can't be assigned.
- **Helpers the human creates** (the **+** in the team list, `POST /projects/:id/agents`, `Agent.startedBy: "human"`):
  the same as `spawn_agent` without a first task. Their brief says the human works with them directly; core gets a
  note at its next turn (it isn't woken) to leave them to the human unless asked.
- Helpers report with `update_task`: `in-progress`, `blocked` (with the reason) or `review`
  (finished, with a summary, which is their report to core once the project's checks, and a
  reviewer when required, have passed; see Checks and Reviewers below).
- **Review guides and the human's review** (`Project.reviewBy`, `team/review.ts`). A helper reporting a
  task for review gives a guide (`update_task` `guide`): where to look, the steps to check it and what
  should be seen, and whether it ran them. *core* (the default): core's review is enough, done is
  done. *every*: a task merged or marked done waits in the human's "To review" list (Needs you, the
  Plan tab) and is done only when they approve it; reporting without a guide is refused; tasks that
  depend on it wait. *Send back* reopens the task and gives the human's note to its helper (core is
  told). *marked*: only the tasks marked for the human (`review: true` in `submit_plan` /
  `add_task`, which core sets when it proposes the plan; the human ticks or unticks them in the Plan
  tab, `POST …/plan/tasks/:id/mark`) wait; the others work as with *core*.
- **How much process** (Project settings → General; `Project.depth`). *light* (new projects, from
  0.39): core's brief has it understand the request, then call `offer_start` with a few lines (what
  it understood, what it would do) and end its turn. Symbio keeps the offer on the project
  (`Project.startOffer`) and shows it above core's chat box with four picks; the human's pick
  (`POST /projects/:id/start-offer`) reaches core as their message ("The human chose: …"); writing to
  core instead clears the offer; in a *decide* project nobody picking for five minutes
  (`SYMBIO_START_OFFER_SECONDS`) makes Symbio tell core to go ahead (`team/start-offer.ts`). Light
  briefs leave out the up-front glossary, documentation and spec (a spec follows a briefing or
  grilling only), surface only the decisions the human would want to know, start reviewers only when
  the human asks, and, in an existing folder, take a quick look without asking first. The rules
  register starts off. *thorough* (unset: every project created before) works as described in the
  rest of this document.
- **How core runs the project** (Project settings; `Project.autonomy`, `questionStyle`,
  `standingPermissions`, `allowInstalls`). *decide* (new projects): `submit_plan` is approved as it's
  made (the human is told and can ask for changes); `ask_human` needs `decided` (what the asker does
  meanwhile), or, to wait (`blocking`), a `wait_reason` (irreversible, cost, legal-or-safety,
  contradiction, needs-information). A decided question shows in Needs you as decided: *Keep it* closes it and the asker
  gets a note (no turn); another answer wakes the asker with what to do instead. *ask* (unset): as
  before. Briefs change with it (core's points 1 to 3 and 11, the helpers' `ask_human` line).
  `questionStyle` *grill* gives core the `grilling` skill instead of `briefing` (each round one
  `start_briefing`). `standingPermissions` (the human's words) and `allowInstalls` go into every
  agent's brief ("What the team may do without asking"); `allowInstalls` also drops the install asks
  from the session rules (`withoutInstallAsks` in `guard.ts`).
- **Budget** (Project settings → Budget; `Project.budget`, `team/budget.ts`): limits in USD of
  estimated cost, for the whole project and per day (the computer's day: each model's tokens since
  the day's first check, at its price now, so a price set later doesn't count past use as today's). Every agent's brief states them ("What the team may do without
  asking"). At `warnAt` (80% unless set) the human gets a `budget` message and core a note (no turn);
  at a limit the team is paused (`Team.pause`), the human told, and core gets a message held until
  the team runs again. A daily pause ends at the next day's first check (every minute); a limit
  raised above what's spent resumes the team (unless the other limit holds it: the project's limit
  outlasts a day's); resuming past a limit marks it overridden (`budgetState.overridden`) so it
  doesn't pause again. Models without a price don't count; until
  the runtimes' prices are read after a restart, nothing is judged.
  The *advanced* budget (`Budget.core`, `Budget.helpers`: `SideBudget`) adds limits for core's use
  and the helpers' together (reviewers included; costs split by `agent.role` in `Pricing.spending`),
  each `by` `single` (a total and daily pair, pausing the team like the project's: `pausedFor`
  "core-total", "helpers-daily"…) or a pair per row of `provider` ("deepseek") or `model`. A row's
  limit reached puts its models in `budgetState.blocked[side]` instead of pausing: `Team.enforceBudget`
  moves unpinned agents on one to the first model they may still use (`usableModels`), holds pinned
  ones (or any with nothing left) with `agent.budgetHeld` (status error; messages to them are added as
  notes, not turns) and wakes them once the model is usable (a new day, a raised limit). `spawn_agent`
  and the model picker refuse blocked models; model fallback skips them. Each side's day starts from
  `budgetState.sideTokens`. With any budget (`hasBudget`), models it can't count are blocked too
  (`uncoveredReason`, kept in `budgetState.uncovered` with the reason): no price (a $0 one counts), or,
  for a side counted per provider or model, no limit for it. `setBudget` refuses a budget that leaves
  core or the helpers no model; a held core is reported to the human as an alert.
- **Peak hours** (Settings → Model prices → Peak hours, per provider: `peak.ts`; the clock in a
  project's models: `Project.avoidPeak`): `team/peak.ts` puts the avoided models whose provider is in
  its peak hours in `Project.peakNow` every minute and tells the human (`info`). They're blocked like
  the budget's (`blockedModels`), but without interrupting: `Team.enforceModel` moves an unpinned agent
  between turns (from `wake` before its next prompt, or at the next check once idle), remembering
  `agent.peakFrom`, and brings it back when the hours end; a pinned one (or one with nothing else) is
  held (`budgetHeld`) and finishes its current turn. Every agent's brief lists the avoided models.
- **Skills used** (`Agent.skillsUsed`, per session; `Project.skillUses`, over the project's life): Symbio
  counts a skill as used when an agent's call that loads it succeeds. Each runtime loads skills its own
  way (verified live): OpenCode's and Copilot's `skill` tool, Claude Code's `Skill` (`symbio:<name>`), and
  Codex reading the skill's `SKILL.md` with a command (`skillLoaded` in `skills.ts`). The chat shows it as
  its own step ("Loaded the glossary skill"), the agent's skills chip says how many it used ("4 skills ·
  2 used") and its dialog marks them, and Project settings → Skills shows how many times the team
  loaded each.
- **Small models** (the feather in a project's models: `Project.smallModels`; a local provider's,
  such as Ollama or LM Studio, start marked): when some of the helpers' models are small, core's
  brief (point 3) has it plan small tasks for them (one change in one place, a short *Done when*,
  the context in the description), sending larger ones to helpers on the other models; when all
  are, it plans everything that way. It keeps the planning, reviewing and merging on its own model.
  A helper on a small model is told to report a task that turns out bigger as *blocked* and ask
  for a split (its brief is refreshed when it moves onto or off one).
- **Helpers at a time** (Project settings → Team; `Project.maxHelpers`): `spawn_agent` refuses a helper
  past it (helpers not stopped count; one-off reviewers don't; the human can still create one past it),
  saying to reuse one (`assign_task`) or stop one first. core's brief states it.
- **Briefings** (`start_briefing`, core only; `.symbio/briefings.json`): the questions about one
  feature or request, asked together before work on it starts (2 to 15, blocking unless said),
  numbered like other questions and tagged with the briefing (`B1`). Needs you groups them under
  the feature. The asker gets nothing until all are answered or set aside; then Symbio writes the
  answers to the feature's spec (`docs/specs/<feature>.md`, or `specs/` in private docs), gives the
  asker the answers together as one message from the human, with a note to complete the spec and
  link the feature's tasks to it. A task's `spec` (`submit_plan`, `add_task`, `update_task`, core
  only) is a doc path relative to the project folder: its helper gets it with the task ("read it
  first"), a reviewer with its review, and the Plan tab links it.
- **Evidence** (`share_file` `tag: "evidence"`, `.symbio/shared-files.json`): files that show a task's
  work was done (a screenshot, an output, a test result), tied to the task. The task's details list
  them, a reviewer gets them with its review, the Files tab filters by tag (evidence, reports, the
  human's own files) and task, and agents find them with `list_shared_files`.
- **Open questions** (`team/questions.ts`, `.symbio/questions.json`). Questions for the human go to
  their list instead of the chat: `ask_human` adds one, numbered Q1, Q2… Asking what's already open
  (near-identical wording, any case or accents) is refused with the open one's number. The human
  answers from Needs you, several at once (`POST …/questions/answers`), and each agent that asked
  gets its answers in one message from the human; for a helper's, core gets a note that doesn't
  wake it. *Set aside* (`POST …/questions/:id/set-aside`) closes one without an answer and tells the
  asker. Core's brief keeps questions and pending lists out of the chat, and its replies to helpers'
  reports to one line.
- **A task's changes** (`Reviews.changes`, `GET …/plan/tasks/:id/changes`): the files the task
  changed and their diffs, from OpenCode's session diff (`docs/opencode-api.md`) over the helper's
  turns on that task. Symbio records them as `Task.work`: the assignment's message starts a segment,
  the helper's review report ends it, and a later assignment or send-back starts another. Only in a
  git repository; without git the Plan tab says so.
- **Chat modes** (the selector in core's chat box, `Project.coreMode`). **Plan**: core discusses and
  proposes but starts nothing. Symbio enforces it: core's tools refuse creating helpers, assigning
  tasks, merging, moving helpers, cleaning folders, connection actions that change things (pushes,
  deploys, non-GET API calls) and asking helpers to do things (`send_message` of kind request,
  blocking or urgent); and core's session gets `PLAN_MODE_PERMISSIONS` (`guard.ts`): every edit and
  the usual writing commands are denied, reading and read-only commands stay allowed. **Act**: the
  human wants it done without a plan to approve. Messages to core in Plan or Act end with a
  `[Mode: …]` note (`modeNote` in `prompts.ts`), shown as a label in the chat. The mode applies at
  once and stays until changed; helpers already working carry on.
- A helper given work by core (a task, or a `request`/`blocking`/`urgent` message) owes core a
  report: an `update_task`, a message to core, or a question to the human. If it ends its turn
  without one, Symbio waits a moment (`SYMBIO_QUIET_HELPER_SECONDS`, default 20, in case more turns
  are queued), reminds it once, and if it stays quiet tells core it has gone quiet. Not while it
  waits for a shared asset, for the human, or for messages on their way, nor when its tasks are
  already in review or done; the human talking to the helper directly clears it.
- **Checks** (`Project.checks`, `checks.ts`, `team/verify.ts`): commands Symbio runs itself (a build,
  tests, a spellcheck, a link check, a render…), one after the other, in the helper's folder (a
  check's `folder` is relative to it), at low priority, with a time limit (default 600 s; the
  process tree is stopped past it). The human adds and approves them in the project's settings;
  core may propose one (`propose_check`), which runs only once approved. When a helper reports a
  task (`update_task` `review`), the checks run before core hears of it: a failure sends the task
  back to *in progress* and gives the helper each failing check's output; a pass delivers the report
  to core with the checks that passed. `merge_work` runs them again unless they passed on that exact
  state of the helper's folder (its commit and uncommitted changes); failing, it refuses to merge
  unless `force` (the human is told). The latest run shows on the task (`Task.checks`).
  A **visual check** (`Check.pages`) takes screenshots instead of running a command: Symbio starts
  its command, if any (what serves the pages, e.g. `npm run dev`; stopped after), waits for each
  page (a URL, or a file in the helper's folder) and takes a picture of it with the computer's
  Chrome or Edge in headless mode (its own throwaway profile; `SYMBIO_BROWSER` picks another). The
  pictures go to `.symbio/screenshots/<task>/` and are shared as the task's evidence, so the
  reviewer (told to look with `view_image`) and the human see the result, not only the diff. A page
  that can't be opened fails the check.
- **Pull requests** (`Project.pullRequests`, `team/pull-requests.ts`): when an agent opens one
  (`github_api` POST `/repos/{owner}/{repo}/pulls`, or `azure_devops_api` POST
  `…/_apis/git/repositories/{repo}/pullrequests`), Symbio watches it, linked to the plan task its
  title names ("T3: …") or the helper's latest one. Every minute (settled ones less often) it reads
  the pull request and the checks on its latest commit with the same connection: GitHub's check runs
  and commit statuses, or Azure Pipelines builds and pull request statuses. When they fail, whoever
  opened it (core if they're stopped) gets the failing checks and the end of a log (a GitHub Actions
  job's, or the failing step of a build), and the task goes back to *in progress*; when they pass,
  core is told (and the opener, if it had failed). Each result is said once per commit; a push
  starts again. A merge or close ends the watch (core gets a note); so do 14 days. The task shows its
  pull requests and their CI.
- **Reviewers** (`Agent.reviewer`, `team/verify.ts`): a fresh, one-off helper (`review-t3`) that checks
  a task in review against its *Done when*, the rules and the glossary, with the review skill. It
  works in the folder of the helper who did the task (its own copy, or the project folder) and its
  session denies every edit (`REVIEWER_PERMISSIONS`). core asks for one (`request_review`), or the
  human requires one for every task (`Project.requireReviewer`): then it starts once the checks
  passed, before core hears of the task. Its verdict (`submit_review`: *pass*, or *changes* with
  findings) is kept on the task (`Task.reviews`). *changes* sends the task back to its helper with the
  findings; *pass* reaches core (with the report, when required). Symbio stops the reviewer after its
  verdict (reminding it once if it ends its turn without one). A task that comes back to its helper
  three times in a row, from checks or reviewers, is also brought to core.
- core reviews, calls `merge_work` (helpers with their own copy; that marks the task done) or checks
  the files in the project folder and marks the task done with `update_task` (shared helpers). Small follow-ups go in with `add_task`
  without re-approval.

## Scheduled jobs

core sets them up with `schedule_job` when the human asks for recurring work (`schedule.ts`,
`.symbio/schedules.json`; `team/schedules.ts` runs them). Every 30 seconds Symbio looks for jobs
that are due; a due job wakes core with its instructions ("scheduled job J1 … is due (run 3, every
day at 07:00)"), and core does it and calls `report_job`. A run due while the team is paused, while
the previous run is still going, or with core stopped is skipped, and the human told why; one missed
while Symbio was off runs once when it's back. A run with no report after 6 hours is closed as *no
report*. In a project that asks (`autonomy` *ask*), a new job is *proposed* and waits for the human
(Needs you, or the Plan tab); in one that decides, it starts at once. The human can run one now,
pause, resume or remove it from the Plan tab (Scheduled jobs); core gets a note. The human's
messages about jobs have kind `job` (proposed, scheduled, done, failed, skipped), and reach them as
notifications.

## Tools

All agents:

| Tool | What it does |
|---|---|
| `send_message` | Message another agent by name (`core` is the coordinator); wakes the recipient |
| `ask_human` | Add a question to the human's open questions (Needs you): one per call, with context, options, the task and whether work is blocked; the answer arrives later as a message. When the project lets the team decide: `decided` (or `blocking` with `wait_reason`) |
| `list_questions` | The open questions, and the ones closed recently with their answers |
| `close_question` | Close an open question: with the answer the human gave in the chat, or without one when it's no longer needed |
| `share_file` | Show the human a file (image, video, report…): a card in the chat, shown in place or with a download button, and in the Files tab. `tag` (evidence, report, other) and `task_id`: evidence without a task goes to the agent's one task in progress or review |
| `list_shared_files` | The files the team shared, newest first, by task and tag (a task's evidence) |
| `list_team` | Agents on the project: name, role, purpose, status, model, reasoning effort, skills; for working ones, for how long, their last activity and the programs they run |
| `list_assets` | Declared shared assets, holders and queues |
| `request_asset` | Ask core for a shared asset; don't touch it until granted |
| `release_asset` | Release a held asset with a summary of the changes |
| `check_messages` | Collect messages that arrived mid-turn (any Symbio tool call also includes them) |
| `list_tasks` | The plan: goal, approval status, tasks (most urgent first) with status, priority, assignee, dependencies |
| `update_task` | Report progress on a task: in-progress, blocked, or review (finished: a summary, and a `guide` for checking it). core can also change any task, its `done_when`, `spec` and `priority` |
| `submit_review` | Reviewers only: the verdict on the task they review (*pass*, or *changes* with findings) |
| `read_document` | The text of a document: PDF by pages, Word (.docx, .odt), Excel (every sheet as rows), PowerPoint (by slide), long text files; a part at a time. Reading PDFs with the read tool is refused |
| `view_image` | Look at an image as a scaled-down copy (1024 px by default, at most 2048), or a crop at full resolution; reading image files directly is refused |
| `list_rules` | The rules register (when the project keeps one): areas, sources, rules, with filters |
| `save_rule` | Add or update a rule: text, citations (source, location, literal excerpt), who imposes it, confirmation, status, current state |
| `save_rule_area` / `save_rule_source` | Define an area (id prefix and its stages) or a source (code, name, file, authority) |
| `list_processes` | Background processes (servers, watchers) the agent started; in the shared project folder, only its own (OpenCode records the starting session) |
| `stop_process` | Stop one of them by shell id; the only way agents may stop processes |
| `list_connections` | Connections the project may use and whether actions need approval |
| `remote_exec` | Run a non-interactive command on a server over SSH; on an FTP account, file operations (`ls`, `mkdir`, `rm`, `rmdir`, `mv`) |
| `remote_upload` | Upload files from the working folder to a server (SFTP) or an FTP account |
| `git_push` / `git_pull` | Push or pull with GitHub or Azure DevOps; Symbio applies the token. From the project folder of a folder of several repositories, `repo` says which |
| `github_api` | Call the GitHub REST API (GET calls never need approval) |
| `azure_devops_api` | Call the Azure DevOps REST API of the connection's organization, e.g. to open a pull request (GET calls never need approval) |

core only:

| Tool | What it does |
|---|---|
| `submit_plan` | Propose (or revise) the plan; each task with its `done_when` and optionally its `spec` and `priority`. It waits for the human's approval, or is approved as made when the project lets core decide |
| `add_task` | Add a task to the plan, with its `done_when` (and `spec`, `priority`) |
| `offer_start` | Light projects: what core understood and would do, in a few lines; the human picks how to start (go ahead, brainstorm, briefing, grilling) |
| `start_briefing` | The questions about one feature together (feature, why, questions with context and options); answered, they become its spec |
| `assign_task` | Give a task to an existing helper |
| `spawn_agent` | Create a helper with a name, purpose, first task, and optionally a model (and `pin_model` to keep it on that model), where it works (`workspace`: own / shared) and, in a folder of several repositories, which one (`repo`); its `skills`. Refused past the project's helpers-at-a-time limit |
| `list_skills` | The skills core may give helpers, by category (name and what each is for), and its own |
| `create_skill` | Write a skill (instructions only) into the library, with core as its author, to give helpers |
| `set_skills` | Set a helper's skills (from the ones the project allows); not skills the human chose |
| `set_effort` | Set or clear a helper's reasoning effort level (one its model takes); not a level the human set |
| `list_programs` / `stop_program` | This computer's load and the programs the team's agents started (heaviest first), and stopping one by pid |
| `pin_model` | Pin a helper to its model (it waits and retries it when it fails, instead of switching) or unpin it; not a pin the human made |
| `stop_agent` | Stop a helper; its assets are released |
| `clean_build_outputs` | Delete an idle helper's git-ignored build folders (bin, obj, node_modules…) to free disk space |
| `merge_work` | Merge a helper's committed work; refuses ungranted asset changes (only the helper's own: compared from where its branch last met the project), or failing checks, unless forced. Its answer lists the tasks that could start now and the helpers with nothing under way |
| `request_review` | Start a reviewer on a task in review (optionally with what to look at) |
| `propose_check` | Propose a check (name, command, folder, time limit; or pages to take screenshots of) for the human to approve |
| `schedule_job` | Set up recurring (or one-off) work the human asked for: a title, instructions to start from alone, and when (`every` hours / day / week / month / once, with `at`, `days`, `day`, `interval`, `date`; the computer's time). In a project that asks, the human approves it first |
| `list_jobs` / `change_job` / `remove_job` | The scheduled jobs (schedule, state, next run, last result); change one's title, instructions or schedule, or pause / resume it; remove one |
| `report_job` | How a run went: done or failed, and a summary for the human |
| `sub_repositories` | For a project folder that is a repository holding other repositories (one an older Symbio created on top of them): check the situation, switch to working in the inner repositories (`use`) or back (`stop`). Nothing on disk changes |
| `move_to_project_folder` | Move an idle helper whose work is merged from its own copy into the project folder (fresh session, handoff note) |
| `declare_asset` | Declare or update a shared asset |
| `grant_asset` / `deny_asset` | Answer an asset request |

Agents also have their runtime's built-in tools (read, edit, shell, search, skills…), restricted by
the permission rules in [security.md](security.md). OpenCode's own `question` tool shows up in the UI
as a form the human answers.

## Remote actions

Connections are GitHub accounts, Azure DevOps organizations, servers (SSH; SFTP-only hosting tests as
such) or FTP accounts (FTP or FTPS: uploads and file operations, no shell) configured in Settings and enabled per project.
The brief puts the project's own tools first: a deploy script or a configured CLI is run like any
command, and agents don't ask for a connection when the project already has its own access.
Agents never see their credentials: they call `git_push`, `github_api`, `azure_devops_api`, `remote_exec` or
`remote_upload`, and Symbio runs the action itself. Credentials that belong to the project (its
config files) or that the human gives are a different matter: agents may use them for the task, but
never copy them into anything committed or shared (see [security.md](security.md#credentials)). A connection set to **Ask me** queues an
approval in the human's inbox; once approved, the result is delivered to the agent as a message.
The human may also let the agent use the connection without asking for a while, or always allow
plain server commands like one (`list_connections` shows those); agents put the commands they need
into one `remote_exec` (one per line, or joined with `&&`) so the human approves once.
