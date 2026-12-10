import type { AccountLifecycleState, AccountQuota, ProbeOptions, UsageWindow } from "../types.js";

export interface QuotaThresholds {
  /** Percentage at or above which a window is exhausted. */
  readonly exhaust: number;
  /** Percentage at or above which a window is in warning state. */
  readonly warning: number;
}

export interface ProbeAllOptions extends ProbeOptions {
  readonly claudeConfigDirs?: readonly string[];
  readonly thresholds: QuotaThresholds;
  /** Previous accounts keyed by account ID, used to keep last good windows on transient failures. */
  readonly previousAccounts?: ReadonlyMap<string, AccountQuota>;
}

/** Reuse window for successful probe results. */
export const PROBE_CACHE_TTL_MS = 60_000;
export const BACKOFF_BASE_MS = 30_000;
export const BACKOFF_MAX_MS = 15 * 60_000;

// ---------------------------------------------------------------------------
// Pure helpers
// ---------------------------------------------------------------------------

/** Clamp to an integer percentage in 0..100. Non-finite input becomes 0. */
export function clampPercent(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, Math.round(n)));
}

/** Clamp to 0..100 and round to one decimal place. Non-finite input becomes 0. */
export function round1(n: number): number {
  if (!Number.isFinite(n)) return 0;
  return Math.min(100, Math.max(0, Math.round(n * 10) / 10));
}

export function isWindowExhausted(window: UsageWindow, thresholds: QuotaThresholds): boolean {
  return window.exhausted || window.usedPercent >= thresholds.exhaust;
}

/**
 * Derive an account lifecycle state from its windows.
 * - No windows + error -> "unavailable"; no windows and no error -> "unknown".
 * - Any exhausted window -> "exhausted"; any window at/above warning -> "warning"; otherwise "healthy".
 * Windows preserved from an earlier probe still drive the state when a transient error is present.
 */
export function computeAccountStatus(
  windows: readonly UsageWindow[],
  error: string | undefined,
  thresholds: QuotaThresholds,
): AccountLifecycleState {
  if (windows.length === 0) return error ? "unavailable" : "unknown";
  if (windows.some((w) => isWindowExhausted(w, thresholds))) return "exhausted";
  if (windows.some((w) => w.usedPercent >= thresholds.warning)) return "warning";
  return "healthy";
}

export function errorMessage(err: unknown): string {
  if (err instanceof Error) {
    if (err.name === "TimeoutError" || err.name === "AbortError") return "Request timed out";
    return err.message;
  }
  return String(err);
}

export function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function readString(obj: Record<string, unknown>, key: string): string | undefined {
  const v = obj[key];
  return typeof v === "string" && v.length > 0 ? v : undefined;
}

export function readNumber(obj: Record<string, unknown>, key: string): number | undefined {
  const v = obj[key];
  if (typeof v === "number" && Number.isFinite(v)) return v;
  if (typeof v === "string" && v.trim() !== "") {
    const n = Number(v);
    return Number.isFinite(n) ? n : undefined;
  }
  return undefined;
}

export function readRecord(obj: Record<string, unknown>, key: string): Record<string, unknown> | undefined {
  const v = obj[key];
  return isRecord(v) ? v : undefined;
}

/** Normalize a timestamp (ISO string, epoch seconds or epoch ms) to ISO-8601. */
export function toIso(value: unknown): string | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) {
    const ms = value < 1e12 ? value * 1000 : value;
    return new Date(ms).toISOString();
  }
  if (typeof value === "string" && value.length > 0) {
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? undefined : new Date(ms).toISOString();
  }
  return undefined;
}

/**
 * Build the account to report when a probe failed or is backed off: keeps last good windows and
 * reset credits from the previous snapshot so the UI does not lose bars on a transient hiccup.
 */
export function withPreservedWindows(
  base: Omit<AccountQuota, "windows" | "status" | "error" | "backoffUntil" | "resetCredits">,
  previous: AccountQuota | undefined,
  error: string,
  backoffUntil: string | undefined,
  thresholds: QuotaThresholds,
): AccountQuota {
  const windows = previous?.windows ?? [];
  return {
    ...base,
    windows,
    ...(previous?.resetCredits ? { resetCredits: previous.resetCredits } : {}),
    status: computeAccountStatus(windows, error, thresholds),
    error,
    ...(backoffUntil ? { backoffUntil } : {}),
  };
}

// ---------------------------------------------------------------------------
// Shared singleton probe runtime (cache + in-flight dedup + 429 backoff)
// ---------------------------------------------------------------------------

export type ProbeAttempt<T> =
  | { readonly ok: true; readonly value: T }
  | {
      readonly ok: false;
      readonly error: string;
      /** True for HTTP 429: triggers exponential backoff. */
      readonly rateLimited?: boolean;
      /** Server-suggested retry delay (e.g. Retry-After). */
      readonly retryAfterMs?: number;
    };

export type ProbeSlotResult<T> =
  | { readonly ok: true; readonly value: T; readonly checkedAtMs: number; readonly fromCache: boolean }
  | { readonly ok: false; readonly error: string; readonly backoffUntilMs?: number; readonly checkedAtMs: number };

interface ProbeSlot<T> {
  cachedAtMs?: number;
  cached?: T;
  inFlight?: Promise<ProbeSlotResult<T>>;
  failures: number;
  backoffUntilMs?: number;
  lastError?: string;
}

export interface ProbeRuntime<T> {
  readonly version: 1;
  readonly slots: Map<string, ProbeSlot<T>>;
}

/**
 * Get (or create) a process-wide runtime stored on globalThis under a `Symbol.for` key, so the
 * same plugin loaded from several locations shares one cache and never double-probes.
 */
export function getProbeRuntime<T>(key: symbol): ProbeRuntime<T> {
  const existing: unknown = Reflect.get(globalThis, key);
  if (isProbeRuntime<T>(existing)) return existing;
  const created: ProbeRuntime<T> = { version: 1, slots: new Map() };
  Reflect.set(globalThis, key, created);
  return created;
}

function isProbeRuntime<T>(value: unknown): value is ProbeRuntime<T> {
  return isRecord(value) && value["version"] === 1 && value["slots"] instanceof Map;
}

export function computeBackoffMs(failures: number, retryAfterMs?: number): number {
  const exp = BACKOFF_BASE_MS * 2 ** Math.max(0, failures - 1);
  return Math.min(BACKOFF_MAX_MS, Math.max(exp, retryAfterMs ?? 0));
}

/**
 * Run a probe for `key` through the runtime. Respects active backoff (even with `force`), reuses
 * results younger than PROBE_CACHE_TTL_MS unless `force`, and deduplicates concurrent calls.
 */
export function runProbeSlot<T>(
  runtime: ProbeRuntime<T>,
  key: string,
  force: boolean,
  attempt: () => Promise<ProbeAttempt<T>>,
): Promise<ProbeSlotResult<T>> {
  let slot = runtime.slots.get(key);
  if (!slot) {
    slot = { failures: 0 };
    runtime.slots.set(key, slot);
  }
  const now = Date.now();
  if (slot.backoffUntilMs !== undefined && slot.backoffUntilMs > now) {
    return Promise.resolve({
      ok: false,
      error: slot.lastError ?? "Rate limited",
      backoffUntilMs: slot.backoffUntilMs,
      checkedAtMs: now,
    });
  }
  if (!force && slot.cached !== undefined && slot.cachedAtMs !== undefined && now - slot.cachedAtMs < PROBE_CACHE_TTL_MS) {
    return Promise.resolve({ ok: true, value: slot.cached, checkedAtMs: slot.cachedAtMs, fromCache: true });
  }
  if (slot.inFlight) return slot.inFlight;

  const current = slot;
  const run = (async (): Promise<ProbeSlotResult<T>> => {
    let result: ProbeAttempt<T>;
    try {
      result = await attempt();
    } catch (err) {
      result = { ok: false, error: errorMessage(err) };
    }
    const doneAt = Date.now();
    if (result.ok) {
      current.cached = result.value;
      current.cachedAtMs = doneAt;
      current.failures = 0;
      current.backoffUntilMs = undefined;
      current.lastError = undefined;
      return { ok: true, value: result.value, checkedAtMs: doneAt, fromCache: false };
    }
    current.lastError = result.error;
    if (result.rateLimited) {
      current.failures += 1;
      current.backoffUntilMs = doneAt + computeBackoffMs(current.failures, result.retryAfterMs);
      return { ok: false, error: result.error, backoffUntilMs: current.backoffUntilMs, checkedAtMs: doneAt };
    }
    return { ok: false, error: result.error, checkedAtMs: doneAt };
  })();
  current.inFlight = run;
  void run.finally(() => {
    if (current.inFlight === run) current.inFlight = undefined;
  });
  return run;
}

/** Parse a Retry-After header value (seconds or HTTP date) into milliseconds. */
export function parseRetryAfterMs(value: string | null): number | undefined {
  if (!value) return undefined;
  const secs = Number(value);
  if (Number.isFinite(secs) && secs >= 0) return secs * 1000;
  const at = Date.parse(value);
  if (Number.isNaN(at)) return undefined;
  return Math.max(0, at - Date.now());
}
