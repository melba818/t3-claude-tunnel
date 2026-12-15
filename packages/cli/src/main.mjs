import { parseArgs } from 'node:util';
import { SessionMcpHub } from '@t3-claude-tunnel/tunnel';
import { serveAcp } from './acp.mjs';
import { Config } from './config.mjs';
import { Service, createLocalMux } from './connection.mjs';
import { markOnline, onlineAt, readOnlineMux, stayOnline } from './online.mjs';
import { VERSION } from './runtime.mjs';

const HELP = `t3ct ${VERSION} — Lean remote Claude Code tunnel & T3 Code ACP bridge

Usage:
  t3ct login <url> --token <token> [--fingerprint <sha256>]   Save remote server credentials
  t3ct logout                                                  Clear saved server credentials
  t3ct online [--min-pool 3] [--max-pool 8]                    Run persistent tunnel + Local Mux daemon
  t3ct acp                                                     Start ACP stdio server (for T3 Code / editors)
  t3ct status                                                  Show daemon & server connection status
  t3ct sessions [--json]                                       List remote sessions
  t3ct --version                                               Print version
`;

const say = (text) => process.stderr.write(`${text}\n`);

function requireServer(config) {
  if (!config.server) {
    throw new Error('Not logged in. Run: t3ct login <wss://host:8787/ws> --token <token>');
  }
  return config.server;
}

export async function main(argv) {
  let parsed;
  try {
    parsed = parseArgs({
      args: argv,
      allowPositionals: true,
      options: {
        token: { type: 'string', short: 't' },
        fingerprint: { type: 'string', short: 'f' },
        json: { type: 'boolean' },
        'min-pool': { type: 'string' },
        'max-pool': { type: 'string' },
        help: { type: 'boolean', short: 'h' },
        version: { type: 'boolean', short: 'v' },
      },
    });
  } catch (error) {
    say(`${error.message}\n\n${HELP}`);
    return 2;
  }

  const { values, positionals } = parsed;
  const [command, ...rest] = positionals;

  if (values.version) {
    process.stdout.write(`t3ct ${VERSION}\n`);
    return 0;
  }
  if (values.help || !command || command === 'help') {
    process.stdout.write(HELP);
    return 0;
  }

  const config = new Config();

  try {
    if (command === 'login') {
      const url = rest[0];
      const token = values.token || process.env.T3CT_AUTH_TOKEN;
      if (!url || !token) {
        say('Usage: t3ct login <url> --token <token> [--fingerprint <sha256>]');
        return 2;
      }
      config.setServer({ url, token, fingerprint: values.fingerprint });
      const svc = await Service.connect({
        ...config.server,
        deviceId: config.deviceId,
        tunnel: false,
      });
      await svc.close();
      say(`Logged in to ${config.server.url} (server ${svc.version}, adapter=${svc.adapter})`);
      return 0;
    }

    if (command === 'logout') {
      config.clearServer();
      say('Cleared saved server configuration.');
      return 0;
    }

    if (command === 'status') {
      const server = requireServer(config);
      const daemonUp = onlineAt(config.onlinePath, server.url);
      const mux = readOnlineMux(config.onlinePath, server.url);
      let remote = 'unreachable';
      try {
        const svc = mux
          ? await Service.connectMux({ ...mux, deviceId: config.deviceId })
          : await Service.connect({ ...server, deviceId: config.deviceId, tunnel: false });
        remote = `ok (server=${svc.version}, adapter=${svc.adapter}, sessions=${svc.sessions.size}, mux=${!!svc.mux})`;
        await svc.close();
      } catch (err) {
        remote = `error (${err.message})`;
      }
      process.stdout.write(
        `${JSON.stringify({ url: server.url, deviceId: config.deviceId, daemonOnline: daemonUp, muxPort: mux?.port ?? null, remote }, null, 2)}\n`,
      );
      return 0;
    }

    if (command === 'sessions') {
      const server = requireServer(config);
      const mux = readOnlineMux(config.onlinePath, server.url);
      const svc = mux
        ? await Service.connectMux({ ...mux, deviceId: config.deviceId })
        : await Service.connect({ ...server, deviceId: config.deviceId, tunnel: false });
      try {
        const list = [...svc.sessions.values()];
        if (values.json) {
          process.stdout.write(`${JSON.stringify(list, null, 2)}\n`);
        } else {
          for (const s of list) {
            process.stdout.write(`${s.id.slice(0, 8)}  ${s.title}  (${s.projectPath})\n`);
          }
        }
      } finally {
        await svc.close();
      }
      return 0;
    }

    if (command === 'online') {
      const server = requireServer(config);
      const minPool = Number(values['min-pool'] ?? 3);
      const maxPool = Number(values['max-pool'] ?? 8);
      let ended;
      const stop = new Promise((resolve) => (ended = resolve));
      for (const signal of ['SIGINT', 'SIGTERM']) process.once(signal, () => ended());

      const mcpHub = new SessionMcpHub({ log: say });
      const mux = await createLocalMux(config.seqCachePath, {
        minPool,
        maxPool,
        mcpHub,
        openExtra: () =>
          Service.connect({
            ...server,
            deviceId: config.deviceId,
            tunnel: false,
            log: say,
          }),
      });

      try {
        return await stayOnline({
          connect: async () => {
            const service = await Service.connect({
              ...server,
              deviceId: config.deviceId,
              tunnel: true,
              mcpHub,
              log: say,
            });
            mux.attach(service);
            return service;
          },
          say,
          stop,
          mark: (on) =>
            markOnline(config.onlinePath, server.url, process.pid, {
              muxPort: mux.port,
              muxToken: mux.token,
            })(on),
        });
      } finally {
        await mux.close().catch(() => {});
        await mcpHub.close().catch(() => {});
      }
    }

    if (command === 'acp') {
      const server = requireServer(config);
      const mcpHub = new SessionMcpHub({ log: say });
      const made = new Set();
      const context = {
        version: VERSION,
        pastedDir: config.pastedDir,
        mcpHub,
        err: say,
        async connect(forceTunnel = false) {
          if (!forceTunnel) {
            const mux = readOnlineMux(config.onlinePath, server.url);
            if (mux) {
              try {
                const svc = await Service.connectMux({ ...mux, deviceId: config.deviceId });
                made.add(svc);
                return svc;
              } catch {}
            }
          }
          const svc = await Service.connect({
            ...server,
            deviceId: config.deviceId,
            tunnel: forceTunnel || !onlineAt(config.onlinePath, server.url),
            mcpHub,
            log: say,
          });
          made.add(svc);
          return svc;
        },
        async keep(service) {
          if (service.tunnel) await service.channel();
          return service;
        },
      };
      try {
        return await serveAcp(context);
      } finally {
        await Promise.all([...made].map((s) => s.close().catch(() => {})));
        await mcpHub.close().catch(() => {});
      }
    }

    say(`Unknown command: ${command}\n\n${HELP}`);
    return 2;
  } catch (error) {
    say(`Error: ${error instanceof Error ? error.message : String(error)}`);
    return 1;
  }
}
