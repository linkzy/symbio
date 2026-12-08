import { useEffect, useState } from "react";
import { RefreshCw } from "lucide-react";
import { api, type AllowanceMeter, type AllowancePlan } from "./api";
import { currentLocale, useI18n } from "./i18n";
import { timeAgo } from "./ui";

/** "Mon 14:00" (this week) or "15 Dec 14:00", on this computer's clock. */
function when(ms: number) {
  const d = new Date(ms);
  const soon = ms - Date.now() < 6 * 24 * 3600_000;
  return d.toLocaleString(currentLocale(), soon ? { weekday: "short", hour: "2-digit", minute: "2-digit" } : { day: "numeric", month: "short", hour: "2-digit", minute: "2-digit" });
}

/** "in 3 h 20 min", "in 2 days". */
function inTime(ms: number, t: ReturnType<typeof useI18n>["t"]) {
  const min = Math.max(0, Math.round((ms - Date.now()) / 60_000));
  if (min < 60) return t("allowance.inMinutes", { n: min });
  if (min < 48 * 60) return min % 60 ? t("allowance.inHours", { h: Math.floor(min / 60), m: min % 60 }) : t("allowance.inWholeHours", { h: min / 60 });
  return t("allowance.inDays", { n: Math.round(min / 1440) });
}

/**
 * Settings → Usage and costs → Subscription allowances: a plan's limits read live (OpenCode Go's
 * 5-hour, weekly and monthly meters), the pace lately, and whether a limit will be reached before it
 * resets. The key is kept on the server; the page never gets it back.
 */
export function AllowancesSection() {
  const { t } = useI18n();
  const [plans, setPlans] = useState<AllowancePlan[] | null>(null);
  const load = () => api.allowances().then(setPlans).catch(() => {});
  useEffect(() => {
    void load();
    // The server reads them every two minutes; the page follows.
    const timer = setInterval(load, 60_000);
    return () => clearInterval(timer);
  }, []);
  return (
    <section className="section" id="allowances">
      <div className="section-head">
        <div>
          <h2>{t("allowance.title")}</h2>
          <p>{t("allowance.desc")}</p>
        </div>
      </div>
      <div className="stack" style={{ padding: 16, gap: 12 }}>
        {!plans && <span className="subtle">{t("common.loading")}</span>}
        {plans?.map((p) => <Plan key={p.plan} plan={p} onChanged={setPlans} />)}
      </div>
    </section>
  );
}

function Plan({ plan, onChanged }: { plan: AllowancePlan; onChanged: (p: AllowancePlan[]) => void }) {
  const { t } = useI18n();
  const [key, setKey] = useState("");
  const [editing, setEditing] = useState(false);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const run = async (f: () => Promise<AllowancePlan[]>) => {
    setBusy(true);
    setError(null);
    try {
      onChanged(await f());
      setKey("");
      setEditing(false);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  const askKey = !plan.hasKey || editing;
  return (
    <div className="allowance-plan" data-testid={`allowance-${plan.plan}`}>
      <div className="allowance-head">
        <strong>{plan.name}</strong>
        {plan.readAt && <span className="small subtle">{t("allowance.read", { when: timeAgo(plan.readAt) })}</span>}
        <div className="grow" />
        {plan.hasKey && !editing && (
          <>
            <button className="btn ghost xs" disabled={busy} title={t("allowance.refresh")} aria-label={t("allowance.refresh")} onClick={() => void run(() => api.refreshAllowance(plan.plan))}>
              <RefreshCw size={12} />
            </button>
            <button className="btn ghost xs" onClick={() => setEditing(true)}>
              {t("allowance.changeKey")}
            </button>
            <button className="btn ghost xs" disabled={busy} onClick={() => confirm(t("allowance.removeConfirm", { name: plan.name })) && void run(() => api.setAllowanceKey(plan.plan, null))}>
              {t("allowance.removeKey")}
            </button>
          </>
        )}
      </div>
      {(error || plan.error) && <div className="error">{error ?? plan.error}</div>}
      {askKey && (
        <div className="stack" style={{ gap: 6 }}>
          <div className="row" style={{ gap: 8 }}>
            <input type="password" autoComplete="off" value={key} onChange={(e) => setKey(e.target.value)} placeholder={t("allowance.keyPlaceholder")} aria-label={t("allowance.key", { name: plan.name })} style={{ flex: 1 }} />
            {editing && (
              <button className="btn ghost sm" onClick={() => setEditing(false)}>
                {t("common.cancel")}
              </button>
            )}
            <button className="btn primary sm" disabled={busy || key.trim().length < 8} onClick={() => void run(() => api.setAllowanceKey(plan.plan, key))}>
              {busy ? t("common.saving") : t("common.save")}
            </button>
          </div>
          <span className="small subtle">{t("allowance.keyHelp", { name: plan.name })}</span>
        </div>
      )}
      {plan.hasKey && !editing && plan.meters.map((m) => <MeterRow key={m.name} meter={m} />)}
    </div>
  );
}

function MeterRow({ meter: m }: { meter: AllowanceMeter }) {
  const { t } = useI18n();
  const resets = Date.parse(m.resetsAt);
  const full = m.status === "rate-limited" || m.percent >= 100;
  const tone = full || m.fullAt ? "red" : m.percent >= 80 || (m.endPercent ?? 0) >= 90 ? "amber" : "green";
  return (
    <div className="allowance-meter" data-testid={`meter-${m.name}`}>
      <div className="allowance-meter-head">
        <span>{t(`allowance.meter.${m.name}`)}</span>
        <strong>{m.percent}%</strong>
      </div>
      <div className="allowance-bar">
        <div className={`allowance-fill ${tone}`} style={{ width: `${Math.min(100, m.percent)}%` }} />
      </div>
      <div className="small subtle">
        {Number.isFinite(resets) && t("allowance.resets", { in: inTime(resets, t), when: when(resets) })}
        {" · "}
        <span className={full || m.fullAt ? "allowance-warn" : ""}>
          {full
            ? t("allowance.full")
            : m.perHour === null
              ? t("allowance.paceUnknown")
              : m.fullAt
                ? t("allowance.willFill", { pace: m.perHour.toFixed(1), in: inTime(m.fullAt, t), when: when(m.fullAt) })
                : t("allowance.willEnd", { pace: m.perHour.toFixed(1), end: m.endPercent ?? m.percent })}
        </span>
      </div>
    </div>
  );
}
