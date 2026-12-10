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
};
const ui = makeMockUi();
const view = loadRune("view.js", { "@opencode/ui": ui }) as {
  renderPanel(v: unknown, s: unknown, a: unknown): UiNode;
  renderComposerMenu(v: unknown, s: unknown, a: unknown): UiNode;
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
  assert.equal(top.contract, "1.15");
  assert.equal(top.entry, "init.js");
  assert.deepEqual(stores.map((s) => s.name).sort(), ["show-composer-pill", "show-config-dir", "show-titlebar"]);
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
function recordingActions() {
  const calls: Array<[string, unknown[]]> = [];
  const names = ["refresh", "promote", "unpin", "reorder", "setPolicy", "openSettings", "openPanel", "setShowTitlebar", "setShowComposerPill", "setShowConfigDir"];
  const actions: Record<string, (...args: unknown[]) => void> = {};
  for (const n of names) actions[n] = (...args: unknown[]) => void calls.push([n, args]);
  return { actions, calls };
}

test("renderPanel with a populated multi-provider snapshot", () => {
  const { actions, calls } = recordingActions();
  const tree = view.renderPanel(mockView, { snapshot: populatedSnapshot(), loading: false, nowMs: NOW }, actions);
  const { texts, buttons, badges, byKey, rings } = inspect(tree);
  for (const t of ["Subscriptions", "Centeva", "Kraken", "Rynfar", "Codex", "5h", "7d", "Opus", "Gemini", "Claude / GPT", "Team 5x", "Max 20x", "Pro", "Active"]) {
    assert.ok(texts.includes(t), `panel is missing "${t}"`);
  }
  for (const t of ["CLAUDE", "OPENAI", "ANTIGRAVITY", "Auto ↺", "2 reset credits"]) {
    assert.ok(texts.includes(t), `panel is missing section text "${t}"`);
  }
  assert.ok(texts.includes("1h 30m"), "countdown is shown without a prefix");
  assert.ok(!texts.some((t) => t.startsWith("resets in")));
  assert.ok(!texts.some((t) => t.includes("@example.com")), "emails stay out of the panel");
  assert.ok(!texts.some((t) => t.includes("Team · 5x") || t.includes("5x · 5x")));
  assert.equal(buttons.length, 0, "the panel uses icon buttons and micro controls only");
  assert.equal(badges.length, 0);
  assert.equal(rings.length, 6, "every account and Antigravity group has a progress ring");
  // Only the last 4 lifecycle events are shown.
  assert.ok(texts.includes("Centeva 5h exhausted"));
  assert.ok(!texts.includes("Promoted Centeva"));
  // Config folders are shown compactly by default; provider logos sit beside every section title.
  for (const t of ["…/claude-accounts/centeva", "…/claude-accounts/kraken", "…/claude-accounts/rynfar", "~/.codex", "~/.gemini/antigravity"]) {
    assert.ok(texts.includes(t), `panel is missing config dir "${t}"`);
  }
  assert.equal(byKey.get("cfg-anthropic:centeva")?.props.h, 13);
  assert.deepEqual(inspect(tree).icons, ["claude", "openai", "antigravity"]);
  // Narrow (or unknown) width keeps the content compact instead of stretching.
  assert.equal(byKey.get("pm-body")?.props.maxW, 320);
  assert.equal(byKey.get("pm-columns"), undefined);

  const refresh = byKey.get("refresh");
  assert.equal(refresh?.type, "iconButton");
  assert.equal(byKey.get("open-settings")?.type, "iconButton");
  assert.equal(byKey.get("up-centeva")?.props.onPress, undefined, "top account cannot move up");
  assert.equal(byKey.get("up-centeva")?.props.opacity, 0.25);
  assert.equal(byKey.get("down-rynfar")?.props.onPress, undefined, "bottom account cannot move down");
  assert.equal(byKey.get("promote-centeva"), undefined, "the active account shows a tag, not a button");
  assert.equal(byKey.get("claude-centeva")?.props.fill, "surface-1");
  assert.equal(byKey.get("claude-kraken")?.props.fill, undefined);
  (byKey.get("up-kraken")?.props.onPress as () => void)();
  (byKey.get("promote-rynfar")?.props.onPress as () => void)();
  (refresh?.props.onPress as () => void)();
  (byKey.get("open-settings")?.props.onPress as () => void)();
  assert.deepEqual(calls, [
    ["reorder", [["kraken", "centeva", "rynfar"]]],
    ["promote", ["rynfar"]],
    ["refresh", []],
    ["openSettings", []],
  ]);

  // A pinned account offers an unpin micro control; a 0% Fable window stays hidden.
  const pinnedSnap = populatedSnapshot();
  pinnedSnap.accounts[1] = { ...pinnedSnap.accounts[1]!, pinned: true, windows: [...(pinnedSnap.accounts[1]!.windows as unknown[]), { id: "weekly_scoped:fable", kind: "model", label: "Fable · Weekly", usedPercent: 0, exhausted: false }] } as (typeof pinnedSnap.accounts)[number];
  const pinned = inspect(view.renderPanel(mockView, { snapshot: pinnedSnap, nowMs: NOW }, actions));
  assert.ok(pinned.texts.includes("Pinned"));
  assert.ok(!pinned.texts.includes("Fable"));
  (pinned.byKey.get("unpin-kraken")?.props.onPress as () => void)();
  assert.deepEqual(calls[calls.length - 1], ["unpin", []]);
});
test("renderPanel hides config folders when disabled", () => {
  const { actions } = recordingActions();
  const hidden = inspect(view.renderPanel(mockView, { snapshot: populatedSnapshot(), nowMs: NOW, showConfigDir: false }, actions));
  assert.ok(!hidden.texts.some((t) => t.includes("claude-accounts") || t === "~/.codex" || t === "~/.gemini/antigravity"));
  assert.equal(hidden.byKey.get("cfg-anthropic:centeva"), undefined);
  assert.ok(hidden.texts.includes("Centeva"));
});

test("renderPanel switches to two compact columns on wide panes", () => {
  const { actions } = recordingActions();
  const narrow = inspect(view.renderPanel(mockView, { snapshot: populatedSnapshot(), nowMs: NOW, width: 560 }, actions));
  assert.equal(narrow.byKey.get("pm-columns"), undefined);
  assert.equal(narrow.byKey.get("pm-body")?.props.maxW, 320);

  const wide = inspect(view.renderPanel(mockView, { snapshot: populatedSnapshot(), nowMs: NOW, width: 900 }, actions));
  const columns = wide.byKey.get("pm-columns");
  assert.equal(columns?.type, "row");
  assert.equal(wide.byKey.get("pm-body")?.props.maxW, 650);
  const left = inspect(wide.byKey.get("pm-col-left"));
  const right = inspect(wide.byKey.get("pm-col-right"));
  assert.equal(wide.byKey.get("pm-col-left")?.props.w, 320);
  assert.equal(wide.byKey.get("pm-col-right")?.props.w, 320);
  assert.ok(left.byKey.has("sec-anthropic") && !left.byKey.has("sec-openai"));
  for (const k of ["sec-openai", "sec-antigravity", "sec-events"]) assert.ok(right.byKey.has(k), `right column is missing ${k}`);

  // Just past the breakpoint the columns shrink to fit rather than overflow.
  const tight = inspect(view.renderPanel(mockView, { snapshot: populatedSnapshot(), nowMs: NOW, width: 600 }, actions));
  assert.equal(tight.byKey.get("pm-col-left")?.props.w, 285);

  // A single provider stays in one compact column even when wide.
  const claudeOnly = { ...populatedSnapshot(), recentEvents: [] };
  claudeOnly.accounts = claudeOnly.accounts.filter((a) => a.provider === "anthropic");
  const solo = inspect(view.renderPanel(mockView, { snapshot: claudeOnly, nowMs: NOW, width: 900 }, actions));
  assert.equal(solo.byKey.get("pm-columns"), undefined);
});

test("renderPanel empty, loading and unreachable states", () => {
  const { actions } = recordingActions();
  const unreachable = inspect(view.renderPanel(mockView, { snapshot: null, loading: false, error: "Not Found", nowMs: NOW }, actions));
  assert.ok(unreachable.texts.includes("Server plugin not loaded"));
  assert.ok(unreachable.texts.some((t) => t.includes("opencode-provider-manager")));
  assert.ok(unreachable.texts.some((t) => t.includes('"plugins"') && t.includes("/reload")));
  assert.ok(!unreachable.texts.some((t) => /restart/i.test(t)), "notice should not ask for a restart");
  assert.ok(unreachable.buttons.some((b) => b.props.text === "Retry"));

  const loading = inspect(view.renderPanel(mockView, { snapshot: null, loading: true, nowMs: NOW }, actions));
  assert.ok(loading.texts.includes("Subscriptions"));

  const empty = inspect(view.renderPanel(mockView, { snapshot: { accounts: [], policy: POLICY }, nowMs: NOW }, actions));
  assert.ok(empty.texts.includes("No subscription accounts detected yet."));

  const bare = inspect(view.renderPanel(mockView, undefined, undefined));
  assert.ok(bare.texts.includes("Server plugin not loaded"));
});

test("renderComposerMenu", () => {
  const { actions, calls } = recordingActions();
  const populated = inspect(view.renderComposerMenu(mockView, { snapshot: rotatedSnapshot(), nowMs: NOW }, actions));
  assert.ok(populated.texts.includes("Kraken") && populated.texts.includes("Centeva"));
  assert.ok(populated.texts.includes("5h 100% · 7d 70%"));
  assert.ok(populated.texts.includes("Active"));
  assert.equal(populated.rings.length, 3);
  assert.deepEqual(populated.icons, ["claude"]);
  const full = inspect(view.renderComposerMenu(mockView, { snapshot: populatedSnapshot(), nowMs: NOW }, actions));
  assert.ok(full.texts.includes("Codex") && full.texts.includes("Gemini") && full.texts.includes("Claude / GPT"));
  assert.ok(full.texts.includes("1h 30m"));
  assert.equal(full.rings.length, 6);
  assert.deepEqual(full.icons, ["claude", "openai", "antigravity", "antigravity"]);
  (populated.byKey.get("menu-promote-centeva")?.props.onPress as () => void)();
  (populated.byKey.get("menu-refresh")?.props.onPress as () => void)();
  (populated.byKey.get("menu-open")?.props.onPress as () => void)();
  assert.deepEqual(calls.map((c) => c[0]), ["promote", "refresh", "openPanel"]);

  const empty = inspect(view.renderComposerMenu(mockView, { snapshot: null, error: "down", nowMs: NOW }, actions));
  assert.ok(empty.texts.includes("Provider Manager unavailable"));
});
test("renderSettingsPage", () => {
  const { actions, calls } = recordingActions();
  const snap = populatedSnapshot();
  const tree = view.renderSettingsPage(mockView, { snapshot: { ...snap, policy: { ...POLICY, pinnedClaudeAccount: "kraken" } }, nowMs: NOW, showTitlebar: true, showComposerPill: false }, actions);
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
  (switches[3]!.props.onChange as (e: unknown) => void)({ checked: true });
  assert.deepEqual(calls, [
    ["setPolicy", [{ autoRotate: false }]],
    ["setPolicy", [{ exhaustThresholdPercent: 95 }]],
    ["setPolicy", [{ pollIntervalSeconds: 300 }]],
    ["unpin", []],
    ["setShowComposerPill", [true]],
  ]);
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

test("init.js unwraps { output: snapshot } envelope from /api/rpc", async () => {
  const snapshot = populatedSnapshot();
  const pending: Array<Promise<unknown>> = [];
  let titlebarSpec: { show(): { label?: string } | null } | null = null;
  const noopSignal = { Connect: () => ({ Connected: true, Disconnect() {} }) };
  const store = (initial: unknown) => ({ Get: () => initial, Set() {}, Version: () => 0, Changed: noopSignal });
  const services: Record<string, unknown> = {
    Server: {
      RpcAsync: async () => ({ ok: true, status: 200, json: { output: snapshot }, text: "" }),
      OnEvent: () => noopSignal,
      IsLive: () => true,
      Connected: noopSignal,
    },
    Layout: { TogglePanel() {}, OpenPanel() {}, OpenSettings() {}, PanelState: () => "visible" },
    Toast: { Show() {} },
    Store: { Value: (_n: string, d: unknown) => store(d) },
    I18n: { Direction: () => "ltr" },
    System: { Now: () => NOW },
  };
  let version = 0;
  const ctx = {
    id: "provider-manager",
    GetService: (name: string) => services[name],
    CreateSignal: () => ({ Fire: () => void version++, Version: () => version, Connect: () => ({ Disconnect() {} }) }),
    BindHotState: () => {},
    Disposing: noopSignal,
    AddPanel: () => ({ Withdraw() {}, Refresh() {} }),
    AddTitlebarItem: (spec: { show(): { label?: string } | null }) => {
      titlebarSpec = spec;
      return { Withdraw() {}, Refresh() {} };
    },
    AddComposerPill: () => ({ Withdraw() {}, Refresh() {} }),
    AddSettingsPage: () => ({ Withdraw() {}, Refresh() {} }),
    AddCommand: () => ({ Withdraw() {}, Refresh() {} }),
  };
  const task = {
    spawn: (fn: () => unknown) => {
      pending.push(Promise.resolve().then(fn));
      return {};
    },
    delay: () => ({}),
    cancel() {},
  };
  const pluginLib = { defineWindow: (setup: (c: unknown) => void) => ({ setup }) };
  const half = loadRune("init.js", { "@opencode/plugin": pluginLib, "@opencode/ui": ui }, { task }) as { setup(c: unknown): void };
  half.setup(ctx);
  while (pending.length > 0) await pending.shift();
  const shown = titlebarSpec ? (titlebarSpec as { show(): { label?: string } | null }).show() : null;
  assert.ok(shown && typeof shown.label === "string" && shown.label.toLowerCase().includes("centeva"), `expected titlebar label with centeva, got ${JSON.stringify(shown)}`);
});

test("init.js registers every contribution against a mock host", async () => {
  const contributions: Record<string, Array<Record<string, unknown>>> = {};
  const add = (kind: string) => (spec: Record<string, unknown>) => {
    (contributions[kind] ??= []).push(spec);
    return { Withdraw() {}, Refresh() {} };
  };
  const signal = () => {
    const listeners: Array<(...a: unknown[]) => void> = [];
    return {
      listeners,
      Connect(cb: (...a: unknown[]) => void) {
        listeners.push(cb);
        return { Connected: true, Disconnect() {} };
      },
    };
  };
  const rpcCalls: Array<[string, string, unknown]> = [];
  const snapshot = populatedSnapshot();
  const rpcEvents = signal();
  const connected = signal();
  const disposing = signal();
  const toasts: unknown[] = [];
  const pending: Array<Promise<unknown>> = [];
  const store = (initial: unknown) => {
    let v = initial;
    let ver = 0;
    return { Get: () => v, Set: (x: unknown) => { v = x; ver++; }, Version: () => ver, Changed: signal() };
  };
  const services: Record<string, unknown> = {
    Server: {
      RpcAsync: async (id: string, method: string, input: unknown) => {
        rpcCalls.push([id, method, input]);
        return { ok: true, status: 200, json: { data: snapshot }, text: "" };
      },
      OnEvent: (prefix: string) => {
        assert.equal(prefix, "rpc");
        return rpcEvents;
      },
      IsLive: () => true,
      Connected: connected,
    },
    Layout: { TogglePanel() {}, OpenPanel() {}, OpenSettings() {}, PanelState: () => "visible" },
    Toast: { Show: (t: unknown) => void toasts.push(t) },
    Store: { Value: (_n: string, d: unknown) => store(d) },
    I18n: { Direction: () => "ltr" },
    System: { Now: () => NOW },
  };
  let version = 0;
  const ctx = {
    id: "provider-manager",
    GetService: (name: string) => services[name],
    CreateSignal: () => ({ Fire: () => void version++, Version: () => version, Connect() { return { Disconnect() {} }; } }),
    BindHotState: () => {},
    Disposing: disposing,
    AddPanel: add("panel"),
    AddTitlebarItem: add("titlebar"),
    AddComposerPill: add("pill"),
    AddSettingsPage: add("settings"),
    AddCommand: add("command"),
  };
  const delays: number[] = [];
  const task = {
    spawn: (fn: () => unknown) => {
      pending.push(Promise.resolve().then(fn));
      return {};
    },
    delay: (s: number) => {
      delays.push(s);
      return {};
    },
    cancel() {},
  };
  const pluginLib = { defineWindow: (setup: (c: unknown) => void) => ({ setup }) };
  const half = loadRune("init.js", { "@opencode/plugin": pluginLib, "@opencode/ui": ui }, { task }) as { setup(c: unknown): void };
  half.setup(ctx);
  while (pending.length > 0) await pending.shift();

  assert.equal(contributions.panel?.[0]?.id, "main");
  assert.equal(contributions.titlebar?.[0]?.id, "status");
  assert.equal(contributions.pill?.[0]?.id, "active-sub");
  assert.equal(contributions.settings?.[0]?.id, "settings");
  assert.deepEqual(contributions.command?.map((c) => c.id), ["toggle-panel", "refresh"]);
  assert.equal(contributions.panel?.[0]?.width, 300);
  assert.equal((contributions.command?.[0]?.slash as { name: string }).name, "providers");
  assert.deepEqual(delays, [30]);
  assert.deepEqual(rpcCalls[0], ["provider-manager", "getSnapshot", { refreshIfStale: true }]);

  const titlebar = (contributions.titlebar![0]!.show as () => { label: string; icon: string })();
  assert.equal(titlebar.label, "Centeva 0%");
  assert.equal(titlebar.icon, "claude");
  const pill = (contributions.pill![0]!.show as (p: unknown) => { label: string; tone?: string; icon: string })({ sessionId: "s", directory: "/" });
  assert.equal(pill.label, "Centeva · 5h 0% · 7d 69%");
  assert.equal(pill.tone, "success");
  assert.equal(pill.icon, "claude");
  const panelTree = (contributions.panel![0]!.render as (v: unknown, p: unknown) => UiNode)(mockView, { width: 340 });
  assert.ok(inspect(panelTree).texts.includes("Kraken"));
  assert.ok(inspect(panelTree).texts.includes("…/claude-accounts/centeva"));
  const widePanel = inspect((contributions.panel![0]!.render as (v: unknown, p: unknown) => UiNode)(mockView, { width: 800 }));
  assert.equal(widePanel.byKey.get("pm-columns")?.type, "row");
  assert.ok((contributions.settings![0]!.entries as Array<{ id: string }>).some((e) => e.id === "show-config-dir"));
  inspect((contributions.settings![0]!.render as (v: unknown, p: unknown) => UiNode)(mockView, {}));
  inspect((contributions.pill![0]!.renderMenu as (v: unknown, p: unknown) => UiNode)(mockView, {}));

  // A pushed snapshot with a new auto-rotation event raises a toast.
  const pushed = { ...rotatedSnapshot(), recentEvents: [{ id: "new-1", timestamp: iso(0), kind: "auto_rotated", provider: "anthropic", summary: "Rotated to Kraken" }, ...snapshot.recentEvents] };
  for (const l of rpcEvents.listeners) l({ type: "rpc.provider-manager.snapshot", data: { data: pushed }, serverId: "local" });
  for (const l of rpcEvents.listeners) l({ type: "rpc.other-plugin.snapshot", data: { data: snapshot }, serverId: "local" });
  while (pending.length > 0) await pending.shift();
  assert.equal(toasts.length, 1);
  assert.equal((contributions.titlebar![0]!.show as () => { label: string })().label, "Kraken 3%");
});