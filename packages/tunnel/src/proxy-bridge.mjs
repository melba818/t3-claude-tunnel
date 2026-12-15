import { createHash } from 'node:crypto';
import { isIP } from 'node:net';
import { connect as tlsConnect } from 'node:tls';
import { WebSocket } from 'ws';
import { MAX_FRAME_BYTES } from '@t3-claude-tunnel/protocol';
import { httpProxy, openSocket } from './system-proxy.mjs';
import { openCarrier } from './tunnel-carrier.mjs';
import { startWindowsSsh } from './windows-ssh.mjs';
import { startPosixSsh } from './posix-ssh.mjs';

export const startLocalSsh = process.platform === 'win32' ? startWindowsSsh : startPosixSsh;

export function certificateMatches(observed, trusted) {
  const clean = (value) => String(value ?? '').replace(/:/g, '').trim().toLowerCase();
  return !!trusted && clean(observed) === clean(trusted);
}

export function controlTlsOptions(config) {
  const pinned = String(config?.fingerprint ?? '').trim();
  if (!pinned) return {};
  return {
    rejectUnauthorized: false,
    checkServerIdentity: (_host, cert) => {
      if (!cert?.raw) return new Error('Server presented no TLS certificate.');
      const sha256 = createHash('sha256').update(cert.raw).digest('hex');
      if (!certificateMatches(sha256, pinned)) {
        return Object.assign(
          new Error(`TLS certificate fingerprint mismatch: expected ${pinned}, got ${sha256}`),
          { fatal: true },
        );
      }
      return undefined;
    },
  };
}

export async function connectWebSocket(url, config, resolveProxy) {
  const target = new URL(url);
  const secure = target.protocol === 'wss:';
  const port = Number(target.port) || (secure ? 443 : 80);
  const proxy = resolveProxy ? httpProxy(await resolveProxy(target.href)) : null;
  const tlsOptions = secure ? controlTlsOptions(config) : {};
  const createConnection = async () => {
    const raw = await openSocket(proxy, target.hostname, port);
    if (!secure) return raw;
    return await new Promise((resolve, reject) => {
      const sock = tlsConnect({
        socket: raw,
        servername: isIP(target.hostname) ? undefined : target.hostname,
        ...tlsOptions,
      });
      sock.once('secureConnect', () => resolve(sock));
      sock.once('error', (err) => {
        raw.destroy();
        reject(err);
      });
    });
  };

  const socket = await createConnection();
  return await new Promise((resolve, reject) => {
    const ws = new WebSocket(target.href, {
      maxPayload: MAX_FRAME_BYTES,
      createConnection: () => socket,
    });
    const onError = (error) => {
      ws.off('open', onOpen);
      reject(error);
    };
    const onOpen = () => {
      ws.off('error', onError);
      resolve(ws);
    };
    ws.once('error', onError);
    ws.once('open', onOpen);
  });
}

// Opens a WebSocket dialer and manages the optional local SSH server + reverse HTTP/2 carrier
// (forwarding `ssh` to local loopback SSH and `mcp` to the in-process local MCP hub).
export function openBridge(
  { url, fingerprint, tunnel = true },
  { components = {}, mcpHub = null, resolveProxy, log = () => {} } = {},
) {
  let ssh = null;
  let carrier = null;
  let closed = false;
  const controller = new AbortController();

  const dial = () => connectWebSocket(url, { fingerprint }, resolveProxy);

  const startTunnel = async ({ connectionId, secret }, onFailure) => {
    if (!tunnel || closed) return null;
    ssh = await startLocalSsh(
      connectionId,
      components,
      controller.signal,
      (err) => onFailure?.(err instanceof Error ? err.message : String(err?.key ?? err)),
      15000,
    );
    if (closed) {
      await ssh.close().catch(() => {});
      ssh = null;
      return null;
    }
    carrier?.close();
    carrier = openCarrier(
      { connectionId, secret },
      (authority) => {
        if (authority === 'ssh' && ssh) return { host: '127.0.0.1', port: ssh.port };
        if (authority === 'mcp' && mcpHub) return { accept: (stream) => mcpHub.accept(stream) };
        return undefined;
      },
      dial,
      (reason) => {
        log(`[tunnel] carrier failed: ${reason}`);
        onFailure?.(reason);
      },
    );
    return {
      user: ssh.credentials.user,
      platform: process.platform,
      shells: ssh.credentials.shells,
      hostPublicKey: ssh.credentials.hostPublicKey,
      privateKey: ssh.credentials.privateKey,
    };
  };

  const close = async () => {
    if (closed) return;
    closed = true;
    controller.abort();
    carrier?.close();
    carrier = null;
    await ssh?.close?.().catch(() => {});
    ssh = null;
  };

  return {
    dial,
    startTunnel,
    close,
  };
}
