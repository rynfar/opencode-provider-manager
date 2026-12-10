import type { Info, ToolEditor } from "@opencode/plugin/promise/tool";
import type { Registration, Transform } from "@opencode/plugin/promise/registration";
import type { HistoryResult, PolicyPatch } from "./manager.js";
import type { ProviderKind, ProviderManagerSnapshot } from "./types.js";

export const PROVIDERS_NAMESPACE = "providers";

export const PROVIDERS_NAMESPACE_DESCRIPTION =
  "Inspect subscription usage limits, reset countdowns, and lifecycle across Anthropic (Claude Agent), OpenAI (Codex), and Google Antigravity, and manage Claude multi-account rotation.";

/** The subset of ProviderManager the tools call (kept structural so tests can pass fakes). */
export interface ProviderToolsBackend {
  getSnapshot(opts?: { refreshIfStale?: boolean }): Promise<ProviderManagerSnapshot>;
  refresh(opts?: { provider?: ProviderKind; force?: boolean }): Promise<ProviderManagerSnapshot>;
  reorder(order: readonly string[], clearPin?: boolean): Promise<ProviderManagerSnapshot>;
  promote(account: string, pin?: boolean): Promise<ProviderManagerSnapshot>;
  unpin(): Promise<ProviderManagerSnapshot>;
  setPolicy(patch: PolicyPatch): Promise<ProviderManagerSnapshot>;
  getHistory(opts?: { limit?: number; provider?: ProviderKind }): Promise<HistoryResult>;
}

export interface ProviderToolsHost {
  readonly tool: { readonly transform: Transform<ToolEditor> };
}

/* ------------------------------------------------------------------ */
/* Input parsing                                                       */
/* ------------------------------------------------------------------ */

type JsonObject = Record<string, unknown>;

function asObject(input: unknown): JsonObject {
  return typeof input === "object" && input !== null && !Array.isArray(input) ? { ...input } : {};
}

function optBool(obj: JsonObject, key: string): boolean | undefined {
  const v = obj[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "boolean") throw new Error(`\`${key}\` must be a boolean`);
  return v;
}

function optNumber(obj: JsonObject, key: string): number | undefined {
  const v = obj[key];
  if (v === undefined || v === null) return undefined;
  if (typeof v !== "number" || !Number.isFinite(v)) throw new Error(`\`${key}\` must be a number`);
  return v;
}

function optProvider(obj: JsonObject): ProviderKind | undefined {
  const v = obj["provider"];
  if (v === undefined || v === null) return undefined;
  if (v === "anthropic" || v === "openai" || v === "antigravity") return v;
  throw new Error("`provider` must be one of: anthropic, openai, antigravity");
}

function reqString(obj: JsonObject, key: string): string {
  const v = obj[key];
  if (typeof v !== "string" || v.trim() === "") throw new Error(`\`${key}\` is required`);
  return v;
}

function reqStringArray(obj: JsonObject, key: string): string[] {
  const v = obj[key];
  if (!Array.isArray(v) || v.length === 0 || !v.every((s): s is string => typeof s === "string")) {
    throw new Error(`\`${key}\` must be a non-empty array of account slugs`);
  }
  return v;
}

function filterSnapshot(snapshot: ProviderManagerSnapshot, provider: ProviderKind | undefined): ProviderManagerSnapshot {
  if (!provider) return snapshot;
  return {
    ...snapshot,
    accounts: snapshot.accounts.filter((a) => a.provider === provider),
    recentEvents: snapshot.recentEvents.filter((e) => e.provider === provider),
  };
}

function textResult(value: unknown): { content: { type: "text"; text: string }[] } {
  return { content: [{ type: "text", text: JSON.stringify(value, null, 2) }] };
}

/* ------------------------------------------------------------------ */
/* Schemas                                                             */
/* ------------------------------------------------------------------ */

const providerSchema = {
  type: "string",
  enum: ["anthropic", "openai", "antigravity"],
  description: "Limit to one provider.",
};

const options = { namespace: PROVIDERS_NAMESPACE, codemode: true } as const;

/** Builds the `providers` tool definitions bound to a backend. */
export function buildProviderTools(backend: ProviderToolsBackend): Info[] {
  return [
    {
      name: "status",
      description:
        "Current usage limits, reset times, lifecycle status and Claude rotation order for every subscription account.",
      input: {
        type: "object",
        properties: {
          provider: providerSchema,
          refreshIfStale: {
            type: "boolean",
            description: "Probe providers first when the last check is older than the poll interval.",
          },
        },
        additionalProperties: false,
      },
      options,
      execute: async (input) => {
        const o = asObject(input);
        const refreshIfStale = optBool(o, "refreshIfStale");
        const snapshot = await backend.getSnapshot(refreshIfStale !== undefined ? { refreshIfStale } : {});
        return textResult(filterSnapshot(snapshot, optProvider(o)));
      },
    },
    {
      name: "refresh",
      description: "Probe providers for fresh usage limits now and return the updated status.",
      input: {
        type: "object",
        properties: {
          provider: providerSchema,
          force: {
            type: "boolean",
            description: "Bypass the 60s probe cache (default true). Active rate-limit backoff is still respected.",
          },
        },
        additionalProperties: false,
      },
      options,
      execute: async (input) => {
        const o = asObject(input);
        const provider = optProvider(o);
        const snapshot = await backend.refresh({
          force: optBool(o, "force") ?? true,
          ...(provider !== undefined ? { provider } : {}),
        });
        return textResult(filterSnapshot(snapshot, provider));
      },
    },
    {
      name: "reorder",
      description:
        "Set the preferred Claude account priority order (highest first). Unlisted accounts keep their relative order after the listed ones.",
      input: {
        type: "object",
        properties: {
          order: {
            type: "array",
            items: { type: "string" },
            minItems: 1,
            description: 'Claude account slugs, e.g. ["centeva", "kraken", "rynfar"].',
          },
          clearPin: { type: "boolean", description: "Also clear any manual pin." },
        },
        required: ["order"],
        additionalProperties: false,
      },
      options,
      execute: async (input) => {
        const o = asObject(input);
        return textResult(await backend.reorder(reqStringArray(o, "order"), optBool(o, "clearPin") ?? false));
      },
    },
    {
      name: "promote",
      description: "Move a Claude account to #1 priority, optionally pinning it so automatic rotation leaves it active.",
      input: {
        type: "object",
        properties: {
          account: { type: "string", description: "Claude account slug, e.g. centeva." },
          pin: { type: "boolean", description: "Pin the account as active until unpinned." },
        },
        required: ["account"],
        additionalProperties: false,
      },
      options,
      execute: async (input) => {
        const o = asObject(input);
        return textResult(await backend.promote(reqString(o, "account"), optBool(o, "pin") ?? false));
      },
    },
    {
      name: "unpin",
      description: "Clear the manual Claude pin so automatic rotation and return-on-reset resume.",
      input: { type: "object", properties: {}, additionalProperties: false },
      options,
      execute: async () => textResult(await backend.unpin()),
    },
    {
      name: "policy",
      description:
        "Inspect the rotation policy (call with no fields) or update it. Returns the updated status including the policy.",
      input: {
        type: "object",
        properties: {
          autoRotate: { type: "boolean", description: "Demote exhausted Claude accounts behind healthy ones." },
          autoReturnOnReset: {
            type: "boolean",
            description: "Return to a higher-priority account as soon as its limit resets.",
          },
          exhaustThresholdPercent: { type: "number", minimum: 1, maximum: 100 },
          warningThresholdPercent: { type: "number", minimum: 1, maximum: 100 },
          pollIntervalSeconds: { type: "number", minimum: 30, maximum: 86400 },
          pinnedClaudeAccount: {
            anyOf: [{ type: "string" }, { type: "null" }],
            description: "Claude account slug to pin, or null to unpin.",
          },
        },
        additionalProperties: false,
      },
      options,
      execute: async (input) => {
        const o = asObject(input);
        const patch: { -readonly [K in keyof PolicyPatch]: PolicyPatch[K] } = {};
        const autoRotate = optBool(o, "autoRotate");
        if (autoRotate !== undefined) patch.autoRotate = autoRotate;
        const autoReturnOnReset = optBool(o, "autoReturnOnReset");
        if (autoReturnOnReset !== undefined) patch.autoReturnOnReset = autoReturnOnReset;
        const exhaust = optNumber(o, "exhaustThresholdPercent");
        if (exhaust !== undefined) patch.exhaustThresholdPercent = exhaust;
        const warning = optNumber(o, "warningThresholdPercent");
        if (warning !== undefined) patch.warningThresholdPercent = warning;
        const poll = optNumber(o, "pollIntervalSeconds");
        if (poll !== undefined) patch.pollIntervalSeconds = poll;
        if ("pinnedClaudeAccount" in o) {
          const pin = o["pinnedClaudeAccount"];
          if (pin !== null && typeof pin !== "string") throw new Error("`pinnedClaudeAccount` must be a string or null");
          patch.pinnedClaudeAccount = pin;
        }
        const snapshot =
          Object.keys(patch).length === 0 ? await backend.getSnapshot() : await backend.setPolicy(patch);
        return textResult(snapshot);
      },
    },
    {
      name: "history",
      description: "Recent lifecycle events (limit warnings, exhaustion, resets, rotations), newest first.",
      input: {
        type: "object",
        properties: {
          limit: { type: "number", minimum: 1, maximum: 200, description: "Max events (default 50)." },
          provider: providerSchema,
        },
        additionalProperties: false,
      },
      options,
      execute: async (input) => {
        const o = asObject(input);
        const limit = optNumber(o, "limit");
        const provider = optProvider(o);
        return textResult(
          await backend.getHistory({
            ...(limit !== undefined ? { limit } : {}),
            ...(provider !== undefined ? { provider } : {}),
          }),
        );
      },
    },
  ];
}

/** Registers the `providers` Code Mode namespace and its tools. */
export function registerProviderTools(host: ProviderToolsHost, backend: ProviderToolsBackend): Promise<Registration> {
  const defs = buildProviderTools(backend);
  return host.tool.transform((editor) => {
    editor.namespace({ name: PROVIDERS_NAMESPACE, description: PROVIDERS_NAMESPACE_DESCRIPTION });
    for (const def of defs) editor.add(def);
  });
}