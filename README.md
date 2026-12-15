# T3 Claude Tunnel (`t3ct`)

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D24-brightgreen.svg)](https://nodejs.org)

**专为 T3 Code（及 ACP 编辑器）打造的极简远端 Claude Code 隧道与 ACP 桥接组件。**

[English](README.en.md)

---

## 为什么做这个项目？

如果你把 **Claude Code** 部署在海外 Linux VPS 上，但日常只在 **T3 Code**（或 Zed / JetBrains 等支持 ACP 的编辑器）里操作本机 Windows/macOS/Linux 代码，你并不需要庞大的桌面套壳客户端、网页工作台、内置浏览器、文件面板或定时任务。

`t3-claude-tunnel` 只保留最核心的两件事：
1. **远端精简服务端（`packages/server`）**：在 VPS 上驱动官方 `@anthropic-ai/claude-agent-sdk` + SQLite 会话存储（基于 Node 24 内置 `node:sqlite`，零原生 C++ 编译依赖）。
2. **本地守护与 ACP 桥接（`packages/cli` + `packages/tunnel`）**：
   - `t3ct online`：主动向 VPS 建立加密 WSS + HTTP/2 反向执行通道（无需公网 IP / 端口映射），让远端 Claude Code 无缝在本机执行命令、读写文件、调用编辑器 MCP；
   - `t3ct acp`：面向 T3 Code 深度优化的 ACP stdio 服务端。

### 核心特性

- **极简独立架构**：零 Electron、零 React/Vite、零 `node-pty`、零 `@xterm`、零 Puppeteer，独立协议 v1，不再被桌面端版本升级牵制。
- **Local Mux 本地连接池复用**：`t3ct online` 内置本地 WS 预热连接池（默认 `minPool=3` / `maxPool=8`，空闲自动缩容），`t3ct acp` 本地握手仅 **~10ms**，省去每次重新鉴权和建连开销。
- **增量订阅与极速加载**：本地持久化 `seq-cache.json`，`session/load` 携带 `afterSequence` 增量拉取并在空闲槽位命中时本地秒回（遇游标失效自动回退全量）。
- **ACP 体验专项优化**：
  - `initialize` 后台预热建连；
  - `models-cache.json` 持久化缓存，新建会话秒出模型列表；
  - 切换模式 / 模型 / 推理强度时本地即时响应 + 50ms 防抖合并下发（发 prompt 前强制 flush）；
  - 远端工具返回图片自动解码落盘到本地 `pasted/` 并改写 `rawInput`/`locations`，让编辑器直接渲染远程图片；
  - 完整透传编辑器 MCP（`stdio` / `http` / `sse`，例如 T3 Code 的 `delegate_task`），凭证与环境变量不离开本机，断连自动撤回；
  - 支持 ACP `elicitation` 表单问答、工具/计划审批、任务列表转 ACP `plan`、每轮 Token 用量与累计费用上报。

---

## 架构概览

```text
┌──────────────────────────────┐        WSS + HTTP/2 Reverse Tunnel        ┌───────────────────────────────┐
│  本地电脑 (Windows/macOS/Linux) │ ◄─────────────────────────────────────► │       远端 Linux VPS          │
│                              │                                           │                               │
│  T3 Code ──(stdio)──► t3ct acp                                           │   packages/server (Node 24)   │
│                          │                                               │    ├─ WSS Control & Carrier   │
│                  127.0.0.1 Local Mux                                     │    ├─ SQLite Session Store    │
│                          ▼                                               │    ├─ Loopback SSH/MCP Proxy  │
│  t3ct online ──► Local SSH + SessionMcpHub                               │    └─ Claude Agent SDK        │
└──────────────────────────────┘                                           └───────────────────────────────┘
```

---

## 快速开始

### 1. 部署远端服务端（Linux VPS）

```bash
git clone https://github.com/<your-user>/t3-claude-tunnel.git
cd t3-claude-tunnel/deploy/docker

# 生成自签 TLS 证书与随机认证 Token（替换为你的 VPS 公网 IP）
chmod +x manage.sh
./manage.sh init <YOUR_VPS_IP>

# 构建并启动容器（端口默认 8787）
./manage.sh up

# 在容器内登录 Claude Code 账号（或在 .env 中填写 ANTHROPIC_API_KEY）
./manage.sh claude-login
```

记下 `init` 输出的 **TLS SHA-256 指纹** 和 `deploy/docker/.env` 里的 **`T3CT_AUTH_TOKEN`**。

### 2. 本地安装与登录（Windows / macOS / Linux）

要求 **Node.js >= 24**（Windows 10/11 可直接使用系统自带 OpenSSH，或通过 `T3CT_OPENSSH_DIR` 指定 Win32-OpenSSH 目录）。

```bash
git clone https://github.com/<your-user>/t3-claude-tunnel.git
cd t3-claude-tunnel
npm install

# 登录远端服务端
node packages/cli/bin/t3ct.mjs login wss://<YOUR_VPS_IP>:8787/ws \
  --token <T3CT_AUTH_TOKEN> \
  --fingerprint <TLS_SHA256_FINGERPRINT>

# 启动本地守护（含反向执行通道 + Local Mux 连接池）
node packages/cli/bin/t3ct.mjs online
```

Windows 可一键注册隐藏后台计划任务（开机自启 + 断线指数退避重连）：

```powershell
powershell -ExecutionPolicy Bypass -File scripts\install-windows-service.ps1
```

### 3. 在 T3 Code 中配置 ACP

将你的自定义 ACP Agent 命令指向：
- **Command**: `node`
- **Args**: `["<path-to-repo>/packages/cli/bin/t3ct.mjs", "acp"]`

（如果已全局 `npm link` `packages/cli`，可直接配置 `t3ct` + `["acp"]`。）

---

## 本地开发与测试

```bash
npm run typecheck
npm test
```

内置完整端到端测试（使用 `SimulationRunner`，无需真实 Anthropic Key），覆盖协议校验、Local Mux 连接池、增量快载、编辑器 MCP 透传与断连撤回、工具审批、ACP 表单问答、远程图片落盘以及每轮 Token/费用统计。

---

## 致谢与协议

本项目采用 **Apache-2.0** 协议开源（见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)）。反向执行隧道、Windows/POSIX SSH 宿主及 ACP 桥接思路改编自 [CC Desk Tunnel](https://github.com/sun168567/cc-desk-tunnel)。
