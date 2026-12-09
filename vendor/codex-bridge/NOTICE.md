# Vendored Codex Bridge

These files come from [codex-mcp-bridge](https://github.com/buidangminh23/codex-mcp-bridge) by Bui Dang Minh, MIT licensed (see `LICENSE`). They were copied on 2026-12-09 from upstream commit `20c1abf` (v1.21.1) with the local Codex-only trimming that was running on the operator's machine at that time.

dsh-superagent uses two parts:

- **In-process client.** `src/executor/codex-desktop-client.ts` imports `thread-delivery.mjs`, `native-relay.mjs`, `security-policy.mjs` and `codex-account-context.mjs` at runtime to reach Codex Desktop without a separate MCP process.
- **Native relay.** Codex Desktop runs `src/mcp-supervisor.mjs native-relay-companion.mjs` as its `codex-native-relay` MCP server. The supervisor snapshots this directory and its dependencies under `~/.codex/bridge-runtimes` and reloads when the files change.

Keep the files unmodified where possible so later upstream fixes can be compared. Record any change to them here.

## Changes

None.
