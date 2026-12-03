import { test } from "node:test";
import assert from "node:assert/strict";
import { Budgets, localDay, money } from "../src/server/team/budget.js";
import { emptyUsage, type Price } from "../src/server/costs.js";
import type { Project } from "../src/server/store.js";

function setup(budget: Project["budget"], start = new Date(2026, 10, 25, 10).getTime()) {
  const project = { id: "p1", name: "Site", agents: [], budget } as unknown as Project;
  let cost = 0;
  let now = start;
  let reliable = true;
  // One token costs $1, so a cost reads as tokens.
  let price: Price | null = { input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0 };
  const human: string[] = [];
  const core: { text: string; wake: boolean }[] = [];
  const events: string[] = [];
  const budgets = new Budgets(
    {
      projects: () => [project],
      spent: async () => ({ cost: price ? cost : 0, models: [{ model: "m", usage: { ...emptyUsage(), input: cost }, price }], reliable }),
      pause: async (p) => {
        p.paused = true;
        events.push("pause");
      },
      resume: async (p) => {
        budgets.resumed(p);
        p.paused = false;
        events.push("resume");
      },
      tellHuman: async (_p, text) => void human.push(text),
      tellCore: async (_p, text, wake) => void core.push({ text, wake }),
      save: async () => {},
    },
    () => now,
  );
  return {
    project,
    budgets,
    human,
    core,
    events,
    spend: async (to: number) => {
      cost = to;
      await budgets.check(project);
    },
    later: (ms: number) => (now += ms),
    unreliable: (on: boolean) => (reliable = !on),
    price: (p: Price | null) => (price = p),
  };
}

test("near the project's limit the human and core are told once; at it the team pauses, and resuming goes on past it", async () => {
  const s = setup({ total: 10 });
  await s.spend(5);
  assert.deepEqual(s.human, []);
  await s.spend(8.2);
  await s.spend(8.5);
  assert.deepEqual(s.human, ["82% of the project's budget is used ($8.20 of $10). At the limit, Symbio pauses the team."]);
  assert.equal(s.core.length, 1);
  assert.equal(s.core[0].wake, false, "a note for core's next turn, not a new turn");

  await s.spend(10.4);
  assert.deepEqual(s.events, ["pause"]);
  assert.equal(s.project.budgetState?.pausedFor, "total");
  assert.match(s.human[1], /^Paused: the project's budget is reached \(\$10\.40 of \$10\)\. Raise the limit/);
  assert.equal(s.core[1].wake, true, "held until the team goes on");

  // The human resumes past the limit: it doesn't pause the team again.
  s.project.paused = false;
  s.budgets.resumed(s.project);
  await s.spend(12);
  assert.deepEqual(s.events, ["pause"]);
  assert.equal(s.human.length, 2);
});

test("raising the limit while paused resumes the team; a new limit is checked again", async () => {
  const s = setup({ total: 1 });
  await s.spend(1.5);
  assert.deepEqual(s.events, ["pause"]);
  s.project.budget = { total: 3 };
  await s.budgets.check(s.project);
  assert.deepEqual(s.events, ["pause", "resume"]);
  assert.match(s.human.at(-1)!, /raised, so the team was resumed/);
  await s.spend(3.2);
  assert.deepEqual(s.events, ["pause", "resume", "pause"]);
});

test("a daily limit counts from the day's start, and its pause ends by itself the next day", async () => {
  const s = setup({ daily: 2 });
  await s.spend(40); // spent before today's first check: not today's
  await s.spend(41);
  assert.deepEqual(s.events, []);
  await s.spend(42.1);
  assert.deepEqual(s.events, ["pause"]);
  assert.match(s.human.at(-1)!, /today's budget is reached \(\$2\.10 of \$2\)\. The team resumes by itself tomorrow/);

  s.later(24 * 3600_000);
  await s.spend(42.1);
  assert.deepEqual(s.events, ["pause", "resume"]);
  assert.match(s.human.at(-1)!, /A new day/);
  assert.equal(s.project.budgetState?.day, localDay(new Date(2026, 10, 26, 10).getTime()));
  await s.spend(43.5);
  assert.deepEqual(s.events, ["pause", "resume"], "$1.40 today: under the limit");
  assert.equal((await s.budgets.status(s.project)).today, 43.5 - 42.1);
});

test("without the runtimes' prices (just restarted) nothing is judged; the day still starts from the tokens used", async () => {
  const s = setup({ daily: 1 });
  s.unreliable(true);
  await s.spend(30);
  await s.spend(31.5);
  assert.deepEqual(s.events, []);
  s.unreliable(false);
  await s.spend(31.5);
  assert.deepEqual(s.events, ["pause"], "$1.50 since the day began");
});

test("a price set later doesn't turn past use into today's spending", async () => {
  const s = setup({ daily: 5 });
  s.price(null);
  await s.spend(30); // 30 tokens, no price yet: not counted
  s.price({ input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0 });
  await s.spend(31);
  assert.deepEqual(s.events, []);
  assert.equal((await s.budgets.status(s.project)).today, 1);
});

test("the project's limit reached during a daily pause keeps the team paused the next day", async () => {
  const s = setup({ daily: 2, total: 10 });
  await s.spend(0);
  await s.spend(2.5);
  assert.equal(s.project.budgetState?.pausedFor, "daily");
  await s.spend(10.5); // interrupted turns still report what they used
  assert.equal(s.project.budgetState?.pausedFor, "total");
  s.later(24 * 3600_000);
  await s.spend(10.5);
  assert.deepEqual(s.events, ["pause"]);
  assert.equal(s.project.paused, true);
});

/** The advanced budget: core's and the helpers' use per model; one token costs $1 on every priced model. */
function sides(budget: Project["budget"], start = new Date(2026, 10, 25, 10).getTime()) {
  const project = { id: "p2", name: "Split", agents: [], budget, allowedModels: [] } as unknown as Project;
  const price: Price = { input: 1e6, output: 0, cacheRead: 0, cacheWrite: 0 };
  const unpriced = new Set(["local/free"]);
  const used = { core: {} as Record<string, number>, helpers: {} as Record<string, number> };
  let now = start;
  const human: string[] = [];
  const events: string[] = [];
  let enforced = 0;
  const list = (side: "core" | "helpers") =>
    Object.entries(used[side]).map(([model, n]) => ({ model, usage: { ...emptyUsage(), input: n }, price: unpriced.has(model) ? null : price }));
  const budgets = new Budgets(
    {
      projects: () => [project],
      spent: async () => {
        const all = [...list("core"), ...list("helpers")];
        return {
          cost: all.reduce((s, m) => s + (m.price ? m.usage.input : 0), 0),
          models: all,
          sides: { core: list("core"), helpers: list("helpers") },
          priced: (m: string) => !unpriced.has(m),
          reliable: true,
        };
      },
      pause: async (p) => {
        p.paused = true;
        events.push("pause");
      },
      resume: async (p) => {
        budgets.resumed(p);
        p.paused = false;
        events.push("resume");
      },
      tellHuman: async (_p, text) => void human.push(text),
      tellCore: async () => {},
      save: async () => {},
      modelsOf: (_p, side) => (side === "core" ? ["anthropic/opus", "deepseek/chat"] : ["deepseek/chat", "deepseek/coder", "local/free"]),
      enforce: async () => void enforced++,
    },
    () => now,
  );
  return {
    project,
    budgets,
    human,
    events,
    enforced: () => enforced,
    blocked: () => project.budgetState?.blocked ?? {},
    use: async (side: "core" | "helpers", model: string, n: number) => {
      used[side][model] = n;
      await budgets.check(project);
    },
    price: (model: string) => unpriced.delete(model),
    later: (ms: number) => (now += ms),
  };
}

test("advanced: the helpers' own daily limit pauses the team, counting only the helpers' use", async () => {
  const s = sides({ helpers: { by: "single", daily: 2 } });
  await s.use("core", "anthropic/opus", 0);
  await s.use("core", "anthropic/opus", 50);
  assert.deepEqual(s.events, [], "core's use isn't the helpers'");
  await s.use("helpers", "deepseek/chat", 1);
  await s.use("helpers", "deepseek/coder", 1.2);
  assert.deepEqual(s.events, ["pause"]);
  assert.equal(s.project.budgetState?.pausedFor, "helpers-daily");
  assert.match(s.human.at(-1)!, /^Paused: the helpers' budget for today is reached \(\$2\.20 of \$2\)\. The team resumes by itself tomorrow/);
  s.later(24 * 3600_000);
  await s.use("helpers", "deepseek/coder", 1.2);
  assert.deepEqual(s.events, ["pause", "resume"]);
});

test("advanced: a model's limit stops that side using it, without pausing; a new day frees it", async () => {
  const s = sides({ helpers: { by: "model", rows: { "deepseek/chat": { daily: 1 } } }, core: { by: "single", total: 100 } });
  await s.use("helpers", "deepseek/chat", 0);
  // Per model, a model without a limit (or a price) isn't used at all.
  assert.deepEqual(s.blocked(), { helpers: ["deepseek/coder", "local/free"] });
  await s.use("core", "deepseek/chat", 5); // core's use of the same model doesn't count for the helpers
  const before = s.enforced();
  await s.use("helpers", "deepseek/chat", 1.5);
  assert.deepEqual(s.blocked(), { helpers: ["deepseek/chat", "deepseek/coder", "local/free"] });
  assert.equal(s.enforced(), before + 1);
  assert.deepEqual(s.events, [], "the team goes on");
  assert.match(s.human.at(-1)!, /^The helpers' budget for deepseek\/chat today is reached \(\$1\.50 of \$1\): the helpers won't use deepseek\/chat until tomorrow/);
  await s.use("helpers", "deepseek/chat", 1.6);
  assert.equal(s.enforced(), before + 1, "said and enforced once");

  s.later(24 * 3600_000);
  await s.use("helpers", "deepseek/chat", 1.6);
  assert.deepEqual(s.blocked(), { helpers: ["deepseek/coder", "local/free"] });
  assert.equal(s.human.at(-1), "Budget: the helpers can use deepseek/chat again.");
});

test("advanced: a provider's limit covers all its models for that side; raising it frees them", async () => {
  const s = sides({ helpers: { by: "provider", rows: { deepseek: { total: 3 } } } });
  await s.use("helpers", "local/free", 100); // no price: not counted
  await s.use("helpers", "deepseek/chat", 2);
  assert.deepEqual(s.blocked(), { helpers: ["local/free"] });
  await s.use("helpers", "deepseek/coder", 1);
  assert.deepEqual(s.blocked(), { helpers: ["deepseek/chat", "deepseek/coder", "local/free"] });
  assert.match(s.human.at(-1)!, /the helpers won't use deepseek's models until you raise the limit/);
  s.project.budget = { helpers: { by: "provider", rows: { deepseek: { total: 10 } } } };
  await s.budgets.check(s.project);
  assert.deepEqual(s.blocked(), { helpers: ["local/free"] });
  const status = await s.budgets.status(s.project);
  assert.deepEqual(
    status.sides.helpers.models.map((m: any) => [m.model, m.priced, m.spent]),
    [["deepseek/chat", true, 2], ["deepseek/coder", true, 1], ["local/free", false, 0]],
  );
});

test("with any budget, models without a price aren't used, and the human is told why; a price frees them", async () => {
  const s = sides(undefined);
  await s.use("helpers", "deepseek/chat", 1);
  assert.deepEqual(s.blocked(), {}, "no budget, no rule");
  s.project.budget = { total: 10 };
  await s.budgets.check(s.project);
  assert.deepEqual(s.blocked(), { helpers: ["local/free"] });
  assert.deepEqual(s.project.budgetState?.uncovered, { helpers: { "local/free": "price" } });
  assert.match(s.human.at(-1)!, /^Budget: the helpers can't use local\/free: without a price Symbio can't count it/);
  s.price("local/free"); // a $0 price counts too
  await s.budgets.check(s.project);
  assert.deepEqual(s.blocked(), {});
  assert.equal(s.human.at(-1), "Budget: the helpers can use local/free again.");
});

test("money reads like money", () => {
  assert.equal(money(250), "$250");
  assert.equal(money(3.4), "$3.40");
  assert.equal(money(0.0021), "$0.0021");
  assert.equal(money(0), "$0");
  assert.equal(money(10), "$10");
});
