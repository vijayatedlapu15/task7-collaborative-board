import { config } from './config.js';
import { createPgDatabase } from './db.js';

async function main() {
  const db = createPgDatabase({
    connectionString: config.databaseUrl,
    ssl: config.pgSsl,
  });
  try {
    await db.initSchema();
    console.log('Database schema initialized successfully.');
  } finally {
    await db.close();
  }
}

main().catch((err) => {
  console.error('Failed to initialize database schema:', err);
  process.exit(1);
});
