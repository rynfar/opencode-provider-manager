# opencode-provider-manager

OpenCode V2 server plugin + native OpenCode (Rune) UI plugin for subscription usage limits, reset lifecycle tracking, and multi-account rotation across Anthropic (Claude Agent), OpenAI (ChatGPT/Codex), and Google Antigravity.

## Architecture

- `src/types.ts` — Shared TypeScript domain contracts (no `any`).
- `src/rpc.ts` — `@opencode/plugin/rpc` typed RPC definition (`id: "provider-manager"`).
- `src/probes/` — Per-provider live usage-limit probes (`anthropic.ts`, `openai.ts`, `antigravity.ts`, shared singleton runtime in `index.ts`).
- `src/store.ts` — Persistent lifecycle state & rotation history (`~/.local/share/opencode/provider-manager/state.json`).
- `src/rotation.ts` — Priority rotation policy, 5h reset auto-return engine, atomic `~/.config/opencode/opencode.json` sync.
- `src/tools.ts` — Agent-callable `providers` namespace tools (`codemode: true`).
- `src/index.ts` — OpenCode V2 `Plugin.define` entrypoint.
- `rune/` — Native OpenCode (Rune) UI plugin (contract `1.15`). **Must be plain CommonJS (`require` / `module.exports`) — zero ESM `import`/`export` syntax, zero build step.**

## Rules

- No `as any`, `@ts-ignore`, or `@ts-expect-error`.
- No `console.log` left in committed code.
- Never log, return, persist, or emit OAuth tokens, refresh tokens, API keys, or raw keychain payloads.
- Always run `npm run typecheck && npm run build && npm test` to verify changes.