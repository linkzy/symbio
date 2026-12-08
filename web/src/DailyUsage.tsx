import { useEffect, useMemo, useState } from "react";
import { api, formatTokens, subscribe, type DailyUsage } from "./api";
import { money } from "./Budget";
import { currentLocale, useI18n } from "./i18n";
import { MASK, useCostsShown } from "./privacy";

const DAYS = 7;

/** "Mon 7" for "2026-12-07" (a local day). */
function dayLabel(day: string) {
  const [y, m, d] = day.split("-").map(Number);
  const date = new Date(y, m - 1, d, 12);
  return `${date.toLocaleDateString(currentLocale(), { weekday: "short" })} ${d}`;
}

/**
 * Settings → Usage and costs → Daily usage: every project's use per day, by provider (or model), in
 * estimated cost at today's prices and in tokens. Each cell is shaded by its share of the busiest one.
 */
export function DailyUsageSection() {
  const { t } = useI18n();
  const shown = useCostsShown();
  const [data, setData] = useState<DailyUsage | null>(null);
  const [by, setBy] = useState<"provider" | "model">("provider");
  useEffect(() => {
    const load = () => api.usageDaily(DAYS).then(setData).catch(() => {});
    void load();
    let timer: ReturnType<typeof setTimeout> | null = null;
    const unsubscribe = subscribe((e) => {
      if (e.type !== "prices.updated" && e.type !== "project.updated") return;
      timer ??= setTimeout(() => {
        timer = null;
        void load();
      }, 5000);
    });
    return () => {
      unsubscribe();
      if (timer) clearTimeout(timer);
    };
  }, []);

  // Rows: each provider (or model), its use per day and in all; days oldest first.
  const rows = useMemo(() => {
    const out = new Map<string, { tokens: number; cost: number | null }[]>();
    data?.days.forEach((d, i) => {
      for (const [model, u] of Object.entries(d.models)) {
        const key = by === "provider" ? model.split("/")[0] : model;
        const cells = out.get(key) ?? data.days.map(() => ({ tokens: 0, cost: null as number | null }));
        cells[i] = { tokens: cells[i].tokens + u.tokens, cost: u.cost === null ? cells[i].cost : (cells[i].cost ?? 0) + u.cost };
        out.set(key, cells);
      }
    });
    return [...out.entries()]
      .map(([key, cells]) => ({ key, cells, tokens: cells.reduce((s, c) => s + c.tokens, 0), cost: cells.some((c) => c.cost !== null) ? cells.reduce((s, c) => s + (c.cost ?? 0), 0) : null }))
      .sort((a, b) => (b.cost ?? 0) - (a.cost ?? 0) || b.tokens - a.tokens);
  }, [data, by]);
  const max = Math.max(1, ...rows.flatMap((r) => r.cells.map((c) => (shown && c.cost !== null ? c.cost : c.tokens))));
  const totals = data?.days.map((_, i) => rows.reduce((s, r) => ({ tokens: s.tokens + r.cells[i].tokens, cost: s.cost + (r.cells[i].cost ?? 0) }), { tokens: 0, cost: 0 }));
  const cost = (n: number | null) => (n === null ? "—" : shown ? money(n) : MASK);
  const cell = (c: { tokens: number; cost: number | null }) =>
    c.tokens > 0 ? (
      <>
        <div>{cost(c.cost)}</div>
        <div className="subtle">{formatTokens(c.tokens)}</div>
      </>
    ) : (
      <span className="subtle">–</span>
    );

  return (
    <section className="section" id="daily-usage">
      <div className="section-head">
        <div>
          <h2>{t("daily.title")}</h2>
          <p>{t("daily.desc", { n: DAYS })}</p>
        </div>
        <div className="seg" role="radiogroup" aria-label={t("daily.by")}>
          {(["provider", "model"] as const).map((b) => (
            <button key={b} role="radio" aria-checked={by === b} className={by === b ? "on" : ""} onClick={() => setBy(b)}>
              {t(b === "provider" ? "daily.byProvider" : "daily.byModel")}
            </button>
          ))}
        </div>
      </div>
      <div className="section-body" style={{ padding: "12px 16px 16px", overflowX: "auto" }}>
        {!data ? (
          <span className="subtle">{t("common.loading")}</span>
        ) : rows.length === 0 ? (
          <span className="subtle">{t("daily.empty")}</span>
        ) : (
          <table className="daily-usage">
            <thead>
              <tr>
                <th>{t(by === "provider" ? "daily.provider" : "daily.model")}</th>
                {data.days.map((d) => (
                  <th key={d.day}>{dayLabel(d.day)}</th>
                ))}
                <th>{t("daily.total")}</th>
              </tr>
            </thead>
            <tbody>
              {rows.map((r) => (
                <tr key={r.key}>
                  <td className="mono">{r.key}</td>
                  {r.cells.map((c, i) => {
                    const share = (shown && c.cost !== null ? c.cost : c.tokens) / max;
                    return (
                      <td key={i} style={{ background: c.tokens ? `color-mix(in srgb, var(--accent) ${Math.round(6 + share * 34)}%, transparent)` : undefined }}>
                        {cell(c)}
                      </td>
                    );
                  })}
                  <td className="daily-total">{cell({ tokens: r.tokens, cost: r.cost })}</td>
                </tr>
              ))}
            </tbody>
            <tfoot>
              <tr>
                <td>{t("daily.allProviders")}</td>
                {totals?.map((c, i) => (
                  <td key={i}>{cell({ tokens: c.tokens, cost: rows.some((r) => r.cells[i].cost !== null) ? c.cost : null })}</td>
                ))}
                <td className="daily-total">{cell({ tokens: rows.reduce((s, r) => s + r.tokens, 0), cost: rows.some((r) => r.cost !== null) ? rows.reduce((s, r) => s + (r.cost ?? 0), 0) : null })}</td>
              </tr>
            </tfoot>
          </table>
        )}
        {data?.since && data.days.some((d) => d.day < data.since!) && (
          <div className="small subtle" style={{ marginTop: 8 }}>
            {t("daily.since", { day: dayLabel(data.since) })}
          </div>
        )}
        <div className="small subtle" style={{ marginTop: 4 }}>
          {t("daily.how")}
        </div>
      </div>
    </section>
  );
}
