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
        assert.ok(typeof props.icon === "string" && (VERIFIED_ICONS.has(props.icon) || PLUGIN_ICONS.has(props.icon)), `iconButton needs a verified icon, got ${String(props.icon)}`);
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
  cardMaxHeight(h: unknown): number;
  floatMinWidth(v: unknown): number;
  hasChatRoomForFloat(o: unknown): boolean;
  formatShortAge(iso: string | undefined, now: number): string;
  effectiveChatWidth(w: unknown, side: unknown): number;
  cardPin(side: unknown): { top: number; right: number };
  primaryWindows(a: unknown): Array<{ id: string }>;
  quietWindows(w: unknown): Array<{ id: string }>;
  headerIcon(s: unknown): string;
  headerHelp(s: unknown): string;
  DEFAULT_FLOAT_MIN_WIDTH: number;
  FLOAT_MIN_WIDTHS: number[];
};
const ui = makeMockUi();
const view = loadRune("view.js", { "@opencode/ui": ui }) as {
  renderQuietCard(v: unknown, s: unknown, a: unknown): UiNode;
  renderUsagePanel(v: unknown, s: unknown, a: unknown): UiNode;
  renderHeaderButton(v: unknown, s: unknown, a: unknown): UiNode;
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
  assert.deepEqual(stores.map((s) => s.name).sort(), ["float-min-width", "show-config-dir", "show-right-rail"]);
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

test("cardMaxHeight, floatMinWidth and side-panel-aware hasChatRoomForFloat", () => {
  assert.equal(fmt.cardMaxHeight(900), 796);
  assert.equal(fmt.cardMaxHeight(250), 220);
  assert.equal(fmt.cardMaxHeight(0), 560);
  assert.equal(fmt.cardMaxHeight(undefined), 560);
  assert.equal(fmt.DEFAULT_FLOAT_MIN_WIDTH, 1060);
  assert.deepEqual([...fmt.FLOAT_MIN_WIDTHS], [960, 1060, 1200, 1360]);
  assert.equal(fmt.floatMinWidth(undefined), 1060);
  assert.equal(fmt.floatMinWidth(960), 960);
  assert.equal(fmt.floatMinWidth(1360), 1360);
  assert.equal(fmt.floatMinWidth(1340), 1060, "an old saved 1340 falls back to the default");
  assert.equal(fmt.floatMinWidth(1500), 1060, "an old saved 1500 falls back to the default");
  assert.equal(fmt.floatMinWidth("wide"), 1060);
  assert.equal(fmt.effectiveChatWidth(1600, 360), 1240);
  assert.equal(fmt.effectiveChatWidth(1600, -5), 1600);
  assert.deepEqual(fmt.cardPin(0), { top: 48, right: 14 });
  assert.deepEqual(fmt.cardPin(360), { top: 48, right: 374 });

  const room = { width: 1100, sessionId: "ses_1", narrow: false, sideWidth: 0, minWidth: 1060 };
  assert.equal(fmt.hasChatRoomForFloat(room), true, "a normal wide window shows the card");
  assert.equal(fmt.hasChatRoomForFloat({ ...room, width: 1059 }), false);
  assert.equal(fmt.hasChatRoomForFloat({ ...room, width: 1600, sideWidth: 360 }), true, "ultrawide with a side panel still has room");
  assert.equal(fmt.hasChatRoomForFloat({ ...room, width: 1400, sideWidth: 360 }), false, "the side panel eats the room");
  assert.equal(fmt.hasChatRoomForFloat({ ...room, width: 1000, minWidth: 960 }), true);
  assert.equal(fmt.hasChatRoomForFloat({ ...room, sessionId: "" }), false);
  assert.equal(fmt.hasChatRoomForFloat({ ...room, sessionId: undefined }), false);
  assert.equal(fmt.hasChatRoomForFloat({ ...room, narrow: true }), false);
  assert.equal(fmt.hasChatRoomForFloat(null), false);
});

test("primaryWindows, quietWindows and header summary", () => {
  const snap = populatedSnapshot();
  assert.deepEqual(fmt.primaryWindows(snap.accounts[1]).map((w) => w.id), ["five_hour", "seven_day"], "no Opus/Fable model windows");
  const fable = { id: "weekly_scoped:fable", kind: "model", label: "Fable · Weekly", usedPercent: 42 };
  assert.deepEqual(fmt.primaryWindows({ windows: [fable, win("seven_day", 1, HOUR), win("five_hour", 1, HOUR)] }).map((w) => w.id), ["five_hour", "seven_day"]);
  const agy = snap.accounts[4]!.windows as unknown[];
  assert.deepEqual(fmt.quietWindows(agy.slice(0, 2)).map((w) => w.id), ["gemini-5h", "gemini-weekly"]);
  const idle = [win("g5", 0, HOUR, { kind: "session", windowDurationMins: 300 }), win("g7", 0, HOUR, { kind: "weekly", windowDurationMins: 10080 })];
  assert.deepEqual(fmt.quietWindows(idle).map((w) => w.id), ["g7"], "all-zero groups show only their 7d bar");
  const half = [win("g5", 0, HOUR, { kind: "session", windowDurationMins: 300 }), win("g7", 12, HOUR, { kind: "weekly", windowDurationMins: 10080 })];
  assert.deepEqual(fmt.quietWindows(half).map((w) => w.id), ["g7"]);
  assert.equal(fmt.headerIcon(snap), "claude");
  assert.equal(fmt.headerHelp(snap), "Subscriptions · Centeva 0% / 69%");
  assert.equal(fmt.headerIcon(null), "status");
  assert.equal(fmt.headerHelp(null), "Subscriptions");
  const codexOnly = { ...snap, accounts: snap.accounts.filter((a) => a.provider === "openai") };
  assert.equal(fmt.headerIcon(codexOnly), "openai");
  assert.equal(fmt.headerHelp(codexOnly), "Subscriptions · Codex 22% / 51%");
});
function recordingActions() {
  const calls: Array<[string, unknown[]]> = [];
  const names = ["refresh", "promote", "unpin", "reorder", "setPolicy", "openSettings", "toggleCard", "closeCard", "setShowRightRail", "setShowConfigDir", "setFloatMinWidth", "pressHeaderButton", "openUsagePanel"];
  const actions: Record<string, (...args: unknown[]) => void> = {};
  for (const n of names) actions[n] = (...args: unknown[]) => void calls.push([n, args]);
  return { actions, calls };
}

const FABLE = { id: "weekly_scoped:fable", kind: "model", label: "Fable · Weekly", usedPercent: 15, resetsAt: iso(2 * 24 * HOUR), exhausted: false };

// The populated snapshot with a used Fable window on the active Centeva account.
function fableSnapshot() {
  const s = populatedSnapshot();
  return { ...s, accounts: s.accounts.map((a) => (a.slug === "centeva" ? { ...a, windows: [...(a.windows as unknown[]), FABLE] } : a)) };
}

const RING_KEY = /^pm-ring/;
const assertNoRings = (tree: unknown): void => {
  if (tree == null) return;
  const { byKey } = inspect(tree);
  assert.ok(!byKey.has("pm-rings"), "no bottom-left ring row");
  assert.ok(![...byKey.keys()].some((k) => RING_KEY.test(k)), "no pm-ring-* buttons");
};

test("renderUsagePanel shows every account, rotation controls, config paths, Fable and Recent", () => {
  const { actions, calls } = recordingActions();
  const tree = view.renderUsagePanel(mockView, { snapshot: fableSnapshot(), loading: false, nowMs: NOW, lastCheckedAt: iso(-2 * MIN), width: 320 }, actions);
  const { texts, buttons, byKey, icons } = inspect(tree);
  assert.equal(tree.props.key, "pm-usage");
  assert.equal(tree.props.h, "full");
  assert.equal(byKey.get("usage-header")?.props.h, 32);
  assert.equal(byKey.get("pm-usage-body")?.props.scrollY, true);
  assert.equal(byKey.get("pm-usage-content")?.props.maxW, 340, "capped when narrow");
  assert.ok(!byKey.has("pm-usage-columns"), "one column when narrow");
  for (const t of ["Usage", "2m", "Centeva", "Kraken", "Rynfar", "Codex", "Gemini", "Claude / GPT", "5h", "7d", "Opus", "Fable", "Team 5x", "Max 20x", "Pro", "Active", "Use", "↑", "↓"]) {
    assert.ok(texts.includes(t), `Usage panel is missing "${t}"`);
  }
  for (const t of ["CLAUDE", "OPENAI", "ANTIGRAVITY", "RECENT", "Auto ↺", "2 cr"]) assert.ok(texts.includes(t), `Usage panel is missing "${t}"`);
  for (const t of ["…/claude-accounts/centeva", "…/claude-accounts/kraken", "…/claude-accounts/rynfar", "~/.codex", "~/.gemini/antigravity"]) {
    assert.ok(texts.includes(t), `Usage panel is missing config dir "${t}"`);
  }
  // Up to 6 recent events.
  assert.ok(texts.includes("Codex probe failed"));
  assert.ok(!texts.includes("Policy updated"));
  assert.ok(!texts.some((t) => t.includes("@example.com")), "emails stay out of the panel");
  assert.equal(buttons.length, 0, "icon buttons and micro controls only");
  assert.deepEqual(icons, ["claude", "openai", "antigravity"]);
  assert.equal(byKey.get("claude-centeva")?.props.fill, "surface-1");
  assert.equal(byKey.get("up-centeva")?.props.onPress, undefined, "top account cannot move up");
  (byKey.get("up-kraken")?.props.onPress as () => void)();
  (byKey.get("promote-rynfar")?.props.onPress as () => void)();
  (byKey.get("refresh")?.props.onPress as () => void)();
  (byKey.get("open-settings")?.props.onPress as () => void)();
  assert.deepEqual(calls, [
    ["reorder", [["kraken", "centeva", "rynfar"]]],
    ["promote", ["rynfar"]],
    ["refresh", []],
    ["openSettings", []],
  ]);

  // Two columns when wide: Claude left; OpenAI, Antigravity and Recent right.
  const wide = inspect(view.renderUsagePanel(mockView, { snapshot: fableSnapshot(), nowMs: NOW, width: 640 }, actions));
  assert.ok(wide.byKey.has("pm-usage-columns"));
  const left = inspect(wide.byKey.get("pm-usage-left"));
  const right = inspect(wide.byKey.get("pm-usage-right"));
  assert.ok(left.texts.includes("CLAUDE") && left.texts.includes("Kraken") && !left.texts.includes("OPENAI"));
  assert.ok(right.texts.includes("OPENAI") && right.texts.includes("ANTIGRAVITY") && right.texts.includes("RECENT") && !right.texts.includes("Kraken"));

  const hidden = inspect(view.renderUsagePanel(mockView, { snapshot: populatedSnapshot(), nowMs: NOW, showConfigDir: false }, actions));
  assert.ok(!hidden.texts.some((t) => t.includes("claude-accounts") || t === "~/.codex" || t === "~/.gemini/antigravity"));
});

test("renderQuietCard is a quiet HUD: active Claude, OpenAI and Antigravity primary windows only", () => {
  const { actions, calls } = recordingActions();
  const tree = view.renderQuietCard(mockView, { snapshot: fableSnapshot(), loading: false, nowMs: NOW, lastCheckedAt: iso(-2 * MIN), maxCardH: 640 }, actions);
  const { texts, buttons, byKey, rings, icons } = inspect(tree);
  assert.equal(tree.type, "frame");
  assert.equal(tree.props.key, "pm-float-card");
  assert.deepEqual(tree.props.pin, { top: 48, right: 14 });
  assert.equal(tree.props.w, 224);
  assert.equal(tree.props.h, undefined, "content-sized");
  assert.equal(tree.props.maxH, 640);
  assert.equal(tree.props.radius, 10);
  assert.equal(tree.props.fill, "bg-base");
  assert.equal(tree.props.border, "border-weak");
  assert.equal(tree.props.borderWidth, 0.5);
  assert.equal(tree.props.shadow, "raised");
  assert.equal(tree.props.opacity, 0.94);
  assert.equal(tree.props.clip, true);
  const header = byKey.get("card-header");
  assert.equal(header?.props.h, 24);
  assert.equal(header?.props.px, 8);
  const body = byKey.get("pm-card-body");
  assert.equal(body?.props.scrollY, true);
  assert.deepEqual([body?.props.px, body?.props.py, body?.props.gap], [8, 6, 6]);
  for (const t of ["Limits", "2m", "Centeva", "Codex", "Gemini", "Claude / GPT", "5h", "7d", "0%", "69%", "↗", "×"]) assert.ok(texts.includes(t), `quiet card is missing "${t}"`);
  for (const t of ["Kraken", "Rynfar", "↑", "↓", "Use", "Active", "Pinned", "Fable", "Opus", "RECENT", "Recent", "Auto ↺", "2 cr", "CLAUDE", "OPENAI", "Subscriptions"]) {
    assert.ok(!texts.includes(t), `quiet card must not show "${t}"`);
  }
  assert.ok(!texts.some((t) => t.includes("claude-accounts") || t === "~/.codex" || t === "~/.gemini/antigravity"), "no config paths");
  assert.ok(!texts.some((t) => t.includes("Rotated") || t.includes("returned") || t.includes("probe failed")), "no lifecycle events");
  assert.equal(buttons.length, 0);
  assert.equal(rings.length, 0, "bars only, no rings");
  assert.deepEqual(icons, ["claude", "openai", "antigravity", "antigravity"]);
  // Tight meter rows.
  const meter = byKey.get("q-win-five_hour");
  assert.ok(meter);
  assert.deepEqual([meter.props.h, meter.props.gap, meter.props.pl], [13, 5, 0]);
  assert.deepEqual((meter.children as UiNode[]).map((c) => c.props.w ?? c.props.grow), [22, 1, 26, 36]);
  assert.ok(inspect(meter).byKey.has("pace"), "pace tick on the 5h bar");
  const refresh = byKey.get("refresh");
  assert.equal(refresh?.type, "iconButton");
  assert.equal(refresh?.props.variant, "ghost");
  assert.equal(refresh?.props.size, "small");
  assert.equal(byKey.get("card-expand")?.props.help, "Open full Usage panel");
  (byKey.get("card-expand")?.props.onPress as () => void)();
  (refresh?.props.onPress as () => void)();
  (byKey.get("card-close")?.props.onPress as () => void)();
  assert.deepEqual(calls.map((c) => c[0]), ["openUsagePanel", "refresh", "closeCard"]);

  // Pinned clear of an open side panel; default height cap.
  assert.deepEqual(view.renderQuietCard(mockView, { snapshot: populatedSnapshot(), nowMs: NOW, cardRight: 374 }, actions).props.pin, { top: 48, right: 374 });
  assert.equal(view.renderQuietCard(mockView, { snapshot: populatedSnapshot(), nowMs: NOW }, actions).props.maxH, 560);

  // Antigravity groups at 0% show only their 7d bar.
  const snap = populatedSnapshot();
  const idleAgy = {
    ...snap,
    accounts: snap.accounts.map((a) =>
      a.provider === "antigravity"
        ? { ...a, windows: [
            win("i5", 0, 3 * HOUR, { group: "Claude and GPT models", kind: "session", windowDurationMins: 300 }),
            win("i7", 0, 6 * 24 * HOUR, { group: "Claude and GPT models", kind: "weekly", windowDurationMins: 10080 }),
          ] }
        : a,
    ),
  };
  const idle = inspect(view.renderQuietCard(mockView, { snapshot: idleAgy, nowMs: NOW }, actions));
  assert.ok(idle.byKey.has("q-win-i7") && !idle.byKey.has("q-win-i5"));

  // Rotated: the quiet card follows the active account.
  const rotated = inspect(view.renderQuietCard(mockView, { snapshot: rotatedSnapshot(), nowMs: NOW }, actions));
  assert.ok(rotated.texts.includes("Kraken") && !rotated.texts.includes("Centeva"));
});

test("renderQuietCard and renderUsagePanel empty, loading and unreachable states", () => {
  const { actions } = recordingActions();
  for (const render of [view.renderQuietCard, view.renderUsagePanel]) {
    const unreachable = inspect(render(mockView, { snapshot: null, loading: false, error: "Not Found", nowMs: NOW }, actions));
    assert.ok(unreachable.texts.includes("Server plugin not loaded"));
    assert.ok(unreachable.texts.some((t) => t.includes('"plugins"') && t.includes("/reload")));
    assert.ok(unreachable.buttons.some((b) => b.props.text === "Retry"));
    assert.ok(inspect(render(mockView, { snapshot: null, loading: true, nowMs: NOW }, actions)).byKey.has("loading"));
    assert.ok(inspect(render(mockView, { snapshot: { accounts: [], policy: POLICY }, nowMs: NOW }, actions)).texts.includes("No subscription accounts detected yet."));
    assert.ok(inspect(render(mockView, undefined, undefined)).texts.includes("Server plugin not loaded"));
  }
});

test("renderOverlay draws only the quiet card, never bottom-left rings", () => {
  const { actions } = recordingActions();
  const snap = populatedSnapshot();
  const overlay = view.renderOverlay(mockView, { snapshot: snap, nowMs: NOW, cardVisible: true, maxCardH: 600, cardRight: 14 }, actions);
  assert.ok(overlay);
  assert.equal(overlay.props.key, "pm-overlay");
  assert.equal(overlay.props.fill, undefined);
  assert.equal(overlay.props.onPress, undefined);
  assert.deepEqual(overlay.children.map((c) => (c as UiNode).props.key), ["pm-float-card"]);
  assertNoRings(overlay);
  assert.equal(view.renderOverlay(mockView, { snapshot: snap, cardVisible: false }, actions), null);
  assert.equal(view.renderOverlay(mockView, undefined, actions), null);
  assert.equal((view as Record<string, unknown>).renderRings, undefined, "renderRings is gone");
  assert.equal((view as Record<string, unknown>).ringItems, undefined, "ringItems is gone");
  assert.equal((format as Record<string, unknown>).summarizeProviderRing, undefined, "summarizeProviderRing is gone");
});

test("renderHeaderButton", () => {
  const { actions, calls } = recordingActions();
  const btn = view.renderHeaderButton(mockView, { snapshot: populatedSnapshot(), headerPressed: true }, actions);
  assert.equal(btn.type, "iconButton");
  assert.equal(btn.props.key, "pm-header-btn");
  assert.equal(btn.props.icon, "claude");
  assert.equal(btn.props.label, "Subscriptions");
  assert.equal(btn.props.variant, "ghost");
  assert.equal(btn.props.size, "small");
  assert.equal(btn.props.pressed, true);
  assert.equal(btn.props.help, "Subscriptions · Centeva 0% / 69%");
  (btn.props.onPress as () => void)();
  assert.deepEqual(calls, [["pressHeaderButton", []]]);
  const pending = view.renderHeaderButton(mockView, { snapshot: null }, actions);
  assert.equal(pending.props.icon, "status");
  assert.equal(pending.props.pressed, false);
  assert.equal(pending.props.help, "Subscriptions");
});

test("renderPopover", () => {
  const { actions, calls } = recordingActions();
  const tree = view.renderPopover(mockView, { snapshot: rotatedSnapshot(), nowMs: NOW }, actions);
  assert.equal(tree.props.w, "full", "the popover fills its host frame");
  const populated = inspect(tree);
  assert.ok(populated.texts.includes("Kraken") && populated.texts.includes("Centeva") && populated.texts.includes("Rynfar"));
  assert.ok(populated.texts.includes("5h 100% · 7d 70%"));
  assert.ok(populated.texts.includes("Active") && populated.texts.includes("Use"));
  assert.equal(populated.byKey.get("pop-all")?.props.text, "All accounts");
  assert.equal(populated.byKey.has("pop-card"), false, "no card toggle in the popover");
  assert.equal(populated.byKey.get("pop-settings")?.type, "iconButton");
  const footer = populated.byKey.get("pop-actions")!;
  assert.deepEqual((footer.children as UiNode[]).map((c) => c.props.key ?? c.type), ["pop-refresh", "spacer", "pop-all", "pop-settings"]);
  const full = inspect(view.renderPopover(mockView, { snapshot: populatedSnapshot(), nowMs: NOW }, actions));
  assert.ok(full.texts.includes("Codex") && full.texts.includes("Gemini") && full.texts.includes("Claude / GPT"));
  assert.ok(full.texts.includes("1h 30m"));
  assert.equal(full.rings.length, 6);
  assert.deepEqual(full.icons, ["claude", "openai", "antigravity", "antigravity"]);
  const gemini = inspect(full.byKey.get("pop-antigravity:default-Gemini Models"));
  assert.ok(gemini.texts.includes("30%") && gemini.texts.includes("7d"));
  (populated.byKey.get("pop-promote-centeva")?.props.onPress as () => void)();
  (populated.byKey.get("pop-refresh")?.props.onPress as () => void)();
  (populated.byKey.get("pop-all")?.props.onPress as () => void)();
  (populated.byKey.get("pop-settings")?.props.onPress as () => void)();
  assert.deepEqual(calls.map((c) => c[0]), ["promote", "refresh", "openUsagePanel", "openSettings"]);
  const empty = inspect(view.renderPopover(mockView, { snapshot: null, error: "down", nowMs: NOW }, actions));
  assert.ok(empty.texts.includes("Server plugin not loaded"));
});

test("renderSettingsPage", () => {
  const { actions, calls } = recordingActions();
  const snap = populatedSnapshot();
  const tree = view.renderSettingsPage(mockView, { snapshot: { ...snap, policy: { ...POLICY, pinnedClaudeAccount: "kraken" } }, nowMs: NOW, showRightRail: false }, actions);
  const lists: string[] = [];
  walk(tree, (n) => {
    if (n.type === "settingsList") lists.push(String(n.props.title));
  });
  assert.deepEqual(lists, ["Rotation policy", "Claude priority order", "Rune UI visibility"]);
  const { switches, buttons } = inspect(tree);
  assert.equal(switches.length, 4);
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
  assert.deepEqual(visibilityIds, ["show-right-rail", "show-config-dir"], "no bottom-left rings setting");
  assert.equal(buttons.find((b) => b.props.key === "threshold-100")?.props.variant, "primary");
  assert.deepEqual(buttons.filter((b) => String(b.props.key).startsWith("float-min-")).map((b) => b.props.text), ["960", "1060", "1200", "1360"]);
  assert.equal(buttons.find((b) => b.props.key === "float-min-1060")?.props.variant, "primary", "1060 is the default auto-hide width");
  (buttons.find((b) => b.props.key === "float-min-1360")?.props.onPress as () => void)();
  assert.deepEqual(calls[calls.length - 1], ["setFloatMinWidth", [1360]]);
  const titles: string[] = [];
  walk(tree, (n) => { if (n.type === "settingsRow") titles.push(String(n.props.title)); });
  for (const t of ["Quiet floating card (auto on wide)", "Auto-hide width", "Show config paths"]) assert.ok(titles.includes(t), `settings missing ${t}`);
  assert.ok(!titles.includes("Bottom-left provider rings"));

  const offline = inspect(view.renderSettingsPage(mockView, { snapshot: null, nowMs: NOW }, actions));
  assert.ok(offline.switches.slice(0, 2).every((s) => s.props.disabled === true));
  assert.ok(offline.texts.some((t) => t.includes('"plugins"')));
  const settingsDescs: string[] = [];
  walk(tree, (n) => {
    if (n.type === "settingsRow" && typeof n.props.description === "string") settingsDescs.push(n.props.description);
  });
  assert.ok(settingsDescs.includes("Team 5x · centeva@example.com · ~/.config/opencode/claude-accounts/centeva"));
  assert.ok(settingsDescs.some((d) => d.startsWith("Max 20x · kraken@example.com · ~/.config/opencode/claude-accounts/kraken")));
  (switches[3]!.props.onChange as (e: unknown) => void)({ checked: false });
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
  layoutCalls: Array<[string, unknown]>;
  popover: { open: boolean };
  hot: { save?: () => unknown; load?: (s: unknown) => void };
  layout: { narrow: boolean; panels: Record<string, string>; sideWidth: number };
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
  const layoutCalls: Array<[string, unknown]> = [];
  const popover = { open: false };
  const hot: Harness["hot"] = {};
  const layout: Harness["layout"] = { narrow: false, panels: {}, sideWidth: 360 };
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
      OpenSettings: (id: string) => void layoutCalls.push(["OpenSettings", id]),
      OpenPanel: (id: string) => void layoutCalls.push(["OpenPanel", id]),
      TogglePanel: (id: string) => void layoutCalls.push(["TogglePanel", id]),
      Narrow: () => layout.narrow,
      SideWidth: () => layout.sideWidth,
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
    layoutCalls,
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
const renderOverlay = (h: Harness): UiNode | null => {
  const tree = (slot(h, "window.overlay").render as (v: unknown, p: unknown) => UiNode | null)(mockView, { server: "local" });
  assertNoRings(tree);
  return tree;
};
const findCard = (h: Harness): UiNode | undefined => {
  const tree = renderOverlay(h);
  return tree ? (tree.children.find((c) => c && (c as UiNode).props.key === "pm-float-card") as UiNode | undefined) : undefined;
};
const headerBtn = (h: Harness): UiNode => (slot(h, "session.header").render as (v: unknown, p: unknown) => UiNode)(mockView, {});
const pressHeader = (h: Harness): void => (headerBtn(h).props.onPress as () => void)();
const renderPopoverTree = (h: Harness): UiNode => (h.contributions.popover![0]!.render as (v: unknown, p: unknown) => UiNode)(mockView, {});
const renderPanel = (h: Harness, width: number): UiNode => (h.contributions.panel![0]!.render as (v: unknown, p: unknown) => UiNode)(mockView, { width, height: 800 });
const command = (h: Harness, id: string): (() => void) => h.contributions.command!.find((c) => c.id === id)!.run as () => void;
const HEADER_SPEC = { id: "quick", anchorKey: "pm-header-btn", triggerKey: "pm-header-btn", side: "bottom", align: "end", gap: 6 };

test("init.js unwraps { output: snapshot } envelope from /api/rpc", async () => {
  const snapshot = populatedSnapshot();
  const h = setupInit(async () => ({ ok: true, status: 200, json: { output: snapshot }, text: "" }));
  await h.settle();
  assert.equal(headerBtn(h).props.help, "Subscriptions · Centeva 0% / 69%");
});

test("init.js registers a header button, the quiet card overlay, a Usage panel, a quick popover, settings and three commands", async () => {
  const snapshot = populatedSnapshot();
  const h = setupInit(async () => ({ ok: true, status: 200, json: { data: snapshot }, text: "" }));
  const { contributions } = h;

  // Before the first snapshot: a status-icon header button and nothing over the chat.
  assert.equal(headerBtn(h).props.icon, "status");
  assert.equal(renderOverlay(h), null);
  await h.settle();

  assert.equal(contributions.titlebar, undefined, "no titlebar items");
  assert.equal(contributions.pill, undefined, "nothing above the composer");
  assert.equal(contributions.panel?.length, 1);
  const panel = contributions.panel![0]!;
  assert.deepEqual([panel.id, panel.title, panel.icon, panel.width], ["usage", "Usage", "claude", 320]);
  assert.deepEqual(contributions.popover?.map((c) => c.id), ["quick"]);
  assert.equal(contributions.popover?.[0]?.width, 288);
  assert.equal(contributions.slot?.length, 3);
  assert.equal(slot(h, "window.right").id, "size-probe");
  assert.equal(slot(h, "window.overlay").id, "overlay");
  assert.equal(slot(h, "session.header").id, "header-button");
  assert.equal(slot(h, "session.header").order, 30);
  assert.equal(contributions.settings?.length, 1);
  assert.deepEqual(contributions.command?.map((c) => c.id), ["toggle-usage", "toggle-card", "refresh"]);
  assert.equal((contributions.command?.[0]?.slash as { name: string }).name, "providers");
  assert.equal(contributions.command?.[0]?.bind, "mod+shift+u");
  assert.deepEqual(h.delays, [30]);
  assert.deepEqual(h.rpcCalls[0], ["provider-manager", "getSnapshot", { refreshIfStale: true }]);

  const btn = headerBtn(h);
  assert.equal(btn.props.key, "pm-header-btn");
  assert.equal(btn.props.icon, "claude");
  assert.equal(btn.props.help, "Subscriptions · Centeva 0% / 69%");
  assert.equal(btn.props.pressed, false);

  // No room (window too narrow): no card, and the header button toggles the quick popover below it.
  await probe(h, 1000);
  assert.equal(renderOverlay(h), null, "the overlay is null while the card is hidden");
  pressHeader(h);
  assert.deepEqual(h.popoverCalls[0], ["Toggle", HEADER_SPEC]);
  assert.equal(h.popover.open, true);
  assert.equal(headerBtn(h).props.pressed, true);
  assert.ok(inspect(renderPopoverTree(h)).texts.includes("Kraken"));
  pressHeader(h);
  assert.equal(h.popover.open, false);
  assert.equal(headerBtn(h).props.pressed, false);
  // "All accounts" closes the popover and opens the Usage panel.
  pressHeader(h);
  (inspect(renderPopoverTree(h)).byKey.get("pop-all")?.props.onPress as () => void)();
  assert.equal(h.popover.open, false);
  assert.deepEqual(h.layoutCalls[h.layoutCalls.length - 1], ["OpenPanel", "usage"]);

  // Room (1100pt, no side panel): the quiet card shows on its own, 14pt from the chat edge.
  await probe(h, 1100, 900);
  let card = findCard(h);
  assert.ok(card, "auto-shows at 1100pt with the 1060pt default");
  assert.deepEqual(card.props.pin, { top: 48, right: 14 });
  assert.equal(card.props.w, 224);
  assert.equal(card.props.maxH, 796);
  assert.deepEqual(renderOverlay(h)!.children.map((c) => (c as UiNode).props.key), ["pm-float-card"]);
  assert.equal(headerBtn(h).props.pressed, true, "the header button shows the visible card");
  // With room, the header button flips the card (and never opens the popover).
  const popCalls = h.popoverCalls.length;
  pressHeader(h);
  assert.equal(findCard(h), undefined);
  assert.equal(headerBtn(h).props.pressed, false);
  pressHeader(h);
  assert.ok(findCard(h));
  assert.equal(h.popoverCalls.length, popCalls);
  // The quiet card's ↗ opens the Usage panel.
  (inspect(findCard(h)).byKey.get("card-expand")?.props.onPress as () => void)();
  assert.deepEqual(h.layoutCalls[h.layoutCalls.length - 1], ["OpenPanel", "usage"]);

  // A visible 360pt side panel at 1100pt leaves 740pt: hidden, and the header opens the popover.
  h.layout.panels = { "opencode:files": "visible" };
  await probe(h, 1100);
  assert.equal(renderOverlay(h), null);
  pressHeader(h);
  assert.deepEqual(h.popoverCalls[h.popoverCalls.length - 1], ["Toggle", HEADER_SPEC]);
  pressHeader(h);
  assert.equal(h.popover.open, false);
  // Ultrawide 1600pt with the 360pt panel leaves 1240pt: floats clear of the panel.
  await probe(h, 1600);
  card = findCard(h);
  assert.ok(card, "ultrawide with a side panel keeps the card");
  assert.deepEqual(card.props.pin, { top: 48, right: 374 });
  // 1400pt - 360pt = 1040pt < 1060pt: hidden.
  await probe(h, 1400);
  assert.equal(findCard(h), undefined);
  // A listed (not visible) panel takes no width.
  h.layout.panels = { "opencode:files": "listed" };
  card = findCard(h);
  assert.ok(card);
  assert.deepEqual(card.props.pin, { top: 48, right: 14 });
  // A resized side panel moves the card.
  h.layout.panels = { "opencode:files": "visible" };
  await probe(h, 1600);
  h.layout.sideWidth = 420;
  assert.deepEqual(findCard(h)?.props.pin, { top: 48, right: 434 });
  h.layout.sideWidth = 360;
  h.layout.panels = {};
  // …hidden on a narrow layout, and over Home / Settings.
  h.layout.narrow = true;
  assert.equal(renderOverlay(h), null);
  h.layout.narrow = false;
  h.routed.session = null;
  assert.equal(renderOverlay(h), null);
  h.routed.session = { id: "ses_chat" };
  assert.ok(findCard(h));

  // The Usage panel shows every account; two columns once wide.
  const narrowPanel = inspect(renderPanel(h, 320));
  for (const t of ["Usage", "Centeva", "Kraken", "Rynfar", "Codex", "Gemini", "Claude / GPT", "…/claude-accounts/kraken", "RECENT"]) assert.ok(narrowPanel.texts.includes(t), `panel missing ${t}`);
  assert.ok(!narrowPanel.byKey.has("pm-usage-columns"));
  assert.ok(inspect(renderPanel(h, 640)).byKey.has("pm-usage-columns"));

  // /providers toggles the Usage panel.
  command(h, "toggle-usage")();
  assert.deepEqual(h.layoutCalls[h.layoutCalls.length - 1], ["TogglePanel", "usage"]);

  // toggle-card flips the card with room…
  command(h, "toggle-card")();
  assert.equal(findCard(h), undefined);
  command(h, "toggle-card")();
  assert.ok(findCard(h));
  assert.equal((h.hot.save!() as { floatOverride: unknown }).floatOverride, "open", "the override survives hot reloads");
  // …and toggles the popover below the header button without room.
  await probe(h, 1000);
  assert.equal(renderOverlay(h), null, "even a forced-open card yields to a narrow chat");
  command(h, "toggle-card")();
  assert.equal(h.popover.open, true);
  assert.deepEqual(h.popoverCalls[h.popoverCalls.length - 1], ["Toggle", HEADER_SPEC]);
  command(h, "toggle-card")();
  assert.equal(h.popover.open, false, "the command closes the popover again");

  // The auto-hide width is configurable.
  const settingsTree = (contributions.settings![0]!.render as (v: unknown, p: unknown) => UiNode)(mockView, {});
  (inspect(settingsTree).buttons.find((b) => b.props.key === "float-min-960")?.props.onPress as () => void)();
  assert.ok(findCard(h), "1000pt clears a 960pt auto-hide width");
  (contributions.settings![0]!.render as (v: unknown, p: unknown) => UiNode)(mockView, {});
  const entries = (contributions.settings![0]!.entries as Array<{ id: string }>).map((e) => e.id);
  for (const id of ["show-right-rail", "float-min-width", "show-config-dir"]) assert.ok(entries.includes(id), `settings entries missing ${id}`);
  assert.ok(!entries.includes("show-titlebar"));

  // A pushed snapshot with a new auto-rotation event raises a toast and updates the header.
  const pushed = { ...rotatedSnapshot(), recentEvents: [{ id: "new-1", timestamp: iso(0), kind: "auto_rotated", provider: "anthropic", summary: "Rotated to Kraken" }, ...snapshot.recentEvents] };
  for (const l of h.rpcEvents.listeners) l({ type: "rpc.provider-manager.snapshot", data: { data: pushed }, serverId: "local" });
  for (const l of h.rpcEvents.listeners) l({ type: "rpc.other-plugin.snapshot", data: { data: snapshot }, serverId: "local" });
  await h.settle();
  assert.equal(h.toasts.length, 1);
  assert.equal(headerBtn(h).props.help, "Subscriptions · Kraken 3% / 12%");
});

test("init.js keeps the card closed when disabled, unless explicitly opened", async () => {
  const h = setupInit(async () => ({ ok: true, status: 200, json: populatedSnapshot(), text: "" }), { "show-right-rail": false });
  await h.settle();
  await probe(h, 1600);
  assert.equal(renderOverlay(h), null, "nothing drawn");
  assert.equal(headerBtn(h).props.pressed, false);
  pressHeader(h);
  assert.ok(findCard(h), "the header button opens it explicitly");
  // Off a session there is no header button to anchor to, so the command flips the preference.
  await probe(h, 1000);
  h.routed.session = null;
  command(h, "toggle-card")();
  assert.equal(h.popover.open, false);
  h.routed.session = { id: "ses_chat" };
  await probe(h, 1600);
  assert.equal(renderOverlay(h), null, "the toggle closed the card while it was hidden");
});

test("init.js treats an old saved 1340pt auto-hide width as the 1060pt default", async () => {
  const h = setupInit(async () => ({ ok: true, status: 200, json: populatedSnapshot(), text: "" }), { "float-min-width": 1340 });
  await h.settle();
  await probe(h, 1100);
  assert.ok(findCard(h));
});

test("init.js legacy railOverride hot state still restores the card override", async () => {
  const h = setupInit(async () => ({ ok: true, status: 200, json: populatedSnapshot(), text: "" }), { "show-right-rail": false });
  await h.settle();
  h.hot.load!({ snapshot: populatedSnapshot(), railOverride: "open", seen: [] });
  await probe(h, 1500);
  assert.ok(findCard(h));
});