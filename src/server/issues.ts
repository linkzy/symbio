// Starting from an issue: a GitHub issue or an Azure DevOps work item, read with one of the
// project's connections, becomes core's brief (its title, text and comments, with a link back), and
// the pull request that does the work references it so it closes on merge.

import path from "node:path";
import type { Connection } from "./connections.js";
import { git } from "./git.js";
import { listRepositories } from "./repos.js";
import type { Project } from "./store.js";

/** Where an issue lives. */
export type IssueRef =
  | { provider: "github"; repo: string; number: number }
  | { provider: "azure"; organization: string; project: string; number: number };

export interface Issue {
  provider: "github" | "azure";
  connectionId: string;
  /** "owner/name" on GitHub, "Project" on Azure DevOps. */
  repo: string;
  number: number;
  url: string;
  title: string;
  body: string;
  state: string;
  /** "Bug", "User Story"… (Azure DevOps). */
  type?: string;
  comments: { by: string; at: string; text: string }[];
}

/** An issue in a list to pick from. */
export interface IssueSummary {
  provider: "github" | "azure";
  repo: string;
  number: number;
  title: string;
  url: string;
  ref: string;
}

/** Reads the project's connections' APIs (RemoteOps.read). */
export type ApiReader = (connectionId: string, kind: "github_api" | "azure_devops_api", apiPath: string, query?: unknown) => Promise<any>;

/** A link to an issue or work item, or "owner/name#12". */
export function parseIssueRef(text: string): IssueRef | null {
  const s = text.trim();
  let m = /^(?:https?:\/\/)?(?:www\.)?github\.com\/([\w.-]+)\/([\w.-]+)\/(?:issues|pull)\/(\d+)/i.exec(s);
  if (m) return { provider: "github", repo: `${m[1]}/${m[2].replace(/\.git$/, "")}`, number: Number(m[3]) };
  m = /^([\w.-]+)\/([\w.-]+)#(\d+)$/.exec(s);
  if (m) return { provider: "github", repo: `${m[1]}/${m[2]}`, number: Number(m[3]) };
  m = /^(?:https?:\/\/)?dev\.azure\.com\/([^/]+)\/([^/]+)\/_workitems\/edit\/(\d+)/i.exec(s);
  if (m) return { provider: "azure", organization: decodeURIComponent(m[1]), project: decodeURIComponent(m[2]), number: Number(m[3]) };
  m = /^(?:https?:\/\/)?([\w-]+)\.visualstudio\.com\/([^/]+)\/_workitems\/edit\/(\d+)/i.exec(s);
  if (m) return { provider: "azure", organization: m[1], project: decodeURIComponent(m[2]), number: Number(m[3]) };
  return null;
}

/** The repositories a git remote URL points at, on GitHub or Azure DevOps. */
export function remoteRepo(url: string): { provider: "github"; repo: string } | { provider: "azure"; organization: string; project: string } | null {
  let m = /github\.com[:/]([\w.-]+)\/([\w.-]+?)(?:\.git)?\/?$/i.exec(url);
  if (m) return { provider: "github", repo: `${m[1]}/${m[2]}` };
  m = /dev\.azure\.com\/([^/]+)\/([^/]+)\/_git\//i.exec(url) ?? /ssh\.dev\.azure\.com:v3\/([^/]+)\/([^/]+)\//i.exec(url) ?? /vs-ssh\.visualstudio\.com:v3\/([^/]+)\/([^/]+)\//i.exec(url);
  if (m) return { provider: "azure", organization: decodeURIComponent(m[1]), project: decodeURIComponent(m[2]) };
  m = /([\w-]+)\.visualstudio\.com\/(?:DefaultCollection\/)?([^/]+)\/_git\//i.exec(url);
  if (m) return { provider: "azure", organization: m[1], project: decodeURIComponent(m[2]) };
  return null;
}

/** The GitHub repositories and Azure DevOps projects the project's folder (and its repositories) push to. */
export async function projectRemotes(project: Project) {
  const dirs = [project.directory, ...listRepositories(project.directory).map((r) => path.join(project.directory, ...r.split("/")))];
  const found = new Map<string, NonNullable<ReturnType<typeof remoteRepo>>>();
  for (const dir of dirs) {
    const out = await git(dir, "remote", "-v").catch(() => "");
    for (const line of out.split("\n")) {
      const r = remoteRepo(line.split(/\s+/)[1] ?? "");
      if (r) found.set(r.provider === "github" ? `gh:${r.repo.toLowerCase()}` : `az:${r.organization}/${r.project}`.toLowerCase(), r);
    }
  }
  return [...found.values()];
}

/** The project's connections that can read an issue there: GitHub ones, or the Azure DevOps one of its organization. */
function connectionsFor(conns: Connection[], ref: { provider: "github" } | { provider: "azure"; organization: string }): Connection[] {
  return conns.filter((c) => (ref.provider === "github" ? c.type === "github" : c.type === "azure" && c.organization.toLowerCase() === ref.organization.toLowerCase()));
}

const MAX_BODY = 12_000;
const MAX_COMMENTS = 30;

/** Reads an issue with the first of the project's connections that can. */
export async function readIssue(read: ApiReader, conns: Connection[], ref: IssueRef): Promise<Issue> {
  const candidates = connectionsFor(conns, ref);
  if (!candidates.length) {
    throw new Error(
      ref.provider === "github"
        ? "This project has no GitHub connection to read the issue with: add one in the project's Settings (Connections)."
        : `This project has no Azure DevOps connection for the "${ref.organization}" organization: add one in the project's Settings (Connections).`,
    );
  }
  let last: Error | null = null;
  for (const conn of candidates) {
    try {
      return ref.provider === "github" ? await githubIssue(read, conn, ref) : await azureWorkItem(read, conn, ref);
    } catch (err) {
      last = err as Error;
    }
  }
  throw last ?? new Error("The issue couldn't be read.");
}

async function githubIssue(read: ApiReader, conn: Connection, ref: Extract<IssueRef, { provider: "github" }>): Promise<Issue> {
  const issue = await read(conn.id, "github_api", `/repos/${ref.repo}/issues/${ref.number}`);
  const comments: any[] = issue.comments ? await read(conn.id, "github_api", `/repos/${ref.repo}/issues/${ref.number}/comments?per_page=${MAX_COMMENTS}`).catch(() => []) : [];
  return {
    provider: "github",
    connectionId: conn.id,
    repo: ref.repo,
    number: ref.number,
    url: String(issue.html_url ?? `https://github.com/${ref.repo}/issues/${ref.number}`),
    title: String(issue.title ?? ""),
    body: String(issue.body ?? ""),
    state: String(issue.state ?? ""),
    comments: (Array.isArray(comments) ? comments : []).map((c) => ({ by: String(c.user?.login ?? ""), at: String(c.created_at ?? ""), text: String(c.body ?? "") })),
  };
}

async function azureWorkItem(read: ApiReader, conn: Connection, ref: Extract<IssueRef, { provider: "azure" }>): Promise<Issue> {
  const proj = encodeURIComponent(ref.project);
  const item = await read(conn.id, "azure_devops_api", `${proj}/_apis/wit/workitems/${ref.number}?$expand=links`);
  const f = item.fields ?? {};
  const comments = await read(conn.id, "azure_devops_api", `${proj}/_apis/wit/workitems/${ref.number}/comments?api-version=7.1-preview.4&$top=${MAX_COMMENTS}`).catch(() => null);
  const body = [htmlText(f["System.Description"] ?? f["Microsoft.VSTS.TCM.ReproSteps"] ?? ""), f["Microsoft.VSTS.Common.AcceptanceCriteria"] ? `Acceptance criteria:\n${htmlText(f["Microsoft.VSTS.Common.AcceptanceCriteria"])}` : ""]
    .filter(Boolean)
    .join("\n\n");
  return {
    provider: "azure",
    connectionId: conn.id,
    repo: ref.project,
    number: ref.number,
    url: String(item._links?.html?.href ?? `https://dev.azure.com/${encodeURIComponent(ref.organization)}/${proj}/_workitems/edit/${ref.number}`),
    title: String(f["System.Title"] ?? ""),
    body,
    state: String(f["System.State"] ?? ""),
    type: f["System.WorkItemType"] ? String(f["System.WorkItemType"]) : undefined,
    comments: (comments?.comments ?? []).map((c: any) => ({ by: String(c.createdBy?.displayName ?? ""), at: String(c.createdDate ?? ""), text: htmlText(String(c.text ?? "")) })),
  };
}

/** Open issues in the repositories the project pushes to (GitHub), and active work items in its Azure DevOps projects. */
export async function listIssues(read: ApiReader, conns: Connection[], remotes: Awaited<ReturnType<typeof projectRemotes>>): Promise<IssueSummary[]> {
  const out: IssueSummary[] = [];
  for (const r of remotes) {
    const conn = connectionsFor(conns, r)[0];
    if (!conn) continue;
    if (r.provider === "github") {
      const list: any[] = await read(conn.id, "github_api", `/repos/${r.repo}/issues?state=open&per_page=30&sort=updated`).catch(() => []);
      for (const i of Array.isArray(list) ? list : []) {
        if (i.pull_request) continue; // the issues list includes pull requests
        out.push({ provider: "github", repo: r.repo, number: i.number, title: String(i.title ?? ""), url: String(i.html_url ?? ""), ref: `${r.repo}#${i.number}` });
      }
    } else {
      const proj = encodeURIComponent(r.project);
      const query = {
        query:
          "SELECT [System.Id] FROM WorkItems WHERE [System.TeamProject] = @project AND [System.State] NOT IN ('Closed', 'Done', 'Removed', 'Resolved') ORDER BY [System.ChangedDate] DESC",
      };
      const found = await read(conn.id, "azure_devops_api", `${proj}/_apis/wit/wiql?$top=30`, query).catch(() => null);
      const ids: number[] = (found?.workItems ?? []).slice(0, 30).map((w: any) => w.id);
      if (!ids.length) continue;
      const items = await read(conn.id, "azure_devops_api", `${proj}/_apis/wit/workitems?ids=${ids.join(",")}&fields=System.Title,System.State,System.WorkItemType`).catch(() => null);
      for (const w of items?.value ?? []) {
        const url = `https://dev.azure.com/${encodeURIComponent(r.organization)}/${proj}/_workitems/edit/${w.id}`;
        out.push({ provider: "azure", repo: r.project, number: w.id, title: String(w.fields?.["System.Title"] ?? ""), url, ref: url });
      }
    }
  }
  return out;
}

/** What core is sent: the issue as its brief, and how the pull request should reference it. */
export function issueBrief(issue: Issue, note: string): string {
  const where = issue.provider === "github" ? `${issue.repo}#${issue.number}` : `work item ${issue.number}`;
  let body = issue.body.trim() || "(no description)";
  if (body.length > MAX_BODY) body = `${body.slice(0, MAX_BODY)}\n… (cut here; the rest is at the link)`;
  const comments = issue.comments
    .filter((c) => c.text.trim())
    .map((c) => `- ${c.by}${c.at ? ` (${c.at.slice(0, 10)})` : ""}: ${c.text.trim().replace(/\n/g, "\n  ")}`)
    .join("\n");
  const closing =
    issue.provider === "github"
      ? `put "Closes ${issue.repo}#${issue.number}" in its body so the issue closes when it's merged`
      : `link the work item (\`workItemRefs: [{ "id": "${issue.number}" }]\` in the body that creates it) so it's completed with the merge`;
  const comment =
    issue.provider === "github"
      ? `github_api POST /repos/${issue.repo}/issues/${issue.number}/comments with { "body": … }`
      : `azure_devops_api POST ${encodeURIComponent(issue.repo)}/_apis/wit/workitems/${issue.number}/comments?api-version=7.1-preview.4 with { "text": … }`;
  return [
    ...(note.trim() ? [note.trim(), ""] : []),
    `Work from this ${issue.provider === "github" ? "issue" : (issue.type ?? "work item").toLowerCase()}: ${where} (${issue.url})`,
    "",
    `# ${issue.title}`,
    `State: ${issue.state}`,
    "",
    body,
    ...(comments ? ["", "Comments:", comments] : []),
    "",
    `When you open the pull request for it, ${closing}. To tell the people following it how it's going, comment on it (${comment}) when it helps, not for every step.`,
  ].join("\n");
}

/** Plain text from the HTML Azure DevOps keeps descriptions and comments in. */
export function htmlText(html: string): string {
  return String(html)
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|li|h\d|tr)>/gi, "\n")
    .replace(/<li[^>]*>/gi, "- ")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;/g, " ")
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&quot;/g, '"')
    .replace(/&#39;/g, "'")
    .replace(/&amp;/g, "&")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
