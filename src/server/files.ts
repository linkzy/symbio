// The project's files as the human sees them from the chat: paths agents mention become links, and
// files agents share (share_file) show in the chat and the Files tab. A path is looked up in the
// project folder and in helpers' own copies (a file on a helper's branch exists only there until
// it's merged), relative to whoever mentioned it first. Only files inside those folders are served,
// never git's internals, Symbio's own files or things that look like secrets.

import { createReadStream, existsSync, promises as fs, realpathSync } from "node:fs";
import path from "node:path";
import { Readable } from "node:stream";
import { newId, type Agent, type Project } from "./store.js";
import { writeFileAtomic } from "./fsutil.js";

export type FileKind = "markdown" | "text" | "image" | "video" | "audio" | "pdf" | "other";

export interface ResolvedFile {
  /** Absolute path on this machine (server-side only). */
  abs: string;
  /** Relative to the folder it was found in, forward slashes (what the browser sees). */
  rel: string;
  /** "project", or the name of the helper whose copy it's in. */
  where: string;
  /** The agent whose folder it's in (null: the project folder). */
  agentId: string | null;
  kind: FileKind;
  mime: string;
  size: number;
}

const KINDS: Record<string, [FileKind, string]> = {
  ".md": ["markdown", "text/markdown"],
  ".markdown": ["markdown", "text/markdown"],
  ".png": ["image", "image/png"],
  ".jpg": ["image", "image/jpeg"],
  ".jpeg": ["image", "image/jpeg"],
  ".gif": ["image", "image/gif"],
  ".webp": ["image", "image/webp"],
  ".bmp": ["image", "image/bmp"],
  ".avif": ["image", "image/avif"],
  ".mp4": ["video", "video/mp4"],
  ".webm": ["video", "video/webm"],
  ".mov": ["video", "video/quicktime"],
  ".m4v": ["video", "video/mp4"],
  ".mp3": ["audio", "audio/mpeg"],
  ".wav": ["audio", "audio/wav"],
  ".ogg": ["audio", "audio/ogg"],
  ".m4a": ["audio", "audio/mp4"],
  ".flac": ["audio", "audio/flac"],
  ".pdf": ["pdf", "application/pdf"],
};
// Shown as text in the viewer (code, data, logs). Anything else downloads.
const TEXT = new Set(
  ".txt .log .csv .tsv .json .jsonc .yml .yaml .xml .toml .ini .cfg .conf .html .htm .css .scss .less .js .jsx .ts .tsx .mjs .cjs .cs .cshtml .razor .vb .fs .java .kt .py .rb .php .go .rs .c .h .cpp .hpp .swift .sql .sh .ps1 .psm1 .bat .cmd .gradle .props .targets .csproj .sln .vue .svelte .graphql .proto .tex .rst .adoc .srt .vtt"
    .split(" "),
);

export function kindOf(file: string): { kind: FileKind; mime: string } {
  const ext = path.extname(file).toLowerCase();
  const known = KINDS[ext];
  if (known) return { kind: known[0], mime: known[1] };
  if (TEXT.has(ext)) return { kind: "text", mime: "text/plain; charset=utf-8" };
  return { kind: "other", mime: "application/octet-stream" };
}

/** Paths never served: git's internals, Symbio's own data (except attachments, docs and visual checks' screenshots), secrets. */
export function refused(rel: string): string | null {
  const parts = rel.split("/");
  const name = (parts[parts.length - 1] ?? "").toLowerCase();
  if (parts.includes(".git")) return "git's internal files aren't shown";
  if (parts[0] === ".symbio" && !["attachments", "docs", "screenshots"].includes(parts[1] ?? "")) return "Symbio's own files aren't shown";
  if (/^\.env(\.|$)/.test(name) || /^id_(rsa|ed25519|ecdsa|dsa)/.test(name) || /\.(pem|key|pfx|p12|ppk|keystore|jks)$/.test(name) || /^\.?(netrc|npmrc|pgpass)$/.test(name)) {
    return "files that may hold secrets aren't shown";
  }
  return null;
}

/** The folders a path can be in: the agent's own first (it mentioned the path), then the project, then other helpers'. */
function roots(project: Project, agent?: Agent | null): { dir: string; where: string; agentId: string | null }[] {
  const list: { dir: string; where: string; agentId: string | null }[] = [];
  const add = (dir: string, where: string, agentId: string | null) => {
    if (dir && !list.some((r) => samePath(r.dir, dir))) list.push({ dir, where, agentId });
  };
  if (agent && agent.branch) add(agent.directory, agent.name, agent.id);
  add(project.directory, "project", null);
  for (const a of project.agents) if (a.branch) add(a.directory, a.name, a.id);
  return list;
}

const samePath = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();

/** Finds a file the way an agent meant it. Returns null when it doesn't exist; throws when it isn't allowed. */
export async function resolveFile(project: Project, given: string, agent?: Agent | null): Promise<ResolvedFile | null> {
  const cleaned = given.trim().replace(/^["'`]|["'`]$/g, "").replace(/^file:\/\/\/?/i, "");
  if (!cleaned || cleaned.length > 1000) return null;
  for (const root of roots(project, agent)) {
    const abs = path.isAbsolute(cleaned) ? path.resolve(cleaned) : path.resolve(root.dir, cleaned);
    if (!existsSync(abs)) continue;
    // Real paths, so a symlink inside the folder can't point outside it.
    let real: string;
    let realRoot: string;
    try {
      real = realpathSync(abs);
      realRoot = realpathSync(root.dir);
    } catch {
      continue;
    }
    const rel = path.relative(realRoot, real);
    if (rel.startsWith("..") || path.isAbsolute(rel)) continue; // an absolute path in another folder
    const relSlash = rel.split(path.sep).join("/");
    const st = await fs.stat(real).catch(() => null);
    if (!st?.isFile()) continue;
    const why = refused(relSlash);
    if (why) throw new Error(`${relSlash}: ${why}.`);
    return { abs: real, rel: relSlash, where: root.where, agentId: root.agentId, ...kindOf(real), size: st.size };
  }
  return null;
}

export interface DirEntry {
  name: string;
  dir: boolean;
  kind?: FileKind;
  size?: number;
  /** A .env file: listed, never read; its values are set with the secrets form. */
  secret?: boolean;
}

const MAX_ENTRIES = 2000;

/** A folder with nothing in it that could be shown: .git, and .symbio except its attachments and docs. */
const hiddenFolder = (rel: string) => ["x", "attachments", "docs"].every((child) => refused(`${rel}/${child}`));

/**
 * One folder of the project (or of a helper's copy), for the Explorer tab: its folders and files,
 * folders first, without what `refused` hides (git's internals, Symbio's own files, secrets).
 */
export async function listDir(project: Project, given: string, agent?: Agent | null): Promise<{ path: string; where: string; entries: DirEntry[]; truncated: boolean }> {
  const root = agent?.branch ? { dir: agent.directory, where: agent.name } : { dir: project.directory, where: "project" };
  const cleaned = given.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  if (path.isAbsolute(cleaned) || cleaned.split("/").includes("..")) throw new Error("give a path inside the folder");
  const realRoot = realpathSync(root.dir);
  let real: string;
  try {
    real = realpathSync(path.resolve(root.dir, cleaned));
  } catch {
    throw new Error("not found");
  }
  // Real paths, so a link inside the folder can't lead outside it.
  const rel = path.relative(realRoot, real);
  if (rel.startsWith("..") || path.isAbsolute(rel)) throw new Error("outside the folder");
  const relSlash = rel.split(path.sep).join("/");
  if (relSlash && hiddenFolder(relSlash)) throw new Error(`${relSlash}: ${refused(`${relSlash}/x`)}.`);
  const dirents = await fs.readdir(real, { withFileTypes: true });
  const entries: DirEntry[] = [];
  for (const d of dirents) {
    const childRel = relSlash ? `${relSlash}/${d.name}` : d.name;
    let dir = d.isDirectory();
    let size: number | undefined;
    if (d.isSymbolicLink() || d.isFile()) {
      const st = await fs.stat(path.join(real, d.name)).catch(() => null);
      if (!st) continue;
      dir = st.isDirectory();
      if (!dir) size = st.size;
    }
    // A .env file shows as there, without its content: its values are set with the secrets form.
    if (!dir && isDotenv(d.name)) {
      entries.push({ name: d.name, dir, secret: true });
      continue;
    }
    if (dir ? hiddenFolder(childRel) : refused(childRel)) continue;
    entries.push(dir ? { name: d.name, dir } : { name: d.name, dir, kind: kindOf(d.name).kind, size });
  }
  entries.sort((a, b) => (a.dir === b.dir ? a.name.localeCompare(b.name, undefined, { numeric: true, sensitivity: "base" }) : a.dir ? -1 : 1));
  return { path: relSlash, where: root.where, entries: entries.slice(0, MAX_ENTRIES), truncated: entries.length > MAX_ENTRIES };
}

/** A file's bytes for the browser, with ranges so videos can seek. */
export function fileResponse(file: ResolvedFile, opts: { download?: boolean; range?: string | null }): Response {
  const inline = !opts.download && file.kind !== "other";
  // Markdown and code are shown as plain text when opened directly; the viewer page renders them.
  const type = file.kind === "markdown" || file.kind === "text" ? "text/plain; charset=utf-8" : inline ? file.mime : "application/octet-stream";
  const headers: Record<string, string> = {
    "content-type": type,
    "content-disposition": `${inline ? "inline" : "attachment"}; filename*=UTF-8''${encodeURIComponent(path.basename(file.abs))}`,
    "x-content-type-options": "nosniff",
    "content-security-policy": "default-src 'none'; img-src 'self' blob: data:; media-src 'self'; style-src 'unsafe-inline'",
    "accept-ranges": "bytes",
  };
  const m = /^bytes=(\d*)-(\d*)$/.exec(opts.range ?? "");
  if (m && (m[1] || m[2])) {
    const start = m[1] ? Number(m[1]) : Math.max(0, file.size - Number(m[2]));
    const end = m[1] && m[2] ? Math.min(Number(m[2]), file.size - 1) : file.size - 1;
    if (start >= file.size || start > end) return new Response(null, { status: 416, headers: { "content-range": `bytes */${file.size}` } });
    const stream = Readable.toWeb(createReadStream(file.abs, { start, end })) as ReadableStream;
    return new Response(stream, { status: 206, headers: { ...headers, "content-range": `bytes ${start}-${end}/${file.size}`, "content-length": String(end - start + 1) } });
  }
  const stream = Readable.toWeb(createReadStream(file.abs)) as ReadableStream;
  return new Response(stream, { headers: { ...headers, "content-length": String(file.size) } });
}

// ---------------------------------------------------------------- the human's changes (#89)

/** A dotenv file (".env", ".env.local"…): the one kind of secret file the human can set values in. */
export const isDotenv = (name: string) => /^\.env(\..+)?$/i.test(name);

export class FileConflict extends Error {}

/** The folder the human's changes go to: the project's, or a helper's own copy. */
function writeRoot(project: Project, agent?: Agent | null) {
  return agent?.branch ? { dir: agent.directory, where: agent.name, agentId: agent.id } : { dir: project.directory, where: "project", agentId: null as string | null };
}

/**
 * A path inside that folder for a change: never outside it (links included), never git's internals or
 * Symbio's own files; secret files only through the secrets form (`secret`), and only dotenv ones.
 */
function writePath(project: Project, given: string, agent: Agent | null | undefined, opts: { secret?: boolean } = {}) {
  const root = writeRoot(project, agent);
  const cleaned = given.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const parts = cleaned.split("/");
  if (!cleaned || path.isAbsolute(cleaned) || /^[a-z]:/i.test(cleaned) || parts.some((p) => !p || p === "." || p === "..")) throw new Error("give a path inside the folder");
  const realRoot = realpathSync(root.dir);
  const abs = path.resolve(realRoot, ...parts);
  // The nearest part that exists, resolved: a link inside the folder can't lead the change outside it.
  let probe = abs;
  while (!existsSync(probe)) probe = path.dirname(probe);
  const inside = (p: string) => {
    const rel = path.relative(realRoot, realpathSync(p));
    return !rel.startsWith("..") && !path.isAbsolute(rel);
  };
  if (!inside(probe)) throw new Error("outside the folder");
  const rel = parts.join("/");
  const name = parts[parts.length - 1];
  const why = refused(rel);
  if (opts.secret) {
    if (!isDotenv(name)) throw new Error("only .env files take values this way");
    if (why && !/secrets/.test(why)) throw new Error(`${rel}: ${why}.`);
  } else if (why) {
    throw new Error(isDotenv(name) ? `${rel}: set its values with the secrets form; its content isn't shown or edited here.` : `${rel}: ${why}.`);
  }
  return { abs, rel, root };
}

/** Saves a text file the human edited; with `modified` (when they opened it), refuses if it changed on disk since. */
export async function saveText(project: Project, given: string, agent: Agent | null | undefined, content: string, modified?: number) {
  const target = writePath(project, given, agent);
  const st = await fs.stat(target.abs).catch(() => null);
  if (!st?.isFile()) throw new Error("not found");
  const { kind } = kindOf(target.abs);
  if (kind !== "text" && kind !== "markdown") throw new Error("only text files can be edited here");
  if (Buffer.byteLength(content) > 3 * 1024 * 1024) throw new Error("too large to save from here");
  if (modified !== undefined && Math.abs(st.mtimeMs - modified) > 1) throw new FileConflict(`${target.rel} changed on disk since you opened it.`);
  await writeFileAtomic(target.abs, content);
  return { rel: target.rel, where: target.root.where, agentId: target.root.agentId, modified: (await fs.stat(target.abs)).mtimeMs };
}

/** A new empty file or folder in a folder of the project (or of a helper's copy). */
export async function createEntry(project: Project, dir: string, name: string, folder: boolean, agent?: Agent | null) {
  const clean = name.trim();
  if (!clean || clean.length > 255 || /[\\/:*?"<>|\x00-\x1f]/.test(clean) || clean === "." || clean === ".." || /[. ]$/.test(clean)) {
    throw new Error("Use a name without / \\ : * ? \" < > | and not ending in a dot or space.");
  }
  const rel = dir.trim().replace(/\\/g, "/").replace(/^\/+|\/+$/g, "");
  const target = writePath(project, rel ? `${rel}/${clean}` : clean, agent, { secret: !folder && isDotenv(clean) });
  if (existsSync(target.abs)) throw new Error(`${target.rel} already exists.`);
  if (!existsSync(path.dirname(target.abs))) throw new Error("not found");
  if (folder) await fs.mkdir(target.abs);
  else await fs.writeFile(target.abs, "", { flag: "wx" });
  return { rel: target.rel, where: target.root.where, agentId: target.root.agentId };
}

/** Deletes a file, or a folder that's empty. */
export async function deleteEntry(project: Project, given: string, agent?: Agent | null) {
  const name = given.trim().replace(/\\/g, "/").replace(/\/+$/, "").split("/").pop() ?? "";
  const target = writePath(project, given, agent, { secret: isDotenv(name) });
  const st = await fs.lstat(target.abs).catch(() => null);
  if (!st) throw new Error("not found");
  if (st.isDirectory()) {
    if ((await fs.readdir(target.abs)).length) throw new Error("Only empty folders can be deleted here.");
    await fs.rmdir(target.abs);
  } else await fs.unlink(target.abs);
  return { rel: target.rel, where: target.root.where, agentId: target.root.agentId, folder: st.isDirectory() };
}

const DOTENV_LINE = /^\s*(export\s+)?([A-Za-z_][A-Za-z0-9_.-]*)\s*=/;
const SECRET_NAME = /^[A-Za-z_][A-Za-z0-9_.-]{0,127}$/;

/** The names set in a dotenv file, never their values (an empty list when it doesn't exist yet). */
export async function secretNames(project: Project, given: string, agent?: Agent | null) {
  const target = writePath(project, given, agent, { secret: true });
  const text = await fs.readFile(target.abs, "utf8").catch(() => "");
  const names = text.split(/\r?\n/).flatMap((l) => DOTENV_LINE.exec(l)?.[2] ?? []);
  return { rel: target.rel, where: target.root.where, exists: existsSync(target.abs), names: [...new Set(names)] };
}

/** A value as a dotenv line holds it: bare when it can be, quoted otherwise. */
const dotenvValue = (v: string) => (/^[A-Za-z0-9_./:@+,=-]*$/.test(v) ? v : `"${v.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, "\\n")}"`);

/**
 * Sets values in a dotenv file without reading them back: a value replaces the name's line (or is
 * added), null removes it, an empty string leaves it as it is. Comments and other lines stay.
 */
export async function setSecrets(project: Project, given: string, agent: Agent | null | undefined, values: Record<string, string | null>) {
  const target = writePath(project, given, agent, { secret: true });
  for (const name of Object.keys(values)) if (!SECRET_NAME.test(name)) throw new Error(`"${name}" isn't a name a .env file can hold (letters, digits and _ . -, not starting with a digit).`);
  if (!existsSync(path.dirname(target.abs))) throw new Error("not found");
  const text = await fs.readFile(target.abs, "utf8").catch(() => "");
  const eol = text.includes("\r\n") ? "\r\n" : "\n";
  let lines = text ? text.replace(/\r?\n$/, "").split(/\r?\n/) : [];
  const changed: string[] = [];
  const removed: string[] = [];
  for (const [name, value] of Object.entries(values)) {
    const at = lines.findIndex((l) => DOTENV_LINE.exec(l)?.[2] === name);
    if (value === null) {
      if (at < 0) continue;
      lines = lines.filter((l) => DOTENV_LINE.exec(l)?.[2] !== name);
      removed.push(name);
    } else if (value !== "") {
      const line = `${at >= 0 ? (DOTENV_LINE.exec(lines[at])?.[1] ?? "") : ""}${name}=${dotenvValue(value)}`;
      if (at >= 0) lines[at] = line;
      else lines.push(line);
      changed.push(name);
    }
  }
  if (changed.length || removed.length) await writeFileAtomic(target.abs, lines.join(eol) + eol);
  return { ...(await secretNames(project, given, agent)), changed, removed, agentId: target.root.agentId };
}

// ---------------------------------------------------------------- files agents share

export interface SharedFile {
  id: string;
  /** As the agent gave it, and where it was found then. */
  path: string;
  rel: string;
  where: string;
  agentId: string;
  caption?: string;
  kind: FileKind;
  size: number;
  at: number;
  /** What it is for the work: evidence that a task was done, a report, or anything else (unset: other). */
  tag?: SharedTag;
  /** The task it belongs to (T3). */
  taskId?: string;
}

export const SHARED_TAGS = ["evidence", "report", "other"] as const;
export type SharedTag = (typeof SHARED_TAGS)[number];

const sharedIndex = (project: Project) => path.join(project.directory, ".symbio", "shared-files.json");

export async function listShared(project: Project): Promise<SharedFile[]> {
  const raw = await fs.readFile(sharedIndex(project), "utf8").catch(() => "[]");
  try {
    return JSON.parse(raw);
  } catch {
    return [];
  }
}

/** Records a file an agent shared. The file stays where it is (videos can be large); the record keeps where. */
export async function addShared(project: Project, agent: Agent, given: string, caption?: string, tagged: { tag?: SharedTag; taskId?: string } = {}): Promise<SharedFile> {
  const file = await resolveFile(project, given, agent);
  if (!file) throw new Error(`Not found: ${given}. Give a path inside the project folder or your working folder.`);
  const list = await listShared(project);
  const entry: SharedFile = {
    id: newId("shf"),
    path: given.trim(),
    rel: file.rel,
    where: file.where,
    agentId: agent.id,
    ...(caption?.trim() ? { caption: caption.trim().slice(0, 500) } : {}),
    kind: file.kind,
    size: file.size,
    at: Date.now(),
    ...(tagged.tag && tagged.tag !== "other" ? { tag: tagged.tag } : {}),
    ...(tagged.taskId ? { taskId: tagged.taskId } : {}),
  };
  list.push(entry);
  await writeFileAtomic(sharedIndex(project), JSON.stringify(list.slice(-1000), null, 2));
  return entry;
}
