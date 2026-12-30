import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import crypto from 'node:crypto';
import { io as ioClient } from 'socket.io-client';
import { createPgliteDatabase } from './helpers/pgliteDb.js';
import { createApp } from '../src/app.js';
import { attachSocket, createPresenceTracker } from '../src/socket.js';

async function startTestServer() {
  const db = await createPgliteDatabase();
  const presence = createPresenceTracker();
  const app = createApp({ db, presence });
  const httpServer = http.createServer(app);
  const io = attachSocket({ httpServer, db, presence });

  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const { port } = httpServer.address();
  const baseUrl = `http://127.0.0.1:${port}`;

  async function api(path, { method = 'GET', token, body } = {}) {
    const headers = { 'content-type': 'application/json' };
    if (token) headers.authorization = `Bearer ${token}`;
    const res = await fetch(`${baseUrl}${path}`, {
      method,
      headers,
      body: body ? JSON.stringify(body) : undefined,
    });
    const json = await res.json();
    return { status: res.status, json };
  }

  function connectSocket(token) {
    return new Promise((resolve, reject) => {
      const socket = ioClient(baseUrl, {
        auth: { token },
        transports: ['websocket'],
        reconnection: false,
      });
      socket.once('connect', () => resolve(socket));
      socket.once('connect_error', reject);
    });
  }

  async function close() {
    io.close();
    await new Promise((resolve) => httpServer.close(resolve));
    await db.close();
  }

  return { db, baseUrl, api, connectSocket, close };
}

function emitAck(socket, event, payload) {
  return new Promise((resolve) => socket.emit(event, payload, resolve));
}

test('full REST + Socket.IO real-time collaboration, anti-impersonation, conflict Undo, and reconnect sync', async () => {
  const srv = await startTestServer();
  let sockA;
  let sockB;
  let sockAReconnect;

  try {
    // Health endpoint
    const health = await srv.api('/api/health');
    assert.equal(health.status, 200);
    assert.equal(health.json.status, 'ok');

    // Unauthenticated board list rejected
    const unauth = await srv.api('/api/boards');
    assert.equal(unauth.status, 401);

    // Two users enter the SAME nickname
    const sessA = await srv.api('/api/sessions', { method: 'POST', body: { nickname: 'Sam' } });
    const sessB = await srv.api('/api/sessions', { method: 'POST', body: { nickname: 'Sam' } });
    assert.equal(sessA.status, 201);
    assert.equal(sessB.status, 201);
    assert.notEqual(sessA.json.sessionId, sessB.json.sessionId);

    // Create board as A
    const createdBoard = await srv.api('/api/boards', {
      method: 'POST',
      token: sessA.json.sessionToken,
      body: { title: 'Live Architecture' },
    });
    assert.equal(createdBoard.status, 201);
    const boardId = createdBoard.json.board.id;
    const pageId = createdBoard.json.pages[0].id;

    // Anti-impersonation: client cannot pass forged actorId/userId
    const spoof = await srv.api(`/api/boards/${boardId}/objects`, {
      method: 'POST',
      token: sessA.json.sessionToken,
      body: {
        clientOpId: crypto.randomUUID(),
        pageId,
        type: 'rect',
        actorId: sessB.json.sessionId,
        props: { x: 10, y: 10, w: 50, h: 50, stroke: '#000000', fill: '#ffffff', strokeWidth: 2 },
      },
    });
    assert.equal(spoof.status, 400);

    // Invalid socket token rejected
    await assert.rejects(() => srv.connectSocket('bad-token-12345678901234567890'));

    // Connect A and B
    sockA = await srv.connectSocket(sessA.json.sessionToken);
    sockB = await srv.connectSocket(sessB.json.sessionToken);

    const joinA = await emitAck(sockA, 'board:join', { boardId });
    const joinB = await emitAck(sockB, 'board:join', { boardId });
    assert.equal(joinA.ok, true);
    assert.equal(joinB.ok, true);
    assert.equal(joinB.participants.length, 2);

    // A creates rect -> B receives real-time event immediately (with clientOpId echoed for optimistic reconciliation)
    const createOpId = crypto.randomUUID();
    const bReceived = new Promise((resolve) => sockB.once('board:event', resolve));
    const createRes = await emitAck(sockA, 'object:create', {
      boardId,
      pageId,
      clientOpId: createOpId,
      type: 'rect',
      props: { x: 40, y: 50, w: 120, h: 80, stroke: '#111827', fill: '#dbeafe', strokeWidth: 2 },
    });
    assert.equal(createRes.ok, true);
    const liveEvent = await bReceived;
    assert.equal(liveEvent.object.id, createRes.object.id);
    assert.equal(liveEvent.clientOpId, createOpId);

    // B moves A's rect -> A receives update
    const aReceived = new Promise((resolve) => sockA.once('board:event', resolve));
    const moveRes = await emitAck(sockB, 'object:update', {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: createRes.object.id,
      patch: { x: 250, y: 180 },
    });
    assert.equal(moveRes.ok, true);
    const moveEvent = await aReceived;
    assert.equal(moveEvent.object.props.x, 250);

    // A tries to undo -> MUST return conflict
    const undoRes = await emitAck(sockA, 'action:undo', { boardId });
    assert.equal(undoRes.ok, false);
    assert.equal(undoRes.status, 'conflict');

    // Disconnect A, make an edit as B, reconnect A with lastSeq -> receives delta event
    const lastSeq = moveEvent.event.seq;
    sockA.disconnect();

    const colorRes = await emitAck(sockB, 'object:update', {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: createRes.object.id,
      patch: { fill: '#fde68a' },
    });
    assert.equal(colorRes.ok, true);

    sockAReconnect = await srv.connectSocket(sessA.json.sessionToken);
    const rejoin = await emitAck(sockAReconnect, 'board:join', { boardId, lastSeq });
    assert.equal(rejoin.ok, true);
    assert.equal(rejoin.mode, 'delta');
    assert.equal(rejoin.delta.events.length, 1);
    assert.equal(rejoin.delta.events[0].eventType, 'update');
    assert.equal(rejoin.snapshot.objects[0].props.fill, '#fde68a');
    assert.equal(rejoin.snapshot.historySummary.nextUndo.hasConflict, true);
  } finally {
    sockA?.disconnect();
    sockB?.disconnect();
    sockAReconnect?.disconnect();
    await srv.close();
  }
});

test('regression: socket mutations minimize critical-path DB round-trips and deliver history:state asynchronously', async () => {
  const rawDb = await createPgliteDatabase();
  const txQueryCounts = [];
  const wrappedDb = {
    query: (text, params) => rawDb.query(text, params),
    withTransaction: (fn) => {
      const record = { count: 1 }; // BEGIN
      txQueryCounts.push(record);
      return rawDb
        .withTransaction((tx) =>
          fn({
            query: (text, params) => {
              record.count += 1;
              return tx.query(text, params);
            },
          }),
        )
        .then((res) => {
          record.count += 1; // COMMIT
          return res;
        });
    },
    initSchema: () => rawDb.initSchema(),
    close: () => rawDb.close(),
  };

  const presence = createPresenceTracker();
  const app = createApp({ db: wrappedDb, presence });
  const httpServer = http.createServer(app);
  const io = attachSocket({ httpServer, db: wrappedDb, presence });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

  let sockA;
  let sockB;
  try {
    const createSess = async (nickname) => {
      const r = await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nickname }),
      });
      return r.json();
    };
    const sessA = await createSess('Alice');
    const sessB = await createSess('Bob');
    const boardRes = await fetch(`${baseUrl}/api/boards`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${sessA.sessionToken}`,
      },
      body: JSON.stringify({ title: 'Perf Check' }),
    });
    const { board, pages } = await boardRes.json();

    const connect = (token) =>
      new Promise((resolve, reject) => {
        const s = ioClient(baseUrl, { auth: { token }, transports: ['websocket'], reconnection: false });
        s.once('connect', () => resolve(s));
        s.once('connect_error', reject);
      });
    sockA = await connect(sessA.sessionToken);
    sockB = await connect(sessB.sessionToken);
    await emitAck(sockA, 'board:join', { boardId: board.id });
    await emitAck(sockB, 'board:join', { boardId: board.id });

    // Create write tx must complete in <= 7 DB round-trips (down from 17–21) and still emit history:state
    txQueryCounts.length = 0;
    const histPromise = new Promise((resolve) => sockA.once('history:state', resolve));
    const evPromise = new Promise((resolve) => sockB.once('board:event', resolve));
    const objId = crypto.randomUUID();
    const ack = await emitAck(sockA, 'object:create', {
      boardId: board.id,
      pageId: pages[0].id,
      clientOpId: crypto.randomUUID(),
      objectId: objId,
      type: 'rect',
      props: { x: 10, y: 20, w: 80, h: 60, stroke: '#000000', fill: '#dbeafe', strokeWidth: 2 },
    });
    assert.equal(ack.ok, true);
    assert.equal(ack.historySummary, undefined, 'Socket write path must not block on historySummary');
    await evPromise;
    assert.ok(
      txQueryCounts[0].count <= 7,
      `Expected <= 7 DB round-trips in create write tx, got ${txQueryCounts[0].count}`,
    );
    const histState = await histPromise;
    assert.equal(histState.historySummary.canUndo, true);
    assert.equal(histState.historySummary.nextUndo.title, 'Add rectangle');

    // Update write tx must also complete in <= 7 DB round-trips
    txQueryCounts.length = 0;
    const updEvPromise = new Promise((resolve) => sockB.once('board:event', resolve));
    const updAck = await emitAck(sockA, 'object:update', {
      boardId: board.id,
      clientOpId: crypto.randomUUID(),
      objectId: objId,
      patch: { x: 200 },
    });
    assert.equal(updAck.ok, true);
    await updEvPromise;
    assert.ok(
      txQueryCounts[0].count <= 7,
      `Expected <= 7 DB round-trips in update write tx, got ${txQueryCounts[0].count}`,
    );

    // Delete write tx must also complete in <= 7 DB round-trips
    txQueryCounts.length = 0;
    const delEvPromise = new Promise((resolve) => sockB.once('board:event', resolve));
    const delAck = await emitAck(sockA, 'object:delete', {
      boardId: board.id,
      clientOpId: crypto.randomUUID(),
      objectId: objId,
    });
    assert.equal(delAck.ok, true);
    await delEvPromise;
    assert.ok(
      txQueryCounts[0].count <= 7,
      `Expected <= 7 DB round-trips in delete write tx, got ${txQueryCounts[0].count}`,
    );
  } finally {
    sockA?.disconnect();
    sockB?.disconnect();
    io.close();
    await new Promise((resolve) => httpServer.close(resolve));
    await rawDb.close();
  }
});

test('eraser delete flow persists, syncs deleted:true to other tabs, and supports undo', async () => {
  const srv = await startTestServer();
  let sockA;
  let sockB;
  try {
    const sessA = await srv.api('/api/sessions', { method: 'POST', body: { nickname: 'Alice' } });
    const sessB = await srv.api('/api/sessions', { method: 'POST', body: { nickname: 'Bob' } });
    const createdBoard = await srv.api('/api/boards', {
      method: 'POST',
      token: sessA.json.sessionToken,
      body: { title: 'Erase Flow Board' },
    });
    const boardId = createdBoard.json.board.id;
    const pageId = createdBoard.json.pages[0].id;

    sockA = await srv.connectSocket(sessA.json.sessionToken);
    sockB = await srv.connectSocket(sessB.json.sessionToken);
    await emitAck(sockA, 'board:join', { boardId });
    await emitAck(sockB, 'board:join', { boardId });

    const shapes = [
      { type: 'rect', title: 'Erase rectangle', props: { x: 10, y: 10, w: 60, h: 40, stroke: '#0f172a', fill: '#dbeafe', strokeWidth: 2 } },
      { type: 'circle', title: 'Erase circle', props: { x: 120, y: 80, r: 25, stroke: '#0f172a', fill: '#dcfce7', strokeWidth: 2 } },
      { type: 'text', title: 'Erase text', props: { x: 40, y: 160, text: 'Note', fill: '#0f172a', fontSize: 20 } },
      { type: 'stroke', title: 'Erase stroke', props: { points: [{ x: 10, y: 10 }, { x: 30, y: 40 }], stroke: '#0f172a', strokeWidth: 2, offsetX: 0, offsetY: 0 } },
    ];

    for (const shape of shapes) {
      const objectId = crypto.randomUUID();
      const bCreateEventP = new Promise((resolve) => sockB.once('board:event', resolve));
      const cAck = await emitAck(sockA, 'object:create', {
        boardId,
        pageId,
        clientOpId: crypto.randomUUID(),
        objectId,
        type: shape.type,
        props: shape.props,
      });
      assert.equal(cAck.ok, true);
      const bCreateEvent = await bCreateEventP;
      assert.equal(bCreateEvent.event.eventType, 'create');

      const bDelEventP = new Promise((resolve) => sockB.once('board:event', resolve));
      const dOpId = crypto.randomUUID();
      const dAck = await emitAck(sockB, 'object:delete', {
        boardId,
        clientOpId: dOpId,
        objectId,
        title: shape.title,
      });
      assert.equal(dAck.ok, true);
      assert.equal(dAck.status, 'applied');
      assert.equal(dAck.object.deleted, true);

      const bDelEvent = await bDelEventP;
      assert.equal(bDelEvent.event.eventType, 'delete');
      assert.equal(bDelEvent.object.deleted, true);
      assert.equal(bDelEvent.clientOpId, dOpId);
    }

    // Fresh snapshot must have zero remaining objects (never silently restored)
    const snap = await srv.api(`/api/boards/${boardId}`, { token: sessA.json.sessionToken });
    assert.equal(snap.json.objects.length, 0);

    // Undo last erase restores the stroke cleanly
    const undoRes = await emitAck(sockB, 'action:undo', { boardId });
    assert.equal(undoRes.ok, true);
    assert.equal(undoRes.object.deleted, false);
    const snapAfterUndo = await srv.api(`/api/boards/${boardId}`, { token: sessA.json.sessionToken });
    assert.equal(snapAfterUndo.json.objects.length, 1);
  } finally {
    sockA?.disconnect();
    sockB?.disconnect();
    await srv.close();
  }
});

test('failed object:delete rolls back transaction cleanly and returns meaningful error payload', async () => {
  const rawDb = await createPgliteDatabase();
  let failNextDeleteInsert = false;
  const wrappedDb = {
    query: (text, params) => rawDb.query(text, params),
    withTransaction: (fn) =>
      rawDb.withTransaction((tx) =>
        fn({
          query: (text, params) => {
            if (failNextDeleteInsert && /INSERT INTO user_actions/i.test(text) && /'delete'/.test(text)) {
              failNextDeleteInsert = false;
              const err = new Error('Simulated connection drop during delete');
              err.code = '08006';
              throw err;
            }
            return tx.query(text, params);
          },
        }),
      ),
    initSchema: () => rawDb.initSchema(),
    close: () => rawDb.close(),
  };

  const presence = createPresenceTracker();
  const app = createApp({ db: wrappedDb, presence });
  const httpServer = http.createServer(app);
  const io = attachSocket({ httpServer, db: wrappedDb, presence });
  await new Promise((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
  const baseUrl = `http://127.0.0.1:${httpServer.address().port}`;

  let sockA;
  try {
    const sess = await (
      await fetch(`${baseUrl}/api/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ nickname: 'Alice' }),
      })
    ).json();
    const created = await (
      await fetch(`${baseUrl}/api/boards`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          authorization: `Bearer ${sess.sessionToken}`,
        },
        body: JSON.stringify({ title: 'Rollback Board' }),
      })
    ).json();
    const boardId = created.board.id;
    const pageId = created.pages[0].id;

    sockA = await new Promise((resolve, reject) => {
      const s = ioClient(baseUrl, { auth: { token: sess.sessionToken }, transports: ['websocket'], reconnection: false });
      s.once('connect', () => resolve(s));
      s.once('connect_error', reject);
    });
    await emitAck(sockA, 'board:join', { boardId });

    const objectId = crypto.randomUUID();
    const cAck = await emitAck(sockA, 'object:create', {
      boardId,
      pageId,
      clientOpId: crypto.randomUUID(),
      objectId,
      type: 'rect',
      props: { x: 20, y: 20, w: 60, h: 40, stroke: '#0f172a', fill: '#dbeafe', strokeWidth: 2 },
    });
    assert.equal(cAck.ok, true);

    let unexpectedBroadcast = false;
    sockA.once('board:event', () => {
      unexpectedBroadcast = true;
    });

    failNextDeleteInsert = true;
    const failedDel = await emitAck(sockA, 'object:delete', {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId,
      title: 'Erase rectangle',
    });
    assert.equal(failedDel.ok, false);
    assert.equal(failedDel.status, 503);
    assert.match(failedDel.error, /database connection error/i);
    assert.equal(unexpectedBroadcast, false);

    // Transaction must have rolled back: object is still active in DB
    const snap = await (
      await fetch(`${baseUrl}/api/boards/${boardId}`, {
        headers: { authorization: `Bearer ${sess.sessionToken}` },
      })
    ).json();
    assert.equal(snap.objects.length, 1);
    assert.equal(snap.objects[0].id, objectId);
  } finally {
    sockA?.disconnect();
    io.close();
    await new Promise((resolve) => httpServer.close(resolve));
    await rawDb.close();
  }
});

test('text object full lifecycle: create, edit, move, recolor, resize font, sync, undo, redo, delete, and validation', async () => {
  const srv = await startTestServer();
  let sockA;
  let sockB;
  try {
    const sessA = await srv.api('/api/sessions', { method: 'POST', body: { nickname: 'Alice' } });
    const sessB = await srv.api('/api/sessions', { method: 'POST', body: { nickname: 'Bob' } });
    const createdBoard = await srv.api('/api/boards', {
      method: 'POST',
      token: sessA.json.sessionToken,
      body: { title: 'Text Lifecycle Board' },
    });
    const boardId = createdBoard.json.board.id;
    const pageId = createdBoard.json.pages[0].id;

    sockA = await srv.connectSocket(sessA.json.sessionToken);
    sockB = await srv.connectSocket(sessB.json.sessionToken);
    await emitAck(sockA, 'board:join', { boardId });
    await emitAck(sockB, 'board:join', { boardId });

    // Empty / whitespace-only text must be rejected by Zod validation
    const badText = await emitAck(sockA, 'object:create', {
      boardId,
      pageId,
      clientOpId: crypto.randomUUID(),
      objectId: crypto.randomUUID(),
      type: 'text',
      props: { x: 100, y: 100, text: '   ', fill: '#0f172a', fontSize: 22 },
    });
    assert.equal(badText.ok, false);
    assert.equal(badText.status, 400);

    // Create text -> syncs to Tab B
    const textId = crypto.randomUUID();
    const bCreateP = new Promise((r) => sockB.once('board:event', r));
    const cAck = await emitAck(sockA, 'object:create', {
      boardId,
      pageId,
      clientOpId: crypto.randomUUID(),
      objectId: textId,
      type: 'text',
      props: { x: 120, y: 140, text: 'Initial note', fill: '#0f172a', fontSize: 22 },
    });
    assert.equal(cAck.ok, true);
    const bCreate = await bCreateP;
    assert.equal(bCreate.object.type, 'text');
    assert.equal(bCreate.object.props.text, 'Initial note');

    // Edit text content
    const bEditP = new Promise((r) => sockB.once('board:event', r));
    const eAck = await emitAck(sockA, 'object:update', {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: textId,
      patch: { text: 'Updated note' },
      title: 'Edit text',
    });
    assert.equal(eAck.ok, true);
    assert.equal((await bEditP).object.props.text, 'Updated note');

    // Move + recolor + fontSize update
    const mAck = await emitAck(sockA, 'object:update', {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: textId,
      patch: { x: 260, y: 210 },
    });
    assert.equal(mAck.ok, true);
    assert.equal(mAck.object.props.x, 260);

    const colAck = await emitAck(sockA, 'object:update', {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: textId,
      patch: { fill: '#2563eb' },
    });
    assert.equal(colAck.ok, true);
    assert.equal(colAck.object.props.fill, '#2563eb');

    const fsAck = await emitAck(sockA, 'object:update', {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: textId,
      patch: { fontSize: 32 },
    });
    assert.equal(fsAck.ok, true);
    assert.equal(fsAck.object.props.fontSize, 32);

    // Undo / Redo fontSize
    const uFont = await emitAck(sockA, 'action:undo', { boardId });
    assert.equal(uFont.ok, true);
    assert.equal(uFont.object.props.fontSize, 22);
    const rFont = await emitAck(sockA, 'action:redo', { boardId });
    assert.equal(rFont.ok, true);
    assert.equal(rFont.object.props.fontSize, 32);

    // Delete + Undo delete persists cleanly
    const delAck = await emitAck(sockA, 'object:delete', {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: textId,
      title: 'Erase text',
    });
    assert.equal(delAck.ok, true);
    assert.equal(delAck.object.deleted, true);

    const undoDel = await emitAck(sockA, 'action:undo', { boardId });
    assert.equal(undoDel.ok, true);
    assert.equal(undoDel.object.deleted, false);
    assert.equal(undoDel.object.props.text, 'Updated note');
    assert.equal(undoDel.object.props.fill, '#2563eb');
  } finally {
    sockA?.disconnect();
    sockB?.disconnect();
    await srv.close();
  }
});
