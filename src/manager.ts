import { probeAllProviders } from "./probes/index.js";
import type { ProbeAllOptions } from "./probes/index.js";
import {
  computeEffectiveClaudeOrder,
  computeNextResetWakeupMs,
  decorateAccountsWithOrder,
  normalizeSlug,
  orderConfigDirsBySlugs,
  promotePolicy,
  readClaudeConfigDirs,
  reorderPolicy,
  slugFromConfigDir,
  unpinPolicy,
  updatePolicy,
} from "./rotation.js";
import { writeClaudeConfigDirs } from "./rotation.js";
import type { RotationReason } from "./rotation.js";
import { LifecycleStore, appendEvents, applyProbeResults, slugsFromResetEvents } from "./store.js";
import type { PersistedState } from "./store.js";
import type {
  AccountQuota,
  LifecycleEvent,
  ProviderKind,
  ProviderManagerSnapshot,
  RotationPolicy,
} from "./types.js";

/* ------------------------------------------------------------------ */
/* Public contracts                                                    */
/* ------------------------------------------------------------------ */

export type ProviderManagerErrorCode = "invalid_account" | "invalid_policy" | "internal";

export class ProviderManagerError extends Error {
  readonly code: ProviderManagerErrorCode;

  constructor(code: ProviderManagerErrorCode, message: string) {
    super(message);
    this.name = "ProviderManagerError";
    this.code = code;
  }
}

export function isProviderManagerError(err: unknown): err is ProviderManagerError {
  return (
    err instanceof ProviderManagerError ||
    (typeof err === "object" &&
      err !== null &&
      "name" in err &&
      err.name === "ProviderManagerError" &&
      "code" in err &&
      (err.code === "invalid_account" || err.code === "invalid_policy" || err.code === "internal"))
  );
}

/** Cancels a scheduled timer. */
export type CancelTimer = () => void;

export interface StateStore {
  load(): Promise<PersistedState>;
  save(state: PersistedState): Promise<void>;
}

export interface ProviderManagerDeps {
  readonly probeAll?: (options: ProbeAllOptions) => Promise<AccountQuota[]>;
  readonly readConfigDirs?: (configPath?: string) => Promise<string[]>;
  readonly writeConfigDirs?: (orderedDirs: readonly string[], configPath?: string) => Promise<boolean>;
  readonly store?: StateStore;
  readonly now?: () => number;
  readonly scheduleTimer?: (fn: () => void, delayMs: number) => CancelTimer;
}

export interface ProviderManagerOptions {
  readonly opencodeConfigPath?: string;
  readonly agyExecutable?: string;
  readonly codexHomes?: readonly string[];
  readonly statePath?: string;
  readonly defaultPolicy?: Partial<RotationPolicy>;
  readonly timeoutMs?: number;
  /** Max recent events included in snapshots (default 50). */
  readonly snapshotEventLimit?: number;
}

export type PolicyPatch = Partial<Omit<RotationPolicy, "claudeOrder">>;

export interface HistoryResult {
  readonly events: LifecycleEvent[];
  readonly total: number;
}

export type SnapshotListener = (snapshot: ProviderManagerSnapshot) => void;
export type OrderChangedListener = (orderedDirs: readonly string[]) => void | Promise<void>;

const MAX_TIMER_MS = 2_147_483_647;
const MIN_WAKEUP_MS = 1_000;
const DEFAULT_SNAPSHOT_EVENTS = 50;
const PROVIDERS: readonly ProviderKind[] = ["anthropic", "openai", "antigravity"];

function defaultScheduleTimer(fn: () => void, delayMs: number): CancelTimer {
  const handle = setTimeout(fn, Math.min(MAX_TIMER_MS, Math.max(0, delayMs)));
  handle.unref?.();
  return () => clearTimeout(handle);
}

function arraysEqual(a: readonly unknown[], b: readonly unknown[]): boolean {
  return a.length === b.length && a.every((v, i) => v === b[i]);
}

function errorText(err: unknown): string {
  return err instanceof Error ? err.message : String(err);
}

function isFiniteNumber(v: unknown): v is number {
  return typeof v === "number" && Number.isFinite(v);
}

/* ------------------------------------------------------------------ */
/* Manager                                                             */
/* ------------------------------------------------------------------ */

interface InFlightRefresh {
  readonly promise: Promise<ProviderManagerSnapshot>;
  readonly force: boolean;
  readonly provider: ProviderKind | undefined;
}

export class ProviderManager {
  readonly options: ProviderManagerOptions;

  private readonly probeAll: (options: ProbeAllOptions) => Promise<AccountQuota[]>;
  private readonly readConfigDirs: (configPath?: string) => Promise<string[]>;
  private readonly writeConfigDirs: (orderedDirs: readonly string[], configPath?: string) => Promise<boolean>;
  private readonly store: StateStore;
  private readonly now: () => number;
  private readonly scheduleTimer: (fn: () => void, delayMs: number) => CancelTimer;

  private state: PersistedState | null = null;
  private version = 0;
  private updatedAt = "";
  private polling = false;
  private disposed = false;
  private refCount = 0;
  private initPromise: Promise<void> | null = null;
  private inFlight: InFlightRefresh | null = null;
  private lastRefreshMs: number | null = null;

  private configDirs: string[] = [];
  private slugToDir = new Map<string, string>();
  /** Last configDir list known to be in opencode.json (read or successfully written). */
  private lastKnownFileDirs: string[] = [];
  private orderedDirs: string[] = [];

  private cancelPoll: CancelTimer | null = null;
  private cancelWakeup: CancelTimer | null = null;
  private pollIntervalMs = 0;
  private nextWakeup: { readonly at: number; readonly provider: ProviderKind } | null = null;

  private readonly subscribers = new Set<SnapshotListener>();
  private readonly orderListeners = new Set<OrderChangedListener>();
  private configChain: Promise<void> = Promise.resolve();

  constructor(options: ProviderManagerOptions = {}, deps: ProviderManagerDeps = {}) {
    this.options = options;
    this.probeAll = deps.probeAll ?? probeAllProviders;
    this.readConfigDirs = deps.readConfigDirs ?? readClaudeConfigDirs;
    this.writeConfigDirs = deps.writeConfigDirs ?? writeClaudeConfigDirs;
    this.store =
      deps.store ??
      new LifecycleStore({
        ...(options.statePath !== undefined ? { statePath: options.statePath } : {}),
        ...(options.defaultPolicy !== undefined ? { defaultPolicy: options.defaultPolicy } : {}),
      });
    this.now = deps.now ?? Date.now;
    this.scheduleTimer = deps.scheduleTimer ?? defaultScheduleTimer;
  }

  /* -------------------------- lifecycle --------------------------- */

  get references(): number {
    return this.refCount;
  }

  get isActive(): boolean {
    return !this.disposed && this.refCount > 0;
  }

  /** Increments the reference count; the first reference initializes the manager. */
  acquire(): Promise<void> {
    if (this.disposed) throw new ProviderManagerError("internal", "Provider manager has been disposed");
    this.refCount++;
    return this.initialize();
  }

  /** Decrements the reference count; the last release stops all timers. Returns true when disposed. */
  release(): boolean {
    if (this.refCount === 0) return this.disposed;
    this.refCount--;
    if (this.refCount === 0) this.dispose();
    return this.disposed;
  }

  /** Stops every timer and drops listeners. Safe to call repeatedly. */
  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    this.refCount = 0;
    this.polling = false;
    this.cancelPoll?.();
    this.cancelPoll = null;
    this.cancelWakeup?.();
    this.cancelWakeup = null;
    this.nextWakeup = null;
    this.subscribers.clear();
    this.orderListeners.clear();
  }

  /** Loads state, discovers Claude configDirs, starts timers and kicks off a background refresh. Idempotent. */
  initialize(): Promise<void> {
    if (!this.initPromise) this.initPromise = this.doInitialize();
    return this.initPromise;
  }

  /** Resolves once initialization has finished. */
  ready(): Promise<void> {
    return this.initialize();
  }

  private async doInitialize(): Promise<void> {
    const loaded = await this.store.load();
    await this.discoverConfigDirs();
    let state = loaded;

    const fresh = loaded.events.length === 0 && Object.keys(loaded.accounts).length === 0;
    const discovered = this.configDirs.map(slugFromConfigDir).filter((s) => s.length > 0);
    if (fresh && discovered.length > 0) {
      state = { ...state, policy: { ...state.policy, claudeOrder: [...new Set(discovered)] } };
    }
    this.state = state;

    const nowIso = this.nowIso();
    this.evaluateOrder(new Set(), nowIso, { recordEvent: true });
    this.bump(nowIso);

    if (this.disposed) return;
    if (this.refCount > 0) {
      this.polling = true;
      this.schedulePoll();
      this.scheduleResetWakeup();
    }
    // Initial probe runs in the background so plugin startup never blocks on network calls.
    void this.refresh().catch(() => undefined);
  }

  private async discoverConfigDirs(): Promise<void> {
    let dirs: string[] = [];
    try {
      dirs = await this.readConfigDirs(this.options.opencodeConfigPath);
    } catch {
      dirs = [];
    }
    this.setConfigDirs(dirs);
    this.lastKnownFileDirs = [...dirs];
  }

  private setConfigDirs(dirs: readonly string[]): void {
    this.configDirs = [...dirs];
    this.slugToDir = new Map();
    for (const dir of dirs) {
      const slug = slugFromConfigDir(dir);
      if (slug && !this.slugToDir.has(slug)) this.slugToDir.set(slug, dir);
    }
  }

  /**
   * Re-reads opencode.json (e.g. after `config.updated`). A configDir order that differs from what we
   * last read or wrote is treated as a manual reorder; new/removed accounts are reconciled.
   */
  async reloadConfig(): Promise<ProviderManagerSnapshot> {
    await this.initialize();
    await this.configChain;
    let dirs: string[];
    try {
      dirs = await this.readConfigDirs(this.options.opencodeConfigPath);
    } catch {
      return this.buildSnapshot();
    }
    if (arraysEqual(dirs, this.lastKnownFileDirs)) return this.buildSnapshot();

    const previousSlugs = [...this.slugToDir.keys()];
    this.setConfigDirs(dirs);
    this.lastKnownFileDirs = [...dirs];
    const nowIso = this.nowIso();
    const state = this.requireState();
    const slugs = [...this.slugToDir.keys()];
    const sameSet = slugs.length === previousSlugs.length && slugs.every((s) => previousSlugs.includes(s));

    if (sameSet && slugs.length > 0 && !arraysEqual(slugs, this.effectiveOrder())) {
      const mutation = reorderPolicy(state.policy, slugs, false, nowIso);
      this.state = {
        ...state,
        policy: mutation.policy,
        events: appendEvents(state.events, [
          { ...mutation.event, summary: `${mutation.event.summary} (opencode.json edited)` },
        ]),
      };
    }
    this.evaluateOrder(new Set(), nowIso, { recordEvent: false, forceSync: true });
    return this.commit(nowIso);
  }

  /* --------------------------- listeners -------------------------- */

  subscribe(listener: SnapshotListener): () => void {
    this.subscribers.add(listener);
    return () => {
      this.subscribers.delete(listener);
    };
  }

  /** Registers a hook fired after the Claude configDir order changes (e.g. to reload OpenCode providers). */
  onClaudeOrderChanged(listener: OrderChangedListener): () => void {
    this.orderListeners.add(listener);
    return () => {
      this.orderListeners.delete(listener);
    };
  }

  /** Effective configDir list in priority order (empty when no Claude configDirs are configured). */
  getOrderedConfigDirs(): readonly string[] {
    return [...this.orderedDirs];
  }

  knownClaudeSlugs(): string[] {
    if (this.slugToDir.size > 0) return [...this.slugToDir.keys()];
    const state = this.state;
    if (!state) return [];
    const out: string[] = [];
    for (const a of Object.values(state.accounts)) {
      const s = normalizeSlug(a.slug);
      if (a.provider === "anthropic" && s && !out.includes(s)) out.push(s);
    }
    return out;
  }

  /* --------------------------- queries ---------------------------- */

  async getSnapshot(opts: { refreshIfStale?: boolean } = {}): Promise<ProviderManagerSnapshot> {
    await this.initialize();
    if (opts.refreshIfStale) {
      if (this.inFlight) return this.inFlight.promise;
      const intervalMs = this.requireState().policy.pollIntervalSeconds * 1000;
      if (this.lastRefreshMs === null || this.now() - this.lastRefreshMs >= intervalMs) {
        return this.refresh();
      }
    }
    return this.buildSnapshot();
  }

  async getHistory(opts: { limit?: number; provider?: ProviderKind } = {}): Promise<HistoryResult> {
    await this.initialize();
    const all = this.requireState().events;
    const filtered = opts.provider ? all.filter((e) => e.provider === opts.provider) : [...all];
    const limit = isFiniteNumber(opts.limit) ? Math.max(1, Math.min(200, Math.floor(opts.limit))) : 50;
    return { events: filtered.slice(0, limit), total: filtered.length };
  }

  /* --------------------------- refresh ---------------------------- */

  refresh(opts: { provider?: ProviderKind; force?: boolean } = {}): Promise<ProviderManagerSnapshot> {
    const force = opts.force === true;
    const current = this.inFlight;
    if (current) {
      const covers =
        (current.provider === undefined || current.provider === opts.provider) && (current.force || !force);
      if (covers) return current.promise;
      return current.promise.catch(() => undefined).then(() => this.refresh(opts));
    }
    const promise = this.runRefresh(opts.provider, force).finally(() => {
      if (this.inFlight?.promise === promise) this.inFlight = null;
    });
    this.inFlight = { promise, force, provider: opts.provider };
    return promise;
  }

  private async runRefresh(provider: ProviderKind | undefined, force: boolean): Promise<ProviderManagerSnapshot> {
    await this.initialize();
    const before = this.requireState();
    const previousAccounts = new Map<string, AccountQuota>(Object.entries(before.accounts));
    const probed = await this.probeAll({
      claudeConfigDirs: this.configDirs,
      thresholds: {
        exhaust: before.policy.exhaustThresholdPercent,
        warning: before.policy.warningThresholdPercent,
      },
      previousAccounts,
      force,
      ...(provider !== undefined ? { provider } : {}),
      ...(this.options.opencodeConfigPath !== undefined
        ? { opencodeConfigPath: this.options.opencodeConfigPath }
        : {}),
      ...(this.options.agyExecutable !== undefined ? { agyExecutable: this.options.agyExecutable } : {}),
      ...(this.options.codexHomes !== undefined ? { codexHomes: this.options.codexHomes } : {}),
      ...(this.options.timeoutMs !== undefined ? { timeoutMs: this.options.timeoutMs } : {}),
    });

    const nowIso = this.nowIso();
    const { state, newEvents } = applyProbeResults(this.requireState(), probed, nowIso);
    this.state = state;
    this.lastRefreshMs = this.now();
    this.evaluateOrder(slugsFromResetEvents(newEvents), nowIso, { recordEvent: true });
    const snapshot = await this.commit(nowIso);
    this.scheduleResetWakeup();
    return snapshot;
  }

  /* --------------------------- mutations -------------------------- */

  async reorder(order: readonly string[], clearPin = false): Promise<ProviderManagerSnapshot> {
    await this.initialize();
    const slugs = this.validateSlugs(order);
    if (slugs.length === 0) throw new ProviderManagerError("invalid_account", "Order must list at least one account");
    const state = this.requireState();
    const nowIso = this.nowIso();
    const mutation = reorderPolicy(state.policy, slugs, clearPin, nowIso);
    this.state = { ...state, policy: mutation.policy, events: appendEvents(state.events, [mutation.event]) };
    this.evaluateOrder(new Set(), nowIso, { recordEvent: false });
    return this.commit(nowIso);
  }

  async promote(account: string, pin = false): Promise<ProviderManagerSnapshot> {
    await this.initialize();
    const [slug] = this.validateSlugs([account]);
    if (slug === undefined) throw new ProviderManagerError("invalid_account", "Account is required");
    const state = this.requireState();
    const nowIso = this.nowIso();
    const mutation = promotePolicy(state.policy, slug, pin, nowIso);
    this.state = { ...state, policy: mutation.policy, events: appendEvents(state.events, [mutation.event]) };
    this.evaluateOrder(new Set(), nowIso, { recordEvent: false });
    return this.commit(nowIso);
  }

  async unpin(): Promise<ProviderManagerSnapshot> {
    await this.initialize();
    const state = this.requireState();
    if (state.policy.pinnedClaudeAccount === null) return this.buildSnapshot();
    const nowIso = this.nowIso();
    const mutation = unpinPolicy(state.policy, nowIso);
    this.state = { ...state, policy: mutation.policy, events: appendEvents(state.events, [mutation.event]) };
    this.evaluateOrder(new Set(), nowIso, { recordEvent: false });
    return this.commit(nowIso);
  }

  async setPolicy(patch: PolicyPatch): Promise<ProviderManagerSnapshot> {
    await this.initialize();
    const clean = this.validatePolicyPatch(patch);
    const state = this.requireState();
    const nowIso = this.nowIso();
    const mutation = updatePolicy(state.policy, clean, nowIso);
    const changed = Object.keys(mutation.event.details ?? {}).length > 0;
    if (!changed) return this.buildSnapshot();
    const previousInterval = state.policy.pollIntervalSeconds;
    this.state = { ...state, policy: mutation.policy, events: appendEvents(state.events, [mutation.event]) };
    this.evaluateOrder(new Set(), nowIso, { recordEvent: true });
    const snapshot = await this.commit(nowIso);
    if (mutation.policy.pollIntervalSeconds !== previousInterval) this.schedulePoll();
    this.scheduleResetWakeup();
    return snapshot;
  }

  private validateSlugs(input: readonly string[]): string[] {
    const known = this.knownClaudeSlugs();
    const out: string[] = [];
    const unknown: string[] = [];
    for (const raw of input) {
      if (typeof raw !== "string") continue;
      const s = normalizeSlug(raw);
      if (!s) continue;
      if (!known.includes(s)) unknown.push(raw);
      else if (!out.includes(s)) out.push(s);
    }
    if (unknown.length > 0) {
      throw new ProviderManagerError(
        "invalid_account",
        `Unknown Claude account${unknown.length > 1 ? "s" : ""}: ${unknown.join(", ")}. Known accounts: ${
          known.length ? known.join(", ") : "(none)"
        }`,
      );
    }
    return out;
  }

  private validatePolicyPatch(patch: PolicyPatch): PolicyPatch {
    const fail = (msg: string): never => {
      throw new ProviderManagerError("invalid_policy", msg);
    };
    const out: { -readonly [K in keyof PolicyPatch]: PolicyPatch[K] } = {};
    if (patch.autoRotate !== undefined) {
      if (typeof patch.autoRotate !== "boolean") fail("autoRotate must be a boolean");
      out.autoRotate = patch.autoRotate;
    }
    if (patch.autoReturnOnReset !== undefined) {
      if (typeof patch.autoReturnOnReset !== "boolean") fail("autoReturnOnReset must be a boolean");
      out.autoReturnOnReset = patch.autoReturnOnReset;
    }
    const current = this.requireState().policy;
    if (patch.exhaustThresholdPercent !== undefined) {
      const v = patch.exhaustThresholdPercent;
      if (!isFiniteNumber(v) || v < 1 || v > 100) fail("exhaustThresholdPercent must be between 1 and 100");
      out.exhaustThresholdPercent = v;
    }
    if (patch.warningThresholdPercent !== undefined) {
      const v = patch.warningThresholdPercent;
      if (!isFiniteNumber(v) || v < 1 || v > 100) fail("warningThresholdPercent must be between 1 and 100");
      out.warningThresholdPercent = v;
    }
    const exhaust = out.exhaustThresholdPercent ?? current.exhaustThresholdPercent;
    const warning = out.warningThresholdPercent ?? current.warningThresholdPercent;
    if (warning > exhaust) {
      fail(`warningThresholdPercent (${warning}) must not exceed exhaustThresholdPercent (${exhaust})`);
    }
    if (patch.pollIntervalSeconds !== undefined) {
      const v = patch.pollIntervalSeconds;
      if (!isFiniteNumber(v) || v < 30 || v > 86_400) fail("pollIntervalSeconds must be between 30 and 86400");
      out.pollIntervalSeconds = v;
    }
    if (patch.pinnedClaudeAccount !== undefined) {
      const pin = patch.pinnedClaudeAccount;
      if (pin === null || (typeof pin === "string" && pin.trim() === "")) {
        out.pinnedClaudeAccount = null;
      } else if (typeof pin !== "string") {
        fail("pinnedClaudeAccount must be a string or null");
      } else {
        const s = normalizeSlug(pin);
        const known = this.knownClaudeSlugs();
        if (!known.includes(s)) {
          fail(`Unknown Claude account: ${pin}. Known accounts: ${known.length ? known.join(", ") : "(none)"}`);
        }
        out.pinnedClaudeAccount = s;
      }
    }
    return out;
  }

  /* ------------------------ order evaluation ---------------------- */

  private effectiveOrder(): readonly string[] {
    return this.state?.effectiveClaudeOrder ?? [];
  }

  /**
   * Recomputes the effective Claude order. When it changes, records a rotation event (if requested and
   * the reason is meaningful), updates ordered configDirs and queues an opencode.json sync.
   */
  private evaluateOrder(
    justReset: ReadonlySet<string>,
    nowIso: string,
    opts: { recordEvent: boolean; forceSync?: boolean },
  ): void {
    const state = this.requireState();
    const available = this.knownClaudeSlugs();
    if (available.length === 0) {
      this.orderedDirs = [];
      return;
    }
    const result = computeEffectiveClaudeOrder({
      policy: state.policy,
      accounts: Object.values(state.accounts),
      availableSlugs: available,
      previousEffectiveOrder: state.effectiveClaudeOrder,
      justResetSlugs: justReset,
    });
    const nextDirs = orderConfigDirsBySlugs(this.configDirs, result.effectiveOrder);
    const dirsChanged = !arraysEqual(nextDirs, this.orderedDirs);
    this.orderedDirs = nextDirs;

    if (result.changed) {
      const events =
        opts.recordEvent && result.reason !== "none"
          ? [this.rotationEvent(result.reason, result.activeAccount, state.effectiveClaudeOrder, result, nowIso)]
          : [];
      this.state = {
        ...state,
        effectiveClaudeOrder: result.effectiveOrder,
        events: events.length ? appendEvents(state.events, events) : state.events,
      };
    }
    if ((result.changed || dirsChanged || opts.forceSync) && nextDirs.length > 0) {
      if (!arraysEqual(nextDirs, this.lastKnownFileDirs) || dirsChanged) this.queueConfigSync();
    }
  }

  private rotationEvent(
    reason: Exclude<RotationReason, "none">,
    active: string | null,
    previous: readonly string[],
    result: { effectiveOrder: readonly string[]; summary?: string },
    nowIso: string,
  ): LifecycleEvent {
    return {
      id: `${reason}:${nowIso}:${active ?? "none"}`,
      timestamp: nowIso,
      kind: reason,
      provider: "anthropic",
      ...(active ? { accountSlug: active, accountId: `anthropic:${active}` } : {}),
      summary: result.summary ?? `Claude order changed to ${result.effectiveOrder.join(" → ")}`,
      details: {
        from: previous[0] ?? null,
        to: active,
        order: result.effectiveOrder.join(","),
      },
    };
  }

  /** Serially writes the latest ordered configDirs to opencode.json (best-effort) and notifies hooks. */
  private queueConfigSync(): void {
    this.configChain = this.configChain.then(async () => {
      const dirs = [...this.orderedDirs];
      if (dirs.length === 0) return;
      if (!arraysEqual(dirs, this.lastKnownFileDirs)) {
        try {
          await this.writeConfigDirs(dirs, this.options.opencodeConfigPath);
          this.lastKnownFileDirs = [...dirs];
        } catch {
          // Config not writable: the live provider transform still applies the order in-process.
        }
      }
      for (const listener of [...this.orderListeners]) {
        try {
          await listener(dirs);
        } catch {
          // Listener failures must never break rotation.
        }
      }
    });
  }

  /** Waits for pending opencode.json writes and order hooks. */
  flushConfigSync(): Promise<void> {
    return this.configChain;
  }

  /* --------------------------- commit ----------------------------- */

  private async commit(nowIso: string): Promise<ProviderManagerSnapshot> {
    this.bump(nowIso);
    const state = this.requireState();
    try {
      await this.store.save(state);
    } catch {
      // Persistence is best-effort; in-memory state stays authoritative.
    }
    await this.configChain;
    const snapshot = this.buildSnapshot();
    this.emit(snapshot);
    return snapshot;
  }

  private bump(nowIso: string): void {
    this.version++;
    this.updatedAt = nowIso;
  }

  private emit(snapshot: ProviderManagerSnapshot): void {
    for (const listener of [...this.subscribers]) {
      try {
        listener(snapshot);
      } catch {
        // Ignore subscriber failures.
      }
    }
  }

  buildSnapshot(): ProviderManagerSnapshot {
    const state = this.requireState();
    const known = new Set(this.slugToDir.keys());
    const accounts = Object.values(state.accounts).filter(
      (a) => a.provider !== "anthropic" || known.size === 0 || known.has(normalizeSlug(a.slug)),
    );
    const decorated = decorateAccountsWithOrder(accounts, state.policy, state.effectiveClaudeOrder).map((a) => {
      if (a.provider !== "anthropic" || a.configDir) return a;
      const dir = this.slugToDir.get(normalizeSlug(a.slug));
      return dir ? { ...a, configDir: dir } : a;
    });
    const nowMs = this.now();
    let next = Number.POSITIVE_INFINITY;
    for (const a of decorated) {
      for (const w of a.windows) {
        const t = w.resetsAt ? Date.parse(w.resetsAt) : Number.NaN;
        if (!Number.isNaN(t) && t > nowMs && t < next) next = t;
      }
    }
    const limit = this.options.snapshotEventLimit ?? DEFAULT_SNAPSHOT_EVENTS;
    return {
      version: this.version,
      updatedAt: this.updatedAt || this.nowIso(),
      polling: this.polling,
      accounts: decorated,
      effectiveClaudeOrder: [...state.effectiveClaudeOrder],
      activeClaudeAccount: state.effectiveClaudeOrder[0] ?? null,
      policy: { ...state.policy, claudeOrder: [...state.policy.claudeOrder] },
      nextResetAt: Number.isFinite(next) ? new Date(next).toISOString() : null,
      recentEvents: state.events.slice(0, limit),
    };
  }

  /* --------------------------- timers ----------------------------- */

  private schedulePoll(): void {
    if (this.disposed || this.refCount === 0) return;
    this.cancelPoll?.();
    const ms = this.requireState().policy.pollIntervalSeconds * 1000;
    this.pollIntervalMs = ms;
    this.cancelPoll = this.scheduleTimer(() => {
      this.cancelPoll = null;
      if (this.disposed) return;
      void this.refresh()
        .catch(() => undefined)
        .finally(() => this.schedulePoll());
    }, ms);
  }

  private scheduleResetWakeup(): void {
    if (this.disposed || this.refCount === 0) return;
    const state = this.requireState();
    const nowMs = this.now();
    const accounts = Object.values(state.accounts);
    let best: { delay: number; provider: ProviderKind } | null = null;
    for (const provider of PROVIDERS) {
      const delay = computeNextResetWakeupMs(
        accounts.filter((a) => a.provider === provider),
        nowMs,
        state.policy.exhaustThresholdPercent,
      );
      if (delay !== null && (best === null || delay < best.delay)) best = { delay, provider };
    }
    const at = best ? nowMs + best.delay : null;
    if (best && this.nextWakeup && this.nextWakeup.at === at && this.nextWakeup.provider === best.provider) return;
    this.cancelWakeup?.();
    this.cancelWakeup = null;
    this.nextWakeup = null;
    if (!best || at === null) return;
    const provider = best.provider;
    this.nextWakeup = { at, provider };
    this.cancelWakeup = this.scheduleTimer(() => {
      this.cancelWakeup = null;
      this.nextWakeup = null;
      if (this.disposed) return;
      void this.refresh({ provider, force: true }).catch(() => {
        this.scheduleResetWakeup();
      });
    }, Math.max(MIN_WAKEUP_MS, best.delay));
  }

  /** Diagnostics for tests: currently scheduled timers. */
  timerState(): { polling: boolean; pollIntervalMs: number | null; nextWakeup: { at: string; provider: ProviderKind } | null } {
    return {
      polling: this.polling,
      pollIntervalMs: this.cancelPoll ? this.pollIntervalMs : null,
      nextWakeup: this.nextWakeup
        ? { at: new Date(this.nextWakeup.at).toISOString(), provider: this.nextWakeup.provider }
        : null,
    };
  }

  /* --------------------------- helpers ---------------------------- */

  private nowIso(): string {
    return new Date(this.now()).toISOString();
  }

  private requireState(): PersistedState {
    if (!this.state) throw new ProviderManagerError("internal", "Provider manager is not initialized");
    return this.state;
  }
}

/* ------------------------------------------------------------------ */
/* Process-wide singleton                                              */
/* ------------------------------------------------------------------ */

const SINGLETON_KEY = Symbol.for("opencode-provider-manager/manager-singleton/v1");

interface SharedManagerSlot {
  manager: ProviderManager;
}

function isSlot(v: unknown): v is SharedManagerSlot {
  return (
    typeof v === "object" &&
    v !== null &&
    "manager" in v &&
    typeof v.manager === "object" &&
    v.manager !== null &&
    "acquire" in v.manager &&
    typeof v.manager.acquire === "function"
  );
}

function readSlot(): SharedManagerSlot | null {
  const v: unknown = Reflect.get(globalThis, SINGLETON_KEY);
  return isSlot(v) ? v : null;
}

/** The shared manager currently registered for this process, if any. */
export function getSharedManager(): ProviderManager | null {
  const slot = readSlot();
  return slot && slot.manager.isActive ? slot.manager : null;
}

/**
 * Acquires the one process-wide manager (creating it on first use). Every workspace location that loads
 * the plugin shares the same poller, reset timer and state file; options from the first caller win.
 */
export function acquireSharedManager(
  options: ProviderManagerOptions = {},
  deps: ProviderManagerDeps = {},
): { manager: ProviderManager; ready: Promise<void> } {
  let slot = readSlot();
  if (!slot || !slot.manager.isActive) {
    slot = { manager: new ProviderManager(options, deps) };
    Reflect.set(globalThis, SINGLETON_KEY, slot);
  }
  const manager = slot.manager;
  const ready = manager.acquire();
  return { manager, ready };
}

/** Releases one reference; when the last location releases, timers stop and the singleton is cleared. */
export function releaseSharedManager(manager: ProviderManager): boolean {
  const disposed = manager.release();
  if (disposed) {
    const slot = readSlot();
    if (slot && slot.manager === manager) Reflect.deleteProperty(globalThis, SINGLETON_KEY);
  }
  return disposed;
}