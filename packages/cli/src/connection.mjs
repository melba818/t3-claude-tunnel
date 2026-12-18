import { randomBytes, randomUUID } from 'node:crypto';
import { EventEmitter } from 'node:events';
import { createServer } from 'node:http';
import { hostname } from 'node:os';
import { WebSocket, WebSocketServer } from 'ws';
import { MAX_FRAME_BYTES, PROTOCOL_VERSION } from '@t3-claude-tunnel/protocol';
import { openBridge } from '@t3-claude-tunnel/tunnel';
import { readSeqCacheFile, writeSeqCacheMerged } from './config.mjs';
import { components } from './runtime.mjs';

export function proxyFor(url, env = process.env) {
  const { hostname: host } = new URL(url);
  const bypass = (env.no_proxy ?? env.NO_PROXY ?? '')
    .split(',')
    .map((entry) => entry.trim().replace(/^\*?\./, ''))
    .filter(Boolean);
  if (
    ['localhost', '127.0.0.1', '[::1]'].includes(host) ||
    bypass.some((entry) => entry === '*' || host === entry || host.endsWith(`.${entry}`))
  )
    return 'DIRECT';
  const proxy = env.https_proxy ?? env.HTTPS_PROXY ?? env.all_proxy ?? env.ALL_PROXY;
  if (!proxy) return 'DIRECT';
  try {
    const address = new URL(proxy);
    return address.protocol === 'http:'
      ? `PROXY ${address.hostname}:${address.port || 80}`
      : 'DIRECT';
  } catch {
    return 'DIRECT';
  }
}

// Local loopback WebSocket multiplexer run inside `t3ct online`.
// Keeps a warm pool of authenticated upstream connections so `t3ct acp` connects in ~10ms,
// caches per-session sequence numbers for fastLoad incremental catch-up, bridges local editor MCP
// registrations into the daemon's SessionMcpHub, and automatically cleans up on client disconnect.
export async function createLocalMux(seqCachePath, options = {}) {
  const MIN_POOL = Math.max(1, options.minPool ?? 3);
  const MAX_POOL = Math.max(MIN_POOL, options.maxPool ?? 8);
  const IDLE_TRIM_MS = options.idleTrimMs ?? 5 * 60 * 1000;
  const openExtra = typeof options.openExtra === 'function' ? options.openExtra : null;
  const mcpHub = options.mcpHub ?? null;

  const token = randomBytes(32).toString('hex');
  const server = createServer();
  const wss = new WebSocketServer({ noServer: true, maxPayload: MAX_FRAME_BYTES });
  const slots = [];
  const seqCache = readSeqCacheFile(seqCachePath);

  let seqSaveTimer;
  const flushSeqCache = () => {
    if (!seqCachePath) return;
    try {
      while (seqCache.size > 500) {
        const oldest = seqCache.keys().next().value;
        if (oldest === undefined) break;
        seqCache.delete(oldest);
      }
      writeSeqCacheMerged(seqCachePath, seqCache, { maxEntries: 500 });
    } catch {}
  };

  const recordSeq = (sid, seq) => {
    if (typeof sid !== 'string' || !sid || !Number.isInteger(seq) || seq <= 1) return;
    if ((seqCache.get(sid) ?? -1) >= seq) return;
    seqCache.delete(sid);
    seqCache.set(sid, seq);
    if (!seqSaveTimer) {
      seqSaveTimer = setTimeout(() => {
        seqSaveTimer = undefined;
        flushSeqCache();
      }, 500);
      seqSaveTimer.unref?.();
    }
  };

  let closing = false;
  let openingExtras = 0;
  let refillTimer;

  const liveSlots = () => slots.filter((s) => s.service && !s.service.ended);
  const findFreeSlot = () => slots.find((s) => !s.client && s.service && !s.service.ended);

  const withdrawClientMcps = (slot) => {
    if (slot.localMcpSessions?.size) {
      for (const sid of slot.localMcpSessions) void mcpHub?.closeSession(sid).catch(() => {});
      slot.localMcpSessions.clear();
    }
    if (!slot.clientMcps?.size) return;
    const regs = [...slot.clientMcps.entries()];
    slot.clientMcps.clear();
    if (!slot.service || slot.service.ended) return;
    for (const [sessionId, registrationId] of regs) {
      slot.service.send({
        type: 'session.mcp',
        requestId: randomUUID(),
        sessionId,
        registrationId,
        servers: [],
      });
    }
  };

  const closeClient = (slot, reason = 'upstream_closed') => {
    const ws = slot.client;
    slot.client = null;
    withdrawClientMcps(slot);
    if (ws) {
      try {
        ws.close(1013, reason);
      } catch {}
    }
  };

  const removeSlot = (slot) => {
    if (slot.trimTimer) {
      clearTimeout(slot.trimTimer);
      slot.trimTimer = undefined;
    }
    slot.detach?.();
    slot.detach = null;
    closeClient(slot, 'upstream_closed');
    const idx = slots.indexOf(slot);
    if (idx !== -1) slots.splice(idx, 1);
  };

  const scheduleTrim = (slot) => {
    if (slot.primary || slot.client || slot.trimTimer) return;
    if (liveSlots().length <= MIN_POOL) return;
    slot.trimTimer = setTimeout(() => {
      slot.trimTimer = undefined;
      if (closing || slot.primary || slot.client) return;
      if (liveSlots().length <= MIN_POOL) return;
      const svc = slot.service;
      removeSlot(slot);
      svc?.close?.().catch(() => {});
    }, IDLE_TRIM_MS);
    slot.trimTimer.unref?.();
  };

  const addSlot = (service, primary) => {
    const slot = {
      service,
      primary,
      client: null,
      clientMcps: new Map(),
      localMcpSessions: new Set(),
      activeSubscribedSession: null,
      detach: null,
      trimTimer: undefined,
    };
    const onMessage = (message) => {
      if (message.type === 'session.snapshot') {
        const sid = message.session?.id;
        if (sid) slot.activeSubscribedSession = sid;
      } else if (message.type === 'session.history.part' && message.last && message.sessionId)
        slot.activeSubscribedSession = message.sessionId;
      else if (message.type === 'response' && message.ok && message.sessionId)
        slot.activeSubscribedSession = message.sessionId;
      const ws = slot.client;
      if (!ws || ws.readyState !== WebSocket.OPEN) {
        if (message.type === 'session.event' && message.event?.sessionId === slot.activeSubscribedSession) {
          slot.activeSubscribedSession = null;
        }
        return;
      }
      if (message.type === 'session.event' && typeof message.event?.sequence === 'number')
        recordSeq(message.event.sessionId, message.event.sequence);
      else if (
        message.type === 'session.snapshot' &&
        message.session?.id &&
        typeof message.lastSequence === 'number'
      )
        recordSeq(message.session.id, message.lastSequence);
      ws.send(JSON.stringify(message));
    };
    const onEnd = () => {
      removeSlot(slot);
      if (!closing && !primary) scheduleRefill(1500);
    };
    service.on('message', onMessage);
    service.once('end', onEnd);
    slot.detach = () => {
      service.off('message', onMessage);
      service.off('end', onEnd);
    };
    if (primary) slots.unshift(slot);
    else slots.push(slot);
    scheduleTrim(slot);
    return slot;
  };

  const scheduleRefill = (delayMs = 200) => {
    if (closing || !openExtra) return;
    if (refillTimer) return;
    refillTimer = setTimeout(() => {
      refillTimer = undefined;
      ensureWarmPool();
    }, delayMs);
    refillTimer.unref?.();
  };

  const ensureWarmPool = () => {
    if (closing || !openExtra) return;
    const live = liveSlots();
    if (!live.some((s) => s.primary)) return;
    const busy = live.filter((s) => s.client).length;
    const target = Math.min(MAX_POOL, Math.max(MIN_POOL, busy + 1));
    const needed = target - (live.length + openingExtras);
    for (let i = 0; i < needed; i++) {
      openingExtras++;
      openExtra()
        .then((svc) => {
          openingExtras--;
          if (closing) return svc?.close?.().catch(() => {});
          if (svc && !svc.ended) addSlot(svc, false);
          ensureWarmPool();
        })
        .catch(() => {
          openingExtras--;
          scheduleRefill(5000);
        });
    }
  };

  const attach = (service) => {
    for (const old of [...slots]) if (old.primary) removeSlot(old);
    if (!service) return;
    addSlot(service, true);
    scheduleRefill(300);
  };

  server.on('upgrade', (request, socket, head) => {
    if (request.url !== `/mux/${token}` || !liveSlots().length) {
      socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
      return;
    }
    if (!findFreeSlot()) {
      scheduleRefill(50);
      socket.end('HTTP/1.1 503 Service Unavailable\r\nConnection: close\r\n\r\n');
      return;
    }
    wss.handleUpgrade(request, socket, head, (ws) => wss.emit('connection', ws));
  });

  wss.on('connection', (ws) => {
    const slot = findFreeSlot();
    if (!slot) {
      scheduleRefill(50);
      ws.close(1013, 'mux_full');
      return;
    }
    if (slot.trimTimer) {
      clearTimeout(slot.trimTimer);
      slot.trimTimer = undefined;
    }
    slot.client = ws;
    slot.clientMcps.clear();
    slot.localMcpSessions.clear();
    ensureWarmPool();

    ws.send(JSON.stringify({ type: 'devices', devices: slot.service.devices }));
    ws.send(
      JSON.stringify({
        type: 'ready',
        url: slot.service.url,
        connectionId: slot.service.connectionId,
        serverDeviceId: slot.service.serverDeviceId,
        version: slot.service.version,
        adapter: slot.service.adapter,
        sessions: [...slot.service.sessions.values()],
      }),
    );

    ws.on('message', (raw) => {
      if (!slot.service || slot.service.ended) return ws.close(1013, 'upstream_closed');
      let msg;
      try {
        msg = JSON.parse(raw.toString('utf8'));
      } catch {
        return;
      }
      if (!msg || typeof msg !== 'object' || typeof msg.type !== 'string') return;

      // Local-only editor MCP registration into the daemon's SessionMcpHub (secrets never leave 127.0.0.1).
      if (msg.type === 'mux.mcp.register') {
        void (async () => {
          try {
            if (!mcpHub) throw new Error('Local MCP hub unavailable');
            const names = await mcpHub.registerSession(msg.sessionId, msg.servers ?? [], {
              cwd: msg.cwd,
            });
            if (names.length) slot.localMcpSessions.add(msg.sessionId);
            else slot.localMcpSessions.delete(msg.sessionId);
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(JSON.stringify({ type: 'response', requestId: msg.requestId, ok: true, names }));
            }
          } catch (error) {
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(
                JSON.stringify({
                  type: 'response',
                  requestId: msg.requestId,
                  ok: false,
                  message: error instanceof Error ? error.message : String(error),
                }),
              );
            }
          }
        })();
        return;
      }

      if (msg.type === 'mux.mcp.close') {
        slot.localMcpSessions.delete(msg.sessionId);
        void mcpHub?.closeSession(msg.sessionId).catch(() => {});
        if (msg.requestId && ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'response', requestId: msg.requestId, ok: true }));
        }
        return;
      }

      if (
        msg.type === 'auth' ||
        msg.type === 'device' ||
        msg.type.startsWith('tunnel.') ||
        msg.type.startsWith('mcp.')
      )
        return;

      if (msg.type === 'session.mcp' && msg.sessionId) {
        if (Array.isArray(msg.servers) && msg.servers.length && msg.registrationId)
          slot.clientMcps.set(msg.sessionId, msg.registrationId);
        else if (!msg.servers?.length) slot.clientMcps.delete(msg.sessionId);
      }

      const fastLoad = !!msg.fastLoad;
      if ('fastLoad' in msg) delete msg.fastLoad;
      if (msg.type === 'session.subscribe' && msg.sessionId) {
        const liveSession = slot.service.sessions.get(msg.sessionId);
        if (fastLoad && slot.activeSubscribedSession === msg.sessionId && !liveSession?.activeRun) {
          ws.send(
            JSON.stringify({
              type: 'session.snapshot',
              requestId: msg.requestId,
              session: liveSession,
              events: [],
              lastSequence: seqCache.get(msg.sessionId) ?? 0,
              _fast: true,
            }),
          );
          return;
        }
        slot.activeSubscribedSession = null;
        if (fastLoad && !msg.afterSequence && !liveSession?.activeRun) {
          const knownSeq = seqCache.get(msg.sessionId);
          if (knownSeq > 0) msg.afterSequence = knownSeq;
        }
      }
      slot.service.send(msg);
    });

    const cleanup = () => {
      if (slot.client === ws) {
        slot.client = null;
        withdrawClientMcps(slot);
        scheduleTrim(slot);
      }
    };
    ws.once('close', cleanup);
    ws.once('error', cleanup);
  });

  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', reject);
      resolve();
    });
  });
  const { port } = server.address();

  return {
    port,
    token,
    attach,
    close: async () => {
      closing = true;
      if (refillTimer) {
        clearTimeout(refillTimer);
        refillTimer = undefined;
      }
      if (seqSaveTimer) {
        clearTimeout(seqSaveTimer);
        seqSaveTimer = undefined;
      }
      flushSeqCache();
      const extras = [];
      for (const slot of [...slots]) {
        if (!slot.primary && slot.service) extras.push(slot.service);
        removeSlot(slot);
      }
      await Promise.allSettled(extras.map((svc) => svc.close?.()));
      await new Promise((resolve) => wss.close(() => server.close(() => resolve())));
    },
  };
}

export class Service extends EventEmitter {
  static async connectMux({ port, token, deviceId, timeoutMs = 1500 }) {
    const service = new Service();
    service.tunnel = false;
    service.mux = true;
    service.deviceId = deviceId;
    const socket = (service.socket = new WebSocket(`ws://127.0.0.1:${port}/mux/${token}`));
    await new Promise((resolve, reject) => {
      let settled = false;
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        socket.terminate();
        reject(new Error('mux_timeout'));
      }, timeoutMs);
      const done = (error) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        if (error) reject(error);
        else resolve();
      };
      socket.on('message', (raw) => {
        let message;
        try {
          message = JSON.parse(raw.toString('utf8'));
        } catch {
          return;
        }
        if (message.type === 'ready') {
          service.url = message.url;
          for (const session of message.sessions ?? []) service.sessions.set(session.id, session);
          service.connectionId = message.connectionId;
          service.serverDeviceId = message.serverDeviceId;
          service.version = message.version;
          service.adapter = message.adapter;
          done();
        } else if (message.type === 'session.updated')
          service.sessions.set(message.session.id, message.session);
        else if (message.type === 'session.deleted') service.sessions.delete(message.sessionId);
        else if (message.type === 'devices') service.devices = message.devices;
        const waiting = message.requestId && service.waiting.get(message.requestId);
        if (waiting) {
          service.waiting.delete(message.requestId);
          if (message.type === 'response' && !message.ok)
            waiting.reject(
              Object.assign(new Error(message.message ?? 'Request failed'), { code: message.code }),
            );
          else waiting.resolve(message);
        }
        service.emit('message', message);
      });
      socket.once('close', () => {
        done(new Error('Mux connection closed'));
        service.end(true);
      });
      socket.once('error', (error) => done(error));
    });
    return service;
  }

  static async connect({
    url,
    fingerprint,
    token,
    deviceId,
    tunnel = true,
    mcpHub = null,
    log = () => {},
  }) {
    const service = new Service();
    service.url = new URL(url).href;
    service.tunnel = tunnel;
    service.mux = false;
    service.deviceId = deviceId;
    service.bridge = openBridge(
      { url, fingerprint, tunnel },
      {
        components: components(),
        mcpHub,
        resolveProxy: async (target) => proxyFor(target),
        log,
      },
    );
    const socket = (service.socket = await service.bridge.dial());
    await service.authenticate(socket, token, deviceId);
    if (tunnel && service.tunnelSecret) {
      const creds = await service.bridge.startTunnel(
        { connectionId: service.connectionId, secret: service.tunnelSecret },
        () => service.end(true),
      );
      if (creds && !service.ended) {
        service.send({ type: 'tunnel.ready', ...creds });
      }
    }
    return service;
  }

  constructor() {
    super();
    this.sessions = new Map();
    this.devices = [];
    this.waiting = new Map();
    this.ended = false;
    this.closed = new Promise((resolve) => (this.resolveClosed = resolve));
  }

  authenticate(socket, token, deviceId) {
    return new Promise((resolve, reject) => {
      let settled = false;
      const done = (error) => {
        if (settled) return;
        settled = true;
        if (error) reject(error);
        else resolve();
      };

      socket.on('message', (raw) => {
        let message;
        try {
          message = JSON.parse(raw.toString('utf8'));
        } catch {
          return;
        }
        if (message.type === 'ready') {
          for (const session of message.sessions ?? []) this.sessions.set(session.id, session);
          this.connectionId = message.connectionId;
          this.serverDeviceId = message.serverDeviceId;
          this.version = message.version;
          this.adapter = message.adapter;
          this.tunnelSecret = message.tunnelSecret;
          done();
        } else if (message.type === 'connection.error') {
          done(
            Object.assign(new Error(message.message ?? 'Connection error'), {
              code: message.code,
              service: message.service,
            }),
          );
        } else if (message.type === 'session.updated')
          this.sessions.set(message.session.id, message.session);
        else if (message.type === 'session.deleted') this.sessions.delete(message.sessionId);
        else if (message.type === 'devices') this.devices = message.devices;

        const waiting = message.requestId && this.waiting.get(message.requestId);
        if (waiting) {
          this.waiting.delete(message.requestId);
          if (message.type === 'response' && !message.ok)
            waiting.reject(
              Object.assign(new Error(message.message ?? 'Request failed'), { code: message.code }),
            );
          else waiting.resolve(message);
        }
        this.emit('message', message);
      });

      socket.once('close', () => {
        done(new Error('Connection closed'));
        this.end(true);
      });
      socket.once('error', (error) => done(error));

      socket.send(
        JSON.stringify({
          type: 'auth',
          protocolVersion: PROTOCOL_VERSION,
          token,
          deviceName: hostname(),
          platform: process.platform === 'win32' || process.platform === 'darwin' ? process.platform : 'linux',
        }),
      );
      socket.send(JSON.stringify({ type: 'device', id: deviceId }));
    });
  }

  request(command) {
    const requestId = command.requestId ?? randomUUID();
    return new Promise((resolve, reject) => {
      if (this.ended) return reject(new Error('Connection closed'));
      this.waiting.set(requestId, { resolve, reject });
      this.socket.send(JSON.stringify({ ...command, requestId }));
    });
  }

  send(message) {
    if (this.socket?.readyState === WebSocket.OPEN) this.socket.send(JSON.stringify(message));
  }

  async channel(timeoutMs = 30_000) {
    const ready = () => this.devices.some((device) => device.id === this.deviceId && device.ready);
    if (ready()) return;
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.off('message', check);
        reject(new Error('Execution channel timed out waiting to become ready'));
      }, timeoutMs);
      const check = () => {
        if (!ready() && !this.ended) return;
        clearTimeout(timer);
        this.off('message', check);
        if (this.ended) reject(new Error('Connection closed'));
        else resolve();
      };
      this.on('message', check);
    });
  }

  end(lost) {
    if (this.ended) return;
    this.ended = true;
    this.lost = lost;
    for (const { reject } of this.waiting.values()) reject(new Error('Connection closed'));
    this.waiting.clear();
    try {
      this.socket?.terminate();
    } catch {}
    void Promise.resolve(this.bridge?.close()).finally(() => this.resolveClosed());
    this.emit('end', lost);
  }

  async close() {
    if (!this.ended && this.socket?.readyState === WebSocket.OPEN) {
      const socket = this.socket;
      await new Promise((resolve) => {
        const timer = setTimeout(resolve, 1000);
        socket.once('close', () => {
          clearTimeout(timer);
          resolve();
        });
        socket.close();
      });
    }
    this.end(false);
    await this.closed;
  }
}
