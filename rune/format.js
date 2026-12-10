// Pure formatting helpers for the Provider Manager Rune plugin. No host modules are required
// here, so every function can be unit-tested in plain Node.
const format = {};

const PROVIDER_NAMES = Object.freeze({
    anthropic: "Anthropic (Claude)",
    openai: "OpenAI (Codex)",
    antigravity: "Google Antigravity",
});

const DEFAULT_POLICY = Object.freeze({
    claudeOrder: [],
    autoRotate: true,
    autoReturnOnReset: true,
    exhaustThresholdPercent: 100,
    warningThresholdPercent: 80,
    pollIntervalSeconds: 120,
    pinnedClaudeAccount: null,
});

function isObject(v) {
    return v !== null && typeof v === "object";
}

function num(v, fallback) {
    return typeof v === "number" && isFinite(v) ? v : fallback;
}

function parseTime(iso) {
    if (typeof iso !== "string" || iso.length === 0) {
        return null;
    }
    const t = Date.parse(iso);
    return isFinite(t) ? t : null;
}

format.parseTime = parseTime;

format.providerDisplayName = function (provider) {
    return PROVIDER_NAMES[provider] || (typeof provider === "string" ? provider : "Unknown");
};

const PROVIDER_ICONS = Object.freeze({
    anthropic: "claude",
    openai: "openai",
    antigravity: "antigravity",
});

// The plugin's own `rune/icons/<name>.svg` logo for a provider, else the generic status icon.
format.providerIcon = function (provider) {
    return (typeof provider === "string" && PROVIDER_ICONS[provider]) || "status";
};

// A compact config folder: short `~/` paths stay as-is (`~/.codex`, `~/.gemini/antigravity`),
// longer ones keep their last two segments (`…/claude-accounts/centeva`). `""` when missing.
format.shortConfigDir = function (configDir) {
    if (typeof configDir !== "string") {
        return "";
    }
    let p = configDir.trim().replace(/\/+$/, "");
    if (p.length === 0) {
        return "";
    }
    p = p.replace(/^\/(?:Users|home)\/[^/]+(?=\/|$)/, "~");
    const segments = p.split("/").filter((s) => s.length > 0);
    if (segments.length <= 3 && p.length <= 26) {
        return p;
    }
    if (segments.length < 2) {
        return p;
    }
    return "…/" + segments.slice(-2).join("/");
};

format.policyOf = function (snapshot) {
    const p = isObject(snapshot) && isObject(snapshot.policy) ? snapshot.policy : {};
    return {
        claudeOrder: Array.isArray(p.claudeOrder) ? p.claudeOrder.filter((s) => typeof s === "string") : [],
        autoRotate: typeof p.autoRotate === "boolean" ? p.autoRotate : DEFAULT_POLICY.autoRotate,
        autoReturnOnReset:
            typeof p.autoReturnOnReset === "boolean" ? p.autoReturnOnReset : DEFAULT_POLICY.autoReturnOnReset,
        exhaustThresholdPercent: num(p.exhaustThresholdPercent, DEFAULT_POLICY.exhaustThresholdPercent),
        warningThresholdPercent: num(p.warningThresholdPercent, DEFAULT_POLICY.warningThresholdPercent),
        pollIntervalSeconds: num(p.pollIntervalSeconds, DEFAULT_POLICY.pollIntervalSeconds),
        pinnedClaudeAccount: typeof p.pinnedClaudeAccount === "string" ? p.pinnedClaudeAccount : null,
    };
};

// `"<1m"`, `"9m"`, `"1h 48m"`, `"2d 14h"`, `"Resetting..."` once due, `""` when unknown.
format.formatCountdown = function (resetsAtIso, nowMs) {
    const at = parseTime(resetsAtIso);
    if (at == null) {
        return "";
    }
    const now = num(nowMs, Date.now());
    const diff = at - now;
    if (diff <= 0) {
        return "Resetting...";
    }
    const minutes = Math.floor(diff / 60000);
    if (minutes < 1) {
        return "<1m";
    }
    if (minutes < 60) {
        return minutes + "m";
    }
    if (minutes < 1440) {
        return Math.floor(minutes / 60) + "h " + (minutes % 60) + "m";
    }
    return Math.floor(minutes / 1440) + "d " + Math.floor((minutes % 1440) / 60) + "h";
};

// `"12.3%"` when precise (trailing `.0` dropped), else a rounded integer such as `"12%"`.
format.formatPercent = function (usedPercent, precise) {
    const v = Math.max(0, Math.min(100, num(usedPercent, 0)));
    if (precise) {
        const r = Math.round(v * 10) / 10;
        return (r % 1 === 0 ? String(r) : r.toFixed(1)) + "%";
    }
    return Math.round(v) + "%";
};

format.windowPercent = function (win) {
    if (!isObject(win)) {
        return 0;
    }
    const p = num(win.usedPercentPrecise, num(win.usedPercent, 0));
    return Math.max(0, Math.min(100, p));
};

// The fraction of a track bar a window fills, 0..1.
format.windowFraction = function (win) {
    return format.windowPercent(win) / 100;
};

format.barColorForWindow = function (win, policy) {
    const pol = isObject(policy) ? policy : DEFAULT_POLICY;
    const warn = num(pol.warningThresholdPercent, DEFAULT_POLICY.warningThresholdPercent);
    if (isObject(win) && win.exhausted === true) {
        return "status-danger-strong";
    }
    if (format.windowPercent(win) >= warn) {
        return "status-warning";
    }
    return "surface-inverse";
};

format.toneForStatus = function (status) {
    if (status === "exhausted") {
        return "danger";
    }
    if (status === "warning") {
        return "warning";
    }
    if (status === "healthy") {
        return "success";
    }
    return "muted";
};

// A compact window tag: `5h`, `7d`, `30d`, or the label.
format.shortWindowLabel = function (win) {
    if (!isObject(win)) {
        return "";
    }
    const mins = num(win.windowDurationMins, 0);
    if (win.id === "five_hour" || mins === 300) {
        return "5h";
    }
    if (win.id === "seven_day" || mins === 10080) {
        return "7d";
    }
    if (mins > 0 && mins % 1440 === 0) {
        return mins / 1440 + "d";
    }
    if (mins > 0 && mins % 60 === 0) {
        return mins / 60 + "h";
    }
    if (win.kind === "session") {
        return "5h";
    }
    if (win.kind === "weekly") {
        return "7d";
    }
    return typeof win.label === "string" ? win.label : String(win.id || "");
};

function windowsOf(account) {
    return isObject(account) && Array.isArray(account.windows) ? account.windows.filter(isObject) : [];
}

format.windowsOf = windowsOf;

function isSessionWindow(w) {
    return w.id === "five_hour" || w.id === "session" || w.kind === "session";
}

// The window that matters most: an exhausted window first (the 5-hour one among them), then
// the 5-hour/session window, else the most used one.
format.pickHeadlineWindow = function (account) {
    const wins = windowsOf(account);
    if (wins.length === 0) {
        return null;
    }
    const exhausted = wins.filter((w) => w.exhausted === true);
    if (exhausted.length > 0) {
        const s = exhausted.find(isSessionWindow);
        return s || exhausted[0];
    }
    const session = wins.find(isSessionWindow);
    if (session) {
        return session;
    }
    let best = wins[0];
    for (const w of wins) {
        if (format.windowPercent(w) > format.windowPercent(best)) {
            best = w;
        }
    }
    return best;
};

format.mostUsedWindow = function (account) {
    const wins = windowsOf(account);
    let best = null;
    for (const w of wins) {
        if (best == null || format.windowPercent(w) > format.windowPercent(best)) {
            best = w;
        }
    }
    return best;
};

// The soonest reset among exhausted windows, else among all windows.
format.soonestReset = function (account, exhaustedOnly) {
    let best = null;
    for (const w of windowsOf(account)) {
        if (exhaustedOnly && w.exhausted !== true) {
            continue;
        }
        const t = parseTime(w.resetsAt);
        if (t != null && (best == null || t < best.t)) {
            best = { t, iso: w.resetsAt, window: w };
        }
    }
    return best;
};

format.accountName = function (account) {
    if (!isObject(account)) {
        return "";
    }
    const slug = typeof account.slug === "string" ? account.slug : "";
    if (slug.length > 0) {
        return slug.charAt(0).toUpperCase() + slug.slice(1);
    }
    return typeof account.label === "string" ? account.label : String(account.id || "");
};

const PLAN_PREFIXES = ["claude", "anthropic", "chatgpt", "openai", "google", "antigravity"];

function stripPlanPrefix(plan) {
    let out = plan.trim();
    let changed = true;
    while (changed) {
        changed = false;
        const lower = out.toLowerCase();
        for (const p of PLAN_PREFIXES) {
            if (lower.indexOf(p + " ") === 0 && out.length > p.length + 1) {
                out = out.slice(p.length + 1).trim();
                changed = true;
                break;
            }
        }
    }
    return out;
}

// A crisp plan tag: provider prefixes dropped and the tier appended only when missing, e.g.
// `"Claude Team 5x"` + `"5x"` -> `"Team 5x"`, `"ChatGPT Pro"` -> `"Pro"`.
format.planLabel = function (account) {
    if (!isObject(account)) {
        return "";
    }
    const plan = typeof account.plan === "string" ? stripPlanPrefix(account.plan) : "";
    const tier = typeof account.tier === "string" ? account.tier.trim() : "";
    if (plan.length === 0) {
        return tier;
    }
    if (tier.length === 0 || plan.toLowerCase().indexOf(tier.toLowerCase()) >= 0) {
        return plan;
    }
    return plan + " " + tier;
};

function capitalize(s) {
    return s.length > 0 ? s.charAt(0).toUpperCase() + s.slice(1) : s;
}

// The short name a row shows for an account: `Centeva`, `Codex`, `Antigravity`.
format.displayName = function (account) {
    if (!isObject(account)) {
        return "";
    }
    const slug = typeof account.slug === "string" ? account.slug : "";
    if (account.provider === "openai") {
        if (slug === "codex-default" || slug === "codex") {
            return "Codex";
        }
        if (slug.indexOf("codex-") === 0) {
            return "Codex " + slug.slice(6);
        }
        if (slug.indexOf("opencode-") === 0) {
            return "OpenCode " + slug.slice(9);
        }
    }
    if (account.provider === "antigravity") {
        return "Antigravity";
    }
    return format.accountName(account);
};

// Model-scoped window names keyed by the id suffix after `seven_day_` / `weekly_scoped:`.
const MODEL_WINDOW_RE = /(?:^seven_day_|^weekly_scoped:)(.+)$/;

// The tight row label for a window: `5h`, `7d`, `Fable`, `Opus`, `Sonnet`, `Cowork`.
format.compactWindowName = function (win) {
    if (!isObject(win)) {
        return "";
    }
    const id = typeof win.id === "string" ? win.id : "";
    const label = typeof win.label === "string" ? win.label : "";
    if (/fable/i.test(id) || /fable/i.test(label)) {
        return "Fable";
    }
    const m = MODEL_WINDOW_RE.exec(id);
    if (m) {
        return capitalize(m[1].replace(/[_-]+/g, " ").trim());
    }
    if (win.kind === "model") {
        const model = /opus|sonnet|haiku|cowork/i.exec(label);
        if (model) {
            return capitalize(model[0].toLowerCase());
        }
    }
    const short = format.shortWindowLabel(win);
    if (typeof win.group === "string" && short.indexOf(" · ") >= 0) {
        return short.slice(short.lastIndexOf(" · ") + 3);
    }
    return short;
};

const PRIMARY_KINDS = Object.freeze({ session: 0, weekly: 1, monthly: 2 });

function isPrimaryWindow(w) {
    return w.kind !== "model" && w.kind !== "other";
}

function windowRank(w) {
    const r = PRIMARY_KINDS[w.kind];
    return typeof r === "number" ? r : isPrimaryWindow(w) ? 3 : 4;
}

// Windows worth a row: every primary window, plus model/other windows only once used or
// exhausted. Primary windows sort first (5h, 7d, monthly); order is otherwise preserved.
format.visibleWindows = function (account) {
    const wins = windowsOf(account).filter(
        (w) => isPrimaryWindow(w) || num(w.usedPercent, 0) > 0 || num(w.usedPercentPrecise, 0) > 0 || w.exhausted === true
    );
    const indexed = wins.map((w, i) => ({ w, i }));
    indexed.sort((a, b) => windowRank(a.w) - windowRank(b.w) || a.i - b.i);
    return indexed.map((x) => x.w);
};

// `"Gemini Models"` -> `"Gemini"`, `"Claude and GPT models"` -> `"Claude / GPT"`.
format.groupDisplayName = function (name) {
    if (typeof name !== "string" || name.length === 0) {
        return "Quota";
    }
    const trimmed = name.replace(/\s+models?$/i, "").trim() || name;
    return trimmed.replace(/\s+and\s+|\s*\/\s*/gi, " / ");
};
format.accountsFor = function (snapshot, provider) {
    if (!isObject(snapshot) || !Array.isArray(snapshot.accounts)) {
        return [];
    }
    return snapshot.accounts.filter((a) => isObject(a) && a.provider === provider);
};

// Claude accounts in effective rotation order; accounts missing from the order follow by priority.
format.claudeAccountsInOrder = function (snapshot) {
    const accounts = format.accountsFor(snapshot, "anthropic");
    const order =
        isObject(snapshot) && Array.isArray(snapshot.effectiveClaudeOrder) && snapshot.effectiveClaudeOrder.length > 0
            ? snapshot.effectiveClaudeOrder
            : format.policyOf(snapshot).claudeOrder;
    const out = [];
    for (const slug of order) {
        const a = accounts.find((x) => x.slug === slug);
        if (a && out.indexOf(a) < 0) {
            out.push(a);
        }
    }
    const rest = accounts
        .filter((a) => out.indexOf(a) < 0)
        .sort((a, b) => num(a.priority, 999) - num(b.priority, 999));
    return out.concat(rest);
};

// The Claude priority order as configured, extended with every known Claude slug.
format.claudePriorityOrder = function (snapshot) {
    const out = format.policyOf(snapshot).claudeOrder.slice();
    for (const a of format.claudeAccountsInOrder(snapshot)) {
        if (typeof a.slug === "string" && out.indexOf(a.slug) < 0) {
            out.push(a.slug);
        }
    }
    return out;
};

// A copy of `order` with `slug` moved by `delta` places; null when it can't move.
format.moveSlug = function (order, slug, delta) {
    const list = Array.isArray(order) ? order.slice() : [];
    const i = list.indexOf(slug);
    const j = i + delta;
    if (i < 0 || j < 0 || j >= list.length) {
        return null;
    }
    list.splice(i, 1);
    list.splice(j, 0, slug);
    return list;
};

format.activeClaudeAccount = function (snapshot) {
    const ordered = format.claudeAccountsInOrder(snapshot);
    if (ordered.length === 0) {
        return null;
    }
    const slug = isObject(snapshot) ? snapshot.activeClaudeAccount : null;
    if (typeof slug === "string") {
        const a = ordered.find((x) => x.slug === slug);
        if (a) {
            return a;
        }
    }
    return ordered.find((a) => a.active === true) || ordered[0];
};

function windowTag(win) {
    return format.shortWindowLabel(win) + " " + format.formatPercent(format.windowPercent(win), false);
}

// What the titlebar item and composer pill show:
// `{ label, compact, tone, title, account }` — e.g. `Centeva · 5h 0% · 7d 69%` / `Centeva 0%`,
// or `Kraken · 7d 12% (Centeva ↺ 1h 40m)` while a higher-priority account waits on a reset.
format.summarizeActivePill = function (snapshot, nowMs) {
    if (!isObject(snapshot)) {
        return null;
    }
    const now = num(nowMs, Date.now());
    const policy = format.policyOf(snapshot);
    const active = format.activeClaudeAccount(snapshot);
    if (active == null) {
        const other = format.accountsFor(snapshot, "openai").concat(format.accountsFor(snapshot, "antigravity"))[0];
        if (!other) {
            return null;
        }
        const w = format.pickHeadlineWindow(other);
        const pct = w ? format.formatPercent(format.windowPercent(w), false) : "—";
        const name = format.accountName(other);
        return {
            label: w ? name + " · " + windowTag(w) : name,
            compact: name + " " + pct,
            tone: format.toneForStatus(other.status),
            title: format.providerDisplayName(other.provider) + ": " + name,
            account: other,
        };
    }
    const name = format.accountName(active);
    const ordered = format.claudeAccountsInOrder(snapshot);
    const priority = format.claudePriorityOrder(snapshot);
    const activeRank = priority.indexOf(active.slug);
    // A higher-priority account exhausted and waiting on its reset.
    let waiting = null;
    for (const slug of priority) {
        if (slug === active.slug) {
            break;
        }
        const a = ordered.find((x) => x.slug === slug);
        if (a && (a.status === "exhausted" || windowsOf(a).some((w) => w.exhausted === true))) {
            waiting = a;
            break;
        }
    }
    if (activeRank < 0) {
        waiting = null;
    }
    const wins = windowsOf(active);
    const headline = format.pickHeadlineWindow(active);
    const compactPct = headline ? format.formatPercent(format.windowPercent(headline), false) : "—";
    let label;
    let tone = format.toneForStatus(active.status);
    if (waiting) {
        const top = format.mostUsedWindow(active);
        const reset = format.soonestReset(waiting, true) || format.soonestReset(waiting, false);
        const countdown = reset ? format.formatCountdown(reset.iso, now) : "";
        label =
            name +
            (top ? " · " + windowTag(top) : "") +
            " (" +
            format.accountName(waiting) +
            (countdown ? " ↺ " + countdown : " exhausted") +
            ")";
        if (tone === "success" || tone === "muted") {
            tone = "warning";
        }
    } else {
        const tags = wins
            .filter((w) => format.shortWindowLabel(w) === "5h" || format.shortWindowLabel(w) === "7d")
            .sort((a, b) => (format.shortWindowLabel(a) === "5h" ? -1 : 1) - (format.shortWindowLabel(b) === "5h" ? -1 : 1))
            .map(windowTag);
        if (tags.length === 0 && headline) {
            tags.push(windowTag(headline));
        }
        label = [name].concat(tags).join(" · ");
        const hot = wins.find((w) => w.exhausted === true || format.windowPercent(w) >= policy.warningThresholdPercent);
        if (hot && hot.resetsAt) {
            const cd = format.formatCountdown(hot.resetsAt, now);
            if (cd) {
                label += " ↺ " + cd;
            }
        }
    }
    const title =
        "Active Claude account: " +
        name +
        (active.email ? " (" + active.email + ")" : "") +
        (active.pinned ? " — pinned" : "");
    return { label, compact: name + " " + compactPct, tone, title, account: active };
};

format.formatRelativeTime = function (iso, nowMs) {
    const t = parseTime(iso);
    if (t == null) {
        return "";
    }
    const diff = num(nowMs, Date.now()) - t;
    if (diff < 60000) {
        return "just now";
    }
    const minutes = Math.floor(diff / 60000);
    if (minutes < 60) {
        return minutes + "m ago";
    }
    const hours = Math.floor(minutes / 60);
    if (hours < 24) {
        return hours + "h ago";
    }
    return Math.floor(hours / 24) + "d ago";
};

// Whether anything on screen counts down to a reset (so the minute tick is worth a redraw).
format.hasCountdowns = function (snapshot) {
    if (!isObject(snapshot) || !Array.isArray(snapshot.accounts)) {
        return false;
    }
    return snapshot.accounts.some((a) => windowsOf(a).some((w) => parseTime(w.resetsAt) != null));
};

// Antigravity windows grouped by `group`, in first-seen order.
format.groupWindows = function (account) {
    const groups = [];
    for (const w of windowsOf(account)) {
        const name = typeof w.group === "string" && w.group.length > 0 ? w.group : "Quota";
        let g = groups.find((x) => x.name === name);
        if (!g) {
            g = { name, windows: [] };
            groups.push(g);
        }
        g.windows.push(w);
    }
    return groups;
};

// The color a percentage reads in: danger once exhausted, warning past the threshold.
format.percentColor = function (win, policy) {
    const pol = isObject(policy) ? policy : DEFAULT_POLICY;
    if (isObject(win) && win.exhausted === true) {
        return "status-danger";
    }
    if (format.windowPercent(win) >= num(pol.warningThresholdPercent, DEFAULT_POLICY.warningThresholdPercent)) {
        return "status-warning";
    }
    return "text-base";
};

// `"5h 5% · 7d 70%"`: the 5h and 7d windows of an account, else its headline window.
format.windowSummary = function (account) {
    const tags = [];
    for (const name of ["5h", "7d"]) {
        const w = windowsOf(account).find((x) => format.compactWindowName(x) === name);
        if (w) {
            tags.push(name + " " + format.formatPercent(format.windowPercent(w), false));
        }
    }
    if (tags.length === 0) {
        const h = format.pickHeadlineWindow(account);
        if (h) {
            tags.push(format.compactWindowName(h) + " " + format.formatPercent(format.windowPercent(h), false));
        }
    }
    return tags.join(" · ");
};

// A short policy tag for the Claude section header.
format.policyTag = function (policy) {
    const p = isObject(policy) ? policy : DEFAULT_POLICY;
    if (p.autoRotate && p.autoReturnOnReset) {
        return "Auto ↺";
    }
    if (p.autoRotate) {
        return "Auto";
    }
    return "Manual";
};

format.EVENT_LABELS = Object.freeze({
    window_warning: "Warning",
    window_exhausted: "Exhausted",
    window_reset: "Reset",
    auto_rotated: "Auto-rotated",
    auto_returned: "Auto-returned",
    manual_promoted: "Promoted",
    manual_reordered: "Reordered",
    pin_changed: "Pin changed",
    policy_updated: "Policy",
    probe_failed: "Probe failed",
    probe_recovered: "Recovered",
});

format.eventColor = function (kind) {
    if (kind === "window_exhausted" || kind === "probe_failed") {
        return "status-danger";
    }
    if (kind === "window_warning") {
        return "status-warning";
    }
    if (kind === "window_reset" || kind === "auto_returned" || kind === "probe_recovered") {
        return "status-success";
    }
    if (kind === "auto_rotated") {
        return "accent";
    }
    return "icon-weak";
};

// How far through its window a window is (0..1), from `resetsAt` and `windowDurationMins`; the
// even-use pace a meter's tick marks. `null` when either is missing or the reset is out of range.
format.windowPaceFraction = function (win, nowMs) {
    if (!isObject(win)) {
        return null;
    }
    const at = parseTime(win.resetsAt);
    const mins = num(win.windowDurationMins, 0);
    if (at == null || mins <= 0) {
        return null;
    }
    const span = mins * 60000;
    const left = at - num(nowMs, Date.now());
    if (left < 0 || left > span) {
        return null;
    }
    return Math.max(0, Math.min(1, 1 - left / span));
};

// The highest-pressure window: the most used exhausted window first, else the most used one.
format.pickPeakWindow = function (account) {
    const wins = windowsOf(account);
    if (wins.length === 0) {
        return null;
    }
    const exhausted = wins.filter((w) => w.exhausted === true);
    const pool = exhausted.length > 0 ? exhausted : wins;
    let best = pool[0];
    for (const w of pool) {
        if (format.windowPercent(w) > format.windowPercent(best)) {
            best = w;
        }
    }
    return best;
};

// The floating card's height cap for a window height: content-sized up to this, then it scrolls.
format.cardMaxHeight = function (windowHeight) {
    const h = num(windowHeight, 0);
    return h > 0 ? Math.max(220, Math.round(h - 104)) : 560;
};

format.DEFAULT_FLOAT_MIN_WIDTH = 1060;
format.FLOAT_MIN_WIDTHS = Object.freeze([960, 1060, 1200, 1360]);
// The quiet card's gap from the chat's right edge (or the open side panel's left edge).
format.CARD_RIGHT_GAP = 14;

// A stored auto-hide width when it is one of the offered choices, else the default (older
// saved values such as 1340 or 1500 fall back to 1060).
format.floatMinWidth = function (v) {
    return typeof v === "number" && format.FLOAT_MIN_WIDTHS.indexOf(v) >= 0 ? v : format.DEFAULT_FLOAT_MIN_WIDTH;
};

// The width left for the chat once a visible side panel takes its share.
format.effectiveChatWidth = function (width, sideWidth) {
    return Math.max(0, num(width, 0) - Math.max(0, num(sideWidth, 0)));
};

// Whether the chat has room for the quiet card: an open session, a wide layout, and a chat
// (window minus any visible side panel) at least `minWidth` wide.
format.hasChatRoomForFloat = function (opts) {
    const o = isObject(opts) ? opts : {};
    if (typeof o.sessionId !== "string" || o.sessionId.length === 0) {
        return false;
    }
    if (o.narrow === true) {
        return false;
    }
    return format.effectiveChatWidth(o.width, o.sideWidth) >= format.floatMinWidth(o.minWidth);
};

// Where the quiet card pins: just inside the chat's right edge, clear of any side panel.
format.cardPin = function (sideWidth) {
    return { top: 48, right: Math.max(0, num(sideWidth, 0)) + format.CARD_RIGHT_GAP };
};

// Primary windows only (session, weekly, monthly — never model-scoped ones like Fable), in
// 5h, 7d, monthly order.
format.primaryWindows = function (account) {
    const indexed = windowsOf(account)
        .filter(isPrimaryWindow)
        .map((w, i) => ({ w, i }));
    indexed.sort((a, b) => windowRank(a.w) - windowRank(b.w) || a.i - b.i);
    return indexed.map((x) => x.w);
};

// A quiet group's bars: its used primary windows, else just the weekly one (or the first).
format.quietWindows = function (windows) {
    const primary = format.primaryWindows({ windows: Array.isArray(windows) ? windows : [] });
    const used = primary.filter((w) => format.windowPercent(w) > 0 || w.exhausted === true);
    if (used.length > 0) {
        return used;
    }
    const weekly = primary.find((w) => format.shortWindowLabel(w) === "7d");
    return weekly ? [weekly] : primary.slice(0, 1);
};

// The account the header button speaks for: the active Claude account, else the first other one.
format.headlineAccount = function (snapshot) {
    const active = format.activeClaudeAccount(snapshot);
    if (active) {
        return active;
    }
    return format.accountsFor(snapshot, "openai").concat(format.accountsFor(snapshot, "antigravity"))[0] || null;
};

// The header button's icon: the headline account's provider logo, else the status icon.
format.headerIcon = function (snapshot) {
    const a = format.headlineAccount(snapshot);
    return a ? format.providerIcon(a.provider) : "status";
};

// The header button's tooltip, e.g. `"Subscriptions · Centeva 4% / 70%"`.
format.headerHelp = function (snapshot) {
    const a = format.headlineAccount(snapshot);
    if (!a) {
        return "Subscriptions";
    }
    const pcts = format.primaryWindows(a).map((w) => format.formatPercent(format.windowPercent(w), false));
    return "Subscriptions · " + format.displayName(a) + (pcts.length > 0 ? " " + pcts.join(" / ") : "");
};
// A terse age for the rail header: `"now"`, `"2m"`, `"3h"`, `"1d"`, `""` when unknown.
format.formatShortAge = function (iso, nowMs) {
    const t = parseTime(iso);
    if (t == null) {
        return "";
    }
    const minutes = Math.floor((num(nowMs, Date.now()) - t) / 60000);
    if (minutes < 1) {
        return "now";
    }
    if (minutes < 60) {
        return minutes + "m";
    }
    if (minutes < 1440) {
        return Math.floor(minutes / 60) + "h";
    }
    return Math.floor(minutes / 1440) + "d";
};

module.exports = format;
