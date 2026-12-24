// Everything usage telemetry can send (docs/telemetry.md), in one place: the context sent with every
// report, the daily counters, the first-run steps and what a problem report holds. Adding a counter is
// one entry here (and a count() where it happens); removing one is deleting the entry. The schema is
// published as docs/telemetry-schema.json (`npm run telemetry:schema`), which symbio.linkzy.dev reads
// for names and descriptions; the endpoint itself stores counters generically.

export const SCHEMA_VERSION = 1;

export type Group = "use" | "runtimes" | "features" | "stuck" | "problems" | "performance";

export const GROUPS: Record<Group, string> = {
  use: "Is Symbio kept, and what does using it look like?",
  runtimes: "Which runtimes and providers deserve the attention?",
  features: "What's worth more work, and what isn't used?",
  stuck: "Where do people get stuck?",
  problems: "What fails, on which systems and runtimes?",
  performance: "Is Symbio getting heavier?",
};

interface Base {
  group: Group;
  /** The question the counter answers. */
  question: string;
  /** The Symbio version that started sending it. */
  since: string;
}
/** A count per value, from a fixed list. */
export interface ValuesCounter extends Base {
  kind: "values";
  values: readonly string[];
}
/** A count per value, values matching a pattern (versions, fingerprints): at most maxValues a day. */
export interface PatternCounter extends Base {
  kind: "pattern";
  pattern: string;
  maxValues: number;
}
/** One value a day: the range a number fell in (the day's largest, or its last). */
export interface RangeCounter extends Base {
  kind: "range";
  ranges: readonly string[];
  reduce: "max" | "last";
}
export type CounterSpec = ValuesCounter | PatternCounter | RangeCounter;

const RUNTIMES = ["opencode", "copilot", "claude", "codex"] as const;
const RUNTIME_FAILURES = ["start", "crashed", "signin", "too-old", "not-found", "port-in-use"] as const;
const RUNTIME_FAILED = RUNTIMES.flatMap((r) => RUNTIME_FAILURES.map((f) => `${r}:${f}`));
const SINCE = "0.51.0";

export const COUNTERS = {
  // ---- use
  "day.active": { group: "use", question: "Did an agent work today?", kind: "values", values: ["yes", "no"], since: SINCE },
  "projects.count": { group: "use", question: "How many projects are on the computer?", kind: "range", ranges: ["0", "1", "2-5", "6-20", "21+"], reduce: "last", since: SINCE },
  "work.hours": { group: "use", question: "For how many hours of the day was an agent working?", kind: "range", ranges: ["0", "1", "2-4", "5-8", "9+"], reduce: "last", since: SINCE },
  "team.size.max": { group: "use", question: "How large did the largest team get today?", kind: "range", ranges: ["1", "2-4", "5-10", "11+"], reduce: "max", since: SINCE },

  // ---- runtimes and models
  "runtime.projects": { group: "runtimes", question: "Which runtimes do projects use?", kind: "values", values: RUNTIMES, since: SINCE },
  "runtime.turns": { group: "runtimes", question: "Which runtimes do the work (agent turns)?", kind: "values", values: RUNTIMES, since: SINCE },
  "runtime.version": { group: "runtimes", question: "Which runtime versions are in use (major.minor)?", kind: "pattern", pattern: `^(${RUNTIMES.join("|")}):\\d{1,3}\\.\\d{1,3}$`, maxValues: 8, since: SINCE },
  "model.provider": {
    group: "runtimes",
    question: "Which model providers do the work (agent turns)?",
    kind: "values",
    values: ["openai", "anthropic", "github-copilot", "google", "openrouter", "opencode", "azure", "local", "other"],
    since: SINCE,
  },
  "model.flags": { group: "runtimes", question: "How many turns run on small models, or with a reasoning effort set?", kind: "values", values: ["small", "effort"], since: SINCE },

  // ---- features
  "tab.opened": { group: "features", question: "Which parts of a project are opened?", kind: "values", values: ["chat", "plan", "office", "explorer", "docs", "files", "settings"], since: SINCE },
  "office.used": { group: "features", question: "Is the Office looked at, and used?", kind: "values", values: ["opened", "character", "bubble"], since: SINCE },
  "feature.on": {
    group: "features",
    question: "Which project features are turned on (per project, once a day)?",
    kind: "values",
    values: ["reviewer", "checks", "visual-checks", "pr-watch", "priorities", "autonomy-decide", "depth-thorough", "scheduled-jobs", "budget", "allowances", "peak-hours", "skills"],
    since: SINCE,
  },
  "notify.channel": { group: "features", question: "Which notification channels are on?", kind: "values", values: ["browser", "telegram", "ntfy", "webhook", "smtp"], since: SINCE },
  "connection.kind": { group: "features", question: "Which kinds of connection are set up?", kind: "values", values: ["github", "azure", "server", "ftp"], since: SINCE },
  action: { group: "features", question: "Which actions are used?", kind: "values", values: ["start-from-issue", "briefing", "brainstorm", "file-edit", "runtime-switch"], since: SINCE },

  // ---- where people get stuck
  "needs-you": { group: "stuck", question: "What happens to the questions for the human?", kind: "values", values: ["opened", "answered", "set-aside"], since: SINCE },
  "needs-you.wait": { group: "stuck", question: "How long do questions wait for an answer?", kind: "values", values: ["<1m", "1-10m", "10-60m", "1-8h", "8h+"], since: SINCE },
  permission: { group: "stuck", question: "What does the human answer to permission requests?", kind: "values", values: ["allowed", "refused", "allowed-all"], since: SINCE },
  fallback: { group: "stuck", question: "What happens when a model can't answer?", kind: "values", values: ["retried", "switched", "none-fits"], since: SINCE },
  "team.stopped": { group: "stuck", question: "How often are teams paused or stopped by hand?", kind: "values", values: ["paused", "stopped"], since: SINCE },

  // ---- problems
  "runtime.failed": { group: "problems", question: "Which runtimes fail, and how?", kind: "values", values: RUNTIME_FAILED, since: SINCE },
  "turn.failed": { group: "problems", question: "Why do agent turns fail?", kind: "values", values: ["network", "limit", "context", "auth", "provider", "timeout", "other"], since: SINCE },
  watchdog: { group: "problems", question: "How often do agents get stuck, and recover?", kind: "values", values: ["stuck", "recovered", "interrupted"], since: SINCE },
  env: { group: "problems", question: "What's missing or wrong on the computer?", kind: "values", values: ["vault-unavailable", "git-missing", "script-policy", "node-advisory"], since: SINCE },
  "error.server": { group: "problems", question: "Which errors does Symbio's server hit (by fingerprint)?", kind: "pattern", pattern: "^[0-9a-f]{12}$", maxValues: 32, since: SINCE },
  "error.client": { group: "problems", question: "Which errors does the app in the browser hit (by fingerprint)?", kind: "pattern", pattern: "^[0-9a-f]{12}$", maxValues: 32, since: SINCE },

  // ---- performance
  "start.time": { group: "performance", question: "How long does Symbio take to start?", kind: "range", ranges: ["<2s", "2-5s", "5-15s", "15s+"], reduce: "max", since: SINCE },
  "memory.median": { group: "performance", question: "How much memory does Symbio use?", kind: "range", ranges: ["<200MB", "200-500MB", "500MB-1GB", "1GB+"], reduce: "last", since: SINCE },
  "office.render": { group: "performance", question: "Is the Office drawn by a graphics card?", kind: "values", values: ["gpu", "software"], since: SINCE },
  "office.fps": { group: "performance", question: "How smooth is the Office (frames a second)?", kind: "range", ranges: ["<10", "10-24", "24-50", "50+"], reduce: "last", since: SINCE },
} as const satisfies Record<string, CounterSpec>;

export type CounterName = keyof typeof COUNTERS;

/** Sent with every report and first-run step. */
export const CONTEXT = {
  version: { pattern: "^\\d{1,3}\\.\\d{1,3}\\.\\d{1,3}(-[0-9a-z.]{1,20})?$" },
  os: { values: ["windows", "macos", "linux", "other"] },
  arch: { values: ["x64", "arm64", "other"] },
  node: { pattern: "^\\d{1,3}$" },
  locale: { values: ["en", "pt-BR", "other"] },
  layout: { values: ["classic", "workbench"] },
  theme: { values: ["light", "dark", "custom"] },
  install: { values: ["installer", "npm"] },
} as const;

/** The first run's steps, in order, each sent once per attempt as it's reached. */
export const FIRST_RUN_STEPS = [
  { step: "shown", question: "The first-run screen appeared." },
  { step: "runtime-chosen", question: "A runtime was picked.", values: RUNTIMES },
  { step: "runtime-installing", question: "Symbio started installing it.", values: RUNTIMES },
  { step: "runtime-installed", question: "It was installed, or found on the computer.", values: RUNTIMES },
  { step: "runtime-failed", question: "Installing or starting it failed.", values: RUNTIME_FAILED },
  { step: "signed-in", question: "Its account is ready (or none is needed).", values: RUNTIMES },
  { step: "git", question: "git was found, installed, or skipped.", values: ["found", "installed", "skipped"] },
  { step: "done", question: "The first-run screen was finished." },
  { step: "project-created", question: "The first project was created." },
  { step: "first-message", question: "The first message was sent to core." },
  { step: "first-reply", question: "core answered for the first time." },
] as const;

/** Time since the first run began, when a step is reached. */
export const FIRST_RUN_SECS = ["<10s", "10-30s", "30s-2m", "2-10m", "10-60m", "1h+"] as const;

/** A problem report, sent only when the human presses Send. */
export const PROBLEM = {
  categories: ["runtime", "turn", "server", "client", "update", "install"],
  code: { pattern: "^[a-z0-9.:-]{1,48}$" },
  fingerprint: { pattern: "^[0-9a-f]{12}$" },
  frames: { max: 20, file: { pattern: "^[A-Za-z0-9_./-]{1,120}$" }, fn: { pattern: "^[A-Za-z0-9_$.<>-]{0,80}$" } },
  events: { max: 20, pattern: "^[a-z0-9.:-]{1,48}$" },
  note: { maxLength: 2000 },
} as const;

/** What the endpoint refuses, whatever the schema says. */
export const LIMITS = {
  name: "^[a-z0-9.-]{1,48}$",
  valueLength: 48,
  valuesPerCounter: 64,
  counters: 128,
  count: 1_000_000,
  bodyBytes: 16_384,
} as const;

/** The schema as published (docs/telemetry-schema.json). */
export function publishedSchema() {
  return {
    $comment: "Generated from src/server/telemetry/schema.ts by `npm run telemetry:schema`. See docs/telemetry.md.",
    schema: SCHEMA_VERSION,
    groups: GROUPS,
    context: CONTEXT,
    counters: COUNTERS,
    firstRun: { steps: FIRST_RUN_STEPS, secs: FIRST_RUN_SECS },
    problem: PROBLEM,
    limits: LIMITS,
  };
}
