import { readFileSync, rmSync, writeFileSync } from 'node:fs';
import { hostname } from 'node:os';
import { setTimeout as delay } from 'node:timers/promises';
import { sameService } from './config.mjs';

export function markOnline(path, url, pid = process.pid, extra = {}) {
  return (on) => {
    if (on) {
      writeFileSync(path, JSON.stringify({ pid, url, ...extra }), { mode: 0o600 });
    } else {
      try {
        if (JSON.parse(readFileSync(path, 'utf8')).pid !== pid) return;
      } catch {
        return;
      }
      rmSync(path, { force: true });
    }
  };
}

export function readOnlineMux(path, url) {
  try {
    const mark = JSON.parse(readFileSync(path, 'utf8'));
    if (!sameService(mark.url, url) || !Number.isInteger(mark.pid)) return undefined;
    if (!Number.isInteger(mark.muxPort) || typeof mark.muxToken !== 'string' || !mark.muxToken)
      return undefined;
    process.kill(mark.pid, 0);
    return { port: mark.muxPort, token: mark.muxToken };
  } catch {
    return undefined;
  }
}

export function onlineAt(path, url) {
  try {
    const mark = JSON.parse(readFileSync(path, 'utf8'));
    if (!sameService(mark.url, url) || !Number.isInteger(mark.pid)) return false;
    process.kill(mark.pid, 0);
    return true;
  } catch {
    return false;
  }
}

// Keeps this computer connected with an active execution tunnel and reconnects with backoff.
export async function stayOnline({
  connect,
  say,
  stop,
  mark = () => {},
  wait = (ms) => delay(ms),
  now = () => new Date(),
}) {
  const stamp = () => now().toISOString();
  let stopping = false;
  let service = await connect();
  void stop.then(() => {
    stopping = true;
    void service.close().catch(() => {});
  });

  for (;;) {
    try {
      await service.channel();
      mark(true);
      say(`[${stamp()}] Online as ${hostname()} (server ${service.version})`);
    } catch (error) {
      if (!service.ended) await service.close().catch(() => {});
      if (error?.code === 'unauthorized' || error?.code === 'version_mismatch') throw error;
    }
    await service.closed;
    mark(false);
    if (stopping) return 0;
    say(`[${stamp()}] Disconnected; reconnecting...`);
    for (let ms = 1000; ; ms = Math.min(ms * 2, 60_000)) {
      await Promise.race([wait(ms), stop]);
      if (stopping) return 0;
      try {
        service = await connect();
        break;
      } catch (error) {
        if (error?.code === 'unauthorized' || error?.code === 'version_mismatch') throw error;
      }
    }
    if (stopping) {
      await service.close().catch(() => {});
      return 0;
    }
  }
}
