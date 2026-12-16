# T3 Claude Tunnel (`t3ct`)

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D24-brightgreen.svg)](https://nodejs.org)

**A lean, standalone remote Claude Code runner, reverse execution tunnel, and ACP bridge built specifically for T3 Code (and any ACP-compatible editor).**

[简体中文](README.md)

---

## Why This Project?

If you run **Claude Code** on a remote Linux VPS while working from **T3 Code** (or Zed / JetBrains) on your local Windows/macOS/Linux machine, you don't need a heavy Electron desktop app, web UI, built-in browser, file explorer, or scheduler.

`t3-claude-tunnel` strips everything down to two clean pieces:
1. **Remote Server (`packages/server`)**: Drives the official `@anthropic-ai/claude-agent-sdk` with Node 24's built-in `node:sqlite` (zero native C++ build dependencies).
2. **Local Daemon & ACP Server (`packages/cli` + `packages/tunnel`)**:
   - `t3ct online`: Opens an outbound WSS + HTTP/2 reverse execution tunnel (no inbound ports or VPN required) and hosts a warm **Local Mux** connection pool.
   - `t3ct acp`: High-speed ACP stdio server tailored for T3 Code.

### Highlights

- **Zero Bloat**: No Electron, React, Vite, `node-pty`, `@xterm`, Puppeteer, or i18n overhead.
- **Local Mux Connection Pool**: `t3ct online` maintains a pre-warmed upstream pool (`minPool=3`, `maxPool=8`), cutting `t3ct acp` handshake latency to ~10ms.
- **Fast Incremental Load**: Persists per-session sequence cursors (`seq-cache.json`) for `afterSequence` catch-up and instant local `fastLoad` hits on idle sessions (with automatic fallback on `invalid_cursor`).
- **T3 Code ACP Optimizations**:
  - Background pre-connect during `initialize` & persistent `models-cache.json`;
  - Optimistic debounced `session/set_mode` & `session/set_config_option` (50ms coalesce + flush before prompt);
  - Local saving of base64 images returned by remote tool calls (`rawInput` + `locations` patched for native editor preview);
  - Full editor MCP passthrough (`stdio` / `http` / `sse`, e.g., T3 Code's `delegate_task`) — credentials never leave `127.0.0.1` and auto-withdraw on disconnect;
  - ACP elicitation forms (`AskUserQuestion`), tool & plan approvals, task list -> ACP plan, per-turn token usage & cumulative USD cost.

---

## Quick Start

### 1. Deploy Remote Server (Docker)

```bash
cd deploy/docker
chmod +x manage.sh
./manage.sh init <YOUR_VPS_IP>
./manage.sh up
./manage.sh claude-login
```

### 2. Local Setup (Node.js >= 24)

```bash
npm install
node packages/cli/bin/t3ct.mjs login wss://<YOUR_VPS_IP>:8787/ws \
  --token <T3CT_AUTH_TOKEN> \
  --fingerprint <TLS_SHA256_FINGERPRINT>
node packages/cli/bin/t3ct.mjs online
```

On Windows, register a hidden auto-restarting Task Scheduler daemon with:

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-windows-service.ps1
```

### 3. Configure T3 Code ACP

Point your ACP provider to:
- **Command**: `node`
- **Args**: `["<path-to-repo>/packages/cli/bin/t3ct.mjs", "acp"]`

---

## Development & Tests

```bash
npm run typecheck
npm test
```

---

## License & Attribution

Licensed under **Apache-2.0** (see [LICENSE](LICENSE) and [NOTICE](NOTICE)). Adapted in part from [CC Desk Tunnel](https://github.com/sun168567/cc-desk-tunnel).
