import { useEffect, useState } from "react";
import { KeyRound, Plus, Trash2, Undo2 } from "lucide-react";
import { api } from "./api";
import { useI18n } from "./i18n";

/**
 * A .env file's values, set from the browser without ever reading them: the names it holds are
 * listed, a value typed replaces one (left empty, it stays as it is), a name can be removed or added.
 * The server writes the file and sends back only the names (files.ts setSecrets).
 */
export function SecretsForm({ projectId, rel, agentId }: { projectId: string; rel: string; agentId: string | null }) {
  const { t } = useI18n();
  const [names, setNames] = useState<string[] | null>(null);
  const [values, setValues] = useState<Record<string, string>>({});
  const [removed, setRemoved] = useState<Set<string>>(new Set());
  const [added, setAdded] = useState<{ name: string; value: string }[]>([]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);
  useEffect(() => {
    api.secretNames(projectId, rel, agentId).then((r) => setNames(r.names), (e) => setError((e as Error).message));
  }, [projectId, rel, agentId]);

  const changes: Record<string, string | null> = {};
  for (const [name, v] of Object.entries(values)) if (v && !removed.has(name)) changes[name] = v;
  for (const name of removed) changes[name] = null;
  for (const a of added) if (a.name.trim() && a.value) changes[a.name.trim()] = a.value;
  const dirty = Object.keys(changes).length > 0;

  async function save() {
    setSaving(true);
    setError(null);
    setSaved(false);
    try {
      const r = await api.setSecrets(projectId, rel, agentId, changes);
      // Nothing typed stays in the page once it's saved.
      setNames(r.names);
      setValues({});
      setRemoved(new Set());
      setAdded([]);
      setSaved(true);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSaving(false);
    }
  }

  return (
    <div className="secrets-form" data-testid="secrets-form">
      <div className="explorer-file-head">
        <KeyRound size={16} className="subtle" />
        <strong className="ellipsis">{rel}</strong>
      </div>
      <p className="small subtle">{t("files.secrets.intro")}</p>
      {error && <div className="error">{error}</div>}
      {saved && !dirty && <div className="small secrets-saved">{t("files.secrets.saved")}</div>}
      {!names && !error && <span className="subtle">{t("common.loading")}</span>}
      {names && (
        <div className="secrets-rows">
          {names.length === 0 && added.length === 0 && <span className="small subtle">{t("files.secrets.none")}</span>}
          {names.map((name) => {
            const gone = removed.has(name);
            return (
              <div key={name} className={`secrets-row ${gone ? "gone" : ""}`}>
                <span className="mono">{name}</span>
                <input
                  type="password"
                  autoComplete="new-password"
                  value={values[name] ?? ""}
                  disabled={gone}
                  placeholder={gone ? t("files.secrets.willRemove") : t("files.secrets.keep")}
                  aria-label={t("files.secrets.valueOf", { name })}
                  onChange={(e) => setValues({ ...values, [name]: e.target.value })}
                />
                <button
                  className="btn ghost icon xs"
                  title={gone ? t("files.secrets.undoRemove") : t("files.secrets.remove", { name })}
                  aria-label={gone ? t("files.secrets.undoRemove") : t("files.secrets.remove", { name })}
                  onClick={() => {
                    const next = new Set(removed);
                    if (gone) next.delete(name);
                    else next.add(name);
                    setRemoved(next);
                  }}
                >
                  {gone ? <Undo2 size={13} /> : <Trash2 size={13} />}
                </button>
              </div>
            );
          })}
          {added.map((a, i) => (
            <div key={i} className="secrets-row">
              <input
                className="mono"
                value={a.name}
                placeholder={t("files.secrets.name")}
                aria-label={t("files.secrets.name")}
                onChange={(e) => setAdded(added.map((x, j) => (j === i ? { ...x, name: e.target.value.replace(/\s/g, "") } : x)))}
              />
              <input
                type="password"
                autoComplete="new-password"
                value={a.value}
                placeholder={t("files.secrets.value")}
                aria-label={t("files.secrets.valueOf", { name: a.name || "?" })}
                onChange={(e) => setAdded(added.map((x, j) => (j === i ? { ...x, value: e.target.value } : x)))}
              />
              <button className="btn ghost icon xs" aria-label={t("common.remove")} onClick={() => setAdded(added.filter((_, j) => j !== i))}>
                <Trash2 size={13} />
              </button>
            </div>
          ))}
        </div>
      )}
      <div className="row" style={{ gap: 8 }}>
        <button className="btn ghost sm" onClick={() => setAdded([...added, { name: "", value: "" }])}>
          <Plus size={13} /> {t("files.secrets.add")}
        </button>
        <div className="grow" />
        <button className="btn primary sm" disabled={!dirty || saving} onClick={() => void save()}>
          {saving ? t("common.saving") : t("common.save")}
        </button>
      </div>
    </div>
  );
}
