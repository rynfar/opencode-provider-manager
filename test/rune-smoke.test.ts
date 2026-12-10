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
  summarizeProviderRing(s: unknown, provider: string): { id: string; provider: string; icon: string; tooltip: string; percent: number; window: { id: string } | null } | null;
  cardMaxHeight(h: unknown): number;
  floatMinWidth(v: unknown): number;
  hasChatRoomForFloat(o: unknown): boolean;
  formatShortAge(iso: string | undefined, now: number): string;
};
const ui = makeMockUi();
const view = loadRune("view.js", { "@opencode/ui": ui }) as {
  renderFloatingCard(v: unknown, s: unknown, a: unknown): UiNode;
  renderRings(v: unknown, s: unknown, a: unknown): UiNode | null;
  renderOverlay(v: unknown, s: unknown, a: unknown): UiNode | null;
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
  assert.deepEqual(stores.map((s) => s.name).sort(), ["float-min-width", "show-config-dir", "show-right-rail", "show-titlebar"]);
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

test("summarizeProviderRing", () => {
  const snap = populatedSnapshot();
  const claudeRing = fmt.summarizeProviderRing(snap, "anthropic");
  assert.deepEqual({ ...claudeRing, window: claudeRing?.window?.id }, { id: "claude", provider: "anthropic", icon: "claude", tooltip: "Centeva · 5h 0% · 7d 69%", percent: 69, window: "seven_day" });
  const codex = fmt.summarizeProviderRing(snap, "openai");
  assert.equal(codex?.tooltip, "Codex · 5h 22% · 7d 51%");
  assert.equal(codex?.percent, 51);
  assert.equal(codex?.icon, "openai");
  const agyRing = fmt.summarizeProviderRing(snap, "antigravity");
  assert.equal(agyRing?.tooltip, "Antigravity · Claude / GPT 5h 100%");
  assert.equal(agyRing?.percent, 100);
  assert.equal(fmt.summarizeProviderRing(rotatedSnapshot(), "anthropic")?.tooltip, "Kraken · 5h 3% · 7d 12%");

  // The weekly peak is not hidden behind a quiet 5h window.
  const agy = { accounts: [{ id: "antigravity:x", provider: "antigravity", windows: [
    win("g5", 11, HOUR, { group: "Gemini Models", kind: "session", windowDurationMins: 300 }),
    win("g7", 89, 2 * 24 * HOUR, { group: "Gemini Models", kind: "weekly", windowDurationMins: 10080 }),
  ] }] };
  assert.equal(fmt.summarizeProviderRing(agy, "antigravity")?.tooltip, "Antigravity · Gemini 7d 89%");
  assert.equal(fmt.summarizeProviderRing(agy, "antigravity")?.percent, 89);

  const claudeOnly = { ...snap, accounts: snap.accounts.filter((a) => a.provider === "anthropic") };
  assert.equal(fmt.summarizeProviderRing(claudeOnly, "openai"), null);
  assert.equal(fmt.summarizeProviderRing(claudeOnly, "antigravity"), null);
  assert.equal(fmt.summarizeProviderRing({ accounts: [] }, "anthropic"), null);
  assert.equal(fmt.summarizeProviderRing(null, "anthropic"), null);
  assert.equal(fmt.summarizeProviderRing(snap, "other"), null);
});

test("cardMaxHeight, floatMinWidth and hasChatRoomForFloat", () => {
  assert.equal(fmt.cardMaxHeight(900), 796);
  assert.equal(fmt.cardMaxHeight(250), 220);
  assert.equal(fmt.cardMaxHeight(0), 560);
  assert.equal(fmt.cardMaxHeight(undefined), 560);
  assert.equal(fmt.floatMinWidth(undefined), 1340);
  assert.equal(fmt.floatMinWidth(1180), 1180);
  assert.equal(fmt.floatMinWidth("wide"), 1340);
  assert.equal(fmt.floatMinWidth(10), 1340);
  const room = { width: 1440, sessionId: "ses_1", narrow: false, sidePanel: false, minWidth: 1340 };
  assert.equal(fmt.hasChatRoomForFloat(room), true);
  assert.equal(fmt.hasChatRoomForFloat({ ...room, width: 1339 }), false);
  assert.equal(fmt.hasChatRoomForFloat({ ...room, width: 1200, minWidth: 1180 }), true);
  assert.equal(fmt.hasChatRoomForFloat({ ...room, sessionId: "" }), false);
  assert.equal(fmt.hasChatRoomForFloat({ ...room, sessionId: undefined }), false);
  assert.equal(fmt.hasChatRoomForFloat({ ...room, narrow: true }), false);
  assert.equal(fmt.hasChatRoomForFloat({ ...room, sidePanel: true }), false);
  assert.equal(fmt.hasChatRoomForFloat(null), false);
});

function recordingActions() {
  const calls: Array<[string, unknown[]]> = [];
  const names = ["refresh", "promote", "unpin", "reorder", "setPolicy", "openSettings", "openQuick", "toggleCard", "closeCard", "setShowTitlebar", "setShowRightRail", "setShowConfigDir", "setFloatMinWidth"];
  const actions: Record<string, (...args: unknown[]) => void> = {};
  for (const n of names) actions[n] = (...args: unknown[]) => void calls.push([n, args]);
  return { actions, calls };
}

test("renderFloatingCard with a populated multi-provider snapshot", () => {
  const { actions, calls } = recordingActions();
  const tree = view.renderFloatingCard(mockView, { snapshot: populatedSnapshot(), loading: false, nowMs: NOW, lastCheckedAt: iso(-2 * MIN), maxCardH: 640 }, actions);
  const { texts, buttons, badges, byKey, rings, icons } = inspect(tree);
  // A content-sized card pinned in the chat's right margin, never a full-height column.
  assert.equal(tree.type, "frame");
  assert.equal(tree.props.key, "pm-float-card");
  assert.deepEqual(tree.props.pin, { top: 48, right: 16 });
  assert.equal(tree.props.w, 268);
  assert.equal(tree.props.h, undefined, "no full-height card");
  assert.equal(tree.props.maxH, 640);
  assert.equal(tree.props.shadow, "floating");
  assert.equal(tree.props.fill, "bg-weak");
  assert.equal(tree.props.radius, 10);
  assert.equal(tree.props.clip, true);
  assert.equal(byKey.get("card-header")?.props.h, 28);
  assert.equal(byKey.get("pm-card-body")?.props.scrollY, true);
  assert.equal(byKey.get("pm-card-body")?.props.grow, undefined, "the body hugs its content");
  // Account names never truncate; the plan tag is what gives way.
  const names: UiNode[] = [];
  walk(tree, (n) => { if (n.type === "text" && ["Centeva", "Kraken", "Rynfar"].includes(String(n.props.content))) names.push(n); });
  assert.equal(names.length, 3);
  for (const n of names) {
    assert.equal(n.props.shrink, false, `${String(n.props.content)} must not shrink`);
    assert.notEqual(n.props.truncate, true);
  }
  const active = byKey.get("active-centeva");
  assert.equal(active?.props.px, 3, "the Active tag stays compact");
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
  assert.equal(frames.length, 1, "the card is the only frame");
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
  (byKey.get("card-close")?.props.onPress as () => void)();
  assert.deepEqual(calls, [
    ["reorder", [["kraken", "centeva", "rynfar"]]],
    ["promote", ["rynfar"]],
    ["refresh", []],
    ["openSettings", []],
    ["closeCard", []],
  ]);
  assert.equal(view.renderFloatingCard(mockView, { snapshot: populatedSnapshot(), nowMs: NOW }, actions).props.maxH, 560, "default height cap");

  const hidden = inspect(view.renderFloatingCard(mockView, { snapshot: populatedSnapshot(), nowMs: NOW, showConfigDir: false }, actions));
  assert.ok(!hidden.texts.some((t) => t.includes("claude-accounts") || t === "~/.codex" || t === "~/.gemini/antigravity"));
});

test("renderFloatingCard empty, loading and unreachable states", () => {
  const { actions } = recordingActions();
  const unreachable = inspect(view.renderFloatingCard(mockView, { snapshot: null, loading: false, error: "Not Found", nowMs: NOW }, actions));
  assert.ok(unreachable.texts.includes("Server plugin not loaded"));
  assert.ok(unreachable.texts.some((t) => t.includes('"plugins"') && t.includes("/reload")));
  assert.ok(unreachable.buttons.some((b) => b.props.text === "Retry"));
  const loading = inspect(view.renderFloatingCard(mockView, { snapshot: null, loading: true, nowMs: NOW }, actions));
  assert.ok(loading.byKey.has("loading"));
  const empty = inspect(view.renderFloatingCard(mockView, { snapshot: { accounts: [], policy: POLICY }, nowMs: NOW }, actions));
  assert.ok(empty.texts.includes("No subscription accounts detected yet."));
  assert.ok(inspect(view.renderFloatingCard(mockView, undefined, undefined)).texts.includes("Server plugin not loaded"));
});

test("renderRings and renderOverlay", () => {
  const { actions, calls } = recordingActions();
  const row = view.renderRings(mockView, { snapshot: populatedSnapshot(), nowMs: NOW, pressedRing: "openai" }, actions);
  assert.ok(row);
  assert.equal(row.type, "row", "rings sit in a horizontal row");
  assert.deepEqual(row.props.pin, { left: 12, bottom: 10 });
  assert.deepEqual(row.children.map((c) => (c as UiNode).props.key), ["pm-ring-claude", "pm-ring-openai", "pm-ring-antigravity"]);
  const info = inspect(row);
  assert.equal(info.rings.length, 3);
  assert.deepEqual(info.rings.map((r) => r.props.percentage), [69, 51, 100]);
  assert.ok(info.rings.every((r) => r.props.size === 26 && r.props.strokeWidth === 2.2 && r.props.track === "surface-4"));
  assert.deepEqual(info.rings.map((r) => r.props.progress), ["icon-base", "icon-base", "status-danger"]);
  assert.deepEqual(info.icons, ["claude", "openai", "antigravity"]);
  for (const c of row.children as UiNode[]) {
    assert.equal(c.props.w, 28);
    assert.equal(c.props.h, 28);
    assert.equal(c.props.radius, 14);
    assert.equal(c.props.role, "button");
    assert.equal(c.props.center, true);
    assert.equal(c.props.helpSide, "top");
    assert.equal(c.children.length, 2);
    assert.equal((c.children[0] as UiNode).type, "progressCircle");
    const iconBox = c.children[1] as UiNode;
    assert.deepEqual(iconBox.props.pin, { left: 0, right: 0, top: 0, bottom: 0 }, "the logo is centered inside the ring");
    assert.equal((iconBox.children[0] as UiNode).props.size, 12);
  }
  assert.equal(info.byKey.get("pm-ring-claude")?.props.help, "Centeva · 5h 0% · 7d 69%");
  assert.equal(info.byKey.get("pm-ring-openai")?.props.help, "Codex · 5h 22% · 7d 51%");
  assert.equal(info.byKey.get("pm-ring-openai")?.props.fill, "surface-selected", "the ring that opened the popover shows pressed");
  assert.equal(info.byKey.get("pm-ring-claude")?.props.fill, "surface-1");
  (info.byKey.get("pm-ring-antigravity")?.props.onPress as () => void)();
  assert.deepEqual(calls, [["openQuick", ["antigravity"]]]);

  // Before the first snapshot: one faint Claude ring. Providers without accounts are omitted.
  const pending = inspect(view.renderRings(mockView, { snapshot: null, loading: true }, actions));
  assert.deepEqual([...pending.byKey.keys()].filter((k) => k.startsWith("pm-ring-") && !k.startsWith("pm-ring-icon")), ["pm-ring-claude"]);
  assert.equal(pending.byKey.get("pm-ring-claude")?.props.opacity, 0.6);
  const snap = populatedSnapshot();
  const claudeOnly = inspect(view.renderRings(mockView, { snapshot: { ...snap, accounts: snap.accounts.filter((a) => a.provider === "anthropic") } }, actions));
  assert.equal(claudeOnly.rings.length, 1);

  // The overlay root covers the window without fill or press handler.
  const overlay = view.renderOverlay(mockView, { snapshot: snap, nowMs: NOW, showRings: true, cardVisible: true, maxCardH: 600 }, actions);
  assert.ok(overlay);
  assert.equal(overlay.props.key, "pm-overlay");
  assert.equal(overlay.props.fill, undefined);
  assert.equal(overlay.props.onPress, undefined);
  assert.deepEqual(overlay.children.map((c) => (c as UiNode).props.key), ["pm-rings", "pm-float-card"]);
  const ringsOnly = view.renderOverlay(mockView, { snapshot: snap, showRings: true, cardVisible: false }, actions);
  assert.equal(ringsOnly?.children[1], null);
  assert.equal(view.renderOverlay(mockView, { snapshot: snap, showRings: false, cardVisible: false }, actions), null);
});

test("renderPopover", () => {
  const { actions, calls } = recordingActions();
  const tree = view.renderPopover(mockView, { snapshot: rotatedSnapshot(), nowMs: NOW }, actions);
  assert.equal(tree.props.w, "full", "the popover fills its host frame");
  const populated = inspect(tree);
  assert.ok(populated.texts.includes("Kraken") && populated.texts.includes("Centeva"));
  assert.ok(populated.texts.includes("5h 100% · 7d 70%"));
  assert.ok(populated.texts.includes("Active"));
  assert.equal(populated.byKey.get("pop-card")?.props.text, "Show card");
  assert.equal(populated.byKey.get("pop-settings")?.type, "iconButton");
  const full = inspect(view.renderPopover(mockView, { snapshot: populatedSnapshot(), nowMs: NOW, cardVisible: true, cardRoom: true }, actions));
  assert.ok(full.texts.includes("Codex") && full.texts.includes("Gemini") && full.texts.includes("Claude / GPT"));
  assert.equal(full.byKey.get("pop-card")?.props.text, "Hide card");
  assert.equal(full.byKey.get("pop-card")?.props.disabled, false);
  const cramped = inspect(view.renderPopover(mockView, { snapshot: populatedSnapshot(), nowMs: NOW, cardVisible: false, cardRoom: false }, actions));
  assert.equal(cramped.byKey.get("pop-card")?.props.disabled, true, "no card toggle without room for it");
  assert.ok(full.texts.includes("1h 30m"));
  assert.equal(full.rings.length, 6);
  assert.deepEqual(full.icons, ["claude", "openai", "antigravity", "antigravity"]);
  // Antigravity rows show the peak window (Gemini 7d 30% beats 5h 10%) with a window tag.
  const gemini = inspect(full.byKey.get("pop-antigravity:default-Gemini Models"));
  assert.ok(gemini.texts.includes("30%") && gemini.texts.includes("7d"));
  (populated.byKey.get("pop-promote-centeva")?.props.onPress as () => void)();
  (populated.byKey.get("pop-refresh")?.props.onPress as () => void)();
  (populated.byKey.get("pop-card")?.props.onPress as () => void)();
  (populated.byKey.get("pop-settings")?.props.onPress as () => void)();
  assert.deepEqual(calls.map((c) => c[0]), ["promote", "refresh", "toggleCard", "openSettings"]);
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
  assert.equal(buttons.find((b) => b.props.key === "float-min-1340")?.props.variant, "primary", "1340 is the default auto-hide width");
  (buttons.find((b) => b.props.key === "float-min-1500")?.props.onPress as () => void)();
  assert.deepEqual(calls[calls.length - 1], ["setFloatMinWidth", [1500]]);
  const titles: string[] = [];
  walk(tree, (n) => { if (n.type === "settingsRow") titles.push(String(n.props.title)); });
  for (const t of ["Floating chat card (auto on wide)", "Auto-hide width", "Bottom-left provider rings", "Show config paths"]) assert.ok(titles.includes(t), `settings missing ${t}`);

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

interface Harness {
  contributions: Record<string, Spec[]>;
  rpcCalls: Array<[string, string, unknown]>;
  rpcEvents: { listeners: Array<(...a: unknown[]) => void> };
  toasts: unknown[];
  delays: number[];
  popoverCalls: Array<[string, unknown]>;
  popover: { open: boolean };
  hot: { save?: () => unknown; load?: (s: unknown) => void };
  layout: { narrow: boolean; panels: Record<string, string> };
  routed: { session: { id: string } | null };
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
  const layout: Harness["layout"] = { narrow: false, panels: {} };
  const routed: Harness["routed"] = { session: { id: "ses_chat" } };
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
    Layout: {
      OpenSettings: (id: string) => void popoverCalls.push(["OpenSettings", id]),
      Narrow: () => layout.narrow,
      StoredPanels: (sid?: string) => {
        assert.equal(sid, routed.session?.id);
        return Object.keys(layout.panels);
      },
      PanelState: (key: string, sid?: string) => {
        assert.equal(sid, routed.session?.id);
        return layout.panels[key] ?? "closed";
      },
    },
    Sessions: { Routed: () => routed.session },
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
    layout,
    routed,
    async settle() {
      while (pending.length > 0) await pending.shift();
    },
  };
}

const slot = (h: Harness, at: string): Spec => {
  const found = h.contributions.slot!.filter((c) => c.at === at);
  assert.equal(found.length, 1, `exactly one ${at} slot`);
  return found[0]!;
};
// Feeds the silent window.right probe a window size; it must always draw nothing.
const probe = async (h: Harness, width: number, height = 900): Promise<void> => {
  const out = (slot(h, "window.right").render as (v: unknown, p: unknown) => unknown)(mockView, { width, height });
  assert.equal(out, null, "the window.right probe never allocates a sidebar");
  await h.settle();
};
const renderOverlay = (h: Harness): UiNode | null =>
  (slot(h, "window.overlay").render as (v: unknown, p: unknown) => UiNode | null)(mockView, { server: "local" });
const overlayKeys = (h: Harness): string[] => {
  const tree = renderOverlay(h);
  return tree ? (tree.children.filter(Boolean) as UiNode[]).map((c) => String(c.props.key)) : [];
};
const ringKeys = (h: Harness): string[] => {
  const tree = renderOverlay(h);
  const row = tree ? (tree.children.find((c) => c && (c as UiNode).props.key === "pm-rings") as UiNode | undefined) : undefined;
  return row ? row.children.map((c) => String((c as UiNode).props.key)) : [];
};
const findCard = (h: Harness): UiNode | undefined => {
  const tree = renderOverlay(h);
  return tree ? (tree.children.find((c) => c && (c as UiNode).props.key === "pm-float-card") as UiNode | undefined) : undefined;
};
const pressRing = (h: Harness, id: string): void => {
  const tree = renderOverlay(h);
  assert.ok(tree);
  const node = inspect(tree).byKey.get(`pm-ring-${id}`);
  assert.ok(node, `ring ${id} is drawn`);
  (node.props.onPress as () => void)();
};

test("init.js unwraps { output: snapshot } envelope from /api/rpc", async () => {
  const snapshot = populatedSnapshot();
  const h = setupInit(async () => ({ ok: true, status: 200, json: { output: snapshot }, text: "" }));
  await h.settle();
  const tree = renderOverlay(h);
  assert.ok(tree);
  assert.equal(inspect(tree).byKey.get("pm-ring-claude")?.props.help, "Centeva · 5h 0% · 7d 69%");
});

test("init.js registers overlay rings, a floating card, a quick popover, settings and two commands", async () => {
  const snapshot = populatedSnapshot();
  const h = setupInit(async () => ({ ok: true, status: 200, json: { data: snapshot }, text: "" }));
  const { contributions } = h;

  // Before the first snapshot: one placeholder Claude ring, no card.
  assert.deepEqual(ringKeys(h), ["pm-ring-claude"]);
  assert.equal(findCard(h), undefined);
  await h.settle();

  assert.equal(contributions.titlebar, undefined, "no sidebar-footer titlebar items");
  assert.equal(contributions.panel, undefined, "no side panel");
  assert.equal(contributions.pill, undefined, "nothing above the composer");
  assert.deepEqual(contributions.popover?.map((c) => c.id), ["quick"]);
  assert.equal(contributions.popover?.[0]?.width, 288);
  assert.equal(contributions.slot?.length, 2);
  assert.equal(slot(h, "window.right").id, "size-probe");
  assert.equal(slot(h, "window.overlay").id, "overlay");
  assert.equal(contributions.settings?.length, 1);
  assert.deepEqual(contributions.command?.map((c) => c.id), ["toggle-card", "refresh"]);
  assert.equal((contributions.command?.[0]?.slash as { name: string }).name, "providers");
  assert.equal(contributions.command?.[0]?.bind, "mod+shift+u");
  assert.deepEqual(h.delays, [30]);
  assert.deepEqual(h.rpcCalls[0], ["provider-manager", "getSnapshot", { refreshIfStale: true }]);

  // Three rings at bottom-left; the overlay root has no fill or press handler.
  assert.deepEqual(ringKeys(h), ["pm-ring-claude", "pm-ring-openai", "pm-ring-antigravity"]);
  const root = renderOverlay(h)!;
  assert.equal(root.props.key, "pm-overlay");
  assert.equal(root.props.fill, undefined);
  assert.equal(root.props.onPress, undefined);
  const ringInfo = inspect(root);
  assert.deepEqual(ringInfo.rings.map((r) => r.props.percentage), [69, 51, 100]);

  // Clicking a ring toggles the quick popover anchored to that ring; only it shows pressed.
  pressRing(h, "openai");
  assert.deepEqual(h.popoverCalls[0], ["Toggle", { id: "quick", anchorKey: "pm-ring-openai", triggerKey: "pm-ring-openai", side: "top", align: "start", gap: 8 }]);
  assert.equal(inspect(renderOverlay(h)).byKey.get("pm-ring-openai")?.props.fill, "surface-selected");
  // Clicking another ring while open moves the popover rather than closing it.
  pressRing(h, "claude");
  assert.equal(h.popoverCalls[1]![0], "Open");
  assert.equal((h.popoverCalls[1]![1] as { anchorKey: string }).anchorKey, "pm-ring-claude");
  // Clicking the same ring again closes it.
  pressRing(h, "claude");
  assert.equal(h.popoverCalls[2]![0], "Toggle");
  assert.equal(h.popover.open, false);
  assert.equal(inspect(renderOverlay(h)).byKey.get("pm-ring-claude")?.props.fill, "surface-1");

  // The popover fills its frame.
  const popTree = (contributions.popover![0]!.render as (v: unknown, p: unknown) => UiNode)(mockView, {});
  assert.equal(popTree.props.w, "full");
  assert.ok(inspect(popTree).texts.includes("Kraken"));

  // The floating card: none below the 1340pt default, a content-sized card from there.
  await probe(h, 1300);
  assert.equal(findCard(h), undefined);
  await probe(h, 1440, 900);
  const card = findCard(h);
  assert.ok(card);
  assert.deepEqual(card.props.pin, { top: 48, right: 16 });
  assert.equal(card.props.w, 268);
  assert.equal(card.props.h, undefined);
  assert.equal(card.props.maxH, 796);
  assert.equal(card.props.shadow, "floating");
  assert.ok(inspect(card).texts.includes("…/claude-accounts/centeva"));
  assert.deepEqual(overlayKeys(h), ["pm-rings", "pm-float-card"]);

  // It disappears when a side panel becomes visible, and returns when it is only listed.
  h.layout.panels = { "opencode:files": "visible" };
  assert.equal(findCard(h), undefined, "hidden while a side panel is visible");
  h.layout.panels = { "opencode:files": "listed" };
  assert.ok(findCard(h));
  // …on a narrow layout.
  h.layout.narrow = true;
  assert.equal(findCard(h), undefined);
  h.layout.narrow = false;
  // …over Home or Settings (no routed session), even when forced open.
  h.routed.session = null;
  assert.equal(findCard(h), undefined);
  assert.deepEqual(ringKeys(h).length, 3, "rings stay on Home");
  h.routed.session = { id: "ses_chat" };
  assert.ok(findCard(h));

  // × collapses it even on a wide window; the popover's "Show card" brings it back.
  (inspect(findCard(h)).byKey.get("card-close")?.props.onPress as () => void)();
  assert.equal(findCard(h), undefined);
  pressRing(h, "claude");
  assert.equal(h.popover.open, true);
  const pop = inspect((contributions.popover![0]!.render as (v: unknown, p: unknown) => UiNode)(mockView, {}));
  assert.equal(pop.byKey.get("pop-card")?.props.text, "Show card");
  (pop.byKey.get("pop-card")?.props.onPress as () => void)();
  assert.equal(h.popover.open, false);
  assert.ok(findCard(h));

  // /providers toggles the card on a wide window…
  (contributions.command![0]!.run as () => void)();
  assert.equal(findCard(h), undefined);
  (contributions.command![0]!.run as () => void)();
  assert.ok(findCard(h));
  assert.equal((h.hot.save!() as { floatOverride: unknown }).floatOverride, "open", "the override survives hot reloads");
  // …and opens the quick popover from the first ring when the chat is too narrow.
  await probe(h, 1200);
  assert.equal(findCard(h), undefined, "even a forced-open card yields to a narrow window");
  const before = h.popoverCalls.length;
  (contributions.command![0]!.run as () => void)();
  assert.equal(h.popover.open, true);
  assert.equal((h.popoverCalls[before]![1] as { anchorKey: string }).anchorKey, "pm-ring-claude");
  (contributions.command![0]!.run as () => void)();
  assert.equal(h.popover.open, false, "the command closes the popover again");

  // The auto-hide width is configurable.
  const settingsTree = (contributions.settings![0]!.render as (v: unknown, p: unknown) => UiNode)(mockView, {});
  (inspect(settingsTree).buttons.find((b) => b.props.key === "float-min-1180")?.props.onPress as () => void)();
  assert.ok(findCard(h), "1200pt clears a 1180pt auto-hide width");

  // Settings list the visibility entries.
  const entries = (contributions.settings![0]!.entries as Array<{ id: string }>).map((e) => e.id);
  for (const id of ["show-right-rail", "float-min-width", "show-titlebar", "show-config-dir"]) assert.ok(entries.includes(id), `settings entries missing ${id}`);
  assert.ok(!entries.includes("show-composer-pill"));

  // A pushed snapshot with a new auto-rotation event raises a toast.
  const pushed = { ...rotatedSnapshot(), recentEvents: [{ id: "new-1", timestamp: iso(0), kind: "auto_rotated", provider: "anthropic", summary: "Rotated to Kraken" }, ...snapshot.recentEvents] };
  for (const l of h.rpcEvents.listeners) l({ type: "rpc.provider-manager.snapshot", data: { data: pushed }, serverId: "local" });
  for (const l of h.rpcEvents.listeners) l({ type: "rpc.other-plugin.snapshot", data: { data: snapshot }, serverId: "local" });
  await h.settle();
  assert.equal(h.toasts.length, 1);
  assert.equal(inspect(renderOverlay(h)).byKey.get("pm-ring-claude")?.props.help, "Kraken · 5h 3% · 7d 12%");
  assert.deepEqual(ringKeys(h), ["pm-ring-claude"], "the pushed snapshot has no OpenAI or Antigravity accounts");
});

test("init.js keeps the card closed and rings hidden when disabled, unless explicitly opened", async () => {
  const h = setupInit(async () => ({ ok: true, status: 200, json: populatedSnapshot(), text: "" }), { "show-right-rail": false, "show-titlebar": false });
  await h.settle();
  await probe(h, 1600);
  assert.equal(renderOverlay(h), null, "nothing drawn: no rings, no card");
  (h.contributions.command![0]!.run as () => void)();
  assert.deepEqual(overlayKeys(h), ["pm-float-card"]);
  // Without room and without rings to anchor to, the command still flips the preference.
  await probe(h, 1000);
  assert.equal(renderOverlay(h), null);
  (h.contributions.command![0]!.run as () => void)();
  await probe(h, 1600);
  assert.equal(renderOverlay(h), null, "the toggle closed the card while it was hidden");
});

test("init.js legacy railOverride hot state still restores the card override", async () => {
  const h = setupInit(async () => ({ ok: true, status: 200, json: populatedSnapshot(), text: "" }), { "show-right-rail": false });
  await h.settle();
  h.hot.load!({ snapshot: populatedSnapshot(), railOverride: "open", seen: [] });
  await probe(h, 1500);
  assert.ok(findCard(h));
});
