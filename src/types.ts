export type ProviderKind = "anthropic" | "openai" | "antigravity";

export type WindowKind = "session" | "weekly" | "monthly" | "model" | "other";

export type AccountLifecycleState =
  | "healthy"
  | "warning"
  | "exhausted"
  | "unavailable"
  | "unknown";

export interface UsageWindow {
  /** Stable per-provider window ID: e.g. "five_hour", "seven_day", "primary", "gemini-5h". */
  readonly id: string;
  readonly kind: WindowKind;
  readonly label: string;
  /** Group name when a provider partitions quotas by model family (e.g. Antigravity). */
  readonly group?: string;
  /** Percentage used, clamped to 0..100. */
  readonly usedPercent: number;
  /** Optional higher-precision used percentage if reported. */
  readonly usedPercentPrecise?: number;
  /** ISO-8601 timestamp when this window resets. */
  readonly resetsAt?: string;
  /** Window duration in minutes when known (300 for 5h, 10080 for 7d). */
  readonly windowDurationMins?: number;
  /** True when usedPercent >= exhaustion threshold or provider reports limit reached. */
  readonly exhausted: boolean;
}

export interface ResetCreditsInfo {
  readonly availableCount: number;
  readonly nextExpiresAt?: string;
  readonly nextCreditId?: string;
}

export interface AccountQuota {
  /** Stable account ID, e.g. "anthropic:centeva", "openai:codex-default", "antigravity:default". */
  readonly id: string;
  /** Short slug used in commands/priority lists, e.g. "centeva", "kraken", "rynfar". */
  readonly slug: string;
  readonly provider: ProviderKind;
  readonly label: string;
  readonly email?: string;
  readonly plan?: string;
  readonly tier?: string;
  readonly organizationName?: string;
  /** Config folder or credential source path for this account (e.g. ~/.config/opencode/claude-accounts/centeva, ~/.codex, ~/.gemini/antigravity). */
  readonly configDir?: string;
  /** Priority rank (0 = highest) for rotatable accounts. */
  readonly priority?: number;
  /** True if this account is currently first/active for its rotatable provider. */
  readonly active: boolean;
  /** True if pinned manually by user or agent. */
  readonly pinned: boolean;
  readonly status: AccountLifecycleState;
  readonly checkedAt: string;
  readonly windows: readonly UsageWindow[];
  readonly resetCredits?: ResetCreditsInfo;
  readonly error?: string;
  /** ISO-8601 timestamp until which probing is backed off after a 429/error. */
  readonly backoffUntil?: string;
}

export interface RotationPolicy {
  /** Preferred priority order of Claude account slugs, highest first (e.g. ["centeva", "kraken", "rynfar"]). */
  readonly claudeOrder: readonly string[];
  /** Automatically demote an exhausted account behind healthy fallbacks. */
  readonly autoRotate: boolean;
  /** Automatically promote a higher-priority account back to #1 once its exhausted window resets. */
  readonly autoReturnOnReset: boolean;
  /** Percentage at or above which a window is treated as exhausted (default: 100). */
  readonly exhaustThresholdPercent: number;
  /** Percentage at or above which a window is shown in warning state (default: 80). */
  readonly warningThresholdPercent: number;
  /** Background polling interval in seconds (default: 120, minimum 30). */
  readonly pollIntervalSeconds: number;
  /** Optional manually pinned Claude account slug (overrides auto-rotation while set). */
  readonly pinnedClaudeAccount: string | null;
}

export type LifecycleEventKind =
  | "window_warning"
  | "window_exhausted"
  | "window_reset"
  | "auto_rotated"
  | "auto_returned"
  | "manual_promoted"
  | "manual_reordered"
  | "pin_changed"
  | "policy_updated"
  | "probe_failed"
  | "probe_recovered";

export interface LifecycleEvent {
  readonly id: string;
  readonly timestamp: string;
  readonly kind: LifecycleEventKind;
  readonly provider: ProviderKind;
  readonly accountId?: string;
  readonly accountSlug?: string;
  readonly windowId?: string;
  readonly summary: string;
  readonly details?: Record<string, string | number | boolean | null>;
}

export interface ProviderManagerSnapshot {
  readonly version: number;
  readonly updatedAt: string;
  readonly polling: boolean;
  readonly accounts: readonly AccountQuota[];
  /** Effective live Claude configDir order currently applied in OpenCode. */
  readonly effectiveClaudeOrder: readonly string[];
  /** Currently active (rank 0) Claude account slug, if any. */
  readonly activeClaudeAccount: string | null;
  readonly policy: RotationPolicy;
  /** Next soonest reset timestamp across all accounts (ISO-8601), if known. */
  readonly nextResetAt: string | null;
  /** Recent lifecycle events (newest first, capped). */
  readonly recentEvents: readonly LifecycleEvent[];
}

export interface ProbeOptions {
  /** Force bypass of 60s reuse cache (still respects active 429 rate-limit backoff). */
  readonly force?: boolean;
  /** Optional provider filter. */
  readonly provider?: ProviderKind;
  /** Custom OpenCode config path (defaults to ~/.config/opencode/opencode.json). */
  readonly opencodeConfigPath?: string;
  /** Custom Antigravity CLI executable path (defaults to auto-detected `agy`). */
  readonly agyExecutable?: string;
  /** Extra Codex home directories beyond ~/.codex. */
  readonly codexHomes?: readonly string[];
  /** Request timeout in ms. */
  readonly timeoutMs?: number;
}

export const DEFAULT_ROTATION_POLICY: RotationPolicy = {
  claudeOrder: ["centeva", "kraken", "rynfar"],
  autoRotate: true,
  autoReturnOnReset: true,
  exhaustThresholdPercent: 100,
  warningThresholdPercent: 80,
  pollIntervalSeconds: 120,
  pinnedClaudeAccount: null,
};