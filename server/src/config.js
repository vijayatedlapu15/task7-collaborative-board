import dotenv from 'dotenv';

dotenv.config();

const rawOrigins = process.env.CLIENT_ORIGINS || 'http://localhost:5173,http://127.0.0.1:5173';

function clampInt(raw, fallback, min, max) {
  const num = Number(raw);
  if (!Number.isFinite(num)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(num)));
}

export function describeDatabaseTarget(connectionString) {
  if (!connectionString) return { isNeon: false, isPooled: false };
  try {
    const parsed = new URL(connectionString);
    const host = (parsed.hostname || '').toLowerCase();
    const isNeon = host.includes('neon.tech');
    const isPooled = host.includes('-pooler.');
    return { isNeon, isPooled };
  } catch {
    return { isNeon: false, isPooled: false };
  }
}

export const config = {
  port: Number(process.env.PORT) || 4000,
  nodeEnv: process.env.NODE_ENV || 'development',
  databaseUrl: process.env.DATABASE_URL || '',
  clientOrigins: rawOrigins
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean),
  maxBodySize: '256kb',
  maxStrokePoints: 1500,
  maxTextLength: 500,
  maxTitleLength: 80,
  maxNicknameLength: 32,
  historyDefaultLimit: 100,
  pgPoolMax: clampInt(process.env.DATABASE_POOL_MAX, 10, 2, 20),
  pgIdleTimeoutMs: clampInt(process.env.DATABASE_IDLE_TIMEOUT_MS, 15_000, 1_000, 60_000),
  pgConnectionTimeoutMs: clampInt(
    process.env.DATABASE_CONNECTION_TIMEOUT_MS,
    10_000,
    2_000,
    30_000,
  ),
  pgQueryTimeoutMs: clampInt(process.env.DATABASE_QUERY_TIMEOUT_MS, 12_000, 2_000, 30_000),
  pgSsl:
    process.env.DATABASE_SSL === 'true' ||
    (process.env.DATABASE_SSL !== 'false' &&
      typeof process.env.DATABASE_URL === 'string' &&
      !process.env.DATABASE_URL.includes('localhost') &&
      !process.env.DATABASE_URL.includes('127.0.0.1')),
};

export function isOriginAllowed(origin) {
  if (!origin) return true; // curl / same-origin / server-to-server
  const normalized = origin.replace(/\/+$/, '');
  if (config.clientOrigins.includes('*')) return true;
  if (config.clientOrigins.includes(normalized)) return true;
  return false;
}
