import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type {
  AccountLifecycleState,
  AccountQuota,
  LifecycleEvent,
  LifecycleEventKind,
  RotationPolicy,
  UsageWindow,
} from "./types.js";

export const STATE_VERSION = 1;
export const MAX_EVENTS = 200;

/** Minimum drop (percentage points) for an exhausted window to count as reset without other evidence. */
const EXHAUSTED_RESET_DROP = 5;
/** Minimum drop for a high-usage window past its reset time to count as reset. */
const PAST_RESET_DROP = 20;
const PAST_RESET_MIN_USED = 25;
/** Hysteresis below the warning threshold before a warning window counts as healthy again. */
const WARNING_HYSTERESIS = 5;

/** Kept in sync with DEFAULT_ROTATION_POLICY in types.ts (duplicated so this module only has type imports). */
const BASE_POLICY: RotationPolicy = {
  claudeOrder: ["centeva", "kraken", "rynfar"],
  autoRotate: true,
  autoReturnOnReset: true,
  exhaustThresholdPercent: 100,
  warningThresholdPercent: 80,
  pollIntervalSeconds: 120,
  pinnedClaudeAccount: null,
};

export type WindowTrackState = "healthy" | "warning" | "exhausted";

export interface TrackedWindowState {
  readonly state: WindowTrackState;
  readonly usedPercent: number;
  readonly resetsAt?: string;
  readonly exhaustedAt?: string;
}

export interface PersistedState {
  readonly version: number;
  readonly policy: RotationPolicy;
  /** Last known accounts by ID so restarts keep last-good windows until first probe finishes. */
  readonly accounts: Record<string, AccountQuota>;
  /** Tracked window states by `${accountId}:${windowId}` to detect transitions accurately. */
  readonly windowStates: Record<string, TrackedWindowState>;
  /** Recent lifecycle events, newest first, capped at 200. */
  readonly events: readonly LifecycleEvent[];
  /** Effective Claude slug order last applied. */
  readonly effectiveClaudeOrder: readonly string[];
}

export interface LifecycleStoreOptions {
  readonly statePath?: string;
  readonly defaultPolicy?: Partial<RotationPolicy>;
}

export interface TransitionResult {
  readonly windowStates: PersistedState["windowStates"];
  readonly newEvents: LifecycleEvent[];
}

export function defaultStatePath(): string {
  return path.join(os.homedir(), ".local", "share", "opencode", "provider-manager", "state.json");
}

export function windowStateKey(accountId: string, windowId: string): string {
  return `${accountId}:${windowId}`;
}

/* ------------------------------------------------------------------ */
/* Sanitizers (defensive against hand-edited / corrupt state files)    */
/* ------------------------------------------------------------------ */

type JsonObject = Record<string, unknown>;

function isObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function num(v: unknown, fallback: number, min: number, max: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
}

function slugList(v: unknown): string[] | null {
  if (!Array.isArray(v)) return null;
  const out: string[] = [];
  for (const s of v) {
    if (typeof s !== "string") continue;
    const n = s.trim().toLowerCase();
    if (n && !out.includes(n)) out.push(n);
  }
  return out;
}

function mergePolicy(base: RotationPolicy, raw: unknown): RotationPolicy {
  const r = isObject(raw) ? raw : {};
  const exhaust = num(r["exhaustThresholdPercent"], base.exhaustThresholdPercent, 1, 100);
  const pinned = r["pinnedClaudeAccount"];
  return {
    claudeOrder: slugList(r["claudeOrder"]) ?? [...base.claudeOrder],
    autoRotate: typeof r["autoRotate"] === "boolean" ? r["autoRotate"] : base.autoRotate,
    autoReturnOnReset:
      typeof r["autoReturnOnReset"] === "boolean" ? r["autoReturnOnReset"] : base.autoReturnOnReset,
    exhaustThresholdPercent: exhaust,
    warningThresholdPercent: num(
      r["warningThresholdPercent"],
      Math.min(base.warningThresholdPercent, exhaust),
      1,
      exhaust,
    ),
    pollIntervalSeconds: Math.round(num(r["pollIntervalSeconds"], base.pollIntervalSeconds, 30, 86_400)),
    pinnedClaudeAccount:
      typeof pinned === "string" && pinned.trim()
        ? pinned.trim().toLowerCase()
        : pinned === null
          ? null
          : base.pinnedClaudeAccount,
  };
}

const TRACK_STATES: readonly WindowTrackState[] = ["healthy", "warning", "exhausted"];

function isTrackState(v: unknown): v is WindowTrackState {
  return typeof v === "string" && (TRACK_STATES as readonly string[]).includes(v);
}

function sanitizeWindowStates(raw: unknown): Record<string, TrackedWindowState> {
  const out: Record<string, TrackedWindowState> = {};
  if (!isObject(raw)) return out;
  for (const [key, v] of Object.entries(raw)) {
    if (!isObject(v) || !isTrackState(v["state"])) continue;
    const resetsAt = v["resetsAt"];
    const exhaustedAt = v["exhaustedAt"];
    out[key] = {
      state: v["state"],
      usedPercent: num(v["usedPercent"], 0, 0, 100),
      ...(typeof resetsAt === "string" ? { resetsAt } : {}),
      ...(typeof exhaustedAt === "string" ? { exhaustedAt } : {}),
    };
  }
  return out;
}

function looksLikeAccount(v: unknown): v is AccountQuota {
  return (
    isObject(v) &&
    typeof v["id"] === "string" &&
    typeof v["slug"] === "string" &&
    (v["provider"] === "anthropic" || v["provider"] === "openai" || v["provider"] === "antigravity") &&
    typeof v["status"] === "string" &&
    Array.isArray(v["windows"])
  );
}

function looksLikeEvent(v: unknown): v is LifecycleEvent {
  return (
    isObject(v) &&
    typeof v["id"] === "string" &&
    typeof v["timestamp"] === "string" &&
    typeof v["kind"] === "string" &&
    typeof v["summary"] === "string"
  );
}

/* ------------------------------------------------------------------ */
/* Transition detection (pure)                                         */
/* ------------------------------------------------------------------ */

function displayName(account: AccountQuota): string {
  const base = account.label?.trim() || account.slug;
  return base.charAt(0).toUpperCase() + base.slice(1);
}

function windowName(window: UsageWindow): string {
  const label = window.label?.trim() || window.id;
  return window.group ? `${window.group} ${label}` : label;
}

function classify(window: UsageWindow, policy: RotationPolicy): WindowTrackState {
  if (window.exhausted || window.usedPercent >= policy.exhaustThresholdPercent) return "exhausted";
  if (window.usedPercent >= policy.warningThresholdPercent) return "warning";
  return "healthy";
}

function parseMs(iso: string | undefined): number {
  return iso ? Date.parse(iso) : Number.NaN;
}

function makeEvent(
  kind: LifecycleEventKind,
  account: AccountQuota,
  nowIso: string,
  summary: string,
  window?: UsageWindow,
  details?: Record<string, string | number | boolean | null>,
): LifecycleEvent {
  return {
    id: `${kind}:${account.id}${window ? `:${window.id}` : ""}:${nowIso}`,
    timestamp: nowIso,
    kind,
    provider: account.provider,
    accountId: account.id,
    accountSlug: account.slug,
    ...(window ? { windowId: window.id } : {}),
    summary,
    ...(details ? { details } : {}),
  };
}

function isResetTransition(
  prev: TrackedWindowState,
  window: UsageWindow,
  nextState: WindowTrackState,
  nowMs: number,
): boolean {
  const used = window.usedPercent;
  const prevResetMs = parseMs(prev.resetsAt);
  const nextResetMs = parseMs(window.resetsAt);
  if (prev.state === "exhausted" && nextState !== "exhausted") {
    const dropped = used < prev.usedPercent - EXHAUSTED_RESET_DROP;
    const advanced = !Number.isNaN(prevResetMs) && !Number.isNaN(nextResetMs) && nextResetMs > prevResetMs;
    const elapsed = !Number.isNaN(prevResetMs) && nowMs >= prevResetMs;
    if (dropped || advanced || elapsed) return true;
  }
  if (
    !Number.isNaN(prevResetMs) &&
    prevResetMs <= nowMs &&
    prev.usedPercent >= PAST_RESET_MIN_USED &&
    used < prev.usedPercent - PAST_RESET_DROP &&
    nextState !== "exhausted"
  ) {
    return true;
  }
  return false;
}

/**
 * Pure, deterministic lifecycle transition detector. Compares the previously tracked window states and
 * account statuses against freshly probed accounts and emits only genuine transitions (no duplicates for
 * unchanged probes). Window states of accounts not present in `nextAccounts` are carried over untouched.
 */
export function recordLifecycleTransitions(
  previous: PersistedState,
  nextAccounts: readonly AccountQuota[],
  nowIso: string,
  policy: RotationPolicy,
): TransitionResult {
  const nowMs = Date.parse(nowIso);
  const windowStates: Record<string, TrackedWindowState> = { ...previous.windowStates };
  const newEvents: LifecycleEvent[] = [];

  for (const account of nextAccounts) {
    const prevAccount = previous.accounts[account.id];
    const prevStatus: AccountLifecycleState | undefined = prevAccount?.status;
    const name = displayName(account);

    if (account.status === "unavailable") {
      if (prevStatus !== "unavailable" && account.error) {
        newEvents.push(
          makeEvent("probe_failed", account, nowIso, `${name} usage probe failed: ${account.error}`),
        );
      }
      // Windows on an unavailable account are last-good or empty; don't infer transitions from them.
      continue;
    }
    if (prevStatus === "unavailable") {
      newEvents.push(makeEvent("probe_recovered", account, nowIso, `${name} usage probe recovered`));
    }

    for (const window of account.windows) {
      const key = windowStateKey(account.id, window.id);
      const prev = windowStates[key];
      const nextState = classify(window, policy);
      const used = Math.round(window.usedPercent);
      const label = `${name} ${windowName(window)}`;
      const base = {
        usedPercent: window.usedPercent,
        ...(window.resetsAt ? { resetsAt: window.resetsAt } : {}),
      };

      if (!prev) {
        windowStates[key] = {
          state: nextState,
          ...base,
          ...(nextState === "exhausted" ? { exhaustedAt: nowIso } : {}),
        };
        if (nextState === "exhausted") {
          newEvents.push(
            makeEvent("window_exhausted", account, nowIso, `${label} exhausted (${used}%)`, window, {
              usedPercent: window.usedPercent,
              resetsAt: window.resetsAt ?? null,
            }),
          );
        }
        continue;
      }

      if (isResetTransition(prev, window, nextState, nowMs)) {
        windowStates[key] = { state: nextState, ...base };
        newEvents.push(
          makeEvent("window_reset", account, nowIso, `${label} reset (now ${used}%)`, window, {
            previousUsedPercent: prev.usedPercent,
            usedPercent: window.usedPercent,
            wasExhausted: prev.state === "exhausted",
          }),
        );
        if (nextState === "warning" && prev.state !== "warning") {
          newEvents.push(
            makeEvent("window_warning", account, nowIso, `${label} at ${used}%`, window, {
              usedPercent: window.usedPercent,
            }),
          );
        }
        continue;
      }

      if (prev.state === "exhausted") {
        if (nextState === "exhausted") {
          windowStates[key] = { ...base, state: "exhausted", exhaustedAt: prev.exhaustedAt ?? nowIso };
        } else {
          // Small dip without reset evidence: stay exhausted (anti-flap) and keep the reference point.
          windowStates[key] = prev;
        }
        continue;
      }

      if (nextState === "exhausted") {
        windowStates[key] = { state: "exhausted", ...base, exhaustedAt: nowIso };
        newEvents.push(
          makeEvent("window_exhausted", account, nowIso, `${label} exhausted (${used}%)`, window, {
            usedPercent: window.usedPercent,
            resetsAt: window.resetsAt ?? null,
          }),
        );
        continue;
      }

      if (nextState === "warning") {
        windowStates[key] = { state: "warning", ...base };
        if (prev.state === "healthy") {
          newEvents.push(
            makeEvent("window_warning", account, nowIso, `${label} at ${used}%`, window, {
              usedPercent: window.usedPercent,
            }),
          );
        }
        continue;
      }

      // nextState === "healthy"
      const holdWarning =
        prev.state === "warning" &&
        window.usedPercent >= policy.warningThresholdPercent - WARNING_HYSTERESIS;
      windowStates[key] = { state: holdWarning ? "warning" : "healthy", ...base };
    }
  }

  return { windowStates, newEvents };
}

/** Merges new events (newest first) in front of existing ones, de-duplicated by id, capped at MAX_EVENTS. */
export function appendEvents(
  existing: readonly LifecycleEvent[],
  newEvents: readonly LifecycleEvent[],
): LifecycleEvent[] {
  const ordered = [...newEvents].reverse().concat(existing);
  const seen = new Set<string>();
  const out: LifecycleEvent[] = [];
  for (const e of ordered) {
    if (seen.has(e.id)) continue;
    seen.add(e.id);
    out.push(e);
    if (out.length >= MAX_EVENTS) break;
  }
  return out;
}

/** Slugs of accounts whose exhausted windows just reset (feed into computeEffectiveClaudeOrder). */
export function slugsFromResetEvents(events: readonly LifecycleEvent[]): Set<string> {
  const out = new Set<string>();
  for (const e of events) {
    if (e.kind === "window_reset" && e.accountSlug && e.details?.["wasExhausted"] === true) {
      out.add(e.accountSlug.toLowerCase());
    }
  }
  return out;
}

/**
 * Applies a probe batch: detects transitions with the state's own policy, merges accounts, and appends events.
 * Returns the new state plus the events produced by this batch.
 */
export function applyProbeResults(
  previous: PersistedState,
  nextAccounts: readonly AccountQuota[],
  nowIso: string,
): { state: PersistedState; newEvents: LifecycleEvent[] } {
  const { windowStates, newEvents } = recordLifecycleTransitions(
    previous,
    nextAccounts,
    nowIso,
    previous.policy,
  );
  const accounts: Record<string, AccountQuota> = { ...previous.accounts };
  for (const a of nextAccounts) accounts[a.id] = a;
  return {
    state: {
      ...previous,
      accounts,
      windowStates,
      events: appendEvents(previous.events, newEvents),
    },
    newEvents,
  };
}

/* ------------------------------------------------------------------ */
/* Durable store                                                       */
/* ------------------------------------------------------------------ */

export class LifecycleStore {
  readonly statePath: string;
  private readonly basePolicy: RotationPolicy;
  private writeChain: Promise<void> = Promise.resolve();

  constructor(options: LifecycleStoreOptions = {}) {
    this.statePath = options.statePath ?? defaultStatePath();
    this.basePolicy = mergePolicy(BASE_POLICY, options.defaultPolicy ?? {});
  }

  defaults(): PersistedState {
    return {
      version: STATE_VERSION,
      policy: { ...this.basePolicy, claudeOrder: [...this.basePolicy.claudeOrder] },
      accounts: {},
      windowStates: {},
      events: [],
      effectiveClaudeOrder: [],
    };
  }

  /** Loads persisted state; returns clean defaults when the file is missing or corrupt. */
  async load(): Promise<PersistedState> {
    let raw: string;
    try {
      raw = await fs.readFile(this.statePath, "utf8");
    } catch {
      return this.defaults();
    }
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      return this.defaults();
    }
    if (!isObject(parsed)) return this.defaults();

    const accounts: Record<string, AccountQuota> = {};
    const rawAccounts = parsed["accounts"];
    if (isObject(rawAccounts)) {
      for (const [id, a] of Object.entries(rawAccounts)) {
        if (looksLikeAccount(a) && a.id === id) accounts[id] = a;
      }
    }
    const rawEvents = parsed["events"];
    const events = Array.isArray(rawEvents) ? rawEvents.filter(looksLikeEvent).slice(0, MAX_EVENTS) : [];

    return {
      version: STATE_VERSION,
      policy: mergePolicy(this.basePolicy, parsed["policy"]),
      accounts,
      windowStates: sanitizeWindowStates(parsed["windowStates"]),
      events,
      effectiveClaudeOrder: slugList(parsed["effectiveClaudeOrder"]) ?? [],
    };
  }

  /** Atomically persists state (0o600 temp file + rename). Concurrent saves are serialized. */
  save(state: PersistedState): Promise<void> {
    const payload =
      JSON.stringify(
        { ...state, version: STATE_VERSION, events: state.events.slice(0, MAX_EVENTS) },
        null,
        2,
      ) + "\n";
    const run = this.writeChain.then(() => this.writeAtomic(payload));
    this.writeChain = run.catch(() => undefined);
    return run;
  }

  recordLifecycleTransitions(
    previous: PersistedState,
    nextAccounts: readonly AccountQuota[],
    nowIso: string,
    policy: RotationPolicy,
  ): TransitionResult {
    return recordLifecycleTransitions(previous, nextAccounts, nowIso, policy);
  }

  private async writeAtomic(payload: string): Promise<void> {
    await fs.mkdir(path.dirname(this.statePath), { recursive: true, mode: 0o700 });
    const tmp = `${this.statePath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
    try {
      await fs.writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
      await fs.chmod(tmp, 0o600);
      await fs.rename(tmp, this.statePath);
    } catch (err) {
      await fs.rm(tmp, { force: true }).catch(() => undefined);
      throw err;
    }
  }
}

export function createLifecycleStore(options?: LifecycleStoreOptions): LifecycleStore {
  return new LifecycleStore(options);
}