# Roadmap

What we're working on, what comes next and ideas we've collected, in priority order rather than
by date: priorities change as people use Symbio, and items move up or down. Suggestions are
welcome (open an issue). Each item in Next has an issue with where to start; those labelled
[good first issue](https://github.com/linkzy/symbio/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22) are small and self-contained.

## Now

**Core as lead** ([milestone](https://github.com/linkzy/symbio/milestone/5)). core is the strategic
layer: it plans, keeps the project's language, standards and decisions straight, and gates quality.
Helpers are tactical: one task, done well, checked. What the team knows lives in documents, so it
carries over between sessions and runtimes.

0. ✅ **Housekeeping first** (done), on Symbio itself: its own glossary ([#43](https://github.com/linkzy/symbio/issues/43)),
   `team.ts` split along the parts that change ([#44](https://github.com/linkzy/symbio/issues/44)), steadier and
   faster end-to-end tests ([#45](https://github.com/linkzy/symbio/issues/45)), and what in the agents' briefs
   contradicts the plan ([#46](https://github.com/linkzy/symbio/issues/46)).
1. ✅ **Foundation** (done in 0.27.0). A project glossary core keeps ([#47](https://github.com/linkzy/symbio/issues/47)); the rules
   register on by default ([#48](https://github.com/linkzy/symbio/issues/48)); a fresh session with the agent's own
   handoff, and its conversation size shown ([#49](https://github.com/linkzy/symbio/issues/49)); a fresh session
   after each task by default ([#50](https://github.com/linkzy/symbio/issues/50)); *Done when* on every task
   ([#51](https://github.com/linkzy/symbio/issues/51)).
2. ✅ **Skills** (done in 0.28.0). A skill library, and skills per agent: core's chosen by the human, helpers' by core
   ([#52](https://github.com/linkzy/symbio/issues/52)).
3. ✅ **Quality gate** (done in 0.29.0). Project checks Symbio runs itself ([#53](https://github.com/linkzy/symbio/issues/53)), then a
   separate reviewer against *Done when*, the rules and the glossary ([#54](https://github.com/linkzy/symbio/issues/54)).
4. ✅ **Briefings** (done in 0.30.0). The questions about one feature, asked together, becoming its spec
   ([#55](https://github.com/linkzy/symbio/issues/55)).
5. ✅ **Evidence** (done in 0.31.0). Files tagged by kind and task, easy to find ([#56](https://github.com/linkzy/symbio/issues/56)).
6. ✅ **Autopilot and skills** (done in 0.32.0). core decides on its own when the project lets it (decisions the
   human keeps or changes, what the team may do without asking), briefing or grilling, and a skill library by
   category with popular third-party skills core gives helpers by itself.

Later: how risky a change is to merge (can it be undone, how much it affects) deciding how closely
it's reviewed; a retro that turns review comments into rules and checks.

## Next

The issues are also grouped into [milestones](https://github.com/linkzy/symbio/milestones):
*Core as lead* (above), *Smarter teams*, *Never miss a thing* and *Everyday comfort*.

In this order: first what lets a team run unattended (done: being told when it needs
you, spending limits and scheduled work), then the pieces that open up small issues for anyone (done: settings in
groups and the whole interface translatable, with a language per issue), then reaching more people (done: installing with one line, a clear first run, notifications worth reading, Linux and macOS, light by default), then more agent CLIs, then features.

**Usage telemetry that respects privacy** ([#104](https://github.com/linkzy/symbio/issues/104)), next. Know how Symbio
is used and where it fails without knowing who uses it, starting with where people give up in the first run: daily
counters with no lasting id, the first-run steps as they happen, and problem reports only when the human sends them.
Design in [telemetry.md](telemetry.md).

✅ **First impressions, before promoting Symbio** (done in 0.43.0). People who try it should understand what's
happening and come back: nothing that looks stuck, broken or left running.
- **Progress while a runtime installs** ([#80](https://github.com/linkzy/symbio/issues/80)): a bar (or at least a
  loader) instead of npm's last line.
- **A folder picker without the PowerShell window** ([#81](https://github.com/linkzy/symbio/issues/81)) on Windows.
- **Symbio turns off when its window closes** ([#82](https://github.com/linkzy/symbio/issues/82)), unless agents are
  working or the human wants it in the background, so nobody needs `sym stop`.
- **Progress in the one-line installers** ([#83](https://github.com/linkzy/symbio/issues/83)): long steps (the
  Visual C++ runtime, git, npm) show they're alive.

✅ **Closing the loop** (done in 0.49.0; from what people building with OpenCode ask for): less waiting on the human
between the plan and the merged work, without giving up the plan you approve.
- **Failing CI on a pull request sends the work back** ([#85](https://github.com/linkzy/symbio/issues/85)) to be
  fixed and pushed again; passing CI is reported.
- **Start from an issue** ([#86](https://github.com/linkzy/symbio/issues/86)) in GitHub or Azure DevOps: it becomes
  the brief, and the pull request closes it.
- **A visual check for work with a screen** ([#87](https://github.com/linkzy/symbio/issues/87)): screenshots of the
  pages as evidence, for the reviewer and the human (a recording of a scripted path: later).
- **Smaller tasks for helpers on smaller models** ([#88](https://github.com/linkzy/symbio/issues/88)), planned on
  core's stronger model.

**Working from anywhere**
- ✅ **Edit, create and delete files from the browser** ([#89](https://github.com/linkzy/symbio/issues/89), done in 0.48.0): save a text
  file from the viewer, new file or folder and delete in the Explorer, and set a `.env`'s values remotely when an
  agent asks for them, write-only, so the values never reach the browser.

1. ✅ **Claude Code as an agent runtime.** ([#74](https://github.com/linkzy/symbio/issues/74)) Done in 0.40.0: through
   the Claude Agent SDK, behind `AgentRuntime` like GitHub Copilot CLI, so people who pay for Claude can use Symbio without
   switching tools.
2. ✅ **Codex as an agent runtime.** ([#75](https://github.com/linkzy/symbio/issues/75)) Done in 0.41.0: OpenAI's agent CLI, through
   `codex app-server` (the protocol VS Code's Codex extension uses), behind `AgentRuntime`: people with ChatGPT or an
   OpenAI API key can use Symbio without switching tools.
3. ✅ **Which skills were used.** ([#63](https://github.com/linkzy/symbio/issues/63)) Done in 0.49.0: Loading a skill shows as a step in
   the chat, and each agent's skills chip says which it used, so you can see whether skills pay off.
4. ✅ **Task priorities.** ([#4](https://github.com/linkzy/symbio/issues/4)) Done in 0.49.0: a priority on each task in the plan (e.g. urgent, high, normal, low), shown
   on the Kanban cards and used to sort columns. core sets it when it plans or adds tasks and can
   change it (its plan tools take it), the human can change it on the board, and core is told when
   the human does, so it picks up urgent work first. Helpers see it with their task.
5. ✅ **Model fallback that fits the conversation.** ([#38](https://github.com/linkzy/symbio/issues/38)) Done in 0.49.0: Retry the same model on network errors
   before switching; prefer models whose context holds the conversation; when none does, ask the human
   (continue in a fresh session from a handoff note, go back to the original model, or pick another).
6. **Create a project from a git repository.** ([#11](https://github.com/linkzy/symbio/issues/11)) In the New project dialog, an option to clone a
   repository (GitHub, Azure DevOps or any git URL, using the matching connection when it's private)
   into a folder and open it as a project, e.g. to continue on another computer. Tucked under an
   advanced option, so it doesn't get in the way of people who don't use git.
7. **Rules register on import.** ([#12](https://github.com/linkzy/symbio/issues/12)) When importing an existing project, offer to build the register
   from the project and from sources the human points to (e-mails, meeting notes, manuals), marking
   rules found only in the work as unsourced.
8. **Talk to Symbio.** ([#6](https://github.com/linkzy/symbio/issues/6)) A spoken conversation with core, hands-free: e.g. from a phone connected to
   the car over Bluetooth, with Symbio working on the computer at home (remote access). Not just
   dictation into the chat box:
   - Only what core says to the human is read aloud: never tool calls, command output, messages
     between agents, restarts or other notices. Code, tables and long lists are summarized, with
     the details left in the chat.
   - core knows it's a voice conversation: short plain sentences, no formatting, one question at a
     time. Multiple-choice questions are read with their options and answered by voice.
   - *Needs you* by voice: questions and approvals are read out; anything risky (a push, a deploy,
     deleting things) waits for the screen or an explicit spoken confirmation.
   - Turn-taking without touching the phone: listening after core speaks, or a headset/car button.

   Builds on the phone layout and on telling apart, in core's replies, what's for the human from
   the team's work. To check first: the browsers' own speech recognition and voices (quality,
   languages, whether they keep working with the screen off) against a speech service.
9. **Filters for a project's skills.** ([#60](https://github.com/linkzy/symbio/issues/60)) Project settings → Skills
   gets the library's search and categories, and Select all / Clear for the skills shown.
10. ✅ **Messages as a live view of the agents.** ([#97](https://github.com/linkzy/symbio/issues/97)) Done in the Office
    tab (built on [#102](https://github.com/linkzy/symbio/pull/102)): messages fly between the agents and show in
    bubbles, who's working, waiting or stopped shows in where they are and what they do, and the list of messages is
    a panel beside the scene. The Messages tab became part of it.
11. **Eyes for agents.** ([#99](https://github.com/linkzy/symbio/issues/99)) Helpers on models that read images look at
    what they build (a screenshot, then `view_image`) before reporting, without core having to tell
    them: frontier models do it on their own, open-weight ones usually don't.
12. **Picking the model by task.** ([#100](https://github.com/linkzy/symbio/issues/100)) Cheap or small models for simple
    work, strong ones for hard work, chosen by core among the helpers' models and within the budget.
13. **Gemini CLI as an agent runtime.** ([#94](https://github.com/linkzy/symbio/issues/94)) And more agent CLIs after it,
    each an adapter behind `AgentRuntime` like Claude Code and Codex.
14. **A generic connection.** ([#95](https://github.com/linkzy/symbio/issues/95)) Named secret values handed to a command
    as environment variables (a deploy script, any CLI), output scrubbed, *Ask me* by default. Weaker
    than the other types (the command could print or save a value), and the form says so.
15. **Moving projects between machines.** ([#98](https://github.com/linkzy/symbio/issues/98)) Docs and plan travel with
    the folder; agent sessions don't. Reopening a project on another computer recreates its team
    cleanly, core with its handoff and the plan.
16. **Stronger isolation.** ([#96](https://github.com/linkzy/symbio/issues/96)) Optionally run agents in a container or
    sandbox, for people who can't judge what an agent may do on their machine.
17. **Jira and Trello connections** *(low priority)*. ([#101](https://github.com/linkzy/symbio/issues/101)) Read the work
    from a board, start from a card like from a GitHub issue, and mark items done as tasks finish.

**Small improvements**, also open to anyone, each with an issue and where to start: the browser tab showing what needs you (#24), unread markers on agents (#25), opening a
folder in VS Code (#26), day separators (#27), find in a chat (#28), keyboard shortcuts (#29),
filtering the plan board (#30), exporting a chat (#31) or usage (#32), an accessibility pass
(#33), the projects list showing what needs you in each project (#34); the Explorer keeping its
open folders when you leave it and come back (#41); for notifications, another channel (#65)
and not pinging the phone while you're at Symbio (#67); the interface in Spanish (#68), French (#69) and
German (#70), three languages at a time (more once these are in). All [good first issues](https://github.com/linkzy/symbio/issues?q=is%3Aissue+is%3Aopen+label%3A%22good+first+issue%22).

## Ideas

Collected, not sorted or promised yet.

- **Acting on subscription allowances.** Since 0.47.0 Symbio reads OpenCode Go's limits live (5-hour, weekly,
  monthly) with when each resets, and forecasts them. Next: Symbio could move the team off a plan's models
  before a limit is reached and back after it resets, like peak hours.
- **Images as before and after** in a task's changes, side by side, instead of a text diff.
- **Beta updates and feedback, opt-in** *(when people beyond the current users show up)*. In
  Settings → Updates, next to *Check now*, a choice to get beta versions: those who opt in get each
  release first (npm `next`, or the installer's beta channel), everyone else a few days later if
  nothing broke, like Claude Code's *latest* and *stable* channels. For beta users, a **Report a
  problem / Send feedback** button: a form with what they write plus Symbio's version and the
  operating system, nothing about their projects, shown to them before it's sent; it becomes a
  GitHub issue, or goes to a small form service for people without a GitHub account. No telemetry:
  the only sign that someone uses Symbio is what they choose to send (copies in use are already
  counted by the anonymous install id, since 0.35.0).

## Done

Newest first; details per version in [CHANGELOG.md](../CHANGELOG.md).

- **0.50.1** — Security: Symbio warns when its Node.js has a known vulnerability (CVE-2026-143945 in Node.js 26 before 26.15.1, which the one-line installers installed) and says how to fix it; remote access stays off until then; running the installer again now replaces an older private Node.js.
- **0.50.0** — The Office: the team at work in a 3D office that grows with it, with the messages between agents flying across the room and listed beside it (#102 by @wesleyhjpr, #97); the Messages tab is part of it. Agents' PowerShell on Windows runs npm and other script shims even where the computer's policy refuses scripts.
- **0.49.0** — Task priorities on the board; model fallback that fits the conversation (an unreachable model tried again, a model that holds the conversation, or your choice in Needs you); which skills each agent used; CI on the team's pull requests sends failing work back; start from a GitHub issue or Azure DevOps work item; visual checks with screenshots as evidence; small tasks for small models; projects listed by name.
- **0.48.0** — Edit, create and delete files from the browser, with `.env` values write-only (#89). An OpenCode on the computer that's too old (1.x) is refused with the reason, and Symbio uses its own; runtime problems show in a banner with a way out. Runtime installs work in a user folder with spaces, `sym` tells another program on its port apart from Symbio, and the Windows installer says plainly when it's offline.
- **0.47.0** — Subscription allowances read live (OpenCode Go: 5-hour, weekly and monthly limits, the pace and whether a limit will be reached before it resets) and daily usage per provider or model. Budget rows say why a model isn't used.
- **0.46.0** — Peak hours: a provider's peak hours (DeepSeek's as a preset), and a clock in a project's models to keep a model out of use during them; agents move to another model at the end of their turn and go back when the hours end.
- **0.45.0** — An advanced budget: limits for core and for the helpers, as one limit or per provider or per model, in total and per day (a model's limit moves agents to another model instead of pausing the team). Under any budget only models Symbio can count are used: with a price and, per provider or model, a limit.
- **0.44.0** — A lighter first run (just the first project once a runtime is ready; OpenCode ready as soon as it's installed); Symbio keeps running in the background when its window closes, by default.
- **0.43.0** — First impressions: progress while a runtime installs (#80) and in the one-line installers, which also say anonymously how far installs get (#83); a folder picker without the PowerShell window (#81); Symbio turns off when its last window closes, unless something needs it on (#82).
- **0.42.0** — Use the agent runtime already on your computer, as it's set up (#78): the first run offers it first, with the account it's signed in with, and Copilot and Claude Code need only their SDK; quiet hours for notifications (#66, by @murtazox04).
- **0.41.0** — Codex as a fourth agent runtime (#75): your ChatGPT account (a free one works) or an OpenAI API key, signed in from Settings with a code; agents can't read the runtimes' sign-ins.
- **0.40.0** — Claude Code as a third agent runtime (#74): your Claude subscription, an API key, or Claude on Microsoft Foundry, Amazon Bedrock or Google Vertex AI; sign in from Settings; projects move to and from it like between the other runtimes.
- **0.39.0** — Light by default: core offers how to start (go ahead, brainstorm, briefing, grilling) and goes ahead when nobody picks; specs, glossary and documentation only when the work needs them; a two-step New project with the free models chosen; OpenCode's free models need no account; OpenCode at 235 MB; saved secrets survive a restart on Linux without a desktop (#9); OpenCode 2.4's model list (#57); Help in About.
- **0.38.0** — Symbio starts on a Windows without the Visual C++ runtime, and the Windows installer installs it; installer fixes for minimal Linux, zsh and `~/.bash_profile`; platform smoke tests on clean Windows and Linux; the installers served by the website (#71 done).
- **0.37.0** — Install with one line, no Node.js needed (#71); a first run that walks through what Symbio needs (#58), and runtimes already on the computer, per runtime (#59); notifications you choose and can read (#73); Settings → About, with privacy and usage statistics.
- **0.36.0** — A failed SSH connection no longer stops Symbio; git shown, off, when it's missing, with Install git; notifications set up in order (Telegram step by step); core told what could start in parallel after each merge, and what its working helpers are doing; a cap on helpers at a time.
- **0.35.0** — An anonymous install id with update checks (can be turned off), to count copies in use and whether people keep using Symbio; the website as Symbio's homepage; projects without git never fail, and the dialog says what git is for (#72).
- **0.34.0** — Budgets per project (#7): a limit for the whole project and per day, a warning near it, the team paused at it. Scheduled work (#8): recurring jobs core runs when they're due, with their runs in the Plan tab. Settings in groups, each with its own address (#62, #35). The whole interface translatable, in Portuguese (Brazil), and in the browser's language by default (#13). Update checks through Symbio's own endpoint, which counts them.
- **0.33.0** — Notifications (#5): what waits on you and what got done, grouped per project, in the browser and through Telegram, ntfy, a webhook or e-mail; each project chooses what it sends. Also the remote link and code copied and shared together, by @TariQMah (#61).
- **0.32.0** — Runs on its own or asks, per project (decisions to keep or change, plans approved as made, what the team may do without asking, briefing or grilling), and a skill library by category with popular third-party skills, credited.
- **0.31.0** — Evidence: shared files tagged by kind and task, filtered in the Files tab, listed on their task and given to reviewers. *Core as lead* phases 0–5 are done.
- **0.30.0** — Briefings: the questions about one feature asked together, grouped in Needs you, answered into the feature's spec that its tasks link to.
- **0.29.0** — The quality gate: checks Symbio runs itself on every report and before merges (core proposes, you approve), and reviewers, one-off helpers that check a task against its *Done when* without changing it, by core's request or on every task.
- **0.28.0** — Skills: Symbio's four for leading, your library in Settings (write one, or add a copy after reading it), core's chosen per project, helpers' given by core or by you; each agent has only its own, on both runtimes.
- **0.27.0** — Core as lead, step 0 and phase 1: a glossary in every project, *Done when* on every task, fresh sessions from the agent's own handoff with the conversation's size shown, rules register and fresh session after each task on for new projects; end-to-end tests about 4× faster.
- **0.26.0** — Copy buttons in the chat, by @Veeramanikandanr48 (#42).
- **0.25.0** — The machine view says which project and agent started each program; system programs no longer listed as agents' (Windows pid reuse).
- **0.24.0** — Connection requests: Approve all, allow an agent for a while, always allow plain server commands; agents group commands into one request.
- **0.23.1** — Report a problem opens the new bug form with versions filled in; a shorter README with the details in `docs/`.
- **0.23.0** — Use an OpenCode already on the PATH (opt-in) and the interface in Portuguese (Brazil), both by
  [@wesleyhjpr](https://github.com/wesleyhjpr) (#36, #37); agents can't change Symbio's own settings and runtimes.
- **0.22.0** — Small computers stay usable: agents' programs at low priority, the machine view (list and stop
  what agents started, also from a phone), and a load guard that tells you and core when the computer is
  overloaded and can hold new turns.
- **0.21.0** — Reasoning effort per model and per agent (#1); AI co-author lines left out of commits unless
  the project allows them (#20).
- **0.20.0** — Workbench: views in the activity bar, closable tabs, resizable side bar and chat.
- **0.19.0** — Import a VS Code color theme (#2, step 4 of 4).
- **0.18.0** — The Workbench layout (activity bar, side bar, the work in the middle, the chat on the right,
  a status bar) and the Developer look (Dark Modern + Workbench).
- **0.17.0** — The Explorer tab: the project's folders and files, read-only, secrets hidden.
- **0.16.0** — Themes: Symbio (the default), Dark Modern and Light Modern, in Settings → Appearance.
- **0.15.1** — Pin an agent to its model: it waits and retries that model when it fails, instead of switching
  (the pin in its chat; core's `pin_model`).
- **0.15.0** — GitHub Copilot CLI as a second agent runtime, chosen per project; no bundled runtime
  (install the ones you use from Symbio); moving a project from one runtime to the other; runtimes
  start only when needed; every end-to-end test runs on both runtimes. Also usage by provider and
  model (#3, the first outside contribution), Report a problem (#16) and Give feedback (#17), all by
  [@P1LOTRX](https://github.com/P1LOTRX); runtimes no longer restarted for their agents' builds.
- **0.14.3** — Costs and token counts hidden by default; the daily disk check measures helpers' build outputs
  correctly.
- **0.14.2** — Your own helpers (create one from the team list and talk to it directly); the price simulator
  for core and helpers separately.
- **0.14** — Models for core and for helpers (crowns and core-only locks), select all / none; working agents
  first in the team list; new folders over remote access; files with answers and send-backs; a price
  simulator in Settings.
- **0.13** — A chat you can follow: the team's steps in plain words, runs of steps folded into one
  line, helpers' reports as cards; files from the team in the chat (`share_file`, shown in place or
  to download) and in the Files tab; paths as links everywhere, Markdown and code opening at the
  line mentioned.
- **0.12** — Open questions: the team's questions for the human wait in a list in *Needs you*
  (numbered, with context and suggested answers), answered several at once; repeats refused;
  core keeps its replies to helpers' reports short.
- **0.11** — Reviewing the team's work: helpers' guides for checking a task, *Who reviews the work*
  (core, me for every task, or me for the tasks marked in the plan), a To review list with approve
  and send back, and each task's changed files and diffs; FTP and FTPS connections (uploads and file
  operations), SFTP-only servers; agents run the project's own deploy scripts instead of asking for
  a connection.
- **0.10** — Chat modes (Auto, Plan, Act) with Plan enforced by Symbio; helpers that go quiet are
  reminded, then core is told; `sym update --to` to go back after a bad release; releases gated on
  unit, OpenCode contract and end-to-end tests; `team.ts` split into modules; *New project…* in the
  project switcher.
- **0.9** — Usable on phones (one column, the team in a drawer, scrolling tabs, bottom-sheet
  dialogs); switching projects from the name at the top; answering questions in *Needs you*;
  drafts kept until sent; Symbio's version in the top bar and a green badge for a new one; hourly
  update checks; clearer ways out of Settings.
- **0.8** — Attachments in the chat (upload, drag in or paste), with a Files tab per project, and
  `read_document` for PDF, Word, Excel and PowerPoint; folders of several git repositories, each
  kept as it is, with helpers' copies, merges and pushes per repository; questions no longer
  vanish when messages arrive while they wait for an answer.
- **0.7** — Updates: `sym update`, and automatic updates while the team is idle (backup first,
  the old version kept if the install fails), with a setting and what's new in Settings → Updates.
- **0.6** — Azure DevOps connections (push, pull, pull requests); a clearer credentials rule:
  Symbio's own secrets stay off-limits, a project's own credentials may be used but never spread.
- **0.5** — The Docs tab (folder tree, search, links between docs, numbered text sources); an
  optional rules register with sources, excerpts and status, whose citations open the cited place;
  images only through scaled-down copies (`view_image`); a conversation too large to send continues
  in a fresh session; helpers' deleted folders are recreated.
- **0.4** — Helpers can share the project folder instead of their own branch (for step-by-step
  work); processes belong to the agent that started them.
- **0.3** — Remote access: `sym remote` opens a temporary Cloudflare link with an access code.
- **0.2** — `npm install -g symbio` with a bundled OpenCode; `sym` start, stop, status, logs,
  doctor; fresh sessions with a handoff note, daily backups and housekeeping checks, token and cost
  tracking.
- **0.1** — The core: OpenCode runtime with crash recovery and memory recycling; onboarding of new
  and existing folders; the team (core and helpers, messages, git worktrees, shared assets with core
  as gatekeeper, model fallback); the plan and its live kanban; the *Needs you* inbox; GitHub and
  SSH connections with an encrypted vault and approvals; model providers from Settings.

## Known issues and limitations

In [known-issues.md](known-issues.md).
