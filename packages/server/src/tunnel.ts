import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type AddressInfo, type Server, type Socket } from 'node:net';
import http2, { type ClientHttp2Session } from 'node:http2';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createWebSocketStream, type WebSocket } from 'ws';
import { TUNNEL_WINDOWS, type DevicePlatform } from '@t3-claude-tunnel/protocol';

export interface TunnelCredentials {
  user: string;
  platform: DevicePlatform;
  shells?: string[];
  hostPublicKey: string;
  privateKey: string;
}

export interface SessionSshBundle {
  binDir: string;
  hostAlias: string;
  cleanup: () => void;
}

// Manages one device's reverse HTTP/2-over-WebSocket tunnel carrier on the server side.
// Exposes two loopback TCP listeners for Claude Code sessions:
//   - `sshPort` -> HTTP/2 CONNECT `:authority = 'ssh'` (reaches local OpenSSH / ssh2)
//   - `mcpPort` -> HTTP/2 CONNECT `:authority = 'mcp'` (reaches local SessionMcpHub)
export class DeviceDoor {
  readonly deviceId: string;
  credentials?: TunnelCredentials;
  private h2?: ClientHttp2Session;
  private carrierWs?: WebSocket;
  private sshServer?: Server;
  private mcpServer?: Server;
  sshPort = 0;
  mcpPort = 0;
  private closed = false;

  constructor(deviceId: string) {
    this.deviceId = deviceId;
  }

  get ready(): boolean {
    return !this.closed && !!this.credentials && !!this.h2 && !this.h2.destroyed && this.sshPort > 0;
  }

  async ensureListeners() {
    if (!this.sshServer) {
      this.sshServer = await this.listenProxy('ssh');
      this.sshPort = (this.sshServer.address() as AddressInfo).port;
    }
    if (!this.mcpServer) {
      this.mcpServer = await this.listenProxy('mcp');
      this.mcpPort = (this.mcpServer.address() as AddressInfo).port;
    }
  }

  attachCarrier(ws: WebSocket, onDrop?: () => void) {
    if (this.closed) {
      ws.close();
      return;
    }
    this.dropCarrier();
    this.carrierWs = ws;
    const duplex = createWebSocketStream(ws);
    duplex.on('error', () => ws.terminate());
    const h2 = http2.connect('http://carrier', {
      createConnection: () => duplex as unknown as Socket,
      settings: { initialWindowSize: TUNNEL_WINDOWS.stream },
    });
    h2.on('error', () => ws.terminate());
    h2.once('connect', () => h2.setLocalWindowSize(TUNNEL_WINDOWS.connection));
    this.h2 = h2;
    ws.once('close', () => {
      if (this.carrierWs === ws) {
        this.carrierWs = undefined;
        if (this.h2 === h2) this.h2 = undefined;
        try {
          h2.destroy();
        } catch {}
        onDrop?.();
      }
    });
  }

  private listenProxy(authority: 'ssh' | 'mcp'): Promise<Server> {
    const server = createServer((socket) => {
      const h2 = this.h2;
      if (!h2 || h2.destroyed || h2.closed) {
        socket.destroy();
        return;
      }
      const stream = h2.request({ ':method': 'CONNECT', ':authority': authority });
      let connected = false;
      stream.once('response', (headers) => {
        if (Number(headers[':status']) !== 200) {
          stream.close();
          socket.destroy();
          return;
        }
        connected = true;
        socket.pipe(stream);
        stream.pipe(socket);
      });
      stream.once('error', () => {
        if (!socket.destroyed) socket.destroy();
      });
      stream.once('close', () => {
        if (!socket.destroyed) socket.end();
      });
      socket.once('error', () => {
        if (!stream.destroyed) stream.close();
      });
      socket.once('close', () => {
        if (!connected && !stream.destroyed) stream.close();
      });
    });
    return new Promise((resolve, reject) => {
      server.once('error', reject);
      server.listen(0, '127.0.0.1', () => {
        server.off('error', reject);
        resolve(server);
      });
    });
  }

  // Creates a temporary bin directory containing `ssh`, `scp`, and `sftp` wrappers configured
  // to reach this device over loopback `this.sshPort` with strict host key verification.
  createSessionSsh(alias = 'local'): SessionSshBundle {
    if (!this.credentials || !this.sshPort) {
      throw new Error('Device tunnel is not ready');
    }
    const dir = mkdtempSync(join(tmpdir(), 't3ct-ssh-'));
    const binDir = join(dir, 'bin');
    mkdirSync(binDir, { recursive: true, mode: 0o700 });

    const keyFile = join(dir, 'id_ed25519');
    const knownHosts = join(dir, 'known_hosts');
    const sshConfig = join(dir, 'ssh_config');

    writeFileSync(keyFile, this.credentials.privateKey.trimEnd() + '\n', { mode: 0o600 });
    writeFileSync(
      knownHosts,
      `[127.0.0.1]:${this.sshPort} ${this.credentials.hostPublicKey.trim()}\n`,
      { mode: 0o600 },
    );
    writeFileSync(
      sshConfig,
      [
        `Host ${alias}`,
        `  HostName 127.0.0.1`,
        `  Port ${this.sshPort}`,
        `  User ${this.credentials.user}`,
        `  IdentityFile ${keyFile}`,
        `  IdentitiesOnly yes`,
        `  StrictHostKeyChecking yes`,
        `  UserKnownHostsFile ${knownHosts}`,
        `  BatchMode yes`,
        `  ServerAliveInterval 15`,
        `  ServerAliveCountMax 3`,
        '',
      ].join('\n'),
      { mode: 0o600 },
    );

    for (const tool of ['ssh', 'scp', 'sftp'] as const) {
      const wrapper = join(binDir, tool);
      const script = `#!/usr/bin/env sh\nexec /usr/bin/${tool} -F "${sshConfig}" "$@"\n`;
      writeFileSync(wrapper, script, { mode: 0o700 });
      chmodSync(wrapper, 0o700);
    }

    return {
      binDir,
      hostAlias: alias,
      cleanup: () => rmSync(dir, { recursive: true, force: true }),
    };
  }

  dropCarrier() {
    try {
      this.h2?.destroy();
    } catch {}
    this.h2 = undefined;
    try {
      this.carrierWs?.terminate();
    } catch {}
    this.carrierWs = undefined;
  }

  async close() {
    this.closed = true;
    this.dropCarrier();
    await Promise.all([
      new Promise<void>((resolve) =>
        this.sshServer ? this.sshServer.close(() => resolve()) : resolve(),
      ),
      new Promise<void>((resolve) =>
        this.mcpServer ? this.mcpServer.close(() => resolve()) : resolve(),
      ),
    ]);
    this.sshServer = undefined;
    this.mcpServer = undefined;
    this.sshPort = 0;
    this.mcpPort = 0;
  }
}
