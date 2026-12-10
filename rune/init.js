// Provider Manager window half: live subscription limits, reset countdowns and Claude account
// rotation, backed by the `provider-manager` server plugin RPC.
const plugin = require("@opencode/plugin");
const format = require("./format.js");

let _view = null;
function getView() {
    return _view || (_view = require("./view.js"));
}

const RPC_ID = "provider-manager";
const TICK_SECONDS = 30;
const POPOVER_ID = "quick";
const PANEL_ID = "usage";
const HEADER_ANCHOR = "pm-header-btn";

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Layout = ctx.GetService("Layout");
    const Popover = ctx.GetService("Popover");
    const Toast = ctx.GetService("Toast");
    const Store = ctx.GetService("Store");
    const I18n = ctx.GetService("I18n");
    const System = ctx.GetService("System");
    const Sessions = ctx.GetService("Sessions");

    const showRightRail = Store.Value("show-right-rail", true);
    const showConfigDir = Store.Value("show-config-dir", true);
    const floatMinWidthStore = Store.Value("float-min-width", format.DEFAULT_FLOAT_MIN_WIDTH);

    const changed = ctx.CreateSignal();
    const state = {
        snapshot: null,
        loading: false,
        busy: false,
        error: null,
        nowMs: now(),
        lastCheckedAt: null,
        connected: true,
    };
    let disposed = false;
    let tickHandle = null;
    let lastFetchMs = 0;
    let seenEvents = {};
    let seededEvents = false;
    // `null` follows the window width; "open" / "closed" is the user's explicit choice.
    let floatOverride = null;
    // The window size the silent `window.right` probe last saw.
    let lastWindowWidth = 0;
    let lastWindowHeight = 0;
    let lastProbeKey = "";
    // Whether the session-header button opened the quick popover.
    let popoverFromHeader = false;

    function now() {
        if (System && typeof System.Now === "function") {
            const t = System.Now();
            if (typeof t === "number") {
                return t;
            }
        }
        return Date.now();
    }

    function redraw() {
        if (!disposed) {
            state.nowMs = now();
            changed.Fire();
        }
    }

    ctx.BindHotState(
        () => ({
            snapshot: state.snapshot,
            lastCheckedAt: state.lastCheckedAt,
            seen: Object.keys(seenEvents),
            floatOverride,
        }),
        (saved) => {
            if (saved === null || typeof saved !== "object") {
                return;
            }
            if (isSnapshot(saved.snapshot)) {
                state.snapshot = saved.snapshot;
            }
            if (typeof saved.lastCheckedAt === "string") {
                state.lastCheckedAt = saved.lastCheckedAt;
            }
            const override = saved.floatOverride !== undefined ? saved.floatOverride : saved.railOverride;
            if (override === "open" || override === "closed" || override === null) {
                floatOverride = override;
            }
            if (Array.isArray(saved.seen)) {
                seenEvents = {};
                for (const id of saved.seen) {
                    seenEvents[id] = true;
                }
                seededEvents = saved.seen.length > 0 || state.snapshot != null;
            }
            redraw();
        }
    );

    function isSnapshot(v) {
        return v !== null && typeof v === "object" && Array.isArray(v.accounts);
    }

    // Finds a snapshot in an RPC payload: the object itself, or under `output` / `data` / `snapshot`.
    function extractSnapshot(payload, depth) {
        const d = depth || 0;
        if (payload === null || typeof payload !== "object" || d > 3) {
            return null;
        }
        if (isSnapshot(payload)) {
            return payload;
        }
        return (
            extractSnapshot(payload.output, d + 1) ||
            extractSnapshot(payload.data, d + 1) ||
            extractSnapshot(payload.snapshot, d + 1)
        );
    }

    function errorText(res) {
        const j = res && res.json;
        if (j && typeof j === "object") {
            const e = j.error;
            if (typeof e === "string") {
                return e;
            }
            if (e && typeof e === "object" && typeof e.message === "string") {
                return e.message;
            }
            if (typeof j.message === "string") {
                return j.message;
            }
        }
        if (res && res.status === 404) {
            return "The provider-manager server plugin is not registered on this server.";
        }
        if (res && res.status === 0) {
            return "The OpenCode server did not answer.";
        }
        if (res && typeof res.error === "string" && res.error.length > 0) {
            return res.error;
        }
        return "Request failed" + (res && res.status ? " (HTTP " + res.status + ")" : "");
    }

    // Calls a server plugin RPC method: `{ ok: true, data }` or `{ ok: false, error }`.
    async function callRpc(method, input) {
        let res;
        try {
            res = await Server.RpcAsync(RPC_ID, method, input || {});
        } catch (err) {
            return { ok: false, error: err && err.message ? String(err.message) : "RPC call failed" };
        }
        if (!res || !res.ok) {
            return { ok: false, error: errorText(res) };
        }
        const json = res.json;
        let data = json;
        if (json && typeof json === "object" && !isSnapshot(json)) {
            if (json.output !== undefined) {
                data = json.output;
            } else if (json.data !== undefined) {
                data = json.data;
            }
        }
        return { ok: true, data };
    }

    function announce(snapshot) {
        const events = Array.isArray(snapshot.recentEvents) ? snapshot.recentEvents : [];
        const fresh = [];
        for (const e of events) {
            if (e && typeof e === "object" && typeof e.id === "string" && !seenEvents[e.id]) {
                seenEvents[e.id] = true;
                fresh.push(e);
            }
        }
        if (!seededEvents) {
            seededEvents = true;
            return;
        }
        for (const e of fresh) {
            if (e.kind === "auto_rotated" || e.kind === "auto_returned") {
                Toast.Show({
                    title: e.kind === "auto_rotated" ? "Claude account rotated" : "Claude account restored",
                    description: typeof e.summary === "string" ? e.summary : undefined,
                    variant: e.kind === "auto_returned" ? "success" : "default",
                    duration: 6,
                });
            }
        }
    }

    function applySnapshot(snapshot) {
        if (!isSnapshot(snapshot) || disposed) {
            return false;
        }
        state.snapshot = snapshot;
        state.error = null;
        state.lastCheckedAt = new Date(now()).toISOString();
        lastFetchMs = now();
        announce(snapshot);
        redraw();
        return true;
    }

    async function fetchSnapshot(refreshIfStale) {
        if (disposed) {
            return;
        }
        state.loading = true;
        redraw();
        const r = await callRpc("getSnapshot", refreshIfStale ? { refreshIfStale: true } : {});
        if (disposed) {
            return;
        }
        state.loading = false;
        lastFetchMs = now();
        if (!r.ok || !applySnapshot(extractSnapshot(r.data))) {
            state.error = r.ok ? "The server plugin returned no snapshot." : r.error;
            redraw();
        }
    }

    async function refresh() {
        if (disposed || state.loading) {
            return;
        }
        state.loading = true;
        redraw();
        const r = await callRpc("refresh", { force: true });
        if (disposed) {
            return;
        }
        state.loading = false;
        if (r.ok && applySnapshot(extractSnapshot(r.data))) {
            return;
        }
        if (!r.ok) {
            state.error = r.error;
            redraw();
            if (state.snapshot != null) {
                Toast.Show({ title: "Refresh failed", description: r.error, variant: "error", duration: 6 });
            }
            return;
        }
        await fetchSnapshot(false);
    }

    // Runs a mutating RPC, then applies the snapshot it returns or fetches a fresh one.
    async function mutate(method, input, successTitle) {
        if (disposed || state.busy) {
            return;
        }
        state.busy = true;
        redraw();
        const r = await callRpc(method, input);
        if (disposed) {
            return;
        }
        state.busy = false;
        if (!r.ok) {
            redraw();
            Toast.Show({ title: "Provider Manager", description: r.error, variant: "error", duration: 6 });
            return;
        }
        if (!applySnapshot(extractSnapshot(r.data))) {
            await fetchSnapshot(false);
        }
        if (successTitle) {
            Toast.Show({ title: successTitle, variant: "success", duration: 3 });
        }
    }

    function routedSessionId() {
        if (!Sessions || typeof Sessions.Routed !== "function") {
            return null;
        }
        const session = Sessions.Routed();
        return session && typeof session.id === "string" ? session.id : null;
    }

    function isNarrow() {
        return !!Layout && typeof Layout.Narrow === "function" && Layout.Narrow() === true;
    }

    // Whether one of the session's side panels (Files, Diff, Browser, …) is showing on the right.
    function hasVisibleSidePanel(sessionId) {
        if (!Layout || typeof Layout.StoredPanels !== "function" || typeof Layout.PanelState !== "function") {
            return false;
        }
        const panels = Layout.StoredPanels(sessionId);
        if (!Array.isArray(panels)) return false;
        for (let i = 0; i < panels.length; i++) {
            if (Layout.PanelState(panels[i], sessionId) === "visible") return true;
        }
        return false;
    }

    function floatMinWidth() {
        return format.floatMinWidth(floatMinWidthStore.Get());
    }

    // Rune's side panel width. Reading it inside a render subscribes that render to its changes.
    function readSideWidth() {
        if (!Layout || typeof Layout.SideWidth !== "function") {
            return 0;
        }
        const w = Layout.SideWidth();
        return typeof w === "number" && isFinite(w) ? Math.max(0, Math.round(w)) : 0;
    }

    // The width a visible side panel takes from the chat, else 0. The side width is always read
    // first so the calling render stays subscribed to it even while no panel is showing.
    function sideWidthFor(sessionId) {
        const w = readSideWidth();
        if (typeof sessionId !== "string" || sessionId.length === 0) {
            return 0;
        }
        return hasVisibleSidePanel(sessionId) ? w : 0;
    }

    // Never over Home or Settings, a narrow layout, or a chat (window minus any visible side
    // panel) too narrow to leave the card its own margin beside the centered conversation.
    function hasChatRoomForFloat(winWidth, sessionId) {
        if (typeof sessionId !== "string" || sessionId.length === 0) {
            return false;
        }
        return format.hasChatRoomForFloat({
            width: winWidth,
            sessionId,
            narrow: isNarrow(),
            sideWidth: sideWidthFor(sessionId),
            minWidth: floatMinWidth(),
        });
    }

    function wantsCard() {
        if (floatOverride === "open") {
            return true;
        }
        return floatOverride !== "closed" && showRightRail.Get() !== false;
    }

    function cardRoom() {
        return hasChatRoomForFloat(lastWindowWidth, routedSessionId());
    }

    function isCardVisible() {
        return wantsCard() && cardRoom();
    }

    function popoverOpen() {
        return Popover != null && Popover.IsOpen(POPOVER_ID) === true;
    }

    function closePopover() {
        if (popoverOpen()) {
            Popover.Close();
        }
    }

    // Toggles the quick popover right below the session-header button.
    function toggleHeaderPopover() {
        popoverFromHeader = true;
        Popover.Toggle({ id: POPOVER_ID, anchorKey: HEADER_ANCHOR, triggerKey: HEADER_ANCHOR, side: "bottom", align: "end", gap: 6 });
        redraw();
    }

    function flipCard() {
        floatOverride = isCardVisible() ? "closed" : "open";
        redraw();
    }

    // The session-header button: flips the quiet card when the chat has room for it, else the
    // quick popover right below the button.
    function pressHeaderButton() {
        if (cardRoom()) {
            closePopover();
            flipCard();
            return;
        }
        toggleHeaderPopover();
    }

    // Flips the quiet card. Without room for it, the command toggles the quick popover below the
    // header button; off a session (no header button) it flips the preference instead.
    function toggleCard(fromCommand) {
        if (cardRoom()) {
            if (fromCommand === true) {
                closePopover();
            }
            flipCard();
            return;
        }
        if (fromCommand === true && routedSessionId() != null) {
            toggleHeaderPopover();
            return;
        }
        floatOverride = wantsCard() ? "closed" : "open";
        redraw();
    }
    function openUsagePanel() {
        closePopover();
        if (Layout && typeof Layout.OpenPanel === "function") {
            Layout.OpenPanel(PANEL_ID);
        }
        redraw();
    }

    function toggleUsagePanel() {
        closePopover();
        if (Layout && typeof Layout.TogglePanel === "function") {
            Layout.TogglePanel(PANEL_ID);
        } else if (Layout && typeof Layout.OpenPanel === "function") {
            Layout.OpenPanel(PANEL_ID);
        }
        redraw();
    }

    const actions = {
        refresh: () => task.spawn(refresh),
        promote: (slug) => {
            if (typeof slug === "string") {
                task.spawn(() => mutate("promote", { account: slug }, "Promoted " + slug + " to #1"));
            }
        },
        unpin: () => task.spawn(() => mutate("unpin", {}, "Unpinned")),
        reorder: (order) => {
            if (Array.isArray(order) && order.length > 0) {
                task.spawn(() => mutate("reorder", { order }, null));
            }
        },
        setPolicy: (patch) => {
            if (patch && typeof patch === "object") {
                task.spawn(() => mutate("setPolicy", patch, null));
            }
        },
        openSettings: () => {
            closePopover();
            Layout.OpenSettings("settings");
        },
        toggleCard: () => {
            closePopover();
            toggleCard(false);
        },
        pressHeaderButton: () => pressHeaderButton(),
        openUsagePanel: () => openUsagePanel(),
        closeCard: () => {
            floatOverride = "closed";
            redraw();
        },
        setShowRightRail: (v) => {
            showRightRail.Set(v === true);
            if (v === true && floatOverride === "closed") {
                floatOverride = null;
            }
            redraw();
        },
        setShowConfigDir: (v) => {
            showConfigDir.Set(v === true);
            redraw();
        },
        setFloatMinWidth: (n) => {
            if (typeof n === "number" && format.FLOAT_MIN_WIDTHS.indexOf(n) >= 0) {
                floatMinWidthStore.Set(n);
                redraw();
            }
        },
    };

    function headerPressed() {
        return isCardVisible() || (popoverOpen() && popoverFromHeader);
    }

    // `width` is the panel's width when rendering the Usage panel, else the window's.
    function viewState(width) {
        const room = cardRoom();
        return {
            width: typeof width === "number" ? width : lastWindowWidth,
            snapshot: state.snapshot,
            loading: state.loading,
            busy: state.busy,
            error: state.error,
            nowMs: state.nowMs,
            lastCheckedAt: state.lastCheckedAt,
            connected: state.connected,
            showRightRail: showRightRail.Get() !== false,
            cardRoom: room,
            cardVisible: room && wantsCard(),
            maxCardH: format.cardMaxHeight(lastWindowHeight),
            floatMinWidth: floatMinWidth(),
            cardRight: format.cardPin(sideWidthFor(routedSessionId())).right,
            headerPressed: headerPressed(),
            showConfigDir: showConfigDir.Get() !== false,
        };
    }

    // Live snapshot pushes: `rpc.provider-manager.snapshot`, or a generic `rpc` envelope.
    Server.OnEvent("rpc").Connect((event) => {
        if (disposed || !event || typeof event !== "object") {
            return;
        }
        const type = typeof event.type === "string" ? event.type : "";
        const data = event.data;
        const ours =
            type.indexOf("rpc." + RPC_ID + ".") === 0 ||
            (data !== null && typeof data === "object" && (data.rpcID === RPC_ID || data.rpcId === RPC_ID || data.id === RPC_ID));
        if (!ours) {
            return;
        }
        if (!applySnapshot(extractSnapshot(data))) {
            task.spawn(() => fetchSnapshot(false));
        }
    });

    Server.Connected.Connect((up) => {
        state.connected = up === true;
        if (up === true) {
            task.spawn(() => fetchSnapshot(true));
        } else {
            redraw();
        }
    });

    if (Sessions && Sessions.RoutedChanged && typeof Sessions.RoutedChanged.Connect === "function") {
        Sessions.RoutedChanged.Connect(() => redraw());
    }

    function pollFallbackSeconds() {
        const p = format.policyOf(state.snapshot).pollIntervalSeconds;
        return Math.max(60, p) * 1.5;
    }

    // A light 30-second tick: redraws countdowns while something shows them, and refetches when
    // no push has arrived for a while.
    function tick() {
        if (disposed) {
            return;
        }
        const t = now();
        if (state.connected && !state.loading && Server.IsLive() && t - lastFetchMs > pollFallbackSeconds() * 1000) {
            task.spawn(() => fetchSnapshot(false));
        } else if (format.hasCountdowns(state.snapshot)) {
            const panelOpen = Layout && typeof Layout.PanelState === "function" && Layout.PanelState(PANEL_ID) === "visible";
            if (popoverOpen() || isCardVisible() || panelOpen) {
                redraw();
            }
        }
        tickHandle = task.delay(TICK_SECONDS, tick);
    }
    tickHandle = task.delay(TICK_SECONDS, tick);

    ctx.Disposing.Connect(() => {
        disposed = true;
        if (tickHandle != null) {
            task.cancel(tickHandle);
            tickHandle = null;
        }
    });

    function uiVersion() {
        return (
            changed.Version() +
            ":" +
            showRightRail.Version() +
            ":" +
            showConfigDir.Version() +
            ":" +
            floatMinWidthStore.Version()
        );
    }

    ctx.AddPopover({
        id: POPOVER_ID,
        title: "Subscriptions",
        width: 288,
        render: (view) =>
            view.Memo("quick", uiVersion() + ":" + isCardVisible() + ":" + cardRoom() + ":" + popoverFromHeader, () => getView().renderPopover(view, viewState(), actions)),
    });

    // The full Usage panel: every account, rotation controls, config paths and recent events.
    ctx.AddPanel({
        id: PANEL_ID,
        title: "Usage",
        description: "All subscription accounts, quotas & rotation",
        icon: "claude",
        width: 320,
        render: (view, props) => {
            const width = props && typeof props.width === "number" ? Math.round(props.width) : 0;
            return view.Memo("usage", uiVersion() + ":" + width, () => getView().renderUsagePanel(view, viewState(width), actions));
        },
    });

    // Its own session-header button beside Rune's Context & Details buttons.
    ctx.AddSlot({
        id: "header-button",
        at: "session.header",
        order: 30,
        render: (view) => {
            const pressed = headerPressed();
            return view.Memo("header-btn", uiVersion() + ":" + pressed, () =>
                getView().renderHeaderButton(view, { snapshot: state.snapshot, headerPressed: pressed }, actions)
            );
        },
    });

    // A silent size probe: `window.right` is the only slot told the window's size, so it records
    // it and always returns null, leaving Rune to allocate no sidebar at all. It redraws only when
    // the change moves the card's room, right inset or height cap.
    ctx.AddSlot({
        id: "size-probe",
        at: "window.right",
        order: 20,
        render: (_view, props) => {
            const width = props && typeof props.width === "number" ? Math.round(props.width) : 0;
            const height = props && typeof props.height === "number" ? Math.round(props.height) : 0;
            lastWindowWidth = width;
            lastWindowHeight = height;
            const sid = routedSessionId();
            const key = [cardRoom() ? "room" : "tight", sideWidthFor(sid), format.cardMaxHeight(height)].join(":");
            if (key !== lastProbeKey) {
                lastProbeKey = key;
                task.spawn(redraw);
            }
            return null;
        },
    });

    // The overlay: only the quiet card, when the chat has room for it (null otherwise). Its root
    // has no fill or press handler, so the chat underneath keeps every click outside the card.
    // Reading the side width here (via viewState) re-renders it whenever the side panel resizes.
    ctx.AddSlot({
        id: "overlay",
        at: "window.overlay",
        order: 20,
        render: (view) => {
            const vs = viewState();
            if (!vs.cardVisible) {
                return null;
            }
            const dir = I18n.Direction();
            const key = [uiVersion(), dir, vs.maxCardH, vs.cardRight].join(":");
            return view.Memo("overlay", key, () => getView().renderOverlay(view, vs, actions));
        },
    });

    ctx.AddSettingsPage({
        id: "settings",
        title: "Provider Manager",
        description: "Subscription limits & rotation policy",
        icon: "status",
        entries: [
            { id: "auto-rotate", title: "Auto-rotate on limit" },
            { id: "auto-return", title: "Auto-return on reset" },
            { id: "exhaust-threshold", title: "Exhaustion threshold" },
            { id: "poll-interval", title: "Poll interval" },
            { id: "show-right-rail", title: "Quiet floating card (auto on wide)" },
            { id: "float-min-width", title: "Auto-hide width" },
            { id: "show-config-dir", title: "Show config paths" },
        ],
        render: (view) =>
            view.Memo(
                "settings",
                uiVersion(),
                () => getView().renderSettingsPage(view, viewState(), actions)
            ),
    });

    ctx.AddCommand({
        id: "toggle-usage",
        title: "Toggle Usage panel",
        description: "All subscription accounts, quotas, reset timers & Claude account rotation",
        keywords: "providers usage limits quota subscription claude codex antigravity rotate accounts",
        group: "Provider Manager",
        bind: "mod+shift+u",
        slash: { name: "providers" },
        run: () => toggleUsagePanel(),
    });

    ctx.AddCommand({
        id: "toggle-card",
        title: "Toggle quiet limits card",
        description: "Float the quiet limits card in the chat, or the quick popover when there is no room",
        keywords: "providers usage limits card floating quiet",
        group: "Provider Manager",
        run: () => toggleCard(true),
    });

    ctx.AddCommand({
        id: "refresh",
        title: "Refresh subscription limits",
        description: "Re-probe Anthropic, OpenAI and Antigravity usage now",
        keywords: "providers usage limits refresh probe",
        group: "Provider Manager",
        run: () => actions.refresh(),
    });

    if (Server.IsLive()) {
        state.loading = true;
        task.spawn(() => fetchSnapshot(true));
    }
});