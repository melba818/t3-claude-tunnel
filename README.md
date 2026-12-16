<div align="center">

<img src="docs/assets/banner.svg" alt="T3 Claude Tunnel" width="100%"/>

<br/>

[![License](https://img.shields.io/badge/license-Apache--2.0-blue.svg?style=for-the-badge)](LICENSE)
[![Node](https://img.shields.io/badge/node-%3E%3D24-43853d.svg?style=for-the-badge&logo=node.js&logoColor=white)](https://nodejs.org)
[![ACP](https://img.shields.io/badge/protocol-ACP-8b5cf6.svg?style=for-the-badge)](https://agentclientprotocol.com)
[![CI](https://img.shields.io/github/actions/workflow/status/melba818/t3-claude-tunnel/ci.yml?branch=main&style=for-the-badge&label=CI)](https://github.com/melba818/t3-claude-tunnel/actions)
[![Stars](https://img.shields.io/github/stars/melba818/t3-claude-tunnel?style=for-the-badge&logo=github)](https://github.com/melba818/t3-claude-tunnel/stargazers)

**专为 T3 Code（及任意 ACP 编辑器）打造的极简远端 Claude Code 隧道与 ACP 桥接。**
<br/>
Claude Code 跑在远端固定服务器 · 工具调用回到你本机执行 · 编辑器里像本地一样丝滑

[English](README.en.md) · [快速开始](#快速开始) · [架构](#架构概览) · [为什么相对稳定](#为什么相对稳定) · [部署建议](#部署建议)

</div>

---

## 为什么做这个项目？

如果你把 **Claude Code** 部署在海外 Linux VPS 上，但日常只在 **T3 Code**（或 Zed / JetBrains 等支持 ACP 的编辑器）里操作本机代码，你并不需要庞大的桌面套壳客户端、网页工作台、内置浏览器、文件面板或定时任务。

`t3-claude-tunnel` 只保留最核心的两件事：

1. **远端精简服务端（`packages/server`）**：在 VPS 上驱动官方 `@anthropic-ai/claude-agent-sdk` + SQLite 会话存储（基于 Node 24 内置 `node:sqlite`，零原生 C++ 编译依赖）。
2. **本地守护与 ACP 桥接（`packages/cli` + `packages/tunnel`）**：
   - `t3ct online`：主动向 VPS 建立加密 WSS + HTTP/2 **反向**执行通道（无需公网 IP / 端口映射），让远端 Claude Code 无缝在本机执行命令、读写文件、调用编辑器 MCP；
   - `t3ct acp`：面向 T3 Code 深度优化的 ACP stdio 服务端。

## 核心特性

| | |
| --- | --- |
| 🪶 **极简独立** | 零 Electron、零 React/Vite、零 `node-pty`、零 `@xterm`、零 Puppeteer；独立协议 v1，不再被桌面端版本升级牵制 |
| ⚡ **Local Mux 连接池** | `t3ct online` 内置本地 WS 预热池（`minPool=3` / `maxPool=8`，空闲自动缩容），`t3ct acp` 本地握手仅 **~10ms** |
| 🧠 **增量订阅 / 极速加载** | 持久化 `seq-cache.json`，`session/load` 携带 `afterSequence` 增量拉取，空闲槽位命中时本地秒回，游标失效自动回退全量 |
| 🎛️ **ACP 体验专项优化** | 后台预热建连；`models-cache.json` 秒出模型列表；切换模式/模型/强度本地即时响应 + 50ms 防抖合并；远端工具返回的图片自动落盘并改写 `rawInput`/`locations`，编辑器直接渲染 |
| 🔌 **编辑器 MCP 透传** | `stdio` / `http` / `sse`（如 T3 Code 的 `delegate_task`），凭证与环境变量不离开本机，断连自动撤回 |
| 📋 **完整交互** | ACP `elicitation` 表单问答、工具/计划审批、任务列表转 ACP `plan`、每轮 Token 用量与累计费用上报 |

---

## 架构概览

<p align="center">
  <img src="docs/assets/architecture.svg" alt="t3-claude-tunnel architecture" width="100%"/>
</p>

三个关键点：

1. **反向通道**：`t3ct online` 只会**主动向外**连接服务端（WSS 控制 + HTTP/2 载体），本机不开任何入站端口，TLS 指纹固定 + Token 鉴权。
2. **工具在本地执行**：Claude 的 `Bash / Read / Edit / ...` 通过回环 SSH/MCP 代理回到你的电脑上执行，代码和密钥不上传服务器。
3. **只有服务端访问模型 API**：本地电脑从不直连 Anthropic，所有模型请求都从服务端（可选：再经一个固定出口节点）发出。

一次对话的完整时序：

```mermaid
sequenceDiagram
    autonumber
    participant E as T3 Code (ACP 编辑器)
    participant A as t3ct acp
    participant M as Local Mux (127.0.0.1)
    participant S as 远端 server (VPS)
    participant C as Claude Agent SDK
    participant L as t3ct online (本机执行端)

    E->>A: session/prompt (stdio)
    A->>M: 复用预热连接 (~10ms)
    M->>S: WSS: session.prompt
    S->>C: 驱动 Claude Code
    C-->>S: 流式输出 / 需要执行工具
    S-->>E: 流式事件 (经 Mux / ACP)
    C->>S: 工具调用 (Bash / Read / Edit)
    S->>L: 经反向通道下发 (回环 SSH / MCP)
    L-->>S: 在本机执行并返回结果 (图片自动落盘)
    S->>C: 工具结果
    C-->>S: 最终回复 + Token / 费用
    S-->>E: 完成 (afterSequence 增量可续传)
```

---

## 为什么相对稳定

> [!IMPORTANT]
> 以下是设计层面的"降低风险因素"，**不是**任何形式的"保证不封号"。账号是否被限制完全取决于 Anthropic 的策略，请务必遵守其[服务条款](https://www.anthropic.com/legal/consumer-terms)与支持地区政策，只使用你自己的账号。

很多封号/风控问题其实来自**账号环境不稳定**，而这个架构天然规避了其中几类：

| 常见风险因素 | 直接在本机跑 Claude Code | 使用 t3-claude-tunnel |
| --- | --- | --- |
| 出口 IP 频繁变化（换网络、开关代理、节点漂移） | ❌ 经常出现 | ✅ 只有服务端一个固定出口 IP |
| 多地区登录 / 多设备同时登录 | ❌ 容易 | ✅ 账号登录态只存在于一台服务器 |
| 本机网络质量差导致频繁断线重试 | ❌ 影响请求模式 | ✅ 服务器网络稳定，本机断线只影响通道，不影响模型请求 |
| 使用方式异常（逆向接口、转售 Token、账号共享） | — | ✅ 使用**官方** Claude Code / Agent SDK，行为与正常使用一致；不做逆向、不转发 Token |
| 凭证泄漏到多台电脑 | ❌ 每台机器都要登录 | ✅ 登录凭证只在服务端，本机只持有隧道 Token |

一句话：**让 Claude 官方看到的始终是"一台固定的、网络稳定的服务器"在用一个账号**，而不是一台会换网络的笔记本。

---

## 部署建议

### 1. 白嫖 / 低成本：Google Cloud

- **Always Free**：`e2-micro`（美国区域 `us-west1` / `us-central1` / `us-east1`）每月免费，但只有 1 GB 内存，建议**加 2 GB swap**；也可以用赠金开 `e2-small` / `e2-medium`。
- **赠金**：新用户有 Google Cloud 试用额度；**Google AI Pro 订阅用户可通过 Google Developer Program 权益获得每月约 \$10 的 Google Cloud 赠金**（具体额度和条件以官方当前政策为准），足够跑一台小规格的美国 VM。
- **最省事**：直接把 `t3-claude-tunnel` 服务端部署在 GCP 美国区域的 VM 上，出口 IP 天然就是 Google 的 IP，无需任何链式代理。

### 2. 自有美国服务器 + 链式代理（固定 Google 出口 IP）

如果你已经有一台美国 VPS，也可以让服务端容器的出站流量**链式转发到一个 Google Cloud 出口节点**：

```text
Claude Code (你的美国 VPS) ──HTTPS_PROXY──► 代理节点 (GCP 美国 VM，Google 出口 IP) ──► Anthropic API
```

1. 在 GCP VM 上起一个 **HTTP(S) 代理**（Claude Code 目前只识别 `HTTP(S)_PROXY`，**不支持 SOCKS**；若你的链式代理软件只给 SOCKS，请再包一层 HTTP 入站）。
2. 在你的美国 VPS 上让代理客户端监听本机端口（例如 `127.0.0.1:7890`），出站走 GCP 节点。
3. 在 `deploy/docker/.env` 中配置：

```bash
HTTPS_PROXY=http://host.docker.internal:7890
HTTP_PROXY=http://host.docker.internal:7890
NO_PROXY=127.0.0.1,localhost,::1
```

4. `./manage.sh up` 重启即可（`compose.yaml` 已带 `host.docker.internal` 映射与代理透传）。

> **作者实测**：Claude Code 使用 **Google 出口 IP 比较稳定**；即使是机房（数据中心）IP 也无所谓，关键是**固定、稳定、地区合规**，不要频繁换。

### 3. 日常使用习惯

- **一个账号固定一台服务器 / 一个出口 IP**，不要来回切换地区或节点。
- **不要多人共享同一账号**，不要拿来做转售 / 中转。
- 服务器所在地区选 Anthropic 支持的地区（例如美国）。
- 开启 `ufw` / 云防火墙，仅放行 `8787`（或你自定义的端口），并**务必保留 TLS 指纹校验与强随机 Token**。

### 4. 关于付款

请使用**正规、与账号地区一致**的付款渠道，并遵守所用平台（Anthropic / Apple 等）的条款。作者个人的做法是通过 **Apple 订阅**，绑定可用的海外银行卡支付。退款始终由各平台自行决定：作者的经验是，首次遇到账号被限制时 Apple 愿意走退款（仅退款），但这**不是保证**，请以 Apple / Anthropic 当前官方退款政策为准。

---

## 快速开始

### 1. 部署远端服务端（Linux VPS）

```bash
git clone https://github.com/melba818/t3-claude-tunnel.git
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
git clone https://github.com/melba818/t3-claude-tunnel.git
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

## 免责声明

本项目是独立的开源工具，与 Anthropic、Google、T3 Code 无隶属关系。请自行确保你的使用符合 Anthropic 的服务条款、所在地法律法规及云厂商政策。作者不对任何账号限制或损失负责。

## 致谢与协议

本项目采用 **Apache-2.0** 协议开源（见 [LICENSE](LICENSE) 与 [NOTICE](NOTICE)）。反向执行隧道、Windows/POSIX SSH 宿主及 ACP 桥接思路改编自 [CC Desk Tunnel](https://github.com/sun168567/cc-desk-tunnel)。
