// Declarative UI builders for the Provider Manager panel, composer pill menu and settings page.
// Every function is synchronous and pure over (state, actions) so renders stay cheap.
const ui = require("@opencode/ui");
const format = require("./format.js");

const view = {};

// Shared frozen styles.
const TITLE = Object.freeze({ size: 13, weight: "semibold", lineHeight: 16, tracking: -0.04, color: "text-strong" });
const STAMP = Object.freeze({ size: 11, weight: "regular", lineHeight: 14, color: "text-faint", tabular: true });
const SECTION = Object.freeze({ size: 10.5, weight: "medium", lineHeight: 14, tracking: 0.5, color: "text-faint" });
const SECTION_META = Object.freeze({ size: 10.5, weight: "regular", lineHeight: 14, color: "text-faint" });
const NAME = Object.freeze({ size: 12.5, weight: "medium", lineHeight: 16, color: "text-strong", truncate: true, shrink: true, minW: 0 });
const PLAN = Object.freeze({ size: 11, weight: "regular", lineHeight: 14, color: "text-faint", truncate: true, shrink: true, minW: 0 });
const SMALL = Object.freeze({ size: 11, weight: "regular", lineHeight: 14, color: "text-weak", truncate: true, shrink: true, minW: 0 });
const SMALL_WRAP = Object.freeze({ size: 11, weight: "regular", lineHeight: 15, color: "text-weak", wrap: true });
const BODY_WRAP = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, color: "text-base", wrap: true });
const MONO = Object.freeze({ size: 10.5, weight: "regular", lineHeight: 14, color: "text-base", mono: true, wrap: true });
const METER_LABEL = Object.freeze({ size: 11, weight: "regular", lineHeight: 14, color: "text-muted", truncate: true, shrink: true, minW: 0 });
const METER_PCT = Object.freeze({ size: 11, weight: "medium", lineHeight: 14, tabular: true });
const METER_TIME = Object.freeze({ size: 11, weight: "regular", lineHeight: 14, color: "text-faint", tabular: true });
const MICRO = Object.freeze({ size: 11, weight: "medium", lineHeight: 14 });
const CARD = Object.freeze({ w: "full", radius: 8, fill: "bg-base", border: "border-base", borderWidth: 0.5, clip: true, gap: 0 });
const HAIRLINE = Object.freeze({ w: "full", h: 0.5, fill: "border-weak" });
const RING = Object.freeze({ size: 13, strokeWidth: 1.7, track: "surface-4" });
const METER_INDENT = 19;
const CONFIG_DIR = Object.freeze({ size: 10, lineHeight: 13, color: "text-faint", mono: true, truncate: true, selectable: true, shrink: true, minW: 0 });
const PROVIDER_ICON = Object.freeze({ size: 12, color: "icon-weak" });
const NARROW_MAX_W = 320;
const WIDE_MIN_W = 580;
const COLUMN_W = 320;
const COLUMN_GAP = 10;
const PANEL_PAD = 10;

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

function ring(win, policy) {
    const pct = win ? Math.round(format.windowPercent(win)) : 0;
    return ui.progressCircle({ ...RING, percentage: pct, progress: ringColor(win, policy) });
}

// A compact pressable text control in Rune's mode-button style.
function micro(v, key, text, color, onPress, disabled, square) {
    const props = {
        key,
        role: "button",
        h: 18,
        radius: 4,
        align: "center",
        hover: "surface-hover",
        hoverTransition: 0.15,
    };
    if (square) {
        props.w = 18;
        props.center = true;
    } else {
        props.px = 5;
    }
    if (disabled) {
        props.opacity = 0.25;
    } else {
        props.onPress = handler(v, onPress);
    }
    return ui.row(props, [ui.text(text, { ...MICRO, color })]);
}

function hairlined(nodes) {
    const out = [];
    nodes.forEach((n, i) => {
        if (i > 0) {
            out.push(ui.box(HAIRLINE));
        }
        out.push(n);
    });
    return out;
}

function card(key, rows) {
    return ui.frame({ ...CARD, key }, hairlined(rows));
}

function providerLogo(provider) {
    return ui.icon(format.providerIcon(provider), PROVIDER_ICON);
}

function section(key, title, trailing, body, provider) {
    return ui.col({ key, w: "full", gap: 5 }, [
        ui.row({ w: "full", h: 14, align: "center", gap: 5, px: 2 }, [
            provider ? providerLogo(provider) : null,
            ui.text(title.toUpperCase(), SECTION),
            ui.spacer({ grow: 1 }),
            trailing || null,
        ]),
        body,
    ]);
}

function countdownText(win, nowMs) {
    const cd = format.formatCountdown(win.resetsAt, nowMs);
    return cd === "Resetting..." ? "now" : cd;
}

// One single-line meter: label · bar · percentage · countdown.
function meterRow(win, policy, nowMs) {
    const frac = Math.max(0, Math.min(1, format.windowFraction(win)));
    const cd = countdownText(win, nowMs);
    return ui.row({ key: "win-" + win.id, w: "full", h: 14, gap: 6, align: "center", pl: METER_INDENT }, [
        ui.row({ w: 34, align: "center" }, [ui.text(format.compactWindowName(win), METER_LABEL)]),
        ui.row({ grow: 1, h: 4, radius: 2, fill: "surface-3", clip: true }, [
            ui.box({ h: 4, grow: frac, radius: 2, fill: format.barColorForWindow(win, policy) }),
            ui.spacer({ grow: 1 - frac }),
        ]),
        ui.row({ w: 30, justify: "end", align: "center" }, [
            ui.text(format.formatPercent(format.windowPercent(win), false), { ...METER_PCT, color: format.percentColor(win, policy) }),
        ]),
        ui.row({ w: 42, justify: "end", align: "center" }, [cd ? ui.text(cd, METER_TIME) : null]),
    ]);
}

function meters(windows, account, policy, nowMs) {
    if (windows.length === 0) {
        return [ui.row({ w: "full", h: 16, align: "center", pl: METER_INDENT }, [ui.text(account && account.error ? "No quota data" : "No usage reported yet", { ...SMALL, color: "text-faint" })])];
    }
    return windows.map((w) => meterRow(w, policy, nowMs));
}

// The config folder an account reads from, as a tiny muted mono line under its header.
function configDirLine(account, state) {
    if (!isObject(account) || !isObject(state) || state.showConfigDir === false) {
        return null;
    }
    const short = format.shortConfigDir(account.configDir);
    if (short.length === 0) {
        return null;
    }
    return ui.row({ key: "cfg-" + String(account.id || account.slug || ""), w: "full", h: 13, align: "center", pl: METER_INDENT }, [ui.text(short, CONFIG_DIR)]);
}

function errorLine(account) {
    if (!isObject(account) || !account.error) {
        return null;
    }
    return ui.row({ w: "full", h: 16, align: "center", pl: METER_INDENT }, [ui.text(String(account.error), { ...SMALL, color: "status-danger" })]);
}

// The compact header line of an account (or Antigravity group) block.
function headLine(headline, policy, name, plan, trailing) {
    return ui.row({ w: "full", h: 18, gap: 6, align: "center" }, [
        ring(headline, policy),
        ui.text(name, NAME),
        plan ? ui.text(plan, PLAN) : null,
        ui.spacer({ grow: 1 }),
        ...(trailing || []),
    ]);
}

function block(key, children, active) {
    const props = { key, w: "full", px: 9, py: 6, gap: 3 };
    if (active) {
        props.fill = "surface-1";
    }
    return ui.col(props, children);
}

function claudeRow(v, account, rank, count, order, policy, state, actions) {
    const nowMs = nowOf(state);
    const busy = isObject(state) && state.busy === true;
    const slug = account.slug;
    const controls = [];
    if (account.pinned) {
        controls.push(micro(v, "unpin-" + slug, "Pinned", "text-weak", call(actions, "unpin"), busy));
    } else if (rank === 0) {
        controls.push(ui.row({ key: "active-" + slug, h: 18, px: 5, align: "center" }, [ui.text("Active", { ...MICRO, color: "status-success" })]));
    } else {
        controls.push(micro(v, "promote-" + slug, "Use", "text-weak", call(actions, "promote", slug), busy));
    }
    if (count > 1) {
        const up = format.moveSlug(order, slug, -1);
        const down = format.moveSlug(order, slug, 1);
        controls.push(micro(v, "up-" + slug, "↑", "text-weak", call(actions, "reorder", up), busy || up == null, true));
        controls.push(micro(v, "down-" + slug, "↓", "text-weak", call(actions, "reorder", down), busy || down == null, true));
    }
    return block(
        "claude-" + slug,
        [
            headLine(format.pickHeadlineWindow(account), policy, format.displayName(account), format.planLabel(account), controls),
            configDirLine(account, state),
            errorLine(account),
            ...meters(format.visibleWindows(account), account, policy, nowMs),
        ],
        rank === 0
    );
}

function anthropicSection(v, state, actions) {
    const snapshot = state.snapshot;
    const accounts = format.claudeAccountsInOrder(snapshot);
    if (accounts.length === 0) {
        return null;
    }
    const policy = format.policyOf(snapshot);
    const order = accounts.map((a) => a.slug);
    return section(
        "sec-anthropic",
        "Claude",
        ui.text(format.policyTag(policy), SECTION_META),
        card("card-anthropic", accounts.map((a, i) => claudeRow(v, a, i, accounts.length, order, policy, state, actions))),
        "anthropic"
    );
}

function openaiSection(state) {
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
    const trailing = credits > 0 ? ui.text(credits + (credits === 1 ? " reset credit" : " reset credits"), { ...SECTION_META, color: "text-muted" }) : null;
    return section(
        "sec-openai",
        "OpenAI",
        trailing,
        card(
            "card-openai",
            accounts.map((a) =>
                block("acct-" + a.id, [
                    headLine(format.pickHeadlineWindow(a), policy, format.displayName(a), format.planLabel(a), null),
                    configDirLine(a, state),
                    errorLine(a),
                    ...meters(format.visibleWindows(a), a, policy, nowMs),
                ])
            )
        ),
        "openai"
    );
}

function antigravitySection(state) {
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
        if (groups.length === 0) {
            rows.push(block("acct-" + a.id, [headLine(null, policy, format.displayName(a), format.planLabel(a), null), configDirLine(a, state), errorLine(a), ...meters([], a, policy, nowMs)]));
            continue;
        }
        groups.forEach((g, i) => {
            const pseudo = { windows: g.windows };
            rows.push(
                block("group-" + a.id + "-" + g.name, [
                    headLine(format.pickHeadlineWindow(pseudo), policy, prefix + format.groupDisplayName(g.name), i === 0 ? format.planLabel(a) : "", null),
                    i === 0 ? configDirLine(a, state) : null,
                    i === 0 ? errorLine(a) : null,
                    ...meters(format.visibleWindows(pseudo), a, policy, nowMs),
                ])
            );
        });
    }
    return section("sec-antigravity", "Antigravity", null, card("card-antigravity", rows), "antigravity");
}

function eventsSection(state) {
    const events = isObject(state.snapshot) && Array.isArray(state.snapshot.recentEvents) ? state.snapshot.recentEvents.filter(isObject).slice(0, 4) : [];
    if (events.length === 0) {
        return null;
    }
    const nowMs = nowOf(state);
    return section(
        "sec-events",
        "Recent",
        null,
        ui.frame({ ...CARD, key: "card-events", px: 9, py: 5, gap: 2 }, events.map((e, i) =>
            ui.row({ key: "evt-" + (e.id || i), w: "full", h: 16, gap: 4, align: "center" }, [
                dot(format.eventColor(e.kind), 5),
                ui.text(String(e.summary || format.EVENT_LABELS[e.kind] || e.kind), { ...SMALL, grow: 1 }),
                ui.text(format.formatRelativeTime(e.timestamp, nowMs), { ...SECTION_META, tabular: true }),
            ])
        ))
    );
}

function unreachableNotice(v, state, actions) {
    const detail = isObject(state) && typeof state.error === "string" && state.error.length > 0 ? state.error : "The provider-manager server plugin did not answer.";
    return ui.frame({ ...CARD, key: "unreachable", px: 10, py: 8, gap: 6 }, [
        ui.row({ w: "full", h: 18, gap: 4, align: "center" }, [dot("status-warning", 6), ui.text("Server plugin not loaded", { ...NAME, size: 12 })]),
        ui.text(detail, SMALL_WRAP),
        ui.text("Add it to \"plugins\" in ~/.config/opencode/opencode.json. OpenCode reloads plugins automatically, or run /reload.", { ...SMALL_WRAP, color: "text-base" }),
        ui.frame({ w: "full", px: 8, py: 5, radius: 5, fill: "surface-2" }, [ui.text('"plugins": ["opencode-provider-manager"]', MONO)]),
        ui.row({ w: "full", gap: 6 }, [
            ui.spacer({ grow: 1 }),
            ui.button({ key: "retry", text: "Retry", variant: "neutral", size: "small", loading: state.loading === true, onPress: handler(v, call(actions, "refresh")) }),
        ]),
    ]);
}

function header(v, state, actions) {
    const snapshot = state.snapshot;
    const checked = isObject(snapshot) ? format.formatRelativeTime(state.lastCheckedAt || snapshot.updatedAt, nowOf(state)) : "";
    return ui.row({ key: "header", w: "full", h: 24, gap: 6, align: "center" }, [
        ui.text("Subscriptions", TITLE),
        checked ? ui.text(checked, STAMP) : null,
        ui.spacer({ grow: 1 }),
        ui.iconButton({
            key: "refresh",
            icon: "outline-rotate-clockwise",
            label: "Refresh limits",
            variant: "ghost",
            size: "small",
            disabled: state.loading === true,
            onPress: handler(v, call(actions, "refresh")),
        }),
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

// Two columns once the pane is wide enough, sized so neither ever stretches past COLUMN_W.
function panelLayout(state) {
    const width = isObject(state) && typeof state.width === "number" && isFinite(state.width) ? state.width : 0;
    if (width < WIDE_MIN_W) {
        return { wide: false, colW: NARROW_MAX_W };
    }
    return { wide: true, colW: Math.min(COLUMN_W, Math.floor((width - PANEL_PAD * 2 - COLUMN_GAP) / 2)) };
}

view.renderPanel = function (v, state, actions) {
    const s = isObject(state) ? state : {};
    const layout = panelLayout(s);
    const wide = layout.wide;
    const colW = layout.colW;
    const children = [header(v, s, actions)];
    if (!isObject(s.snapshot)) {
        if (s.loading === true && !s.error) {
            children.push(ui.row({ key: "loading", w: "full", minH: 80, center: true }, [ui.loader({})]));
        } else {
            children.push(unreachableNotice(v, s, actions));
        }
    } else {
        if (s.error) {
            children.push(ui.row({ key: "stale", w: "full", h: 16, gap: 4, align: "center" }, [dot("status-warning", 5), ui.text("Showing last snapshot — " + s.error, SMALL)]));
        }
        const left = [anthropicSection(v, s, actions)].filter(Boolean);
        const right = [openaiSection(s), antigravitySection(s), eventsSection(s)].filter(Boolean);
        if (left.length + right.length === 0) {
            children.push(ui.frame({ ...CARD, key: "empty", px: 10, py: 8 }, [ui.text("No subscription accounts detected yet.", BODY_WRAP)]));
        } else if (wide && left.length > 0 && right.length > 0) {
            children.push(
                ui.row({ key: "pm-columns", w: "full", gap: COLUMN_GAP, align: "start" }, [
                    ui.col({ key: "pm-col-left", w: colW, gap: 10 }, left),
                    ui.col({ key: "pm-col-right", w: colW, gap: 10 }, right),
                ])
            );
        } else {
            children.push(...left, ...right);
        }
    }
    return ui.col({ key: "pm-panel", w: "full", px: PANEL_PAD, py: PANEL_PAD, scrollY: true }, [
        ui.col({ key: "pm-body", w: "full", maxW: wide ? colW * 2 + COLUMN_GAP : NARROW_MAX_W, gap: 10 }, children),
    ]);
};

const MENU_ROW = Object.freeze({ w: "full", h: 26, px: 6, gap: 6, radius: 5, align: "center", hover: "surface-hover", hoverTransition: 0.15 });
const MENU_INFO_ROW = Object.freeze({ w: "full", h: 24, px: 6, gap: 6, radius: 5, align: "center" });
const MENU_SECTION = Object.freeze({ ...SECTION, size: 10 });

function menuSection(title, provider) {
    return ui.row({ w: "full", h: 16, px: 6, gap: 5, align: "center" }, [provider ? providerLogo(provider) : null, ui.text(title.toUpperCase(), MENU_SECTION)]);
}

function menuUsage(win, nowMs, policy) {
    if (!win) {
        return [ui.text("—", METER_TIME)];
    }
    const cd = countdownText(win, nowMs);
    return [
        ui.text(format.formatPercent(format.windowPercent(win), false), { ...METER_PCT, color: format.percentColor(win, policy) }),
        ui.row({ w: 44, justify: "end", align: "center" }, [cd ? ui.text(cd, METER_TIME) : null]),
    ];
}

view.renderComposerMenu = function (v, state, actions) {
    const s = isObject(state) ? state : {};
    const nowMs = nowOf(s);
    const busy = s.busy === true;
    const children = [];
    if (!isObject(s.snapshot)) {
        children.push(ui.row({ w: "full", h: 26, px: 6, align: "center" }, [ui.text(s.error ? "Provider Manager unavailable" : "Loading subscriptions…", SMALL)]));
    } else {
        const policy = format.policyOf(s.snapshot);
        const claude = format.claudeAccountsInOrder(s.snapshot);
        if (claude.length > 0) {
            children.push(menuSection("Claude", "anthropic"));
            claude.forEach((a, i) => {
                let trailing;
                if (a.pinned) {
                    trailing = micro(v, "menu-unpin-" + a.slug, "Pinned", "text-weak", call(actions, "unpin"), busy);
                } else if (i === 0) {
                    trailing = ui.text("Active", { ...MICRO, color: "status-success" });
                } else {
                    trailing = micro(v, "menu-promote-" + a.slug, "Use", "text-weak", call(actions, "promote", a.slug), busy);
                }
                children.push(
                    ui.row({ ...MENU_ROW, key: "menu-claude-" + a.slug }, [
                        ring(format.pickHeadlineWindow(a), policy),
                        ui.text(format.displayName(a), { ...NAME, size: 12, shrink: false }),
                        ui.text(format.windowSummary(a) || (a.error ? "unavailable" : ""), { ...PLAN, grow: 1 }),
                        trailing,
                    ])
                );
            });
        }
        const others = [];
        for (const a of format.accountsFor(s.snapshot, "openai")) {
            const w = format.pickHeadlineWindow(a);
            others.push(ui.row({ ...MENU_INFO_ROW, key: "menu-" + a.id }, [ring(w, policy), providerLogo("openai"), ui.text(format.displayName(a), { ...NAME, size: 12 }), ui.spacer({ grow: 1 }), ...menuUsage(w, nowMs, policy)]));
        }
        for (const a of format.accountsFor(s.snapshot, "antigravity")) {
            const groups = format.groupWindows(a);
            if (groups.length === 0) {
                others.push(ui.row({ ...MENU_INFO_ROW, key: "menu-" + a.id }, [ring(null, policy), providerLogo("antigravity"), ui.text(format.displayName(a), { ...NAME, size: 12 }), ui.spacer({ grow: 1 }), ...menuUsage(null, nowMs, policy)]));
                continue;
            }
            for (const g of groups) {
                const w = format.pickHeadlineWindow({ windows: g.windows });
                others.push(ui.row({ ...MENU_INFO_ROW, key: "menu-" + a.id + "-" + g.name }, [ring(w, policy), providerLogo("antigravity"), ui.text(format.groupDisplayName(g.name), { ...NAME, size: 12 }), ui.spacer({ grow: 1 }), ...menuUsage(w, nowMs, policy)]));
            }
        }
        if (others.length > 0) {
            if (children.length > 0) {
                children.push(ui.box(HAIRLINE));
            }
            children.push(...others);
        }
    }
    children.push(ui.box(HAIRLINE));
    children.push(
        ui.row({ key: "menu-actions", w: "full", gap: 4, align: "center" }, [
            ui.button({ key: "menu-refresh", text: "Refresh", variant: "ghost", size: "small", loading: s.loading === true, onPress: handler(v, call(actions, "refresh")) }),
            ui.spacer({ grow: 1 }),
            ui.button({ key: "menu-open", text: "Open panel", variant: "neutral", size: "small", onPress: handler(v, call(actions, "openPanel")) }),
        ])
    );
    return ui.col({ key: "pm-menu", w: 268, gap: 4, pad: 6 }, children);
};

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
                { id: "show-titlebar", title: "Titlebar status", description: "Show the active account and usage in the titlebar" },
                ui.switch({ checked: s.showTitlebar !== false, onChange: handler(v, (e) => call(actions, "setShowTitlebar", !!(e && e.checked))()) })
            ),
            ui.settingsRow(
                { id: "show-composer-pill", title: "Composer pill", description: "Show the active subscription above the composer" },
                ui.switch({ checked: s.showComposerPill !== false, onChange: handler(v, (e) => call(actions, "setShowComposerPill", !!(e && e.checked))()) })
            ),
            ui.settingsRow(
                { id: "show-config-dir", title: "Show config paths", description: "Show each account's config folder under its name in the panel" },
                ui.switch({ checked: s.showConfigDir !== false, onChange: handler(v, (e) => call(actions, "setShowConfigDir", !!(e && e.checked))()) })
            ),
        ])
    );
    return ui.col({ key: "pm-settings", w: "full", gap: 24 }, lists);
};

module.exports = view;