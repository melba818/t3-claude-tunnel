import { randomBytes } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';

export interface ServerConfig {
  host: string;
  port: number;
  dataDir: string;
  token: string;
  adapter: 'claude-code' | 'simulation';
  claudePath?: string;
  tlsCert?: string;
  tlsKey?: string;
  version: string;
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
  const dataDir = resolve(env.T3CT_DATA_DIR || env.DATA_DIR || './data');
  mkdirSync(dataDir, { recursive: true, mode: 0o700 });

  let token = (env.T3CT_AUTH_TOKEN || env.AUTH_TOKEN || '').trim();
  const tokenFile = join(dataDir, 'auth.token');
  if (!token) {
    if (existsSync(tokenFile)) {
      token = readFileSync(tokenFile, 'utf8').trim();
    } else {
      token = randomBytes(32).toString('hex');
      writeFileSync(tokenFile, `${token}\n`, { mode: 0o600 });
    }
  }

  const adapter = env.T3CT_ADAPTER === 'simulation' ? 'simulation' : 'claude-code';
  return {
    host: env.T3CT_HOST || '0.0.0.0',
    port: Number(env.T3CT_PORT || env.PORT || 8787),
    dataDir,
    token,
    adapter,
    claudePath: env.T3CT_CLAUDE_PATH || undefined,
    tlsCert: env.T3CT_TLS_CERT || undefined,
    tlsKey: env.T3CT_TLS_KEY || undefined,
    version: '0.1.0',
  };
}
