// Subscription allowances, read live: how much of a plan's limits is used, how fast it's going, and
// whether a limit will be reached before it resets. OpenCode Go reports its limits at
// GET https://opencode.ai/inference/go/v1/usage with the Go key (a 5-hour "rolling" window worth 20%
// of the month, "weekly" worth 50% resetting Monday 00:00 UTC, and "monthly"), each as
// { status, percent, resetsAt } (docs/opencode-api.md). The key is the human's, kept in the vault
// (secrets.ts): it never reaches the browser or agents. Readings are kept for a week, for the pace.

import { promises as fs } from "node:fs";
import path from "node:path";
import { writeFileAtomic } from "./fsutil.js";
import type { SecretVault } from "./secrets.js";

export const METERS = ["rolling", "weekly", "monthly"] as const;
export type MeterName = (typeof METERS)[number];

export interface Meter {
  status: string;
  /** Used, 0–100. */
  percent: number;
  resetsAt: string;
}

export interface Reading {
  at: number;
  meters: Partial<Record<MeterName, Meter>>;
}

/** The plans Symbio can read; one for now. */
export const PLANS = {
  "opencode-go": { name: "OpenCode Go", url: () => process.env.SYMBIO_GO_USAGE_URL ?? "https://opencode.ai/inference/go/v1/usage" },
} as const;
export type PlanId = keyof typeof PLANS;

/** How far back the pace looks, per meter: a 5-hour window moves fast, a month slowly. */
const LOOKBACK_MS: Record<MeterName, number> = { rolling: 2 * 3600_000, weekly: 24 * 3600_000, monthly: 3 * 24 * 3600_000 };
/** The pace needs readings this far apart (percents are whole numbers). */
const MIN_SPAN_MS = 10 * 60_000;
const KEEP_MS = 8 * 24 * 3600_000;
// SYMBIO_ALLOWANCE_TICK_MS shortens the polling, for the end-to-end tests.
const TICK_MS = Number(process.env.SYMBIO_ALLOWANCE_TICK_MS ?? 2 * 60_000);

export interface Forecast {
  /** Percent used per hour lately; null without enough readings yet. */
  perHour: number | null;
  /** At this pace, when it reaches 100% (only if before it resets). */
  fullAt: number | null;
  /** Where it ends when it resets, at this pace (when it doesn't reach 100%). */
  endPercent: number | null;
}

/** The pace of one meter from the readings of its current window, and where it leads. */
export function forecast(readings: Reading[], name: MeterName, now = Date.now()): Forecast {
  const last = readings.at(-1)?.meters[name];
  if (!last) return { perHour: null, fullAt: null, endPercent: null };
  const resets = Date.parse(last.resetsAt);
  // Same window only (the same reset time), and recent: a new window starts the pace over.
  const window = readings.filter((r) => r.meters[name]?.resetsAt === last.resetsAt && r.at >= now - LOOKBACK_MS[name]);
  const first = window[0];
  const end = window.at(-1)!;
  if (!first || end.at - first.at < MIN_SPAN_MS) return { perHour: null, fullAt: null, endPercent: null };
  const perHour = Math.max(0, (end.meters[name]!.percent - first.meters[name]!.percent) / ((end.at - first.at) / 3600_000));
  const left = 100 - last.percent;
  if (left <= 0) return { perHour, fullAt: end.at, endPercent: null };
  const fullAt = perHour > 0 ? end.at + (left / perHour) * 3600_000 : null;
  if (fullAt !== null && fullAt < resets) return { perHour, fullAt, endPercent: null };
  const hoursLeft = Math.max(0, (resets - end.at) / 3600_000);
  return { perHour, fullAt: null, endPercent: Math.min(100, Math.round(last.percent + perHour * hoursLeft)) };
}

interface PlanState {
  readings: Reading[];
  error?: string | null;
  checkedAt?: number;
}

export class Allowances {
  private state: Partial<Record<PlanId, PlanState>> = {};
  private readonly file: string;
  private timer: NodeJS.Timeout | null = null;
  private loaded: Promise<void>;

  constructor(
    dir: string,
    private readonly vault: SecretVault,
    private readonly fetcher: typeof fetch = fetch,
  ) {
    this.file = path.join(dir, "allowances.json");
    this.loaded = fs
      .readFile(this.file, "utf8")
      .then((text) => void (this.state = JSON.parse(text)))
      .catch(() => {});
  }

  private keyName = (plan: PlanId) => `allowance:${plan}`;

  start() {
    this.timer ??= setInterval(() => void this.pollAll().catch(() => {}), TICK_MS);
    void this.pollAll().catch(() => {});
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  private async pollAll() {
    for (const plan of Object.keys(PLANS) as PlanId[]) if (await this.vault.has(this.keyName(plan))) await this.poll(plan);
  }

  /** Reads a plan's meters now and keeps the reading; an error is kept to show (the key stays). */
  async poll(plan: PlanId): Promise<void> {
    await this.loaded;
    const key = await this.vault.get(this.keyName(plan));
    if (!key) return;
    const state = (this.state[plan] ??= { readings: [] });
    state.checkedAt = Date.now();
    try {
      const res = await this.fetcher(PLANS[plan].url(), { headers: { authorization: `Bearer ${key}` }, signal: AbortSignal.timeout(20_000) });
      const body: any = await res.json().catch(() => null);
      if (!res.ok) throw new Error(res.status === 401 ? "The key was refused (401): check it." : body?.error?.message ?? `HTTP ${res.status}`);
      const meters: Reading["meters"] = {};
      for (const name of METERS) {
        const m = body?.usage?.[name];
        // Only what the page shows: whitelisted fields, never the whole answer.
        if (m && typeof m.percent === "number") meters[name] = { status: String(m.status ?? ""), percent: Math.max(0, Math.min(100, m.percent)), resetsAt: String(m.resetsAt ?? "") };
      }
      if (!Object.keys(meters).length) throw new Error("The answer had no usage meters.");
      state.readings = [...state.readings.filter((r) => r.at > Date.now() - KEEP_MS), { at: Date.now(), meters }];
      state.error = null;
    } catch (err) {
      state.error = (err as Error).message;
    }
    await this.save();
  }

  /** Sets (or with null, removes) a plan's key, and reads it at once so a wrong key shows now. */
  async setKey(plan: PlanId, key: string | null) {
    await this.loaded;
    if (key) {
      await this.vault.set(this.keyName(plan), key.trim());
      await this.poll(plan);
    } else {
      await this.vault.deletePrefix(this.keyName(plan));
      delete this.state[plan];
      await this.save();
    }
  }

  /** For the page: each plan, whether it has a key, its meters now and their forecasts. Never the key. */
  async status() {
    await this.loaded;
    const now = Date.now();
    const out = [];
    for (const plan of Object.keys(PLANS) as PlanId[]) {
      const state = this.state[plan];
      const last = state?.readings.at(-1);
      out.push({
        plan,
        name: PLANS[plan].name,
        hasKey: await this.vault.has(this.keyName(plan)),
        error: state?.error ?? null,
        checkedAt: state?.checkedAt ?? null,
        readAt: last?.at ?? null,
        meters: METERS.filter((m) => last?.meters[m]).map((name) => ({ name, ...last!.meters[name]!, ...forecast(state!.readings, name, now) })),
      });
    }
    return out;
  }

  private async save() {
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await writeFileAtomic(this.file, JSON.stringify(this.state));
  }
}
