import { useCallback, useEffect, useState } from "react";
import { ChevronDown, ChevronRight, Download, ExternalLink, File, FileAudio, FileImage, FilePlus, FileText, FileVideo, Folder, FolderOpen, FolderPlus, FolderTree, KeyRound, RefreshCw, Trash2 } from "lucide-react";
import { api, openProjectFile, projectFileBlob, type DirEntry, type Project } from "./api";
import { FileViewer, formatSize } from "./files";
import { SecretsForm } from "./Secrets";
import { EmptyState } from "./ui";
import { useI18n } from "./i18n";

// The Explorer tab: the project's folders and files (or a helper's copy, where its branch's work is
// before it's merged). Folders load when opened; what the server hides (git's internals, Symbio's own
// files, secrets) never shows, except .env files, listed so their values can be set (never read).
// Text opens beside the tree to read or edit, other files open or download; new files and folders
// go in the folder last opened, and a file or empty folder can be deleted.

type Listing = { entries: DirEntry[]; truncated: boolean } | { error: string } | "loading";

const ICONS = { image: FileImage, video: FileVideo, audio: FileAudio, pdf: FileText, markdown: FileText, text: FileText, other: File };

/** A file picked in the tree, and whose folder it's in (null: the project's). */
export interface ExplorerPick {
  path: string;
  entry: DirEntry;
  agentId: string | null;
}

/** The Explorer tab of the classic layout: the tree beside the preview. */
export function Explorer({ project }: { project: Project }) {
  const { t } = useI18n();
  const [agentId, setAgentId] = useState<string | null>(null);
  const [picked, setPicked] = useState<ExplorerPick | null>(null);
  return (
    <div className="docs explorer">
      <nav className="docs-list explorer-tree" aria-label={t("docs.explorer.aria")}>
        <ExplorerTree
          project={project}
          agentId={agentId}
          onAgent={(id) => (setAgentId(id), setPicked(null))}
          picked={picked}
          onPick={setPicked}
          onDeleted={(p) => picked?.path === p && setPicked(null)}
        />
      </nav>
      <section className="docs-view explorer-view">
        <ExplorerPreview projectId={project.id} picked={picked} />
      </section>
    </div>
  );
}

/** The folders and files, loaded a folder at a time (the Workbench layout shows it in its side bar). */
export function ExplorerTree({
  project,
  agentId,
  onAgent,
  picked,
  onPick,
  onDeleted,
}: {
  project: Project;
  agentId: string | null;
  onAgent: (id: string | null) => void;
  picked: ExplorerPick | null;
  onPick: (p: ExplorerPick) => void;
  /** A file or folder the human deleted (to close what showed it). */
  onDeleted?: (path: string) => void;
}) {
  const { t } = useI18n();
  // Whose folder: the project's (null) or a helper's own copy.
  const copies = project.agents.filter((a) => a.branch && a.role !== "coordinator");
  const [listings, setListings] = useState<Record<string, Listing>>({});
  const [open, setOpen] = useState<Set<string>>(new Set([""]));
  // Where a new file or folder goes: the folder last opened, or the picked file's.
  const [current, setCurrent] = useState("");
  const [creating, setCreating] = useState<"file" | "folder" | null>(null);
  const [newName, setNewName] = useState("");
  const [changeError, setChangeError] = useState<string | null>(null);

  const load = useCallback(
    (dir: string) => {
      setListings((l) => ({ ...l, [dir]: l[dir] && l[dir] !== "loading" ? l[dir] : "loading" }));
      api
        .fileTree(project.id, dir, agentId)
        .then((r) => setListings((l) => ({ ...l, [dir]: { entries: r.entries, truncated: r.truncated } })))
        .catch((e) => setListings((l) => ({ ...l, [dir]: { error: (e as Error).message } })));
    },
    [project.id, agentId],
  );

  useEffect(() => {
    setListings({});
    setOpen(new Set([""]));
    setCurrent("");
    load("");
  }, [load]);

  const parentOf = (p: string) => (p.includes("/") ? p.slice(0, p.lastIndexOf("/")) : "");
  async function create() {
    const name = newName.trim();
    if (!name || !creating) return;
    setChangeError(null);
    try {
      const made = await api.createFile(project.id, current, name, creating === "folder", agentId);
      setCreating(null);
      setNewName("");
      setOpen((o) => new Set([...o, current, ...(creating === "folder" ? [made.rel] : [])]));
      const listing = await api.fileTree(project.id, current, agentId);
      setListings((l) => ({ ...l, [current]: { entries: listing.entries, truncated: listing.truncated } }));
      // A new file opens, ready to write (a .env one in its secrets form).
      const entry = listing.entries.find((e) => (current ? `${current}/${e.name}` : e.name) === made.rel);
      if (creating === "folder") setCurrent(made.rel);
      else if (entry) onPick({ path: made.rel, entry, agentId });
    } catch (e) {
      setChangeError((e as Error).message);
    }
  }
  async function remove(p: string, dir: boolean) {
    if (!confirm(t(dir ? "files.deleteFolderConfirm" : "files.deleteConfirm", { name: p }))) return;
    setChangeError(null);
    try {
      await api.deleteFile(project.id, p, agentId);
      load(parentOf(p));
      if (current === p || current.startsWith(`${p}/`)) setCurrent(parentOf(p));
      onDeleted?.(p);
    } catch (e) {
      setChangeError((e as Error).message);
    }
  }
  const deleteButton = (p: string, dir: boolean) => (
    <span
      role="button"
      tabIndex={0}
      className="explorer-delete"
      title={t(dir ? "files.deleteFolder" : "files.delete")}
      aria-label={t(dir ? "files.deleteFolder" : "files.delete")}
      onClick={(e) => {
        e.stopPropagation();
        void remove(p, dir);
      }}
      onKeyDown={(e) => {
        if (e.key === "Enter") {
          e.stopPropagation();
          void remove(p, dir);
        }
      }}
    >
      <Trash2 size={12} />
    </span>
  );

  const toggle = (dir: string) => {
    setCurrent(open.has(dir) ? parentOf(dir) : dir);
    const next = new Set(open);
    if (next.has(dir)) next.delete(dir);
    else {
      next.add(dir);
      if (!listings[dir] || "error" in (listings[dir] as object)) load(dir);
    }
    setOpen(next);
  };
  const refresh = () => [...open].forEach(load);

  const renderDir = (dir: string, depth: number): React.ReactNode => {
    const listing = listings[dir];
    const pad = { paddingLeft: 8 + depth * 14 };
    if (!listing || listing === "loading") return <div className="explorer-note" style={pad}>{t("common.loading")}</div>;
    if ("error" in listing) return <div className="explorer-note explorer-error" style={pad}>{listing.error}</div>;
    if (listing.entries.length === 0) return <div className="explorer-note" style={pad}>{depth === 0 ? t("docs.explorer.emptyFolder") : t("docs.explorer.empty")}</div>;
    return (
      <>
        {listing.entries.map((e) => {
          const p = dir ? `${dir}/${e.name}` : e.name;
          if (e.dir) {
            const isOpen = open.has(p);
            return (
              <div key={p} className="explorer-folder">
                <button className="explorer-item" style={pad} onClick={() => toggle(p)} aria-expanded={isOpen} title={p}>
                  {isOpen ? <ChevronDown size={13} /> : <ChevronRight size={13} />}
                  {isOpen ? <FolderOpen size={14} /> : <Folder size={14} />}
                  <span className="grow">{e.name}</span>
                  {deleteButton(p, true)}
                </button>
                {isOpen && renderDir(p, depth + 1)}
              </div>
            );
          }
          const Icon = e.secret ? KeyRound : ICONS[e.kind ?? "other"];
          return (
            <button
              key={p}
              className={`explorer-item file ${picked?.path === p && picked.agentId === agentId ? "active" : ""}`}
              style={pad}
              onClick={() => (setCurrent(dir), onPick({ path: p, entry: e, agentId }))}
              title={e.secret ? `${p} · ${t("files.secrets.listed")}` : `${p} · ${formatSize(e.size)}`}
            >
              <span className="explorer-spacer" />
              <Icon size={14} />
              <span className="grow">{e.name}</span>
              {deleteButton(p, false)}
            </button>
          );
        })}
        {listing.truncated && <div className="explorer-note" style={pad}>{t("docs.explorer.truncated")}</div>}
      </>
    );
  };

  return (
    <>
      <div className="explorer-head">
        {copies.length > 0 ? (
          <select value={agentId ?? ""} onChange={(e) => onAgent(e.target.value || null)} aria-label={t("docs.explorer.whose")} title={t("docs.explorer.whose.hint")}>
            <option value="">{t("docs.explorer.projectFolder")}</option>
            {copies.map((a) => (
              <option key={a.id} value={a.id}>
                {t("docs.explorer.copyOf", { name: a.name })}
              </option>
            ))}
          </select>
        ) : (
          <span className="explorer-title grow">{t("docs.explorer.projectFolder")}</span>
        )}
        <button className="btn ghost icon xs" onClick={() => (setCreating("file"), setNewName(""))} title={t("files.newFile")} aria-label={t("files.newFile")}>
          <FilePlus size={13} />
        </button>
        <button className="btn ghost icon xs" onClick={() => (setCreating("folder"), setNewName(""))} title={t("files.newFolder")} aria-label={t("files.newFolder")}>
          <FolderPlus size={13} />
        </button>
        <button className="btn ghost icon xs" onClick={refresh} title={t("common.refresh")} aria-label={t("common.refresh")}>
          <RefreshCw size={13} />
        </button>
      </div>
      {creating && (
        <form
          className="explorer-new"
          onSubmit={(e) => {
            e.preventDefault();
            void create();
          }}
        >
          <span className="small subtle">{t(creating === "folder" ? "files.newFolderIn" : "files.newFileIn", { dir: current || t("files.top") })}</span>
          <input
            autoFocus
            value={newName}
            onChange={(e) => setNewName(e.target.value)}
            onKeyDown={(e) => e.key === "Escape" && setCreating(null)}
            placeholder={t(creating === "folder" ? "files.folderName" : "files.fileName")}
            aria-label={t(creating === "folder" ? "files.folderName" : "files.fileName")}
          />
          <div className="row" style={{ gap: 6, justifyContent: "flex-end" }}>
            <button type="button" className="btn ghost xs" onClick={() => setCreating(null)}>
              {t("common.cancel")}
            </button>
            <button type="submit" className="btn primary xs" disabled={!newName.trim()}>
              {t("files.create")}
            </button>
          </div>
        </form>
      )}
      {changeError && <div className="explorer-note explorer-error">{changeError}</div>}
      {renderDir("", 0)}
    </>
  );
}

/** The picked file: text beside the tree, images previewed, anything else to open or download. */
export function ExplorerPreview({ projectId, picked }: { projectId: string; picked: ExplorerPick | null }) {
  const { t } = useI18n();
  if (!picked) {
    return (
      <EmptyState icon={<FolderTree size={20} />} title={t("docs.explorer.none.title")}>
        {t("docs.explorer.none.body")}
      </EmptyState>
    );
  }
  return <Preview key={`${picked.agentId}|${picked.path}`} projectId={projectId} agentId={picked.agentId} path={picked.path} entry={picked.entry} />;
}

function Preview({ projectId, agentId, path, entry }: { projectId: string; agentId: string | null; path: string; entry: DirEntry }) {
  const { t } = useI18n();
  const [src, setSrc] = useState<string | null>(null);
  const kind = entry.kind ?? "other";
  useEffect(() => {
    if (entry.secret) return;
    if (kind === "image") projectFileBlob(projectId, path, agentId).then(setSrc, () => setSrc(null));
  }, [projectId, path, agentId, kind]);
  if (entry.secret) {
    return (
      <div className="docs-body explorer-body">
        <SecretsForm projectId={projectId} rel={path} agentId={agentId} />
      </div>
    );
  }
  if (kind === "markdown" || kind === "text") {
    return (
      <div className="docs-body explorer-body">
        <FileViewer projectId={projectId} rel={path} agentId={agentId} embedded />
      </div>
    );
  }
  const Icon = ICONS[kind];
  return (
    <div className="docs-body explorer-body">
      <div className="explorer-file">
        <div className="explorer-file-head">
          <Icon size={16} className="subtle" />
          <strong className="ellipsis">{path}</strong>
          <span className="small subtle">{formatSize(entry.size)}</span>
          <span className="grow" />
          {kind !== "other" && (
            <button className="btn sm" onClick={() => openProjectFile(projectId, { rel: path, agentId })}>
              <ExternalLink size={13} />
              {t("common.open")}
            </button>
          )}
          <button className="btn ghost sm" onClick={() => openProjectFile(projectId, { rel: path, agentId }, true)}>
            <Download size={13} />
            {t("common.download")}
          </button>
        </div>
        {kind === "image" && src && <img className="explorer-image" src={src} alt={path} />}
        {kind === "other" && <p className="subtle small">{t("docs.explorer.cantShow")}</p>}
      </div>
    </div>
  );
}
