import dotenv from 'dotenv';

dotenv.config();

const rawOrigins = process.env.CLIENT_ORIGINS || 'http://localhost:5173,http://127.0.0.1:5173';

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
