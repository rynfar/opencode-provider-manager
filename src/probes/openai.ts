import { createHash } from "node:crypto";
import { constants as fsConstants } from "node:fs";
import { access, readFile } from "node:fs/promises";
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

export const OPENAI_USAGE_URL = "https://chatgpt.com/backend-api/wham/usage";
export const OPENAI_RESET_CREDITS_URL = "https://chatgpt.com/backend-api/wham/rate-limit-reset-credits";
const OPENAI_RUNTIME_KEY = Symbol.for("opencode-provider-manager/openai-probe-state/v1");
const DEFAULT_TIMEOUT_MS = 15_000;
/** Token-sharing credentials are always rejected (401) by the wham usage endpoint. */
const TOKEN_SHARING_METHOD = "chatgpt-token-sharing";

export interface OpenAIProbeOptions {
  /** Extra Codex home directories beyond ~/.codex. */
  readonly codexHomes?: readonly string[];
  /** OpenCode SQLite DB path (defaults to ~/.local/share/opencode/opencode.db). Set to `null` to disable. */
  readonly opencodeDbPath?: string | null;
  readonly force?: boolean;
  readonly timeoutMs?: number;
  readonly thresholds: QuotaThresholds;
  readonly previousAccounts?: ReadonlyMap<string, AccountQuota>;
  readonly fetchImpl?: typeof fetch;
}

export interface OpenAIUsageParsed {
  readonly windows: UsageWindow[];
  readonly resetCredits?: ResetCreditsInfo;
  readonly email?: string;
  readonly plan?: string;
}

// ---------------------------------------------------------------------------
// Pure parser
// ---------------------------------------------------------------------------

const DAY_SECONDS = 86_400;

function kindForDuration(seconds: number | undefined): { kind: WindowKind; label: string } {
  if (seconds !== undefined && seconds >= 30 * DAY_SECONDS) return { kind: "monthly", label: "Monthly" };
  if (seconds !== undefined && seconds >= 7 * DAY_SECONDS) return { kind: "weekly", label: "Weekly" };
  return { kind: "session", label: "Session" };
}

export function humanizeOpenAIPlan(planType: string | undefined): string | undefined {
  if (!planType) return undefined;
  switch (planType.toLowerCase()) {
    case "pro":
      return "ChatGPT Pro";
    case "plus":
      return "ChatGPT Plus";
    case "team":
      return "ChatGPT Team";
    case "business":
      return "ChatGPT Business";
    case "enterprise":
      return "ChatGPT Enterprise";
    case "edu":
      return "ChatGPT Edu";
    case "free":
      return "Free";
    default:
      return `ChatGPT ${planType.charAt(0).toUpperCase()}${planType.slice(1)}`;
  }
}

function parseWindow(
  raw: unknown,
  id: string,
  fixed: { kind: WindowKind; label: string } | undefined,
  nowMs: number,
  limitReached: boolean,
  thresholds: QuotaThresholds,
): UsageWindow | undefined {
  if (!isRecord(raw)) return undefined;
  const used = readNumber(raw, "used_percent");
  if (used === undefined) return undefined;
  const durationSeconds = readNumber(raw, "limit_window_seconds");
  const resetAt = readNumber(raw, "reset_at");
  const resetAfter = readNumber(raw, "reset_after_seconds");
  const resetsAt =
    resetAt !== undefined && resetAt > 0
      ? toIso(resetAt)
      : resetAfter !== undefined
        ? new Date(nowMs + resetAfter * 1000).toISOString()
        : undefined;
  const meta = fixed ?? kindForDuration(durationSeconds);
  const usedPercent = clampPercent(used);
  return {
    id,
    kind: meta.kind,
    label: meta.label,
    usedPercent,
    usedPercentPrecise: round1(used),
    ...(resetsAt ? { resetsAt } : {}),
    ...(durationSeconds !== undefined ? { windowDurationMins: Math.round(durationSeconds / 60) } : {}),
    exhausted: limitReached || usedPercent >= thresholds.exhaust,
  };
}

function parseResetCredits(creditsData: unknown, nowMs: number): ResetCreditsInfo | undefined {
  if (!isRecord(creditsData) || !Array.isArray(creditsData["credits"])) return undefined;
  const available = creditsData["credits"]
    .filter(isRecord)
    .filter((c) => c["reset_type"] === "codex_rate_limits" && c["status"] === "available")
    .map((c) => ({ id: readString(c, "id"), expiresAt: toIso(c["expires_at"]) }))
    .filter((c) => c.expiresAt === undefined || Date.parse(c.expiresAt) > nowMs)
    .sort((a, b) => (a.expiresAt ? Date.parse(a.expiresAt) : Infinity) - (b.expiresAt ? Date.parse(b.expiresAt) : Infinity));
  const next = available[0];
  return {
    availableCount: available.length,
    ...(next?.expiresAt ? { nextExpiresAt: next.expiresAt } : {}),
    ...(next?.id ? { nextCreditId: next.id } : {}),
  };
}

/**
 * Parse `wham/usage` (+ optional `wham/rate-limit-reset-credits`) responses.
 * `creditsData` may be undefined when the credits request failed; usage windows are unaffected.
 */
export function parseOpenAIUsageResponse(
  data: unknown,
  creditsData: unknown,
  checkedAt: string,
  thresholds: QuotaThresholds,
): OpenAIUsageParsed {
  const nowMs = Date.parse(checkedAt);
  const windows: UsageWindow[] = [];
  const resetCredits = parseResetCredits(creditsData, nowMs);
  if (!isRecord(data)) return { windows, ...(resetCredits ? { resetCredits } : {}) };

  const rateLimit = readRecord(data, "rate_limit");
  if (rateLimit) {
    const limitReached = rateLimit["limit_reached"] === true || rateLimit["allowed"] === false;
    const candidates = [
      parseWindow(rateLimit["primary_window"], "primary", undefined, nowMs, false, thresholds),
      parseWindow(rateLimit["secondary_window"], "secondary", undefined, nowMs, false, thresholds),
    ].filter((w): w is UsageWindow => w !== undefined);
    // When the provider reports the limit reached, flag the most-used window as exhausted.
    if (limitReached && candidates.length > 0 && !candidates.some((w) => w.exhausted)) {
      const maxUsed = Math.max(...candidates.map((w) => w.usedPercentPrecise ?? w.usedPercent));
      const idx = candidates.findIndex((w) => (w.usedPercentPrecise ?? w.usedPercent) === maxUsed);
      const target = candidates[idx];
      if (target) candidates[idx] = { ...target, exhausted: true };
    }
    windows.push(...candidates);
  }

  const codeReview = readRecord(data, "code_review_rate_limit");
  if (codeReview) {
    const w = parseWindow(
      codeReview["primary_window"],
      "code_review",
      { kind: "other", label: "Code review" },
      nowMs,
      codeReview["limit_reached"] === true,
      thresholds,
    );
    if (w) windows.push(w);
  }

  const email = readString(data, "email");
  const plan = humanizeOpenAIPlan(readString(data, "plan_type"));
  return {
    windows,
    ...(resetCredits ? { resetCredits } : {}),
    ...(email ? { email } : {}),
    ...(plan ? { plan } : {}),
  };
}

// ---------------------------------------------------------------------------
// Credential discovery
// ---------------------------------------------------------------------------

interface CodexCredential {
  readonly slug: string;
  readonly source: string;
  readonly accessToken: string;
  readonly accountId?: string;
  readonly email?: string;
  /** Where the credential lives, contracted with `~/` (e.g. "~/.codex"). */
  readonly configDir: string;
}

function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/")) return path.join(os.homedir(), p.slice(2));
  return path.resolve(p);
}

/** Contract an absolute path under the home directory to `~/...` form. */
function contractHome(p: string): string {
  const home = os.homedir();
  if (p === home) return "~";
  if (p.startsWith(home + path.sep)) return `~/${p.slice(home.length + 1).split(path.sep).join("/")}`;
  return p;
}

async function readCodexHome(home: string, slug: string): Promise<CodexCredential | undefined> {
  let parsed: unknown;
  try {
    parsed = JSON.parse(await readFile(path.join(home, "auth.json"), "utf8"));
  } catch {
    return undefined;
  }
  if (!isRecord(parsed)) return undefined;
  const tokens = readRecord(parsed, "tokens");
  const accessToken = tokens ? readString(tokens, "access_token") : undefined;
  if (!tokens || !accessToken) return undefined;
  return { slug, source: home, accessToken, accountId: readString(tokens, "account_id"), configDir: contractHome(home) };
}

async function readOpencodeDbCredentials(dbPath: string): Promise<CodexCredential[]> {
  try {
    await access(dbPath, fsConstants.R_OK);
  } catch {
    return [];
  }
  let sqlite: typeof import("node:sqlite");
  try {
    sqlite = await import("node:sqlite");
  } catch {
    return [];
  }
  const out: CodexCredential[] = [];
  const configDir = contractHome(path.resolve(dbPath));
  let db: InstanceType<typeof sqlite.DatabaseSync> | undefined;
  try {
    db = new sqlite.DatabaseSync(dbPath, { readOnly: true });
    const rows = db
      .prepare("SELECT integration_id, method_id, value FROM credential WHERE integration_id IN ('codex', 'openai')")
      .all();
    const nowMs = Date.now();
    for (const row of rows) {
      const integration = typeof row["integration_id"] === "string" ? row["integration_id"] : "openai";
      const columnMethod = typeof row["method_id"] === "string" ? row["method_id"] : undefined;
      const rawValue = row["value"];
      if (typeof rawValue !== "string") continue;
      let value: unknown;
      try {
        value = JSON.parse(rawValue);
      } catch {
        continue;
      }
      if (!isRecord(value)) continue;
      const method = columnMethod ?? readString(value, "methodID");
      if (method === TOKEN_SHARING_METHOD || readString(value, "methodID") === TOKEN_SHARING_METHOD) continue;
      const accessToken = readString(value, "access");
      if (!accessToken) continue;
      const expires = readNumber(value, "expires");
      if (expires !== undefined && expires > 0 && expires < nowMs) continue;
      const metadata = readRecord(value, "metadata");
      out.push({
        slug: `opencode-${integration}`,
        source: `opencode.db:${integration}`,
        accessToken,
        accountId: metadata ? (readString(metadata, "accountID") ?? readString(metadata, "accountId")) : undefined,
        email: metadata ? readString(metadata, "email") : undefined,
        configDir,
      });
    }
  } catch {
    return out;
  } finally {
    try {
      db?.close();
    } catch {
      // ignore close errors
    }
  }
  return out;
}

function credentialKey(cred: CodexCredential): string {
  if (cred.accountId) return `account:${cred.accountId}`;
  return `token:${createHash("sha256").update(cred.accessToken).digest("hex").slice(0, 16)}`;
}

async function discoverCodexCredentials(options: OpenAIProbeOptions): Promise<CodexCredential[]> {
  const homes: Array<{ dir: string; slug: string }> = [{ dir: path.join(os.homedir(), ".codex"), slug: "codex-default" }];
  for (const extra of options.codexHomes ?? []) {
    const dir = expandHome(extra);
    if (homes.some((h) => h.dir === dir)) continue;
    homes.push({ dir, slug: `codex-${path.basename(dir).replace(/^\./, "") || "home"}` });
  }
  const fromHomes = await Promise.all(homes.map((h) => readCodexHome(h.dir, h.slug)));
  const dbPath =
    options.opencodeDbPath === null
      ? undefined
      : (options.opencodeDbPath ?? path.join(os.homedir(), ".local", "share", "opencode", "opencode.db"));
  const fromDb = dbPath ? await readOpencodeDbCredentials(dbPath) : [];

  const seen = new Set<string>();
  const usedSlugs = new Set<string>();
  const out: CodexCredential[] = [];
  for (const cred of [...fromHomes, ...fromDb]) {
    if (!cred) continue;
    const key = credentialKey(cred);
    if (seen.has(key)) continue;
    seen.add(key);
    let slug = cred.slug;
    for (let n = 2; usedSlugs.has(slug); n++) slug = `${cred.slug}-${n}`;
    usedSlugs.add(slug);
    out.push({ ...cred, slug });
  }
  return out;
}

// ---------------------------------------------------------------------------
// Live probe
// ---------------------------------------------------------------------------

interface OpenAIRaw {
  readonly usage: unknown;
  readonly credits: unknown;
}

function buildHeaders(cred: CodexCredential): Record<string, string> {
  return {
    Authorization: `Bearer ${cred.accessToken}`,
    "Content-Type": "application/json",
    "OpenAI-Beta": "codex-1",
    Originator: "Codex Desktop",
    ...(cred.accountId ? { "ChatGPT-Account-Id": cred.accountId } : {}),
  };
}

async function fetchCredits(cred: CodexCredential, timeoutMs: number, fetchImpl: typeof fetch): Promise<unknown> {
  try {
    const res = await fetchImpl(OPENAI_RESET_CREDITS_URL, {
      method: "GET",
      headers: buildHeaders(cred),
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (!res.ok) return undefined;
    return await res.json();
  } catch {
    return undefined;
  }
}

async function fetchOpenAIUsage(
  cred: CodexCredential,
  timeoutMs: number,
  fetchImpl: typeof fetch,
): Promise<ProbeAttempt<OpenAIRaw>> {
  const creditsPromise = fetchCredits(cred, timeoutMs, fetchImpl);
  let res: Response;
  try {
    res = await fetchImpl(OPENAI_USAGE_URL, {
      method: "GET",
      headers: buildHeaders(cred),
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    await creditsPromise;
    return { ok: false, error: `Usage request failed: ${errorMessage(err)}` };
  }
  if (res.status === 429) {
    await creditsPromise;
    return {
      ok: false,
      error: "Rate limited by ChatGPT usage API (HTTP 429)",
      rateLimited: true,
      retryAfterMs: parseRetryAfterMs(res.headers.get("retry-after")),
    };
  }
  if (res.status === 401 || res.status === 403) {
    await creditsPromise;
    return { ok: false, error: `Authentication failed (HTTP ${res.status}); sign in again with Codex` };
  }
  if (!res.ok) {
    await creditsPromise;
    return { ok: false, error: `Usage request failed (HTTP ${res.status})` };
  }
  let usage: unknown;
  try {
    usage = await res.json();
  } catch {
    await creditsPromise;
    return { ok: false, error: "Usage response was not valid JSON" };
  }
  return { ok: true, value: { usage, credits: await creditsPromise } };
}

async function probeOneOpenAIAccount(cred: CodexCredential, options: OpenAIProbeOptions): Promise<AccountQuota> {
  const id = `openai:${cred.slug}`;
  const previous = options.previousAccounts?.get(id);
  const runtime = getProbeRuntime<OpenAIRaw>(OPENAI_RUNTIME_KEY);
  const result = await runProbeSlot(runtime, credentialKey(cred), options.force === true, () =>
    fetchOpenAIUsage(cred, options.timeoutMs ?? DEFAULT_TIMEOUT_MS, options.fetchImpl ?? fetch),
  );
  const checkedAt = new Date(result.checkedAtMs).toISOString();
  const email = cred.email ?? previous?.email;
  const base = {
    id,
    slug: cred.slug,
    provider: "openai" as const,
    label: `ChatGPT · ${email ?? cred.slug}`,
    ...(email ? { email } : {}),
    ...(previous?.plan ? { plan: previous.plan } : {}),
    configDir: cred.configDir,
    active: previous?.active ?? false,
    pinned: previous?.pinned ?? false,
    checkedAt,
  };
  if (!result.ok) {
    const backoffUntil = result.backoffUntilMs !== undefined ? new Date(result.backoffUntilMs).toISOString() : undefined;
    return withPreservedWindows(base, previous, result.error, backoffUntil, options.thresholds);
  }
  const parsed = parseOpenAIUsageResponse(result.value.usage, result.value.credits, checkedAt, options.thresholds);
  const parsedEmail = parsed.email ?? email;
  return {
    ...base,
    label: `ChatGPT · ${parsedEmail ?? cred.slug}`,
    ...(parsedEmail ? { email: parsedEmail } : {}),
    ...(parsed.plan ? { plan: parsed.plan } : {}),
    windows: parsed.windows,
    ...(parsed.resetCredits ? { resetCredits: parsed.resetCredits } : {}),
    status: computeAccountStatus(parsed.windows, undefined, options.thresholds),
  };
}

/** Probe every discovered ChatGPT/Codex account. Never rejects. */
export async function probeOpenAIAccounts(options: OpenAIProbeOptions): Promise<AccountQuota[]> {
  const creds = await discoverCodexCredentials(options);
  return Promise.all(creds.map((c) => probeOneOpenAIAccount(c, options)));
}