<div align="center">

<img src="docs/assets/banner.svg" alt="T3 Claude Tunnel" width="100%"/>

<br/>

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg?style=for-the-badge)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D24-43853d.svg?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![ACP](https://img.shields.io/badge/protocol-ACP-8b5cf6.svg?style=for-the-badge)](https://agentclientprotocol.com)
[![CI](https://img.shields.io/github/actions/workflow/status/melba818/t3-claude-tunnel/ci.yml?branch=main&style=for-the-badge&label=CI)](https://github.com/melba818/t3-claude-tunnel/actions)
[![Stars](https://img.shields.io/github/stars/melba818/t3-claude-tunnel?style=for-the-badge&logo=github)](https://github.com/melba818/t3-claude-tunnel/stargazers)

**A lean remote Claude Code tunnel and ACP bridge built for T3 Code (and any ACP editor).**
<br/>
Claude Code runs on a fixed remote server · tool calls execute on your own machine · feels local inside your editor

[简体中文](README.md) · [Quick Start](#quick-start) · [Architecture](#architecture) · [Why it stays stable](#why-it-stays-stable) · [Deployment tips](#deployment-tips)

</div>

---

## Why This Project?

If you run **Claude Code** on a remote Linux VPS but work in **T3 Code** (or Zed / JetBrains) on your own machine, you don't need an Electron desktop app, web UI, built-in browser, file explorer or scheduler.

`t3-claude-tunnel` keeps just two pieces:

1. **Remote server (`packages/server`)**: drives the official `@anthropic-ai/claude-agent-sdk` with Node 24's built-in `node:sqlite` (no native C++ build dependencies).
2. **Local daemon & ACP server (`packages/cli` + `packages/tunnel`)**:
   - `t3ct online`: dials an outbound WSS + HTTP/2 **reverse** execution tunnel (no inbound port, no public IP needed) and keeps a warm **Local Mux** connection pool.
   - `t3ct acp`: an ACP stdio server tuned for T3 Code.

## Highlights

| | |
| --- | --- |
| 🪶 **Lean & standalone** | No Electron, React/Vite, `node-pty`, `@xterm` or Puppeteer. Own protocol v1, not tied to any desktop release cycle. |
| ⚡ **Local Mux pool** | `t3ct online` hosts a pre-warmed local WS pool (`minPool=3` / `maxPool=8`, idle scale-down); `t3ct acp` handshakes locally in **~10 ms**. |
| 🧠 **Incremental load** | Persistent `seq-cache.json`, `session/load` with `afterSequence`, instant local `fastLoad` on idle slots, automatic full-reload fallback on `invalid_cursor`. |
| 🎛️ **ACP tuning** | Background pre-connect, `models-cache.json`, optimistic mode/model/effort switching with 50 ms debounce, remote tool-result images saved locally so the editor can render them. |
| 🔌 **Editor MCP passthrough** | `stdio` / `http` / `sse` (e.g. T3 Code's `delegate_task`); credentials and env stay on your machine, auto-withdrawn on disconnect. |
| 📋 **Full interaction** | ACP `elicitation` forms, tool/plan approvals, task list → ACP `plan`, per-turn token usage and cumulative cost. |

---

## Architecture

<p align="center">
  <img src="docs/assets/architecture.svg" alt="t3-claude-tunnel architecture" width="100%"/>
</p>

Three key points:

1. **Reverse tunnel**: `t3ct online` only ever connects **outward** (WSS control + HTTP/2 carrier). Nothing listens on your machine; TLS fingerprint pinning + token auth.
2. **Tools run locally**: Claude's `Bash / Read / Edit / ...` calls come back through a loopback SSH/MCP proxy and execute on your computer. Your code and secrets are never uploaded.
3. **Only the server talks to the model API**: your laptop never contacts Anthropic. All model traffic leaves from the server (optionally through one fixed egress node).

One full conversation turn:

```mermaid
sequenceDiagram
    autonumber
    participant E as T3 Code (ACP editor)
    participant A as t3ct acp
    participant M as Local Mux (127.0.0.1)
    participant S as Remote server (VPS)
    participant C as Claude Agent SDK
    participant L as t3ct online (local executor)

    E->>A: session/prompt (stdio)
    A->>M: reuse warm connection (~10ms)
    M->>S: WSS: session.prompt
    S->>C: drive Claude Code
    C-->>S: streamed output / tool needed
    S-->>E: stream events (via Mux / ACP)
    C->>S: tool call (Bash / Read / Edit)
    S->>L: pushed down the reverse tunnel (loopback SSH / MCP)
    L-->>S: executed locally, result returned (images saved locally)
    S->>C: tool result
    C-->>S: final reply + tokens / cost
    S-->>E: done (resumable via afterSequence)
```

---

## Why it stays stable

> [!IMPORTANT]
> These are design-level factors that **reduce risk**, **not** a guarantee against account restrictions. Whether an account is limited is entirely Anthropic's call. Follow their [terms](https://www.anthropic.com/legal/consumer-terms) and supported-region policy, and only use your own account.

Many bans and risk-control hits come from an **unstable account environment**. This architecture avoids several of those by design:

| Common risk factor | Running Claude Code directly on your laptop | With t3-claude-tunnel |
| --- | --- | --- |
| Egress IP keeps changing (network switches, proxy toggles, node drift) | ❌ Frequent | ✅ One fixed egress IP: the server |
| Logins from many regions / many devices | ❌ Easy to hit | ✅ Login state lives on a single server |
| Flaky local network causing retry storms | ❌ Affects request pattern | ✅ Server network is steady; a local drop only affects the tunnel, not model requests |
| Abnormal usage (reverse-engineered APIs, token resale, account sharing) | — | ✅ Uses the **official** Claude Code / Agent SDK; no reverse engineering, no token forwarding |
| Credentials copied to several machines | ❌ Every machine must log in | ✅ Credentials only on the server; your machine holds just a tunnel token |

In one sentence: **Anthropic always sees one fixed, network-stable server using one account**, not a laptop that hops between networks.

---

## Deployment tips

### 1. Free / cheap: Google Cloud

- **Always Free**: an `e2-micro` in a US region (`us-west1` / `us-central1` / `us-east1`) is free monthly but has only 1 GB RAM, so **add 2 GB of swap**. You can also spend credits on `e2-small` / `e2-medium`.
- **Credits**: new accounts get Google Cloud trial credit, and **Google AI Pro subscribers can get roughly \$10/month of Google Cloud credit via the Google Developer Program** (check the current official terms). That's enough for a small US VM.
- **Simplest**: deploy the server on a GCP US VM. Egress is a Google IP out of the box, no proxy chain needed.

### 2. Your own US server + chained proxy (Google egress IP)

If you already own a US VPS, you can chain the server container's outbound traffic through a Google Cloud egress node:

```text
Claude Code (your US VPS) ──HTTPS_PROXY──► proxy node (GCP US VM, Google egress IP) ──► Anthropic API
```

1. Run an **HTTP(S) proxy** on the GCP VM. Claude Code only honours `HTTP(S)_PROXY` and **does not support SOCKS**; if your tool only gives SOCKS, wrap it with an HTTP inbound.
2. On your US VPS, have the proxy client listen locally (e.g. `127.0.0.1:7890`), with outbound going through the GCP node.
3. In `deploy/docker/.env`:

```bash
HTTPS_PROXY=http://host.docker.internal:7890
HTTP_PROXY=http://host.docker.internal:7890
NO_PROXY=127.0.0.1,localhost,::1
```

4. Run `./manage.sh up` again (`compose.yaml` already maps `host.docker.internal` and passes the proxy variables through).

> **Author's experience**: Claude Code is noticeably steadier through a **Google egress IP**. Even a datacenter IP is fine. What matters is that it is **fixed, stable and in a supported region**, so don't keep changing it.

### 3. Habits that help

- **One account ↔ one server / one egress IP.** Don't hop between regions or nodes.
- **Never share one account between people**, and don't use it for resale or relaying.
- Pick a region Anthropic supports (e.g. the US).
- Enable `ufw` / the cloud firewall and open only `8787` (or your custom port). **Keep TLS fingerprint pinning and a strong random token.**

### 4. About payment

Use a legitimate payment channel that matches your account's region, and follow the terms of each platform (Anthropic / Apple, etc.). The author's own approach is subscribing through Apple with an overseas bank card that works for it. Refunds are always at each platform's discretion: in the author's experience Apple was willing to refund a first-time case where the account got restricted, but that is **not guaranteed**, so check the current official refund policy.

---

## Quick Start

### 1. Deploy the remote server (Linux VPS)

```bash
git clone https://github.com/melba818/t3-claude-tunnel.git
cd t3-claude-tunnel/deploy/docker

# generate a self-signed TLS cert and a random auth token (use your VPS public IP)
chmod +x manage.sh
./manage.sh init <YOUR_VPS_IP>

# build and start the container (default port 8787)
./manage.sh up

# log in to Claude Code inside the container (or set ANTHROPIC_API_KEY in .env)
./manage.sh claude-login
```

Note the **TLS SHA-256 fingerprint** printed by `init` and **`T3CT_AUTH_TOKEN`** in `deploy/docker/.env`.

### 2. Local install and login (Windows / macOS / Linux)

Requires **Node.js >= 24** (on Windows 10/11 the built-in OpenSSH works, or point `T3CT_OPENSSH_DIR` at a Win32-OpenSSH directory).

```bash
git clone https://github.com/melba818/t3-claude-tunnel.git
cd t3-claude-tunnel
npm install

# log in to your remote server
node packages/cli/bin/t3ct.mjs login wss://<YOUR_VPS_IP>:8787/ws \
  --token <T3CT_AUTH_TOKEN> \
  --fingerprint <TLS_SHA256_FINGERPRINT>

# start the local daemon (reverse tunnel + Local Mux pool)
node packages/cli/bin/t3ct.mjs online
```

On Windows, register a hidden auto-restarting Task Scheduler daemon (starts at logon, exponential-backoff reconnect):

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-windows-service.ps1
```

### 3. Configure T3 Code ACP

Point your custom ACP agent to:

- **Command**: `node`
- **Args**: `["<path-to-repo>/packages/cli/bin/t3ct.mjs", "acp"]`

(If you ran `npm link` in `packages/cli`, use `t3ct` with `["acp"]`.)

---

## Development & Tests

```bash
npm run typecheck
npm test
```

The end-to-end suite uses a `SimulationRunner` (no real Anthropic key needed) and covers protocol validation, the Local Mux pool, incremental fast load, editor MCP passthrough and disconnect withdrawal, tool approvals, ACP elicitation forms, remote image saving, and per-turn token/cost reporting.

---

## Disclaimer

This is an independent open-source tool, not affiliated with Anthropic, Google or T3 Code. You are responsible for making sure your use complies with Anthropic's terms, local law and your cloud provider's policies. The author accepts no liability for account restrictions or losses.

## License & Attribution

Licensed under **Apache-2.0** (see [LICENSE](LICENSE) and [NOTICE](NOTICE)). The reverse execution tunnel, Windows/POSIX SSH host and ACP bridge ideas are adapted in part from [CC Desk Tunnel](https://github.com/sun168567/cc-desk-tunnel).
