import { randomUUID } from 'node:crypto';
import { MAX_MCP_SERVERS } from '@t3-claude-tunnel/protocol';
import { sanitizeMcpName } from '@t3-claude-tunnel/tunnel';

function pairs(entries, lowerCase = false) {
  if (entries === undefined) return undefined;
  if (
    !Array.isArray(entries) ||
    entries.some((entry) => typeof entry?.name !== 'string' || typeof entry.value !== 'string')
  ) {
    throw Object.assign(new Error('Invalid MCP server key/value list'), { code: -32602 });
  }
  return Object.fromEntries(
    entries.map(({ name, value }) => [lowerCase ? name.toLowerCase() : name, value]),
  );
}

function normalizeEditorServers(raw) {
  if (!Array.isArray(raw) || raw.length > MAX_MCP_SERVERS) {
    throw Object.assign(new Error('Invalid mcpServers list'), { code: -32602 });
  }
  const seen = new Set();
  return raw.map((item) => {
    const { name, type = 'stdio' } = item ?? {};
    if (typeof name !== 'string' || !name || !['stdio', 'http', 'sse'].includes(type)) {
      throw Object.assign(new Error('Invalid MCP server configuration'), { code: -32602 });
    }
    const localName = sanitizeMcpName(name);
    if (seen.has(localName)) {
      throw Object.assign(new Error(`Duplicate MCP server name: ${localName}`), { code: -32602 });
    }
    seen.add(localName);
    if (type === 'stdio') {
      if (typeof item.command !== 'string' || !item.command) {
        throw Object.assign(new Error(`MCP server "${name}" missing command`), { code: -32602 });
      }
      return {
        name: localName,
        type,
        command: item.command,
        args: Array.isArray(item.args) ? item.args.map(String) : [],
        env: pairs(item.env),
      };
    }
    if (typeof item.url !== 'string' || !item.url) {
      throw Object.assign(new Error(`MCP server "${name}" missing url`), { code: -32602 });
    }
    return {
      name: localName,
      type,
      url: item.url,
      headers: pairs(item.headers, true),
    };
  });
}

// Manages session-scoped editor MCP servers (such as T3 Code's delegate_task MCP).
// Keeps private URLs, auth headers, and env vars strictly on 127.0.0.1 and only announces
// server names to the remote server via `session.mcp`.
export class AcpMcps {
  #entries = new Map(); // sessionId -> { id, names, service }

  constructor(context) {
    this.context = context;
  }

  supports(service, session) {
    return (
      Boolean(this.context.mcpHub || service?.mux) &&
      (!session?.device || session.device.id !== service.serverDeviceId)
    );
  }

  async replace(service, session, servers, cwd) {
    if (servers === undefined) return;
    const sessionId = session.id;
    const old = this.#entries.get(sessionId);
    if (!this.supports(service, session)) {
      if (old) await this.close(sessionId);
      return;
    }
    const configs = normalizeEditorServers(servers);
    if (!configs.length) {
      await this.close(sessionId);
      return;
    }

    let names;
    if (service.mux) {
      const resp = await service.request({
        type: 'mux.mcp.register',
        sessionId,
        servers: configs,
        cwd,
      });
      names = resp.names ?? configs.map((c) => c.name);
    } else if (this.context.mcpHub) {
      names = await this.context.mcpHub.registerSession(sessionId, configs, { cwd });
    } else {
      return;
    }

    const registrationId = randomUUID();
    await service.request({
      type: 'session.mcp',
      sessionId,
      registrationId,
      servers: names,
    });
    this.#entries.set(sessionId, { id: registrationId, names, service });
  }

  async sync(service) {
    for (const [sessionId, entry] of this.#entries.entries()) {
      await service
        .request({
          type: 'session.mcp',
          sessionId,
          registrationId: entry.id,
          servers: entry.names,
        })
        .catch(() => {});
      entry.service = service;
    }
  }

  async close(sessionId) {
    const entry = this.#entries.get(sessionId);
    if (!entry) return;
    this.#entries.delete(sessionId);
    const svc = entry.service;
    if (svc && !svc.ended) {
      await svc
        .request({ type: 'session.mcp', sessionId, registrationId: entry.id, servers: [] })
        .catch(() => {});
      if (svc.mux) {
        await svc.request({ type: 'mux.mcp.close', sessionId }).catch(() => {});
      }
    }
    if (this.context.mcpHub) {
      await this.context.mcpHub.closeSession(sessionId).catch(() => {});
    }
  }

  async end() {
    const ids = [...this.#entries.keys()];
    await Promise.allSettled(ids.map((id) => this.close(id)));
  }
}
