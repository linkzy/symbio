// Daily usage across every project, per model: Symbio keeps running totals per agent (costs.ts),
// not a history, so once a minute the totals are compared with the last ones and what grew goes to
// the day (the computer's). Totals that go down (an agent's or project's data removed) don't
// subtract. Kept in ~/.symbio/usage-daily.json for 60 days; it starts on the first check, so days
// before this existed have nothing.

import { promises as fs } from "node:fs";
import path from "node:path";
import { addUsage, agentUsageByModel, emptyUsage, type Usage } from "./costs.js";
import { writeFileAtomic } from "./fsutil.js";
import type { Project } from "./store.js";
import { localDay } from "./team/budget.js";

const KEYS = ["cost", "input", "output", "reasoning", "cacheRead", "cacheWrite"] as const;
const KEEP_DAYS = 60;
const TICK_MS = Number(process.env.SYMBIO_LEDGER_TICK_MS ?? 60_000);

interface LedgerFile {
  /** The totals per model at the last check. */
  last: Record<string, Usage> | null;
  /** What each day added, per model. */
  days: Record<string, Record<string, Usage>>;
}

/** Every project's use so far, per model. */
export function totalsByModel(projects: Project[]): Record<string, Usage> {
  const out: Record<string, Usage> = {};
  for (const project of projects) {
    for (const agent of project.agents) {
      for (const [model, usage] of Object.entries(agentUsageByModel(agent))) out[model] = addUsage(out[model] ?? emptyUsage(), usage);
    }
  }
  return out;
}

export class UsageLedger {
  private data: LedgerFile = { last: null, days: {} };
  private readonly file: string;
  private loaded: Promise<void>;
  private timer: NodeJS.Timeout | null = null;

  constructor(
    dir: string,
    private readonly projects: () => Project[],
    private readonly now: () => number = Date.now,
  ) {
    this.file = path.join(dir, "usage-daily.json");
    this.loaded = fs
      .readFile(this.file, "utf8")
      .then((text) => void (this.data = { last: null, days: {}, ...JSON.parse(text) }))
      .catch(() => {});
  }

  start() {
    this.timer ??= setInterval(() => void this.record().catch(() => {}), TICK_MS);
    void this.record().catch(() => {});
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** Adds what grew since the last check to today. */
  async record(): Promise<void> {
    await this.loaded;
    const totals = totalsByModel(this.projects());
    const last = this.data.last;
    this.data.last = totals;
    // The first check only sets where counting starts: earlier use has no day.
    if (last) {
      const today = localDay(this.now());
      for (const [model, total] of Object.entries(totals)) {
        const before = last[model] ?? emptyUsage();
        const grew = emptyUsage();
        let any = false;
        for (const k of KEYS) {
          grew[k] = Math.max(0, (total[k] ?? 0) - (before[k] ?? 0));
          if (grew[k] > 0) any = true;
        }
        if (!any) continue;
        const day = (this.data.days[today] ??= {});
        day[model] = addUsage(day[model] ?? emptyUsage(), grew);
      }
      const keep = new Set(this.lastDays(KEEP_DAYS));
      for (const day of Object.keys(this.data.days)) if (!keep.has(day)) delete this.data.days[day];
    }
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await writeFileAtomic(this.file, JSON.stringify(this.data));
  }

  /** The last `n` local days, oldest first, today last. */
  lastDays(n: number): string[] {
    const out: string[] = [];
    const d = new Date(this.now());
    d.setHours(12, 0, 0, 0);
    for (let i = 0; i < n; i++) {
      out.unshift(localDay(d.getTime()));
      d.setDate(d.getDate() - 1);
    }
    return out;
  }

  /** Each of the last `n` days, per model (today up to now). */
  async days(n: number): Promise<{ day: string; models: Record<string, Usage> }[]> {
    await this.record();
    return this.lastDays(n).map((day) => ({ day, models: this.data.days[day] ?? {} }));
  }

  /** When counting started (the oldest day with anything), to say there's no earlier data. */
  get since(): string | null {
    return Object.keys(this.data.days).sort()[0] ?? null;
  }
}
