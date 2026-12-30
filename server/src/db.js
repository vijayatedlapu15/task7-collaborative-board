import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export async function loadSchemaSql() {
  const schemaPath = path.join(__dirname, 'schema.sql');
  return fs.readFile(schemaPath, 'utf8');
}

export function isConnectionError(err) {
  if (!err) return false;
  const code = err.code;
  if (
    code === '08001' ||
    code === '08006' ||
    code === '57P01' ||
    code === '57P02' ||
    code === '57P03' ||
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'EPIPE'
  ) {
    return true;
  }
  const msg = String(err.message || '');
  return (
    /timeout exceeded when trying to connect/i.test(msg) ||
    /connection terminated/i.test(msg) ||
    /query read timeout/i.test(msg) ||
    /socket hang up/i.test(msg)
  );
}

/**
 * Create a database adapter around any pg.Pool-compatible instance.
 * Exported separately so transaction cleanup and pool diagnostics can be unit-tested.
 */
export function createPoolAdapter(pool, { max } = {}) {
  const getPoolStats = () => ({
    totalCount: Number(pool.totalCount ?? 0),
    idleCount: Number(pool.idleCount ?? 0),
    waitingCount: Number(pool.waitingCount ?? 0),
    max: Number(max ?? pool.options?.max ?? 0),
  });

  if (typeof pool.on === 'function') {
    pool.on('error', (err) => {
      console.error('PostgreSQL pool idle client error:', {
        name: err?.name,
        code: err?.code,
        message: err?.message,
        pool: getPoolStats(),
      });
    });
  }

  return {
    getPoolStats,
    async query(text, params = []) {
      try {
        return await pool.query(text, params);
      } catch (err) {
        if (isConnectionError(err)) {
          console.error('PostgreSQL query connection error:', {
            code: err?.code,
            message: err?.message,
            pool: getPoolStats(),
          });
        }
        throw err;
      }
    },
    async withTransaction(fn) {
      let client;
      try {
        client = await pool.connect();
      } catch (err) {
        console.error('PostgreSQL pool connect failed:', {
          code: err?.code,
          message: err?.message,
          pool: getPoolStats(),
        });
        throw err;
      }

      let destroyClient = false;
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        if (isConnectionError(err)) {
          destroyClient = true;
        }
        try {
          await client.query('ROLLBACK');
        } catch (rollbackErr) {
          // Broken socket or aborted connection — destroy instead of recycling.
          destroyClient = true;
          console.error('PostgreSQL ROLLBACK failed:', {
            code: rollbackErr?.code,
            message: rollbackErr?.message,
            pool: getPoolStats(),
          });
        }
        throw err;
      } finally {
        client.release(destroyClient);
      }
    },
    async initSchema() {
      const sql = await loadSchemaSql();
      await pool.query(sql);
    },
    async close() {
      await pool.end();
    },
  };
}

/**
 * Create a PostgreSQL database adapter backed by pg.Pool.
 * Uses client-side query_timeout (not startup `options=-c statement_timeout`)
 * so it stays compatible with Neon's PgBouncer `-pooler` endpoints.
 */
export function createPgDatabase({
  connectionString,
  ssl,
  max = 10,
  idleTimeoutMillis = 15_000,
  connectionTimeoutMillis = 10_000,
  queryTimeoutMillis = 12_000,
}) {
  if (!connectionString) {
    throw new Error('DATABASE_URL environment variable is required.');
  }

  const pool = new pg.Pool({
    connectionString,
    ssl: ssl ? { rejectUnauthorized: false } : false,
    max,
    idleTimeoutMillis,
    connectionTimeoutMillis,
    query_timeout: queryTimeoutMillis,
    keepAlive: true,
    keepAliveInitialDelayMillis: 10_000,
  });

  return createPoolAdapter(pool, { max });
}
