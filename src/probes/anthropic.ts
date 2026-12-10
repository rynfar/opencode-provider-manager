import { execFile } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import { chmod, readFile, rename, unlink, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AccountQuota, ResetCreditsInfo, UsageWindow, WindowKind } from "../types.js";
import {
  clampPercent,
  computeAccountStatus,
  errorMessage,
  getProbeRuntime,
  isRecord,
  parseRetryAfterMs,
  readNumber,
  readRecord,
  readString,
  round1,
  runProbeSlot,
  toIso,
  withPreservedWindows,
} from "./shared.js";
import type { ProbeAttempt, QuotaThresholds } from "./shared.js";

export const ANTHROPIC_USAGE_URL = "https://api.anthropic.com/api/oauth/usage?cedar_ember=1";
const ANTHROPIC_RUNTIME_KEY = Symbol.for("opencode-provider-manager/anthropic-probe-state/v1");
export const ANTHROPIC_OAUTH_TOKEN_URL = "https://platform.claude.com/v1/oauth/token";
export const ANTHROPIC_OAUTH_CLIENT_ID = "9d1c250a-e61b-44d9-88ed-5944d1962f5e";
const ANTHROPIC_REFRESH_STATE_KEY = Symbol.for("opencode-provider-manager/anthropic-refresh-state/v1");
const KEYCHAIN_TIMEOUT_MS = 5_000;
const DEFAULT_TIMEOUT_MS = 15_000;
const TOKEN_REFRESH_TIMEOUT_MS = 15_000;
const TOKEN_REFRESH_BUFFER_MS = 5 * 60_000;

export interface AnthropicProbeOptions {
  /** Explicit Claude configDir list. When omitted, read from the OpenCode config. */
  readonly configDirs?: readonly string[];
  readonly opencodeConfigPath?: string;
  readonly force?: boolean;
  readonly timeoutMs?: number;
  readonly thresholds: QuotaThresholds;
  readonly previousAccounts?: ReadonlyMap<string, AccountQuota>;
  /** Injected fetch implementation (tests). Used for both the usage and OAuth token endpoints. */
  readonly fetchImpl?: typeof fetch;
  /** Injected credential reader (tests). Defaults to macOS Keychain, then `<configDir>/.credentials.json`. */
  readonly readCredential?: (expandedDir: string) => Promise<ClaudeCredential | undefined>;
  /** Injected credential writer (tests). Receives the original credential and the full updated payload. */
  readonly writeCredential?: (credential: ClaudeCredential, updatedPayload: Record<string, unknown>) => Promise<void>;
}

export interface AnthropicUsageParsed {
  readonly windows: UsageWindow[];
  readonly resetCredits?: ResetCreditsInfo;
  /** Whether the account is eligible for banked reset credits (`cedar_ember.eligible`). */
  readonly resetCreditsEligible: boolean;
}

// ---------------------------------------------------------------------------
// Pure parser
// ---------------------------------------------------------------------------

interface BucketSpec {
  readonly key: string;
  readonly kind: WindowKind;
  readonly label: string;
  readonly windowDurationMins: number;
}

const BUCKETS: readonly BucketSpec[] = [
  { key: "five_hour", kind: "session", label: "5-hour session", windowDurationMins: 300 },
  { key: "seven_day", kind: "weekly", label: "Weekly", windowDurationMins: 10080 },
  { key: "seven_day_opus", kind: "model", label: "Opus · Weekly", windowDurationMins: 10080 },
  { key: "seven_day_sonnet", kind: "model", label: "Sonnet · Weekly", windowDurationMins: 10080 },
  { key: "seven_day_cowork", kind: "model", label: "Cowork · Weekly", windowDurationMins: 10080 },
];

function slugify(value: string): string {
  return value
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function buildWindow(
  spec: { id: string; kind: WindowKind; label: string; windowDurationMins?: number },
  used: number,
  precise: number | undefined,
  resetsAt: string | undefined,
  locked: boolean,
  thresholds: QuotaThresholds,
): UsageWindow {
  const usedPercent = clampPercent(used);
  return {
    id: spec.id,
    kind: spec.kind,
    label: spec.label,
    usedPercent,
    usedPercentPrecise: round1(precise ?? used),
    ...(resetsAt ? { resetsAt } : {}),
    ...(spec.windowDurationMins !== undefined ? { windowDurationMins: spec.windowDurationMins } : {}),
    exhausted: locked || usedPercent >= thresholds.exhaust,
  };
}

/** Parse the `/api/oauth/usage` response body. Unknown / null buckets are ignored. */
export function parseAnthropicUsageResponse(
  data: unknown,
  checkedAt: string,
  thresholds: QuotaThresholds,
): AnthropicUsageParsed {
  const windows: UsageWindow[] = [];
  if (!isRecord(data)) return { windows, resetCreditsEligible: false };
  const seenLabels = new Set<string>();

  for (const spec of BUCKETS) {
    const bucket = readRecord(data, spec.key);
    if (!bucket) continue;
    const utilization = readNumber(bucket, "utilization");
    if (utilization === undefined) continue;
    const locked = bucket["locked_reason"] !== null && bucket["locked_reason"] !== undefined;
    windows.push(
      buildWindow(
        { id: spec.key, kind: spec.kind, label: spec.label, windowDurationMins: spec.windowDurationMins },
        utilization,
        readNumber(bucket, "utilization_precise"),
        toIso(bucket["resets_at"]),
        locked,
        thresholds,
      ),
    );
    seenLabels.add(spec.label.toLowerCase());
  }

  const limits = data["limits"];
  if (Array.isArray(limits)) {
    for (const entry of limits) {
      if (!isRecord(entry) || entry["kind"] !== "weekly_scoped") continue;
      const scope = readRecord(entry, "scope");
      const model = scope ? readRecord(scope, "model") : undefined;
      const displayName = model ? readString(model, "display_name") : undefined;
      const percent = readNumber(entry, "percent");
      if (!displayName || percent === undefined) continue;
      const label = `${displayName} · Weekly`;
      if (seenLabels.has(label.toLowerCase())) continue;
      seenLabels.add(label.toLowerCase());
      windows.push(
        buildWindow(
          { id: `weekly_scoped:${slugify(displayName)}`, kind: "model", label, windowDurationMins: 10080 },
          percent,
          readNumber(entry, "percent_precise"),
          toIso(entry["resets_at"]),
          entry["severity"] === "exhausted" || entry["severity"] === "blocked",
          thresholds,
        ),
      );
    }
  }

  const extra = readRecord(data, "extra_usage");
  if (extra && extra["is_enabled"] === true) {
    const utilization = readNumber(extra, "utilization");
    if (utilization !== undefined) {
      windows.push(
        buildWindow(
          { id: "extra_usage", kind: "monthly", label: "Extra usage" },
          utilization,
          undefined,
          undefined,
          extra["spend_limit_reached"] === true,
          thresholds,
        ),
      );
    }
  }

  const cedar = readRecord(data, "cedar_ember");
  let resetCredits: ResetCreditsInfo | undefined;
  let eligible = false;
  if (cedar) {
    eligible = cedar["eligible"] === true;
    const nowMs = Date.parse(checkedAt);
    const grants = Array.isArray(cedar["grants"]) ? cedar["grants"] : [];
    const usable = grants
      .filter(isRecord)
      .map((g) => ({
        id: readString(g, "id") ?? readString(g, "grant_id"),
        endsAt: toIso(g["ends_at"] ?? g["expires_at"]),
        paused: g["paused"] === true,
        usableNow: g["usable_now"] === true,
      }))
      .filter((g) => !g.paused && g.usableNow && g.endsAt !== undefined && Date.parse(g.endsAt) > nowMs)
      .sort((a, b) => Date.parse(a.endsAt ?? "") - Date.parse(b.endsAt ?? ""));
    if (eligible || usable.length > 0) {
      const next = usable[0];
      resetCredits = {
        availableCount: usable.length,
        ...(next?.endsAt ? { nextExpiresAt: next.endsAt } : {}),
        ...(next?.id ? { nextCreditId: next.id } : {}),
      };
    }
  }

  return { windows, resetCreditsEligible: eligible, ...(resetCredits ? { resetCredits } : {}) };
}

// ---------------------------------------------------------------------------
// Config / credential discovery
// ---------------------------------------------------------------------------

export function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}

/** Keychain service name Claude Code uses for a given (expanded, absolute) config dir. */
export function claudeKeychainServiceName(expandedDir: string): string {
  const hash = createHash("sha256").update(expandedDir).digest("hex").slice(0, 8);
  return `Claude Code-credentials-${hash}`;
}

async function readJsonFile(file: string): Promise<unknown> {
  try {
    return JSON.parse(await readFile(file, "utf8"));
  } catch {
    return undefined;
  }
}

/** Configured Claude configDirs (unexpanded), from options or `providers["claude-agent"].settings.configDir`. */
export async function resolveClaudeConfigDirs(
  configDirs: readonly string[] | undefined,
  opencodeConfigPath?: string,
): Promise<string[]> {
  if (configDirs && configDirs.length > 0) return [...configDirs];
  const configPath = opencodeConfigPath ?? path.join(os.homedir(), ".config", "opencode", "opencode.json");
  const config = await readJsonFile(configPath);
  if (!isRecord(config)) return [];
  const providers = readRecord(config, "providers");
  const agent = providers ? readRecord(providers, "claude-agent") : undefined;
  const settings = agent ? readRecord(agent, "settings") : undefined;
  const value = settings?.["configDir"];
  if (typeof value === "string" && value.length > 0) return [value];
  if (Array.isArray(value)) return value.filter((v): v is string => typeof v === "string" && v.length > 0);
  return [];
}

interface ClaudeMetadata {
  readonly email?: string;
  readonly organizationName?: string;
  readonly organizationType?: string;
  readonly billingType?: string;
  readonly seatTier?: string;
  readonly organizationRateLimitTier?: string;
  readonly userRateLimitTier?: string;
}

async function readClaudeMetadata(expandedDir: string): Promise<ClaudeMetadata> {
  const data = await readJsonFile(path.join(expandedDir, ".claude.json"));
  const account = isRecord(data) ? readRecord(data, "oauthAccount") : undefined;
  if (!account) return {};
  return {
    email: readString(account, "emailAddress"),
    organizationName: readString(account, "organizationName"),
    organizationType: readString(account, "organizationType"),
    billingType: readString(account, "billingType"),
    seatTier: readString(account, "seatTier"),
    organizationRateLimitTier: readString(account, "organizationRateLimitTier"),
    userRateLimitTier: readString(account, "userRateLimitTier"),
  };
}

export type ClaudeCredentialStorage =
  | { readonly kind: "keychain"; readonly serviceName: string }
  | { readonly kind: "file"; readonly filePath: string };

/**
 * Claude Code OAuth credential. Contains secret material: never log, return from tools, persist in
 * plugin state, or interpolate into error messages.
 */
export interface ClaudeCredential {
  readonly accessToken: string;
  readonly refreshToken?: string;
  /** Access token expiry (epoch ms). */
  readonly expiresAt?: number;
  readonly subscriptionType?: string;
  readonly rateLimitTier?: string;
  /** Full parsed payload so write-back preserves every other field. */
  readonly rawPayload: Record<string, unknown>;
  readonly storage: ClaudeCredentialStorage;
}

/** Normalize an epoch timestamp (seconds or ms) or ISO string to epoch ms. */
function toEpochMs(value: unknown): number | undefined {
  if (typeof value === "number" && Number.isFinite(value) && value > 0) return value < 1e12 ? value * 1000 : value;
  if (typeof value === "string" && value.trim() !== "") {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return n < 1e12 ? n * 1000 : n;
    const ms = Date.parse(value);
    return Number.isNaN(ms) ? undefined : ms;
  }
  return undefined;
}

function parseCredentialPayload(raw: string, storage: ClaudeCredentialStorage): ClaudeCredential | undefined {
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const oauth = readRecord(parsed, "claudeAiOauth");
  if (!oauth) return undefined;
  const accessToken = readString(oauth, "accessToken");
  if (!accessToken) return undefined;
  return {
    accessToken,
    refreshToken: readString(oauth, "refreshToken"),
    expiresAt: toEpochMs(oauth["expiresAt"]),
    subscriptionType: readString(oauth, "subscriptionType"),
    rateLimitTier: readString(oauth, "rateLimitTier"),
    rawPayload: parsed,
    storage,
  };
}

function readKeychain(service: string): Promise<string | undefined> {
  return new Promise((resolve) => {
    execFile(
      "security",
      ["find-generic-password", "-s", service, "-w"],
      { timeout: KEYCHAIN_TIMEOUT_MS, encoding: "utf8", maxBuffer: 1024 * 1024 },
      (err, stdout) => {
        // Never surface stdout/stderr: they may contain secret material.
        if (err) resolve(undefined);
        else resolve(stdout.trim() || undefined);
      },
    );
  });
}

async function readClaudeCredential(expandedDir: string): Promise<ClaudeCredential | undefined> {
  if (process.platform === "darwin") {
    const services = [claudeKeychainServiceName(expandedDir)];
    if (expandedDir === path.join(os.homedir(), ".claude")) services.push("Claude Code-credentials");
    for (const serviceName of services) {
      const raw = await readKeychain(serviceName);
      const cred = raw ? parseCredentialPayload(raw, { kind: "keychain", serviceName }) : undefined;
      if (cred) return cred;
    }
  }
  const filePath = path.join(expandedDir, ".credentials.json");
  try {
    return parseCredentialPayload(await readFile(filePath, "utf8"), { kind: "file", filePath });
  } catch {
    return undefined;
  }
}

function writeKeychain(serviceName: string, payload: string): Promise<void> {
  return new Promise((resolve, reject) => {
    execFile(
      "/usr/bin/security",
      ["add-generic-password", "-U", "-s", serviceName, "-a", os.userInfo().username, "-w", payload],
      { timeout: KEYCHAIN_TIMEOUT_MS },
      (err) => {
        // Never surface the error text or argv: argv contains the secret payload.
        if (err) reject(new Error("Failed to write refreshed Claude credentials to the macOS Keychain"));
        else resolve();
      },
    );
  });
}

async function writeCredentialFileAtomic(filePath: string, payload: string): Promise<void> {
  const tmp = `${filePath}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    await writeFile(tmp, payload, { encoding: "utf8", mode: 0o600 });
    await chmod(tmp, 0o600);
    await rename(tmp, filePath);
  } catch {
    await unlink(tmp).catch(() => undefined);
    throw new Error("Failed to write refreshed Claude credentials file");
  }
}

/** Persist an updated credential payload back to where it was read from. */
async function writeClaudeCredential(credential: ClaudeCredential, updatedPayload: Record<string, unknown>): Promise<void> {
  const serialized = JSON.stringify(updatedPayload);
  if (credential.storage.kind === "keychain") await writeKeychain(credential.storage.serviceName, serialized);
  else await writeCredentialFileAtomic(credential.storage.filePath, serialized);
}

// ---------------------------------------------------------------------------
// OAuth token refresh (deduplicated per config dir)
// ---------------------------------------------------------------------------

interface RefreshState {
  readonly version: 1;
  readonly inFlight: Map<string, Promise<RefreshResult>>;
}

type RefreshResult =
  | { readonly ok: true; readonly credential: ClaudeCredential; readonly persistError?: string }
  | { readonly ok: false; readonly error: string; readonly rateLimited?: boolean; readonly retryAfterMs?: number };

interface RefreshDeps {
  readonly fetchImpl: typeof fetch;
  readonly readCredential: (expandedDir: string) => Promise<ClaudeCredential | undefined>;
  readonly writeCredential: (credential: ClaudeCredential, updatedPayload: Record<string, unknown>) => Promise<void>;
}

function getRefreshState(): RefreshState {
  const existing: unknown = Reflect.get(globalThis, ANTHROPIC_REFRESH_STATE_KEY);
  if (isRecord(existing) && existing["version"] === 1 && existing["inFlight"] instanceof Map) {
    const inFlight: Map<string, Promise<RefreshResult>> = existing["inFlight"];
    return { version: 1, inFlight };
  }
  const created: RefreshState = { version: 1, inFlight: new Map() };
  Reflect.set(globalThis, ANTHROPIC_REFRESH_STATE_KEY, created);
  return created;
}

function needsRefresh(expiresAt: number | undefined, nowMs: number): boolean {
  return expiresAt !== undefined && expiresAt <= nowMs + TOKEN_REFRESH_BUFFER_MS;
}

/** Only surface short machine-readable OAuth error codes (e.g. "invalid_grant"), never free text. */
function safeOAuthErrorCode(body: unknown): string | undefined {
  if (!isRecord(body)) return undefined;
  const code = readString(body, "error");
  return code && /^[a-z_]{1,64}$/.test(code) ? code : undefined;
}

async function performTokenRefresh(
  expandedDir: string,
  fallback: ClaudeCredential,
  failedAccessToken: string,
  deps: RefreshDeps,
): Promise<RefreshResult> {
  // 1. Another process (e.g. Claude Code) may already have rotated the token: re-read storage first.
  let current = fallback;
  try {
    const fresh = await deps.readCredential(expandedDir);
    if (fresh) {
      if (
        fresh.accessToken !== failedAccessToken &&
        fresh.expiresAt !== undefined &&
        fresh.expiresAt > Date.now() + TOKEN_REFRESH_BUFFER_MS
      ) {
        return { ok: true, credential: fresh };
      }
      current = fresh;
    }
  } catch {
    // fall back to the credential we already have
  }
  const refreshToken = current.refreshToken;
  if (!refreshToken) return { ok: false, error: "Claude OAuth token expired and no refresh token is available; sign in again with Claude Code" };

  // 2. Exchange the refresh token.
  let res: Response;
  try {
    res = await deps.fetchImpl(ANTHROPIC_OAUTH_TOKEN_URL, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ grant_type: "refresh_token", client_id: ANTHROPIC_OAUTH_CLIENT_ID, refresh_token: refreshToken }),
      signal: AbortSignal.timeout(TOKEN_REFRESH_TIMEOUT_MS),
    });
  } catch (err) {
    return { ok: false, error: `Token refresh request failed: ${errorMessage(err)}` };
  }
  let body: unknown;
  try {
    body = await res.json();
  } catch {
    body = undefined;
  }
  if (res.status === 429) {
    return {
      ok: false,
      error: "Rate limited by Anthropic OAuth token endpoint (HTTP 429)",
      rateLimited: true,
      retryAfterMs: parseRetryAfterMs(res.headers.get("retry-after")),
    };
  }
  if (!res.ok) {
    const code = safeOAuthErrorCode(body);
    return {
      ok: false,
      error: `Token refresh failed (HTTP ${res.status}${code ? `, ${code}` : ""}); sign in again with Claude Code`,
    };
  }

  // 3. Parse the response.
  if (!isRecord(body)) return { ok: false, error: "Token refresh response was not valid JSON" };
  const accessToken = readString(body, "access_token");
  if (!accessToken) return { ok: false, error: "Token refresh response did not include an access token" };
  const newRefreshToken = readString(body, "refresh_token") ?? refreshToken;
  const nowMs = Date.now();
  const expiresIn = readNumber(body, "expires_in");
  const expiresAt = expiresIn !== undefined ? nowMs + expiresIn * 1000 : toEpochMs(body["expires_at"]);
  const refreshExpiresIn = readNumber(body, "refresh_token_expires_in");
  const refreshTokenExpiresAt =
    refreshExpiresIn !== undefined ? nowMs + refreshExpiresIn * 1000 : toEpochMs(body["refresh_token_expires_at"]);

  // 4. Merge into the stored payload, preserving every other field, and write back.
  const existingOauth = readRecord(current.rawPayload, "claudeAiOauth") ?? {};
  const updatedOauth: Record<string, unknown> = {
    ...existingOauth,
    accessToken,
    refreshToken: newRefreshToken,
    ...(expiresAt !== undefined ? { expiresAt } : {}),
    ...(refreshTokenExpiresAt !== undefined ? { refreshTokenExpiresAt } : {}),
  };
  const updatedPayload: Record<string, unknown> = { ...current.rawPayload, claudeAiOauth: updatedOauth };
  const updated: ClaudeCredential = {
    ...current,
    accessToken,
    refreshToken: newRefreshToken,
    expiresAt: expiresAt ?? current.expiresAt,
    rawPayload: updatedPayload,
  };
  try {
    await deps.writeCredential(current, updatedPayload);
  } catch (err) {
    // The new access token is still usable for this probe, but the stored refresh token may now be
    // revoked, so surface the (secret-free) write-back failure on the account.
    return { ok: true, credential: updated, persistError: errorMessage(err) };
  }
  return { ok: true, credential: updated };
}

/**
 * Refresh the Claude OAuth token for `expandedDir`. Concurrent callers for the same dir share one
 * in-flight refresh so a rotating refresh token is never exchanged twice.
 */
function refreshClaudeCredential(
  expandedDir: string,
  credential: ClaudeCredential,
  failedAccessToken: string,
  deps: RefreshDeps,
): Promise<RefreshResult> {
  const state = getRefreshState();
  const existing = state.inFlight.get(expandedDir);
  if (existing) return existing;
  const run = performTokenRefresh(expandedDir, credential, failedAccessToken, deps).catch(
    (err: unknown): RefreshResult => ({ ok: false, error: `Token refresh failed: ${errorMessage(err)}` }),
  );
  state.inFlight.set(expandedDir, run);
  void run.finally(() => {
    if (state.inFlight.get(expandedDir) === run) state.inFlight.delete(expandedDir);
  });
  return run;
}

// ---------------------------------------------------------------------------
// Plan / tier presentation
// ---------------------------------------------------------------------------

function tierMultiplier(tier: string | undefined): string | undefined {
  const m = tier ? /(\d+)x/i.exec(tier) : null;
  return m?.[1] ? `${m[1]}x` : undefined;
}

function humanizeClaudePlan(subscriptionType: string | undefined, organizationType: string | undefined): string | undefined {
  const raw = (subscriptionType ?? organizationType ?? "").toLowerCase().replace(/^claude_/, "");
  switch (raw) {
    case "max":
      return "Claude Max";
    case "pro":
      return "Claude Pro";
    case "team":
      return "Claude Team";
    case "enterprise":
      return "Claude Enterprise";
    case "free":
      return "Claude Free";
    case "":
      return undefined;
    default:
      return `Claude ${raw.charAt(0).toUpperCase()}${raw.slice(1)}`;
  }
}

// ---------------------------------------------------------------------------
// Live probe
// ---------------------------------------------------------------------------

interface AnthropicRaw {
  readonly body: unknown;
  /** Non-fatal, secret-free warning (e.g. refreshed credentials could not be saved). */
  readonly warning?: string;
}

type UsageFetchResult = ProbeAttempt<AnthropicRaw> & { readonly unauthorized?: boolean };

async function fetchAnthropicUsage(token: string, timeoutMs: number, fetchImpl: typeof fetch): Promise<UsageFetchResult> {
  let res: Response;
  try {
    res = await fetchImpl(ANTHROPIC_USAGE_URL, {
      method: "GET",
      headers: {
        Authorization: `Bearer ${token}`,
        "anthropic-beta": "oauth-2025-04-20",
        "User-Agent": "claude-code/2.1.337",
        Accept: "application/json",
      },
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    return { ok: false, error: `Usage request failed: ${errorMessage(err)}` };
  }
  if (res.status === 429) {
    return {
      ok: false,
      error: "Rate limited by Anthropic usage API (HTTP 429)",
      rateLimited: true,
      retryAfterMs: parseRetryAfterMs(res.headers.get("retry-after")),
    };
  }
  if (res.status === 401 || res.status === 403) {
    return {
      ok: false,
      error: `Authentication failed (HTTP ${res.status}); sign in again with Claude Code`,
      unauthorized: res.status === 401,
    };
  }
  if (!res.ok) return { ok: false, error: `Usage request failed (HTTP ${res.status})` };
  try {
    return { ok: true, value: { body: await res.json() } };
  } catch {
    return { ok: false, error: "Usage response was not valid JSON" };
  }
}

function stripUnauthorized(result: UsageFetchResult): ProbeAttempt<AnthropicRaw> {
  if (result.ok) return { ok: true, value: result.value };
  return {
    ok: false,
    error: result.error,
    ...(result.rateLimited ? { rateLimited: true } : {}),
    ...(result.retryAfterMs !== undefined ? { retryAfterMs: result.retryAfterMs } : {}),
  };
}

function withWarning(result: ProbeAttempt<AnthropicRaw>, warning: string | undefined): ProbeAttempt<AnthropicRaw> {
  if (!warning || !result.ok) return result;
  return { ok: true, value: { ...result.value, warning } };
}

/**
 * Probe usage for one account, refreshing the OAuth token proactively when it is (about to be)
 * expired and reactively (once) on HTTP 401.
 */
async function attemptAnthropicUsage(
  expandedDir: string,
  initial: ClaudeCredential,
  options: AnthropicProbeOptions,
): Promise<ProbeAttempt<AnthropicRaw>> {
  const fetchImpl = options.fetchImpl ?? fetch;
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const deps: RefreshDeps = {
    fetchImpl,
    readCredential: options.readCredential ?? readClaudeCredential,
    writeCredential: options.writeCredential ?? writeClaudeCredential,
  };
  let credential = initial;
  let refreshed = false;
  let refreshError: string | undefined;
  let warning: string | undefined;

  if (credential.refreshToken && needsRefresh(credential.expiresAt, Date.now())) {
    refreshed = true;
    const r = await refreshClaudeCredential(expandedDir, credential, credential.accessToken, deps);
    if (r.ok) {
      credential = r.credential;
      warning = r.persistError;
    } else if (r.rateLimited) {
      return r;
    } else {
      refreshError = r.error;
    }
  }

  const first = await fetchAnthropicUsage(credential.accessToken, timeoutMs, fetchImpl);
  if (first.ok || !first.unauthorized) return withWarning(stripUnauthorized(first), warning);
  if (refreshed || !credential.refreshToken) {
    return refreshError ? { ok: false, error: refreshError } : stripUnauthorized(first);
  }

  const r = await refreshClaudeCredential(expandedDir, credential, credential.accessToken, deps);
  if (!r.ok) return r.rateLimited ? r : { ok: false, error: r.error };
  const retry = await fetchAnthropicUsage(r.credential.accessToken, timeoutMs, fetchImpl);
  return withWarning(stripUnauthorized(retry), r.persistError);
}

async function probeOneClaudeAccount(
  configDir: string,
  priority: number,
  options: AnthropicProbeOptions,
): Promise<AccountQuota> {
  const expandedDir = expandHome(configDir);
  const slug = path.basename(expandedDir) || "default";
  const id = `anthropic:${slug}`;
  const previous = options.previousAccounts?.get(id);
  const readCredential = options.readCredential ?? readClaudeCredential;
  const [metadata, credential] = await Promise.all([readClaudeMetadata(expandedDir), readCredential(expandedDir)]);

  const plan = humanizeClaudePlan(credential?.subscriptionType, metadata.organizationType);
  const tierSource = credential?.rateLimitTier ?? metadata.userRateLimitTier ?? metadata.organizationRateLimitTier;
  const multiplier = tierMultiplier(tierSource);
  const base = {
    id,
    slug,
    provider: "anthropic" as const,
    label: `Claude · ${slug}`,
    ...(metadata.email ? { email: metadata.email } : {}),
    ...(plan ? { plan: multiplier ? `${plan} ${multiplier}` : plan } : {}),
    ...(multiplier ?? tierSource ? { tier: multiplier ?? tierSource } : {}),
    ...(metadata.organizationName ? { organizationName: metadata.organizationName } : {}),
    configDir,
    priority,
    active: previous?.active ?? false,
    pinned: previous?.pinned ?? false,
    checkedAt: new Date().toISOString(),
  };

  if (!credential) {
    return withPreservedWindows(
      base,
      undefined,
      "No Claude OAuth credentials found (keychain or .credentials.json)",
      undefined,
      options.thresholds,
    );
  }

  const runtime = getProbeRuntime<AnthropicRaw>(ANTHROPIC_RUNTIME_KEY);
  const result = await runProbeSlot(runtime, expandedDir, options.force === true, () =>
    attemptAnthropicUsage(expandedDir, credential, options),
  );
  const checkedAt = new Date(result.checkedAtMs).toISOString();

  if (!result.ok) {
    const backoffUntil = result.backoffUntilMs !== undefined ? new Date(result.backoffUntilMs).toISOString() : undefined;
    return withPreservedWindows({ ...base, checkedAt }, previous, result.error, backoffUntil, options.thresholds);
  }

  const parsed = parseAnthropicUsageResponse(result.value.body, checkedAt, options.thresholds);
  return {
    ...base,
    checkedAt,
    ...(result.value.warning ? { error: result.value.warning } : {}),
    windows: parsed.windows,
    ...(parsed.resetCredits ? { resetCredits: parsed.resetCredits } : {}),
    status: computeAccountStatus(parsed.windows, undefined, options.thresholds),
  };
}

/** Probe all configured Claude accounts in parallel. Never rejects. */
export async function probeAnthropicAccounts(options: AnthropicProbeOptions): Promise<AccountQuota[]> {
  const dirs = await resolveClaudeConfigDirs(options.configDirs, options.opencodeConfigPath);
  const seen = new Set<string>();
  const unique = dirs.filter((d) => {
    const key = expandHome(d);
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
  return Promise.all(unique.map((dir, i) => probeOneClaudeAccount(dir, i, options)));
}