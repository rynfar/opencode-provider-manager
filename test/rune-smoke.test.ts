import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import vm from "node:vm";

const RUNE_DIR = join(dirname(fileURLToPath(import.meta.url)), "..", "rune");

// --- Minimal CommonJS loader mirroring Rune's `(function (require, module, exports) {...})` wrapper.
// The package is `"type": "module"`, so Node's own require would treat rune/*.js as ESM.
type Modules = Record<string, unknown>;
type Globals = Record<string, unknown>;

function loadRune(file: string, hostModules: Modules = {}, globals: Globals = {}, cache: Map<string, unknown> = new Map()): unknown {
  const path = join(RUNE_DIR, file);
  if (cache.has(path)) {
    return cache.get(path);
  }
  const source = readFileSync(path, "utf8");
  const globalNames = Object.keys(globals);
  const wrapped = `(function (require, module, exports${globalNames.map((g) => ", " + g).join("")}) {\n${source}\n})`;
  const fn = vm.runInThisContext(wrapped, { filename: path }) as (...args: unknown[]) => void;
  const mod: { exports: unknown } = { exports: {} };
  const localRequire = (id: string): unknown => {
    if (id in hostModules) {
      return hostModules[id];
    }
    if (id.startsWith("./")) {
      const name = id.endsWith(".js") ? id.slice(2) : id.slice(2) + ".js";
      return loadRune(name, hostModules, globals, cache);
    }
    throw new Error(`Unexpected require("${id}") from ${file}`);
  };
  fn(localRequire, mod, mod.exports, ...globalNames.map((g) => globals[g]));
  cache.set(path, mod.exports);
  return mod.exports;
}

// --- Mock `@opencode/ui`: every constructor returns a plain node.
interface UiNode {
  type: string;
  props: Record<string, unknown>;
  children: unknown[];
}

const CONTAINER_TYPES = new Set(["col", "row", "box", "frame", "settingsList", "tooltip"]);

function makeMockUi(): Record<string, (...args: unknown[]) => UiNode> {
  const kinds = [
    "col", "row", "box", "frame", "spacer", "divider", "text", "badge", "button", "switch",
    "settingsList", "settingsRow", "progressCircle", "loader", "icon", "segmented", "tooltip", "iconButton",
  ];
  const ui: Record<string, (...args: unknown[]) => UiNode> = {};
  for (const kind of kinds) {
    ui[kind] = (...args: unknown[]): UiNode => {
      if (kind === "text") {
        assert.ok(typeof args[0] === "string" || typeof args[0] === "number", "ui.text needs string content");
        return { type: kind, props: { content: args[0], ...((args[1] as object) ?? {}) }, children: [] };
      }
      if (kind === "icon") {
        assert.ok(typeof args[0] === "string" && (VERIFIED_ICONS.has(args[0]) || PLUGIN_ICONS.has(args[0])), `ui.icon needs a known icon, got ${String(args[0])}`);
        return { type: kind, props: { name: args[0], ...((args[1] as object) ?? {}) }, children: [] };
      }
      if (kind === "settingsRow") {
        const props = args[0] as Record<string, unknown>;
        assert.equal(typeof props.id, "string");
        assert.equal(typeof props.title, "string");
        assert.ok(!Array.isArray(args[1]), "settingsRow control must be a single node");
        return { type: kind, props, children: args[1] ? [args[1]] : [] };
      }
      const props = (args[0] as Record<string, unknown>) ?? {};
      if (kind === "iconButton") {
        assert.ok(typeof props.icon === "string" && VERIFIED_ICONS.has(props.icon), `iconButton needs a verified icon, got ${String(props.icon)}`);
        assert.ok(typeof props.label === "string" && props.label.length > 0, "iconButton needs an a11y label");
        assert.ok(props.variant === undefined || BUTTON_VARIANTS.has(String(props.variant)), `bad iconButton variant ${String(props.variant)}`);
      }
      if (kind === "progressCircle") {
        assert.equal(typeof props.percentage, "number", "progressCircle needs a numeric percentage");
        assert.ok((props.percentage as number) >= 0 && (props.percentage as number) <= 100, "progressCircle percentage out of range");
        for (const key of ["progress", "track"]) {
          if (props[key] !== undefined) assert.ok(SEMANTIC.has(String(props[key])), `non-semantic progressCircle ${key} ${String(props[key])}`);
        }
      }
      const children = Array.isArray(args[1]) ? (args[1] as unknown[]) : [];
      if (args[1] !== undefined && !CONTAINER_TYPES.has(kind)) {
        assert.fail(`ui.${kind} does not take children`);
      }
      return { type: kind, props, children };
    };
  }
  return ui;
}

const SEMANTIC = new Set(
  "bg-base bg-weak bg-strong surface-1 surface-2 surface-3 surface-4 surface-hover surface-press surface-selected surface-inverse text-strong text-base text-weak text-weaker text-muted text-faint text-chrome text-on-accent text-interactive icon-strong icon-base icon-weak icon-weaker icon-on-accent border-strong border-base border-weak border-focus accent accent-hover accent-subtle status-success status-warning status-danger status-info status-success-bg status-warning-bg status-danger-bg status-info-bg status-danger-strong".split(" "),
);
const BUTTON_VARIANTS = new Set(["primary", "neutral", "ghost", "ghost-muted", "danger"]);
const VERIFIED_ICONS = new Set(["status", "outline-rotate-clockwise", "outline-sliders"]);
// The plugin's own `rune/icons/<name>.svg` files.
const PLUGIN_ICONS = new Set(["claude", "openai", "antigravity"]);

function walk(node: unknown, visit: (n: UiNode) => void): void {
  if (node === null || node === undefined || node === false) {
    return;
  }
  const n = node as UiNode;
  assert.equal(typeof n.type, "string", "child must be a ui node");
  visit(n);
  for (const c of n.children) {
    walk(c, visit);
  }
}

function inspect(tree: unknown): { texts: string[]; buttons: UiNode[]; switches: UiNode[]; badges: string[]; pressables: UiNode[]; byKey: Map<string, UiNode>; rings: UiNode[]; icons: string[] } {
  const icons: string[] = [];
  const pressables: UiNode[] = [];
  const byKey = new Map<string, UiNode>();
  const rings: UiNode[] = [];
  const texts: string[] = [];
  const buttons: UiNode[] = [];
  const switches: UiNode[] = [];
  const badges: string[] = [];
  walk(tree, (n) => {
    for (const key of ["fill", "color", "border", "hover", "progress", "track"]) {
      const c = n.props[key];
      if (c !== undefined && c !== null) {
        assert.ok(SEMANTIC.has(String(c)), `non-semantic color ${String(c)} on ${n.type}`);
      }
    }
    if (n.type === "text") texts.push(String(n.props.content));
    if (n.type === "badge") badges.push(String(n.props.text));
    if (n.type === "button") {
      assert.ok(BUTTON_VARIANTS.has(String(n.props.variant)), `bad button variant ${String(n.props.variant)}`);
      buttons.push(n);
    }
    if (n.type === "switch") switches.push(n);
    if (n.type === "progressCircle") rings.push(n);
    if (n.type === "icon") icons.push(String(n.props.name));
    if (typeof n.props.onPress === "function") pressables.push(n);
    if (typeof n.props.key === "string") byKey.set(n.props.key, n);
  });
  return { texts, buttons, switches, badges, pressables, byKey, rings, icons };
}

const mockView = {
  dark: false,
  reducedMotion: false,
  Memo: (_k: string, _v: unknown, build: () => unknown) => build(),
  Handler: <T>(fn: T): T => fn,
};

// --- Fixtures.
const NOW = Date.parse("2026-12-10T12:00:00.000Z");
const iso = (offsetMs: number): string => new Date(NOW + offsetMs).toISOString();
const MIN = 60_000;
const HOUR = 60 * MIN;

function claude(slug: string, priority: number, windows: unknown[], extra: Record<string, unknown> = {}) {
  return {
    id: `anthropic:${slug}`,
    slug,
    provider: "anthropic",
    label: slug,
    email: `${slug}@example.com`,
    plan: priority === 0 ? "Team" : "Max",
    tier: priority === 0 ? "5x" : "20x",
    priority,
    active: priority === 0,
    pinned: false,
    status: "healthy",
    checkedAt: iso(-2 * MIN),
    configDir: `~/.config/opencode/claude-accounts/${slug}`,
    windows,
    ...extra,
  };
}

function win(id: string, usedPercent: number, resetIn: number | null, extra: Record<string, unknown> = {}) {
  const session = id === "five_hour";
  return {
    id,
    kind: session ? "session" : id === "seven_day" ? "weekly" : "model",
    label: session ? "5-hour session" : id === "seven_day" ? "Weekly" : id,
    usedPercent,
    resetsAt: resetIn == null ? undefined : iso(resetIn),
    windowDurationMins: session ? 300 : id === "seven_day" ? 10080 : undefined,
    exhausted: usedPercent >= 100,
    ...extra,
  };
}

const POLICY = {
  claudeOrder: ["centeva", "kraken", "rynfar"],
  autoRotate: true,
  autoReturnOnReset: true,
  exhaustThresholdPercent: 100,
  warningThresholdPercent: 80,
  pollIntervalSeconds: 120,
  pinnedClaudeAccount: null,
};

function populatedSnapshot() {
  return {
    version: 1,
    updatedAt: iso(-MIN),
    polling: true,
    accounts: [
      claude("centeva", 0, [win("five_hour", 0, 4 * HOUR), win("seven_day", 69, 3 * 24 * HOUR)]),
      claude("kraken", 1, [win("five_hour", 3, 2 * HOUR), win("seven_day", 12, 5 * 24 * HOUR), win("seven_day_opus", 40, 5 * 24 * HOUR, { label: "Weekly (Opus)" })]),
      claude("rynfar", 2, [win("five_hour", 85, 30 * MIN)], { status: "warning" }),
      {
        id: "openai:codex-default",
        slug: "codex-default",
        provider: "openai",
        label: "ChatGPT Pro",
        plan: "Pro",
        configDir: "~/.codex",
        active: true,
        pinned: false,
        status: "healthy",
        checkedAt: iso(-MIN),
        windows: [win("primary", 22.4, 90 * MIN, { kind: "session", label: "5-hour", usedPercentPrecise: 22.4, windowDurationMins: 300 }), win("secondary", 51, 4 * 24 * HOUR, { kind: "weekly", label: "Weekly", windowDurationMins: 10080 })],
        resetCredits: { availableCount: 2 },
      },
      {
        id: "antigravity:default",
        slug: "default",
        provider: "antigravity",
        label: "Antigravity",
        configDir: "~/.gemini/antigravity",
        active: true,
        pinned: false,
        status: "healthy",
        checkedAt: iso(-MIN),
        windows: [
          win("gemini-5h", 10, 3 * HOUR, { group: "Gemini Models", kind: "session", label: "5-hour", windowDurationMins: 300 }),
          win("gemini-weekly", 30, 6 * 24 * HOUR, { group: "Gemini Models", kind: "weekly", label: "Weekly", windowDurationMins: 10080 }),
          win("claude-gpt-5h", 100, 45 * MIN, { group: "Claude and GPT models", kind: "session", label: "5-hour", windowDurationMins: 300 }),
          win("claude-gpt-weekly", 70, 6 * 24 * HOUR, { group: "Claude and GPT models", kind: "weekly", label: "Weekly", windowDurationMins: 10080 }),
        ],
      },
    ],
    effectiveClaudeOrder: ["centeva", "kraken", "rynfar"],
    activeClaudeAccount: "centeva",
    policy: POLICY,
    nextResetAt: iso(30 * MIN),
    recentEvents: [
      { id: "e1", timestamp: iso(-5 * MIN), kind: "auto_returned", provider: "anthropic", accountSlug: "centeva", summary: "Centeva returned to #1 after its 5h reset" },
      { id: "e2", timestamp: iso(-2 * HOUR), kind: "window_reset", provider: "anthropic", summary: "Centeva 5h window reset" },
      { id: "e3", timestamp: iso(-6 * HOUR), kind: "auto_rotated", provider: "anthropic", summary: "Rotated to Kraken" },
      { id: "e4", timestamp: iso(-7 * HOUR), kind: "window_exhausted", provider: "anthropic", summary: "Centeva 5h exhausted" },
      { id: "e5", timestamp: iso(-8 * HOUR), kind: "manual_promoted", provider: "anthropic", summary: "Promoted Centeva" },
      { id: "e6", timestamp: iso(-9 * HOUR), kind: "probe_failed", provider: "openai", summary: "Codex probe failed" },
      { id: "e7", timestamp: iso(-10 * HOUR), kind: "policy_updated", provider: "anthropic", summary: "Policy updated" },
    ],
  };
}

function rotatedSnapshot() {
  const s = populatedSnapshot();
  return {
    ...s,
    accounts: [
      claude("kraken", 0, [win("five_hour", 3, 2 * HOUR), win("seven_day", 12, 5 * 24 * HOUR)]),
      claude("centeva", 1, [win("five_hour", 100, 100 * MIN), win("seven_day", 70, 3 * 24 * HOUR)], { status: "exhausted", active: false }),
      claude("rynfar", 2, [win("five_hour", 10, 4 * HOUR)]),
    ],
    effectiveClaudeOrder: ["kraken", "centeva", "rynfar"],
    activeClaudeAccount: "kraken",
  };
}

// --- Loaded modules.
type Fn = (...args: never[]) => unknown;
const format = loadRune("format.js") as Record<string, Fn>;
const fmt = format as unknown as {
  formatCountdown(iso: string | undefined, now: number): string;
  formatPercent(p: number, precise?: boolean): string;
  barColorForWindow(w: unknown, p: unknown): string;
  toneForStatus(s: string): string;
  pickHeadlineWindow(a: unknown): { id: string } | null;
  summarizeActivePill(s: unknown, now: number): { label: string; compact: string; tone: string; title: string } | null;
  formatRelativeTime(iso: string, now: number): string;
  providerDisplayName(p: string): string;
  moveSlug(order: string[], slug: string, delta: number): string[] | null;
  planLabel(a: unknown): string;
  compactWindowName(w: unknown): string;
  visibleWindows(a: unknown): Array<{ id: string }>;
  windowsOf(a: unknown): Array<{ id: string }>;
  groupDisplayName(n: string): string;
  displayName(a: unknown): string;
  windowSummary(a: unknown): string;
  policyTag(p: unknown): string;
  providerIcon(p: unknown): string;
  shortConfigDir(p: unknown): string;
  windowPaceFraction(w: unknown, now: number): number | null;
  pickPeakWindow(a: unknown): { id: string } | null;
  summarizeProviderCircle(s: unknown, provider: string, now: number): { label: string; title: string; icon: string } | null;
  formatShortAge(iso: string | undefined, now: number): string;
};
const ui = makeMockUi();
const view = loadRune("view.js", { "@opencode/ui": ui }) as {
  renderRightRail(v: unknown, s: unknown, a: unknown): UiNode;
  renderPopover(v: unknown, s: unknown, a: unknown): UiNode;
  renderSettingsPage(v: unknown, s: unknown, a: unknown): UiNode;
};

// --- Tests.
test("plugin.toml declares the required manifest keys", () => {
  const text = readFileSync(join(RUNE_DIR, "plugin.toml"), "utf8");
  const top: Record<string, string> = {};
  const stores: Array<Record<string, string>> = [];
  let current: Record<string, string> = top;
  for (const raw of text.split("\n")) {
    const line = raw.trim();
    if (line === "" || line.startsWith("#")) continue;
    if (line === "[[stores]]") {
      current = {};
      stores.push(current);
      continue;
    }
    const m = /^([A-Za-z0-9_-]+)\s*=\s*"([^"]*)"$/.exec(line);
    assert.ok(m, `unparseable TOML line: ${line}`);
    current[m[1]!] = m[2]!;
  }
  assert.equal(top.id, "provider-manager");
  assert.equal(top.name, "Provider Manager");
  assert.match(top.version ?? "", /^\d+\.\d+\.\d+$/);
  assert.equal(top.contract, "1.17");
  assert.equal(top.entry, "init.js");
  assert.deepEqual(stores.map((s) => s.name).sort(), ["show-config-dir", "show-right-rail", "show-titlebar"]);
  for (const s of stores) assert.equal(s.scope, "global");
});

test("rune/*.js is plain CommonJS with no console.log", () => {
  const files = readdirSync(RUNE_DIR).filter((f) => f.endsWith(".js"));
  assert.deepEqual(files.sort(), ["format.js", "init.js", "view.js"]);
  for (const f of files) {
    const src = readFileSync(join(RUNE_DIR, f), "utf8");
    assert.doesNotMatch(src, /^\s*import\s/m, `${f} uses ESM import`);
    assert.doesNotMatch(src, /^\s*export\s/m, `${f} uses ESM export`);
    assert.doesNotMatch(src, /console\.log/, `${f} contains console.log`);
    assert.doesNotMatch(src, /Array\.prototype\.slice\.call\(arguments/, `${f} uses Array.prototype.slice on arguments (unsupported in Rune Psychoscript)`);
    assert.doesNotMatch(src, /\barguments\b/, `${f} references arguments (unsupported in Rune Psychoscript)`);
    assert.doesNotMatch(src, /\.apply\(/, `${f} uses .apply (unsupported in Rune Psychoscript)`);
    assert.match(src, /module\.exports\s*=/, `${f} must assign module.exports`);
    assert.doesNotMatch(src, /#[0-9a-fA-F]{6}\b/, `${f} hardcodes a hex color`);
  }
});

test("rune/icons/*.svg are sanitized monochrome provider logos", () => {
  const dir = join(RUNE_DIR, "icons");
  assert.deepEqual(readdirSync(dir).filter((f) => f.endsWith(".svg")).sort(), ["antigravity.svg", "claude.svg", "openai.svg"]);
  for (const name of PLUGIN_ICONS) {
    const svg = readFileSync(join(dir, `${name}.svg`), "utf8");
    assert.match(svg, /<svg[\s>]/, `${name}.svg has no <svg>`);
    assert.match(svg, /viewBox="/, `${name}.svg has no viewBox`);
    assert.match(svg, /currentColor/, `${name}.svg is not tinted with currentColor`);
    assert.match(svg, /<path\s/, `${name}.svg has no path geometry`);
    for (const bad of [/<filter/i, /<mask/i, /<script/i, /<image/i, /<use/i, /xlink:href/i, /\bhref=/i, /url\(/i, /\bon[a-z]+=/i]) {
      assert.doesNotMatch(svg, bad, `${name}.svg contains unsafe ${String(bad)}`);
    }
    assert.doesNotMatch(svg, /fill="#/, `${name}.svg hardcodes a fill color`);
  }
});

test("providerIcon and shortConfigDir", () => {
  assert.equal(fmt.providerIcon("anthropic"), "claude");
  assert.equal(fmt.providerIcon("openai"), "openai");
  assert.equal(fmt.providerIcon("antigravity"), "antigravity");
  assert.equal(fmt.providerIcon("other"), "status");
  assert.equal(fmt.providerIcon(undefined), "status");
  assert.equal(fmt.shortConfigDir("~/.config/opencode/claude-accounts/centeva"), "…/claude-accounts/centeva");
  assert.equal(fmt.shortConfigDir("~/.config/opencode/claude-accounts/kraken/"), "…/claude-accounts/kraken");
  assert.equal(fmt.shortConfigDir("~/.codex"), "~/.codex");
  assert.equal(fmt.shortConfigDir("~/.gemini/antigravity"), "~/.gemini/antigravity");
  assert.equal(fmt.shortConfigDir("/Users/someone/.codex"), "~/.codex");
  assert.equal(fmt.shortConfigDir("/home/someone/.config/opencode/claude-accounts/rynfar"), "…/claude-accounts/rynfar");
  assert.equal(fmt.shortConfigDir("/opt/a/b/c"), "…/b/c");
  assert.equal(fmt.shortConfigDir(""), "");
  assert.equal(fmt.shortConfigDir(undefined), "");
  assert.equal(fmt.shortConfigDir(null), "");
});

test("formatCountdown", () => {
  assert.equal(fmt.formatCountdown(undefined, NOW), "");
  assert.equal(fmt.formatCountdown("not a date", NOW), "");
  assert.equal(fmt.formatCountdown(iso(-1000), NOW), "Resetting...");
  assert.equal(fmt.formatCountdown(iso(0), NOW), "Resetting...");
  assert.equal(fmt.formatCountdown(iso(30_000), NOW), "<1m");
  assert.equal(fmt.formatCountdown(iso(9 * MIN + 20_000), NOW), "9m");
  assert.equal(fmt.formatCountdown(iso(HOUR + 48 * MIN), NOW), "1h 48m");
  assert.equal(fmt.formatCountdown(iso(2 * 24 * HOUR + 14 * HOUR + 5 * MIN), NOW), "2d 14h");
});

test("formatPercent", () => {
  assert.equal(fmt.formatPercent(0), "0%");
  assert.equal(fmt.formatPercent(12.34, true), "12.3%");
  assert.equal(fmt.formatPercent(12.0, true), "12%");
  assert.equal(fmt.formatPercent(12.6, false), "13%");
  assert.equal(fmt.formatPercent(140), "100%");
  assert.equal(fmt.formatPercent(-3), "0%");
});

test("barColorForWindow and toneForStatus", () => {
  assert.equal(fmt.barColorForWindow(win("five_hour", 100, HOUR), POLICY), "status-danger-strong");
  assert.equal(fmt.barColorForWindow(win("five_hour", 85, HOUR), POLICY), "status-warning");
  assert.equal(fmt.barColorForWindow(win("five_hour", 20, HOUR), POLICY), "surface-inverse");
  assert.equal(fmt.barColorForWindow(win("five_hour", 20, HOUR), { ...POLICY, warningThresholdPercent: 10 }), "status-warning");
  assert.equal(fmt.toneForStatus("exhausted"), "danger");
  assert.equal(fmt.toneForStatus("warning"), "warning");
  assert.equal(fmt.toneForStatus("healthy"), "success");
  assert.equal(fmt.toneForStatus("unknown"), "muted");
  assert.equal(fmt.providerDisplayName("anthropic"), "Anthropic (Claude)");
  assert.equal(fmt.providerDisplayName("openai"), "OpenAI (Codex)");
  assert.equal(fmt.providerDisplayName("antigravity"), "Google Antigravity");
});

test("pickHeadlineWindow", () => {
  assert.equal(fmt.pickHeadlineWindow({ windows: [] }), null);
  assert.equal(fmt.pickHeadlineWindow({ windows: [win("seven_day", 50, HOUR), win("five_hour", 10, HOUR)] })?.id, "five_hour");
  assert.equal(fmt.pickHeadlineWindow({ windows: [win("five_hour", 10, HOUR), win("seven_day", 100, HOUR)] })?.id, "seven_day");
  assert.equal(fmt.pickHeadlineWindow({ windows: [win("a", 10, HOUR), win("b", 60, HOUR)] })?.id, "b");
});

test("summarizeActivePill", () => {
  const healthy = fmt.summarizeActivePill(populatedSnapshot(), NOW);
  assert.ok(healthy);
  assert.equal(healthy.label, "Centeva · 5h 0% · 7d 69%");
  assert.equal(healthy.compact, "Centeva 0%");
  assert.equal(healthy.tone, "success");
  assert.match(healthy.title, /centeva@example\.com/);

  const rotated = fmt.summarizeActivePill(rotatedSnapshot(), NOW);
  assert.ok(rotated);
  assert.equal(rotated.label, "Kraken · 7d 12% (Centeva ↺ 1h 40m)");
  assert.equal(rotated.compact, "Kraken 3%");
  assert.equal(rotated.tone, "warning");

  assert.equal(fmt.summarizeActivePill(null, NOW), null);
  assert.equal(fmt.summarizeActivePill({ accounts: [] }, NOW), null);
});

test("formatRelativeTime and moveSlug", () => {
  assert.equal(fmt.formatRelativeTime(iso(-10_000), NOW), "just now");
  assert.equal(fmt.formatRelativeTime(iso(-2 * MIN), NOW), "2m ago");
  assert.equal(fmt.formatRelativeTime(iso(-HOUR - MIN), NOW), "1h ago");
  assert.deepEqual(fmt.moveSlug(["a", "b", "c"], "b", -1), ["b", "a", "c"]);
  assert.deepEqual(fmt.moveSlug(["a", "b", "c"], "b", 1), ["a", "c", "b"]);
  assert.equal(fmt.moveSlug(["a", "b", "c"], "a", -1), null);
  assert.equal(fmt.moveSlug(["a", "b", "c"], "c", 1), null);
});

test("planLabel strips provider prefixes and never duplicates the tier", () => {
  assert.equal(fmt.planLabel({ plan: "Claude Team 5x", tier: "5x" }), "Team 5x");
  assert.equal(fmt.planLabel({ plan: "Claude Max 20x", tier: "20x" }), "Max 20x");
  assert.equal(fmt.planLabel({ plan: "Team", tier: "5x" }), "Team 5x");
  assert.equal(fmt.planLabel({ plan: "ChatGPT Pro" }), "Pro");
  assert.equal(fmt.planLabel({ plan: "ChatGPT Plus" }), "Plus");
  assert.equal(fmt.planLabel({ plan: "ChatGPT Team" }), "Team");
  assert.equal(fmt.planLabel({ plan: "max 20X", tier: "20x" }), "max 20X");
  assert.equal(fmt.planLabel({ tier: "5x" }), "5x");
  assert.equal(fmt.planLabel({}), "");
  assert.equal(fmt.planLabel(null), "");
});

test("compactWindowName", () => {
  assert.equal(fmt.compactWindowName(win("five_hour", 0, HOUR)), "5h");
  assert.equal(fmt.compactWindowName({ id: "x", kind: "session", label: "Session", windowDurationMins: 300 }), "5h");
  assert.equal(fmt.compactWindowName(win("seven_day", 0, HOUR)), "7d");
  assert.equal(fmt.compactWindowName({ id: "y", kind: "weekly", label: "Weekly", windowDurationMins: 10080 }), "7d");
  assert.equal(fmt.compactWindowName({ id: "weekly_scoped:fable", kind: "model", label: "Fable · Weekly", windowDurationMins: 10080 }), "Fable");
  assert.equal(fmt.compactWindowName({ id: "scoped", kind: "model", label: "Fable · Weekly" }), "Fable");
  assert.equal(fmt.compactWindowName({ id: "seven_day_opus", kind: "model", label: "Opus · Weekly", windowDurationMins: 10080 }), "Opus");
  assert.equal(fmt.compactWindowName({ id: "seven_day_sonnet", kind: "model", label: "Sonnet · Weekly", windowDurationMins: 10080 }), "Sonnet");
  assert.equal(fmt.compactWindowName({ id: "seven_day_cowork", kind: "model", label: "Cowork · Weekly", windowDurationMins: 10080 }), "Cowork");
  assert.equal(fmt.compactWindowName({ id: "g-w", group: "Gemini Models", kind: "weekly", label: "Gemini · Weekly", windowDurationMins: 10080 }), "7d");
  assert.equal(fmt.compactWindowName({ id: "g-5", group: "Gemini Models", kind: "session", label: "Gemini · 5h", windowDurationMins: 300 }), "5h");
  assert.equal(fmt.compactWindowName({ id: "c-w", group: "Claude and GPT models", kind: "weekly", label: "Claude/GPT · Weekly", windowDurationMins: 10080 }), "7d");
  assert.equal(fmt.compactWindowName({ id: "c-5", group: "Claude and GPT models", kind: "session", label: "Claude/GPT · 5h", windowDurationMins: 300 }), "5h");
  assert.equal(fmt.groupDisplayName("Gemini Models"), "Gemini");
  assert.equal(fmt.groupDisplayName("Claude and GPT models"), "Claude / GPT");
});

test("visibleWindows hides unused secondary windows", () => {
  const fable0 = { id: "weekly_scoped:fable", kind: "model", label: "Fable · Weekly", usedPercent: 0, exhausted: false };
  const fable42 = { ...fable0, usedPercent: 42 };
  const account = { windows: [fable0, win("seven_day", 0, HOUR), win("five_hour", 0, HOUR)] };
  assert.deepEqual(fmt.visibleWindows(account).map((w) => w.id), ["five_hour", "seven_day"]);
  assert.deepEqual(fmt.visibleWindows({ windows: [win("five_hour", 0, HOUR), win("seven_day", 0, HOUR), fable42] }).map((w) => w.id), ["five_hour", "seven_day", "weekly_scoped:fable"]);
  assert.deepEqual(fmt.visibleWindows({ windows: [{ ...fable0, exhausted: true }] }).map((w) => w.id), ["weekly_scoped:fable"]);
  assert.equal(fmt.windowsOf(account).length, 3, "windowsOf stays unfiltered");
});

test("displayName, windowSummary and policyTag", () => {
  const snap = populatedSnapshot();
  assert.equal(fmt.displayName(snap.accounts[0]), "Centeva");
  assert.equal(fmt.displayName(snap.accounts[3]), "Codex");
  assert.equal(fmt.displayName(snap.accounts[4]), "Antigravity");
  assert.equal(fmt.windowSummary(snap.accounts[0]), "5h 0% · 7d 69%");
  assert.equal(fmt.policyTag(POLICY), "Auto ↺");
  assert.equal(fmt.policyTag({ ...POLICY, autoReturnOnReset: false }), "Auto");
  assert.equal(fmt.policyTag({ ...POLICY, autoRotate: false, autoReturnOnReset: false }), "Manual");
});
test("windowPaceFraction, pickPeakWindow and formatShortAge", () => {
  // 5h window resetting in 4h: 1h of 5h elapsed.
  const near = (a: number | null, b: number) => assert.ok(a != null && Math.abs(a - b) < 1e-9, `expected ~${b}, got ${String(a)}`);
  near(fmt.windowPaceFraction(win("five_hour", 10, 4 * HOUR), NOW), 0.2);
  near(fmt.windowPaceFraction(win("seven_day", 10, 3.5 * 24 * HOUR), NOW), 0.5);
  assert.equal(fmt.windowPaceFraction(win("five_hour", 10, null), NOW), null, "no reset time");
  assert.equal(fmt.windowPaceFraction(win("seven_day_opus", 10, HOUR), NOW), null, "no duration");
  assert.equal(fmt.windowPaceFraction(win("five_hour", 10, 6 * HOUR), NOW), null, "reset beyond the window");
  assert.equal(fmt.windowPaceFraction(win("five_hour", 10, -MIN), NOW), null, "reset already passed");
  assert.equal(fmt.windowPaceFraction(null, NOW), null);

  assert.equal(fmt.pickPeakWindow({ windows: [] }), null);
  assert.equal(fmt.pickPeakWindow({ windows: [win("five_hour", 11, HOUR), win("seven_day", 85, HOUR)] })?.id, "seven_day");
  assert.equal(fmt.pickPeakWindow({ windows: [win("seven_day", 90, HOUR), win("five_hour", 100, HOUR)] })?.id, "five_hour");

  assert.equal(fmt.formatShortAge(iso(-10_000), NOW), "now");
  assert.equal(fmt.formatShortAge(iso(-2 * MIN), NOW), "2m");
  assert.equal(fmt.formatShortAge(iso(-3 * HOUR), NOW), "3h");
  assert.equal(fmt.formatShortAge(undefined, NOW), "");
});

test("summarizeProviderCircle", () => {
  const snap = populatedSnapshot();
  assert.deepEqual(fmt.summarizeProviderCircle(snap, "anthropic", NOW), { label: "Centeva 0%", title: "Claude · Centeva · 5h 0% · 7d 69%", icon: "claude" });
  assert.deepEqual(fmt.summarizeProviderCircle(snap, "openai", NOW), { label: "Codex 22%", title: "OpenAI · Codex · 5h 22% · 7d 51%", icon: "openai" });
  assert.deepEqual(fmt.summarizeProviderCircle(snap, "antigravity", NOW), { label: "AGY 100%", title: "Antigravity · Claude / GPT 5h 100%", icon: "antigravity" });
  assert.equal(fmt.summarizeProviderCircle(rotatedSnapshot(), "anthropic", NOW)?.label, "Kraken 3%");

  // The weekly peak is not hidden behind a quiet 5h window.
  const agy = { accounts: [{ id: "antigravity:x", provider: "antigravity", windows: [
    win("g5", 11, HOUR, { group: "Gemini Models", kind: "session", windowDurationMins: 300 }),
    win("g7", 85, 2 * 24 * HOUR, { group: "Gemini Models", kind: "weekly", windowDurationMins: 10080 }),
  ] }] };
  assert.deepEqual(fmt.summarizeProviderCircle(agy, "antigravity", NOW), { label: "AGY 85%", title: "Antigravity · Gemini 7d 85%", icon: "antigravity" });

  const claudeOnly = { ...snap, accounts: snap.accounts.filter((a) => a.provider === "anthropic") };
  assert.equal(fmt.summarizeProviderCircle(claudeOnly, "openai", NOW), null);
  assert.equal(fmt.summarizeProviderCircle(claudeOnly, "antigravity", NOW), null);
  assert.equal(fmt.summarizeProviderCircle({ accounts: [] }, "anthropic", NOW), null);
  assert.equal(fmt.summarizeProviderCircle(null, "anthropic", NOW), null);
});

function recordingActions() {
  const calls: Array<[string, unknown[]]> = [];
  const names = ["refresh", "promote", "unpin", "reorder", "setPolicy", "openSettings", "toggleRail", "closeRail", "setShowTitlebar", "setShowRightRail", "setShowConfigDir"];
  const actions: Record<string, (...args: unknown[]) => void> = {};
  for (const n of names) actions[n] = (...args: unknown[]) => void calls.push([n, args]);
  return { actions, calls };
}

test("renderRightRail with a populated multi-provider snapshot", () => {
  const { actions, calls } = recordingActions();
  const tree = view.renderRightRail(mockView, { snapshot: populatedSnapshot(), loading: false, nowMs: NOW, lastCheckedAt: iso(-2 * MIN) }, actions);
  const { texts, buttons, badges, byKey, rings, icons } = inspect(tree);
  assert.equal(tree.props.key, "pm-rail-wrap");
  assert.equal(tree.props.w, 252);
  assert.equal(tree.props.h, "full");
  const frame = byKey.get("pm-rail");
  assert.equal(frame?.type, "frame");
  assert.equal(frame?.props.fill, "bg-weak");
  assert.equal(frame?.props.radius, 10);
  assert.equal(byKey.get("rail-header")?.props.h, 28);
  assert.equal(byKey.get("pm-rail-body")?.props.scrollY, true);
  for (const t of ["Subscriptions", "2m", "Centeva", "Kraken", "Rynfar", "Codex", "5h", "7d", "Opus", "Gemini", "Claude / GPT", "Team 5x", "Max 20x", "Pro", "Active", "×"]) {
    assert.ok(texts.includes(t), `rail is missing "${t}"`);
  }
  for (const t of ["CLAUDE", "OPENAI", "ANTIGRAVITY", "RECENT", "Auto ↺", "2 cr"]) {
    assert.ok(texts.includes(t), `rail is missing section text "${t}"`);
  }
  assert.ok(texts.includes("1h 30m"), "countdown is shown without a prefix");
  assert.ok(!texts.some((t) => t.includes("@example.com")), "emails stay out of the rail");
  assert.equal(buttons.length, 0, "the rail uses icon buttons and micro controls only");
  assert.equal(badges.length, 0);
  assert.equal(rings.length, 6, "every account and Antigravity group has a progress ring");
  assert.ok(rings.every((r) => r.props.size === 11));
  // No nested cards: the only frame is the rail itself.
  const frames: UiNode[] = [];
  walk(tree, (n) => { if (n.type === "frame") frames.push(n); });
  assert.equal(frames.length, 1);
  // Only the 3 latest lifecycle events.
  assert.ok(texts.includes("Rotated to Kraken"));
  assert.ok(!texts.includes("Centeva 5h exhausted"));
  for (const t of ["…/claude-accounts/centeva", "~/.codex", "~/.gemini/antigravity"]) {
    assert.ok(texts.includes(t), `rail is missing config dir "${t}"`);
  }
  assert.deepEqual(icons, ["claude", "openai", "antigravity"]);
  // The active account gets the subtle highlight; meters carry an even-use pace tick.
  assert.equal(byKey.get("claude-centeva")?.props.fill, "surface-1");
  assert.equal(byKey.get("claude-centeva")?.props.mx, -6);
  assert.equal(byKey.get("claude-kraken")?.props.fill, undefined);
  const centevaMeters = inspect(byKey.get("claude-centeva"));
  assert.ok(centevaMeters.byKey.has("pace"), "5h window resetting in 4h shows a pace tick");
  assert.equal(byKey.get("up-centeva")?.props.onPress, undefined, "top account cannot move up");
  assert.equal(byKey.get("promote-centeva"), undefined);

  (byKey.get("up-kraken")?.props.onPress as () => void)();
  (byKey.get("promote-rynfar")?.props.onPress as () => void)();
  (byKey.get("refresh")?.props.onPress as () => void)();
  (byKey.get("open-settings")?.props.onPress as () => void)();
  (byKey.get("rail-close")?.props.onPress as () => void)();
  assert.deepEqual(calls, [
    ["reorder", [["kraken", "centeva", "rynfar"]]],
    ["promote", ["rynfar"]],
    ["refresh", []],
    ["openSettings", []],
    ["closeRail", []],
  ]);

  const hidden = inspect(view.renderRightRail(mockView, { snapshot: populatedSnapshot(), nowMs: NOW, showConfigDir: false }, actions));
  assert.ok(!hidden.texts.some((t) => t.includes("claude-accounts") || t === "~/.codex" || t === "~/.gemini/antigravity"));
});

test("renderRightRail empty, loading and unreachable states", () => {
  const { actions } = recordingActions();
  const unreachable = inspect(view.renderRightRail(mockView, { snapshot: null, loading: false, error: "Not Found", nowMs: NOW }, actions));
  assert.ok(unreachable.texts.includes("Server plugin not loaded"));
  assert.ok(unreachable.texts.some((t) => t.includes('"plugins"') && t.includes("/reload")));
  assert.ok(unreachable.buttons.some((b) => b.props.text === "Retry"));
  const loading = inspect(view.renderRightRail(mockView, { snapshot: null, loading: true, nowMs: NOW }, actions));
  assert.ok(loading.byKey.has("loading"));
  const empty = inspect(view.renderRightRail(mockView, { snapshot: { accounts: [], policy: POLICY }, nowMs: NOW }, actions));
  assert.ok(empty.texts.includes("No subscription accounts detected yet."));
  assert.ok(inspect(view.renderRightRail(mockView, undefined, undefined)).texts.includes("Server plugin not loaded"));
});

test("renderPopover", () => {
  const { actions, calls } = recordingActions();
  const tree = view.renderPopover(mockView, { snapshot: rotatedSnapshot(), nowMs: NOW }, actions);
  assert.equal(tree.props.w, "full", "the popover fills its host frame");
  const populated = inspect(tree);
  assert.ok(populated.texts.includes("Kraken") && populated.texts.includes("Centeva"));
  assert.ok(populated.texts.includes("5h 100% · 7d 70%"));
  assert.ok(populated.texts.includes("Active"));
  assert.equal(populated.byKey.get("pop-rail")?.props.text, "Show rail");
  assert.equal(populated.byKey.get("pop-settings")?.type, "iconButton");
  const full = inspect(view.renderPopover(mockView, { snapshot: populatedSnapshot(), nowMs: NOW, railVisible: true }, actions));
  assert.ok(full.texts.includes("Codex") && full.texts.includes("Gemini") && full.texts.includes("Claude / GPT"));
  assert.equal(full.byKey.get("pop-rail")?.props.text, "Hide rail");
  assert.ok(full.texts.includes("1h 30m"));
  assert.equal(full.rings.length, 6);
  assert.deepEqual(full.icons, ["claude", "openai", "antigravity", "antigravity"]);
  // Antigravity rows show the peak window (Gemini 7d 30% beats 5h 10%) with a window tag.
  const gemini = inspect(full.byKey.get("pop-antigravity:default-Gemini Models"));
  assert.ok(gemini.texts.includes("30%") && gemini.texts.includes("7d"));
  (populated.byKey.get("pop-promote-centeva")?.props.onPress as () => void)();
  (populated.byKey.get("pop-refresh")?.props.onPress as () => void)();
  (populated.byKey.get("pop-rail")?.props.onPress as () => void)();
  (populated.byKey.get("pop-settings")?.props.onPress as () => void)();
  assert.deepEqual(calls.map((c) => c[0]), ["promote", "refresh", "toggleRail", "openSettings"]);
  const empty = inspect(view.renderPopover(mockView, { snapshot: null, error: "down", nowMs: NOW }, actions));
  assert.ok(empty.texts.includes("Server plugin not loaded"));
});
test("renderSettingsPage", () => {
  const { actions, calls } = recordingActions();
  const snap = populatedSnapshot();
  const tree = view.renderSettingsPage(mockView, { snapshot: { ...snap, policy: { ...POLICY, pinnedClaudeAccount: "kraken" } }, nowMs: NOW, showTitlebar: true, showRightRail: false }, actions);
  const lists: string[] = [];
  walk(tree, (n) => {
    if (n.type === "settingsList") lists.push(String(n.props.title));
  });
  assert.deepEqual(lists, ["Rotation policy", "Claude priority order", "Rune UI visibility"]);
  const { switches, buttons } = inspect(tree);
  assert.equal(switches.length, 5);
  (switches[0]!.props.onChange as (e: unknown) => void)({ checked: false });
  (buttons.find((b) => b.props.key === "threshold-95")?.props.onPress as () => void)();
  (buttons.find((b) => b.props.key === "poll-300")?.props.onPress as () => void)();
  (buttons.find((b) => b.props.key === "set-unpin-kraken")?.props.onPress as () => void)();
  (switches[2]!.props.onChange as (e: unknown) => void)({ checked: true });
  assert.deepEqual(calls, [
    ["setPolicy", [{ autoRotate: false }]],
    ["setPolicy", [{ exhaustThresholdPercent: 95 }]],
    ["setPolicy", [{ pollIntervalSeconds: 300 }]],
    ["unpin", []],
    ["setShowRightRail", [true]],
  ]);
  assert.equal(switches[2]!.props.checked, false);
  assert.equal(switches[3]!.props.checked, true);
  const visibilityIds: string[] = [];
  walk(tree, (n) => {
    if (n.type === "settingsRow" && String(n.props.id).startsWith("show-")) visibilityIds.push(String(n.props.id));
  });
  assert.deepEqual(visibilityIds, ["show-right-rail", "show-titlebar", "show-config-dir"]);
  assert.equal(buttons.find((b) => b.props.key === "threshold-100")?.props.variant, "primary");

  const offline = inspect(view.renderSettingsPage(mockView, { snapshot: null, nowMs: NOW }, actions));
  assert.ok(offline.switches.slice(0, 2).every((s) => s.props.disabled === true));
  assert.ok(offline.texts.some((t) => t.includes('"plugins"')));
  const settingsDescs: string[] = [];
  walk(tree, (n) => {
    if (n.type === "settingsRow" && typeof n.props.description === "string") settingsDescs.push(n.props.description);
  });
  assert.ok(settingsDescs.includes("Team 5x · centeva@example.com · ~/.config/opencode/claude-accounts/centeva"));
  assert.ok(settingsDescs.some((d) => d.startsWith("Max 20x · kraken@example.com · ~/.config/opencode/claude-accounts/kraken")));
  (switches[4]!.props.onChange as (e: unknown) => void)({ checked: false });
  assert.deepEqual(calls[calls.length - 1], ["setShowConfigDir", [false]]);
});

type Spec = Record<string, unknown>;
type TitlebarView = { label: string; icon: string; title?: string; busy?: boolean; pressed?: boolean } | null;

interface Harness {
  contributions: Record<string, Spec[]>;
  rpcCalls: Array<[string, string, unknown]>;
  rpcEvents: { listeners: Array<(...a: unknown[]) => void> };
  toasts: unknown[];
  delays: number[];
  popoverCalls: Array<[string, unknown]>;
  popover: { open: boolean };
  hot: { save?: () => unknown; load?: (s: unknown) => void };
  settle(): Promise<void>;
}

function signal() {
  const listeners: Array<(...a: unknown[]) => void> = [];
  return {
    listeners,
    Connect(cb: (...a: unknown[]) => void) {
      listeners.push(cb);
      return { Connected: true, Disconnect() {} };
    },
  };
}

function setupInit(rpc: (method: string) => Promise<unknown>, storeDefaults: Record<string, unknown> = {}): Harness {
  const contributions: Record<string, Spec[]> = {};
  const add = (kind: string) => (spec: Spec) => {
    (contributions[kind] ??= []).push(spec);
    return { Withdraw() {}, Refresh() {} };
  };
  const rpcCalls: Array<[string, string, unknown]> = [];
  const rpcEvents = signal();
  const toasts: unknown[] = [];
  const pending: Array<Promise<unknown>> = [];
  const popoverCalls: Array<[string, unknown]> = [];
  const popover = { open: false };
  const hot: Harness["hot"] = {};
  const store = (name: string, initial: unknown) => {
    let v = name in storeDefaults ? storeDefaults[name] : initial;
    let ver = 0;
    return { Get: () => v, Set: (x: unknown) => { v = x; ver++; }, Version: () => ver, Changed: signal() };
  };
  const services: Record<string, unknown> = {
    Server: {
      RpcAsync: async (id: string, method: string, input: unknown) => {
        rpcCalls.push([id, method, input]);
        return rpc(method);
      },
      OnEvent: (prefix: string) => {
        assert.equal(prefix, "rpc");
        return rpcEvents;
      },
      IsLive: () => true,
      Connected: signal(),
    },
    Layout: { OpenSettings: (id: string) => void popoverCalls.push(["OpenSettings", id]) },
    Popover: {
      Toggle: (spec: unknown) => {
        popoverCalls.push(["Toggle", spec]);
        popover.open = !popover.open;
      },
      Open: (spec: unknown) => {
        popoverCalls.push(["Open", spec]);
        popover.open = true;
      },
      Close: () => {
        popoverCalls.push(["Close", null]);
        popover.open = false;
      },
      IsOpen: (id: string) => id === "quick" && popover.open,
    },
    Toast: { Show: (t: unknown) => void toasts.push(t) },
    Store: { Value: (n: string, d: unknown) => store(n, d) },
    I18n: { Direction: () => "ltr" },
    System: { Now: () => NOW },
  };
  let version = 0;
  const ctx = {
    id: "provider-manager",
    GetService: (name: string) => services[name],
    CreateSignal: () => ({ Fire: () => void version++, Version: () => version, Connect() { return { Disconnect() {} }; } }),
    BindHotState: (save: () => unknown, load: (s: unknown) => void) => {
      hot.save = save;
      hot.load = load;
    },
    Disposing: signal(),
    AddPanel: add("panel"),
    AddTitlebarItem: add("titlebar"),
    AddComposerPill: add("pill"),
    AddPopover: add("popover"),
    AddSlot: add("slot"),
    AddSettingsPage: add("settings"),
    AddCommand: add("command"),
  };
  const delays: number[] = [];
  const task = {
    spawn: (fn: () => unknown) => {
      pending.push(Promise.resolve().then(fn));
      return {};
    },
    delay: (sec: number) => {
      delays.push(sec);
      return {};
    },
    cancel() {},
  };
  const pluginLib = { defineWindow: (setup: (c: unknown) => void) => ({ setup }) };
  const half = loadRune("init.js", { "@opencode/plugin": pluginLib, "@opencode/ui": ui }, { task }) as { setup(c: unknown): void };
  half.setup(ctx);
  return {
    contributions,
    rpcCalls,
    rpcEvents,
    toasts,
    delays,
    popoverCalls,
    popover,
    hot,
    async settle() {
      while (pending.length > 0) await pending.shift();
    },
  };
}

const showCircle = (h: Harness, id: string): TitlebarView => {
  const spec = h.contributions.titlebar!.find((c) => c.id === id)!;
  return (spec.show as () => TitlebarView)();
};
const renderRail = (h: Harness, width: number): UiNode | null =>
  (h.contributions.slot![0]!.render as (v: unknown, p: unknown) => UiNode | null)(mockView, { width, height: 800 });

test("init.js unwraps { output: snapshot } envelope from /api/rpc", async () => {
  const snapshot = populatedSnapshot();
  const h = setupInit(async () => ({ ok: true, status: 200, json: { output: snapshot }, text: "" }));
  await h.settle();
  const shown = showCircle(h, "claude");
  assert.ok(shown && shown.label.toLowerCase().includes("centeva"), `expected circle label with centeva, got ${JSON.stringify(shown)}`);
});

test("init.js registers three circles, a quick popover, a right rail, settings and two commands", async () => {
  const snapshot = populatedSnapshot();
  const h = setupInit(async () => ({ ok: true, status: 200, json: { data: snapshot }, text: "" }));
  const { contributions } = h;

  // Before the first snapshot: one loading circle, not three.
  assert.deepEqual(showCircle(h, "claude"), { label: "Limits", title: "Provider Manager: loading", icon: "claude", busy: true, pressed: false });
  assert.equal(showCircle(h, "openai"), null);
  assert.equal(showCircle(h, "antigravity"), null);
  await h.settle();

  assert.equal(contributions.panel, undefined, "no side panel");
  assert.equal(contributions.pill, undefined, "nothing above the composer");
  assert.deepEqual(contributions.titlebar?.map((c) => c.id), ["claude", "openai", "antigravity"]);
  assert.deepEqual(contributions.popover?.map((c) => c.id), ["quick"]);
  assert.equal(contributions.popover?.[0]?.width, 288);
  assert.equal(contributions.slot?.length, 1);
  assert.equal(contributions.slot?.[0]?.at, "window.right");
  assert.equal(contributions.slot?.[0]?.id, "rail");
  assert.equal(contributions.settings?.length, 1);
  assert.deepEqual(contributions.command?.map((c) => c.id), ["toggle-rail", "refresh"]);
  assert.equal((contributions.command?.[0]?.slash as { name: string }).name, "providers");
  assert.equal(contributions.command?.[0]?.bind, "mod+shift+u");
  assert.deepEqual(h.delays, [30]);
  assert.deepEqual(h.rpcCalls[0], ["provider-manager", "getSnapshot", { refreshIfStale: true }]);

  assert.deepEqual(showCircle(h, "claude"), { label: "Centeva 0%", title: "Claude · Centeva · 5h 0% · 7d 69%", icon: "claude", pressed: false });
  assert.equal(showCircle(h, "openai")?.label, "Codex 22%");
  assert.equal(showCircle(h, "antigravity")?.label, "AGY 100%");

  // Clicking a circle toggles the quick popover anchored to that circle; only it shows pressed.
  (contributions.titlebar![1]!.run as () => void)();
  assert.deepEqual(h.popoverCalls[0], ["Toggle", { id: "quick", anchorKey: "plugin-titlebar-provider-manager.openai", triggerKey: "plugin-titlebar-provider-manager.openai", side: "top", align: "start", gap: 8 }]);
  assert.equal(showCircle(h, "openai")?.pressed, true);
  assert.equal(showCircle(h, "claude")?.pressed, false);
  // Clicking another circle while open moves the popover rather than closing it.
  (contributions.titlebar![0]!.run as () => void)();
  assert.equal(h.popoverCalls[1]![0], "Open");
  assert.equal((h.popoverCalls[1]![1] as { anchorKey: string }).anchorKey, "plugin-titlebar-provider-manager.claude");
  assert.equal(showCircle(h, "claude")?.pressed, true);
  // Clicking the same circle again closes it.
  (contributions.titlebar![0]!.run as () => void)();
  assert.equal(h.popoverCalls[2]![0], "Toggle");
  assert.equal(h.popover.open, false);
  assert.equal(showCircle(h, "claude")?.pressed, false);

  // The popover fills its frame.
  const popTree = (contributions.popover![0]!.render as (v: unknown, p: unknown) => UiNode)(mockView, {});
  assert.equal(popTree.props.w, "full");
  assert.ok(inspect(popTree).texts.includes("Kraken"));

  // The rail: nothing below 1120pt, the full rail from there.
  assert.equal(renderRail(h, 1000), null);
  const rail = renderRail(h, 1280);
  assert.ok(rail);
  assert.equal(rail.props.w, 252);
  const railInfo = inspect(rail);
  assert.ok(railInfo.texts.includes("Kraken") && railInfo.texts.includes("…/claude-accounts/centeva"));
  // × collapses it even on a wide window.
  (railInfo.byKey.get("rail-close")?.props.onPress as () => void)();
  assert.equal(renderRail(h, 1280), null);
  // The popover's "Show rail" re-opens it and closes the popover.
  (contributions.titlebar![0]!.run as () => void)();
  assert.equal(h.popover.open, true);
  const pop = inspect((contributions.popover![0]!.render as (v: unknown, p: unknown) => UiNode)(mockView, {}));
  assert.equal(pop.byKey.get("pop-rail")?.props.text, "Show rail");
  (pop.byKey.get("pop-rail")?.props.onPress as () => void)();
  assert.equal(h.popover.open, false);
  assert.ok(renderRail(h, 1280));
  // /providers toggles it closed, then forces it open even on a narrow window.
  (contributions.command![0]!.run as () => void)();
  assert.equal(renderRail(h, 1280), null);
  assert.equal(renderRail(h, 900), null);
  (contributions.command![0]!.run as () => void)();
  assert.ok(renderRail(h, 900), "toggling on a narrow window forces the rail open");
  // The override survives hot reloads.
  assert.equal((h.hot.save!() as { railOverride: unknown }).railOverride, "open");

  // Settings render and list the three visibility entries.
  const entries = (contributions.settings![0]!.entries as Array<{ id: string }>).map((e) => e.id);
  for (const id of ["show-right-rail", "show-titlebar", "show-config-dir"]) assert.ok(entries.includes(id), `settings entries missing ${id}`);
  assert.ok(!entries.includes("show-composer-pill"));
  inspect((contributions.settings![0]!.render as (v: unknown, p: unknown) => UiNode)(mockView, {}));

  // A pushed snapshot with a new auto-rotation event raises a toast.
  const pushed = { ...rotatedSnapshot(), recentEvents: [{ id: "new-1", timestamp: iso(0), kind: "auto_rotated", provider: "anthropic", summary: "Rotated to Kraken" }, ...snapshot.recentEvents] };
  for (const l of h.rpcEvents.listeners) l({ type: "rpc.provider-manager.snapshot", data: { data: pushed }, serverId: "local" });
  for (const l of h.rpcEvents.listeners) l({ type: "rpc.other-plugin.snapshot", data: { data: snapshot }, serverId: "local" });
  await h.settle();
  assert.equal(h.toasts.length, 1);
  assert.equal(showCircle(h, "claude")?.label, "Kraken 3%");
  assert.equal(showCircle(h, "openai"), null, "the pushed snapshot has no OpenAI accounts");
});

test("init.js keeps the rail closed when disabled, unless explicitly opened", async () => {
  const h = setupInit(async () => ({ ok: true, status: 200, json: populatedSnapshot(), text: "" }), { "show-right-rail": false, "show-titlebar": false });
  await h.settle();
  assert.equal(renderRail(h, 1600), null);
  assert.equal(showCircle(h, "claude"), null, "circles hide when disabled");
  (h.contributions.command![0]!.run as () => void)();
  assert.ok(renderRail(h, 1600));
});