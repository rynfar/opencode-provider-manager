// Declarative UI builders for the Provider Manager panel, composer pill menu and settings page.
// Every function is synchronous and pure over (state, actions) so renders stay cheap.
const ui = require("@opencode/ui");
const format = require("./format.js");

const view = {};

// Shared frozen styles.
const TITLE = Object.freeze({ size: 15, weight: "semibold", lineHeight: 20, color: "text-strong" });
const SECTION = Object.freeze({ size: 11, weight: "semibold", lineHeight: 14, tracking: 0.4, color: "text-weak" });
const NAME = Object.freeze({ size: 13, weight: "medium", lineHeight: 18, color: "text-strong", truncate: true, shrink: true, minW: 0 });
const BODY = Object.freeze({ size: 12, weight: "regular", lineHeight: 16, color: "text-base", truncate: true, shrink: true, minW: 0 });
const BODY_WRAP = Object.freeze({ size: 12, weight: "regular", lineHeight: 17, color: "text-base", wrap: true });
const MUTED = Object.freeze({ size: 11, weight: "regular", lineHeight: 14, color: "text-muted", truncate: true, shrink: true, minW: 0 });
const NUM = Object.freeze({ size: 12, weight: "medium", lineHeight: 16, color: "text-strong", tabular: true });
const RANK = Object.freeze({ size: 11, weight: "semibold", lineHeight: 14, color: "text-weak", tabular: true });
const MONO = Object.freeze({ size: 11, weight: "regular", lineHeight: 15, color: "text-base", mono: true, wrap: true });
const CARD = Object.freeze({ w: "full", py: 12, px: 12, gap: 10, radius: 8, fill: "bg-base", border: "border-base", borderWidth: 0.5 });
const CARD_ACTIVE = Object.freeze({ w: "full", py: 12, px: 12, gap: 10, radius: 8, fill: "surface-1", border: "border-strong", borderWidth: 0.5 });
const TRACK = Object.freeze({ w: "full", h: 6, radius: 3, fill: "surface-3", clip: true });
const DIVIDER = Object.freeze({ w: "full", h: 0.5, fill: "border-base" });
const ROW_CENTER = Object.freeze({ w: "full", gap: 6, align: "center" });
const DOT_BOX = Object.freeze({ w: 8, h: 14, center: true });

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

function dot(color) {
    return ui.box(DOT_BOX, [ui.box({ w: 6, h: 6, radius: 3, fill: color })]);
}

function track(win, policy) {
    const frac = Math.max(0, Math.min(1, format.windowFraction(win)));
    return ui.row(TRACK, [ui.box({ h: 6, grow: frac, fill: format.barColorForWindow(win, policy) }), ui.spacer({ grow: 1 - frac })]);
}

function sectionHeader(title, trailing) {
    return ui.row({ w: "full", align: "center", gap: 6, pt: 4 }, [
        ui.text(title.toUpperCase(), SECTION),
        ui.spacer({ grow: 1 }),
        trailing || null,
    ]);
}

// One quota window: label, used %, countdown and a track bar.
function windowRow(win, policy, nowMs) {
    const countdown = format.formatCountdown(win.resetsAt, nowMs);
    const resetText = countdown === "" ? "" : countdown === "Resetting..." ? countdown : "resets in " + countdown;
    const pctColor = win.exhausted ? "status-danger" : format.windowPercent(win) >= policy.warningThresholdPercent ? "status-warning" : "text-strong";
    return ui.col({ key: "win-" + win.id, w: "full", gap: 4 }, [
        ui.row(ROW_CENTER, [
            ui.text(win.label || format.shortWindowLabel(win), BODY),
            ui.spacer({ grow: 1 }),
            resetText ? ui.text(resetText, { size: 11, lineHeight: 14, color: "text-muted", tabular: true }) : null,
            ui.text(format.formatPercent(format.windowPercent(win), typeof win.usedPercentPrecise === "number"), { ...NUM, color: pctColor }),
        ]),
        track(win, policy),
    ]);
}

function errorLine(account) {
    if (!account.error) {
        return null;
    }
    return ui.row(ROW_CENTER, [dot("status-danger"), ui.text(String(account.error), { ...MUTED, color: "status-danger" })]);
}

function windowsBlock(account, policy, nowMs) {
    const wins = format.windowsOf(account);
    if (wins.length === 0) {
        return ui.text(account.error ? "No quota data" : "No usage windows reported yet", MUTED);
    }
    return ui.col({ w: "full", gap: 10 }, wins.map((w) => windowRow(w, policy, nowMs)));
}

function claudeCard(v, account, index, count, order, policy, state, actions) {
    const nowMs = nowOf(state);
    const rank = index;
    const busy = isObject(state) && state.busy === true;
    const plan = format.planLabel(account);
    const subtitle = [plan, account.email].filter((s) => typeof s === "string" && s.length > 0).join(" · ");
    const up = format.moveSlug(order, account.slug, -1);
    const down = format.moveSlug(order, account.slug, 1);
    const badges = [];
    if (rank === 0) {
        badges.push(ui.badge({ text: "Active" }));
    }
    if (account.pinned) {
        badges.push(ui.badge({ text: "Pinned" }));
    }
    if (account.status === "exhausted") {
        badges.push(ui.badge({ text: "Exhausted" }));
    }
    return ui.frame({ ...(rank === 0 ? CARD_ACTIVE : CARD), key: "claude-" + account.slug }, [
        ui.row(ROW_CENTER, [
            ui.text("#" + (rank + 1), RANK),
            dot(statusColor(account.status)),
            ui.text(format.accountName(account), NAME),
            ui.spacer({ grow: 1 }),
            ...badges,
        ]),
        subtitle ? ui.text(subtitle, MUTED) : null,
        errorLine(account),
        windowsBlock(account, policy, nowMs),
        ui.row({ w: "full", gap: 4, align: "center" }, [
            account.pinned
                ? ui.button({ key: "unpin-" + account.slug, text: "Unpin", variant: "neutral", size: "small", disabled: busy, onPress: handler(v, call(actions, "unpin")) })
                : ui.button({
                      key: "promote-" + account.slug,
                      text: "Promote",
                      variant: rank === 0 ? "ghost-muted" : "neutral",
                      size: "small",
                      disabled: busy || rank === 0,
                      onPress: handler(v, call(actions, "promote", account.slug)),
                  }),
            ui.spacer({ grow: 1 }),
            ui.button({ key: "up-" + account.slug, text: "↑", label: "Move up", variant: "ghost", size: "small", disabled: busy || up == null, onPress: handler(v, call(actions, "reorder", up)) }),
            ui.button({ key: "down-" + account.slug, text: "↓", label: "Move down", variant: "ghost", size: "small", disabled: busy || down == null || count < 2, onPress: handler(v, call(actions, "reorder", down)) }),
        ]),
    ]);
}

function statusColor(status) {
    if (status === "exhausted") {
        return "status-danger";
    }
    if (status === "warning") {
        return "status-warning";
    }
    if (status === "healthy") {
        return "status-success";
    }
    return "icon-weak";
}

function rotationStrip(v, policy, actions) {
    return ui.row({ w: "full", gap: 8, align: "center", px: 2 }, [
        ui.text("Auto-rotate: " + (policy.autoRotate ? "On" : "Off"), MUTED),
        ui.text("·", MUTED),
        ui.text("Auto-return: " + (policy.autoReturnOnReset ? "On" : "Off"), MUTED),
        ui.spacer({ grow: 1 }),
        ui.button({ key: "open-settings", text: "Settings", icon: "outline-sliders", variant: "ghost", size: "small", onPress: handler(v, call(actions, "openSettings")) }),
    ]);
}

function anthropicSection(v, state, actions) {
    const snapshot = state.snapshot;
    const accounts = format.claudeAccountsInOrder(snapshot);
    if (accounts.length === 0) {
        return null;
    }
    const policy = format.policyOf(snapshot);
    const order = accounts.map((a) => a.slug);
    return ui.col({ key: "sec-anthropic", w: "full", gap: 8 }, [
        sectionHeader(format.providerDisplayName("anthropic")),
        ...accounts.map((a, i) => claudeCard(v, a, i, accounts.length, order, policy, state, actions)),
        rotationStrip(v, policy, actions),
    ]);
}

function simpleCard(account, policy, nowMs, extraBadges) {
    const plan = format.planLabel(account);
    const subtitle = [plan, account.email].filter((s) => typeof s === "string" && s.length > 0).join(" · ");
    return ui.frame({ ...CARD, key: "acct-" + account.id }, [
        ui.row(ROW_CENTER, [
            dot(statusColor(account.status)),
            ui.text(account.label || format.accountName(account), NAME),
            ui.spacer({ grow: 1 }),
            ...(extraBadges || []),
        ]),
        subtitle ? ui.text(subtitle, MUTED) : null,
        errorLine(account),
        windowsBlock(account, policy, nowMs),
    ]);
}

function openaiSection(state) {
    const accounts = format.accountsFor(state.snapshot, "openai");
    if (accounts.length === 0) {
        return null;
    }
    const policy = format.policyOf(state.snapshot);
    const nowMs = nowOf(state);
    return ui.col({ key: "sec-openai", w: "full", gap: 8 }, [
        sectionHeader(format.providerDisplayName("openai")),
        ...accounts.map((a) => {
            const credits = isObject(a.resetCredits) ? a.resetCredits.availableCount : 0;
            const badges = typeof credits === "number" && credits > 0 ? [ui.badge({ text: credits + (credits === 1 ? " reset credit" : " reset credits") })] : [];
            return simpleCard(a, policy, nowMs, badges);
        }),
    ]);
}

function antigravitySection(state) {
    const accounts = format.accountsFor(state.snapshot, "antigravity");
    if (accounts.length === 0) {
        return null;
    }
    const policy = format.policyOf(state.snapshot);
    const nowMs = nowOf(state);
    return ui.col({ key: "sec-antigravity", w: "full", gap: 8 }, [
        sectionHeader(format.providerDisplayName("antigravity")),
        ...accounts.map((a) => {
            const groups = format.groupWindows(a);
            const children = [
                ui.row(ROW_CENTER, [dot(statusColor(a.status)), ui.text(a.label || format.accountName(a), NAME), ui.spacer({ grow: 1 }), a.plan ? ui.badge({ text: a.plan }) : null]),
                errorLine(a),
            ];
            if (groups.length === 0) {
                children.push(ui.text("No usage windows reported yet", MUTED));
            }
            groups.forEach((g, i) => {
                if (i > 0) {
                    children.push(ui.box(DIVIDER));
                }
                children.push(
                    ui.col({ key: "group-" + g.name, w: "full", gap: 8 }, [
                        ui.text(g.name, { size: 12, weight: "medium", lineHeight: 16, color: "text-chrome" }),
                        ...g.windows.map((w) => windowRow(w, policy, nowMs)),
                    ])
                );
            });
            return ui.frame({ ...CARD, key: "acct-" + a.id }, children);
        }),
    ]);
}

function eventsSection(state) {
    const events = isObject(state.snapshot) && Array.isArray(state.snapshot.recentEvents) ? state.snapshot.recentEvents.filter(isObject).slice(0, 6) : [];
    if (events.length === 0) {
        return null;
    }
    const nowMs = nowOf(state);
    return ui.col({ key: "sec-events", w: "full", gap: 8 }, [
        sectionHeader("Recent lifecycle"),
        ui.frame({ ...CARD, gap: 8 }, events.map((e, i) =>
            ui.row({ key: "evt-" + (e.id || i), w: "full", gap: 6, align: "start" }, [
                dot(format.eventColor(e.kind)),
                ui.col({ grow: 1, shrink: true, minW: 0, gap: 1 }, [
                    ui.text(String(e.summary || format.EVENT_LABELS[e.kind] || e.kind), { ...BODY_WRAP, size: 12 }),
                    ui.text((format.EVENT_LABELS[e.kind] || String(e.kind)) + " · " + format.formatRelativeTime(e.timestamp, nowMs), MUTED),
                ]),
            ])
        )),
    ]);
}

function unreachableNotice(v, state, actions) {
    const detail = isObject(state) && typeof state.error === "string" && state.error.length > 0 ? state.error : "The provider-manager server plugin did not answer.";
    return ui.frame({ ...CARD, key: "unreachable", gap: 8 }, [
        ui.row(ROW_CENTER, [dot("status-warning"), ui.text("Server plugin not loaded", NAME)]),
        ui.text(detail, { ...BODY_WRAP, color: "text-weak" }),
        ui.text("Register it in ~/.config/opencode/opencode.json, then restart the OpenCode server:", BODY_WRAP),
        ui.frame({ w: "full", px: 8, py: 6, radius: 6, fill: "surface-2" }, [ui.text('"plugin": ["opencode-provider-manager"]', MONO)]),
        ui.row({ w: "full", gap: 6 }, [
            ui.spacer({ grow: 1 }),
            ui.button({ key: "retry", text: "Retry", variant: "neutral", size: "small", loading: state.loading === true, onPress: handler(v, call(actions, "refresh")) }),
        ]),
    ]);
}

function header(v, state, actions) {
    const snapshot = state.snapshot;
    const checked = isObject(snapshot) ? format.formatRelativeTime(state.lastCheckedAt || snapshot.updatedAt, nowOf(state)) : "";
    return ui.row({ key: "header", w: "full", gap: 8, align: "center" }, [
        ui.col({ grow: 1, shrink: true, minW: 0, gap: 1 }, [
            ui.text("Subscriptions", TITLE),
            checked ? ui.text("Checked " + checked, MUTED) : null,
        ]),
        ui.button({ key: "refresh", text: "Refresh", icon: "outline-rotate-clockwise", variant: "neutral", size: "small", loading: state.loading === true, disabled: state.loading === true, onPress: handler(v, call(actions, "refresh")) }),
    ]);
}

view.renderPanel = function (v, state, actions) {
    const s = isObject(state) ? state : {};
    const children = [header(v, s, actions)];
    if (!isObject(s.snapshot)) {
        if (s.loading === true && !s.error) {
            children.push(ui.row({ key: "loading", w: "full", minH: 120, center: true }, [ui.loader({})]));
        } else {
            children.push(unreachableNotice(v, s, actions));
        }
    } else {
        if (s.error) {
            children.push(ui.row({ key: "stale", w: "full", gap: 6, align: "center" }, [dot("status-warning"), ui.text("Showing last snapshot — " + s.error, MUTED)]));
        }
        const sections = [anthropicSection(v, s, actions), openaiSection(s), antigravitySection(s), eventsSection(s)].filter(Boolean);
        if (sections.length === 0) {
            children.push(ui.frame({ ...CARD, key: "empty" }, [ui.text("No subscription accounts detected yet.", BODY_WRAP)]));
        }
        children.push(...sections);
    }
    return ui.col({ key: "pm-panel", w: "full", gap: 14, px: 12, py: 12, scrollY: true }, children);
};

function menuWindowLine(account, nowMs) {
    const w = format.pickHeadlineWindow(account);
    if (!w) {
        return account.error ? "unavailable" : "—";
    }
    const cd = format.formatCountdown(w.resetsAt, nowMs);
    return format.shortWindowLabel(w) + " " + format.formatPercent(format.windowPercent(w), false) + (cd ? " · " + cd : "");
}

view.renderComposerMenu = function (v, state, actions) {
    const s = isObject(state) ? state : {};
    const nowMs = nowOf(s);
    const busy = s.busy === true;
    const children = [];
    if (!isObject(s.snapshot)) {
        children.push(ui.text(s.error ? "Provider Manager unavailable" : "Loading subscriptions…", { ...BODY, color: "text-weak" }));
    } else {
        const claude = format.claudeAccountsInOrder(s.snapshot);
        if (claude.length > 0) {
            children.push(ui.text("CLAUDE", SECTION));
            claude.forEach((a, i) => {
                children.push(
                    ui.row({ key: "menu-claude-" + a.slug, w: "full", gap: 6, align: "center", h: 28 }, [
                        dot(statusColor(a.status)),
                        ui.text(format.accountName(a), { ...NAME, size: 12 }),
                        ui.text(menuWindowLine(a, nowMs), MUTED),
                        ui.spacer({ grow: 1 }),
                        i === 0
                            ? ui.badge({ text: a.pinned ? "Pinned" : "Active" })
                            : ui.button({ key: "menu-promote-" + a.slug, text: "Use", variant: "ghost", size: "small", disabled: busy, onPress: handler(v, call(actions, "promote", a.slug)) }),
                    ])
                );
            });
        }
        for (const provider of ["openai", "antigravity"]) {
            const accounts = format.accountsFor(s.snapshot, provider);
            if (accounts.length === 0) {
                continue;
            }
            children.push(ui.box(DIVIDER));
            children.push(ui.text(format.providerDisplayName(provider).toUpperCase(), SECTION));
            for (const a of accounts) {
                children.push(
                    ui.row({ key: "menu-" + a.id, w: "full", gap: 6, align: "center", h: 24 }, [
                        dot(statusColor(a.status)),
                        ui.text(a.label || format.accountName(a), { ...BODY, color: "text-strong" }),
                        ui.spacer({ grow: 1 }),
                        ui.text(menuWindowLine(a, nowMs), { ...MUTED, shrink: false }),
                    ])
                );
            }
        }
    }
    children.push(ui.box(DIVIDER));
    children.push(
        ui.row({ key: "menu-actions", w: "full", gap: 4 }, [
            ui.button({ key: "menu-refresh", text: "Refresh now", variant: "ghost", size: "small", loading: s.loading === true, onPress: handler(v, call(actions, "refresh")) }),
            ui.spacer({ grow: 1 }),
            ui.button({ key: "menu-open", text: "Open panel", variant: "neutral", size: "small", onPress: handler(v, call(actions, "openPanel")) }),
        ])
    );
    return ui.col({ key: "pm-menu", w: 300, gap: 6, pad: 8 }, children);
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
        lists.push(ui.frame({ ...CARD, key: "settings-offline" }, [
            ui.text("Rotation settings need the opencode-provider-manager server plugin. Register it in ~/.config/opencode/opencode.json under \"plugin\".", BODY_WRAP),
        ]));
    }
    lists.push(
        ui.settingsList({ key: "policy", title: "Rotation policy" }, [
            ui.settingsRow(
                { id: "auto-rotate", title: "Auto-rotate on limit", description: "Move an exhausted Claude account behind healthy fallbacks" },
                ui.switch({ checked: policy.autoRotate, disabled, onChange: handler(v, (e) => setPolicy({ autoRotate: !!(e && e.checked) })) })
            ),
            ui.settingsRow(
                { id: "auto-return", title: "Auto-return on reset", description: "Automatically promote higher-priority accounts like Centeva back to #1 when their 5h window resets" },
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
                const desc = [a ? format.planLabel(a) : "", a && a.email ? a.email : "", pinned ? "Pinned" : ""].filter(Boolean).join(" · ");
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
        ])
    );
    return ui.col({ key: "pm-settings", w: "full", gap: 24 }, lists);
};

module.exports = view;