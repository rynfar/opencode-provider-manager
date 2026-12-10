# opencode-provider-manager

Subscription usage limits, reset lifecycle tracking, and multi-account rotation for **OpenCode V2** and **OpenCode (Rune)** across **Anthropic (Claude Agent)**, **OpenAI (ChatGPT/Codex)**, and **Google Antigravity**.

## Architecture

- **Server plugin (`@opencode/plugin`)** — Live quota/limit probes, reset lifecycle tracking, priority-ordered account rotation (with auto-return on window reset), typed RPC endpoints, and first-class agent tools.
- **OpenCode (Rune) native UI plugin (`rune/`)** — Zero-build `plugin.toml` + `init.js` / `app.js` using Rune's `@opencode/ui` contract for live usage bars, countdown timers, status pills, and one-click rotation controls.

## License

MIT