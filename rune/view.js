// Declarative UI builders for the Provider Manager: the session-header button, the overlay
// (the quiet floating chat card), the full Usage panel, the quick popover and the settings page.
// Every function is synchronous and pure over (state, actions) so renders stay cheap.
const ui = require("@opencode/ui");
const format = require("./format.js");

const view = {};

// Shared frozen styles.
const RAIL_TITLE = Object.freeze({ size: 12, weight: "medium", lineHeight: 15, color: "text-strong" });
const RAIL_STAMP = Object.freeze({ size: 10.5, weight: "regular", lineHeight: 13, color: "text-faint", tabular: true });
const SECTION = Object.freeze({ size: 10, weight: "medium", lineHeight: 13, tracking: 0.5, color: "text-faint" });
const SECTION_META = Object.freeze({ size: 10, weight: "regular", lineHeight: 13, color: "text-faint" });
const NAME = Object.freeze({ size: 12, weight: "medium", lineHeight: 15, color: "text-strong", truncate: true, shrink: true, minW: 0 });
const PLAN = Object.freeze({ size: 10.5, weight: "regular", lineHeight: 13, color: "text-faint", truncate: true, shrink: true, minW: 0 });
const SMALL = Object.freeze({ size: 11, weight: "regular", lineHeight: 14, color: "text-weak", truncate: true, shrink: true, minW: 0 });
const SMALL_WRAP = Object.freeze({ size: 11, weight: "regular", lineHeight: 15, color: "text-weak", wrap: true });
const BODY_WRAP = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, color: "text-base", wrap: true });
const MONO = Object.freeze({ size: 10.5, weight: "regular", lineHeight: 14, color: "text-base", mono: true, wrap: true });
const METER_LABEL = Object.freeze({ size: 11, weight: "regular", lineHeight: 14, color: "text-muted", truncate: true, shrink: true, minW: 0 });
const METER_PCT = Object.freeze({ size: 11, weight: "medium", lineHeight: 14, tabular: true });
const METER_TIME = Object.freeze({ size: 10.5, weight: "regular", lineHeight: 14, color: "text-faint", tabular: true });
const MICRO = Object.freeze({ size: 11, weight: "medium", lineHeight: 14 });
const CARD = Object.freeze({ w: "full", radius: 8, fill: "bg-base", border: "border-base", borderWidth: 0.5, clip: true, gap: 0 });
const HAIRLINE = Object.freeze({ w: "full", h: 0.5, fill: "border-weak" });
const RAIL_RING = Object.freeze({ size: 11, strokeWidth: 1.2, track: "surface-4" });
const POP_RING = Object.freeze({ size: 13, strokeWidth: 1.25, track: "surface-4" });
const INDENT = 17;
const CONFIG_DIR = Object.freeze({ size: 10, lineHeight: 13, color: "text-faint", mono: true, truncate: true, selectable: true, shrink: true, minW: 0 });
const SECTION_ICON = Object.freeze({ size: 11, color: "icon-weak" });
const ROW_ICON = Object.freeze({ size: 12, color: "icon-weak" });
const CARD_W = 224;
const QUIET_TITLE = Object.freeze({ size: 11, weight: "medium", lineHeight: 14, color: "text-weak" });
const QUIET_STAMP = Object.freeze({ size: 10, weight: "regular", lineHeight: 13, color: "text-faint", tabular: true });
const QUIET_NAME = Object.freeze({ size: 11, weight: "medium", lineHeight: 14, color: "text-base", truncate: true, shrink: true, minW: 0 });
const QUIET_LABEL = Object.freeze({ size: 10, weight: "regular", lineHeight: 13, color: "text-faint" });
const QUIET_PCT = Object.freeze({ size: 10.5, weight: "medium", lineHeight: 13, tabular: true });
const QUIET_TIME = Object.freeze({ size: 10, weight: "regular", lineHeight: 13, color: "text-faint", tabular: true });
const QUIET_ICON = Object.freeze({ size: 11, color: "icon-weak" });
const PANEL_NARROW_MAX_W = 340;
const PANEL_WIDE_MIN = 580;
const RECENT_MAX = 6;

function isObject(v) {
    return v !== null && typeof v === "object";
}

function handler(v, fn) {
    if (typeof fn !== "function") {
        return undefined;
    }
    return v && typeof v.Handler === "function" ? v.Handler(fn) : fn;
}

function call(actions, name, arg) {
    return () => {
        const fn = isObject(actions) ? actions[name] : null;
        if (typeof fn === "function") {
            if (arg !== undefined) {
                fn(arg);
            } else {
                fn();
            }
        }
    };
}

function nowOf(state) {
    return isObject(state) && typeof state.nowMs === "number" ? state.nowMs : Date.now();
}

function dot(color, size) {
    const d = size || 5;
    return ui.box({ w: 8, h: 14, center: true }, [ui.box({ w: d, h: d, radius: d / 2, fill: color })]);
}

function ringColor(win, policy) {
    if (!win) {
        return "icon-weaker";
    }
    if (win.exhausted === true) {
        return "status-danger";
    }
    if (format.windowPercent(win) >= policy.warningThresholdPercent) {
        return "status-warning";
    }
    return "icon-base";
}

function ring(win, policy, style) {
    const pct = win ? Math.round(format.windowPercent(win)) : 0;
    return ui.progressCircle({ ...(style || POP_RING), percentage: pct, progress: ringColor(win, policy) });
}

// A compact pressable text control in Rune's mode-button style.
function micro(v, key, text, color, onPress, disabled, square, help) {
    const props = { key, role: "button", h: 17, radius: 4, align: "center", hover: "surface-hover", hoverTransition: 0.15 };
    if (square) {
        props.w = 16;
        props.center = true;
    } else {
        props.px = 5;
    }
    if (disabled) {
        props.opacity = 0.25;
    } else {
        props.onPress = handler(v, onPress);
    }
    if (help) {
        props.help = help;
    }
    return ui.row(props, [ui.text(text, { ...MICRO, color })]);
}

function activeTag(key) {
    return ui.row({ key, h: 17, px: 3, align: "center" }, [ui.text("Active", { ...MICRO, color: "status-success" })]);
}

function hairline() {
    return ui.box(HAIRLINE);
}

function hairlined(nodes) {
    const out = [];
    nodes.forEach((n, i) => {
        if (i > 0) {
            out.push(hairline());
        }
        out.push(n);
    });
    return out;
}

function providerLogo(provider, style) {
    return ui.icon(format.providerIcon(provider), style || ROW_ICON);
}

function countdownText(win, nowMs) {
    const cd = format.formatCountdown(win.resetsAt, nowMs);
    return cd === "Resetting..." ? "now" : cd;
}

function configDirLine(account, state, indent) {
    if (!isObject(account) || !isObject(state) || state.showConfigDir === false) {
        return null;
    }
    const short = format.shortConfigDir(account.configDir);
    if (short.length === 0) {
        return null;
    }
    return ui.row({ key: "cfg-" + String(account.id || account.slug || ""), w: "full", h: 13, align: "center", pl: indent }, [ui.text(short, CONFIG_DIR)]);
}

function errorLine(account) {
    if (!isObject(account) || !account.error) {
        return null;
    }
    return ui.row({ w: "full", h: 15, align: "center", pl: INDENT }, [ui.text(String(account.error), { ...SMALL, color: "status-danger" })]);
}

// ---------------------------------------------------------------------------------------------
// Shared meters, and the full Usage panel's sections.

// The 3pt T3-style bar, with a thin tick at the even-use pace when the window has one.
function paceBar(win, policy, nowMs) {
    const frac = Math.max(0, Math.min(1, format.windowFraction(win)));
    const pace = format.windowPaceFraction(win, nowMs);
    const children = [
        ui.row({ w: "full", h: 3, radius: 1.5, fill: "surface-3", clip: true }, [
            ui.box({ h: 3, grow: frac, radius: 1.5, fill: format.barColorForWindow(win, policy) }),
            ui.spacer({ grow: 1 - frac }),
        ]),
    ];
    if (pace != null && pace > 0.02 && pace < 0.98) {
        children.push(
            ui.row({ key: "pace", pin: { left: 0, right: 0, top: 0, bottom: 0 }, align: "center" }, [
                ui.spacer({ grow: pace }),
                ui.box({ w: 1, h: 7, radius: 0.5, fill: "text-muted" }),
                ui.spacer({ grow: 1 - pace }),
            ])
        );
    }
    return ui.box({ grow: 1, h: 8, align: "center", justify: "center" }, children);
}

function railMeter(win, policy, nowMs) {
    const cd = countdownText(win, nowMs);
    return ui.row({ key: "win-" + win.id, w: "full", h: 14, gap: 6, align: "center", pl: INDENT }, [
        ui.row({ w: 32, align: "center" }, [ui.text(format.compactWindowName(win), METER_LABEL)]),
        paceBar(win, policy, nowMs),
        ui.row({ w: 28, justify: "end", align: "center" }, [
            ui.text(format.formatPercent(format.windowPercent(win), false), { ...METER_PCT, color: format.percentColor(win, policy) }),
        ]),
        ui.row({ w: 38, justify: "end", align: "center" }, [cd ? ui.text(cd, METER_TIME) : null]),
    ]);
}

function railMeters(windows, account, policy, nowMs) {
    if (windows.length === 0) {
        return [ui.row({ w: "full", h: 14, align: "center", pl: INDENT }, [ui.text(account && account.error ? "No quota data" : "No usage reported yet", { ...SMALL, color: "text-faint" })])];
    }
    return windows.map((w) => railMeter(w, policy, nowMs));
}

// The account name never truncates; only the plan tag gives way.
function railHead(win, policy, name, plan, trailing) {
    return ui.row({ w: "full", h: 17, gap: 4, align: "center" }, [
        ring(win, policy, RAIL_RING),
        ui.text(name, { ...NAME, truncate: false, shrink: false, minW: 48 }),
        plan ? ui.text(plan, PLAN) : null,
        ui.spacer({ grow: 1 }),
        ...(trailing || []),
    ]);
}

function railAccount(key, children, active) {
    const props = { key, w: "full", gap: 2 };
    if (active) {
        props.px = 6;
        props.py = 4;
        props.mx = -6;
        props.radius = 6;
        props.fill = "surface-1";
    }
    return ui.col(props, children);
}

function railSection(key, provider, title, trailing, rows) {
    return ui.col({ key, w: "full", gap: 6 }, [
        ui.row({ w: "full", h: 13, gap: 5, align: "center" }, [
            provider ? providerLogo(provider, SECTION_ICON) : null,
            ui.text(title.toUpperCase(), SECTION),
            ui.spacer({ grow: 1 }),
            trailing || null,
        ]),
        ...rows,
    ]);
}

function railClaude(v, state, actions) {
    const snapshot = state.snapshot;
    const accounts = format.claudeAccountsInOrder(snapshot);
    if (accounts.length === 0) {
        return null;
    }
    const policy = format.policyOf(snapshot);
    const nowMs = nowOf(state);
    const busy = state.busy === true;
    const order = accounts.map((a) => a.slug);
    const rows = accounts.map((a, rank) => {
        const slug = a.slug;
        const controls = [];
        if (a.pinned) {
            controls.push(micro(v, "unpin-" + slug, "Pinned", "text-weak", call(actions, "unpin"), busy));
        } else if (rank === 0) {
            controls.push(activeTag("active-" + slug));
        } else {
            controls.push(micro(v, "promote-" + slug, "Use", "text-weak", call(actions, "promote", slug), busy));
        }
        if (accounts.length > 1) {
            const up = format.moveSlug(order, slug, -1);
            const down = format.moveSlug(order, slug, 1);
            controls.push(micro(v, "up-" + slug, "↑", "text-weak", call(actions, "reorder", up), busy || up == null, true));
            controls.push(micro(v, "down-" + slug, "↓", "text-weak", call(actions, "reorder", down), busy || down == null, true));
        }
        return railAccount(
            "claude-" + slug,
            [
                railHead(format.pickHeadlineWindow(a), policy, format.displayName(a), format.planLabel(a), controls),
                configDirLine(a, state, INDENT),
                errorLine(a),
                ...railMeters(format.visibleWindows(a), a, policy, nowMs),
            ],
            rank === 0
        );
    });
    return railSection("sec-anthropic", "anthropic", "Claude", ui.text(format.policyTag(policy), SECTION_META), rows);
}

function railOpenai(state) {
    const accounts = format.accountsFor(state.snapshot, "openai");
    if (accounts.length === 0) {
        return null;
    }
    const policy = format.policyOf(state.snapshot);
    const nowMs = nowOf(state);
    let credits = 0;
    for (const a of accounts) {
        const n = isObject(a.resetCredits) ? a.resetCredits.availableCount : 0;
        if (typeof n === "number" && n > 0) {
            credits += n;
        }
    }
    const rows = accounts.map((a) =>
        railAccount("acct-" + a.id, [
            railHead(format.pickHeadlineWindow(a), policy, format.displayName(a), format.planLabel(a), null),
            configDirLine(a, state, INDENT),
            errorLine(a),
            ...railMeters(format.visibleWindows(a), a, policy, nowMs),
        ])
    );
    return railSection("sec-openai", "openai", "OpenAI", credits > 0 ? ui.text(credits + " cr", SECTION_META) : null, rows);
}

function railAntigravity(state) {
    const accounts = format.accountsFor(state.snapshot, "antigravity");
    if (accounts.length === 0) {
        return null;
    }
    const policy = format.policyOf(state.snapshot);
    const nowMs = nowOf(state);
    const multi = accounts.length > 1;
    const rows = [];
    for (const a of accounts) {
        const groups = format.groupWindows(a);
        const prefix = multi ? format.accountName(a) + " · " : "";
        const cfg = configDirLine(a, state, 0);
        if (cfg) {
            rows.push(cfg);
        }
        if (groups.length === 0) {
            rows.push(railAccount("acct-" + a.id, [railHead(null, policy, format.displayName(a), format.planLabel(a), null), errorLine(a), ...railMeters([], a, policy, nowMs)]));
            continue;
        }
        groups.forEach((g, i) => {
            const pseudo = { windows: g.windows };
            rows.push(
                railAccount("group-" + a.id + "-" + g.name, [
                    railHead(format.pickPeakWindow(pseudo), policy, prefix + format.groupDisplayName(g.name), i === 0 ? format.planLabel(a) : "", null),
                    i === 0 ? errorLine(a) : null,
                    ...railMeters(format.visibleWindows(pseudo), a, policy, nowMs),
                ])
            );
        });
    }
    return railSection("sec-antigravity", "antigravity", "Antigravity", null, rows);
}

function railRecent(state) {
    const events = isObject(state.snapshot) && Array.isArray(state.snapshot.recentEvents) ? state.snapshot.recentEvents.filter(isObject).slice(0, RECENT_MAX) : [];
    if (events.length === 0) {
        return null;
    }
    const nowMs = nowOf(state);
    return railSection(
        "sec-events",
        null,
        "Recent",
        null,
        events.map((e, i) =>
            ui.row({ key: "evt-" + (e.id || i), w: "full", h: 15, gap: 4, align: "center" }, [
                dot(format.eventColor(e.kind), 5),
                ui.text(String(e.summary || format.EVENT_LABELS[e.kind] || e.kind), { ...SMALL, grow: 1 }),
                ui.text(format.formatShortAge(e.timestamp, nowMs), RAIL_STAMP),
            ])
        )
    );
}

function unreachableNotice(v, state, actions) {
    const detail = isObject(state) && typeof state.error === "string" && state.error.length > 0 ? state.error : "The provider-manager server plugin did not answer.";
    return ui.frame({ ...CARD, key: "unreachable", px: 10, py: 8, gap: 6 }, [
        ui.row({ w: "full", h: 18, gap: 4, align: "center" }, [dot("status-warning", 6), ui.text("Server plugin not loaded", NAME)]),
        ui.text(detail, SMALL_WRAP),
        ui.text("Add it to \"plugins\" in ~/.config/opencode/opencode.json. OpenCode reloads plugins automatically, or run /reload.", { ...SMALL_WRAP, color: "text-base" }),
        ui.frame({ w: "full", px: 8, py: 5, radius: 5, fill: "surface-2" }, [ui.text('"plugins": ["opencode-provider-manager"]', MONO)]),
        ui.row({ w: "full", gap: 6 }, [
            ui.spacer({ grow: 1 }),
            ui.button({ key: "retry", text: "Retry", variant: "neutral", size: "small", loading: state.loading === true, onPress: handler(v, call(actions, "refresh")) }),
        ]),
    ]);
}

// The body shared by the card and the popover when there is no snapshot yet.
function placeholder(v, s, actions) {
    if (s.loading === true && !s.error) {
        return ui.row({ key: "loading", w: "full", minH: 64, center: true }, [ui.loader({})]);
    }
    return unreachableNotice(v, s, actions);
}

function stampOf(state) {
    const snapshot = state.snapshot;
    return isObject(snapshot) ? format.formatShortAge(state.lastCheckedAt || snapshot.updatedAt, nowOf(state)) : "";
}

function refreshButton(v, state, actions) {
    return ui.iconButton({
        key: "refresh",
        icon: "outline-rotate-clockwise",
        label: "Refresh limits",
        variant: "ghost",
        size: "small",
        disabled: state.loading === true,
        onPress: handler(v, call(actions, "refresh")),
    });
}

function staleLine(state) {
    return state.error
        ? ui.row({ key: "stale", w: "full", h: 15, gap: 4, align: "center" }, [dot("status-warning", 5), ui.text("Last snapshot — " + state.error, SMALL)])
        : null;
}

view.CARD_W = CARD_W;

// ---------------------------------------------------------------------------------------------
// Quiet floating chat card: the active Claude account, OpenAI and Antigravity primary windows,
// nothing else.

function quietMeter(win, policy, nowMs) {
    const cd = countdownText(win, nowMs);
    return ui.row({ key: "q-win-" + win.id, w: "full", h: 13, gap: 5, align: "center", pl: 0 }, [
        ui.row({ w: 22, align: "center" }, [ui.text(format.compactWindowName(win), QUIET_LABEL)]),
        paceBar(win, policy, nowMs),
        ui.row({ w: 26, justify: "end", align: "center" }, [
            ui.text(format.formatPercent(format.windowPercent(win), false), { ...QUIET_PCT, color: format.percentColor(win, policy) }),
        ]),
        ui.row({ w: 36, justify: "end", align: "center" }, [cd ? ui.text(cd, QUIET_TIME) : null]),
    ]);
}

function quietBlock(key, provider, name, windows, policy, nowMs) {
    const rows = windows.length > 0
        ? windows.map((w) => quietMeter(w, policy, nowMs))
        : [ui.row({ w: "full", h: 13, align: "center" }, [ui.text("No usage reported yet", { ...QUIET_LABEL })])];
    return ui.col({ key, w: "full", gap: 3 }, [
        ui.row({ w: "full", h: 14, gap: 5, align: "center" }, [providerLogo(provider, QUIET_ICON), ui.text(name, QUIET_NAME)]),
        ...rows,
    ]);
}

function quietSections(state) {
    const snapshot = state.snapshot;
    const policy = format.policyOf(snapshot);
    const nowMs = nowOf(state);
    const sections = [];
    const active = format.activeClaudeAccount(snapshot);
    if (active) {
        sections.push(quietBlock("q-claude", "anthropic", format.displayName(active), format.primaryWindows(active), policy, nowMs));
    }
    const openai = format.accountsFor(snapshot, "openai")[0];
    if (openai) {
        sections.push(quietBlock("q-openai", "openai", format.displayName(openai), format.primaryWindows(openai), policy, nowMs));
    }
    const agy = [];
    for (const a of format.accountsFor(snapshot, "antigravity")) {
        const groups = format.groupWindows(a);
        if (groups.length === 0) {
            agy.push(quietBlock("q-agy-" + a.id, "antigravity", format.displayName(a), [], policy, nowMs));
            continue;
        }
        for (const g of groups) {
            agy.push(quietBlock("q-agy-" + a.id + "-" + g.name, "antigravity", format.groupDisplayName(g.name), format.quietWindows(g.windows), policy, nowMs));
        }
    }
    if (agy.length > 0) {
        sections.push(ui.col({ key: "q-antigravity", w: "full", gap: 6 }, agy));
    }
    return sections;
}

function quietHeader(v, state, actions) {
    const stamp = stampOf(state);
    return ui.row({ key: "card-header", w: "full", h: 24, px: 8, gap: 4, align: "center" }, [
        ui.text("Limits", QUIET_TITLE),
        stamp ? ui.text(stamp, QUIET_STAMP) : null,
        ui.spacer({ grow: 1 }),
        micro(v, "card-expand", "↗", "text-weak", call(actions, "openUsagePanel"), false, true, "Open full Usage panel"),
        refreshButton(v, state, actions),
        micro(v, "card-close", "×", "text-weak", call(actions, "closeCard"), false, true, "Hide card"),
    ]);
}

function quietBody(v, s, actions) {
    if (!isObject(s.snapshot)) {
        return [placeholder(v, s, actions)];
    }
    const body = [staleLine(s)];
    const sections = quietSections(s);
    if (sections.length === 0) {
        body.push(ui.text("No subscription accounts detected yet.", { ...SMALL_WRAP, key: "empty" }));
    } else {
        body.push(...hairlined(sections));
    }
    return body;
}

// The quiet card floating in the chat's right margin: as tall as its content up to `maxCardH`,
// then its body scrolls. `cardRight` keeps it clear of an open side panel.
view.renderQuietCard = function (v, state, actions) {
    const s = isObject(state) ? state : {};
    const maxH = typeof s.maxCardH === "number" && s.maxCardH > 0 ? s.maxCardH : format.cardMaxHeight(0);
    const rightInset = typeof s.cardRight === "number" && s.cardRight >= 0 ? s.cardRight : format.CARD_RIGHT_GAP;
    return ui.frame(
        {
            key: "pm-float-card",
            pin: { top: 48, right: rightInset },
            w: CARD_W,
            maxH,
            radius: 10,
            fill: "bg-base",
            border: "border-weak",
            borderWidth: 0.5,
            shadow: "raised",
            opacity: 0.94,
            clip: true,
        },
        [
            quietHeader(v, s, actions),
            hairline(),
            ui.col({ key: "pm-card-body", scrollY: true, w: "full", shrink: true, minH: 0, px: 8, py: 6, gap: 6 }, quietBody(v, s, actions)),
        ]
    );
};

// ---------------------------------------------------------------------------------------------
// Full Usage panel: every account, rotation controls, config paths and recent events.

function usageHeader(v, state, actions) {
    const stamp = stampOf(state);
    return ui.row({ key: "usage-header", w: "full", h: 32, px: 12, gap: 5, align: "center" }, [
        ui.text("Usage", RAIL_TITLE),
        stamp ? ui.text(stamp, RAIL_STAMP) : null,
        ui.spacer({ grow: 1 }),
        refreshButton(v, state, actions),
        ui.iconButton({
            key: "open-settings",
            icon: "outline-sliders",
            label: "Provider Manager settings",
            variant: "ghost",
            size: "small",
            onPress: handler(v, call(actions, "openSettings")),
        }),
    ]);
}

view.PANEL_WIDE_MIN = PANEL_WIDE_MIN;

view.renderUsagePanel = function (v, state, actions) {
    const s = isObject(state) ? state : {};
    const width = typeof s.width === "number" ? s.width : 0;
    let content;
    if (!isObject(s.snapshot)) {
        content = ui.col({ key: "pm-usage-content", w: "full", maxW: PANEL_NARROW_MAX_W, gap: 12 }, [placeholder(v, s, actions)]);
    } else {
        const claude = railClaude(v, s, actions);
        const rest = [railOpenai(s), railAntigravity(s), railRecent(s)].filter(Boolean);
        if (claude == null && rest.length === 0) {
            content = ui.col({ key: "pm-usage-content", w: "full", maxW: PANEL_NARROW_MAX_W, gap: 12 }, [
                staleLine(s),
                ui.text("No subscription accounts detected yet.", { ...BODY_WRAP, key: "empty" }),
            ]);
        } else if (width >= PANEL_WIDE_MIN && claude != null && rest.length > 0) {
            content = ui.col({ key: "pm-usage-content", w: "full", gap: 12 }, [
                staleLine(s),
                ui.row({ key: "pm-usage-columns", w: "full", gap: 20 }, [
                    ui.col({ key: "pm-usage-left", grow: 1, minW: 0, gap: 12 }, [claude]),
                    ui.col({ key: "pm-usage-right", grow: 1, minW: 0, gap: 12 }, hairlined(rest)),
                ]),
            ]);
        } else {
            content = ui.col({ key: "pm-usage-content", w: "full", maxW: PANEL_NARROW_MAX_W, gap: 12 }, [
                staleLine(s),
                ...hairlined([claude].concat(rest).filter(Boolean)),
            ]);
        }
    }
    return ui.col({ key: "pm-usage", w: "full", h: "full", gap: 0 }, [
        usageHeader(v, s, actions),
        hairline(),
        ui.col({ key: "pm-usage-body", scrollY: true, w: "full", grow: 1, minH: 0, px: 12, py: 10, gap: 12 }, [content]),
    ]);
};

// ---------------------------------------------------------------------------------------------
// Session-header button.

view.renderHeaderButton = function (v, state, actions) {
    const s = isObject(state) ? state : {};
    return ui.iconButton({
        key: "pm-header-btn",
        icon: format.headerIcon(s.snapshot),
        label: "Subscriptions",
        variant: "ghost",
        size: "small",
        pressed: s.headerPressed === true,
        help: format.headerHelp(s.snapshot),
        onPress: handler(v, call(actions, "pressHeaderButton")),
    });
};
// ---------------------------------------------------------------------------------------------
// Overlay.

// The full-window overlay root: no fill and no press handler of its own, so clicks on empty
// areas reach the chat; only the pinned quiet card takes pointer events. Null while it is hidden.
view.renderOverlay = function (v, state, actions) {
    const s = isObject(state) ? state : {};
    if (s.cardVisible !== true) {
        return null;
    }
    return ui.box({ key: "pm-overlay", w: "full", h: "full" }, [view.renderQuietCard(v, s, actions)]);
};

// ---------------------------------------------------------------------------------------------
// Quick popover.

const POP_ROW = Object.freeze({ w: "full", h: 26, px: 6, gap: 6, radius: 5, align: "center", hover: "surface-hover", hoverTransition: 0.15 });
const POP_INFO_ROW = Object.freeze({ w: "full", h: 24, px: 6, gap: 6, radius: 5, align: "center" });

function popSection(title, provider) {
    return ui.row({ w: "full", h: 16, px: 6, gap: 5, align: "center" }, [provider ? providerLogo(provider) : null, ui.text(title.toUpperCase(), SECTION)]);
}

// `pct countdown`, with a faint window tag (`5h`, `7d`) when `tagged`.
function popUsage(win, nowMs, policy, tagged) {
    if (!win) {
        return [ui.text("—", METER_TIME)];
    }
    const cd = countdownText(win, nowMs);
    return [
        tagged ? ui.text(format.compactWindowName(win), METER_TIME) : null,
        ui.text(format.formatPercent(format.windowPercent(win), false), { ...METER_PCT, color: format.percentColor(win, policy) }),
        ui.row({ w: 44, justify: "end", align: "center" }, [cd ? ui.text(cd, METER_TIME) : null]),
    ];
}

view.renderPopover = function (v, state, actions) {
    const s = isObject(state) ? state : {};
    const nowMs = nowOf(s);
    const busy = s.busy === true;
    const children = [];
    if (!isObject(s.snapshot)) {
        children.push(placeholder(v, s, actions));
    } else {
        const policy = format.policyOf(s.snapshot);
        const claude = format.claudeAccountsInOrder(s.snapshot);
        if (claude.length > 0) {
            children.push(popSection("Claude", "anthropic"));
            claude.forEach((a, i) => {
                let trailing;
                if (a.pinned) {
                    trailing = micro(v, "pop-unpin-" + a.slug, "Pinned", "text-weak", call(actions, "unpin"), busy);
                } else if (i === 0) {
                    trailing = activeTag("pop-active-" + a.slug);
                } else {
                    trailing = micro(v, "pop-promote-" + a.slug, "Use", "text-weak", call(actions, "promote", a.slug), busy);
                }
                children.push(
                    ui.row({ ...POP_ROW, key: "pop-claude-" + a.slug }, [
                        ring(format.pickHeadlineWindow(a), policy),
                        ui.text(format.displayName(a), { ...NAME, shrink: false }),
                        ui.text(format.windowSummary(a) || (a.error ? "unavailable" : ""), { ...PLAN, grow: 1 }),
                        trailing,
                    ])
                );
            });
        }
        const others = [];
        for (const a of format.accountsFor(s.snapshot, "openai")) {
            const w = format.pickHeadlineWindow(a);
            others.push(ui.row({ ...POP_INFO_ROW, key: "pop-" + a.id }, [ring(w, policy), providerLogo("openai"), ui.text(format.displayName(a), NAME), ui.spacer({ grow: 1 }), ...popUsage(w, nowMs, policy, false)]));
        }
        for (const a of format.accountsFor(s.snapshot, "antigravity")) {
            const groups = format.groupWindows(a);
            if (groups.length === 0) {
                others.push(ui.row({ ...POP_INFO_ROW, key: "pop-" + a.id }, [ring(null, policy), providerLogo("antigravity"), ui.text(format.displayName(a), NAME), ui.spacer({ grow: 1 }), ...popUsage(null, nowMs, policy, false)]));
                continue;
            }
            for (const g of groups) {
                const w = format.pickPeakWindow({ windows: g.windows });
                others.push(ui.row({ ...POP_INFO_ROW, key: "pop-" + a.id + "-" + g.name }, [ring(w, policy), providerLogo("antigravity"), ui.text(format.groupDisplayName(g.name), NAME), ui.spacer({ grow: 1 }), ...popUsage(w, nowMs, policy, true)]));
            }
        }
        if (others.length > 0) {
            if (children.length > 0) {
                children.push(hairline());
            }
            children.push(...others);
        }
        if (children.length === 0) {
            children.push(ui.row({ w: "full", h: 26, px: 6, align: "center" }, [ui.text("No subscription accounts detected yet.", SMALL)]));
        }
    }
    children.push(hairline());
    children.push(
        ui.row({ key: "pop-actions", w: "full", gap: 4, align: "center" }, [
            ui.button({ key: "pop-refresh", text: "Refresh", variant: "ghost", size: "small", loading: s.loading === true, onPress: handler(v, call(actions, "refresh")) }),
            ui.spacer({ grow: 1 }),
            ui.button({
                key: "pop-all",
                text: "All accounts",
                variant: "neutral",
                size: "small",
                help: "Open the full Usage panel",
                helpSide: "top",
                onPress: handler(v, call(actions, "openUsagePanel")),
            }),
            ui.iconButton({ key: "pop-settings", icon: "outline-sliders", label: "Provider Manager settings", variant: "ghost", size: "small", onPress: handler(v, call(actions, "openSettings")) }),
        ])
    );
    return ui.col({ key: "pm-popover", w: "full", gap: 4, pad: 6 }, children);
};

// ---------------------------------------------------------------------------------------------
// Settings.

function choiceRow(v, options, current, onPick, disabled, keyPrefix) {
    return ui.row({ gap: 4, align: "center" }, options.map((o) =>
        ui.button({
            key: keyPrefix + "-" + o.value,
            text: o.label,
            variant: o.value === current ? "primary" : "ghost",
            size: "small",
            pressed: o.value === current,
            disabled,
            onPress: handler(v, () => onPick(o.value)),
        })
    ));
}

function visibilitySwitch(v, checked, actions, name) {
    return ui.switch({ checked: checked !== false, onChange: handler(v, (e) => call(actions, name, !!(e && e.checked))()) });
}

view.renderSettingsPage = function (v, state, actions) {
    const s = isObject(state) ? state : {};
    const busy = s.busy === true;
    const hasSnapshot = isObject(s.snapshot);
    const policy = format.policyOf(s.snapshot);
    const setPolicy = (patch) => {
        if (isObject(actions) && typeof actions.setPolicy === "function") {
            actions.setPolicy(patch);
        }
    };
    const disabled = busy || !hasSnapshot;
    const lists = [];
    if (!hasSnapshot) {
        lists.push(ui.frame({ ...CARD, key: "settings-offline", px: 12, py: 10 }, [
            ui.text("Rotation settings need the opencode-provider-manager server plugin. Add it to \"plugins\" in ~/.config/opencode/opencode.json; OpenCode reloads plugins automatically, or run /reload.", BODY_WRAP),
        ]));
    }
    lists.push(
        ui.settingsList({ key: "policy", title: "Rotation policy" }, [
            ui.settingsRow(
                { id: "auto-rotate", title: "Auto-rotate on limit", description: "Move an exhausted Claude account behind healthy fallbacks" },
                ui.switch({ checked: policy.autoRotate, disabled, onChange: handler(v, (e) => setPolicy({ autoRotate: !!(e && e.checked) })) })
            ),
            ui.settingsRow(
                { id: "auto-return", title: "Auto-return on reset", description: "Promote higher-priority accounts back to #1 when their 5h window resets" },
                ui.switch({ checked: policy.autoReturnOnReset, disabled, onChange: handler(v, (e) => setPolicy({ autoReturnOnReset: !!(e && e.checked) })) })
            ),
            ui.settingsRow(
                { id: "exhaust-threshold", title: "Exhaustion threshold", description: "Usage at which a window counts as exhausted" },
                choiceRow(v, [90, 95, 98, 100].map((n) => ({ value: n, label: n + "%" })), policy.exhaustThresholdPercent, (n) => setPolicy({ exhaustThresholdPercent: n }), disabled, "threshold")
            ),
            ui.settingsRow(
                { id: "poll-interval", title: "Poll interval", description: "How often the server re-checks usage limits" },
                choiceRow(v, [{ value: 60, label: "1m" }, { value: 120, label: "2m" }, { value: 300, label: "5m" }], policy.pollIntervalSeconds, (n) => setPolicy({ pollIntervalSeconds: n }), disabled, "poll")
            ),
        ])
    );
    const order = format.claudePriorityOrder(s.snapshot);
    if (order.length > 0) {
        const accounts = format.claudeAccountsInOrder(s.snapshot);
        lists.push(
            ui.settingsList({ key: "priority", title: "Claude priority order" }, order.map((slug, i) => {
                const a = accounts.find((x) => x.slug === slug);
                const pinned = policy.pinnedClaudeAccount === slug;
                const desc = [a ? format.planLabel(a) : "", a && a.email ? a.email : "", a && typeof a.configDir === "string" ? a.configDir : "", pinned ? "Pinned" : ""].filter(Boolean).join(" · ");
                const up = format.moveSlug(order, slug, -1);
                const down = format.moveSlug(order, slug, 1);
                return ui.settingsRow(
                    { id: "priority-" + slug, title: "#" + (i + 1) + "  " + (a ? format.accountName(a) : slug), description: desc || undefined },
                    ui.row({ gap: 4, align: "center" }, [
                        ui.button({ key: "set-up-" + slug, text: "↑", label: "Move up", variant: "ghost", size: "small", disabled: disabled || up == null, onPress: handler(v, call(actions, "reorder", up)) }),
                        ui.button({ key: "set-down-" + slug, text: "↓", label: "Move down", variant: "ghost", size: "small", disabled: disabled || down == null, onPress: handler(v, call(actions, "reorder", down)) }),
                        pinned
                            ? ui.button({ key: "set-unpin-" + slug, text: "Unpin", variant: "neutral", size: "small", disabled, onPress: handler(v, call(actions, "unpin")) })
                            : ui.button({ key: "set-promote-" + slug, text: "Promote", variant: "neutral", size: "small", disabled, onPress: handler(v, call(actions, "promote", slug)) }),
                    ])
                );
            }))
        );
    }
    lists.push(
        ui.settingsList({ key: "visibility", title: "Rune UI visibility" }, [
            ui.settingsRow(
                { id: "show-right-rail", title: "Quiet floating card (auto on wide)", description: "Float a quiet limits card in the chat's right margin whenever there is room" },
                visibilitySwitch(v, s.showRightRail, actions, "setShowRightRail")
            ),
            ui.settingsRow(
                { id: "float-min-width", title: "Auto-hide width", description: "Hide the quiet card when the chat (window minus any side panel) is narrower than this" },
                choiceRow(
                    v,
                    format.FLOAT_MIN_WIDTHS.map((n) => ({ value: n, label: String(n) })),
                    format.floatMinWidth(s.floatMinWidth),
                    (n) => call(actions, "setFloatMinWidth", n)(),
                    false,
                    "float-min"
                )
            ),
            ui.settingsRow(
                { id: "show-config-dir", title: "Show config paths", description: "Show each account's config folder under its name in the Usage panel" },
                visibilitySwitch(v, s.showConfigDir, actions, "setShowConfigDir")
            ),
        ])
    );
    return ui.col({ key: "pm-settings", w: "full", gap: 24 }, lists);
};

module.exports = view;