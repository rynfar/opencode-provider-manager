import { test } from "node:test";
import assert from "node:assert/strict";
import { promises as fs } from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  computeEffectiveClaudeOrder,
  computeNextResetWakeupMs,
  contractHome,
  decorateAccountsWithOrder,
  expandHome,
  promotePolicy,
  readClaudeConfigDirs,
  reorderPolicy,
  slugFromConfigDir,
  unpinPolicy,
  updatePolicy,
  writeClaudeConfigDirs,
} from "../src/rotation.ts";
import {
  LifecycleStore,
  applyProbeResults,
  recordLifecycleTransitions,
  slugsFromResetEvents,
} from "../src/store.ts";
import type { PersistedState } from "../src/store.ts";
import type { AccountQuota, RotationPolicy } from "../src/types.ts";

const POLICY: RotationPolicy = {
  claudeOrder: ["centeva", "kraken", "rynfar"],
  autoRotate: true,
  autoReturnOnReset: true,
  exhaustThresholdPercent: 100,
  warningThresholdPercent: 80,
  pollIntervalSeconds: 120,
  pinnedClaudeAccount: null,
};
const SLUGS = ["centeva", "kraken", "rynfar"];

function claude(slug: string, used: number, resetsAt: string, checkedAt = "2026-12-10T10:00:00.000Z"): AccountQuota {
  return {
    id: `anthropic:${slug}`,
    slug,
    provider: "anthropic",
    label: slug.charAt(0).toUpperCase() + slug.slice(1),
    active: false,
    pinned: false,
    status: used >= 100 ? "exhausted" : used >= 80 ? "warning" : "healthy",
    checkedAt,
    windows: [
      {
        id: "five_hour",
        kind: "session",
        label: "5-hour session",
        usedPercent: used,
        resetsAt,
        windowDurationMins: 300,
        exhausted: used >= 100,
      },
    ],
  };
}

async function tmpDir(): Promise<string> {
  return fs.mkdtemp(path.join(os.tmpdir(), "pm-rotation-"));
}

function emptyState(policy: RotationPolicy = POLICY): PersistedState {
  return { version: 1, policy, accounts: {}, windowStates: {}, events: [], effectiveClaudeOrder: [] };
}

/** Runs a probe tick: transitions -> rotation, returning updated state + outputs. */
function tick(state: PersistedState, accounts: AccountQuota[], nowIso: string) {
  const { state: next, newEvents } = applyProbeResults(state, accounts, nowIso);
  const rotation = computeEffectiveClaudeOrder({
    policy: next.policy,
    accounts,
    availableSlugs: SLUGS,
    previousEffectiveOrder: state.effectiveClaudeOrder,
    justResetSlugs: slugsFromResetEvents(newEvents),
  });
  return { state: { ...next, effectiveClaudeOrder: rotation.effectiveOrder }, newEvents, rotation };
}

const R_CENTEVA = "2026-12-10T13:00:00.000Z";
const R_KRAKEN = "2026-12-10T14:00:00.000Z";
const R_RYNFAR = "2026-12-10T15:00:00.000Z";

test("full Centeva lifecycle: exhaust -> rotate -> exhaust -> reset -> auto-return", () => {
  let s = emptyState();
  let t = tick(s, [claude("centeva", 40, R_CENTEVA), claude("kraken", 10, R_KRAKEN), claude("rynfar", 0, R_RYNFAR)], "2026-12-10T10:00:00.000Z");
  assert.deepEqual(t.rotation.effectiveOrder, ["centeva", "kraken", "rynfar"]);
  assert.equal(t.rotation.activeAccount, "centeva");
  assert.equal(t.newEvents.length, 0);
  s = t.state;

  // Centeva 5h hits 100%
  t = tick(s, [claude("centeva", 100, R_CENTEVA), claude("kraken", 10, R_KRAKEN), claude("rynfar", 0, R_RYNFAR)], "2026-12-10T11:00:00.000Z");
  assert.deepEqual(t.rotation.effectiveOrder, ["kraken", "rynfar", "centeva"]);
  assert.equal(t.rotation.reason, "auto_rotated");
  assert.equal(t.rotation.changed, true);
  assert.equal(t.newEvents.length, 1);
  assert.equal(t.newEvents[0]?.kind, "window_exhausted");
  assert.equal(t.newEvents[0]?.summary, "Centeva 5-hour session exhausted (100%)");
  s = t.state;

  // Same numbers again: no new events, no change
  t = tick(s, [claude("centeva", 100, R_CENTEVA), claude("kraken", 10, R_KRAKEN), claude("rynfar", 0, R_RYNFAR)], "2026-12-10T11:02:00.000Z");
  assert.equal(t.newEvents.length, 0);
  assert.equal(t.rotation.changed, false);
  assert.equal(t.rotation.reason, "none");
  s = t.state;

  // Kraken also hits 100%
  t = tick(s, [claude("centeva", 100, R_CENTEVA), claude("kraken", 100, R_KRAKEN), claude("rynfar", 5, R_RYNFAR)], "2026-12-10T12:00:00.000Z");
  assert.deepEqual(t.rotation.effectiveOrder, ["rynfar", "centeva", "kraken"]);
  assert.equal(t.rotation.reason, "auto_rotated");
  assert.equal(t.newEvents.filter((e) => e.kind === "window_exhausted").length, 1);
  s = t.state;

  // Centeva 5h resets to 0%
  t = tick(s, [claude("centeva", 0, "2026-12-10T18:00:00.000Z"), claude("kraken", 100, R_KRAKEN), claude("rynfar", 5, R_RYNFAR)], "2026-12-10T13:00:05.000Z");
  assert.deepEqual(t.rotation.effectiveOrder, ["centeva", "rynfar", "kraken"]);
  assert.equal(t.rotation.reason, "auto_returned");
  assert.equal(t.rotation.activeAccount, "centeva");
  const reset = t.newEvents.find((e) => e.kind === "window_reset");
  assert.ok(reset);
  assert.equal(reset.summary, "Centeva 5-hour session reset (now 0%)");
  assert.equal(reset.accountSlug, "centeva");
  s = t.state;

  // Events newest first
  assert.equal(s.events[0]?.kind, "window_reset");
  assert.equal(s.events.filter((e) => e.kind === "window_exhausted").length, 2);
});

test("autoReturnOnReset: false keeps Kraken sticky after Centeva resets", () => {
  const policy: RotationPolicy = { ...POLICY, autoReturnOnReset: false };
  let s = emptyState(policy);
  s = tick(s, [claude("centeva", 50, R_CENTEVA), claude("kraken", 10, R_KRAKEN), claude("rynfar", 0, R_RYNFAR)], "2026-12-10T10:00:00.000Z").state;
  let t = tick(s, [claude("centeva", 100, R_CENTEVA), claude("kraken", 10, R_KRAKEN), claude("rynfar", 0, R_RYNFAR)], "2026-12-10T11:00:00.000Z");
  assert.deepEqual(t.rotation.effectiveOrder, ["kraken", "rynfar", "centeva"]);
  s = t.state;
  t = tick(s, [claude("centeva", 0, "2026-12-10T18:00:00.000Z"), claude("kraken", 20, R_KRAKEN), claude("rynfar", 0, R_RYNFAR)], "2026-12-10T13:00:05.000Z");
  assert.equal(t.rotation.activeAccount, "kraken");
  assert.deepEqual(t.rotation.effectiveOrder, ["kraken", "centeva", "rynfar"]);
  assert.ok(t.newEvents.some((e) => e.kind === "window_reset"));
  s = t.state;
  // Once Kraken exhausts, the highest-priority healthy account (Centeva) takes over.
  t = tick(s, [claude("centeva", 0, "2026-12-10T18:00:00.000Z"), claude("kraken", 100, R_KRAKEN), claude("rynfar", 0, R_RYNFAR)], "2026-12-10T13:30:00.000Z");
  assert.deepEqual(t.rotation.effectiveOrder, ["centeva", "rynfar", "kraken"]);
  assert.equal(t.rotation.reason, "auto_rotated");
});

test("manual promote + pin overrides auto-rotation; unpin restores priority order", () => {
  const now = "2026-12-10T11:00:00.000Z";
  const accounts = [claude("centeva", 100, R_CENTEVA), claude("kraken", 10, R_KRAKEN), claude("rynfar", 0, R_RYNFAR)];
  const base = computeEffectiveClaudeOrder({ policy: POLICY, accounts, availableSlugs: SLUGS, previousEffectiveOrder: ["centeva", "kraken", "rynfar"] });
  assert.deepEqual(base.effectiveOrder, ["kraken", "rynfar", "centeva"]);

  const promoted = promotePolicy(POLICY, "Rynfar", true, now);
  assert.equal(promoted.policy.pinnedClaudeAccount, "rynfar");
  assert.deepEqual(promoted.policy.claudeOrder, ["rynfar", "centeva", "kraken"]);
  assert.equal(promoted.event.kind, "manual_promoted");
  const pinned = computeEffectiveClaudeOrder({ policy: promoted.policy, accounts, availableSlugs: SLUGS, previousEffectiveOrder: base.effectiveOrder });
  assert.deepEqual(pinned.effectiveOrder, ["rynfar", "kraken", "centeva"]);
  assert.equal(pinned.reason, "pin_changed");

  // Pin wins even when pinned account is exhausted
  const pinCenteva = promotePolicy(POLICY, "centeva", true, now).policy;
  const forced = computeEffectiveClaudeOrder({ policy: pinCenteva, accounts, availableSlugs: SLUGS, previousEffectiveOrder: base.effectiveOrder });
  assert.deepEqual(forced.effectiveOrder, ["centeva", "kraken", "rynfar"]);

  const reordered = reorderPolicy(promoted.policy, ["centeva", "kraken", "rynfar"], false, now);
  assert.equal(reordered.policy.pinnedClaudeAccount, "rynfar");
  const unpinned = unpinPolicy(reordered.policy, now);
  assert.equal(unpinned.policy.pinnedClaudeAccount, null);
  assert.equal(unpinned.event.kind, "pin_changed");
  const restored = computeEffectiveClaudeOrder({ policy: unpinned.policy, accounts, availableSlugs: SLUGS, previousEffectiveOrder: pinned.effectiveOrder });
  assert.deepEqual(restored.effectiveOrder, ["kraken", "rynfar", "centeva"]);

  const cleared = reorderPolicy(promoted.policy, ["kraken"], true, now);
  assert.deepEqual(cleared.policy.claudeOrder, ["kraken", "rynfar", "centeva"]);
  assert.equal(cleared.policy.pinnedClaudeAccount, null);

  // Auto-rotate disabled keeps exact preferred order
  const noAuto = computeEffectiveClaudeOrder({ policy: { ...POLICY, autoRotate: false }, accounts, availableSlugs: [...SLUGS, "newbie"], previousEffectiveOrder: [] });
  assert.deepEqual(noAuto.effectiveOrder, ["centeva", "kraken", "rynfar", "newbie"]);

  const upd = updatePolicy(POLICY, { pollIntervalSeconds: 5, warningThresholdPercent: 90 }, now);
  assert.equal(upd.policy.pollIntervalSeconds, 30);
  assert.equal(upd.policy.warningThresholdPercent, 90);
  assert.equal(upd.event.kind, "policy_updated");

  const decorated = decorateAccountsWithOrder(
    [
      { ...claude("kraken", 0, R_KRAKEN), provider: "openai", id: "openai:x", slug: "x" },
      ...accounts,
    ],
    promoted.policy,
    pinned.effectiveOrder,
  );
  assert.deepEqual(decorated.map((a) => a.slug), ["rynfar", "kraken", "centeva", "x"]);
  assert.equal(decorated[0]?.active, true);
  assert.equal(decorated[0]?.pinned, true);
  assert.equal(decorated[0]?.priority, 0);
  assert.equal(decorated[2]?.priority, 2);
});

test("writeClaudeConfigDirs updates only configDir and no-ops when unchanged", async () => {
  const dir = await tmpDir();
  const file = path.join(dir, "opencode.json");
  const original = {
    $schema: "https://opencode.ai/config.json",
    mcp: { foo: { type: "local", command: ["foo"] } },
    plugins: ["a", "b"],
    permissions: { edit: "allow" },
    providers: {
      anthropic: { options: { x: 1 } },
      "claude-agent": {
        name: "Claude Agent",
        settings: {
          model: "opus",
          configDir: ["~/.config/opencode/claude-accounts/centeva", "~/.config/opencode/claude-accounts/kraken", "~/.config/opencode/claude-accounts/rynfar"],
        },
      },
    },
  };
  await fs.writeFile(file, JSON.stringify(original, null, 2) + "\n");

  const dirs = await readClaudeConfigDirs(file);
  assert.deepEqual(dirs.map(slugFromConfigDir), ["centeva", "kraken", "rynfar"]);

  assert.equal(await writeClaudeConfigDirs(dirs, file), false);
  const reordered = [dirs[1] ?? "", dirs[2] ?? "", dirs[0] ?? ""];
  assert.equal(await writeClaudeConfigDirs(reordered, file), true);

  const text = await fs.readFile(file, "utf8");
  assert.ok(text.endsWith("}\n"));
  const after = JSON.parse(text);
  assert.deepEqual(after.providers["claude-agent"].settings.configDir, reordered);
  const expected = structuredClone(original);
  expected.providers["claude-agent"].settings.configDir = reordered;
  assert.deepEqual(after, expected);
  assert.deepEqual(Object.keys(after), Object.keys(original));

  assert.equal(await writeClaudeConfigDirs(reordered, file), false);
  const leftovers = (await fs.readdir(dir)).filter((f) => f.includes(".tmp."));
  assert.deepEqual(leftovers, []);

  // String form is read as a single-element array
  const single = path.join(dir, "single.json");
  await fs.writeFile(single, JSON.stringify({ providers: { "claude-agent": { settings: { configDir: "~/x/Centeva/" } } } }));
  assert.deepEqual(await readClaudeConfigDirs(single), ["~/x/Centeva/"]);
  assert.equal(slugFromConfigDir("~/x/Centeva/"), "centeva");
  assert.deepEqual(await readClaudeConfigDirs(path.join(dir, "missing.json")), []);

  assert.equal(contractHome(expandHome("~/.config/opencode")), "~/.config/opencode");
});

test("LifecycleStore round-trips atomically and doesn't duplicate events", async () => {
  const dir = await tmpDir();
  const statePath = path.join(dir, "nested", "state.json");
  const store = new LifecycleStore({ statePath, defaultPolicy: { pollIntervalSeconds: 60 } });

  const fresh = await store.load();
  assert.equal(fresh.policy.pollIntervalSeconds, 60);
  assert.deepEqual(fresh.events, []);

  let state = fresh;
  const probe = (used: number, now: string) => {
    const { state: next, newEvents } = applyProbeResults(state, [claude("centeva", used, R_CENTEVA)], now);
    state = next;
    return newEvents;
  };
  assert.equal(probe(50, "2026-12-10T10:00:00.000Z").length, 0);
  assert.equal(probe(85, "2026-12-10T10:01:00.000Z")[0]?.kind, "window_warning");
  assert.equal(probe(85, "2026-12-10T10:02:00.000Z").length, 0);
  assert.equal(probe(86, "2026-12-10T10:03:00.000Z").length, 0);
  assert.equal(probe(100, "2026-12-10T10:04:00.000Z")[0]?.kind, "window_exhausted");
  assert.equal(probe(100, "2026-12-10T10:05:00.000Z").length, 0);
  assert.equal(probe(99, "2026-12-10T10:06:00.000Z").length, 0, "small dip is not a reset");
  assert.equal(probe(100, "2026-12-10T10:07:00.000Z").length, 0, "no re-exhaust after small dip");

  await store.save(state);
  const mode = (await fs.stat(statePath)).mode & 0o777;
  assert.equal(mode, 0o600);
  assert.deepEqual((await fs.readdir(path.dirname(statePath))).filter((f) => f.includes(".tmp.")), []);

  const reloaded = await store.load();
  assert.deepEqual(reloaded, JSON.parse(JSON.stringify(state)));

  // Unchanged probe after restart: no duplicates
  const again = recordLifecycleTransitions(reloaded, [claude("centeva", 100, R_CENTEVA)], "2026-12-10T10:08:00.000Z", reloaded.policy);
  assert.equal(again.newEvents.length, 0);

  // Probe failure / recovery transitions
  const failed: AccountQuota = { ...claude("centeva", 100, R_CENTEVA), status: "unavailable", error: "HTTP 429" };
  let r = applyProbeResults(reloaded, [failed], "2026-12-10T10:09:00.000Z");
  assert.equal(r.newEvents[0]?.kind, "probe_failed");
  r = applyProbeResults(r.state, [failed], "2026-12-10T10:10:00.000Z");
  assert.equal(r.newEvents.length, 0);
  r = applyProbeResults(r.state, [claude("centeva", 100, R_CENTEVA)], "2026-12-10T10:11:00.000Z");
  assert.deepEqual(r.newEvents.map((e) => e.kind), ["probe_recovered"]);

  // Corrupt file -> defaults without throwing
  await fs.writeFile(statePath, "{not json");
  const recovered = await store.load();
  assert.deepEqual(recovered.accounts, {});
  assert.equal(recovered.policy.pollIntervalSeconds, 60);
});

test("computeNextResetWakeupMs picks soonest exhausted reset + 5s buffer", () => {
  const now = Date.parse("2026-12-10T12:00:00.000Z");
  const accounts = [
    claude("centeva", 50, "2026-12-10T12:10:00.000Z"),
    claude("kraken", 100, "2026-12-10T13:00:00.000Z"),
    claude("rynfar", 100, "2026-12-10T12:30:00.000Z"),
    claude("old", 100, "2026-12-10T11:00:00.000Z"),
  ];
  assert.equal(computeNextResetWakeupMs(accounts, now), 30 * 60_000 + 5_000);
  assert.equal(computeNextResetWakeupMs([claude("centeva", 50, "2026-12-10T12:10:00.000Z")], now), 10 * 60_000 + 5_000);
  assert.equal(computeNextResetWakeupMs([], now), null);
});