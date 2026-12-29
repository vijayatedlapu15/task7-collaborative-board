import fs from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pg from 'pg';

const __dirname = path.dirname(fileURLToPath(import.meta.url));

export async function loadSchemaSql() {
  const schemaPath = path.join(__dirname, 'schema.sql');
  return fs.readFile(schemaPath, 'utf8');
}

/**
 * Create a PostgreSQL database adapter backed by pg.Pool.
 */
export function createPgDatabase({ connectionString, ssl }) {
  if (!connectionString) {
    throw new Error('DATABASE_URL environment variable is required.');
  }

  const pool = new pg.Pool({
    connectionString,
    ssl: ssl ? { rejectUnauthorized: false } : false,
    max: 10,
    idleTimeoutMillis: 30_000,
    connectionTimeoutMillis: 10_000,
  });

  return {
    async query(text, params = []) {
      return pool.query(text, params);
    },
    async withTransaction(fn) {
      const client = await pool.connect();
      try {
        await client.query('BEGIN');
        const result = await fn(client);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        try {
          await client.query('ROLLBACK');
        } catch {
          // Preserve original error
        }
        throw err;
      } finally {
        client.release();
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
