import http2 from 'node:http2';
import { connect } from 'node:net';
import { createWebSocketStream } from 'ws';
import { TUNNEL_CLOSE, TUNNEL_WINDOWS } from '@t3-claude-tunnel/protocol';

// Reverse HTTP/2-over-WebSocket execution carrier.
// The server initiates RFC 9113 CONNECT streams over this single outbound WebSocket.
// Each authority is resolved via `reach(authority)` to either `{ host, port }` (e.g. local SSH)
// or `{ accept(stream) }` (e.g. in-process local MCP hub).
export function openCarrier(
  { connectionId, secret },
  reach,
  dial,
  onFailure,
  { heartbeatMs = 15000, closingMs = 10000, retryMaxMs = 5000 } = {},
) {
  let closed = false;
  let current;
  const locals = new Set();
  const state = { lastError: undefined };
  const pause = (ms) => new Promise((resolve) => setTimeout(resolve, ms).unref?.());

  function fail(message) {
    if (closed) return;
    close();
    onFailure(message);
  }

  async function keep() {
    for (let attempt = 0; !closed; ) {
      let channel;
      try {
        channel = await dial();
      } catch (error) {
        state.lastError = error;
        if (error?.fatal) return fail(error.message);
        await pause(Math.min(200 * 2 ** attempt++, retryMaxMs) * (0.5 + Math.random()));
        continue;
      }
      if (closed) return channel.terminate();
      attempt = 0;
      state.lastError = undefined;
      const code = await carry(channel);
      if (code === TUNNEL_CLOSE.refused) return fail('Tunnel carrier was refused by the server.');
      if (!closed) await pause(200);
    }
  }

  function carry(channel) {
    return new Promise((resolve) => {
      const duplex = createWebSocketStream(channel);
      duplex.on('error', () => channel.terminate());
      channel.send(JSON.stringify({ type: 'tunnel.carrier', connectionId, secret }));
      const session = http2.performServerHandshake(duplex, {
        settings: { initialWindowSize: TUNNEL_WINDOWS.stream },
      });
      session.on('error', () => channel.terminate());
      session.once('connect', () => session.setLocalWindowSize(TUNNEL_WINDOWS.connection));
      session.on('stream', serve);
      current = { channel, session };
      let unanswered = 0;
      channel.on('pong', () => (unanswered = 0));
      const heartbeat = setInterval(() => {
        if (unanswered >= 2) return channel.terminate();
        unanswered++;
        channel.ping();
      }, heartbeatMs);
      heartbeat.unref?.();
      channel.once('close', (code) => {
        clearInterval(heartbeat);
        if (current?.channel === channel) current = undefined;
        try {
          session.destroy();
        } catch {}
        resolve(code);
      });
    });
  }

  function serve(stream, headers) {
    if (headers[':method'] !== 'CONNECT') {
      stream.respond({ ':status': 405 });
      stream.end();
      return;
    }
    const target = reach(headers[':authority']);
    if (!target) {
      stream.respond({ ':status': 403 });
      stream.end();
      return;
    }
    if (typeof target.accept === 'function') {
      stream.respond({ ':status': 200 });
      target.accept(stream);
      return;
    }
    const local = connect(target.port, target.host);
    locals.add(local);
    let responded = false;
    let closeTimer;
    const done = () => {
      if (closeTimer) clearTimeout(closeTimer);
      locals.delete(local);
    };
    local.once('connect', () => {
      responded = true;
      if (stream.destroyed) return local.destroy();
      stream.respond({ ':status': 200 });
      stream.pipe(local);
      local.pipe(stream);
    });
    local.once('error', () => {
      done();
      if (!responded && !stream.destroyed) {
        try {
          stream.respond({ ':status': 502 });
          stream.end();
        } catch {}
      } else if (!stream.destroyed) {
        stream.destroy();
      }
    });
    local.once('close', done);
    stream.once('close', () => {
      if (!local.destroyed) {
        local.end();
        closeTimer = setTimeout(() => {
          if (!local.destroyed) local.destroy();
        }, closingMs);
        closeTimer.unref?.();
      }
    });
    stream.once('error', () => {
      if (!local.destroyed) local.destroy();
    });
  }

  function close() {
    closed = true;
    for (const local of locals) local.destroy();
    locals.clear();
    if (current) {
      try {
        current.session.destroy();
      } catch {}
      try {
        current.channel.terminate();
      } catch {}
      current = undefined;
    }
  }

  void keep();
  return { close, state };
}
