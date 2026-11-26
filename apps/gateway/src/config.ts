import { resolve } from 'node:path';
export interface Config {
  host: string; port: number; anthropicPort: number; dataDir: string; adminKey: string; encryptionKey: string;
  logDir?: string;
  quotaEnabled?: boolean; quotaTimeoutMs?: number; quotaSource?: 'app_server'|'backend';
  upstream: string; callback: string; timeoutMs: number; maxConcurrent: number;
}
export function readConfig(env = process.env): Config {
  const adminKey = env.GATEWAY_ADMIN_KEY ?? '';
  const encryptionKey = env.GATEWAY_ENCRYPTION_KEY ?? '';
  if (adminKey.length < 32) throw new Error('GATEWAY_ADMIN_KEY must contain at least 32 characters; run npm run setup');
  if (!/^[a-fA-F0-9]{64}$/.test(encryptionKey)) throw new Error('GATEWAY_ENCRYPTION_KEY must be 32 bytes in hex');
  const positive = (value: string | undefined, fallback: number) => {
    const n = Number(value ?? fallback);
    if (!Number.isSafeInteger(n) || n <= 0) throw new Error('Invalid positive integer configuration');
    return n;
  };
  const port = positive(env.GATEWAY_PORT, 8787);
  if (port > 65535) throw new Error('Invalid port');
  const anthropicPort = positive(env.ANTHROPIC_PORT, 8788);
  if (anthropicPort > 65535 || anthropicPort === port) throw new Error('ANTHROPIC_PORT must be a valid port different from GATEWAY_PORT');
  const callback = env.OAUTH_REDIRECT_URI ?? `http://127.0.0.1:${port}/auth/callback`;
  const quotaSource = env.QUOTA_SOURCE ?? 'app_server';
  if(quotaSource!=='app_server'&&quotaSource!=='backend')throw new Error('QUOTA_SOURCE must be app_server or backend');
  const url = new URL(callback);
  if (url.protocol !== 'http:' || url.hostname !== '127.0.0.1' || url.pathname !== '/auth/callback' || url.search || url.hash || Number(url.port || 80) !== port) throw new Error('OAuth callback must use http://127.0.0.1:GATEWAY_PORT/auth/callback');
  return { host: env.GATEWAY_HOST ?? '127.0.0.1', port, anthropicPort,
    dataDir: resolve(env.GATEWAY_DATA_DIR ?? '../../data'), logDir: resolve(env.GATEWAY_LOG_DIR ?? `/var/service/${env.SERVICE_NAME ?? 'chatgpt-gateway'}/log`), adminKey, encryptionKey,
    quotaEnabled: env.QUOTA_HOOK_ENABLED !== 'false', quotaTimeoutMs: positive(env.QUOTA_TIMEOUT_MS, 15000), quotaSource,
    upstream: 'https://api.openai.com/v1', callback,
    timeoutMs: positive(env.UPSTREAM_TIMEOUT_MS, 600000), maxConcurrent: positive(env.MAX_CONCURRENT_REQUESTS, 4) };
}
