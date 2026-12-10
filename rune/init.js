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
// The window width from which the rail opens on its own, leaving genuine room beside the chat.
const RAIL_AUTO_WIDTH = 1120;
const PROVIDER_CIRCLES = Object.freeze([
    { id: "claude", provider: "anthropic" },
    { id: "openai", provider: "openai" },
    { id: "antigravity", provider: "antigravity" },
]);
const POPOVER_ID = "quick";
const ANCHOR_PREFIX = "plugin-titlebar-provider-manager.";

module.exports = plugin.defineWindow((ctx) => {
    const Server = ctx.GetService("Server");
    const Layout = ctx.GetService("Layout");
    const Popover = ctx.GetService("Popover");
    const Toast = ctx.GetService("Toast");
    const Store = ctx.GetService("Store");
    const I18n = ctx.GetService("I18n");
    const System = ctx.GetService("System");

    const showTitlebar = Store.Value("show-titlebar", true);
    const showRightRail = Store.Value("show-right-rail", true);
    const showConfigDir = Store.Value("show-config-dir", true);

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
    let railOverride = null;
    let lastWindowWidth = 0;
    let activePopoverProvider = null;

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
            railOverride,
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
            if (saved.railOverride === "open" || saved.railOverride === "closed" || saved.railOverride === null) {
                railOverride = saved.railOverride;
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

    function isRailVisible(winWidth) {
        if (railOverride === "open") {
            return true;
        }
        if (railOverride === "closed" || !showRightRail.Get()) {
            return false;
        }
        return winWidth >= RAIL_AUTO_WIDTH;
    }

    function toggleRail() {
        railOverride = isRailVisible(lastWindowWidth) ? "closed" : "open";
        redraw();
    }

    function popoverOpen() {
        return Popover != null && Popover.IsOpen(POPOVER_ID) === true;
    }

    function closePopover() {
        if (popoverOpen()) {
            Popover.Close();
        }
    }

    function openQuick(id) {
        const switching = popoverOpen() && activePopoverProvider !== id;
        activePopoverProvider = id;
        const spec = {
            id: POPOVER_ID,
            anchorKey: ANCHOR_PREFIX + id,
            triggerKey: ANCHOR_PREFIX + id,
            side: "top",
            align: "start",
            gap: 8,
        };
        if (switching) {
            Popover.Open(spec);
        } else {
            Popover.Toggle(spec);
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
        toggleRail: () => {
            closePopover();
            toggleRail();
        },
        closeRail: () => {
            railOverride = "closed";
            redraw();
        },
        setShowTitlebar: (v) => {
            showTitlebar.Set(v === true);
            redraw();
        },
        setShowRightRail: (v) => {
            showRightRail.Set(v === true);
            if (v === true && railOverride === "closed") {
                railOverride = null;
            }
            redraw();
        },
        setShowConfigDir: (v) => {
            showConfigDir.Set(v === true);
            redraw();
        },
    };

    function viewState(width) {
        return {
            width: typeof width === "number" ? width : 0,
            snapshot: state.snapshot,
            loading: state.loading,
            busy: state.busy,
            error: state.error,
            nowMs: state.nowMs,
            lastCheckedAt: state.lastCheckedAt,
            connected: state.connected,
            showTitlebar: showTitlebar.Get(),
            showRightRail: showRightRail.Get() !== false,
            railVisible: isRailVisible(lastWindowWidth),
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
            if (showTitlebar.Get() || popoverOpen() || isRailVisible(lastWindowWidth)) {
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
        return changed.Version() + ":" + showTitlebar.Version() + ":" + showRightRail.Version() + ":" + showConfigDir.Version();
    }

    // Bottom-left: at most three provider circles. Reading `Popover.IsOpen` marks each one
    // popover-backed, so closing the popover collapses the pressed circle back down.
    for (const circle of PROVIDER_CIRCLES) {
        ctx.AddTitlebarItem({
            id: circle.id,
            show: () => {
                if (!showTitlebar.Get()) {
                    return null;
                }
                const open = popoverOpen();
                if (state.snapshot == null) {
                    if (circle.id !== "claude") {
                        return null;
                    }
                    const loading = state.loading === true;
                    return {
                        label: "Limits",
                        title: loading ? "Provider Manager: loading" : "Provider Manager: " + (state.error || "not loaded"),
                        icon: "claude",
                        busy: loading,
                        pressed: open && activePopoverProvider === circle.id,
                    };
                }
                const summary = format.summarizeProviderCircle(state.snapshot, circle.provider, state.nowMs);
                if (summary == null) {
                    return null;
                }
                return { label: summary.label, title: summary.title, icon: summary.icon, pressed: open && activePopoverProvider === circle.id };
            },
            run: () => openQuick(circle.id),
        });
    }

    ctx.AddPopover({
        id: POPOVER_ID,
        title: "Subscriptions",
        width: 288,
        render: (view) => view.Memo("quick", uiVersion() + ":" + isRailVisible(lastWindowWidth), () => getView().renderPopover(view, viewState(), actions)),
    });

    // Right rail: zero width (and zero work) unless the window is wide or the user opened it.
    ctx.AddSlot({
        id: "rail",
        at: "window.right",
        order: 20,
        render: (view, props) => {
            const width = props && typeof props.width === "number" ? Math.round(props.width) : 0;
            lastWindowWidth = width;
            if (!isRailVisible(width)) {
                return null;
            }
            const dir = I18n.Direction();
            return view.Memo("rail", uiVersion() + ":" + dir, () => getView().renderRightRail(view, viewState(width), actions));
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
            { id: "show-right-rail", title: "Right rail (auto on wide)" },
            { id: "show-titlebar", title: "Bottom-left provider circles" },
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
        id: "toggle-rail",
        title: "Toggle Subscriptions rail",
        description: "Live quotas, reset timers & Claude account rotation",
        keywords: "providers usage limits quota subscription claude codex antigravity rotate",
        group: "Provider Manager",
        bind: "mod+shift+u",
        slash: { name: "providers" },
        run: () => toggleRail(),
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