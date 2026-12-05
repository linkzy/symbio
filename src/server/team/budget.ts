// Spending limits per project (Project.budget): for the whole project and per day, in USD of the
// estimated cost Symbio already tracks (costs.ts). At a share of a limit (80% unless set) the human
// and core are told; at the limit the team is paused and the human told. A daily pause ends by itself
// when the day changes; a raised limit resumes the team; resuming it past the limit means the human
// wants to go on, so that limit doesn't pause it again.
//
// The advanced budget adds limits for core and for the helpers (together), each as one pair (total
// and daily) or a pair per provider or per model. A side's own limit pauses the team like the
// project's; a provider's or model's only stops that side using it (BudgetState.blocked): the host
// moves the agents on it to another allowed model, and holds the pinned ones until it's usable again.
//
// Symbio keeps totals, not a history: "today" is the tokens used since the day's first check, per
// model, at today's prices (so a price set later doesn't turn past use into today's spending). Models
// without a price don't count, as in the usage report.

import { costOf, emptyUsage, type Price, type Usage } from "../costs.js";
import type { Budget, BudgetSide, BudgetState, Project, SideBudget } from "../store.js";

export interface ModelSpend {
  model: string;
  usage: Usage;
  /** The price it's counted at (none: not counted). */
  price: Price | null;
}

export interface Spending {
  /** The project's estimated cost so far. */
  cost: number;
  /** Its use per model, and the price it's counted at (none: not counted). */
  models: ModelSpend[];
  /** The same use split between core and the helpers (for the advanced budget). */
  sides?: Record<BudgetSide, ModelSpend[]>;
  /** Whether a model has a price that counts (models without one can't have a limit). */
  priced?: (model: string) => boolean;
  /** The runtimes' prices are known (after a restart they may not be yet): until then nothing is judged. */
  reliable: boolean;
}

export interface BudgetHost {
  projects(): Project[];
  spent(project: Project): Promise<Spending>;
  pause(project: Project): Promise<void>;
  resume(project: Project): Promise<void>;
  /** A line for the human (Messages, and a notification). */
  tellHuman(project: Project, text: string): Promise<void>;
  /** A note for core: `wake` starts a turn (held while the team is paused). */
  tellCore(project: Project, text: string, wake: boolean): Promise<void>;
  save(project: Project): Promise<void>;
  /** The models a side may use in the project (Project.allowedModels, core's and the helpers'). */
  modelsOf?(project: Project, side: BudgetSide): string[];
  /** The models a side can't use changed (BudgetState.blocked): move or hold the agents on them, wake the freed. */
  enforce?(project: Project): Promise<void>;
}

/** The computer's local day, as "2026-11-25". */
export function localDay(t = Date.now()): string {
  const d = new Date(t);
  return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
}

/** Dollars as people read them: $12, $3.40, $0.0021. */
export function money(n: number): string {
  if (n >= 100 || Number.isInteger(n)) return `$${n.toFixed(0)}`;
  if (n >= 0.01) return `$${n.toFixed(2)}`;
  return `$${Number(n.toPrecision(2))}`;
}

/** What a pause notice starts with (notifier.ts tells a pause from a warning by it). */
export const BUDGET_PAUSED = "Paused:";

const USAGE_KEYS = ["input", "output", "reasoning", "cacheRead", "cacheWrite", "cost"] as const;

/** What these models cost: all their use, or (with the day's start) what they used since. */
function costIn(models: ModelSpend[], start?: BudgetState["dayTokens"], match: (model: string) => boolean = () => true): number {
  let total = 0;
  for (const m of models) {
    if (!m.price || !match(m.model)) continue;
    let usage = m.usage;
    if (start) {
      const from = start[m.model] ?? emptyUsage();
      usage = emptyUsage();
      // An agent removed since the morning takes its tokens with it: never below zero.
      for (const k of USAGE_KEYS) usage[k] = Math.max(0, (m.usage[k] ?? 0) - (from[k] ?? 0));
    }
    total += costOf(usage, m.price) ?? 0;
  }
  return total;
}

/** Today's cost: each model's tokens since the day began, at its price now. */
export function todayCost(spending: Spending, dayTokens: BudgetState["dayTokens"]): number {
  return costIn(spending.models, dayTokens);
}

const snapshot = (models: ModelSpend[]): BudgetState["dayTokens"] => Object.fromEntries(models.map((m) => [m.model, { ...m.usage }]));
const NO_SIDES: Record<BudgetSide, ModelSpend[]> = { core: [], helpers: [] };
const SIDES: BudgetSide[] = ["core", "helpers"];
const providerOf = (model: string) => model.split("/")[0];

/** A daily limit's id ("daily", "helpers-daily", "core:model:x/y:daily"): a new day ends its pause. */
const isDaily = (id: string) => id === "daily" || id.endsWith("-daily") || id.endsWith(":daily");

interface Limit {
  /** Which limit: "total", "daily", "core-total", "helpers:provider:deepseek:daily"… */
  id: string;
  daily: boolean;
  spent: number;
  limit: number;
  /** This limit at this amount (and day): warnings and pauses are said once per key. */
  key: string;
  label: string;
  /** At the limit: the team pauses, or a side stops using these models. */
  effect: "team" | { side: BudgetSide; models: string[]; what: string };
}

/** Whether the project has a budget at all: then only models it can count (and, per row, limit) are used. */
export function hasBudget(b: Budget | undefined | null): boolean {
  return !!b && !!(b.total || b.daily || b.core || b.helpers);
}

/**
 * Why a side can't use a model under the budget, whatever was spent: it has no price (Symbio can't
 * count it; a $0 price counts), or the side's budget is per provider or model and it has no limit.
 */
export function uncoveredReason(budget: Budget | undefined | null, side: BudgetSide, model: string, priced: boolean): "price" | "limit" | null {
  if (!hasBudget(budget)) return null;
  if (!priced) return "price";
  const b = budget![side];
  if (!b || b.by === "single") return null;
  const row = b.rows?.[b.by === "provider" ? providerOf(model) : model];
  return row && (row.total || row.daily) ? null : "limit";
}

const who = (side: BudgetSide) => (side === "core" ? "core" : "the helpers");
const whose = (side: BudgetSide) => (side === "core" ? "core's" : "the helpers'");

const CHECK_EVERY_MS = 60_000;

export class Budgets {
  private running = new Map<string, Promise<void>>();
  private timer: NodeJS.Timeout | null = null;

  constructor(
    private readonly host: BudgetHost,
    private readonly now: () => number = Date.now,
  ) {}

  /** Checks every minute: the day changes even when nobody works. */
  start() {
    this.timer ??= setInterval(() => {
      for (const project of this.host.projects()) {
        const state = project.budgetState;
        if (project.budget || state?.pausedFor || state?.blocked) void this.check(project).catch(() => {});
      }
    }, CHECK_EVERY_MS);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** The models a side may use, and those it has used. */
  private modelsOf(project: Project, side: BudgetSide, spending: Spending): string[] {
    return [...new Set([...(this.host.modelsOf?.(project, side) ?? []), ...(spending.sides ?? NO_SIDES)[side].map((m) => m.model)])];
  }

  /** Where the project stands: what it spent in all and today, against its limits; and each side, per model. */
  async status(project: Project) {
    const spending = await this.host.spent(project);
    const state = project.budgetState;
    const isToday = state?.day === localDay(this.now()) && !!state.dayTokens;
    const today = isToday ? todayCost(spending, state!.dayTokens) : 0;
    const sides = Object.fromEntries(
      SIDES.map((side) => {
        const used = (spending.sides ?? NO_SIDES)[side];
        const start = isToday ? (state!.sideTokens?.[side] ?? snapshot(used)) : snapshot(used);
        const models = this.modelsOf(project, side, spending).map((model) => {
          const one = (m: string) => m === model;
          return { model, priced: spending.priced?.(model) ?? used.some((m) => m.model === model && !!m.price), spent: costIn(used, undefined, one), today: costIn(used, start, one) };
        });
        return [side, { spent: costIn(used), today: costIn(used, start), models }];
      }),
    );
    // A model kept out for having no price that has one now (a provider just connected, its catalog read
    // since): look again rather than wait for the next minute's check.
    const priced = spending.priced;
    if (spending.reliable && priced && SIDES.some((side) => Object.entries(state?.uncovered?.[side] ?? {}).some(([m, why]) => why === "price" && priced(m)))) {
      void this.check(project).catch(() => {});
    }
    return { budget: project.budget ?? null, spent: spending.cost, today, pausedFor: state?.pausedFor ?? null, blocked: state?.blocked ?? null, uncovered: state?.uncovered ?? null, sides };
  }

  /** One check at a time per project (usage arrives in bursts); a check asked for meanwhile runs after. */
  check(project: Project): Promise<void> {
    const previous = this.running.get(project.id) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(() => this.run(project));
    this.running.set(project.id, next);
    void next.finally(() => {
      if (this.running.get(project.id) === next) this.running.delete(project.id);
    });
    return next;
  }

  /** The human resumes the team: past the limit that paused it, that's their choice to go on. */
  resumed(project: Project) {
    const state = project.budgetState;
    if (!state?.pausedFor) return;
    const key = this.limits(project, null, state).find((l) => l.id === state.pausedFor)?.key;
    if (key && !state.overridden.includes(key)) state.overridden.push(key);
    state.pausedFor = undefined;
  }

  /** Every limit the project has, with what's spent against it (nothing, without `spending`). */
  private limits(project: Project, spending: Spending | null, state: BudgetState | undefined): Limit[] {
    const budget: Budget = project.budget ?? {};
    const day = state?.day ?? localDay(this.now());
    const out: Limit[] = [];
    const add = (id: string, daily: boolean, limit: number | undefined, spent: () => number, label: string, effect: Limit["effect"]) => {
      if (!limit) return;
      const key = daily ? `daily:${day}:${id === "daily" ? "" : `${id}:`}${limit}` : `${id}:${limit}`;
      out.push({ id, daily, limit, key, label, effect, spent: spending ? spent() : 0 });
    };
    add("total", false, budget.total, () => spending!.cost, "the project's budget", "team");
    add("daily", true, budget.daily, () => (state?.dayTokens ? todayCost(spending!, state.dayTokens) : 0), "today's budget", "team");
    for (const side of SIDES) {
      const b: SideBudget | undefined = budget[side];
      if (!b) continue;
      const used = () => (spending!.sides ?? NO_SIDES)[side];
      const start = () => state?.sideTokens?.[side] ?? snapshot(used());
      if (b.by === "single") {
        add(`${side}-total`, false, b.total, () => costIn(used()), `${whose(side)} budget`, "team");
        add(`${side}-daily`, true, b.daily, () => costIn(used(), start()), `${whose(side)} budget for today`, "team");
        continue;
      }
      for (const [row, limits] of Object.entries(b.rows ?? {})) {
        const match = (m: string) => (b.by === "provider" ? providerOf(m) === row : m === row);
        const models = spending ? this.modelsOf(project, side, spending).filter(match) : [];
        const what = b.by === "provider" ? `${row}'s models` : row;
        const effect = { side, models, what };
        add(`${side}:${b.by}:${row}:total`, false, limits.total, () => costIn(used(), undefined, match), `${whose(side)} budget for ${what}`, effect);
        add(`${side}:${b.by}:${row}:daily`, true, limits.daily, () => costIn(used(), start(), match), `${whose(side)} budget for ${what} today`, effect);
      }
    }
    return out;
  }

  /** A limit that holds the team: reached, and not one the human chose to go past. */
  private holding(state: BudgetState, l: Limit) {
    return l.spent >= l.limit && !state.overridden.includes(l.key);
  }

  private async run(project: Project) {
    const spending = await this.host.spent(project);
    const { reliable } = spending;
    const sides = spending.sides ?? NO_SIDES;
    const day = localDay(this.now());
    let state: BudgetState | undefined = project.budgetState;
    let changed = false;

    if (!state || state.day !== day || !state.dayTokens) {
      const pausedDaily = !!state?.pausedFor && isDaily(state.pausedFor) && project.paused;
      const keep = (keys: string[] | undefined) => (keys ?? []).filter((k) => !k.startsWith("daily:"));
      state = {
        day,
        dayTokens: snapshot(spending.models),
        sideTokens: { core: snapshot(sides.core), helpers: snapshot(sides.helpers) },
        warned: keep(state?.warned),
        reached: keep(state?.reached),
        overridden: keep(state?.overridden),
        ...(state?.pausedFor && !isDaily(state.pausedFor) ? { pausedFor: state.pausedFor } : {}),
        ...(state?.blocked ? { blocked: state.blocked } : {}),
      };
      project.budgetState = state;
      changed = true;
      if (pausedDaily) {
        // A new day ends a daily pause, unless a limit that isn't a day's holds the team too.
        const other = reliable ? this.limits(project, spending, state).find((l) => l.effect === "team" && !l.daily && this.holding(state!, l)) : undefined;
        if (other) {
          state.pausedFor = other.id;
        } else {
          await this.host.save(project);
          await this.host.tellHuman(project, "A new day: today's budget starts again, so the team was resumed.");
          await this.host.resume(project);
          changed = false;
        }
      }
    } else if (!state.sideTokens) {
      // Saved before the advanced budget: each side's day starts now.
      state.sideTokens = { core: snapshot(sides.core), helpers: snapshot(sides.helpers) };
      changed = true;
    }
    if (!reliable) {
      if (changed) await this.host.save(project);
      return;
    }

    const limits = this.limits(project, spending, state);

    // Paused for a limit that was raised (or removed) since: the team goes on, unless another holds it.
    if (state.pausedFor && project.paused) {
      const limit = limits.find((l) => l.id === state!.pausedFor);
      if (!limit || limit.spent < limit.limit) {
        const other = limits.find((l) => l.effect === "team" && l.id !== state!.pausedFor && this.holding(state!, l));
        if (other) state.pausedFor = other.id;
        else {
          state.pausedFor = undefined;
          await this.host.save(project);
          await this.host.tellHuman(project, `The budget was ${limit ? "raised" : "removed"}, so the team was resumed.`);
          await this.host.resume(project);
        }
        changed = true;
      }
    }

    const warnAt = (project.budget?.warnAt ?? 80) / 100;
    for (const l of limits) {
      if (l.spent >= l.limit) {
        if (state.reached.includes(l.key) || state.overridden.includes(l.key)) continue;
        state.reached.push(l.key);
        if (!state.warned.includes(l.key)) state.warned.push(l.key);
        changed = true;
        if (l.effect !== "team") {
          // A provider's or model's limit: that side stops using it (enforced below), the team goes on.
          const until = l.daily ? "until tomorrow (or until you raise the limit)" : "until you raise the limit";
          await this.host.save(project);
          await this.host.tellHuman(
            project,
            `${l.label[0].toUpperCase()}${l.label.slice(1)} is reached (${money(l.spent)} of ${money(l.limit)}): ${who(l.effect.side)} won't use ${l.effect.what} ${until}. ` +
              "Agents on it move to another allowed model; pinned ones wait.",
          );
          await this.host.tellCore(
            project,
            `Symbio: ${l.label} (${money(l.limit)}) is reached: ${who(l.effect.side)} can't use ${l.effect.what} ${until.replace(" (or until you raise the limit)", "")}. ` +
              "Agents on it were moved to another allowed model (pinned ones wait for it). Plan with the models still available.",
            false,
          );
          continue;
        }
        const pausing = !project.paused;
        // Whatever paused the team, it's held by this limit now (a limit that isn't a day's outlasts a day's).
        if (!state.pausedFor || isDaily(state.pausedFor)) state.pausedFor = l.id;
        await this.host.save(project);
        if (pausing) await this.host.pause(project);
        const then = l.daily
          ? "The team resumes by itself tomorrow, or now if you raise the limit (the project's settings) or resume it."
          : "Raise the limit in the project's settings to go on, or resume the team to keep going past it.";
        await this.host.tellHuman(project, `${BUDGET_PAUSED} ${l.label} is reached (${money(l.spent)} of ${money(l.limit)}). ${then}`);
        // Held while the team is paused: core reads it when the work goes on.
        await this.host.tellCore(
          project,
          `Symbio: ${l.label} (${money(l.limit)}) was reached and the team was paused; it's running again now. Spend carefully: finish ` +
            "what's under way, prefer cheaper models and fewer helpers, and leave large new work for the human to decide.",
          true,
        );
      } else if (l.spent >= l.limit * warnAt && !state.warned.includes(l.key)) {
        state.warned.push(l.key);
        changed = true;
        const pct = Math.round((l.spent / l.limit) * 100);
        const atLimit = l.effect === "team" ? "Symbio pauses the team" : `${who(l.effect.side)} stop using ${l.effect.what}`;
        await this.host.save(project);
        await this.host.tellHuman(project, `${pct}% of ${l.label} is used (${money(l.spent)} of ${money(l.limit)}). At the limit, ${atLimit}.`);
        await this.host.tellCore(
          project,
          `Symbio: ${pct}% of ${l.label} is used (${money(l.spent)} of ${money(l.limit)}); at the limit ${atLimit}. Finish ` +
            "what's under way first, prefer cheaper models and fewer helpers, and don't start large new work unless it's needed.",
          false,
        );
      }
    }

    // The models each side can't use now: those of a provider's or model's limit that's reached, and,
    // with a budget, those it can't cover (no price, or no limit in a budget per provider or model).
    const priced = spending.priced ?? ((m: string) => spending.models.some((x) => x.model === m && !!x.price));
    const uncovered: Partial<Record<BudgetSide, Record<string, "price" | "limit">>> = {};
    const blocked: Partial<Record<BudgetSide, string[]>> = {};
    for (const side of SIDES) {
      for (const model of this.modelsOf(project, side, spending)) {
        const why = uncoveredReason(project.budget, side, model, priced(model));
        if (why) (uncovered[side] ??= {})[model] = why;
      }
      const models = [...Object.keys(uncovered[side] ?? {}), ...limits.flatMap((l) => (l.effect !== "team" && l.effect.side === side && l.spent >= l.limit ? l.effect.models : []))];
      if (models.length) blocked[side] = [...new Set(models)].sort();
    }
    const before = state.blocked ?? {};
    const beforeUncovered = state.uncovered ?? {};
    if (JSON.stringify(beforeUncovered) !== JSON.stringify(uncovered)) {
      if (Object.keys(uncovered).length) state.uncovered = uncovered;
      else delete state.uncovered;
      changed = true;
    }
    if (SIDES.some((side) => (before[side] ?? []).join() !== (blocked[side] ?? []).join())) {
      for (const side of SIDES) {
        const freed = (before[side] ?? []).filter((m) => !(blocked[side] ?? []).includes(m));
        if (freed.length) await this.host.tellHuman(project, `Budget: ${who(side)} can use ${freed.join(", ")} again.`);
        const fresh = Object.entries(uncovered[side] ?? {}).filter(([m]) => !(before[side] ?? []).includes(m));
        const noPrice = fresh.filter(([, why]) => why === "price").map(([m]) => m);
        const noLimit = fresh.filter(([, why]) => why === "limit").map(([m]) => m);
        if (noPrice.length) {
          await this.host.tellHuman(
            project,
            `Budget: ${who(side)} can't use ${noPrice.join(", ")}: without a price Symbio can't count ${noPrice.length === 1 ? "it" : "them"} against the budget. ` +
              "Set a price in Settings → Model prices ($0 for one your subscription covers).",
          );
        }
        if (noLimit.length) {
          await this.host.tellHuman(project, `Budget: ${who(side)} can't use ${noLimit.join(", ")}: ${whose(side)} budget has no limit for ${noLimit.length === 1 ? "it" : "them"}. Give ${noLimit.length === 1 ? "it" : "them"} one in the project's settings (Budget).`);
        }
      }
      if (Object.keys(blocked).length) state.blocked = blocked;
      else delete state.blocked;
      await this.host.save(project);
      changed = false;
      await this.host.enforce?.(project);
    }
    if (changed) await this.host.save(project);
  }
}
