// Peak hours, per project: the models it avoids then (Project.avoidPeak) whose provider is in its peak
// hours now (peak.ts) go in Project.peakNow, and the team moves agents off them (Team.enforceModels):
// unpinned ones to another model they may use, at the end of their turn; pinned ones wait. When the
// hours end, they're usable again and moved agents go back (Agent.peakFrom). Checked every minute.

import { inPeak, nextChange, PeakBook, providerOf } from "../peak.js";
import type { Project } from "../store.js";

export interface PeakHost {
  projects(): Project[];
  save(project: Project): Promise<void>;
  /** A line for the human (Messages). */
  tellHuman(project: Project, text: string): Promise<void>;
  /** Move or hold agents on models they can't use now; bring back those moved for peak hours. */
  enforce(project: Project): Promise<void>;
}

// SYMBIO_PEAK_TICK_MS shortens the check, for the end-to-end tests.
const TICK_MS = Number(process.env.SYMBIO_PEAK_TICK_MS ?? 60_000);

/** "10:00 UTC" or "18:30" (the computer's clock), for a message. */
function clock(t: number, utc: boolean) {
  const d = new Date(t);
  const hh = String(utc ? d.getUTCHours() : d.getHours()).padStart(2, "0");
  const mm = String(utc ? d.getUTCMinutes() : d.getMinutes()).padStart(2, "0");
  return `${hh}:${mm}${utc ? " UTC" : ""}`;
}

export class PeakWatch {
  private timer: NodeJS.Timeout | null = null;
  private running = new Map<string, Promise<void>>();

  constructor(
    readonly book: PeakBook,
    private readonly host: PeakHost,
    private readonly now: () => number = Date.now,
  ) {}

  start() {
    this.timer ??= setInterval(() => {
      for (const project of this.host.projects()) {
        // Moved agents come back between turns: keep checking while any wait to.
        if (project.avoidPeak?.length || project.peakNow?.length || project.agents.some((a) => a.peakFrom)) void this.check(project).catch(() => {});
      }
    }, TICK_MS);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** The models of this project in their peak hours now, among those it avoids. */
  async peakModels(project: Project): Promise<string[]> {
    await this.book.all();
    const t = this.now();
    return (project.avoidPeak ?? []).filter((m) => project.allowedModels.includes(m) && inPeak(this.book.of(m), t)).sort();
  }

  /** One check at a time per project. */
  check(project: Project): Promise<void> {
    const previous = this.running.get(project.id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(() => this.run(project));
    this.running.set(project.id, next);
    void next.finally(() => {
      if (this.running.get(project.id) === next) this.running.delete(project.id);
    });
    return next;
  }

  private async run(project: Project) {
    const now = await this.peakModels(project);
    const before = project.peakNow ?? [];
    if (now.join() !== before.join()) {
      if (now.length) project.peakNow = now;
      else delete project.peakNow;
      await this.host.save(project);
      const started = now.filter((m) => !before.includes(m));
      const ended = before.filter((m) => !now.includes(m));
      for (const [provider, models] of groupByProvider(started)) {
        const hours = this.book.hours[provider];
        const end = nextChange(hours, this.now());
        await this.host.tellHuman(
          project,
          `Peak hours for ${provider}${end ? ` until ${clock(end, hours?.timeZone === "UTC")}` : ""}: the team won't use ${models.join(", ")} until then. ` +
            "Agents on them move to another model at the end of their turn; pinned ones wait.",
        );
      }
      if (ended.length) await this.host.tellHuman(project, `${[...groupByProvider(ended).keys()].join(", ")}'s peak hours are over: ${ended.join(", ")} can be used again.`);
    }
    await this.host.enforce(project);
  }
}

function groupByProvider(models: string[]) {
  const out = new Map<string, string[]>();
  for (const m of models) out.set(providerOf(m), [...(out.get(providerOf(m)) ?? []), m]);
  return out;
}
