import { useEffect, useRef, useState } from "react";
import { api, subscribe, type Budget, type BudgetLimits, type BudgetSide, type BudgetStatus, type Project, type SideBudget } from "./api";
import { useI18n } from "./i18n";
import { MASK, useCostsShown } from "./privacy";
import { useProjectUsage } from "./Usage";

/** Dollars as people read them: $12, $3.40, $0.0021 (as the server writes them). */
export function money(n: number): string {
  if (n >= 100 || Number.isInteger(n)) return `$${n.toFixed(0)}`;
  if (n >= 0.01) return `$${n.toFixed(2)}`;
  return `$${Number(n.toPrecision(2))}`;
}

/** What the project spent against its limits, refreshed as agents work. */
function useBudget(projectId: string): BudgetStatus | null {
  const [status, setStatus] = useState<BudgetStatus | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  useEffect(() => {
    const load = () => api.budget(projectId).then(setStatus).catch(() => {});
    void load();
    const unsubscribe = subscribe((e) => {
      if ((e.type === "project.updated" && e.projectId === projectId) || e.type === "prices.updated") {
        if (timer.current) return;
        timer.current = setTimeout(() => {
          timer.current = null;
          void load();
        }, 3000);
      }
    });
    return () => {
      unsubscribe();
      if (timer.current) clearTimeout(timer.current);
    };
  }, [projectId]);
  return status;
}

const field = (n: number | undefined) => (n ? String(n) : "");
const amount = (text: string): number | null | "bad" => {
  if (!text.trim()) return null;
  const n = Number(text.replace(",", "."));
  return Number.isFinite(n) && n > 0 ? n : "bad";
};

const SIDES: BudgetSide[] = ["core", "helpers"];
type By = SideBudget["by"];
type Pair = { total: string; daily: string };
/** The form: every amount as typed. Rows keep both kinds (providers and models) while the human switches. */
interface Form {
  advanced: boolean;
  total: string;
  daily: string;
  warnAt: string;
  sides: Record<BudgetSide, { by: By; total: string; daily: string; rows: Record<string, Pair> }>;
}

const pairOf = (l?: BudgetLimits): Pair => ({ total: field(l?.total), daily: field(l?.daily) });
function formOf(b: Budget | undefined): Form {
  const side = (s?: SideBudget) => ({
    by: s?.by ?? "single",
    ...pairOf(s?.by === "single" ? s : undefined),
    rows: Object.fromEntries(Object.entries(s?.rows ?? {}).map(([k, l]) => [k, pairOf(l)])),
  });
  return { advanced: !!(b?.core || b?.helpers), total: field(b?.total), daily: field(b?.daily), warnAt: String(b?.warnAt ?? 80), sides: { core: side(b?.core), helpers: side(b?.helpers) } };
}

const providerOf = (model: string) => model.split("/")[0];
const amountSet = (p: Pair) => [p.total, p.daily].some((v) => typeof amount(v) === "number");
type Row = { key: string; priced: boolean; spent: number; today: number; unpriced: string[] };
/** A side's rows: its models, or its providers (priced when any of their models is). */
function rowsOf(status: BudgetStatus | null, side: BudgetSide, by: By): Row[] {
  const models = status?.sides[side].models ?? [];
  if (by === "model") return models.map((m) => ({ key: m.model, priced: m.priced, spent: m.spent, today: m.today, unpriced: m.priced ? [] : [m.model] }));
  const out = new Map<string, Row>();
  for (const m of models) {
    const key = providerOf(m.model);
    const row = out.get(key) ?? { key, priced: false, spent: 0, today: 0, unpriced: [] };
    row.priced ||= m.priced;
    row.spent += m.spent;
    row.today += m.today;
    if (!m.priced) row.unpriced.push(m.model);
    out.set(key, row);
  }
  return [...out.values()];
}

/** Project settings → Budget: limits for the whole project and per day (and, advanced, for core and the helpers), and what was spent. */
export function BudgetSection({ project, onChanged }: { project: Project; onChanged: (p: Project) => void }) {
  const { t } = useI18n();
  const status = useBudget(project.id);
  const usage = useProjectUsage(project.id);
  const shown = useCostsShown();
  const saved = JSON.stringify(project.budget ?? null);
  const [form, setForm] = useState<Form>(() => formOf(project.budget));
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const reset = () => {
    setForm(formOf(project.budget));
    setError(null);
  };
  useEffect(reset, [saved]); // eslint-disable-line react-hooks/exhaustive-deps

  const set = (patch: Partial<Form>) => setForm((f) => ({ ...f, ...patch }));
  const setSide = (side: BudgetSide, patch: Partial<Form["sides"]["core"]>) => setForm((f) => ({ ...f, sides: { ...f.sides, [side]: { ...f.sides[side], ...patch } } }));
  const setRow = (side: BudgetSide, key: string, patch: Partial<Pair>) =>
    setForm((f) => {
      const s = f.sides[side];
      return { ...f, sides: { ...f.sides, [side]: { ...s, rows: { ...s.rows, [key]: { ...(s.rows[key] ?? { total: "", daily: "" }), ...patch } } } } };
    });

  // What would be saved, or "bad" when an amount isn't one.
  const built = (() => {
    const amounts: (number | null | "bad")[] = [];
    const num = (text: string) => {
      const n = amount(text);
      amounts.push(n);
      return n === "bad" || n === null ? undefined : n;
    };
    const pair = (p: Pair) => {
      const total = num(p.total);
      const daily = num(p.daily);
      return { ...(total ? { total } : {}), ...(daily ? { daily } : {}) };
    };
    const budget: Budget = { ...pair(form) };
    if (form.advanced) {
      for (const side of SIDES) {
        const s = form.sides[side];
        if (s.by === "single") {
          const limits = pair(s);
          if (Object.keys(limits).length) budget[side] = { by: "single", ...limits };
          continue;
        }
        const rows: Record<string, BudgetLimits> = {};
        for (const row of rowsOf(status, side, s.by).filter((r) => r.priced)) {
          const limits = pair(s.rows[row.key] ?? { total: "", daily: "" });
          if (Object.keys(limits).length) rows[row.key] = limits;
        }
        // Kept without rows too: per provider or model, what has no limit isn't used.
        budget[side] = { by: s.by, rows };
      }
    }
    const warnAt = Number(form.warnAt);
    const valid = !amounts.includes("bad") && Number.isInteger(warnAt) && warnAt >= 1 && warnAt <= 99;
    return { budget, warnAt, valid };
  })();
  const limited = Object.keys(built.budget).length > 0;
  // With a budget, a side uses only the models it can count: priced, and (per provider or model) with a limit.
  const why = (side: BudgetSide, model: string, priced: boolean): "price" | "limit" | null => {
    if (!limited) return null;
    if (!priced) return "price";
    const b = built.budget[side];
    if (!b || b.by === "single") return null;
    return b.rows?.[b.by === "provider" ? providerOf(model) : model] ? null : "limit";
  };
  const left = (side: BudgetSide) => {
    const models = status?.sides[side].models ?? [];
    return { models, usable: models.filter((m) => !why(side, m.model, m.priced)) };
  };
  const stranded = SIDES.filter((side) => left(side).models.length > 0 && left(side).usable.length === 0);
  const unpricedAll = [...new Set(SIDES.flatMap((side) => (status?.sides[side].models ?? []).filter((m) => !m.priced).map((m) => m.model)))];
  const next = limited ? JSON.stringify({ ...built.budget, ...(built.warnAt !== 80 ? { warnAt: built.warnAt } : {}) }) : "null";
  const dirty = next !== JSON.stringify(normalize(project.budget)) || form.advanced !== formOf(project.budget).advanced;
  const shownMoney = (n: number) => (shown ? money(n) : MASK);

  async function save() {
    if (!built.valid) return setError(t("budget.invalid"));
    setSaving(true);
    setError(null);
    try {
      const b = built.budget;
      onChanged(
        await api.updateProject(project.id, {
          budget: limited ? { total: b.total ?? null, daily: b.daily ?? null, warnAt: built.warnAt, ...(b.core ? { core: b.core } : {}), ...(b.helpers ? { helpers: b.helpers } : {}) } : null,
        }),
      );
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  const money$ = (label: string, value: string, onChange: (v: string) => void, disabled = false, placeholder = t("budget.none")) => (
    <div className="budget-input">
      <span>$</span>
      <input inputMode="decimal" value={value} disabled={disabled} onChange={(e) => onChange(e.target.value)} placeholder={placeholder} aria-label={label} />
    </div>
  );

  const sideColumn = (side: BudgetSide) => {
    const s = form.sides[side];
    const name = t(`budget.side.${side}`);
    const spent = status?.sides[side];
    const blocked = status?.blocked?.[side] ?? [];
    const rows = s.by === "single" ? [] : rowsOf(status, side, s.by);
    return (
      <div className="budget-side" data-testid={`budget-${side}`} key={side}>
        <div className="budget-side-head">
          <h3>{name}</h3>
          {spent && <span className="hint">{t("budget.side.spent", { amount: shownMoney(spent.spent), today: shownMoney(spent.today) })}</span>}
        </div>
        <div className="seg" role="radiogroup" aria-label={t("budget.side.by", { side: name })}>
          {(["single", "provider", "model"] as const).map((by) => (
            <button key={by} role="radio" aria-checked={s.by === by} className={s.by === by ? "on" : ""} onClick={() => setSide(side, { by })}>
              {t(`budget.by.${by}`)}
            </button>
          ))}
        </div>
        {s.by === "single" ? (
          <>
          <div className="field-row">
            <label className="field">
              <span>{t("budget.total.side")}</span>
              {money$(`${name}: ${t("budget.total.side")}`, s.total, (v) => setSide(side, { total: v }))}
            </label>
            <label className="field">
              <span>{t("budget.daily")}</span>
              {money$(`${name}: ${t("budget.daily")}`, s.daily, (v) => setSide(side, { daily: v }))}
            </label>
          </div>
          {limited && (spent?.models ?? []).some((m) => !m.priced) && (
            <span className="small budget-unpriced">{t("budget.side.unpriced", { models: (spent?.models ?? []).filter((m) => !m.priced).map((m) => m.model).join(", ") })}</span>
          )}
          </>
        ) : rows.length === 0 ? (
          <span className="small subtle">{t("budget.rows.none")}</span>
        ) : (
          <table className="budget-rows">
            <thead>
              <tr>
                <th>{t(s.by === "provider" ? "budget.rows.provider" : "budget.rows.model")}</th>
                <th>{t("budget.total.side")}</th>
                <th>{t("budget.daily")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((row) => {
                const pair = s.rows[row.key] ?? { total: "", daily: "" };
                const unlimited = row.priced && !amountSet(pair);
                // What the server did with the saved budget, and why: a changed row isn't saved yet.
                const saved = project.budget?.[side]?.by === s.by ? project.budget[side]?.rows?.[row.key] : undefined;
                const changed = JSON.stringify(pairOf(saved)) !== JSON.stringify(pair);
                const mine = (m: string) => (s.by === "model" ? m === row.key : providerOf(m) === row.key);
                const reasons = Object.entries(status?.uncovered?.[side] ?? {}).filter(([m]) => mine(m)).map(([, why]) => why);
                const why = changed || unlimited ? null : !blocked.some(mine) ? null : reasons.includes("price") ? "price" : reasons.includes("limit") ? "limit" : "spent";
                return (
                  <tr key={row.key} className={row.priced ? "" : "unpriced"}>
                    <td>
                      <div className="mono">{row.key}</div>
                      {row.priced ? (
                        <>
                          <span className="hint">{t("budget.rows.spent", { amount: shownMoney(row.spent), today: shownMoney(row.today) })}</span>
                          {why && <span className="hint budget-stopped">{t(why === "price" ? "budget.rows.noPriceYet" : why === "limit" ? "budget.rows.noLimit" : "budget.rows.stopped")}</span>}
                          {unlimited && <span className="hint budget-stopped">{t("budget.rows.noLimit")}</span>}
                          {changed && !unlimited && <span className="hint">{t("budget.rows.unsaved")}</span>}
                        </>
                      ) : (
                        <span className="hint budget-unpriced">
                          {t("budget.rows.unpriced")} <a href="#/settings/usage">{t("budget.unpriced.where")}</a>
                        </span>
                      )}
                      {row.priced && row.unpriced.length > 0 && <span className="hint budget-unpriced">{t("budget.rows.someUnpriced", { models: row.unpriced.join(", ") })}</span>}
                    </td>
                    <td>{money$(`${name}: ${row.key}, ${t("budget.total.side")}`, pair.total, (v) => setRow(side, row.key, { total: v }), !row.priced, "–")}</td>
                    <td>{money$(`${name}: ${row.key}, ${t("budget.daily")}`, pair.daily, (v) => setRow(side, row.key, { daily: v }), !row.priced, "–")}</td>
                  </tr>
                );
              })}
            </tbody>
          </table>
        )}
        {stranded.includes(side) && <div className="error">{t(side === "core" ? "budget.stranded.core" : "budget.stranded.helpers")}</div>}
      </div>
    );
  };

  return (
    <section className="section" id="budget">
      <div className="section-head">
        <div>
          <h2>{t("budget.title")}</h2>
          <p>{t("budget.desc")}</p>
        </div>
        <div className="seg" role="radiogroup" aria-label={t("budget.mode")}>
          {([false, true] as const).map((advanced) => (
            <button key={String(advanced)} role="radio" aria-checked={form.advanced === advanced} className={form.advanced === advanced ? "on" : ""} onClick={() => set({ advanced })}>
              {t(advanced ? "budget.mode.advanced" : "budget.mode.simple")}
            </button>
          ))}
        </div>
      </div>
      <div className="stack" style={{ padding: 16, gap: 14 }}>
        {error && <div className="error">{error}</div>}
        {form.advanced && <h3 className="budget-sub">{t("budget.project")}</h3>}
        <div className="field-row budget-fields">
          <label className="field">
            <span>{t(form.advanced ? "budget.total.side" : "budget.total")}</span>
            {money$(t("budget.total"), form.total, (v) => set({ total: v }))}
            {status && (
              <span className="hint" data-testid="budget-spent">
                {t("budget.spent", { amount: shownMoney(status.spent) })}
              </span>
            )}
          </label>
          <label className="field">
            <span>{t("budget.daily")}</span>
            {money$(t("budget.daily"), form.daily, (v) => set({ daily: v }))}
            {status && <span className="hint">{t("budget.today", { amount: shownMoney(status.today) })}</span>}
          </label>
          <label className="field">
            <span>{t("budget.warnAt")}</span>
            <div className="budget-input">
              <input type="number" min={1} max={99} value={form.warnAt} onChange={(e) => set({ warnAt: e.target.value })} aria-label={t("budget.warnAt")} />
              <span>%</span>
            </div>
          </label>
        </div>
        {form.advanced && (
          <>
            <div className="budget-sides">{SIDES.map(sideColumn)}</div>
            <span className="small subtle">{t("budget.advanced.how")}</span>
          </>
        )}
        <span className="small subtle">{t("budget.how")}</span>
        {limited && !form.advanced && unpricedAll.length > 0 && (
          <div className="small budget-unpriced" data-testid="budget-unusable">
            {t("budget.unusable", { models: unpricedAll.join(", ") })} <a href="#/settings/usage">{t("budget.unpriced.where")}</a>
          </div>
        )}
        {!form.advanced && stranded.length > 0 && <div className="error">{t(stranded.includes("core") ? "budget.stranded.core" : "budget.stranded.helpers")}</div>}
        {!limited && usage && usage.unpriced.length > 0 && (
          <div className="small budget-unpriced">
            {t("budget.unpriced", { models: usage.unpriced.join(", ") })} <a href="#/settings/usage">{t("budget.unpriced.where")}</a>
          </div>
        )}
      </div>
      {dirty && (
        <div className="row" style={{ justifyContent: "flex-end", padding: "0 16px 14px", gap: 8 }}>
          <button className="btn ghost sm" disabled={saving} onClick={reset}>
            {t("common.discard")}
          </button>
          <button className="btn primary sm" disabled={saving || stranded.length > 0} onClick={save}>
            {saving ? t("common.saving") : t("common.save")}
          </button>
        </div>
      )}
    </section>
  );
}

/** A saved budget as the form would build it, to tell whether anything changed. */
function normalize(b: Budget | undefined): Budget | null {
  if (!b) return null;
  const { warnAt, ...rest } = b;
  return { ...rest, ...(warnAt && warnAt !== 80 ? { warnAt } : {}) };
}
