import { Plugin } from "@opencode/plugin";
import type { Registration } from "@opencode/plugin/promise/registration";
import { ProviderManagerRpc } from "./rpc.js";
import {
  acquireSharedManager,
  isProviderManagerError,
  releaseSharedManager,
} from "./manager.js";
import type { PolicyPatch, ProviderManagerErrorCode, ProviderManagerOptions } from "./manager.js";
import { registerProviderTools } from "./tools.js";
import { CLAUDE_AGENT_PROVIDER_KEY } from "./rotation.js";
import type { ProviderKind, ProviderManagerSnapshot, RotationPolicy } from "./types.js";

export { ProviderManagerRpc, PROVIDER_MANAGER_RPC_ID } from "./rpc.js";
export {
  ProviderManager,
  ProviderManagerError,
  acquireSharedManager,
  releaseSharedManager,
  getSharedManager,
} from "./manager.js";
export type {
  ProviderManagerDeps,
  ProviderManagerOptions,
  PolicyPatch,
  HistoryResult,
  StateStore,
} from "./manager.js";
export { registerProviderTools, buildProviderTools, PROVIDERS_NAMESPACE } from "./tools.js";
export * from "./types.js";

/* ------------------------------------------------------------------ */
/* Option / input parsing                                              */
/* ------------------------------------------------------------------ */

type JsonObject = Record<string, unknown>;

function isRecord(v: unknown): v is JsonObject {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function str(o: JsonObject, key: string): string | undefined {
  const v = o[key];
  return typeof v === "string" && v.trim() ? v : undefined;
}

function bool(o: JsonObject, key: string): boolean | undefined {
  const v = o[key];
  return typeof v === "boolean" ? v : undefined;
}

function num(o: JsonObject, key: string): number | undefined {
  const v = o[key];
  return typeof v === "number" && Number.isFinite(v) ? v : undefined;
}

function provider(o: JsonObject): ProviderKind | undefined {
  const v = o["provider"];
  return v === "anthropic" || v === "openai" || v === "antigravity" ? v : undefined;
}

function strings(v: unknown): string[] | undefined {
  return Array.isArray(v) ? v.filter((s): s is string => typeof s === "string") : undefined;
}

function parsePolicy(raw: unknown): Partial<RotationPolicy> | undefined {
  if (!isRecord(raw)) return undefined;
  const out: { -readonly [K in keyof RotationPolicy]?: RotationPolicy[K] } = {};
  const order = strings(raw["claudeOrder"]);
  if (order) out.claudeOrder = order;
  const autoRotate = bool(raw, "autoRotate");
  if (autoRotate !== undefined) out.autoRotate = autoRotate;
  const autoReturn = bool(raw, "autoReturnOnReset");
  if (autoReturn !== undefined) out.autoReturnOnReset = autoReturn;
  const exhaust = num(raw, "exhaustThresholdPercent");
  if (exhaust !== undefined) out.exhaustThresholdPercent = exhaust;
  const warning = num(raw, "warningThresholdPercent");
  if (warning !== undefined) out.warningThresholdPercent = warning;
  const poll = num(raw, "pollIntervalSeconds");
  if (poll !== undefined) out.pollIntervalSeconds = poll;
  const pin = raw["pinnedClaudeAccount"];
  if (pin === null || typeof pin === "string") out.pinnedClaudeAccount = pin;
  return out;
}

/** Reads plugin options from `ctx.options` (all optional). */
export function parsePluginOptions(raw: unknown): ProviderManagerOptions {
  const o = isRecord(raw) ? raw : {};
  const opencodeConfigPath = str(o, "opencodeConfigPath");
  const agyExecutable = str(o, "agyExecutable");
  const statePath = str(o, "statePath");
  const codexHomes = strings(o["codexHomes"]);
  const defaultPolicy = parsePolicy(o["defaultPolicy"]);
  return {
    ...(opencodeConfigPath !== undefined ? { opencodeConfigPath } : {}),
    ...(agyExecutable !== undefined ? { agyExecutable } : {}),
    ...(statePath !== undefined ? { statePath } : {}),
    ...(codexHomes !== undefined ? { codexHomes } : {}),
    ...(defaultPolicy !== undefined ? { defaultPolicy } : {}),
  };
}

function policyPatch(o: JsonObject): PolicyPatch {
  const patch: { -readonly [K in keyof PolicyPatch]: PolicyPatch[K] } = {};
  const autoRotate = bool(o, "autoRotate");
  if (autoRotate !== undefined) patch.autoRotate = autoRotate;
  const autoReturn = bool(o, "autoReturnOnReset");
  if (autoReturn !== undefined) patch.autoReturnOnReset = autoReturn;
  const exhaust = num(o, "exhaustThresholdPercent");
  if (exhaust !== undefined) patch.exhaustThresholdPercent = exhaust;
  const warning = num(o, "warningThresholdPercent");
  if (warning !== undefined) patch.warningThresholdPercent = warning;
  const poll = num(o, "pollIntervalSeconds");
  if (poll !== undefined) patch.pollIntervalSeconds = poll;
  if ("pinnedClaudeAccount" in o) {
    const pin = o["pinnedClaudeAccount"];
    if (pin === null || typeof pin === "string") patch.pinnedClaudeAccount = pin;
  }
  return patch;
}

/** Plain-JSON copy of a snapshot for RPC event payloads. */
export function snapshotToJson(snapshot: ProviderManagerSnapshot): JsonObject {
  const parsed: unknown = JSON.parse(JSON.stringify(snapshot));
  return isRecord(parsed) ? parsed : {};
}

function describeError(err: unknown): { code: ProviderManagerErrorCode; message: string } {
  if (isProviderManagerError(err)) return { code: err.code, message: err.message };
  return { code: "internal", message: err instanceof Error ? err.message : String(err) };
}

/* ------------------------------------------------------------------ */
/* Plugin                                                              */
/* ------------------------------------------------------------------ */

export default Plugin.define({
  id: "opencode-provider-manager",
  async setup(ctx) {
    const options = parsePluginOptions(ctx.options);
    const { manager, ready } = acquireSharedManager(options);
    const registrations: Registration[] = [];
    const unsubscribers: Array<() => void> = [];
    const abort = new AbortController();

    const cleanup = async (): Promise<void> => {
      abort.abort();
      for (const off of unsubscribers.splice(0)) off();
      const regs = registrations.splice(0);
      await Promise.allSettled(regs.map((r) => r.dispose()));
      releaseSharedManager(manager);
    };

    try {
      await ready;

      // Keep OpenCode's live claude-agent provider in sync with the effective rotation order.
      registrations.push(
        await ctx.provider.transform((editor) => {
          const dirs = manager.getOrderedConfigDirs();
          if (dirs.length === 0 || !editor.get(CLAUDE_AGENT_PROVIDER_KEY)) return;
          editor.update(CLAUDE_AGENT_PROVIDER_KEY, (info) => {
            info.settings = { ...info.settings, configDir: [...dirs] };
          });
        }),
      );
      unsubscribers.push(
        manager.onClaudeOrderChanged(async () => {
          if (abort.signal.aborted) return;
          await ctx.provider.reload();
        }),
      );

      const rpc = await ctx.rpc.register(ProviderManagerRpc, {
        getSnapshot: async (input, context) => {
          try {
            const o = isRecord(input) ? input : {};
            return await manager.getSnapshot({ refreshIfStale: bool(o, "refreshIfStale") === true });
          } catch (err) {
            const e = describeError(err);
            return context.error("internal", e.message, { code: e.code });
          }
        },
        refresh: async (input, context) => {
          try {
            const o = isRecord(input) ? input : {};
            const p = provider(o);
            return await manager.refresh({ force: bool(o, "force") ?? true, ...(p ? { provider: p } : {}) });
          } catch (err) {
            const e = describeError(err);
            return context.error("internal", e.message, { code: e.code });
          }
        },
        reorder: async (input, context) => {
          try {
            const o = isRecord(input) ? input : {};
            return await manager.reorder(strings(o["order"]) ?? [], bool(o, "clearPin") ?? false);
          } catch (err) {
            const e = describeError(err);
            return e.code === "invalid_account"
              ? context.error("invalid_account", e.message, { code: e.code })
              : context.error("internal", e.message, { code: e.code });
          }
        },
        promote: async (input, context) => {
          try {
            const o = isRecord(input) ? input : {};
            return await manager.promote(str(o, "account") ?? "", bool(o, "pin") ?? false);
          } catch (err) {
            const e = describeError(err);
            return e.code === "invalid_account"
              ? context.error("invalid_account", e.message, { code: e.code })
              : context.error("internal", e.message, { code: e.code });
          }
        },
        unpin: async (_input, context) => {
          try {
            return await manager.unpin();
          } catch (err) {
            const e = describeError(err);
            return context.error("internal", e.message, { code: e.code });
          }
        },
        setPolicy: async (input, context) => {
          try {
            return await manager.setPolicy(policyPatch(isRecord(input) ? input : {}));
          } catch (err) {
            const e = describeError(err);
            return e.code === "invalid_policy" || e.code === "invalid_account"
              ? context.error("invalid_policy", e.message, { code: e.code })
              : context.error("internal", e.message, { code: e.code });
          }
        },
        getHistory: async (input, context) => {
          try {
            const o = isRecord(input) ? input : {};
            const limit = num(o, "limit");
            const p = provider(o);
            return await manager.getHistory({
              ...(limit !== undefined ? { limit } : {}),
              ...(p ? { provider: p } : {}),
            });
          } catch (err) {
            const e = describeError(err);
            return context.error("internal", e.message, { code: e.code });
          }
        },
      });
      registrations.push(rpc);

      unsubscribers.push(
        manager.subscribe((snapshot) => {
          if (abort.signal.aborted) return;
          void rpc.events.emit("snapshot", snapshotToJson(snapshot)).catch(() => undefined);
        }),
      );

      registrations.push(await registerProviderTools(ctx, manager));

      // Pick up external edits to opencode.json (account added/removed or reordered by hand).
      const events = ctx.event.subscribe({ types: ["config.updated"], signal: abort.signal });
      void (async () => {
        try {
          for await (const event of events) {
            if (abort.signal.aborted) break;
            if (event.type !== "config.updated") continue;
            await manager.reloadConfig().catch(() => undefined);
          }
        } catch {
          // Subscription ended (aborted or server shutting down).
        }
      })();
    } catch (err) {
      await cleanup();
      throw err;
    }

    return cleanup;
  },
});
