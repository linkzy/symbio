import { useEffect, useState } from "react";
import { Power } from "lucide-react";
import { api, type MachineLoad } from "./api";
import { useI18n } from "./i18n";

/**
 * Settings → This computer → Running Symbio: it turns off by itself when its last window closes
 * and nothing is working (autostop.ts on the server); keeping it on in the background, and turning
 * it off now.
 */
export function RunningSection() {
  const { t } = useI18n();
  const [load, setLoad] = useState<MachineLoad | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [off, setOff] = useState(false);
  useEffect(() => {
    void api.machine().then(setLoad, (e) => setError((e as Error).message));
  }, []);

  async function keep(on: boolean) {
    setError(null);
    // Ticked at once; the server's answer follows (and puts it back if it fails).
    const before = load;
    if (load) setLoad({ ...load, settings: { ...load.settings, keepRunning: on } });
    try {
      setLoad(await api.machineSettings({ keepRunning: on }));
    } catch (e) {
      setLoad(before);
      setError((e as Error).message);
    }
  }
  async function turnOff() {
    if (!confirm(t("running.turnOffConfirm"))) return;
    try {
      await api.shutdown();
      setOff(true);
    } catch (e) {
      setError((e as Error).message);
    }
  }

  if (off) {
    // Nothing answers any more: the page says so, instead of reconnecting forever.
    return (
      <div className="symbio-off" data-testid="symbio-off">
        <Power size={22} />
        <h2>{t("running.off.title")}</h2>
        <p>{t("running.off.desc")}</p>
      </div>
    );
  }
  return (
    <section className="section" id="running">
      <div className="section-head">
        <div>
          <h2>{t("running.title")}</h2>
          <p>{t("running.desc")}</p>
        </div>
      </div>
      <div className="section-body stack" style={{ gap: 14 }}>
        <label className="check running-keep">
          <input type="checkbox" checked={!!load?.settings.keepRunning} disabled={!load} onChange={(e) => void keep(e.target.checked)} />
          <span>
            {t("running.keep")}
            <span className="hint">{t("running.keepHint")}</span>
          </span>
        </label>
        <div>
          <button className="btn sm" onClick={() => void turnOff()}>
            <Power size={13} />
            {t("running.turnOff")}
          </button>
        </div>
        {error && <div className="error">{error}</div>}
      </div>
    </section>
  );
}
