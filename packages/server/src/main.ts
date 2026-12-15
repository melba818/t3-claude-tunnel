import { readFileSync } from 'node:fs';
import http from 'node:http';
import https from 'node:https';
import type { AddressInfo } from 'node:net';
import { loadConfig, type ServerConfig } from './config.ts';
import { TunnelServer } from './server.ts';

export async function startServer(config: ServerConfig = loadConfig()) {
  const tunnel = new TunnelServer(config);
  const requestHandler: http.RequestListener = (req, res) => {
    if (req.url === '/health') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(
        JSON.stringify({
          ok: true,
          version: config.version,
          adapter: config.adapter,
        }),
      );
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain' });
    res.end('t3-claude-tunnel server (WebSocket endpoint at /ws)\n');
  };

  const httpServer =
    config.tlsCert && config.tlsKey
      ? https.createServer(
          {
            cert: readFileSync(config.tlsCert),
            key: readFileSync(config.tlsKey),
          },
          requestHandler,
        )
      : http.createServer(requestHandler);

  httpServer.on('upgrade', (req, socket, head) => {
    const path = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (path !== '/ws' && path !== '/') {
      socket.end('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
      return;
    }
    tunnel.handleUpgrade(req, socket, head);
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(config.port, config.host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const addr = httpServer.address() as AddressInfo;
  const scheme = config.tlsCert && config.tlsKey ? 'wss' : 'ws';
  const url = `${scheme}://${addr.address === '::' || addr.address === '0.0.0.0' ? '127.0.0.1' : addr.address}:${addr.port}/ws`;

  return {
    url,
    port: addr.port,
    tunnel,
    httpServer,
    async close() {
      await tunnel.close();
      await new Promise<void>((resolve) => httpServer.close(() => resolve()));
    },
  };
}

if (import.meta.url === `file://${process.argv[1]?.replace(/\\/g, '/')}` || process.argv[1]?.endsWith('main.ts')) {
  const config = loadConfig();
  const started = await startServer(config);
  console.log(`[t3-claude-tunnel] listening on ${config.host}:${started.port} (adapter=${config.adapter})`);
  console.log(`[t3-claude-tunnel] dataDir=${config.dataDir}`);
  const shutdown = async () => {
    console.log('[t3-claude-tunnel] shutting down...');
    await started.close();
    process.exit(0);
  };
  process.once('SIGINT', shutdown);
  process.once('SIGTERM', shutdown);
}
