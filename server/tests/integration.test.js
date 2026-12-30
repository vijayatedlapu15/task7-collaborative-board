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
