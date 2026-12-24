# Usage telemetry (design)

**Status: approved, not built yet** ([#104](https://github.com/linkzy/symbio/issues/104)). What Symbio sends today is in
[security.md](security.md#update-checks): update checks with an anonymous install id, and the
installers' signals. This document is the plan for knowing how Symbio is used, and where it fails,
without knowing who uses it.

## Why

Symbio runs on other people's computers, with four agent runtimes, on Windows, macOS and Linux. When
something goes wrong there we only hear about it if someone tells us, and then it takes several rounds
of questions to find out what happened (an OpenCode too old, a PowerShell refusing scripts, a missing
Visual C++ runtime). And we can't tell which features are used, which runtimes deserve the attention,
or where new people give up.

The first run matters most: someone who gets stuck setting Symbio up leaves and doesn't come back, and
never tells us why.

## Principles

1. **Every field answers a question that leads to a decision.** A counter nobody would act on isn't
   collected.
2. **Fixed values, never free text.** Values come from lists in the schema (a runtime, a tab, an error
   code) or are numbers put in ranges (`2-5`, `6-20`). No names, paths, messages, prompts, file
   contents, error texts, addresses or models outside a known list.
3. **Nothing links one day to the next.** Usage counters carry no install id; each report has a
   random id of its own, made for it and kept nowhere. The install id stays where it is today: on the
   update check only.
4. **Problems in detail only when the human says so.** Counters say *that* an error happened (a code
   and a fingerprint). Its details go only in a report the human reads and sends.
5. **Off is respected everywhere.** Settings → About, `SYMBIO_NO_TELEMETRY=1`, `DO_NOT_TRACK=1`,
   `SYMBIO_UPDATE_URL=off`, development folders, tests and CI all mean nothing is sent.
6. **What can be sent is public.** The schema is a file in this repository; a test fails if the code
   sends anything the schema doesn't declare; Settings → About shows the last report sent, as sent.
7. **What's collected is published,** as totals, with small groups hidden.

## The three channels

| Channel | When | Carries | Identifier |
|---|---|---|---|
| **Daily report** | Once a day, and when Symbio stops | The day's counters | A random id per report |
| **First-run steps** | As each step of the first run is reached | The step, how long it took | A random id per first run |
| **Problem report** | When the human sends one | One problem's details | A random id per report |

Update checks (with the install id) and installer signals stay as they are.

### Daily report

Each copy adds the counters up in memory (and in `~/.symbio/telemetry.json`, so a restart doesn't lose
the day), and sends the day's totals the first time it runs on a later day, or when it stops. One
`POST https://symbio.linkzy.dev/telemetry/day`:

```json
{
  "schema": 1,
  "report": "7f6c…",
  "day": "2026-12-22",
  "context": { "version": "0.51.0", "os": "windows", "arch": "x64", "node": "22", "locale": "pt-BR", "layout": "classic", "theme": "dark" },
  "counters": {
    "tab.opened": { "chat": 41, "office": 6, "plan": 12 },
    "runtime.turns": { "opencode": 180, "copilot": 22 },
    "team.size.max": { "5-10": 1 },
    "runtime.failed": { "copilot:signin": 1 }
  }
}
```

`report` is a random UUID made for this report and discarded once it's sent: it lets the endpoint drop
a report sent twice, and links to nothing. The day is the copy's local date. Sending never holds
anything up: a background request with a short timeout; a report that can't be sent is kept for the
next try, for up to 7 days, then dropped.

### First-run steps

A person who gives up during the first run usually closes Symbio and never starts it again, so a daily
report would never tell us about them. The first run sends each step as it's reached, like the
installers do: `POST https://symbio.linkzy.dev/telemetry/first-run` with the step, the seconds since
the first run began (in ranges), the context above, and a **random id for that first run**, kept only
in memory. Restarting Symbio during the first run starts a new attempt with a new id.

Steps (each sent once per attempt):

| Step | When |
|---|---|
| `shown` | The first-run screen appears |
| `runtime-chosen` | A runtime is picked (which one) |
| `runtime-installing` | Symbio starts installing it |
| `runtime-installed` | The install finished, or one on the computer was found |
| `runtime-failed` | Installing or starting it failed (a code, see *Problems*) |
| `signed-in` | The account is ready (or not needed: OpenCode's free models) |
| `git` | git was found or installed, or the human went on without it |
| `done` | The first run is finished |
| `project-created` | The first project is created |
| `first-message` | The first message is sent to core |
| `first-reply` | core answered for the first time |

The last three happen after the first-run screen but belong to the same question (did they get to use
it?); they're sent the same way, with the same id, the first time each happens on this computer. A
small flag in `~/.symbio/telemetry.json` (`firstRun: "done"`, no id) says they've all been sent.

The first-run screen says that these steps are counted, in one line, with a link to the explanation and
a way to turn it off right there (before Settings exists for them).

Together with the installer signals this gives the whole path: started installing → installed →
first run started → each step → first reply. The installer's id and the first run's can't be linked to
each other by design; the endpoint compares totals per day.

### Problem report

When something fails in a way the human sees (a runtime that won't start, a crash, an error page), the
place that shows it gets a **Send a report** button. It opens a dialog with:

- what will be sent, exactly, as text the human can read (and copy);
- a note field (optional, free text: the only one, typed by them, sent only if they fill it);
- Send / Don't send.

The report carries the context, the error's code and category, Symbio's own stack frames (file
relative to Symbio's package, line, function), the runtime and its version, and the last few events of
that runtime from Symbio's side (codes, not texts). Never: the error message (it can hold paths,
names, tokens), the project, the conversation.

The existing *Report a problem* link (a GitHub issue or the form) stays; this is for problems Symbio
noticed itself.

## The schema

`src/server/telemetry/schema.ts` declares every counter, in one place:

```ts
export const COUNTERS = {
  "tab.opened": {
    question: "Which parts of the app are used?",
    kind: "values",
    values: ["chat", "plan", "office", "explorer", "docs", "files", "settings"],
    since: "0.51.0",
  },
  "team.size.max": {
    question: "How large do teams get?",
    kind: "range",
    ranges: [1, 2, 5, 11],      // 1, 2-4, 5-10, 11+
    reduce: "max",
    since: "0.51.0",
  },
  // …
} satisfies Record<string, CounterSpec>;
```

- **Adding a counter**: a line in the schema and a `count("tab.opened", "office")` where it happens.
- **Removing one**: delete the line; `count()` calls for it fail the type check, so none is left behind.
- `count()` checks the value against the schema at run time too: an unknown value becomes `other`,
  never the value itself.
- `npm run telemetry:schema` writes the schema as JSON ([telemetry-schema.json](telemetry-schema.json)), which the
  endpoint and the admin panel read for names and descriptions, from
  `https://raw.githubusercontent.com/linkzy/symbio/main/docs/telemetry-schema.json`. A unit test fails when it's
  out of date.
- A unit test sends a day's report through the real code and checks it against the schema: no field
  or value outside it.

On the endpoint, counters are stored generically (day, version, os, counter, value, total), so adding
or removing a counter needs no change there. It refuses names not matching `^[a-z0-9.-]{1,48}$`,
values over 48 characters, more than 64 values per counter and reports over 16 KB.

## What we count

First version. Ranges are shown as their labels.

**Use**: is Symbio kept, and what does using it look like?

- `day.active`: the day had at least one agent turn (yes/no).
- `projects.count`: projects on the computer (`1`, `2-5`, `6-20`, `21+`).
- `work.hours`: hours with at least one agent working (`0`, `1`, `2-4`, `5-8`, `9+`).
- `team.size.max`: the largest team of the day (`1`, `2-4`, `5-10`, `11+`).

**Runtimes and models**: which runtimes and providers deserve the attention?

- `runtime.projects`: projects per runtime (opencode, copilot, claude, codex).
- `runtime.turns`: turns per runtime.
- `runtime.version`: major.minor of each runtime in use (`opencode:2.1`).
- `model.provider`: turns per provider, from a list (openai, anthropic, github-copilot, google,
  openrouter, opencode, local, other).
- `model.small`: turns on models marked small; `model.effort`: turns with a reasoning effort set.

**Features**: what's worth more work, and what isn't used?

- `tab.opened`: Chat, Plan, Office, Explorer, Docs, Files, Settings.
- `office.used`: opened, a character picked, a bubble picked.
- `feature.on`: per project, once a day: reviewer, checks, visual-checks, pr-watch, priorities,
  autonomy-decide, depth-thorough, scheduled-jobs, budget, allowances, peak-hours, skills.
- `notify.channel`: channels turned on (browser, telegram, ntfy, webhook, smtp).
- `connection.kind`: connections set up, by kind.
- `action`: start-from-issue, briefing, brainstorm, file-edit, runtime-switch.

**Where people get stuck** (besides the first run):

- `needs-you`: questions opened, answered, set aside; `needs-you.wait`: time to an answer (ranges).
- `permission`: allowed, refused, allowed-all.
- `fallback`: retried, switched, none-fits.
- `team.stopped`: teams paused or stopped by hand.

**Problems**: what fails, on which systems and runtimes?

- `runtime.failed`: per runtime and code: start, crashed, signin, too-old, not-found, port-in-use.
- `turn.failed`: per category: network, limit, context, auth, provider, timeout.
- `watchdog`: stuck, recovered, interrupted.
- `env`: vault-unavailable, git-missing, script-policy.
- `error.server`, `error.client`: per fingerprint (a hash of Symbio's own stack frames, see below).

**Performance**: is Symbio getting heavier?

- `start.time`, `memory.median`: ranges.
- `office.render`: gpu / software; `office.fps`: ranges.

**Never counted:** paths, project, agent or file names, purposes, messages, prompts, file or task
contents, notification or connection addresses, error texts, model names outside the list, exact
counts that could single someone out, any id that lasts more than one report.

### Error fingerprints

An error's fingerprint is a short hash of its type and Symbio's own frames (file relative to the
package, function, line), ignoring frames outside Symbio. The same bug gives the same fingerprint on
every computer, and the fingerprint says nothing about the computer. The endpoint lists fingerprints
by how many reports have them; a problem report sent for one shows what it is.

## Turning it off

- **Settings → About → Usage statistics**: one switch for the daily report and the first-run steps.
  Off: nothing is counted or sent, `telemetry.json` is deleted. The update check's install id keeps its
  own switch, as today.
- **The first-run screen**: one line saying what's counted, with *Don't count* right there.
- **Environment**: `SYMBIO_NO_TELEMETRY=1`, `DO_NOT_TRACK=1` (and `SYMBIO_UPDATE_URL=off`) turn off
  every channel, including the installers' signals and the install id.
- **Never sent from**: development folders (not installed from npm), the tests, CI (`CI` set).
- Problem reports are never sent without the human pressing *Send*.

## The endpoint and the data

- `POST /telemetry/day`, `POST /telemetry/first-run`, `POST /telemetry/problem` on
  symbio.linkzy.dev. They answer `204` and nothing else; Symbio never waits on them.
- The connection's address is used to find the country (as for update checks) and is never stored.
  The country is kept only in daily totals, never per report.
- Daily reports and first-run steps are kept 90 days, then only their totals per day, version, system
  and country. Problem reports are kept 180 days.
- **Public data**: `GET /telemetry/totals.json` (totals per day for a date range) and the admin panel's
  Usage and First run pages. Any group of fewer than 5 copies is left out of the public totals (it
  would single people out in a small project); the admin panel shows it.

## Legal notes

Not legal advice; the final design should get one review by a lawyer.

- **LGPD and GDPR.** The install id with its dates is pseudonymous personal data, and is treated as such
  today: legitimate interest, explained, can be turned off, kept 90 days. The new channels carry no
  lasting id and fixed values only, so they're meant to be anonymous; their totals are, with small
  groups left out.
- **ePrivacy (EU), article 5(3).** Storing or reading information on the user's device can need
  consent. The new channels store only the day's counters (no id) on the computer, and say so at the
  first run with a way to turn them off at once. Problem reports are consent by design (*Send*).
- **Marco Civil da Internet, article 15 (Brazil).** Requires keeping access logs (address, date and
  time) for 6 months, but only for providers set up as a company and run professionally for profit.
  As a free open-source project of a person, symbio.linkzy.dev isn't one; if that changes, the endpoint
  would need such logs, kept apart from the telemetry and never joined to it.
- No other rule we know of requires storing addresses for this.

## Distribution

- Nothing is sent from npm install scripts (Symbio has none) or by the installers beyond their current
  signals.
- Requests go to symbio.linkzy.dev over HTTPS, in Symbio's own process, with short timeouts: no extra
  processes, nothing hidden, nothing read from the computer beyond the fixed fields.
- README, [security.md](security.md) and Settings → About describe it, with this page.

## Order of work

1. The admin panel redesign on the site (in progress).
2. The endpoint: the three routes, storage, the public totals, and the panel's Usage and First run pages.
3. In Symbio: the schema, `count()`, the daily report and the first-run steps, Settings and the
   first-run line, `DO_NOT_TRACK`; the counters for use, runtimes and problems first, then features.
4. Problem reports and fingerprints.
5. The remaining counters (stuck, performance), as questions come up.

Each step ships only when the endpoint is ready to receive it.
