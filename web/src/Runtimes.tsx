import { useEffect, useRef, useState } from "react";
import { Bot, Check, Download, ExternalLink, Hexagon, Loader2, LogIn, Sparkles, SquareTerminal, Trash2 } from "lucide-react";
import { api, subscribe, type RuntimeKind, type RuntimeView } from "./api";
import { t as translate, useI18n } from "./i18n";

/**
 * The agent runtimes and whether they're installed, kept current: an install's progress and a
 * runtime starting or stopping come as runtime events.
 */
export function useRuntimes(): { runtimes: RuntimeView[] | null; error: string | null; reload: () => void } {
  const [runtimes, setRuntimes] = useState<RuntimeView[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  const timer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const load = () =>
    api
      .runtimes()
      .then((r) => {
        setRuntimes(r);
        setError(null);
      })
      .catch((e) => setError(e.message));
  useEffect(() => {
    void load();
    // An install prints many lines: read them at most a few times a second.
    const off = subscribe((e) => {
      if (e.type !== "runtime" || timer.current) return;
      timer.current = setTimeout(() => {
        timer.current = null;
        void load();
      }, 400);
    });
    return () => {
      off();
      if (timer.current) clearTimeout(timer.current);
    };
  }, []);
  return { runtimes, error, reload: () => void load() };
}

const ICONS: Record<RuntimeKind, React.ReactNode> = {
  opencode: <Bot size={16} />,
  copilot: <SquareTerminal size={16} />,
  claude: <Sparkles size={16} />,
  codex: <Hexagon size={16} />,
};

/** The runtimes this interface describes in its own language (the server's text is English). */
const KNOWN: RuntimeKind[] = ["opencode", "copilot", "claude", "codex"];

export const size = (mb: number) => (mb >= 1000 ? `${(mb / 1000).toFixed(1)} GB` : `${mb} MB`);

/** One runtime: what it is, installing or removing it, and (GitHub Copilot, Claude Code, Codex) signing in. */
export function RuntimeCard({ view, onChange }: { view: RuntimeView; onChange: () => void }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);

  async function act(action: () => Promise<unknown>) {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      onChange();
    }
  }

  const remove = () => {
    const uses = view.projects ? ` ${t(view.projects === 1 ? "agents.runtimes.usesOne" : "agents.runtimes.usesMany", { n: view.projects })}` : "";
    if (confirm(t("agents.runtimes.removeConfirm", { name: view.label, uses }))) void act(() => api.removeRuntime(view.kind));
  };

  return (
    <div className="runtime-card" data-runtime={view.kind}>
      <div className="row" style={{ gap: 10 }}>
        <span className="conn-icon">{ICONS[view.kind]}</span>
        <div className="grow">
          <div className="list-title">{view.label}</div>
          <div className="list-sub">
            {view.installed ? (
              <span className="row" style={{ gap: 4, display: "inline-flex" }}>
                <Check size={12} /> {view.source === "path" ? t("agents.runtimes.usingComputer") : t("agents.runtimes.installed")}
                {(view.installedVersion ?? view.version) ? ` · ${view.installedVersion ?? view.version}` : ""}
              </span>
            ) : view.installing ? (
              t("common.installing")
            ) : (
              t("agents.runtimes.notInstalled", { size: size(view.sizeMB) })
            )}
          </div>
        </div>
        {!view.installed && !view.installing && (
          <button className="btn sm primary" onClick={() => act(() => api.installRuntime(view.kind))} disabled={busy}>
            <Download size={13} />
            {t("common.install")}
          </button>
        )}
        {view.installed && view.removable && (
          <button className="btn sm ghost icon" title={t("agents.runtimes.removeTitle", { name: view.label })} onClick={remove} disabled={busy}>
            <Trash2 size={13} />
          </button>
        )}
      </div>
      {/* The server's text is English: the runtimes Symbio knows are described here, in the interface's language. */}
      <p className="runtime-card-desc">{KNOWN.includes(view.kind) ? t(`agents.runtimes.desc.${view.kind}`) : view.description}</p>
      <p className="runtime-card-desc subtle">
        {t("agents.runtimes.needs", { needs: KNOWN.includes(view.kind) ? t(`agents.runtimes.needs.${view.kind}`) : view.needs })}
      </p>
      {view.computer && <ComputerCopy view={view} onChange={onChange} />}
      <ComputerFailed view={view} onChange={onChange} />
      {view.installing && <InstallProgress view={view} />}
      {view.installed && view.kind === "copilot" && <CopilotSignIn view={view} onChange={onChange} />}
      {view.installed && view.kind === "claude" && <ClaudeSignIn view={view} onChange={onChange} />}
      {view.installed && view.kind === "codex" && <CodexSignIn view={view} onChange={onChange} />}
      {(error || view.installError) && <div className="error">{error ?? t("agents.runtimes.installError", { error: view.installError ?? "" })}</div>}
    </div>
  );
}

/**
 * A runtime being installed: a bar for what's been downloaded, of about how much (an estimate, so it
 * stops short of the end), then unpacking; the time so far, and npm's own lines under Details.
 */
export function InstallProgress({ view }: { view: RuntimeView }) {
  const { t } = useI18n();
  const [, tick] = useState(0);
  useEffect(() => {
    const id = setInterval(() => tick((n) => n + 1), 1000);
    return () => clearInterval(id);
  }, []);
  const p = view.installProgress;
  const secs = p ? Math.max(0, Math.round((Date.now() - p.startedAt) / 1000)) : 0;
  const share = !p ? 0 : p.phase === "unpacking" ? 1 : Math.min(0.95, p.downloadedMB / Math.max(1, p.totalMB));
  const label = !p
    ? t("agents.runtimes.downloading")
    : p.phase === "unpacking"
      ? t("agents.runtimes.unpacking")
      : t("agents.runtimes.downloadingOf", { done: p.downloadedMB, total: p.totalMB });
  return (
    <div className="install-progress" data-testid="install-progress" data-phase={p?.phase ?? "starting"}>
      <div className="install-progress-head">
        <Loader2 size={13} className="spin" />
        <span className="grow">{label}</span>
        <span className="subtle">{`${Math.floor(secs / 60)}:${String(secs % 60).padStart(2, "0")}`}</span>
      </div>
      <div className={`progress-track install-progress-track${p?.phase === "unpacking" ? " working" : ""}`}>
        <div className="progress-fill" style={{ width: `${Math.round(share * 100)}%` }} />
      </div>
      {view.installLog.length > 0 && (
        <details className="install-progress-log">
          <summary>{t("agents.runtimes.installDetails")}</summary>
          <pre>{view.installLog.join("\n")}</pre>
        </details>
      )}
    </div>
  );
}

/** Who a runtime on the computer is set up with, as a sentence ("Signed in as …"), or that none was found. */
export function accountLine(view: RuntimeView): string | null {
  const account = view.computer?.account;
  if (account) return translate(`agents.runtimes.computer.account.${account.via}`, { label: account.label });
  return view.kind === "opencode" ? null : translate("agents.runtimes.computer.noAccount");
}

/**
 * The computer's copy chosen, and it failed to start (a version this Symbio doesn't work with):
 * Symbio's own copy instead, in one click.
 */
export function ComputerFailed({ view, onChange }: { view: RuntimeView; onChange: () => void }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  if (view.source !== "path" || !view.error || view.state === "running") return null;
  async function useOwn() {
    setBusy(true);
    try {
      await api.setFromComputer(view.kind, false);
      await api.installRuntime(view.kind);
    } finally {
      setBusy(false);
      onChange();
    }
  }
  return (
    <div className="stack" style={{ gap: 6 }} data-testid="computer-failed">
      <div className="error">{t("agents.runtimes.computer.failed", { name: view.label, error: view.error })}</div>
      <button className="btn sm" style={{ alignSelf: "flex-start" }} disabled={busy} onClick={() => void useOwn()}>
        <Download size={13} />
        {t("agents.runtimes.computer.useOwn", { size: size(view.sizeMB) })}
      </button>
    </div>
  );
}

/** A copy of the runtime already on the computer: run it instead of Symbio's own, with the human's own setup. */
export function ComputerCopy({ view, onChange }: { view: RuntimeView; onChange: () => void }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const copy = view.computer!;
  const version = copy.version ? ` ${copy.version}` : "";
  const account = accountLine(view);
  async function choose(on: boolean) {
    setBusy(true);
    setError(null);
    try {
      await api.setFromComputer(view.kind, on);
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      onChange();
    }
  }
  // Copilot's and Claude Code's tested version is their SDK's, not comparable with the program's.
  const comparable = view.kind === "opencode" || view.kind === "codex";
  const differs = comparable && copy.version && view.testedVersion && copy.version !== view.testedVersion;
  return (
    <div className="runtime-computer" data-testid="computer-copy">
      <label className="check">
        {/* One too old can still be turned off (chosen before Symbio checked), never on. */}
        <input type="checkbox" checked={copy.chosen} disabled={busy || (!!copy.incompatible && !copy.chosen)} onChange={(e) => void choose(e.target.checked)} />
        {t("agents.runtimes.computer.use", { version })}
      </label>
      {copy.incompatible && <div className="error" data-testid="computer-incompatible">{copy.incompatible}</div>}
      {account && <p className="runtime-card-desc">{account}</p>}
      <p className="runtime-card-desc subtle">
        {t("agents.runtimes.computer.desc", { path: copy.path })}{" "}
        {copy.sdkSizeMB > 0 ? `${t("agents.runtimes.computer.sdk", { size: size(copy.sdkSizeMB) })} ` : ""}
        {differs
          ? t("agents.runtimes.computer.differs", { tested: view.testedVersion ?? "" })
          : comparable && !copy.version
            ? t("agents.runtimes.computer.untested")
            : ""}
      </p>
      {error && <div className="error">{error}</div>}
    </div>
  );
}

/** Who GitHub Copilot is signed in as, and signing in with a device code (Symbio waits for the approval on GitHub). */
export function CopilotSignIn({ view, onChange }: { view: RuntimeView; onChange: () => void }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // While a sign-in waits for the human's approval on GitHub, watch for it to complete.
  useEffect(() => {
    if (!view.signIn) return;
    const timer = setInterval(onChange, 2000);
    return () => clearInterval(timer);
  }, [view.signIn?.userCode]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (action: () => Promise<RuntimeView>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      onChange();
    }
  };

  const running = view.state === "running";
  return (
    <div className="copilot-sign-in">
      <div className="row" style={{ gap: 10 }}>
        <div className="grow small">
          {!running ? (
            <span className="subtle">{t("agents.runtimes.startsWhenUsed")}</span>
          ) : view.login ? (
            <span className="copilot-login">
              <span className="dot busy" /> {t("agents.runtimes.signedInAs", { login: view.login })}
            </span>
          ) : (
            <span>{t("agents.runtimes.notSignedIn")}</span>
          )}
        </div>
        {!running ? (
          <button className="btn sm" onClick={() => run(api.checkCopilot)} disabled={busy}>
            {busy ? t("agents.runtimes.starting") : t("agents.runtimes.checkSignIn")}
          </button>
        ) : !view.login && !view.signIn ? (
          <button className="btn sm primary" onClick={() => run(api.copilotSignIn)} disabled={busy}>
            <LogIn size={13} />
            {busy ? t("agents.runtimes.starting") : t("agents.runtimes.signInGitHub")}
          </button>
        ) : null}
      </div>
      {view.signIn && (
        <div className="sign-in-code">
          <div className="small">{t("agents.runtimes.enterCode")}</div>
          <code className="device-code">{view.signIn.userCode}</code>
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <a className="btn sm primary" href={view.signIn.verificationUri} target="_blank" rel="noreferrer">
              <ExternalLink size={13} />
              {t("agents.runtimes.openGitHub")}
            </a>
            <button className="btn sm ghost" onClick={() => run(api.cancelCopilotSignIn)} disabled={busy}>
              {t("common.cancel")}
            </button>
            <span className="subtle small row" style={{ gap: 6 }}>
              <Loader2 size={13} className="spin" /> {t("agents.runtimes.waitingApproval")}
            </span>
          </div>
        </div>
      )}
      {(error || view.signInError) && <div className="error">{error ?? view.signInError}</div>}
    </div>
  );
}

/**
 * Who Claude Code is signed in as (a Claude account, an API key or a cloud provider it's set up
 * with), and signing in to a Claude account: Claude Code gives a page to open; the sign-in finishes
 * there, or the page shows a code to paste here.
 */
export function ClaudeSignIn({ view, onChange }: { view: RuntimeView; onChange: () => void }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [code, setCode] = useState("");
  // While the human signs in on the page, watch for it to complete.
  useEffect(() => {
    if (!view.signInPage) return;
    const timer = setInterval(onChange, 2000);
    return () => clearInterval(timer);
  }, [view.signInPage]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (action: () => Promise<RuntimeView>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      onChange();
    }
  };

  const running = view.state === "running";
  return (
    <div className="copilot-sign-in">
      <div className="row" style={{ gap: 10 }}>
        <div className="grow small">
          {!running ? (
            <span className="subtle">{t("agents.runtimes.startsWhenUsed")}</span>
          ) : view.login ? (
            <span className="copilot-login">
              <span className="dot busy" /> {t("agents.runtimes.claude.using", { login: view.login })}
            </span>
          ) : (
            <span>{t("agents.runtimes.claude.notSignedIn")}</span>
          )}
        </div>
        {!running ? (
          <button className="btn sm" onClick={() => run(api.checkClaude)} disabled={busy}>
            {busy ? t("agents.runtimes.starting") : t("agents.runtimes.checkSignIn")}
          </button>
        ) : !view.login && !view.signInPage ? (
          <button className="btn sm primary" onClick={() => run(api.claudeSignIn)} disabled={busy}>
            <LogIn size={13} />
            {busy ? t("agents.runtimes.starting") : t("agents.runtimes.claude.signIn")}
          </button>
        ) : null}
      </div>
      {running && !view.login && !view.signInPage && <p className="runtime-card-desc subtle">{t("agents.runtimes.claude.other")}</p>}
      {view.signInPage && (
        <div className="sign-in-code">
          <div className="small">{t("agents.runtimes.claude.openPage")}</div>
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <a className="btn sm primary" href={view.signInPage} target="_blank" rel="noreferrer">
              <ExternalLink size={13} />
              {t("agents.runtimes.claude.openClaude")}
            </a>
            <button className="btn sm ghost" onClick={() => run(api.cancelClaudeSignIn)} disabled={busy}>
              {t("common.cancel")}
            </button>
            <span className="subtle small row" style={{ gap: 6 }}>
              <Loader2 size={13} className="spin" /> {t("agents.runtimes.claude.waiting")}
            </span>
          </div>
          <form
            className="row"
            style={{ gap: 8, marginTop: 8 }}
            onSubmit={(e) => {
              e.preventDefault();
              if (code.trim()) void run(() => api.claudeSignInCode(code)).then(() => setCode(""));
            }}
          >
            <input className="grow" value={code} onChange={(e) => setCode(e.target.value)} placeholder={t("agents.runtimes.claude.codePlaceholder")} aria-label={t("agents.runtimes.claude.codePlaceholder")} />
            <button className="btn sm" type="submit" disabled={busy || !code.trim()}>
              {t("agents.runtimes.claude.sendCode")}
            </button>
          </form>
        </div>
      )}
      {(error || view.signInError) && <div className="error">{error ?? view.signInError}</div>}
    </div>
  );
}

/** Who Codex is signed in as, and signing in to ChatGPT with a device code (entered on OpenAI's page). */
export function CodexSignIn({ view, onChange }: { view: RuntimeView; onChange: () => void }) {
  const { t } = useI18n();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  // While the human enters the code, watch for the sign-in to complete.
  useEffect(() => {
    if (!view.signIn) return;
    const timer = setInterval(onChange, 2000);
    return () => clearInterval(timer);
  }, [view.signIn?.userCode]); // eslint-disable-line react-hooks/exhaustive-deps

  const run = async (action: () => Promise<RuntimeView>) => {
    setBusy(true);
    setError(null);
    try {
      await action();
    } catch (e) {
      setError((e as Error).message);
    } finally {
      setBusy(false);
      onChange();
    }
  };

  const running = view.state === "running";
  return (
    <div className="copilot-sign-in">
      <div className="row" style={{ gap: 10 }}>
        <div className="grow small">
          {!running ? (
            <span className="subtle">{t("agents.runtimes.startsWhenUsed")}</span>
          ) : view.login ? (
            <span className="copilot-login">
              <span className="dot busy" /> {t("agents.runtimes.signedInAs", { login: view.login })}
            </span>
          ) : (
            <span>{t("agents.runtimes.codex.notSignedIn")}</span>
          )}
        </div>
        {!running ? (
          <button className="btn sm" onClick={() => run(api.checkCodex)} disabled={busy}>
            {busy ? t("agents.runtimes.starting") : t("agents.runtimes.checkSignIn")}
          </button>
        ) : !view.login && !view.signIn ? (
          <button className="btn sm primary" onClick={() => run(api.codexSignIn)} disabled={busy}>
            <LogIn size={13} />
            {busy ? t("agents.runtimes.starting") : t("agents.runtimes.codex.signIn")}
          </button>
        ) : null}
      </div>
      {running && !view.login && !view.signIn && <p className="runtime-card-desc subtle">{t("agents.runtimes.codex.other")}</p>}
      {view.signIn && (
        <div className="sign-in-code">
          <div className="small">{t("agents.runtimes.codex.enterCode")}</div>
          <code className="device-code">{view.signIn.userCode}</code>
          <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
            <a className="btn sm primary" href={view.signIn.verificationUri} target="_blank" rel="noreferrer">
              <ExternalLink size={13} />
              {t("agents.runtimes.codex.openPage")}
            </a>
            <button className="btn sm ghost" onClick={() => run(api.cancelCodexSignIn)} disabled={busy}>
              {t("common.cancel")}
            </button>
            <span className="subtle small row" style={{ gap: 6 }}>
              <Loader2 size={13} className="spin" /> {t("agents.runtimes.claude.waiting")}
            </span>
          </div>
        </div>
      )}
      {(error || view.signInError) && <div className="error">{error ?? view.signInError}</div>}
    </div>
  );
}

export function RuntimeCards({ runtimes, onChange }: { runtimes: RuntimeView[]; onChange: () => void }) {
  return (
    <div className="runtime-cards">
      {runtimes.map((r) => (
        <RuntimeCard key={r.kind} view={r} onChange={onChange} />
      ))}
    </div>
  );
}

/** Settings section: the agent runtimes, installed or not. */
export function RuntimesSection() {
  const { t } = useI18n();
  const { runtimes, error, reload } = useRuntimes();
  return (
    <section className="section" id="runtimes">
      <div className="section-head">
        <div>
          <h2>{t("agents.runtimes.title")}</h2>
          <p>{t("agents.runtimes.intro")}</p>
        </div>
      </div>
      <div className="section-body">
        {runtimes && <RuntimeCards runtimes={runtimes} onChange={reload} />}
        {error && <div className="error">{error}</div>}
      </div>
    </section>
  );
}
