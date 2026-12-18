import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import type { Duplex } from 'node:stream';
import type { McpHttpServerConfig } from '@anthropic-ai/claude-agent-sdk';
import { WebSocket, WebSocketServer } from 'ws';
import {
  MAX_FRAME_BYTES,
  PROTOCOL_VERSION,
  TUNNEL_CLOSE,
  clientMessageSchema,
  type ActiveRun,
  type ClientMessage,
  type Device,
  type DevicePlatform,
  type McpServerSummary,
  type ServerMessage,
} from '@t3-claude-tunnel/protocol';
import {
  ClaudeCodeRunner,
  SIMULATION_MODELS,
  SimulationRunner,
  type ApprovalDecision,
  type Runner,
} from './claude.ts';
import type { ServerConfig } from './config.ts';
import { Store } from './store.ts';
import { DeviceDoor } from './tunnel.ts';

interface Peer {
  id: string;
  ws: WebSocket;
  authed: boolean;
  deviceId?: string;
  deviceName?: string;
  platform?: DevicePlatform;
  tunnelSecret?: string;
  subscribedSessions: Set<string>;
  mcps: McpServerSummary[];
}

interface PendingApproval {
  approvalId: string;
  runId: string;
  resolve: (decision: ApprovalDecision) => void;
}

interface LiveRun {
  id: string;
  sessionId: string;
  controller: AbortController;
  approvals: Map<string, PendingApproval>;
  status: ActiveRun;
}

interface SessionMcpRegistration {
  peer: Peer;
  deviceId: string;
  registrationId: string;
  servers: string[];
}

function safeEqual(a: string, b: string): boolean {
  const ba = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ba.length !== bb.length) return false;
  return timingSafeEqual(ba, bb);
}

export class TunnelServer {
  readonly config: ServerConfig;
  readonly store: Store;
  readonly runner: Runner;
  readonly serverDeviceId = 'server';
  readonly wss: WebSocketServer;

  private peers = new Map<string, Peer>();
  private doors = new Map<string, DeviceDoor>(); // deviceId -> DeviceDoor
  private runs = new Map<string, LiveRun>(); // sessionId -> LiveRun
  private sessionMcps = new Map<string, SessionMcpRegistration>(); // sessionId -> reg
  private heartbeat: ReturnType<typeof setInterval>;
  private pruneTimer: ReturnType<typeof setInterval>;

  constructor(config: ServerConfig, options: { store?: Store; runner?: Runner } = {}) {
    this.config = config;
    this.store = options.store ?? new Store(`${config.dataDir}/state.sqlite`);
    this.runner =
      options.runner ??
      (config.adapter === 'simulation' ? new SimulationRunner() : new ClaudeCodeRunner());
    this.wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
    this.wss.on('connection', (ws) => this.onConnection(ws));
    this.heartbeat = setInterval(() => {
      for (const peer of this.peers.values()) {
        if (peer.ws.readyState === WebSocket.OPEN) peer.ws.ping();
      }
    }, 25_000);
    this.heartbeat.unref?.();
    this.store.pruneEmptyProbeSessions();
    this.pruneTimer = setInterval(() => {
      this.store.pruneEmptyProbeSessions(24 * 60 * 60 * 1000, new Set(this.runs.keys()));
    }, 60 * 60 * 1000);
    this.pruneTimer.unref?.();
  }

  handleUpgrade(req: IncomingMessage, socket: Duplex, head: Buffer) {
    this.wss.handleUpgrade(req, socket, head, (ws) => this.wss.emit('connection', ws));
  }

  private send(ws: WebSocket, msg: ServerMessage) {
    if (ws.readyState === WebSocket.OPEN) ws.send(JSON.stringify(msg));
  }

  private broadcast(msg: ServerMessage) {
    const raw = JSON.stringify(msg);
    for (const peer of this.peers.values()) {
      if (peer.authed && peer.ws.readyState === WebSocket.OPEN) peer.ws.send(raw);
    }
  }

  private broadcastSession(sessionId: string, msg: ServerMessage) {
    const raw = JSON.stringify(msg);
    for (const peer of this.peers.values()) {
      if (
        peer.authed &&
        peer.subscribedSessions.has(sessionId) &&
        peer.ws.readyState === WebSocket.OPEN
      ) {
        peer.ws.send(raw);
      }
    }
  }

  private activeRunMap(): Map<string, ActiveRun> {
    const map = new Map<string, ActiveRun>();
    for (const [sid, run] of this.runs) map.set(sid, run.status);
    return map;
  }

  private deviceList(): Device[] {
    const byId = new Map<string, Device>();
    for (const peer of this.peers.values()) {
      if (!peer.authed || !peer.deviceId) continue;
      const door = this.doors.get(peer.deviceId);
      const existing = byId.get(peer.deviceId);
      byId.set(peer.deviceId, {
        id: peer.deviceId,
        name: peer.deviceName || existing?.name || peer.deviceId,
        platform: peer.platform ?? existing?.platform,
        ready: Boolean(door?.ready),
        mcps: peer.mcps.length ? peer.mcps : existing?.mcps,
      });
    }
    return [...byId.values()];
  }

  private announceDevices() {
    this.broadcast({ type: 'devices', devices: this.deviceList() });
  }

  private onConnection(ws: WebSocket) {
    const peer: Peer = {
      id: randomUUID().slice(0, 8),
      ws,
      authed: false,
      subscribedSessions: new Set(),
      mcps: [],
    };

    const onMessage = (raw: Buffer | string) => {
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }

      // Check if this connection is upgrading into a reverse HTTP/2 tunnel carrier.
      if (
        !peer.authed &&
        parsedJson &&
        typeof parsedJson === 'object' &&
        (parsedJson as { type?: string }).type === 'tunnel.carrier'
      ) {
        ws.off('message', onMessage);
        this.handleCarrier(ws, parsedJson as { connectionId?: string; secret?: string });
        return;
      }

      const result = clientMessageSchema.safeParse(parsedJson);
      if (!result.success) {
        const reqId =
          parsedJson && typeof parsedJson === 'object'
            ? (parsedJson as { requestId?: string }).requestId
            : undefined;
        if (reqId) {
          this.send(ws, {
            type: 'response',
            requestId: reqId,
            ok: false,
            code: 'bad_request',
            message: result.error.issues[0]?.message ?? 'Invalid command',
          });
        }
        return;
      }
      void this.handleMessage(peer, result.data);
    };

    ws.on('message', onMessage);
    ws.once('close', () => this.onDisconnect(peer));
    ws.once('error', () => {});
  }

  private handleCarrier(ws: WebSocket, frame: { connectionId?: string; secret?: string }) {
    const owner = frame.connectionId ? this.peers.get(frame.connectionId) : undefined;
    if (
      !owner ||
      !owner.deviceId ||
      !owner.tunnelSecret ||
      !frame.secret ||
      !safeEqual(owner.tunnelSecret, frame.secret)
    ) {
      ws.close(TUNNEL_CLOSE.refused, 'Invalid carrier credentials');
      return;
    }
    let door = this.doors.get(owner.deviceId);
    if (!door) {
      door = new DeviceDoor(owner.deviceId);
      this.doors.set(owner.deviceId, door);
    }
    // Attach HTTP/2 stream synchronously before any async tick so the client's initial SETTINGS frame is never lost.
    door.attachCarrier(ws, () => this.announceDevices());
    void door.ensureListeners().then(() => this.announceDevices());
  }

  private onDisconnect(peer: Peer) {
    if (!this.peers.delete(peer.id)) return;
    // Clean up any session MCP registrations owned by this peer.
    for (const [sid, reg] of [...this.sessionMcps.entries()]) {
      if (reg.peer === peer) this.sessionMcps.delete(sid);
    }
    // If no other peer holds the same device's tunnel, keep door until carrier drops.
    this.announceDevices();
  }

  private async handleMessage(peer: Peer, msg: ClientMessage) {
    if (!peer.authed) {
      if (msg.type !== 'auth') {
        this.send(peer.ws, {
          type: 'connection.error',
          code: 'unauthorized',
          message: 'Authentication required',
        });
        peer.ws.close(4001, 'Unauthorized');
        return;
      }
      if (msg.protocolVersion !== PROTOCOL_VERSION) {
        this.send(peer.ws, {
          type: 'connection.error',
          code: 'version_mismatch',
          message: `Protocol mismatch: server expects v${PROTOCOL_VERSION}, client sent v${msg.protocolVersion}`,
          service: this.config.version,
        });
        peer.ws.close(4002, 'Protocol mismatch');
        return;
      }
      if (!safeEqual(msg.token, this.config.token)) {
        this.send(peer.ws, {
          type: 'connection.error',
          code: 'unauthorized',
          message: 'Invalid authentication token',
        });
        peer.ws.close(4001, 'Unauthorized');
        return;
      }
      peer.authed = true;
      peer.deviceName = msg.deviceName;
      peer.platform = msg.platform;
      peer.tunnelSecret = randomBytes(32).toString('hex');
      this.peers.set(peer.id, peer);
      this.send(peer.ws, {
        type: 'ready',
        connectionId: peer.id,
        serverDeviceId: this.serverDeviceId,
        version: this.config.version,
        adapter: this.runner.adapter,
        sessions: this.store.listSessions(this.activeRunMap()),
        tunnelSecret: peer.tunnelSecret,
      });
      this.send(peer.ws, { type: 'devices', devices: this.deviceList() });
      return;
    }

    try {
      switch (msg.type) {
        case 'device':
          peer.deviceId = msg.id;
          this.announceDevices();
          return;

        case 'tunnel.ready': {
          if (!peer.deviceId) return;
          let door = this.doors.get(peer.deviceId);
          if (!door) {
            door = new DeviceDoor(peer.deviceId);
            this.doors.set(peer.deviceId, door);
          }
          door.credentials = {
            user: msg.user,
            platform: msg.platform,
            shells: msg.shells,
            hostPublicKey: msg.hostPublicKey,
            privateKey: msg.privateKey,
          };
          await door.ensureListeners();
          this.announceDevices();
          return;
        }

        case 'mcp.offer':
          peer.mcps = msg.servers;
          this.announceDevices();
          return;

        case 'session.create': {
          const session = this.store.createSession({
            title: msg.title,
            autoTitle: msg.autoTitle,
            projectPath: msg.projectPath,
            deviceId: peer.deviceId,
            deviceName: peer.deviceName,
          });
          peer.subscribedSessions.add(session.id);
          this.broadcast({ type: 'session.updated', session });
          this.send(peer.ws, {
            type: 'response',
            requestId: msg.requestId,
            ok: true,
            sessionId: session.id,
          });
          return;
        }

        case 'session.subscribe': {
          const snap = this.store.snapshot(
            msg.sessionId,
            msg.afterSequence ?? 0,
            this.runs.get(msg.sessionId)?.status ?? null,
          );
          peer.subscribedSessions.add(msg.sessionId);
          const payload: ServerMessage = {
            type: 'session.snapshot',
            requestId: msg.requestId,
            session: snap.session,
            events: snap.events,
            lastSequence: snap.lastSequence,
          };
          const serialized = JSON.stringify(payload);
          if (Buffer.byteLength(serialized, 'utf8') < MAX_FRAME_BYTES - 4096) {
            this.send(peer.ws, payload);
          } else {
            // Chunk oversized snapshots cleanly within MAX_FRAME_BYTES.
            const wrapped = JSON.stringify([payload]);
            const chunkSize = 180 * 1024;
            for (let i = 0; i < wrapped.length; i += chunkSize) {
              const last = i + chunkSize >= wrapped.length;
              this.send(peer.ws, {
                type: 'session.history.part',
                requestId: msg.requestId,
                sessionId: msg.sessionId,
                data: wrapped.slice(i, i + chunkSize),
                last,
              });
            }
          }
          return;
        }

        case 'session.history.next':
          return;

        case 'session.configure': {
          const updated = this.store.updateSession(
            msg.sessionId,
            {
              ...(msg.permissionMode !== undefined ? { permissionMode: msg.permissionMode } : {}),
              ...('model' in msg ? { model: msg.model } : {}),
              ...('effort' in msg ? { effort: msg.effort } : {}),
            },
            this.runs.get(msg.sessionId)?.status ?? null,
          );
          if (!updated) throw Object.assign(new Error('Session not found'), { code: 'not_found' });
          this.broadcast({ type: 'session.updated', session: updated });
          this.send(peer.ws, { type: 'response', requestId: msg.requestId, ok: true });
          return;
        }

        case 'session.status': {
          const models = this.runner.adapter === 'simulation' ? SIMULATION_MODELS : [];
          if (models.length) {
            const event = this.store.appendEvent(msg.sessionId, {
              type: 'native.capabilities',
              models,
            });
            this.broadcastSession(msg.sessionId, { type: 'session.event', event });
          }
          this.send(peer.ws, { type: 'response', requestId: msg.requestId, ok: true, models });
          return;
        }

        case 'session.stats': {
          const costUsd = this.store.sessionCostUsd(msg.sessionId);
          this.send(peer.ws, { type: 'response', requestId: msg.requestId, ok: true, costUsd });
          return;
        }

        case 'session.mcp': {
          if (msg.servers.length && msg.registrationId && peer.deviceId) {
            this.sessionMcps.set(msg.sessionId, {
              peer,
              deviceId: peer.deviceId,
              registrationId: msg.registrationId,
              servers: msg.servers,
            });
          } else {
            const old = this.sessionMcps.get(msg.sessionId);
            if (!old || !msg.registrationId || old.registrationId === msg.registrationId) {
              this.sessionMcps.delete(msg.sessionId);
            }
          }
          this.send(peer.ws, { type: 'response', requestId: msg.requestId, ok: true });
          return;
        }

        case 'message.send': {
          this.startTurn(peer, msg.sessionId, msg.requestId, msg.text);
          this.send(peer.ws, { type: 'response', requestId: msg.requestId, ok: true });
          return;
        }

        case 'run.cancel': {
          const run = this.runs.get(msg.sessionId);
          if (run && run.id === msg.runId) {
            run.controller.abort();
            for (const pending of run.approvals.values()) pending.resolve({ allowed: false });
            run.approvals.clear();
          }
          this.send(peer.ws, { type: 'response', requestId: msg.requestId, ok: true });
          return;
        }

        case 'approval.reply': {
          const run = this.runs.get(msg.sessionId);
          const pending = run && run.id === msg.runId ? run.approvals.get(msg.approvalId) : undefined;
          if (!run || !pending) {
            this.send(peer.ws, {
              type: 'response',
              requestId: msg.requestId,
              ok: false,
              code: 'not_found',
              message: 'Approval not pending',
            });
            return;
          }
          run.approvals.delete(msg.approvalId);
          if (msg.plan?.mode) {
            const updated = this.store.updateSession(
              msg.sessionId,
              { permissionMode: msg.plan.mode },
              run.status,
            );
            if (updated) this.broadcast({ type: 'session.updated', session: updated });
          }
          const resolvedEv = this.store.appendEvent(
            msg.sessionId,
            { type: 'approval.resolved', approvalId: msg.approvalId, allowed: msg.allowed },
            run.id,
          );
          this.broadcastSession(msg.sessionId, { type: 'session.event', event: resolvedEv });
          pending.resolve({ allowed: msg.allowed, answers: msg.answers, plan: msg.plan });
          this.send(peer.ws, { type: 'response', requestId: msg.requestId, ok: true });
          return;
        }
      }
    } catch (error) {
      const requestId = 'requestId' in msg ? msg.requestId : undefined;
      if (requestId) {
        this.send(peer.ws, {
          type: 'response',
          requestId,
          ok: false,
          code: (error as { code?: string })?.code ?? 'internal_error',
          message: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }

  private buildSessionMcpConfig(sessionId: string): Record<string, McpHttpServerConfig> | undefined {
    const reg = this.sessionMcps.get(sessionId);
    if (!reg || !reg.servers.length) return undefined;
    const door = this.doors.get(reg.deviceId);
    if (!door || !door.mcpPort) return undefined;
    const result: Record<string, McpHttpServerConfig> = {};
    for (const name of reg.servers) {
      result[name] = {
        type: 'http',
        url: `http://127.0.0.1:${door.mcpPort}/mcp/${encodeURIComponent(sessionId)}/${encodeURIComponent(name)}`,
      };
    }
    return result;
  }

  private startTurn(peer: Peer, sessionId: string, messageId: string, text: string) {
    const session = this.store.getSession(sessionId);
    if (!session) throw Object.assign(new Error('Session not found'), { code: 'not_found' });
    if (this.runs.has(sessionId)) {
      throw Object.assign(new Error('A run is already active for this session'), { code: 'busy' });
    }
    peer.subscribedSessions.add(sessionId);

    const runId = randomUUID();
    const controller = new AbortController();
    const live: LiveRun = {
      id: runId,
      sessionId,
      controller,
      approvals: new Map(),
      status: { id: runId, status: 'running' },
    };
    this.runs.set(sessionId, live);

    const emitEvent = (payload: Parameters<Store['appendEvent']>[1]) => {
      const event = this.store.appendEvent(sessionId, payload, runId);
      this.broadcastSession(sessionId, { type: 'session.event', event });
    };

    const publishSession = (activeRun: ActiveRun | null) => {
      const s = this.store.getSession(sessionId, activeRun);
      if (s) this.broadcast({ type: 'session.updated', session: s });
    };

    emitEvent({ type: 'message.user', messageId, text });
    emitEvent({ type: 'run.status', status: 'running' });
    publishSession(live.status);

    const door = session.device?.id ? this.doors.get(session.device.id) : undefined;
    const ssh = door?.ready ? door.createSessionSsh('local') : undefined;
    const mcpServers = this.buildSessionMcpConfig(sessionId);

    void (async () => {
      try {
        await this.runner.runTurn(
          {
            sessionId,
            nativeSessionId: this.store.getNativeSessionId(sessionId),
            messageId,
            text,
            projectPath: session.projectPath,
            permissionMode: session.permissionMode,
            model: session.model,
            effort: session.effort,
            signal: controller.signal,
            ssh,
            ...(door?.credentials
              ? {
                  device: {
                    name: session.device?.name || door.deviceId,
                    platform: door.credentials.platform,
                    shells: door.credentials.shells,
                  },
                }
              : {}),
            mcpServers,
            claudePath: this.config.claudePath,
          },
          {
            onEvent: emitEvent,
            onFragment: (payload) => {
              this.broadcastSession(sessionId, {
                type: 'session.fragment',
                sessionId,
                runId,
                payload,
              });
            },
            onNativeSession: (nativeSessionId) => {
              this.store.updateSession(sessionId, { nativeSessionId }, live.status);
            },
            onTurnStats: (stats) => {
              this.store.recordTurnStats(sessionId, stats);
              emitEvent({ type: 'turn.stats', ...stats });
            },
            requestApproval: (toolId, reason) =>
              new Promise<ApprovalDecision>((resolve) => {
                const approvalId = randomUUID();
                live.approvals.set(approvalId, { approvalId, runId, resolve });
                live.status = { id: runId, status: 'awaiting_approval' };
                emitEvent({
                  type: 'approval.requested',
                  approvalId,
                  toolId,
                  ...(reason ? { reason } : {}),
                });
                emitEvent({ type: 'run.status', status: 'awaiting_approval' });
                publishSession(live.status);
              }).then((decision) => {
                live.status = { id: runId, status: 'running' };
                emitEvent({ type: 'run.status', status: 'running' });
                publishSession(live.status);
                return decision;
              }),
          },
        );
        const finalStatus = controller.signal.aborted ? 'cancelled' : 'completed';
        emitEvent({ type: 'run.status', status: finalStatus });
      } catch (error) {
        if (controller.signal.aborted) {
          emitEvent({ type: 'run.status', status: 'cancelled' });
        } else {
          emitEvent({
            type: 'run.error',
            message: error instanceof Error ? error.message : String(error),
          });
          emitEvent({ type: 'run.status', status: 'failed' });
        }
      } finally {
        ssh?.cleanup();
        this.runs.delete(sessionId);
        publishSession(null);
      }
    })();
  }

  async close() {
    clearInterval(this.heartbeat);
    clearInterval(this.pruneTimer);
    for (const run of this.runs.values()) {
      run.controller.abort();
      for (const pending of run.approvals.values()) pending.resolve({ allowed: false });
    }
    this.runs.clear();
    await Promise.allSettled([...this.doors.values()].map((door) => door.close()));
    this.doors.clear();
    for (const peer of this.peers.values()) peer.ws.terminate();
    this.peers.clear();
    await new Promise<void>((resolve) => this.wss.close(() => resolve()));
    this.store.close();
  }
}
