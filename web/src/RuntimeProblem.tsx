import { useState } from "react";
import { AlertTriangle, Download, RefreshCw } from "lucide-react";
import { api, type RuntimeInfo, type RuntimeKind } from "./api";
import { useI18n } from "./i18n";

/**
 * Under the top bar: an agent runtime that can't start, and why, where it can't be missed (the top
 * bar's dot only says "starting", with the reason in a tooltip). For the computer's copy, using
 * Symbio's own instead is one click.
 */
export function RuntimeProblems({ runtime, only }: { runtime: RuntimeInfo | null; only: RuntimeKind | null }) {
  const failing = (runtime?.runtimes ?? []).filter(
    (r) => r.error && r.installed !== false && (r.state === "crashed" || r.state === "starting") && (!only || r.kind === only),
  );
  if (!failing.length) return null;
  return (
    <>
      {failing.map((r) => (
        <Problem key={r.kind} kind={r.kind} label={r.label} error={r.error!} fromComputer={!!r.fromComputer} />
      ))}
    </>
  );
}

function Problem({ kind, label, error, fromComputer }: { kind: RuntimeKind; label: string; error: string; fromComputer: boolean }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState<string | null>(null);
  const act = async (f: () => Promise<unknown>) => {
    setBusy(true);
    setFailed(null);
    try {
      await f();
    } catch (e) {
      setFailed((e as Error).message);
    } finally {
      setBusy(false);
    }
  };
  // Starting it again: asking for its models starts a runtime that isn't running.
  const retry = () => act(() => api.models(kind));
  const useOwn = () =>
    act(async () => {
      await api.setFromComputer(kind, false);
      await api.installRuntime(kind);
      await api.models(kind).catch(() => {});
    });
  return (
    <div className="banner amber runtime-problem" data-testid={`runtime-problem-${kind}`}>
      <AlertTriangle size={15} />
      <div className="grow">
        <strong>{t("app.runtimeProblem.title", { name: label })}</strong> <span className="muted">{error}</span>
        {failed && <div className="error small">{failed}</div>}
      </div>
      {fromComputer && (
        <button className="btn sm" disabled={busy} onClick={() => void useOwn()}>
          <Download size={13} />
          {t("app.runtimeProblem.useOwn", { name: label })}
        </button>
      )}
      <button className="btn ghost sm" disabled={busy} onClick={() => void retry()}>
        <RefreshCw size={13} />
        {t("app.runtimeProblem.retry")}
      </button>
      <a className="btn ghost sm" href="#/settings/agents">
        {t("app.runtimeProblem.settings")}
      </a>
    </div>
  );
}
