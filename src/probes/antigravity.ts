import { execFile } from "node:child_process";
import { constants as fsConstants } from "node:fs";
import { access, stat } from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { AccountQuota, UsageWindow, WindowKind } from "../types.js";
import {
  clampPercent,
  computeAccountStatus,
  getProbeRuntime,
  isRecord,
  readNumber,
  readRecord,
  readString,
  round1,
  runProbeSlot,
  toIso,
  withPreservedWindows,
} from "./shared.js";
import type { ProbeAttempt, QuotaThresholds } from "./shared.js";

const ANTIGRAVITY_RUNTIME_KEY = Symbol.for("opencode-provider-manager/antigravity-probe-state/v1");
const DEFAULT_TIMEOUT_MS = 15_000;
export const AGY_NOT_FOUND_ERROR = "Antigravity CLI (agy) not found";

export interface AntigravityProbeOptions {
  readonly agyExecutable?: string;
  readonly force?: boolean;
  readonly timeoutMs?: number;
  readonly thresholds: QuotaThresholds;
  readonly previousAccounts?: ReadonlyMap<string, AccountQuota>;
}

export interface AntigravityUsageParsed {
  readonly windows: UsageWindow[];
  /** Set when the CLI output could not be understood or reported a failure. */
  readonly error?: string;
}

// ---------------------------------------------------------------------------
// Pure parser
// ---------------------------------------------------------------------------

/** "Gemini Models" -> "Gemini"; "Claude and GPT models" -> "Claude/GPT". */
function shortGroupName(name: string): string {
  const trimmed = name.replace(/\s+models?$/i, "").trim();
  return (trimmed || name).replace(/\s+and\s+/gi, "/");
}

function windowMeta(window: string | undefined): { kind: WindowKind; label: string; mins?: number } {
  switch (window) {
    case "weekly":
      return { kind: "weekly", label: "Weekly", mins: 10080 };
    case "5h":
      return { kind: "session", label: "5h", mins: 300 };
    default:
      return { kind: "other", label: window ?? "Limit" };
  }
}

function extractJson(raw: string): unknown {
  const start = raw.indexOf("{");
  const end = raw.lastIndexOf("}");
  if (start < 0 || end <= start) return undefined;
  try {
    return JSON.parse(raw.slice(start, end + 1));
  } catch {
    return undefined;
  }
}

/** Parse `agy -p /usage --output-format json` stdout. */
export function parseAntigravityUsageOutput(
  rawJson: string,
  checkedAt: string,
  thresholds: QuotaThresholds,
): AntigravityUsageParsed {
  void checkedAt;
  const windows: UsageWindow[] = [];
  const root = extractJson(rawJson);
  if (!isRecord(root)) return { windows, error: "Antigravity usage output was not valid JSON" };
  const command = readRecord(root, "command");
  const data = command ? readRecord(command, "data") : undefined;
  const groups = data?.["groups"];
  if (!Array.isArray(groups)) {
    const status = readString(root, "status");
    return {
      windows,
      error: status && status !== "SUCCESS" ? `Antigravity usage failed (${status})` : "Antigravity usage output had no quota groups",
    };
  }
  for (const group of groups) {
    if (!isRecord(group)) continue;
    const groupName = readString(group, "name") ?? "Models";
    const buckets = group["buckets"];
    if (!Array.isArray(buckets)) continue;
    for (const bucket of buckets) {
      if (!isRecord(bucket)) continue;
      const remaining = readNumber(bucket, "remaining_fraction");
      if (remaining === undefined) continue;
      const windowKey = readString(bucket, "window");
      const meta = windowMeta(windowKey);
      const usedRaw = (1 - remaining) * 100;
      const usedPercent = clampPercent(usedRaw);
      const resetsAt = toIso(bucket["reset_time"]);
      windows.push({
        id: readString(bucket, "id") ?? `${groupName.toLowerCase().replace(/[^a-z0-9]+/g, "-")}-${windowKey ?? "limit"}`,
        kind: meta.kind,
        label: `${shortGroupName(groupName)} · ${meta.label}`,
        group: groupName,
        usedPercent,
        usedPercentPrecise: round1(usedRaw),
        ...(resetsAt ? { resetsAt } : {}),
        ...(meta.mins !== undefined ? { windowDurationMins: meta.mins } : {}),
        exhausted: remaining <= 0 || usedPercent >= thresholds.exhaust,
      });
    }
  }
  return { windows };
}

// ---------------------------------------------------------------------------
// Live probe
// ---------------------------------------------------------------------------

async function isExecutable(file: string): Promise<boolean> {
  try {
    await access(file, fsConstants.X_OK);
    return true;
  } catch {
    return false;
  }
}

/** Explicit path, then $OPENCODE_AGY_PATH, then ~/.local/bin/agy, then `agy` on PATH. */
export async function resolveAgyExecutable(explicit?: string): Promise<string> {
  if (explicit) return explicit;
  const fromEnv = process.env["OPENCODE_AGY_PATH"];
  if (fromEnv) return fromEnv;
  const local = path.join(os.homedir(), ".local", "bin", "agy");
  if (await isExecutable(local)) return local;
  return "agy";
}

/** Contract an absolute path under the home directory to `~/...` form. */
function contractHome(p: string): string {
  const home = os.homedir();
  if (p === home) return "~";
  if (p.startsWith(home + path.sep)) return `~/${p.slice(home.length + 1).split(path.sep).join("/")}`;
  return p;
}

async function isDirectory(dir: string): Promise<boolean> {
  try {
    return (await stat(dir)).isDirectory();
  } catch {
    return false;
  }
}

/** `~/.gemini/antigravity` when present, else the contracted path of the resolved `agy` executable. */
async function resolveAntigravityConfigDir(agyPath: string): Promise<string> {
  const dataDir = path.join(os.homedir(), ".gemini", "antigravity");
  if (await isDirectory(dataDir)) return contractHome(dataDir);
  return path.isAbsolute(agyPath) ? contractHome(agyPath) : agyPath;
}

function runAgy(agyPath: string, timeoutMs: number): Promise<ProbeAttempt<string>> {
  return new Promise((resolve) => {
    execFile(
      agyPath,
      ["-p", "/usage", "--output-format", "json"],
      { timeout: timeoutMs, maxBuffer: 1024 * 1024, encoding: "utf8", cwd: os.tmpdir() },
      (err, stdout) => {
        if (err) {
          const code = "code" in err ? err.code : undefined;
          if (code === "ENOENT") resolve({ ok: false, error: AGY_NOT_FOUND_ERROR });
          else if (err.killed) resolve({ ok: false, error: `Antigravity CLI timed out after ${timeoutMs}ms` });
          else resolve({ ok: false, error: `Antigravity CLI failed${typeof code === "number" ? ` (exit ${code})` : ""}` });
          return;
        }
        resolve({ ok: true, value: stdout });
      },
    );
  });
}

/** Probe the local Antigravity CLI quota. Never rejects. */
export async function probeAntigravityAccount(options: AntigravityProbeOptions): Promise<AccountQuota> {
  const id = "antigravity:default";
  const previous = options.previousAccounts?.get(id);
  const agyPath = await resolveAgyExecutable(options.agyExecutable);
  const configDir = await resolveAntigravityConfigDir(agyPath);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const runtime = getProbeRuntime<string>(ANTIGRAVITY_RUNTIME_KEY);
  const result = await runProbeSlot(runtime, agyPath, options.force === true, () => runAgy(agyPath, timeoutMs));
  const checkedAt = new Date(result.checkedAtMs).toISOString();
  const base = {
    id,
    slug: "default",
    provider: "antigravity" as const,
    label: "Antigravity",
    configDir,
    active: previous?.active ?? false,
    pinned: previous?.pinned ?? false,
    checkedAt,
  };
  if (!result.ok) {
    const backoffUntil = result.backoffUntilMs !== undefined ? new Date(result.backoffUntilMs).toISOString() : undefined;
    const keep = result.error === AGY_NOT_FOUND_ERROR ? undefined : previous;
    return withPreservedWindows(base, keep, result.error, backoffUntil, options.thresholds);
  }
  const parsed = parseAntigravityUsageOutput(result.value, checkedAt, options.thresholds);
  if (parsed.error !== undefined) {
    return withPreservedWindows(base, previous, parsed.error, undefined, options.thresholds);
  }
  return {
    ...base,
    windows: parsed.windows,
    status: computeAccountStatus(parsed.windows, undefined, options.thresholds),
  };
}