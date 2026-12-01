// Symbio can turn itself off when its last page is closed (#82): when the human turns off "Keep running
// in the background", which is on by default (agents working while the human is away is the point). Browsers
// can't ask anything as a tab closes, but the server knows when no page is connected: none on the
// event stream, and no long poll lately. After a grace period (a reload, a second tab, a blip in
// the network) Symbio turns off, unless agents are working (it waits for them and says so),
// scheduled work is set up, remote access is on, or it's kept running in the background (the default).
//
// A closed page is noticed when its connection closes (at worst at a failed keep-alive), so with
// the default grace period Symbio turns off about two minutes after its last window closes.
//
// It's only armed once a page has connected in this run: a Symbio started without a browser
// (scripts, `SYMBIO_NO_OPEN`) isn't turned off before anyone looked at it. SYMBIO_AUTOSTOP=off
// disables it (the tests).

/** The pages connected now: the event streams open, and when a long poll last came in. */
export class Pages {
  open = 0;
  lastPoll = 0;
  /** Whether any page connected since Symbio started. */
  seen = false;
  private listeners = new Set<() => void>();

  /** An event stream opened; the function closes it. */
  opened(): () => void {
    this.open++;
    this.touch();
    let closed = false;
    return () => {
      if (closed) return;
      closed = true;
      this.open = Math.max(0, this.open - 1);
    };
  }

  /** A long poll was answered (connections that can't hold a stream open); one waiting counts as opened(). */
  polled(now = Date.now()) {
    this.lastPoll = now;
    this.touch();
  }

  connected(now: number, pollGapMs: number) {
    return this.open > 0 || now - this.lastPoll < pollGapMs;
  }

  onSeen(fn: () => void) {
    this.listeners.add(fn);
  }

  private touch() {
    this.seen = true;
    for (const fn of this.listeners) fn();
  }
}

export const pages = new Pages();

export interface AutoStopHost {
  /** What's working (an agent, a question waiting), or null. */
  busy(): string | null;
  /** Whether a project has scheduled work coming (it needs Symbio on). */
  scheduled(): Promise<boolean>;
  remoteActive(): boolean;
  /** The human chose to keep Symbio running in the background (Settings → This computer). */
  keepRunning(): boolean;
  /** Tell the human it stays on, and why (once per closing). */
  tell(text: string): void;
  shutdown(): Promise<void>;
}

export interface AutoStopOptions {
  graceMs: number;
  tickMs: number;
  /** After a long poll is answered, its page asks again at once: none for this long means it's gone. */
  pollGapMs: number;
  now: () => number;
}

const DEFAULTS: AutoStopOptions = {
  graceMs: Number(process.env.SYMBIO_AUTOSTOP_GRACE_MS ?? 90_000),
  tickMs: Number(process.env.SYMBIO_AUTOSTOP_TICK_MS ?? 15_000),
  pollGapMs: 10_000,
  now: Date.now,
};

export class AutoStop {
  private timer: NodeJS.Timeout | null = null;
  private closedSince: number | null = null;
  private told = false;
  private stopping = false;
  private readonly opts: AutoStopOptions;

  constructor(
    private readonly host: AutoStopHost,
    private readonly tracker: Pages = pages,
    opts: Partial<AutoStopOptions> = {},
  ) {
    this.opts = { ...DEFAULTS, ...opts };
    // A page back: whatever was pending starts over.
    tracker.onSeen(() => {
      this.closedSince = null;
      this.told = false;
    });
  }

  static disabled() {
    return process.env.SYMBIO_AUTOSTOP === "off";
  }

  start() {
    if (AutoStop.disabled()) return;
    this.timer ??= setInterval(() => void this.tick().catch((err) => console.error("[autostop]", err.message)), this.opts.tickMs);
    this.timer.unref?.();
  }

  stop() {
    if (this.timer) clearInterval(this.timer);
    this.timer = null;
  }

  /** What happened on this check: "open", "waiting" (grace period), "kept" (and why), or "stopping". */
  async tick(): Promise<string> {
    const result = await this.check();
    if (process.env.SYMBIO_AUTOSTOP_DEBUG === "1") console.log(`[autostop] ${result} (streams ${this.tracker.open})`);
    return result;
  }

  private async check(): Promise<string> {
    const now = this.opts.now();
    if (this.stopping) return "stopping";
    if (!this.tracker.seen) return "not armed";
    if (this.tracker.connected(now, this.opts.pollGapMs)) {
      this.closedSince = null;
      this.told = false;
      return "open";
    }
    this.closedSince ??= now;
    if (now - this.closedSince < this.opts.graceMs) return "waiting";
    if (this.host.keepRunning()) return "kept: in the background";
    if (this.host.remoteActive()) return "kept: remote access is on";
    const working = this.host.busy();
    if (working) {
      if (!this.told) {
        this.told = true;
        this.host.tell(`Symbio's window was closed, but ${working}: it keeps running until the work is done, then turns off.`);
      }
      return `kept: ${working}`;
    }
    if (await this.host.scheduled()) {
      if (!this.told) {
        this.told = true;
        this.host.tell("Symbio's window was closed; it keeps running for the scheduled work in your projects. Turn it off with `sym stop`, or from Settings → This computer.");
      }
      return "kept: scheduled work";
    }
    this.stopping = true;
    console.log("No Symbio window has been open for a while and nothing is working: turning off (start it again with `sym` or its shortcut).");
    await this.host.shutdown();
    return "stopping";
  }
}
