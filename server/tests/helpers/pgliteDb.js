import { PGlite } from '@electric-sql/pglite';
import { loadSchemaSql } from '../../src/db.js';

/**
 * In-process real PostgreSQL (WASM) adapter for automated tests.
 * Uses a simple async mutex around transactions so concurrent Promise.all()
 * calls serialize identically to PostgreSQL row locks.
 */
export async function createPgliteDatabase() {
  const pg = new PGlite();
  const sql = await loadSchemaSql();
  await pg.exec(sql);

  let lockChain = Promise.resolve();

  function runExclusive(fn) {
    const next = lockChain.then(fn, fn);
    lockChain = next.then(
      () => undefined,
      () => undefined,
    );
    return next;
  }

  return {
    async query(text, params = []) {
      return runExclusive(() => pg.query(text, params));
    },
    async withTransaction(fn) {
      return runExclusive(async () => {
        await pg.query('BEGIN');
        try {
          const client = {
            query: (text, params = []) => pg.query(text, params),
          };
          const result = await fn(client);
          await pg.query('COMMIT');
          return result;
        } catch (err) {
          try {
            await pg.query('ROLLBACK');
          } catch {
            // Preserve original error
          }
          throw err;
        }
      });
    },
    async initSchema() {
      const schemaSql = await loadSchemaSql();
      await pg.exec(schemaSql);
    },
    async close() {
      await pg.close();
    },
  };
}
