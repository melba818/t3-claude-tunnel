import { randomBytes, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

function renameWithRetry(from, to, attempts = 5) {
  for (let i = 0; i < attempts; i++) {
    try {
      renameSync(from, to);
      return;
    } catch (error) {
      const code = error?.code;
      if (i === attempts - 1 || (code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES')) {
        throw error;
      }
      // Brief synchronous backoff for Windows antivirus / concurrent reader locks.
      const until = Date.now() + 15 * (i + 1);
      while (Date.now() < until) {}
    }
  }
}

export function atomicWriteJson(filePath, value, { pretty = false } = {}) {
  mkdirSync(dirname(filePath), { recursive: true, mode: 0o700 });
  const tmp = `${filePath}.${process.pid}.${randomBytes(4).toString('hex')}.tmp`;
  try {
    const content = pretty ? `${JSON.stringify(value, null, 2)}\n` : JSON.stringify(value);
    writeFileSync(tmp, content, { mode: 0o600 });
    renameWithRetry(tmp, filePath);
  } catch (error) {
    try {
      unlinkSync(tmp);
    } catch {}
    throw error;
  }
}

export function readSeqCacheFile(seqCachePath) {
  const map = new Map();
  if (!seqCachePath) return map;
  try {
    const saved = JSON.parse(readFileSync(seqCachePath, 'utf8'));
    if (saved && typeof saved === 'object' && !Array.isArray(saved)) {
      for (const [k, v] of Object.entries(saved)) {
        if (Number.isInteger(v) && v > 1) map.set(k, v);
      }
    }
  } catch {}
  return map;
}

// Merges sequence updates with any concurrent writer on disk, drops empty probe sessions (seq <= 1),
// preserves LRU ordering capped at maxEntries, and replaces the file atomically.
export function writeSeqCacheMerged(seqCachePath, updates, { maxEntries = 500 } = {}) {
  if (!seqCachePath) return;
  const merged = readSeqCacheFile(seqCachePath);
  const entries = updates instanceof Map ? updates.entries() : Object.entries(updates ?? {});
  for (const [k, v] of entries) {
    if (typeof k !== 'string' || !k || !Number.isInteger(v) || v <= 1) continue;
    const prev = merged.get(k) ?? 0;
    const next = Math.max(prev, v);
    merged.delete(k);
    merged.set(k, next);
  }
  while (merged.size > maxEntries) {
    const oldest = merged.keys().next().value;
    if (oldest === undefined) break;
    merged.delete(oldest);
  }
  atomicWriteJson(seqCachePath, Object.fromEntries(merged));
}

export function configDir(env = process.env, platform = process.platform, home = homedir()) {
  if (env.T3CT_CONFIG_DIR) return env.T3CT_CONFIG_DIR;
  const base =
    platform === 'win32'
      ? (env.APPDATA ?? join(home, 'AppData', 'Roaming'))
      : platform === 'darwin'
        ? join(home, 'Library', 'Application Support')
        : (env.XDG_CONFIG_HOME ?? join(home, '.config'));
  return join(base, 't3-claude-tunnel');
}

export function normalizeUrl(raw) {
  let text = String(raw ?? '').trim();
  if (!text) throw new Error('Server URL is required.');
  if (!/^[a-z]+:\/\//i.test(text)) text = `wss://${text}`;
  const url = new URL(text);
  if (url.protocol === 'http:') url.protocol = 'ws:';
  else if (url.protocol === 'https:') url.protocol = 'wss:';
  if (url.protocol !== 'ws:' && url.protocol !== 'wss:') {
    throw new Error(`Unsupported server protocol: ${url.protocol}`);
  }
  if (!url.pathname || url.pathname === '/') url.pathname = '/ws';
  return url.href;
}

export function sameService(a, b) {
  try {
    return normalizeUrl(a) === normalizeUrl(b);
  } catch {
    return String(a ?? '') === String(b ?? '');
  }
}

export class Config {
  constructor(dir = configDir()) {
    this.dir = dir;
    this.path = join(dir, 'config.json');
    this.onlinePath = join(dir, 'online.json');
    this.pastedDir = join(dir, 'pasted');
    this.seqCachePath = join(dir, 'seq-cache.json');
    this.data = this.#read();
    if (!this.data.deviceId) {
      this.data.deviceId = randomUUID();
      this.save();
    }
  }

  #read() {
    try {
      const parsed = JSON.parse(readFileSync(this.path, 'utf8'));
      return parsed && typeof parsed === 'object' ? parsed : {};
    } catch {
      return {};
    }
  }

  save() {
    atomicWriteJson(this.path, this.data, { pretty: true });
  }

  get deviceId() {
    return this.data.deviceId;
  }

  get server() {
    return this.data.server ?? null;
  }

  setServer({ url, token, fingerprint }) {
    this.data.server = {
      url: normalizeUrl(url),
      token: String(token).trim(),
      ...(fingerprint ? { fingerprint: String(fingerprint).trim() } : {}),
    };
    this.save();
  }

  clearServer() {
    delete this.data.server;
    this.save();
  }
}
