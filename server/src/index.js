import http from 'node:http';
import { config } from './config.js';
import { createPgDatabase } from './db.js';
import { createApp } from './app.js';
import { attachSocket, createPresenceTracker } from './socket.js';

async function main() {
  const db = createPgDatabase({
    connectionString: config.databaseUrl,
    ssl: config.pgSsl,
  });

  await db.initSchema();

  const presence = createPresenceTracker();
  const app = createApp({ db, presence });
  const httpServer = http.createServer(app);
  const io = attachSocket({ httpServer, db, presence });

  httpServer.listen(config.port, () => {
    console.log(`Task 7 server listening on port ${config.port} (${config.nodeEnv})`);
    console.log(`Allowed client origins: ${config.clientOrigins.join(', ')}`);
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
