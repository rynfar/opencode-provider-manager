import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import type {
  AccountQuota,
  LifecycleEvent,
  LifecycleEventKind,
  ProviderKind,
  RotationPolicy,
  UsageWindow,
} from "./types.js";

/* ------------------------------------------------------------------ */
/* Path helpers                                                        */
/* ------------------------------------------------------------------ */

export const CLAUDE_AGENT_PROVIDER_KEY = "claude-agent";

/** Small buffer added to reset wakeups so the provider has flipped the window. */
export const RESET_WAKEUP_BUFFER_MS = 5_000;

export function defaultOpencodeConfigPath(): string {
  return path.join(os.homedir(), ".config", "opencode", "opencode.json");
}

export function expandHome(p: string): string {
  if (p === "~") return os.homedir();
  if (p.startsWith("~/") || p.startsWith("~\\")) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

export function contractHome(p: string): string {
  const home = os.homedir();
  if (p === home) return "~";
  const prefix = home.endsWith(path.sep) ? home : home + path.sep;
  if (p.startsWith(prefix)) {
    return "~/" + p.slice(prefix.length).split(path.sep).join("/");
  }
  return p;
}

/** Extracts a clean lowercase slug from a configDir path ("~/.../claude-accounts/Centeva/" -> "centeva"). */
export function slugFromConfigDir(dir: string): string {
  const trimmed = dir.trim().replace(/[\\/]+$/, "");
  const base = trimmed.split(/[\\/]/).pop() ?? "";
  return base
    .replace(/^\.+/, "")
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, "-")
    .replace(/^-+|-+$/g, "");
}

export function normalizeSlug(slug: string): string {
  return slug.trim().toLowerCase();
}

function dedupeSlugs(slugs: readonly string[]): string[] {
  const out: string[] = [];
  const seen = new Set<string>();
  for (const raw of slugs) {
    const s = normalizeSlug(raw);
    if (!s || seen.has(s)) continue;
    seen.add(s);
    out.push(s);
  }
  return out;
}

function arraysEqual(a: readonly unknown[], b: readonly unknown[]): boolean {
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) if (a[i] !== b[i]) return false;
  return true;
}

/* ------------------------------------------------------------------ */
/* OpenCode config (opencode.json) helpers                             */
/* ------------------------------------------------------------------ */

type JsonObject = Record<string, unknown>;

function isJsonObject(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function claudeSettings(config: unknown): JsonObject | null {
  if (!isJsonObject(config)) return null;
  const providers = config["providers"];
  if (!isJsonObject(providers)) return null;
  const claude = providers[CLAUDE_AGENT_PROVIDER_KEY];
  if (!isJsonObject(claude)) return null;
  const settings = claude["settings"];
  return isJsonObject(settings) ? settings : null;
}

function extractConfigDirs(config: unknown): string[] {
  const dir = claudeSettings(config)?.["configDir"];
  if (typeof dir === "string") return dir.trim() ? [dir] : [];
  if (Array.isArray(dir)) {
    return dir.filter((d): d is string => typeof d === "string" && d.trim().length > 0);
  }
  return [];
}

/** Reads `providers["claude-agent"].settings.configDir` (string or string[]); returns [] when missing/unreadable. */
export async function readClaudeConfigDirs(configPath?: string): Promise<string[]> {
  const file = configPath ?? defaultOpencodeConfigPath();
  let raw: string;
  try {
    raw = await fs.readFile(file, "utf8");
  } catch {
    return [];
  }
  try {
    return extractConfigDirs(JSON.parse(raw));
  } catch {
    return [];
  }
}

async function resolveWriteTarget(file: string): Promise<string> {
  try {
    return await fs.realpath(file);
  } catch {
    return file;
  }
}

function isErrnoCode(err: unknown, code: string): boolean {
  return typeof err === "object" && err !== null && "code" in err && err.code === code;
}

/** Atomically writes text: temp file in the same directory (given mode), then rename over the target. */
export async function atomicWriteFile(file: string, content: string, mode: number): Promise<void> {
  await fs.mkdir(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp.${process.pid}.${randomBytes(6).toString("hex")}`;
  try {
    await fs.writeFile(tmp, content, { encoding: "utf8", mode });
    await fs.chmod(tmp, mode);
    await fs.rename(tmp, file);
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined);
    throw err;
  }
}

/**
 * Updates ONLY `providers["claude-agent"].settings.configDir` in opencode.json, preserving every other key.
 * Returns false (and does not touch the file) when the order is already identical.
 * Writes through symlinks to the real file so dotfile-managed configs stay linked.
 */
export async function writeClaudeConfigDirs(
  orderedDirs: readonly string[],
  configPath?: string,
): Promise<boolean> {
  const file = await resolveWriteTarget(configPath ?? defaultOpencodeConfigPath());
  let config: JsonObject = {};
  let mode = 0o644;
  let raw: string | null = null;
  try {
    raw = await fs.readFile(file, "utf8");
    mode = (await fs.stat(file)).mode & 0o777;
  } catch (err) {
    if (!isErrnoCode(err, "ENOENT")) throw err;
  }
  if (raw !== null && raw.trim().length > 0) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(raw);
    } catch {
      throw new Error(`Refusing to rewrite unparseable OpenCode config at ${file}`);
    }
    if (!isJsonObject(parsed)) {
      throw new Error(`Refusing to rewrite non-object OpenCode config at ${file}`);
    }
    config = parsed;
  }

  const next = orderedDirs.filter((d) => d.trim().length > 0);
  const current = extractConfigDirs(config);
  if (arraysEqual(current, next)) return false;

  const providers: JsonObject = isJsonObject(config["providers"]) ? { ...config["providers"] } : {};
  const existingClaude = providers[CLAUDE_AGENT_PROVIDER_KEY];
  const claude: JsonObject = isJsonObject(existingClaude) ? { ...existingClaude } : {};
  const existingSettings = claude["settings"];
  const settings: JsonObject = isJsonObject(existingSettings) ? { ...existingSettings } : {};
  settings["configDir"] = [...next];
  claude["settings"] = settings;
  providers[CLAUDE_AGENT_PROVIDER_KEY] = claude;
  const updated: JsonObject = { ...config, providers };

  await atomicWriteFile(file, JSON.stringify(updated, null, 2) + "\n", mode);
  return true;
}

/** Orders configDirs by an effective slug order; dirs whose slug is not in the order keep their relative position at the end. */
export function orderConfigDirsBySlugs(dirs: readonly string[], order: readonly string[]): string[] {
  const rank = new Map<string, number>();
  order.forEach((s, i) => rank.set(normalizeSlug(s), i));
  return dirs
    .map((dir, idx) => ({ dir, idx, r: rank.get(slugFromConfigDir(dir)) ?? Number.MAX_SAFE_INTEGER }))
    .sort((a, b) => a.r - b.r || a.idx - b.idx)
    .map((x) => x.dir);
}

/* ------------------------------------------------------------------ */
/* Rotation resolver                                                   */
/* ------------------------------------------------------------------ */

export type RotationReason =
  | "auto_rotated"
  | "auto_returned"
  | "pin_changed"
  | "manual_reordered"
  | "none";

export interface EffectiveOrderInput {
  readonly policy: RotationPolicy;
  readonly accounts: readonly AccountQuota[];
  readonly availableSlugs: readonly string[];
  readonly previousEffectiveOrder: readonly string[];
  readonly justResetSlugs?: ReadonlySet<string>;
}

export interface EffectiveOrderResult {
  readonly effectiveOrder: string[];
  readonly changed: boolean;
  readonly reason: RotationReason;
  readonly summary?: string;
  readonly activeAccount: string | null;
}

export function isWindowExhausted(window: UsageWindow, thresholdPercent: number): boolean {
  return window.exhausted || window.usedPercent >= thresholdPercent;
}

export function isAccountExhausted(account: AccountQuota, thresholdPercent: number): boolean {
  return account.windows.some((w) => isWindowExhausted(w, thresholdPercent));
}

/** When an exhausted account becomes usable again: the latest reset among its exhausting windows. */
function accountAvailableAtMs(account: AccountQuota | undefined, thresholdPercent: number): number {
  if (!account) return Number.POSITIVE_INFINITY;
  let latest = Number.NEGATIVE_INFINITY;
  for (const w of account.windows) {
    if (!isWindowExhausted(w, thresholdPercent)) continue;
    const t = w.resetsAt ? Date.parse(w.resetsAt) : Number.NaN;
    if (Number.isNaN(t)) return Number.POSITIVE_INFINITY;
    if (t > latest) latest = t;
  }
  return latest === Number.NEGATIVE_INFINITY ? Number.POSITIVE_INFINITY : latest;
}

/** Preferred order: policy order filtered to available slugs, followed by newly discovered slugs. */
export function normalizePreferredOrder(
  claudeOrder: readonly string[],
  availableSlugs: readonly string[],
): string[] {
  const available = dedupeSlugs(availableSlugs);
  const availableSet = new Set(available);
  const preferred = dedupeSlugs(claudeOrder).filter((s) => availableSet.has(s));
  const preferredSet = new Set(preferred);
  for (const s of available) if (!preferredSet.has(s)) preferred.push(s);
  return preferred;
}

export function computeEffectiveClaudeOrder(input: EffectiveOrderInput): EffectiveOrderResult {
  const { policy } = input;
  const threshold = policy.exhaustThresholdPercent;
  const preferred = normalizePreferredOrder(policy.claudeOrder, input.availableSlugs);
  const previous = dedupeSlugs(input.previousEffectiveOrder);
  const justReset = new Set([...(input.justResetSlugs ?? [])].map(normalizeSlug));

  const bySlug = new Map<string, AccountQuota>();
  for (const a of input.accounts) {
    if (a.provider === "anthropic") bySlug.set(normalizeSlug(a.slug), a);
  }
  const exhaustedSet = new Set<string>();
  for (const s of preferred) {
    const acct = bySlug.get(s);
    if (acct && isAccountExhausted(acct, threshold)) exhaustedSet.add(s);
  }
  const preferredRank = new Map<string, number>();
  preferred.forEach((s, i) => preferredRank.set(s, i));
  const rank = (s: string | null | undefined): number =>
    s ? (preferredRank.get(s) ?? Number.POSITIVE_INFINITY) : Number.POSITIVE_INFINITY;

  const healthy = preferred.filter((s) => !exhaustedSet.has(s));
  const exhausted = preferred
    .filter((s) => exhaustedSet.has(s))
    .sort((a, b) => {
      const ta = accountAvailableAtMs(bySlug.get(a), threshold);
      const tb = accountAvailableAtMs(bySlug.get(b), threshold);
      if (ta !== tb) return ta < tb ? -1 : 1;
      return rank(a) - rank(b);
    });

  const pin = policy.pinnedClaudeAccount ? normalizeSlug(policy.pinnedClaudeAccount) : null;
  const pinActive = pin !== null && preferred.includes(pin);

  let effectiveOrder: string[];
  if (pin !== null && pinActive) {
    const rest = policy.autoRotate ? [...healthy, ...exhausted] : preferred;
    effectiveOrder = [pin, ...rest.filter((s) => s !== pin)];
  } else if (!policy.autoRotate) {
    effectiveOrder = [...preferred];
  } else if (policy.autoReturnOnReset) {
    effectiveOrder = [...healthy, ...exhausted];
  } else {
    const leader = previous[0];
    if (leader !== undefined && healthy.includes(leader)) {
      effectiveOrder = [leader, ...healthy.filter((s) => s !== leader), ...exhausted];
    } else {
      effectiveOrder = [...healthy, ...exhausted];
    }
  }

  const activeAccount = effectiveOrder[0] ?? null;
  const changed = !arraysEqual(previous, effectiveOrder);
  if (!changed) return { effectiveOrder, changed, reason: "none", activeAccount };
  if (previous.length === 0) {
    return {
      effectiveOrder,
      changed,
      reason: "none",
      ...(activeAccount ? { summary: `Claude account order initialized (${activeAccount} active)` } : {}),
      activeAccount,
    };
  }

  const prevLeader = previous[0] ?? null;
  let reason: RotationReason;
  let summary: string;
  if (pinActive && prevLeader !== pin) {
    reason = "pin_changed";
    summary = `Claude account ${pin} pinned as active`;
  } else if (prevLeader !== activeAccount) {
    if (prevLeader !== null && exhaustedSet.has(prevLeader)) {
      reason = "auto_rotated";
      summary = `Rotated Claude from ${prevLeader} to ${activeAccount ?? "none"} (${prevLeader} exhausted)`;
    } else if (
      activeAccount !== null &&
      policy.autoRotate &&
      (justReset.has(activeAccount) || rank(activeAccount) < rank(prevLeader))
    ) {
      reason = "auto_returned";
      summary = `Returned Claude to ${activeAccount} (limit reset)`;
    } else {
      reason = "manual_reordered";
      summary = `Claude active account changed to ${activeAccount ?? "none"}`;
    }
  } else {
    const prevExhaustedCount = previous.filter((s) => exhaustedSet.has(s)).length;
    const shapeChanged = !arraysEqual([...previous].sort(), [...effectiveOrder].sort());
    reason =
      policy.autoRotate && !shapeChanged && prevExhaustedCount > 0 ? "auto_rotated" : "manual_reordered";
    summary = `Claude fallback order updated: ${effectiveOrder.join(" → ")}`;
  }
  return { effectiveOrder, changed, reason, summary, activeAccount };
}

/* ------------------------------------------------------------------ */
/* Reset wakeups                                                       */
/* ------------------------------------------------------------------ */

/**
 * Delay in ms until the soonest future reset (exhausted windows take precedence), plus a 5s buffer.
 * Returns null when no future resets are known.
 */
export function computeNextResetWakeupMs(
  accounts: readonly AccountQuota[],
  nowMs: number,
  exhaustThresholdPercent = 100,
): number | null {
  let soonestExhausted = Number.POSITIVE_INFINITY;
  let soonestAny = Number.POSITIVE_INFINITY;
  for (const a of accounts) {
    for (const w of a.windows) {
      if (!w.resetsAt) continue;
      const t = Date.parse(w.resetsAt);
      if (Number.isNaN(t) || t <= nowMs) continue;
      if (t < soonestAny) soonestAny = t;
      if (isWindowExhausted(w, exhaustThresholdPercent) && t < soonestExhausted) soonestExhausted = t;
    }
  }
  const target = Number.isFinite(soonestExhausted) ? soonestExhausted : soonestAny;
  if (!Number.isFinite(target)) return null;
  return target - nowMs + RESET_WAKEUP_BUFFER_MS;
}

/* ------------------------------------------------------------------ */
/* Policy mutations                                                    */
/* ------------------------------------------------------------------ */

export interface PolicyMutation {
  readonly policy: RotationPolicy;
  readonly event: LifecycleEvent;
}

function policyEvent(
  kind: LifecycleEventKind,
  nowIso: string,
  summary: string,
  extra: { accountSlug?: string; details?: Record<string, string | number | boolean | null> } = {},
): LifecycleEvent {
  const provider: ProviderKind = "anthropic";
  return {
    id: `${kind}:${nowIso}:${extra.accountSlug ?? "policy"}`,
    timestamp: nowIso,
    kind,
    provider,
    ...(extra.accountSlug
      ? { accountSlug: extra.accountSlug, accountId: `anthropic:${extra.accountSlug}` }
      : {}),
    summary,
    ...(extra.details ? { details: extra.details } : {}),
  };
}

export function reorderPolicy(
  policy: RotationPolicy,
  newOrder: readonly string[],
  clearPin: boolean,
  nowIso: string,
): PolicyMutation {
  const requested = dedupeSlugs(newOrder);
  const order = [...requested, ...dedupeSlugs(policy.claudeOrder).filter((s) => !requested.includes(s))];
  const next: RotationPolicy = {
    ...policy,
    claudeOrder: order,
    pinnedClaudeAccount: clearPin ? null : policy.pinnedClaudeAccount,
  };
  return {
    policy: next,
    event: policyEvent("manual_reordered", nowIso, `Claude priority set to ${order.join(" → ")}`, {
      details: { order: order.join(","), pinCleared: clearPin && policy.pinnedClaudeAccount !== null },
    }),
  };
}

export function promotePolicy(
  policy: RotationPolicy,
  slug: string,
  pin: boolean,
  nowIso: string,
): PolicyMutation {
  const s = normalizeSlug(slug);
  const order = [s, ...dedupeSlugs(policy.claudeOrder).filter((x) => x !== s)];
  const next: RotationPolicy = {
    ...policy,
    claudeOrder: order,
    pinnedClaudeAccount: pin ? s : policy.pinnedClaudeAccount === s ? s : null,
  };
  return {
    policy: next,
    event: policyEvent(
      "manual_promoted",
      nowIso,
      pin ? `Promoted and pinned Claude account ${s}` : `Promoted Claude account ${s} to #1`,
      { accountSlug: s, details: { pinned: pin } },
    ),
  };
}

export function unpinPolicy(policy: RotationPolicy, nowIso: string): PolicyMutation {
  const was = policy.pinnedClaudeAccount;
  return {
    policy: { ...policy, pinnedClaudeAccount: null },
    event: policyEvent(
      "pin_changed",
      nowIso,
      was ? `Unpinned Claude account ${was}` : "No Claude account was pinned",
      { ...(was ? { accountSlug: was } : {}), details: { pinned: null } },
    ),
  };
}

function clampNumber(v: unknown, min: number, max: number, fallback: number): number {
  return typeof v === "number" && Number.isFinite(v) ? Math.min(max, Math.max(min, v)) : fallback;
}

/** Sanitizes a full policy (thresholds 1..100, warning <= exhaust, poll >= 30s, deduped order, normalized pin). */
export function sanitizePolicy(policy: RotationPolicy): RotationPolicy {
  const exhaust = clampNumber(policy.exhaustThresholdPercent, 1, 100, 100);
  return {
    claudeOrder: Array.isArray(policy.claudeOrder)
      ? dedupeSlugs(policy.claudeOrder.filter((s): s is string => typeof s === "string"))
      : [],
    autoRotate: policy.autoRotate !== false,
    autoReturnOnReset: policy.autoReturnOnReset !== false,
    exhaustThresholdPercent: exhaust,
    warningThresholdPercent: clampNumber(policy.warningThresholdPercent, 1, exhaust, Math.min(80, exhaust)),
    pollIntervalSeconds: Math.round(clampNumber(policy.pollIntervalSeconds, 30, 86_400, 120)),
    pinnedClaudeAccount:
      typeof policy.pinnedClaudeAccount === "string" && policy.pinnedClaudeAccount.trim()
        ? normalizeSlug(policy.pinnedClaudeAccount)
        : null,
  };
}

export function updatePolicy(
  policy: RotationPolicy,
  patch: Partial<RotationPolicy>,
  nowIso: string,
): PolicyMutation {
  const next = sanitizePolicy({ ...policy, ...patch });
  const keys: (keyof RotationPolicy)[] = [
    "claudeOrder",
    "autoRotate",
    "autoReturnOnReset",
    "exhaustThresholdPercent",
    "warningThresholdPercent",
    "pollIntervalSeconds",
    "pinnedClaudeAccount",
  ];
  const details: Record<string, string | number | boolean | null> = {};
  const changedKeys: string[] = [];
  for (const k of keys) {
    const a = policy[k];
    const b = next[k];
    if (Array.isArray(a) && Array.isArray(b) ? arraysEqual(a, b) : a === b) continue;
    changedKeys.push(k);
    details[k] = typeof b === "object" && b !== null ? b.join(",") : b;
  }
  return {
    policy: next,
    event: policyEvent(
      "policy_updated",
      nowIso,
      changedKeys.length ? `Rotation policy updated: ${changedKeys.join(", ")}` : "Rotation policy unchanged",
      { details },
    ),
  };
}

/* ------------------------------------------------------------------ */
/* Snapshot decoration                                                 */
/* ------------------------------------------------------------------ */

const PROVIDER_SORT: Record<ProviderKind, number> = { anthropic: 0, openai: 1, antigravity: 2 };

/** Sets priority/active/pinned on Claude accounts and sorts: Anthropic by effective order, then OpenAI, then Antigravity. */
export function decorateAccountsWithOrder(
  accounts: readonly AccountQuota[],
  policy: RotationPolicy,
  effectiveClaudeOrder: readonly string[],
): AccountQuota[] {
  const order = dedupeSlugs(effectiveClaudeOrder);
  const pin = policy.pinnedClaudeAccount ? normalizeSlug(policy.pinnedClaudeAccount) : null;
  const preferred = dedupeSlugs(policy.claudeOrder);
  const rankOf = (slug: string): number => {
    const i = order.indexOf(slug);
    if (i >= 0) return i;
    const p = preferred.indexOf(slug);
    return order.length + (p >= 0 ? p : preferred.length);
  };

  const decorated = accounts.map((a, idx): { a: AccountQuota; idx: number } => {
    if (a.provider !== "anthropic") return { a, idx };
    const slug = normalizeSlug(a.slug);
    return {
      a: { ...a, priority: rankOf(slug), active: order[0] === slug, pinned: pin === slug },
      idx,
    };
  });

  return decorated
    .sort((x, y) => {
      const p = PROVIDER_SORT[x.a.provider] - PROVIDER_SORT[y.a.provider];
      if (p !== 0) return p;
      if (x.a.provider === "anthropic") {
        const d = (x.a.priority ?? 0) - (y.a.priority ?? 0);
        if (d !== 0) return d;
      }
      return x.idx - y.idx;
    })
    .map((x) => x.a);
}