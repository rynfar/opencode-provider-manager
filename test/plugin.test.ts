import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import { register } from "node:module";

// Source files use NodeNext-style `.js` import specifiers; map them to the `.ts` sources when
// running directly under --experimental-strip-types (no build step needed).
register(
  "data:text/javascript," +
    encodeURIComponent(`
import { existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
export async function resolve(specifier, context, next) {
  if (specifier.startsWith(".") && specifier.endsWith(".js") && context.parentURL && context.parentURL.startsWith("file:")) {
    const candidate = new URL(specifier.slice(0, -3) + ".ts", context.parentURL);
    if (existsSync(fileURLToPath(candidate))) return next(candidate.href, context);
  }
  return next(specifier, context);
}
`),
  import.meta.url,
);

const { ProviderManager, acquireSharedManager, releaseSharedManager, getSharedManager } = await import(
  "../src/manager.ts"
);
const { registerProviderTools, PROVIDERS_NAMESPACE } = await import("../src/tools.ts");

type AccountQuota = import("../src/types.ts").AccountQuota;
type Snapshot = import("../src/types.ts").ProviderManagerSnapshot;

const SLUGS = ["centeva", "kraken", "rynfar"];
const HOUR = 3_600_000;
const T0 = Date.parse("2026-12-10T10:00:00.000Z");

interface FakeTimer {
  fn: () => void;
  ms: number;
  at: number;
  cancelled: boolean;
}

interface Usage {
  used: number;
  resetsAt: string;
}

async function setup(t: { after: (fn: () => Promise<void>) => void }) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), "opm-plugin-"));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const dirs = SLUGS.map((s) => path.join(dir, "claude-accounts", s));
  const configPath = path.join(dir, "opencode.json");
  await fs.writeFile(
    configPath,
    JSON.stringify(
      {
        model: "claude-agent/opus",
        providers: { "claude-agent": { settings: { configDir: dirs, other: true } } },
      },
      null,
      2,
    ),
  );
  const statePath = path.join(dir, "state", "state.json");

  const clock = { now: T0 };
  const timers: FakeTimer[] = [];
  const usage: Record<string, Usage> = {
    centeva: { used: 40, resetsAt: new Date(T0 + 2 * HOUR).toISOString() },
    kraken: { used: 10, resetsAt: new Date(T0 + 3 * HOUR).toISOString() },
    rynfar: { used: 5, resetsAt: new Date(T0 + 4 * HOUR).toISOString() },
  };
  const openai = { used: 20, resetsAt: new Date(T0 + 24 * HOUR).toISOString() };
  const probeCalls: Array<{ provider?: string; force?: boolean; claudeConfigDirs?: readonly string[] }> = [];

  const account = (provider: "anthropic" | "openai", slug: string, u: Usage): AccountQuota => {
    const exhausted = u.used >= 100;
    return {
      id: `${provider}:${slug}`,
      slug,
      provider,
      label: slug,
      active: false,
      pinned: false,
      status: exhausted ? "exhausted" : u.used >= 80 ? "warning" : "healthy",
      checkedAt: new Date(clock.now).toISOString(),
      windows: [
        {
          id: "five_hour",
          kind: "session",
          label: "5h",
          usedPercent: u.used,
          resetsAt: u.resetsAt,
          windowDurationMins: 300,
          exhausted,
        },
      ],
    };
  };

  const deps = {
    now: () => clock.now,
    scheduleTimer: (fn: () => void, ms: number) => {
      const timer: FakeTimer = { fn, ms, at: clock.now + ms, cancelled: false };
      timers.push(timer);
      return () => {
        timer.cancelled = true;
      };
    },
    probeAll: async (opts: { provider?: string; force?: boolean; claudeConfigDirs?: readonly string[] }) => {
      probeCalls.push({ provider: opts.provider, force: opts.force, claudeConfigDirs: opts.claudeConfigDirs });
      const out: AccountQuota[] = [];
      if (!opts.provider || opts.provider === "anthropic") {
        for (const s of SLUGS) {
          const u = usage[s];
          if (u) out.push(account("anthropic", s, u));
        }
      }
      if (!opts.provider || opts.provider === "openai") out.push(account("openai", "codex-default", openai));
      return out;
    },
  };
  const options = { opencodeConfigPath: configPath, statePath };
  const activeTimers = () => timers.filter((x) => !x.cancelled);
  const readOrder = async (): Promise<string[]> => {
    const cfg = JSON.parse(await fs.readFile(configPath, "utf8"));
    return cfg.providers["claude-agent"].settings.configDir.map((d: string) => path.basename(d));
  };
  return { dir, dirs, configPath, statePath, clock, timers, activeTimers, usage, openai, probeCalls, deps, options, readOrder };
}

test("manager lifecycle: exhaust -> auto-rotate -> reset wakeup -> auto-return", async (t) => {
  const env = await setup(t);
  const manager = new ProviderManager(env.options, env.deps);
  const snapshots: Snapshot[] = [];
  manager.subscribe((s: Snapshot) => snapshots.push(s));
  const orderHooks: string[][] = [];
  manager.onClaudeOrderChanged((dirs: readonly string[]) => {
    orderHooks.push(dirs.map((d) => path.basename(d)));
  });

  await manager.acquire();
  let snap: Snapshot = await manager.refresh();
  assert.deepEqual(snap.effectiveClaudeOrder, SLUGS);
  assert.equal(snap.activeClaudeAccount, "centeva");
  assert.equal(snap.polling, true);
  assert.deepEqual(snap.policy.claudeOrder, SLUGS);
  assert.deepEqual(env.probeCalls[0]?.claudeConfigDirs, env.dirs);
  assert.equal(snap.accounts.filter((a) => a.provider === "anthropic").length, 3);
  assert.equal(snap.accounts[0]?.slug, "centeva");
  assert.equal(snap.accounts[0]?.active, true);
  assert.equal(snap.accounts[0]?.configDir, env.dirs[0]);
  assert.equal(snap.nextResetAt, new Date(T0 + 2 * HOUR).toISOString());
  assert.deepEqual(await env.readOrder(), SLUGS);

  const poll = env.activeTimers().find((x) => x.ms === 120_000);
  assert.ok(poll, "poll timer scheduled at policy interval");
  assert.deepEqual(manager.timerState().nextWakeup, {
    at: new Date(T0 + 2 * HOUR + 5_000).toISOString(),
    provider: "anthropic",
  });

  // Centeva's 5h window hits 100%.
  env.clock.now = T0 + HOUR;
  env.usage.centeva = { used: 100, resetsAt: new Date(T0 + 2 * HOUR).toISOString() };
  const before = snapshots.length;
  snap = await manager.refresh({ force: true });
  assert.deepEqual(snap.effectiveClaudeOrder, ["kraken", "rynfar", "centeva"]);
  assert.equal(snap.activeClaudeAccount, "kraken");
  assert.deepEqual(await env.readOrder(), ["kraken", "rynfar", "centeva"]);
  const cfg = JSON.parse(await fs.readFile(env.configPath, "utf8"));
  assert.equal(cfg.model, "claude-agent/opus", "other keys preserved");
  assert.equal(cfg.providers["claude-agent"].settings.other, true);
  assert.deepEqual(orderHooks.at(-1), ["kraken", "rynfar", "centeva"]);
  assert.ok(snapshots.length > before);
  assert.equal(snapshots.at(-1)?.activeClaudeAccount, "kraken");
  assert.ok(snap.recentEvents.some((e) => e.kind === "window_exhausted" && e.accountSlug === "centeva"));
  assert.ok(snap.recentEvents.some((e) => e.kind === "auto_rotated" && e.accountSlug === "kraken"));
  assert.deepEqual(manager.getOrderedConfigDirs().map((d: string) => path.basename(d)), [
    "kraken",
    "rynfar",
    "centeva",
  ]);

  const wakeup = env.activeTimers().find((x) => x.at === T0 + 2 * HOUR + 5_000);
  assert.ok(wakeup, "reset wakeup scheduled for centeva reset + 5s");

  // Reset boundary: the wakeup fires and Centeva's window has reset.
  env.clock.now = T0 + 2 * HOUR + 5_000;
  env.usage.centeva = { used: 0, resetsAt: new Date(T0 + 7 * HOUR).toISOString() };
  wakeup.fn();
  snap = await manager.refresh({ provider: "anthropic", force: true });
  const last = env.probeCalls.at(-1);
  assert.equal(last?.provider, "anthropic");
  assert.equal(last?.force, true);
  assert.deepEqual(snap.effectiveClaudeOrder, SLUGS);
  assert.equal(snap.activeClaudeAccount, "centeva");
  assert.deepEqual(await env.readOrder(), SLUGS);
  assert.deepEqual(orderHooks.at(-1), SLUGS);
  assert.ok(snap.recentEvents.some((e) => e.kind === "window_reset" && e.accountSlug === "centeva"));
  assert.ok(snap.recentEvents.some((e) => e.kind === "auto_returned" && e.accountSlug === "centeva"));

  // State persisted.
  const persisted = JSON.parse(await fs.readFile(env.statePath, "utf8"));
  assert.deepEqual(persisted.effectiveClaudeOrder, SLUGS);
  assert.ok(Array.isArray(persisted.events) && persisted.events.length > 0);

  // A fresh manager reloads persisted state without re-seeding.
  manager.release();
  await manager.flushConfigSync();
  const again = new ProviderManager(env.options, env.deps);
  await again.initialize();
  const reloaded = await again.getSnapshot();
  assert.deepEqual(reloaded.effectiveClaudeOrder, SLUGS);
  assert.ok(reloaded.recentEvents.some((e) => e.kind === "auto_returned"));
  await again.refresh();
  again.dispose();
});

test("manual promote, unpin, reorder, setPolicy, history and invalid input", async (t) => {
  const env = await setup(t);
  env.openai.used = 100;
  const manager = new ProviderManager(env.options, env.deps);
  await manager.acquire();
  await manager.refresh();

  let snap: Snapshot = await manager.promote("Kraken", true);
  assert.equal(snap.activeClaudeAccount, "kraken");
  assert.equal(snap.policy.pinnedClaudeAccount, "kraken");
  assert.equal(snap.accounts.find((a) => a.slug === "kraken")?.pinned, true);
  assert.deepEqual(await env.readOrder(), ["kraken", "centeva", "rynfar"]);

  snap = await manager.unpin();
  assert.equal(snap.policy.pinnedClaudeAccount, null);
  assert.equal(snap.activeClaudeAccount, "kraken", "promote moved kraken to #1 in the preferred order");

  snap = await manager.reorder(["rynfar", "centeva"]);
  assert.deepEqual(snap.policy.claudeOrder, ["rynfar", "centeva", "kraken"]);
  assert.deepEqual(snap.effectiveClaudeOrder, ["rynfar", "centeva", "kraken"]);
  assert.deepEqual(await env.readOrder(), ["rynfar", "centeva", "kraken"]);

  snap = await manager.setPolicy({ pollIntervalSeconds: 300, autoReturnOnReset: false });
  assert.equal(snap.policy.pollIntervalSeconds, 300);
  assert.equal(snap.policy.autoReturnOnReset, false);
  assert.ok(env.activeTimers().some((x) => x.ms === 300_000), "poll rescheduled");
  assert.ok(!env.activeTimers().some((x) => x.ms === 120_000), "old poll cancelled");
  assert.ok(snap.recentEvents.some((e) => e.kind === "policy_updated"));

  snap = await manager.setPolicy({ pinnedClaudeAccount: "centeva" });
  assert.equal(snap.activeClaudeAccount, "centeva");
  assert.ok(snap.recentEvents.some((e) => e.kind === "pin_changed"));

  await assert.rejects(manager.promote("nobody"), (err: { code?: string }) => err.code === "invalid_account");
  await assert.rejects(manager.reorder(["centeva", "ghost"]), (err: { code?: string }) => err.code === "invalid_account");
  await assert.rejects(
    manager.setPolicy({ pinnedClaudeAccount: "ghost" }),
    (err: { code?: string }) => err.code === "invalid_policy",
  );
  await assert.rejects(
    manager.setPolicy({ warningThresholdPercent: 95, exhaustThresholdPercent: 90 }),
    (err: { code?: string }) => err.code === "invalid_policy",
  );

  const openaiHistory = await manager.getHistory({ provider: "openai" });
  assert.ok(openaiHistory.total >= 1);
  assert.ok(openaiHistory.events.every((e) => e.provider === "openai"));
  assert.ok(openaiHistory.events.some((e) => e.kind === "window_exhausted"));
  const limited = await manager.getHistory({ limit: 2 });
  assert.equal(limited.events.length, 2);
  assert.ok(limited.total > 2);

  manager.release();
  await manager.flushConfigSync();
});

test("providers tools register in the namespace and execute", async (t) => {
  const env = await setup(t);
  const manager = new ProviderManager(env.options, env.deps);
  await manager.acquire();
  await manager.refresh();

  type FakeTool = {
    name: string;
    input: unknown;
    options?: { namespace?: string; codemode?: unknown };
    execute: (input: unknown, ctx: unknown) => Promise<{ content?: Array<{ type: string; text: string }> }>;
  };
  const namespaces: Array<{ name: string; description: string }> = [];
  const added = new Map<string, FakeTool>();
  let disposed = false;
  const editor = {
    list: () => [...added.entries()].map(([id, v]) => ({ ...v, id })),
    get: (id: string) => {
      const v = added.get(id);
      return v ? { ...v, id } : undefined;
    },
    namespace: (ns: { name: string; description: string }) => {
      namespaces.push(ns);
    },
    add: (tool: FakeTool) => {
      added.set(tool.name, tool);
    },
    update: () => undefined,
    remove: (id: string) => {
      added.delete(id);
    },
  };
  const host = {
    tool: {
      transform: async (cb: (e: typeof editor) => void) => {
        cb(editor);
        return {
          dispose: async () => {
            disposed = true;
          },
        };
      },
    },
  };
  const registration = await registerProviderTools(host, manager);

  assert.equal(namespaces[0]?.name, PROVIDERS_NAMESPACE);
  assert.equal(namespaces[0]?.name, "providers");
  assert.ok((namespaces[0]?.description ?? "").includes("Antigravity"));
  assert.deepEqual([...added.keys()].sort(), ["history", "policy", "promote", "refresh", "reorder", "status", "unpin"]);
  for (const tool of added.values()) {
    assert.equal(tool.options?.namespace, "providers");
    assert.equal(tool.options?.codemode, true);
    assert.equal((tool.input as { type?: string }).type, "object");
  }

  const run = async (name: string, input: unknown) => {
    const tool = added.get(name);
    assert.ok(tool, `tool ${name} registered`);
    const result = await tool.execute(input, {});
    const first = Array.isArray(result.content) ? result.content[0] : undefined;
    assert.equal(first?.type, "text");
    return JSON.parse(first?.text ?? "null");
  };

  const status = await run("status", { provider: "anthropic" });
  assert.equal(status.activeClaudeAccount, "centeva");
  assert.ok(status.accounts.every((a: { provider: string }) => a.provider === "anthropic"));
  const refreshed = await run("refresh", {});
  assert.equal(env.probeCalls.at(-1)?.force, true);
  assert.equal(refreshed.accounts.length, 4);
  const reordered = await run("reorder", { order: ["kraken", "rynfar", "centeva"] });
  assert.deepEqual(reordered.effectiveClaudeOrder, ["kraken", "rynfar", "centeva"]);
  const promoted = await run("promote", { account: "rynfar", pin: true });
  assert.equal(promoted.activeClaudeAccount, "rynfar");
  assert.equal(promoted.policy.pinnedClaudeAccount, "rynfar");
  const unpinned = await run("unpin", {});
  assert.equal(unpinned.policy.pinnedClaudeAccount, null);
  const inspected = await run("policy", {});
  assert.equal(inspected.policy.autoRotate, true);
  const updated = await run("policy", { autoRotate: false, warningThresholdPercent: 70 });
  assert.equal(updated.policy.autoRotate, false);
  assert.equal(updated.policy.warningThresholdPercent, 70);
  const history = await run("history", { limit: 3, provider: "anthropic" });
  assert.ok(history.events.length <= 3);
  assert.ok(history.total >= 3);
  assert.ok(history.events.every((e: { provider: string }) => e.provider === "anthropic"));

  await assert.rejects(run("promote", { account: "ghost" }), (err: { code?: string }) => err.code === "invalid_account");

  await registration.dispose();
  assert.equal(disposed, true);
  manager.release();
  await manager.flushConfigSync();
});

test("shared manager singleton is refcounted across locations", async (t) => {
  const env = await setup(t);
  assert.equal(getSharedManager(), null);
  const a = acquireSharedManager(env.options, env.deps);
  const b = acquireSharedManager({ statePath: path.join(env.dir, "ignored.json") }, env.deps);
  assert.equal(a.manager, b.manager, "one manager per process");
  await Promise.all([a.ready, b.ready]);
  await a.manager.refresh();
  assert.equal(a.manager.references, 2);
  assert.equal(getSharedManager(), a.manager);
  assert.equal(env.activeTimers().filter((x) => x.ms === 120_000).length, 1, "a single poller");

  assert.equal(releaseSharedManager(a.manager), false);
  assert.equal(a.manager.isActive, true);
  assert.equal(getSharedManager(), a.manager);
  assert.ok(env.activeTimers().length > 0, "timers kept while a location is loaded");

  assert.equal(releaseSharedManager(b.manager), true);
  assert.equal(a.manager.isActive, false);
  assert.equal(getSharedManager(), null);
  assert.equal(env.activeTimers().length, 0, "all timers cancelled after last release");
  assert.equal(a.manager.timerState().polling, false);
  await a.manager.flushConfigSync();

  const c = acquireSharedManager(env.options, env.deps);
  assert.notEqual(c.manager, a.manager, "a new manager after full teardown");
  await c.ready;
  await c.manager.refresh();
  releaseSharedManager(c.manager);
  await c.manager.flushConfigSync();
});

test("plugin entrypoint exports a V2 plugin definition", async () => {
  const mod = await import("../src/index.ts");
  assert.equal(mod.default.id, "opencode-provider-manager");
  assert.equal(typeof mod.default.setup, "function");
  assert.equal(mod.ProviderManagerRpc.id, "provider-manager");
  assert.equal(typeof mod.ProviderManager, "function");
  const opts = mod.parsePluginOptions({ opencodeConfigPath: "/x/opencode.json", codexHomes: ["/a", 3], bogus: 1 });
  assert.deepEqual(opts, { opencodeConfigPath: "/x/opencode.json", codexHomes: ["/a"] });
});