# opencode-provider-manager

Live subscription limits, reset countdowns, lifecycle history and automatic Claude account rotation for **OpenCode V2** and **OpenCode (Rune)**.

If you run several subscriptions side by side (Claude Teams and Max accounts, ChatGPT/Codex, Google Antigravity), this plugin shows how much of each 5-hour and weekly window you've used and when each one resets. It records every warning, exhaustion and reset, and keeps the `claude-agent` provider pointed at the best available account. When an account hits its limit, the plugin moves the next account to the top. When the account's 5-hour window resets, the plugin moves it back.

The project has two parts:

| Part | Path | What it does |
| --- | --- | --- |
| Server plugin | `src/` → `dist/` | Probes providers, persists lifecycle state, applies rotation to `opencode.json`, exposes agent tools and the `provider-manager` RPC |
| Rune UI plugin | `rune/` | Native OpenCode (Rune) panel, composer pill, titlebar indicator, settings page and toasts (plain CommonJS, no build step) |

## Supported providers

The plugin reads credentials only to call each provider's own usage endpoint. Tokens, refresh tokens, API keys and raw keychain payloads are never logged, returned, persisted or emitted.

### Anthropic (`claude-agent`, multi-account)

- Reads the account list from `providers["claude-agent"].settings.configDir` (a string or an array) in your OpenCode config.
- For each config dir, the plugin reads account metadata from `.claude.json`. It reads the OAuth credential from the macOS Keychain (`Claude Code-credentials-<hash>`) or from `.credentials.json`.
- Calls `GET https://api.anthropic.com/api/oauth/usage?cedar_ember=1`.
- Windows: 5-hour session (`five_hour`) and weekly (`seven_day`); the model-scoped weekly buckets (Opus, Sonnet, Cowork); extra usage; and banked reset credits.
- HTTP 429 responses trigger a probe backoff.

### OpenAI (ChatGPT / Codex)

- Reads `~/.codex/auth.json`, plus any extra `codexHomes`. It also reads non-token-sharing Codex/OpenAI OAuth logins stored in OpenCode (`~/.local/share/opencode/opencode.db`), skipping `chatgpt-token-sharing` logins that `wham/usage` rejects with HTTP 401.
- Calls `GET https://chatgpt.com/backend-api/wham/usage` and `GET https://chatgpt.com/backend-api/wham/rate-limit-reset-credits`.

### Google Antigravity

- Runs `agy -p /usage --output-format json` (the `agy` CLI is detected automatically).
- Reports 5-hour and weekly buckets for the **Gemini Models** and **Claude and GPT models** groups.

## Rotation and the 5-hour reset lifecycle

The policy (`RotationPolicy` in `src/types.ts`) holds a preferred Claude order, for example:

```
centeva (Teams, 5h)  →  kraken (Max)  →  rynfar (Max)
```

- **Priority:** the plugin writes the effective order to `providers["claude-agent"].settings.configDir` in `opencode.json`. It changes only that key, writes atomically, and preserves the file's permissions.
- **Auto-rotate** (`autoRotate`): when a window on the active account reaches `exhaustThresholdPercent` (default 100%), the plugin moves that account behind the healthy fallbacks.
- **Auto-return** (`autoReturnOnReset`): a timer is scheduled for the exhausted window's reset time. When the window resets, the higher-priority account is promoted back to #1.
- **Warnings** fire at `warningThresholdPercent` (default 80%).
- **Pinning:** promote an account with `pin` to keep it at #1 and override auto-rotation until you unpin it.
- **Manual reorder:** set a new preferred order at any time from the panel, the agent tools or the RPC.
- **Polling:** every `pollIntervalSeconds` (default 120, minimum 30).

Lifecycle state and history are stored in `~/.local/share/opencode/provider-manager/state.json`. Recorded events: `window_warning`, `window_exhausted`, `window_reset`, `auto_rotated`, `auto_returned`, `manual_promoted`, `manual_reordered`, `pin_changed`, `policy_updated`, `probe_failed` and `probe_recovered`.

## Quick start

Requires Node 22+.

```sh
git clone https://github.com/rynfar/opencode-provider-manager.git
cd opencode-provider-manager
npm install && npm run build && npm run install:rune
```

`npm run install:rune` runs `scripts/install-rune.mjs`, which:

1. Checks that `dist/index.js` is built.
2. Symlinks `rune/` into the Rune plugins directory as `provider-manager`:
   - macOS: `~/Library/Application Support/rune-opencode/plugins/`
   - Windows: `%APPDATA%\rune-opencode\plugins\`
   - Linux: `${XDG_DATA_HOME:-~/.local/share}/rune-opencode/plugins/`
3. Adds the repository path to the `"plugins"` array in `${XDG_CONFIG_HOME:-~/.config}/opencode/opencode.json`. Uses `opencode.jsonc` if only that file exists. Running it again changes nothing, and all other keys are left as they are.

Installer options:

```sh
node scripts/install-rune.mjs --status      # build, Rune install and registration status, plus claude-agent configDirs
node scripts/install-rune.mjs --dry-run     # print the actions without changing anything
node scripts/install-rune.mjs --copy        # copy rune/ instead of symlinking it
node scripts/install-rune.mjs --rune-only   # install only the UI plugin
node scripts/install-rune.mjs --config <path>
node scripts/install-rune.mjs --uninstall   # remove the Rune plugin and the "plugins" entry
```

Then:

1. OpenCode reloads plugins automatically when `opencode.json` changes (or run `/reload` to force a reload).
2. In OpenCode (Rune), trust and enable **Provider Manager** under **Settings → Extensions → Plugins**. While developing the UI plugin, run Rune with `--plugin-hot` to reload `rune/` on save.

### Configuring multiple Claude accounts

Sign in to each account in its own config dir:

```sh
CLAUDE_CONFIG_DIR=~/.config/opencode/claude-accounts/centeva claude auth login
CLAUDE_CONFIG_DIR=~/.config/opencode/claude-accounts/kraken  claude auth login
CLAUDE_CONFIG_DIR=~/.config/opencode/claude-accounts/rynfar  claude auth login
```

List them in priority order in `opencode.json`:

```json
{
  "providers": {
    "claude-agent": {
      "settings": {
        "configDir": [
          "~/.config/opencode/claude-accounts/centeva",
          "~/.config/opencode/claude-accounts/kraken",
          "~/.config/opencode/claude-accounts/rynfar"
        ]
      }
    }
  }
}
```

Each account's slug is the last segment of its directory name, lowercased (`centeva`, `kraken`, `rynfar`). Use slugs with the reorder, promote and pin commands.

## Rune UI

- **Dedicated session-header button (`session.header`):** sits right in the top-right chat header beside Rune's Context and Details buttons. When the chat has room, clicking it shows or hides the quiet floating card; when the chat is too narrow (or a side panel leaves too little room), clicking it opens the **quick popover** directly below the button.
- **Quiet floating chat card (`window.overlay`, contract `1.17`):** a trimmed-down 224pt ambient HUD floating inside the right margin of the chat space — **not** an outer sidebar. Appears automatically whenever available chat width (`windowWidth - sidePanelWidth`) is at least the configured auto-hide width (default `1060pt`, tunable to `960 / 1060 / 1200 / 1360`), shifts smoothly alongside open side panels on ultrawide displays, and auto-hides when space runs out or outside a chat session. Shows only the active Claude account, Codex, and Antigravity primary windows with 3pt pace-tick bars and a `↗` expand button.
- **Full `Usage` panel (`AddPanel`, `/providers` or `mod+shift+u`):** shows **all** subscription accounts (every Claude account, OpenAI + reset credits, Antigravity groups), every window (including model-scoped windows like Fable), compact config folder paths, inline Claude rotation controls (`Active` / `Pinned` / `Use` / `↑` / `↓`), `Auto ↺` status, and recent lifecycle history. Reachable from `↗` on the quiet card, **All accounts** in the popover, `/providers`, or Rune's panel launcher.
- **Settings page** (Settings → Provider Manager): auto-rotate, auto-return on reset, exhaustion threshold, poll interval, Claude priority order (with full config paths), and visibility controls for the quiet floating card, auto-hide width, and config paths.
- **Toasts:** shown live for automatic rotations ("Claude account rotated") and resets ("Claude account restored").

## Agent tools

The server plugin registers a `providers` tool namespace for agents. The tools are available in Code Mode (for example `tools.providers.status()`):

| Tool | Purpose |
| --- | --- |
| `status` | Current snapshot: accounts, windows, effective order, next reset |
| `refresh` | Re-probe all providers, or one |
| `reorder` | Set the preferred Claude account order |
| `promote` | Move an account to #1, optionally pinning it |
| `unpin` | Clear the pinned account |
| `policy` | Read or update the rotation policy |
| `history` | Recent lifecycle events |

## RPC contract

`src/rpc.ts` defines the RPC with ID `provider-manager`. It is exported as `opencode-provider-manager/rpc`.

| Method | Input |
| --- | --- |
| `getSnapshot` | `{ refreshIfStale?: boolean }` |
| `refresh` | `{ provider?: "anthropic" \| "openai" \| "antigravity", force?: boolean }` |
| `reorder` | `{ order: string[], clearPin?: boolean }` |
| `promote` | `{ account: string, pin?: boolean }` |
| `unpin` | `{}` |
| `setPolicy` | `{ autoRotate?, autoReturnOnReset?, exhaustThresholdPercent? (50–100), warningThresholdPercent? (10–99), pollIntervalSeconds? (30–3600), pinnedClaudeAccount?: string \| null }` |
| `getHistory` | `{ limit?: 1–200, provider? }` |

Event: `snapshot`. It pushes a `ProviderManagerSnapshot` (see `src/types.ts`) whenever the state changes.

## Development

```sh
npm run typecheck   # tsc --noEmit
npm run build       # tsc -> dist/
npm test            # node --test on test/*.test.ts
```

Every change must pass `npm run typecheck && npm run build && npm test`. Project rules are in `AGENTS.md`.

## License

MIT