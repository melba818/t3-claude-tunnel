import { randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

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
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.${process.pid}.tmp`;
    writeFileSync(tmp, `${JSON.stringify(this.data, null, 2)}\n`, { mode: 0o600 });
    renameSync(tmp, this.path);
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
