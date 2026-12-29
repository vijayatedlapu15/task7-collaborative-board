import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { createPgliteDatabase } from './helpers/pgliteDb.js';
import { createSession, findSessionByToken } from '../src/auth.js';
import {
  createBoard,
  createObject,
  createPage,
  deleteObject,
  deletePage,
  dismissConflict,
  getBoardEventsSince,
  getBoardSnapshot,
  getCombinedHistory,
  listBoards,
  redoAction,
  undoAction,
  updateObject,
} from '../src/engine.js';

async function setup() {
  const db = await createPgliteDatabase();
  const sA = await createSession(db, 'Alex');
  const sB = await createSession(db, 'Alex'); // Intentionally SAME nickname
  const sessionA = { id: sA.sessionId, nickname: sA.nickname, token: sA.sessionToken };
  const sessionB = { id: sB.sessionId, nickname: sB.nickname, token: sB.sessionToken };
  const { board, pages } = await createBoard(db, { title: 'Sprint Sketch', session: sessionA });
  return { db, sessionA, sessionB, boardId: board.id, pageId: pages[0].id };
}

function makeRect(overrides = {}) {
  return {
    x: 100,
    y: 120,
    w: 160,
    h: 90,
    stroke: '#1e293b',
    fill: '#bfdbfe',
    strokeWidth: 2,
    ...overrides,
  };
}

function makeCircle(overrides = {}) {
  return {
    x: 60,
    y: 70,
    r: 35,
    stroke: '#0f172a',
    fill: '#bbf7d0',
    strokeWidth: 2,
    ...overrides,
  };
}

test('sessions allow duplicate nicknames with distinct internal IDs and hashed tokens', async () => {
  const { db, sessionA, sessionB } = await setup();
  try {
    assert.equal(sessionA.nickname, sessionB.nickname);
    assert.notEqual(sessionA.id, sessionB.id);
    assert.notEqual(sessionA.token, sessionB.token);

    const verifiedA = await findSessionByToken(db, sessionA.token);
    assert.equal(verifiedA.id, sessionA.id);
    assert.equal(await findSessionByToken(db, 'invalid-token-value-1234567890'), null);

    // Ensure raw token is never persisted in DB
    const { rows } = await db.query(`SELECT token_hash FROM sessions`);
    for (const row of rows) {
      assert.notEqual(row.token_hash, sessionA.token);
      assert.notEqual(row.token_hash, sessionB.token);
      assert.equal(row.token_hash.length, 64); // SHA-256 hex
    }
  } finally {
    await db.close();
  }
});

test('exact Task 7 scenario: A creates circle & rect, B moves rect, A undo returns strict conflict without silently skipping', async () => {
  const { db, sessionA, sessionB, boardId, pageId } = await setup();
  try {
    const circleRes = await createObject(db, {
      boardId,
      pageId,
      clientOpId: crypto.randomUUID(),
      type: 'circle',
      props: makeCircle(),
      session: sessionA,
    });
    const rectRes = await createObject(db, {
      boardId,
      pageId,
      clientOpId: crypto.randomUUID(),
      type: 'rect',
      props: makeRect({ x: 100, y: 120 }),
      session: sessionA,
    });
    const moveRes = await updateObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rectRes.object.id,
      patch: { x: 320, y: 260 },
      session: sessionB,
    });
    assert.equal(moveRes.status, 'applied');

    const beforeUndo = await getBoardSnapshot(db, boardId, sessionA.id);
    assert.equal(beforeUndo.historySummary.nextUndo.hasConflict, true);
    assert.equal(beforeUndo.historySummary.nextUndo.title, 'Add rectangle');

    // A presses Undo -> MUST conflict, MUST NOT delete rect, MUST NOT silently undo circle, MUST NOT push to redo stack
    const undoRes = await undoAction(db, { boardId, session: sessionA });
    assert.equal(undoRes.status, 'conflict');
    assert.equal(undoRes.title, 'Add rectangle');
    assert.match(undoRes.reason, /modified this rectangle/i);
    assert.equal(undoRes.historySummary.canRedo, false);

    const afterUndo = await getBoardSnapshot(db, boardId, sessionA.id);
    assert.equal(afterUndo.board.currentSeq, beforeUndo.board.currentSeq);
    assert.equal(afterUndo.objects.length, 2);
    const rect = afterUndo.objects.find((o) => o.id === rectRes.object.id);
    const circle = afterUndo.objects.find((o) => o.id === circleRes.object.id);
    assert.ok(circle, 'Circle must NOT be silently undone');
    assert.equal(rect.props.x, 320);
    assert.equal(rect.props.y, 260);

    // Explicit dismissal lets A clear ONLY the conflicted entry without touching the board
    const dismissRes = await dismissConflict(db, {
      boardId,
      actionId: undoRes.actionId,
      session: sessionA,
    });
    assert.equal(dismissRes.status, 'dismissed');
    assert.equal(dismissRes.historySummary.canRedo, false);
    assert.equal(dismissRes.historySummary.nextUndo.title, 'Add circle');

    // Now A can cleanly undo the circle while B's moved rectangle remains completely intact
    const undoCircle = await undoAction(db, { boardId, session: sessionA });
    assert.equal(undoCircle.status, 'applied');
    assert.equal(undoCircle.title, 'Add circle');

    const finalSnap = await getBoardSnapshot(db, boardId, sessionA.id);
    assert.equal(finalSnap.objects.length, 1);
    assert.equal(finalSnap.objects[0].id, rectRes.object.id);
    assert.equal(finalSnap.objects[0].props.x, 320);
  } finally {
    await db.close();
  }
});

test('disjoint property edits: A moves rect, B recolors rect -> A undo/redo preserves B color', async () => {
  const { db, sessionA, sessionB, boardId, pageId } = await setup();
  try {
    const rectRes = await createObject(db, {
      boardId,
      pageId,
      clientOpId: crypto.randomUUID(),
      type: 'rect',
      props: makeRect({ x: 10, y: 20, fill: '#bfdbfe' }),
      session: sessionA,
    });
    await updateObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rectRes.object.id,
      patch: { x: 200, y: 250 },
      session: sessionA,
    });
    await updateObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rectRes.object.id,
      patch: { fill: '#fca5a5' },
      session: sessionB,
    });

    const undoRes = await undoAction(db, { boardId, session: sessionA });
    assert.equal(undoRes.status, 'applied');
    assert.equal(undoRes.title, 'Move rectangle');
    assert.equal(undoRes.object.props.x, 10);
    assert.equal(undoRes.object.props.y, 20);
    assert.equal(undoRes.object.props.fill, '#fca5a5');

    const redoRes = await redoAction(db, { boardId, session: sessionA });
    assert.equal(redoRes.status, 'applied');
    assert.equal(redoRes.object.props.x, 200);
    assert.equal(redoRes.object.props.y, 250);
    assert.equal(redoRes.object.props.fill, '#fca5a5');
  } finally {
    await db.close();
  }
});

test('same-property conflict protects B on both Undo and Redo', async () => {
  const { db, sessionA, sessionB, boardId, pageId } = await setup();
  try {
    const rectRes = await createObject(db, {
      boardId,
      pageId,
      clientOpId: crypto.randomUUID(),
      type: 'rect',
      props: makeRect({ x: 10, y: 10 }),
      session: sessionA,
    });
    await updateObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rectRes.object.id,
      patch: { x: 100 },
      session: sessionA,
    });
    // B overwrites same property x -> A's Undo must conflict
    await updateObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rectRes.object.id,
      patch: { x: 400 },
      session: sessionB,
    });
    const undoConflict = await undoAction(db, { boardId, session: sessionA });
    assert.equal(undoConflict.status, 'conflict');

    // Now test Redo conflict: B undoes B's move -> A undoes A's move -> B moves again -> A's Redo must conflict
    const undoB = await undoAction(db, { boardId, session: sessionB });
    assert.equal(undoB.status, 'applied');
    const undoA = await undoAction(db, { boardId, session: sessionA });
    assert.equal(undoA.status, 'applied');
    assert.equal(undoA.object.props.x, 10);

    await updateObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rectRes.object.id,
      patch: { x: 555 },
      session: sessionB,
    });
    const redoConflict = await redoAction(db, { boardId, session: sessionA });
    assert.equal(redoConflict.status, 'conflict');

    const snap = await getBoardSnapshot(db, boardId, sessionA.id);
    assert.equal(snap.objects[0].props.x, 555);
  } finally {
    await db.close();
  }
});

test('delete undo restores object at B moved position, and deleted object blocks B earlier move undo', async () => {
  const { db, sessionA, sessionB, boardId, pageId } = await setup();
  try {
    const rectRes = await createObject(db, {
      boardId,
      pageId,
      clientOpId: crypto.randomUUID(),
      type: 'rect',
      props: makeRect({ x: 50, y: 50 }),
      session: sessionA,
    });
    await updateObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rectRes.object.id,
      patch: { x: 280, y: 190 },
      session: sessionB,
    });
    await deleteObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rectRes.object.id,
      session: sessionA,
    });

    // While deleted by A, B cannot undo earlier move
    const bUndo = await undoAction(db, { boardId, session: sessionB });
    assert.equal(bUndo.status, 'conflict');

    // A undoes delete -> restores at B's moved coordinates
    const aUndo = await undoAction(db, { boardId, session: sessionA });
    assert.equal(aUndo.status, 'applied');
    assert.equal(aUndo.object.deleted, false);
    assert.equal(aUndo.object.props.x, 280);
    assert.equal(aUndo.object.props.y, 190);
  } finally {
    await db.close();
  }
});

test('redo branching invalidates only the acting user redo stack', async () => {
  const { db, sessionA, sessionB, boardId, pageId } = await setup();
  try {
    await createObject(db, {
      boardId,
      pageId,
      clientOpId: crypto.randomUUID(),
      type: 'circle',
      props: makeCircle(),
      session: sessionA,
    });
    await createObject(db, {
      boardId,
      pageId,
      clientOpId: crypto.randomUUID(),
      type: 'rect',
      props: makeRect(),
      session: sessionB,
    });

    assert.equal((await undoAction(db, { boardId, session: sessionA })).status, 'applied');
    assert.equal((await undoAction(db, { boardId, session: sessionB })).status, 'applied');

    // A performs a new action -> A's redo invalidated, B's redo still intact
    await createObject(db, {
      boardId,
      pageId,
      clientOpId: crypto.randomUUID(),
      type: 'text',
      props: { x: 20, y: 30, text: 'Hello', fill: '#0f172a', fontSize: 20 },
      session: sessionA,
    });

    assert.equal((await redoAction(db, { boardId, session: sessionA })).status, 'empty');
    assert.equal((await redoAction(db, { boardId, session: sessionB })).status, 'applied');
  } finally {
    await db.close();
  }
});

test('idempotency prevents duplicate operations, and multi-step own undo works cleanly', async () => {
  const { db, sessionA, boardId, pageId } = await setup();
  try {
    const opId = crypto.randomUUID();
    const first = await createObject(db, {
      boardId,
      pageId,
      clientOpId: opId,
      type: 'rect',
      props: makeRect({ x: 40, y: 40 }),
      session: sessionA,
    });
    const retry = await createObject(db, {
      boardId,
      pageId,
      clientOpId: opId,
      type: 'rect',
      props: makeRect({ x: 40, y: 40 }),
      session: sessionA,
    });
    assert.equal(first.duplicate, false);
    assert.equal(retry.duplicate, true);
    assert.equal(retry.object.id, first.object.id);

    // Move own object, undo move, then undo create -> must succeed cleanly
    await updateObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: first.object.id,
      patch: { x: 140 },
      session: sessionA,
    });
    assert.equal((await undoAction(db, { boardId, session: sessionA })).title, 'Move rectangle');
    assert.equal((await undoAction(db, { boardId, session: sessionA })).title, 'Add rectangle');

    const snap = await getBoardSnapshot(db, boardId, sessionA.id);
    assert.equal(snap.objects.length, 0);
  } finally {
    await db.close();
  }
});

test('simultaneous Undo requests produce gap-free sequential events and pages enforce minimum count', async () => {
  const { db, sessionA, sessionB, boardId, pageId } = await setup();
  try {
    await createObject(db, {
      boardId,
      pageId,
      clientOpId: crypto.randomUUID(),
      type: 'circle',
      props: makeCircle({ x: 50 }),
      session: sessionA,
    });
    await createObject(db, {
      boardId,
      pageId,
      clientOpId: crypto.randomUUID(),
      type: 'circle',
      props: makeCircle({ x: 200 }),
      session: sessionB,
    });

    const [resA, resB] = await Promise.all([
      undoAction(db, { boardId, session: sessionA }),
      undoAction(db, { boardId, session: sessionB }),
    ]);
    assert.equal(resA.status, 'applied');
    assert.equal(resB.status, 'applied');
    assert.notEqual(resA.event.seq, resB.event.seq);

    const delta = await getBoardEventsSince(db, boardId, 0);
    const seqs = delta.events.map((e) => e.seq);
    assert.deepEqual(seqs, [1, 2, 3, 4, 5]);

    const history = await getCombinedHistory(db, boardId, 10);
    assert.equal(history.length, 5);

    // Cannot delete last remaining page
    await assert.rejects(() => deletePage(db, { boardId, pageId, session: sessionA }), /at least one page/i);

    const page2 = await createPage(db, { boardId, title: 'Wireframe', session: sessionA });
    assert.equal(page2.pages.length, 2);

    const boards = await listBoards(db);
    assert.equal(boards[0].pageCount, 2);

    const afterDel = await deletePage(db, { boardId, pageId: page2.page.id, session: sessionB });
    assert.equal(afterDel.pages.length, 1);
  } finally {
    await db.close();
  }
});
