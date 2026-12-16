import { useEffect, useState } from "react";
import { AnimatePresence } from "motion/react";
import { CircleDot, ExternalLink } from "lucide-react";
import { api, type IssueSummary, type Project } from "./api";
import { Dialog } from "./ui";
import { useI18n } from "./i18n";

/**
 * In core's chat box: start from an issue. A GitHub issue or an Azure DevOps work item (a link, or
 * one picked from the repositories the project pushes to) goes to core as the brief (issues.ts).
 */
export function IssueButton({ project }: { project: Project }) {
  const { t } = useI18n();
  const [open, setOpen] = useState(false);
  if (!project.connections.length) return null;
  return (
    <>
      <button className="btn ghost icon sm" onClick={() => setOpen(true)} title={t("issues.button")} aria-label={t("issues.button")} data-testid="issue-button">
        <CircleDot size={15} />
      </button>
      <AnimatePresence>{open && <IssueDialog project={project} onClose={() => setOpen(false)} />}</AnimatePresence>
    </>
  );
}

function IssueDialog({ project, onClose }: { project: Project; onClose: () => void }) {
  const { t } = useI18n();
  const [ref, setRef] = useState("");
  const [note, setNote] = useState("");
  const [list, setList] = useState<{ connections: boolean; issues: IssueSummary[] } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [sending, setSending] = useState(false);

  useEffect(() => {
    api
      .issues(project.id)
      .then(setList)
      .catch(() => setList({ connections: true, issues: [] }));
  }, [project.id]);

  async function start(chosen = ref) {
    if (!chosen.trim() || sending) return;
    setSending(true);
    setError(null);
    try {
      await api.startFromIssue(project.id, chosen.trim(), note);
      onClose();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setSending(false);
    }
  }

  return (
    <Dialog
      title={t("issues.title")}
      subtitle={t("issues.subtitle")}
      onClose={onClose}
      footer={
        <>
          <button className="btn" onClick={onClose}>
            {t("common.cancel")}
          </button>
          <button className="btn primary" onClick={() => start()} disabled={!ref.trim() || sending}>
            {sending ? t("issues.reading") : t("issues.start")}
          </button>
        </>
      }
    >
      <label className="field">
        <span>{t("issues.link")}</span>
        <input value={ref} onChange={(e) => setRef(e.target.value)} placeholder={t("issues.link.placeholder")} autoFocus onKeyDown={(e) => e.key === "Enter" && start()} />
      </label>
      <label className="field">
        <span>{t("issues.note")}</span>
        <input value={note} onChange={(e) => setNote(e.target.value)} placeholder={t("issues.note.placeholder")} />
      </label>
      {error && <div className="error">{error}</div>}
      <div className="issue-list">
        {list === null ? (
          <div className="subtle small">{t("issues.loading")}</div>
        ) : !list.connections ? (
          <div className="subtle small">{t("issues.noConnections")}</div>
        ) : !list.issues.length ? (
          <div className="subtle small">{t("issues.none")}</div>
        ) : (
          list.issues.map((i) => (
            <div key={i.ref} className={`issue-row ${ref === i.ref ? "on" : ""}`} onClick={() => setRef(i.ref)} data-testid="issue-row">
              <span className="subtle small">{i.provider === "github" ? `${i.repo}#${i.number}` : `${i.repo} ${i.number}`}</span>
              <span className="ellipsis grow">{i.title}</span>
              <a href={i.url} target="_blank" rel="noreferrer" onClick={(e) => e.stopPropagation()} title={t("issues.open")} className="subtle">
                <ExternalLink size={13} />
              </a>
            </div>
          ))
        )}
      </div>
    </Dialog>
  );
}
