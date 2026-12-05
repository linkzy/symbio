import { useEffect, useState } from "react";
import { Plus, Trash2 } from "lucide-react";
import { api, subscribe, type PeakHours, type PeakHoursView, type PeakWindow } from "./api";
import { useI18n } from "./i18n";

const DAYS = [1, 2, 3, 4, 5, 6, 0];
const blank = (): PeakWindow => ({ days: [1, 2, 3, 4, 5], from: "09:00", to: "17:00" });

/**
 * Settings → Model prices → Peak hours: when each provider charges more. Shared by every project; a
 * project marks which models to avoid then (the clock in its model picker).
 */
export function PeakHoursSection() {
  const { t } = useI18n();
  const [view, setView] = useState<PeakHoursView | null>(null);
  const [providers, setProviders] = useState<string[]>([]);
  const [adding, setAdding] = useState("");
  const [preset, setPreset] = useState("");
  const [error, setError] = useState<string | null>(null);
  const load = () => api.peakHours().then(setView).catch((e) => setError((e as Error).message));
  useEffect(() => {
    void load();
    // The providers Symbio knows models of, to pick from.
    api
      .prices()
      .then((p) => setProviders([...new Set(Object.keys(p).map((m) => m.split("/")[0]))].sort()))
      .catch(() => {});
    return subscribe((e) => {
      if (e.type === "prices.updated") void load();
    });
  }, []);

  async function add() {
    const provider = adding.trim();
    if (!provider) return;
    const from = view?.presets.find((p) => p.id === preset)?.hours;
    setError(null);
    try {
      await api.setPeakHours(provider, from ?? { timeZone: "UTC", windows: [blank()] });
      setAdding("");
      setPreset("");
      await load();
    } catch (e) {
      setError((e as Error).message);
    }
  }

  return (
    <section className="section" id="peak-hours">
      <div className="section-head">
        <div>
          <h2>{t("peak.title")}</h2>
          <p>{t("peak.desc")}</p>
        </div>
      </div>
      <div className="stack" style={{ padding: 16, gap: 12 }}>
        {error && <div className="error">{error}</div>}
        {view &&
          Object.entries(view.hours)
            .sort(([a], [b]) => a.localeCompare(b))
            .map(([provider, hours]) => <ProviderHours key={provider} provider={provider} hours={hours} now={!!view.now[provider]} onSaved={load} />)}
        {view && !Object.keys(view.hours).length && <span className="small subtle">{t("peak.none")}</span>}
        <div className="peak-add">
          <input list="peak-providers" placeholder={t("peak.provider")} aria-label={t("peak.provider")} value={adding} onChange={(e) => setAdding(e.target.value)} />
          <datalist id="peak-providers">
            {providers.filter((p) => !view?.hours[p]).map((p) => (
              <option key={p} value={p} />
            ))}
          </datalist>
          <select value={preset} onChange={(e) => setPreset(e.target.value)} aria-label={t("peak.startFrom")}>
            <option value="">{t("peak.startFrom.own")}</option>
            {view?.presets.map((p) => (
              <option key={p.id} value={p.id}>
                {t("peak.startFrom.preset", { name: p.name })}
              </option>
            ))}
          </select>
          <button className="btn sm" disabled={!adding.trim()} onClick={() => void add()}>
            <Plus size={13} /> {t("peak.add")}
          </button>
        </div>
        {view?.presets.map((p) => (
          <span key={p.id} className="small subtle">
            {t("peak.presetSource", { name: p.name })}{" "}
            <a href={p.source} target="_blank" rel="noreferrer">
              {new URL(p.source).hostname}
            </a>
          </span>
        ))}
      </div>
    </section>
  );
}

function ProviderHours({ provider, hours, now, onSaved }: { provider: string; hours: PeakHours; now: boolean; onSaved: () => void }) {
  const { t } = useI18n();
  const [draft, setDraft] = useState<PeakHours>(hours);
  const [error, setError] = useState<string | null>(null);
  const [saving, setSaving] = useState(false);
  useEffect(() => setDraft(hours), [JSON.stringify(hours)]); // eslint-disable-line react-hooks/exhaustive-deps
  const dirty = JSON.stringify(draft) !== JSON.stringify(hours);
  const dayName = (d: number) => t(`peak.day.${d}` as "peak.day.0");
  const setWindow = (i: number, patch: Partial<PeakWindow>) => setDraft((h) => ({ ...h, windows: h.windows.map((w, j) => (j === i ? { ...w, ...patch } : w)) }));

  async function save(next: PeakHours | null) {
    setSaving(true);
    setError(null);
    try {
      await api.setPeakHours(provider, next);
      onSaved();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="peak-provider" data-testid={`peak-${provider}`}>
      <div className="peak-provider-head">
        <strong className="mono">{provider}</strong>
        <span className={`tag ${now ? "amber" : ""}`}>{now ? t("peak.nowPeak") : t("peak.nowOff")}</span>
        <div className="grow" />
        <div className="seg" role="radiogroup" aria-label={t("peak.clock")}>
          {(["UTC", "local"] as const).map((tz) => (
            <button key={tz} role="radio" aria-checked={draft.timeZone === tz} className={draft.timeZone === tz ? "on" : ""} onClick={() => setDraft({ ...draft, timeZone: tz })}>
              {tz === "UTC" ? "UTC" : t("peak.local")}
            </button>
          ))}
        </div>
        <button className="btn ghost xs" title={t("peak.remove")} aria-label={t("peak.remove")} disabled={saving} onClick={() => void save(null)}>
          <Trash2 size={13} />
        </button>
      </div>
      {error && <div className="error">{error}</div>}
      {draft.windows.map((w, i) => (
        <div className="peak-window" key={i}>
          <div className="peak-days">
            {DAYS.map((d) => (
              <button
                key={d}
                className={`peak-day ${w.days.includes(d) ? "on" : ""}`}
                aria-pressed={w.days.includes(d)}
                onClick={() => setWindow(i, { days: w.days.includes(d) ? w.days.filter((x) => x !== d) : [...w.days, d].sort() })}
              >
                {dayName(d)}
              </button>
            ))}
          </div>
          <input type="time" value={w.from} aria-label={t("peak.from")} onChange={(e) => setWindow(i, { from: e.target.value })} />
          <span className="subtle">–</span>
          <input type="time" value={w.to === "24:00" ? "00:00" : w.to} aria-label={t("peak.to")} onChange={(e) => setWindow(i, { to: e.target.value })} />
          <button className="btn ghost xs" aria-label={t("peak.removeWindow")} title={t("peak.removeWindow")} onClick={() => setDraft({ ...draft, windows: draft.windows.filter((_, j) => j !== i) })}>
            <Trash2 size={12} />
          </button>
        </div>
      ))}
      <div className="row" style={{ gap: 8 }}>
        <button className="btn ghost xs" onClick={() => setDraft({ ...draft, windows: [...draft.windows, blank()] })}>
          <Plus size={12} /> {t("peak.addWindow")}
        </button>
        <div className="grow" />
        {dirty && (
          <>
            <button className="btn ghost sm" disabled={saving} onClick={() => setDraft(hours)}>
              {t("common.discard")}
            </button>
            <button className="btn primary sm" disabled={saving || !draft.windows.length} onClick={() => void save(draft)}>
              {saving ? t("common.saving") : t("common.save")}
            </button>
          </>
        )}
      </div>
    </div>
  );
}
