// Peak hours: the times a provider charges more (or counts more against a subscription). Kept per
// provider in ~/.symbio/peak-hours.json, shared by every project; a project marks which of its
// models to avoid then (Project.avoidPeak), and team/peak.ts moves agents off them and back.

import { promises as fs } from "node:fs";
import path from "node:path";

/** One window: on these weekdays (0 = Sunday), from `from` to `to` ("HH:MM"; `to` at or before `from` runs past midnight). */
export interface PeakWindow {
  days: number[];
  from: string;
  to: string;
}

export interface PeakHours {
  /** The clock the windows are in: UTC (as providers publish them) or the computer's. */
  timeZone: "UTC" | "local";
  windows: PeakWindow[];
}

/**
 * Known schedules, from the providers' (or resellers') own documents. DeepSeek charges by the hour
 * since 16 Aug 2026: full price 01:00–04:00 and 06:00–10:00 UTC on weekdays, half price otherwise
 * (Command Code's pricing page, which applies it to the DeepSeek V4 models it serves).
 */
export const PEAK_PRESETS: { id: string; name: string; source: string; hours: PeakHours }[] = [
  {
    id: "deepseek",
    name: "DeepSeek (V4 models)",
    source: "https://commandcode.ai/docs/resources/pricing-limits",
    hours: {
      timeZone: "UTC",
      windows: [
        { days: [1, 2, 3, 4, 5], from: "01:00", to: "04:00" },
        { days: [1, 2, 3, 4, 5], from: "06:00", to: "10:00" },
      ],
    },
  },
];

const TIME = /^([01]\d|2[0-3]):[0-5]\d$|^24:00$/;
const minutes = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3, 5));

/** A schedule as the human gave it, checked; throws with a reason a person can act on. */
export function cleanHours(h: any): PeakHours {
  if (!h || (h.timeZone !== "UTC" && h.timeZone !== "local")) throw new Error("Say which clock the hours are in: UTC or local.");
  if (!Array.isArray(h.windows) || h.windows.length > 20) throw new Error("Give the peak hours as a list of windows.");
  const windows = h.windows.map((w: any) => {
    const days = [...new Set<number>((Array.isArray(w?.days) ? w.days : []).map(Number))].filter((d) => Number.isInteger(d) && d >= 0 && d <= 6).sort();
    if (!days.length) throw new Error("Each window needs at least one day.");
    if (!TIME.test(String(w.from)) || !TIME.test(String(w.to))) throw new Error("Times are HH:MM, like 09:00.");
    if (w.from === w.to) throw new Error("A window can't start and end at the same time.");
    return { days, from: String(w.from), to: String(w.to) };
  });
  return { timeZone: h.timeZone, windows };
}

/** The weekday and minute of the day on this schedule's clock. */
function clockOf(hours: PeakHours, t: number) {
  const d = new Date(t);
  return hours.timeZone === "UTC" ? { day: d.getUTCDay(), min: d.getUTCHours() * 60 + d.getUTCMinutes() } : { day: d.getDay(), min: d.getHours() * 60 + d.getMinutes() };
}

/** Whether `t` falls in one of the schedule's windows. */
export function inPeak(hours: PeakHours | undefined, t = Date.now()): boolean {
  if (!hours) return false;
  const { day, min } = clockOf(hours, t);
  const yesterday = (day + 6) % 7;
  return hours.windows.some((w) => {
    const from = minutes(w.from);
    const to = minutes(w.to);
    if (from < to) return w.days.includes(day) && min >= from && min < to;
    // Past midnight: the evening part on its own day, the morning part on the next.
    return (w.days.includes(day) && min >= from) || (w.days.includes(yesterday) && min < to);
  });
}

/** When the schedule next changes state (peak starts or ends), within a week; null if it never does. */
export function nextChange(hours: PeakHours | undefined, t = Date.now()): number | null {
  if (!hours) return null;
  const now = inPeak(hours, t);
  const start = Math.floor(t / 60_000) * 60_000 + 60_000;
  for (let at = start; at < t + 8 * 24 * 3600_000; at += 60_000) if (inPeak(hours, at) !== now) return at;
  return null;
}

export const providerOf = (model: string) => model.split("/")[0];

/** The human's peak hours per provider id ("deepseek", "commandcode"…). */
export class PeakBook {
  hours: Record<string, PeakHours> = {};
  private readonly file: string;
  private loaded: Promise<unknown>;

  constructor(dir: string) {
    this.file = path.join(dir, "peak-hours.json");
    this.loaded = fs
      .readFile(this.file, "utf8")
      .then((text) => (this.hours = JSON.parse(text)))
      .catch(() => (this.hours = {}));
  }

  async all() {
    await this.loaded;
    return this.hours;
  }

  /** A model's provider schedule, once loaded (the watch loads it before its first check). */
  of(model: string): PeakHours | undefined {
    return this.hours[providerOf(model)];
  }

  async set(provider: string, hours: PeakHours | null) {
    await this.loaded;
    if (hours) this.hours[provider] = hours;
    else delete this.hours[provider];
    await fs.mkdir(path.dirname(this.file), { recursive: true });
    await fs.writeFile(this.file, JSON.stringify(this.hours, null, 2));
  }
}
