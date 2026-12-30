import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import { io as ioClient } from 'socket.io-client';
import { createPoolAdapter, isConnectionError } from '../src/db.js';
import { describeDatabaseTarget } from '../src/config.js';
import { createApp } from '../src/app.js';
import { attachSocket, createPresenceTracker } from '../src/socket.js';
import { createSession } from '../src/auth.js';
import { createBoard, getUserHistorySummary } from '../src/engine.js';
import { createPgliteDatabase } from './helpers/pgliteDb.js';

function createFakePool({ failRollback = false, errorToThrow = null } = {}) {
  const pool = new EventEmitter();
  const releases = [];
  pool.totalCount = 3;
  pool.idleCount = 2;
  pool.waitingCount = 0;
  pool.options = { max: 10 };
  pool.query = async () => ({ rows: [{ ok: 1 }] });
  pool.connect = async () => {
    const client = {
      async query(text) {
        if (text === 'ROLLBACK' && failRollback) {
          throw new Error('Connection terminated unexpectedly');
        }
        if (text === 'SELECT boom' && errorToThrow) {
          throw errorToThrow;
        }
        return { rows: [] };
      },
      release(destroy) {
        releases.push(Boolean(destroy));
      },
    };
    return client;
  };
  pool.end = async () => {};
  return { pool, releases };
}

test('pool adapter exposes stats, releases normally on app errors, and destroys broken clients', async () => {
  // Normal success -> release(false)
  const ok = createFakePool();
  const okDb = createPoolAdapter(ok.pool, { max: 10 });
  assert.deepEqual(okDb.getPoolStats(), { totalCount: 3, idleCount: 2, waitingCount: 0, max: 10 });
  await okDb.withTransaction(async (tx) => {
    await tx.query('SELECT 1');
  });
  assert.deepEqual(ok.releases, [false]);

  // App-level error with healthy rollback -> release(false)
  const appErr = createFakePool({ errorToThrow: new Error('Check constraint failed') });
  const appErrDb = createPoolAdapter(appErr.pool, { max: 10 });
  await assert.rejects(() =>
    appErrDb.withTransaction(async (tx) => {
      await tx.query('SELECT boom');
    }),
  );
  assert.deepEqual(appErr.releases, [false]);

  // Connection error -> destroy client via release(true)
  const connErr = new Error('Connection reset');
  connErr.code = 'ECONNRESET';
  const broken = createFakePool({ errorToThrow: connErr });
  const brokenDb = createPoolAdapter(broken.pool, { max: 10 });
  await assert.rejects(() =>
    brokenDb.withTransaction(async (tx) => {
      await tx.query('SELECT boom');
    }),
  );
  assert.deepEqual(broken.releases, [true]);

  // Failed ROLLBACK -> destroy client via release(true)
  const badRb = createFakePool({ failRollback: true, errorToThrow: new Error('Boom') });
  const badRbDb = createPoolAdapter(badRb.pool, { max: 10 });
  await assert.rejects(() =>
    badRbDb.withTransaction(async (tx) => {
      await tx.query('SELECT boom');
    }),
  );
  assert.deepEqual(badRb.releases, [true]);

  assert.equal(isConnectionError(new Error('timeout exceeded when trying to connect')), true);
  assert.equal(isConnectionError(new Error('Query read timeout')), true);
  assert.equal(isConnectionError(new Error('syntax error')), false);
});

test('describeDatabaseTarget detects Neon pooled vs direct without exposing credentials', () => {
  assert.deepEqual(
    describeDatabaseTarget('postgresql://user:secret@ep-cool-pooler.us-east-2.aws.neon.tech/db?sslmode=require'),
    { isNeon: true, isPooled: true },
  );
  assert.deepEqual(
    describeDatabaseTarget('postgresql://user:secret@ep-cool.us-east-2.aws.neon.tech/db?sslmode=require'),
    { isNeon: true, isPooled: false },
  );
  assert.deepEqual(describeDatabaseTarget('postgresql://localhost:5432/db'), {
    isNeon: false,
    isPooled: false,
  });
});

test('getUserHistorySummary runs without opening a BEGIN/COMMIT transaction', async () => {
  const rawDb = await createPgliteDatabase();
  let txCount = 0;
  let queryCount = 0;
  const instrumentedDb = {
    query: (text, params) => {
      queryCount += 1;
      return rawDb.query(text, params);
    },
    withTransaction: (fn) => {
      txCount += 1;
      return rawDb.withTransaction(fn);
    },
    initSchema: () => rawDb.initSchema(),
    close: () => rawDb.close(),
  };

  try {
    const sA = await createSession(rawDb, 'Alice');
    const { board } = await createBoard(rawDb, {
      title: 'Summary Read Test',
      session: { id: sA.sessionId, nickname: 'Alice' },
    });

    txCount = 0;
    queryCount = 0;
    const summary = await getUserHistorySummary(instrumentedDb, board.id, sA.sessionId);
    assert.equal(txCount, 0, 'Read-only history summary must not open a transaction');
    assert.ok(queryCount >= 1);
    assert.equal(summary.canUndo, false);
  } finally {
    await rawDb.close();
  }
});

test('/api/health includes pool diagnostics on 200 and 503 timeout responses', async () => {
  let shouldFail = false;
  const fakeDb = {
    getPoolStats: () => ({ totalCount: 10, idleCount: 0, waitingCount: shouldFail ? 4 : 0, max: 10 }),
    query: async () => {
      if (shouldFail) {
        throw new Error('timeout exceeded when trying to connect');
      }
      return { rows: [{ '?column?': 1 }] };
    },
  };
  const app = createApp({ db: fakeDb });
  const srv = http.createServer(app);
  await new Promise((r) => srv.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${srv.address().port}`;
  try {
    const okRes = await fetch(`${url}/api/health`);
    assert.equal(okRes.status, 200);
    const okJson = await okRes.json();
    assert.deepEqual(okJson.pool, { totalCount: 10, idleCount: 0, waitingCount: 0, max: 10 });

    shouldFail = true;
    const errRes = await fetch(`${url}/api/health`);
    assert.equal(errRes.status, 503);
    const errJson = await errRes.json();
    assert.equal(errJson.database, 'disconnected');
    assert.deepEqual(errJson.pool, { totalCount: 10, idleCount: 0, waitingCount: 4, max: 10 });
  } finally {
    await new Promise((r) => srv.close(r));
  }
});

test('concurrent burst mutations coalesce history refreshes and leave zero leaked connections', async () => {
  const rawDb = await createPgliteDatabase();
  let inFlightTx = 0;
  let maxInFlightTx = 0;
  let totalQueryCalls = 0;
  const db = {
    getPoolStats: () => ({ totalCount: 2, idleCount: Math.max(0, 2 - inFlightTx), waitingCount: 0, max: 10 }),
    query: (text, params) => {
      totalQueryCalls += 1;
      return rawDb.query(text, params);
    },
    withTransaction: async (fn) => {
      inFlightTx += 1;
      maxInFlightTx = Math.max(maxInFlightTx, inFlightTx);
      try {
        return await rawDb.withTransaction(fn);
      } finally {
        inFlightTx -= 1;
      }
    },
    initSchema: () => rawDb.initSchema(),
    close: () => rawDb.close(),
  };

  const presence = createPresenceTracker();
  const app = createApp({ db, presence });
  const httpServer = http.createServer(app);
  const io = attachSocket({ httpServer, db, presence });
  await new Promise((r) => httpServer.listen(0, '127.0.0.1', r));
  const url = `http://127.0.0.1:${httpServer.address().port}`;

  let sockA;
  let sockB;
  try {
    const sA = await (
      await fetch(`${url}/api/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nickname: 'Alice' }),
      })
    ).json();
    const sB = await (
      await fetch(`${url}/api/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nickname: 'Bob' }),
      })
    ).json();
    const created = await (
      await fetch(`${url}/api/boards`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', authorization: `Bearer ${sA.sessionToken}` },
        body: JSON.stringify({ title: 'Burst Board' }),
      })
    ).json();

    const connect = (token) =>
      new Promise((resolve, reject) => {
        const s = ioClient(url, { auth: { token }, transports: ['websocket'], reconnection: false });
        s.once('connect', () => resolve(s));
        s.once('connect_error', reject);
      });
    sockA = await connect(sA.sessionToken);
    sockB = await connect(sB.sessionToken);
    const emitAck = (sock, ev, payload) => new Promise((r) => sock.emit(ev, payload, r));
    await emitAck(sockA, 'board:join', { boardId: created.board.id });
    await emitAck(sockB, 'board:join', { boardId: created.board.id });

    let historyUpdatesForA = 0;
    let lastSummaryForA = null;
    sockA.on('history:state', (p) => {
      historyUpdatesForA += 1;
      lastSummaryForA = p.historySummary;
    });

    const creates = Array.from({ length: 8 }, (_, idx) =>
      emitAck(sockA, 'object:create', {
        boardId: created.board.id,
        pageId: created.pages[0].id,
        clientOpId: crypto.randomUUID(),
        objectId: crypto.randomUUID(),
        type: 'rect',
        props: { x: 20 * idx, y: 20, w: 40, h: 40, stroke: '#0f172a', fill: '#dbeafe', strokeWidth: 2 },
      }),
    );
    const results = await Promise.all(creates);
    assert.ok(results.every((r) => r.ok));

    // Wait briefly for the coalesced async history refresh to finish
    await new Promise((r) => setTimeout(r, 150));

    assert.equal(inFlightTx, 0, 'All transactions must release cleanly');
    assert.ok(historyUpdatesForA >= 1, 'Actor must receive history:state');
    assert.ok(
      historyUpdatesForA < 8,
      `Expected history refreshes to coalesce (< 8), got ${historyUpdatesForA}`,
    );
    assert.equal(lastSummaryForA.undoCount, 8);
    assert.ok(totalQueryCalls > 0);
  } finally {
    sockA?.disconnect();
    sockB?.disconnect();
    io.close();
    await new Promise((r) => httpServer.close(r));
    await rawDb.close();
  }
});
