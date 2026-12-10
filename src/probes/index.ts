import type { AccountQuota } from "../types.js";
import { probeAnthropicAccounts } from "./anthropic.js";
import { probeOpenAIAccounts } from "./openai.js";
import { probeAntigravityAccount } from "./antigravity.js";
import { errorMessage } from "./shared.js";
import type { ProbeAllOptions } from "./shared.js";

export * from "./shared.js";

// ---------------------------------------------------------------------------
// Aggregate probe
// ---------------------------------------------------------------------------

function previousForProvider(
  previous: ReadonlyMap<string, AccountQuota> | undefined,
  provider: AccountQuota["provider"],
  error: string,
): AccountQuota[] {
  if (!previous) return [];
  const out: AccountQuota[] = [];
  for (const account of previous.values()) {
    if (account.provider === provider) out.push({ ...account, error });
  }
  return out;
}

/** Probe every provider in parallel. Individual provider failures never reject the whole call. */
export async function probeAllProviders(options: ProbeAllOptions): Promise<AccountQuota[]> {
  const wants = (p: AccountQuota["provider"]): boolean => options.provider === undefined || options.provider === p;
  const tasks: Array<{ provider: AccountQuota["provider"]; run: Promise<AccountQuota[]> }> = [];

  if (wants("anthropic")) {
    tasks.push({
      provider: "anthropic",
      run: probeAnthropicAccounts({
        configDirs: options.claudeConfigDirs,
        opencodeConfigPath: options.opencodeConfigPath,
        force: options.force,
        timeoutMs: options.timeoutMs,
        thresholds: options.thresholds,
        previousAccounts: options.previousAccounts,
      }),
    });
  }
  if (wants("openai")) {
    tasks.push({
      provider: "openai",
      run: probeOpenAIAccounts({
        codexHomes: options.codexHomes,
        force: options.force,
        timeoutMs: options.timeoutMs,
        thresholds: options.thresholds,
        previousAccounts: options.previousAccounts,
      }),
    });
  }
  if (wants("antigravity")) {
    tasks.push({
      provider: "antigravity",
      run: probeAntigravityAccount({
        agyExecutable: options.agyExecutable,
        force: options.force,
        timeoutMs: options.timeoutMs,
        thresholds: options.thresholds,
        previousAccounts: options.previousAccounts,
      }).then((a) => [a]),
    });
  }

  const settled = await Promise.allSettled(tasks.map((t) => t.run));
  const accounts: AccountQuota[] = [];
  settled.forEach((result, i) => {
    const task = tasks[i];
    if (!task) return;
    if (result.status === "fulfilled") {
      accounts.push(...result.value);
    } else {
      accounts.push(...previousForProvider(options.previousAccounts, task.provider, `Probe failed: ${errorMessage(result.reason)}`));
    }
  });
  return accounts;
}

export {
  probeAnthropicAccounts,
  parseAnthropicUsageResponse,
  resolveClaudeConfigDirs,
  claudeKeychainServiceName,
  expandHome,
} from "./anthropic.js";
export type { AnthropicProbeOptions, AnthropicUsageParsed } from "./anthropic.js";
export { probeOpenAIAccounts, parseOpenAIUsageResponse, humanizeOpenAIPlan } from "./openai.js";
export type { OpenAIProbeOptions, OpenAIUsageParsed } from "./openai.js";
export { probeAntigravityAccount, parseAntigravityUsageOutput, resolveAgyExecutable } from "./antigravity.js";
export type { AntigravityProbeOptions, AntigravityUsageParsed } from "./antigravity.js";