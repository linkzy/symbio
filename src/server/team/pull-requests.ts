// Pull requests the team opened (with github_api or azure_devops_api), watched until they're merged
// or closed. When the checks on the latest commit fail, the work goes back to whoever opened it (its
// task back in progress), with the failing checks and the end of a log; when they pass, core is
// told. So a red CI doesn't wait for the human to notice it.

import { bus } from "../bus.js";
import type { Connection } from "../connections.js";
import type { RemoteAction } from "../remote.js";
import type { Agent, Project, PullRequestWatch } from "../store.js";
import { active, type TeamCore } from "./core.js";

type ApiAction = Extract<RemoteAction, { kind: "github_api" | "azure_devops_api" }>;

export interface PullRequestHost extends TeamCore {
  readonly remote: { read(project: Project, connectionId: string, kind: ApiAction["kind"], apiPath: string, query?: unknown): Promise<any> };
}

/** One check on a commit, as Symbio sums it up. */
interface CheckState {
  name: string;
  state: "running" | "passed" | "failed";
  url?: string;
  /** How to get its log: a GitHub Actions job, or an Azure Pipelines build. */
  job?: number;
  build?: number;
  /** What the check said about itself (GitHub's summary), when there's no log to read. */
  summary?: string;
}

const EVERY_MS = Number(process.env.SYMBIO_PR_POLL_MS) || 60_000;
/** No check showed up on a commit within this long: it has none. */
const NO_CHECKS_MS = Number(process.env.SYMBIO_PR_NO_CHECKS_MS) || 10 * 60_000;
/** Settled pull requests (checks done) are looked at this many times less often. */
const SETTLED_EVERY = 5;
/** Watched for at most this long. */
const WATCH_FOR_MS = 14 * 24 * 3_600_000;
const KEEP = 30;
const LOG_LINES = 60;
const LOG_CHARS = 4000;

const GITHUB_PULLS = /^\/?repos\/([^/]+)\/([^/]+)\/pulls\/?$/i;
const AZURE_PULLS = /^\/?(.+?)\/_apis\/git\/repositories\/([^/]+)\/pullrequests\/?$/i;

export class PullRequests {
  private timer: NodeJS.Timeout | null = null;
  private ticking = false;
  private ticks = 0;

  constructor(
    private readonly team: PullRequestHost,
    private readonly now: () => number = Date.now,
  ) {}

  start() {
    this.timer ??= setInterval(() => void this.tick().catch((err) => console.error("[pull requests]", err.message)), EVERY_MS);
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** An agent's API call that changed something went through: a pull request it opened is watched from now on. */
  async apiDone(project: Project, agent: Agent, conn: Connection, action: ApiAction, data: any) {
    if (action.method.toUpperCase() !== "POST" || !data || typeof data !== "object") return;
    const apiPath = action.path.split("?")[0];
    let pr: PullRequestWatch | null = null;
    const base = { connectionId: conn.id, agentId: agent.id, state: "open" as const, ci: "waiting" as const, openedAt: this.now() };
    const gh = action.kind === "github_api" ? GITHUB_PULLS.exec(apiPath) : null;
    if (gh && typeof data.number === "number") {
      const repo = `${gh[1]}/${gh[2]}`;
      pr = { ...base, id: `github:${repo.toLowerCase()}#${data.number}`, provider: "github", repo, number: data.number, url: String(data.html_url ?? ""), title: String(data.title ?? "") };
    }
    const az = action.kind === "azure_devops_api" ? AZURE_PULLS.exec(apiPath) : null;
    if (az && typeof data.pullRequestId === "number") {
      const repositoryId = String(data.repository?.id ?? az[2]);
      const web = data.repository?.webUrl ? `${data.repository.webUrl}/pullrequest/${data.pullRequestId}` : String(data.url ?? "");
      pr = {
        ...base,
        id: `azure:${repositoryId.toLowerCase()}#${data.pullRequestId}`,
        provider: "azure",
        repo: String(data.repository?.name ?? az[2]),
        azureProject: String(data.repository?.project?.name ?? decodeURIComponent(az[1])),
        repositoryId,
        number: data.pullRequestId,
        url: web,
        title: String(data.title ?? ""),
      };
    }
    if (!pr) return;
    pr.taskId = await this.taskFor(project, agent, pr.title);
    if (!pr.taskId) delete pr.taskId;
    const list = (project.pullRequests ?? []).filter((p) => p.id !== pr!.id);
    list.push(pr);
    // The oldest settled ones go first.
    while (list.length > KEEP) list.splice(Math.max(0, list.findIndex((p) => p.state !== "open")), 1);
    project.pullRequests = list;
    await this.team.store.update(project);
    bus.publish({ type: "project.updated", projectId: project.id });
  }

  /** The plan task a pull request is for: one its title names ("T3: …"), or the helper's latest task. */
  private async taskFor(project: Project, agent: Agent, title: string): Promise<string | undefined> {
    const plan = await this.team.plan(project).catch(() => null);
    if (!plan) return undefined;
    const tasks = plan.plan.tasks;
    const named = /\b(T\d+)\b/.exec(title)?.[1];
    if (named && tasks.some((t) => t.id === named)) return named;
    if (agent.role !== "worker") return undefined;
    return tasks
      .filter((t) => t.assignee === agent.id && t.status !== "todo")
      .sort((a, b) => b.updatedAt - a.updatedAt)[0]?.id;
  }

  /** Looks at the open pull requests of every project: unsettled ones every time, settled ones less often. */
  async tick() {
    if (this.ticking || this.team.shuttingDown) return;
    this.ticking = true;
    this.ticks++;
    try {
      for (const project of this.team.store.list()) {
        for (const pr of (project.pullRequests ?? []).filter((p) => p.state === "open")) {
          const settled = pr.ci === "passed" || pr.ci === "failed" || pr.ci === "none";
          if (settled && this.ticks % SETTLED_EVERY !== 0) continue;
          await this.check(project, pr).catch((err) => console.error(`[pull requests] ${project.name} ${pr.id}:`, err.message));
        }
      }
    } finally {
      this.ticking = false;
    }
  }

  /** Reads one pull request and its checks, and acts on what changed. */
  async check(project: Project, pr: PullRequestWatch) {
    const now = this.now();
    if (now - pr.openedAt > WATCH_FOR_MS) {
      pr.state = "closed";
      await this.saved(project);
      return;
    }
    const seen = pr.provider === "github" ? await this.github(project, pr) : await this.azure(project, pr);
    pr.checkedAt = now;
    if (seen.state !== "open") {
      pr.state = seen.state;
      await this.saved(project);
      const core = this.team.coordinator(project);
      if (core && active(core)) {
        await this.team.system(project, core, `Symbio: pull request #${pr.number} "${pr.title}" was ${seen.state}${seen.state === "merged" ? "" : " without merging"}; Symbio stopped watching its checks.`, false);
      }
      return;
    }
    if (seen.head && seen.head !== pr.head) {
      pr.head = seen.head;
      pr.headSince = now;
    }
    const checks = seen.checks;
    const failed = checks.filter((c) => c.state === "failed");
    pr.ci = !checks.length
      ? now - (pr.headSince ?? pr.openedAt) > NO_CHECKS_MS
        ? "none"
        : "waiting"
      : checks.some((c) => c.state === "running")
        ? "running"
        : failed.length
          ? "failed"
          : "passed";
    pr.failed = failed.map((c) => ({ name: c.name, ...(c.url ? { url: c.url } : {}) }));
    if (!pr.failed.length) delete pr.failed;
    const key = `${pr.head ?? ""}:${pr.ci}`;
    if ((pr.ci === "failed" || pr.ci === "passed") && pr.reported !== key) {
      const before = pr.reported;
      pr.reported = key;
      await this.saved(project);
      if (pr.ci === "failed") await this.failedCi(project, pr, failed);
      else await this.passedCi(project, pr, checks, before?.endsWith(":failed") ?? false);
      return;
    }
    await this.saved(project);
  }

  private async saved(project: Project) {
    await this.team.store.update(project);
    bus.publish({ type: "project.updated", projectId: project.id });
  }

  /** The checks failed: the work goes back to whoever opened the pull request (core if they're gone). */
  private async failedCi(project: Project, pr: PullRequestWatch, failed: CheckState[]) {
    const opener = project.agents.find((a) => a.id === pr.agentId);
    const core = this.team.coordinator(project);
    const to = opener && active(opener) ? opener : core && active(core) ? core : null;
    const log = await this.logOf(project, pr, failed).catch(() => null);
    const names = failed.map((c) => `"${c.name}"`).join(", ");
    await this.team.log(project, { from: "symbio", to: "human", kind: "info", text: `CI failed on pull request #${pr.number} "${pr.title}": ${names}.` });
    if (!to) return;
    let task = "";
    if (pr.taskId && to.role === "worker") {
      const plan = await this.team.plan(project);
      const t = plan.plan.tasks.find((x) => x.id === pr.taskId);
      if (t && t.assignee === to.id) {
        if (t.status === "review" || t.status === "done") {
          await plan.update(t.id, { status: "in-progress", note: { by: "symbio", text: `CI failed on pull request #${pr.number}: sent back to ${to.name}.` } });
          this.team.planChanged(project);
        }
        task = ` ${t.id} "${t.title}" is back in progress.`;
      }
    }
    await this.team.system(
      project,
      to,
      `Symbio: CI failed on pull request #${pr.number} "${pr.title}" (${pr.url}), commit ${(pr.head ?? "").slice(0, 7)}.${task}\n\n` +
        failed.map((c) => `- ${c.name} failed${c.url ? ` (${c.url})` : ""}`).join("\n") +
        (log ? `\n\nThe end of ${log.name}'s log:\n\`\`\`\n${log.text}\n\`\`\`` : "") +
        "\n\nFix it in your working folder, commit, and push the branch again with git_push: Symbio watches the checks on the new commit and tells you how they go.",
    );
    if (to !== core && core && active(core)) {
      await this.team.system(project, core, `Symbio: CI failed on pull request #${pr.number} "${pr.title}" (${names}); sent back to ${to.name}.`, false);
    }
  }

  /** The checks passed: core is told (and the opener, when it had been told they failed). */
  private async passedCi(project: Project, pr: PullRequestWatch, checks: CheckState[], wasFailing: boolean) {
    await this.team.log(project, { from: "symbio", to: "human", kind: "info", text: `CI passed on pull request #${pr.number} "${pr.title}".` });
    const core = this.team.coordinator(project);
    if (core && active(core)) {
      await this.team.system(project, core, `Symbio: CI passed on pull request #${pr.number} "${pr.title}" (${pr.url}): ${checks.map((c) => c.name).join(", ")}.`);
    }
    const opener = project.agents.find((a) => a.id === pr.agentId);
    if (wasFailing && opener && opener !== core && active(opener)) {
      await this.team.system(project, opener, `Symbio: CI passes now on pull request #${pr.number} "${pr.title}".`, false);
    }
  }

  // ---- GitHub

  private async github(project: Project, pr: PullRequestWatch) {
    const read = (p: string) => this.team.remote.read(project, pr.connectionId, "github_api", p);
    const pull = await read(`/repos/${pr.repo}/pulls/${pr.number}`);
    const state: PullRequestWatch["state"] = pull?.merged || pull?.merged_at ? "merged" : pull?.state === "closed" ? "closed" : "open";
    const head: string | undefined = pull?.head?.sha;
    if (state !== "open" || !head) return { state, head, checks: [] as CheckState[] };
    const checks: CheckState[] = [];
    // Check runs (GitHub Actions and apps): the latest run of each.
    const runs: any[] = (await read(`/repos/${pr.repo}/commits/${head}/check-runs?per_page=100`))?.check_runs ?? [];
    const latest = new Map<string, any>();
    for (const r of runs) if (!latest.has(r.name) || r.id > latest.get(r.name).id) latest.set(r.name, r);
    for (const r of latest.values()) {
      const failed = ["failure", "timed_out", "startup_failure", "action_required"].includes(r.conclusion);
      // Cancelled or skipped runs (often replaced by a newer push) aren't a verdict.
      if (r.status === "completed" && !failed && !["success", "neutral"].includes(r.conclusion)) continue;
      checks.push({
        name: String(r.name),
        state: r.status !== "completed" ? "running" : failed ? "failed" : "passed",
        url: r.html_url,
        ...(r.app?.slug === "github-actions" ? { job: r.id } : {}),
        summary: [r.output?.title, r.output?.summary, r.output?.text].filter(Boolean).join("\n"),
      });
    }
    // Commit statuses (older CI services).
    const status = await read(`/repos/${pr.repo}/commits/${head}/status`).catch(() => null);
    for (const s of status?.statuses ?? []) {
      if (checks.some((c) => c.name === s.context)) continue;
      checks.push({
        name: String(s.context),
        state: s.state === "pending" ? "running" : s.state === "success" ? "passed" : "failed",
        url: s.target_url ?? undefined,
        summary: s.description ?? undefined,
      });
    }
    return { state, head, checks };
  }

  // ---- Azure DevOps

  private async azure(project: Project, pr: PullRequestWatch) {
    const read = (p: string) => this.team.remote.read(project, pr.connectionId, "azure_devops_api", p);
    const proj = encodeURIComponent(pr.azureProject ?? "");
    const repoPath = `${proj}/_apis/git/repositories/${pr.repositoryId}`;
    const pull = await read(`${repoPath}/pullrequests/${pr.number}`);
    const state: PullRequestWatch["state"] = pull?.status === "completed" ? "merged" : pull?.status === "abandoned" ? "closed" : "open";
    const head: string | undefined = pull?.lastMergeSourceCommit?.commitId;
    if (state !== "open" || !head) return { state, head, checks: [] as CheckState[] };
    const checks: CheckState[] = [];
    // Pipeline runs for the pull request, on its latest commit: the latest of each pipeline.
    const builds: any[] = (await read(`${proj}/_apis/build/builds?branchName=refs/pull/${pr.number}/merge&queryOrder=queueTimeDescending&$top=50`).catch(() => null))?.value ?? [];
    const seen = new Set<string>();
    for (const b of builds) {
      const sha = b.triggerInfo?.["pr.sourceSha"];
      const name = String(b.definition?.name ?? `build ${b.id}`);
      if ((sha && sha !== head) || seen.has(name)) continue;
      seen.add(name);
      if (b.status === "completed" && b.result === "canceled") continue;
      checks.push({
        name,
        state: b.status !== "completed" ? "running" : b.result === "succeeded" || b.result === "partiallySucceeded" ? "passed" : "failed",
        url: b._links?.web?.href,
        build: b.id,
      });
    }
    // Statuses other services post on the pull request: the latest of each.
    const statuses: any[] = (await read(`${repoPath}/pullRequests/${pr.number}/statuses`).catch(() => null))?.value ?? [];
    const latest = new Map<string, any>();
    for (const s of statuses) {
      const name = [s.context?.genre, s.context?.name].filter(Boolean).join("/");
      if (!latest.has(name) || s.id > latest.get(name).id) latest.set(name, s);
    }
    for (const [name, s] of latest) {
      if (!["pending", "succeeded", "failed", "error"].includes(s.state) || checks.some((c) => c.name === name)) continue;
      checks.push({ name, state: s.state === "pending" ? "running" : s.state === "succeeded" ? "passed" : "failed", url: s.targetUrl ?? undefined, summary: s.description ?? undefined });
    }
    return { state, head, checks };
  }

  /** The end of the first failing check's log that can be read (or what it said about itself). */
  private async logOf(project: Project, pr: PullRequestWatch, failed: CheckState[]): Promise<{ name: string; text: string } | null> {
    for (const c of failed) {
      let text: unknown = null;
      if (c.job !== undefined) {
        text = await this.team.remote.read(project, pr.connectionId, "github_api", `/repos/${pr.repo}/actions/jobs/${c.job}/logs`).catch(() => null);
      } else if (c.build !== undefined) {
        const proj = encodeURIComponent(pr.azureProject ?? "");
        const read = (p: string) => this.team.remote.read(project, pr.connectionId, "azure_devops_api", p);
        const timeline = await read(`${proj}/_apis/build/builds/${c.build}/timeline`).catch(() => null);
        const step = (timeline?.records ?? []).filter((r: any) => r.result === "failed" && r.log?.id).sort((a: any, b: any) => (a.type === "Task" ? -1 : 0) - (b.type === "Task" ? -1 : 0))[0];
        if (step) {
          const log = await read(`${proj}/_apis/build/builds/${c.build}/logs/${step.log.id}`).catch(() => null);
          text = Array.isArray(log?.value) ? log.value.join("\n") : log;
        }
      }
      if (typeof text !== "string" || !text.trim()) text = c.summary;
      if (typeof text === "string" && text.trim()) return { name: c.name, text: tail(text) };
    }
    return null;
  }
}

/**
 * The last lines of a log, without CI timestamps. A GitHub Actions job's log ends with its cleanup
 * (seen in a real one): it's cut after the last error, which is what the helper needs.
 */
export function tail(log: string): string {
  let lines = log
    .replace(/\r/g, "")
    .split("\n")
    .map((l) => l.replace(/^\uFEFF?\d{4}-\d\d-\d\dT[\d:.]+Z ?/, ""))
    .filter((l, i, all) => l.trim() || i < all.length - 1);
  const lastError = lines.findLastIndex((l) => l.startsWith("##[error]"));
  if (lastError >= 0) lines = lines.slice(0, lastError + 1);
  lines = lines.filter((l) => !/^##\[(group|endgroup)\]$/.test(l.trim()));
  const text = lines.slice(-LOG_LINES).join("\n").trim();
  return text.length > LOG_CHARS ? `…${text.slice(-LOG_CHARS)}` : text;
}
