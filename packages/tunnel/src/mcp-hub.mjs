import http from 'node:http';
import { createHash } from 'node:crypto';
import { Duplex } from 'node:stream';
import { Client } from '@modelcontextprotocol/client';
import { StdioClientTransport } from '@modelcontextprotocol/client/stdio';
import { MAX_MCP_SERVERS, mcpServerNameSchema } from '@t3-claude-tunnel/protocol';

export const isValidMcpName = (name) =>
  typeof name === 'string' && mcpServerNameSchema.safeParse(name).success;

export function sanitizeMcpName(name) {
  if (isValidMcpName(name)) return name;
  return `server-${createHash('sha256').update(String(name ?? '')).digest('hex').slice(0, 24)}`;
}

// Adapts an HTTP/2 CONNECT stream into a net.Socket-like Duplex for Node's http.Server,
// avoiding Node 24's mixed-encoding writev issue on ServerHttp2Stream.
function adaptStream(stream) {
  let drainCleanup;
  const socket = new Duplex({
    read() {
      stream.resume();
    },
    write(chunk, encoding, callback) {
      if (stream.destroyed || stream.closed) return callback(new Error('Stream closed'));
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, encoding);
      if (buf.length === 0) return callback();
      if (stream.write(buf)) return callback();
      const onDrain = () => {
        cleanup();
        callback();
      };
      const onClose = () => {
        cleanup();
        callback(new Error('Stream closed'));
      };
      const cleanup = () => {
        drainCleanup = undefined;
        stream.off('drain', onDrain);
        stream.off('close', onClose);
      };
      drainCleanup = cleanup;
      stream.once('drain', onDrain);
      stream.once('close', onClose);
    },
    final(callback) {
      if (!stream.destroyed && !stream.closed) stream.end(callback);
      else callback();
    },
    destroy(error, callback) {
      drainCleanup?.();
      if (!stream.destroyed) stream.destroy(error ?? undefined);
      callback(error);
    },
  });
  stream.on('data', (chunk) => {
    if (!socket.push(chunk)) stream.pause();
  });
  stream.on('end', () => {
    if (!socket.destroyed) socket.push(null);
  });
  stream.on('error', (err) => {
    if (!socket.destroyed) socket.destroy(err);
  });
  stream.on('close', () => {
    if (!socket.destroyed) socket.destroy();
  });
  socket.on('error', () => {});
  socket.setTimeout = () => socket;
  socket.setNoDelay = () => socket;
  socket.setKeepAlive = () => socket;
  socket.remoteAddress = '127.0.0.1';
  socket.remotePort = 0;
  return socket;
}

function readBody(req, limit = 16 << 20) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > limit) {
        reject(new Error('Request body too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

// Bridges stdio MCP servers over Streamable HTTP JSON-RPC so remote Claude Code can call local tools.
class StdioMcpBridge {
  constructor(config, cwd) {
    this.config = config;
    this.cwd = cwd;
    this.client = null;
    this.transport = null;
    this.starting = null;
    this.closed = false;
  }

  async ensure() {
    if (this.client) return this.client;
    if (this.starting) return this.starting;
    this.starting = (async () => {
      const transport = new StdioClientTransport({
        command: this.config.command,
        args: this.config.args ?? [],
        env: { ...process.env, ...(this.config.env ?? {}) },
        cwd: this.cwd || process.cwd(),
        stderr: 'pipe',
      });
      const client = new Client({ name: 't3-claude-tunnel-bridge', version: '0.1.0' });
      await client.connect(transport);
      if (this.closed) {
        await transport.close().catch(() => {});
        throw new Error('MCP bridge closed');
      }
      this.transport = transport;
      this.client = client;
      return client;
    })().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  async handleHttp(req, res) {
    if (req.method === 'DELETE') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
      return;
    }
    if (req.method !== 'POST') {
      res.writeHead(405, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Method not allowed' }));
      return;
    }
    const raw = await readBody(req);
    let msg;
    try {
      msg = JSON.parse(raw.toString('utf8'));
    } catch {
      res.writeHead(400, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: null, error: { code: -32700, message: 'Invalid JSON' } }));
      return;
    }
    if (msg.id === undefined) {
      res.writeHead(202);
      res.end();
      return;
    }
    try {
      const client = await this.ensure();
      let result;
      switch (msg.method) {
        case 'initialize':
          result = {
            protocolVersion: msg.params?.protocolVersion ?? '2025-03-26',
            capabilities: { tools: {}, resources: {}, prompts: {} },
            serverInfo: { name: this.config.name, version: '0.1.0' },
          };
          break;
        case 'ping':
          result = {};
          break;
        case 'tools/list':
          result = await client.listTools(msg.params);
          break;
        case 'tools/call':
          result = await client.callTool(msg.params);
          break;
        case 'resources/list':
          result = await client.listResources(msg.params);
          break;
        case 'resources/read':
          result = await client.readResource(msg.params);
          break;
        case 'prompts/list':
          result = await client.listPrompts(msg.params);
          break;
        case 'prompts/get':
          result = await client.getPrompt(msg.params);
          break;
        default:
          throw Object.assign(new Error(`Unsupported MCP method: ${msg.method}`), { code: -32601 });
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result }));
    } catch (error) {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          jsonrpc: '2.0',
          id: msg.id,
          error: {
            code: typeof error?.code === 'number' ? error.code : -32603,
            message: error?.message ?? 'Internal MCP error',
          },
        }),
      );
    }
  }

  async close() {
    this.closed = true;
    const transport = this.transport;
    this.transport = null;
    this.client = null;
    await transport?.close().catch(() => {});
  }
}

// Reverse-proxies HTTP / SSE editor MCP servers locally so private headers/tokens never leave this machine.
async function proxyHttpMcp(config, req, res) {
  const body = req.method === 'GET' || req.method === 'HEAD' ? undefined : await readBody(req);
  const headers = new Headers();
  for (const [k, v] of Object.entries(req.headers)) {
    const lower = k.toLowerCase();
    if (lower === 'host' || lower === 'connection' || lower === 'content-length' || lower === 'authorization')
      continue;
    if (Array.isArray(v)) headers.set(k, v.join(', '));
    else if (typeof v === 'string') headers.set(k, v);
  }
  for (const [k, v] of Object.entries(config.headers ?? {})) headers.set(k, v);
  const response = await fetch(config.url, {
    method: req.method,
    headers,
    body,
    signal: AbortSignal.timeout(120_000),
  });
  const outHeaders = {};
  for (const [k, v] of response.headers.entries()) {
    const lower = k.toLowerCase();
    if (lower === 'transfer-encoding' || lower === 'connection' || lower === 'content-encoding') continue;
    outHeaders[k] = v;
  }
  res.writeHead(response.status, outHeaders);
  if (!response.body) return res.end();
  for await (const chunk of response.body) {
    if (res.destroyed) break;
    res.write(chunk);
  }
  res.end();
}

// Local in-process MCP hub that serves session-scoped editor MCP servers over HTTP/2 tunnel streams.
export class SessionMcpHub {
  #sessions = new Map(); // sessionId -> Map<serverName, { config, bridge? }>
  #server;

  constructor({ log = () => {} } = {}) {
    this.log = log;
    this.#server = http.createServer((req, res) => {
      void this.#handle(req, res).catch((error) => {
        this.log(`[mcp-hub] request error: ${error?.message ?? error}`);
        if (!res.headersSent) res.writeHead(502, { 'content-type': 'application/json' });
        if (!res.writableEnded) res.end(JSON.stringify({ error: error?.message ?? 'Bad gateway' }));
      });
    });
  }

  // Feeds an incoming HTTP/2 CONNECT stream directly into the in-process HTTP server.
  accept(stream) {
    const socket = adaptStream(stream);
    this.#server.emit('connection', socket);
  }

  // Registers (or replaces) the editor MCP servers for one session.
  async registerSession(sessionId, servers, { cwd } = {}) {
    await this.closeSession(sessionId);
    if (!Array.isArray(servers) || !servers.length) return [];
    if (servers.length > MAX_MCP_SERVERS) throw new Error(`At most ${MAX_MCP_SERVERS} MCP servers allowed`);
    const map = new Map();
    const names = [];
    for (const item of servers) {
      const name = sanitizeMcpName(item.name);
      if (map.has(name)) continue;
      const type = item.type ?? 'stdio';
      const config = { ...item, name, type };
      const entry = {
        config,
        bridge: type === 'stdio' ? new StdioMcpBridge(config, cwd) : null,
      };
      map.set(name, entry);
      names.push(name);
    }
    this.#sessions.set(sessionId, map);
    return names;
  }

  async closeSession(sessionId) {
    const map = this.#sessions.get(sessionId);
    if (!map) return;
    this.#sessions.delete(sessionId);
    await Promise.allSettled([...map.values()].map((e) => e.bridge?.close()));
  }

  async #handle(req, res) {
    const url = new URL(req.url ?? '/', 'http://127.0.0.1');
    // Route: /mcp/<sessionId>/<serverName>
    const match = /^\/mcp\/([^/]+)\/([^/]+)$/.exec(url.pathname);
    if (!match) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'Unknown MCP route' }));
      return;
    }
    const sessionId = decodeURIComponent(match[1]);
    const serverName = decodeURIComponent(match[2]);
    const entry = this.#sessions.get(sessionId)?.get(serverName);
    if (!entry) {
      res.writeHead(404, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: `MCP server "${serverName}" not registered for session` }));
      return;
    }
    if (entry.bridge) await entry.bridge.handleHttp(req, res);
    else await proxyHttpMcp(entry.config, req, res);
  }

  async close() {
    const ids = [...this.#sessions.keys()];
    await Promise.allSettled(ids.map((id) => this.closeSession(id)));
    this.#server.close();
  }
}
