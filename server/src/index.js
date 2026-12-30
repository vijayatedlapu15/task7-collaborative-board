import http from 'node:http';
import { config, describeDatabaseTarget } from './config.js';
import { createPgDatabase } from './db.js';
import { createApp } from './app.js';
import { attachSocket, createPresenceTracker } from './socket.js';

async function main() {
  const target = describeDatabaseTarget(config.databaseUrl);
  const db = createPgDatabase({
    connectionString: config.databaseUrl,
    ssl: config.pgSsl,
    max: config.pgPoolMax,
    idleTimeoutMillis: config.pgIdleTimeoutMs,
    connectionTimeoutMillis: config.pgConnectionTimeoutMs,
    queryTimeoutMillis: config.pgQueryTimeoutMs,
  });

  if (target.isNeon && !target.isPooled) {
    console.warn(
      'Database notice: Neon host detected without "-pooler". Prefer Neon pooled connection string for Render production traffic.',
    );
  }

  await db.initSchema();

  const presence = createPresenceTracker();
  const app = createApp({ db, presence });
  const httpServer = http.createServer(app);
  const io = attachSocket({ httpServer, db, presence });

  httpServer.listen(config.port, () => {
    console.log(`Task 7 server listening on port ${config.port} (${config.nodeEnv})`);
    console.log(`Allowed client origins: ${config.clientOrigins.join(', ')}`);
    console.log('Database pool configured:', {
      max: config.pgPoolMax,
      idleTimeoutMs: config.pgIdleTimeoutMs,
      connectionTimeoutMs: config.pgConnectionTimeoutMs,
      queryTimeoutMs: config.pgQueryTimeoutMs,
      isNeon: target.isNeon,
      isPooled: target.isPooled,
    });
  });

  async function shutdown(signal) {
    console.log(`Received ${signal}, shutting down gracefully...`);
    io.close();
    httpServer.close(async () => {
      await db.close();
      process.exit(0);
    });
    setTimeout(() => process.exit(1), 5000).unref();
  }

  process.on('SIGINT', () => shutdown('SIGINT'));
  process.on('SIGTERM', () => shutdown('SIGTERM'));
}

main().catch((err) => {
  console.error('Fatal server startup error:', err);
  process.exit(1);
});
