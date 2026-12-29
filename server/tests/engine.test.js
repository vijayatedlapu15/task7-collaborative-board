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

async function setupThreeUsers() {
  const db = await createPgliteDatabase();
  const sA = await createSession(db, 'Alice');
  const sB = await createSession(db, 'Bob');
  const sC = await createSession(db, 'Carol');
  const sessionA = { id: sA.sessionId, nickname: sA.nickname, token: sA.sessionToken };
  const sessionB = { id: sB.sessionId, nickname: sB.nickname, token: sB.sessionToken };
  const sessionC = { id: sC.sessionId, nickname: sC.nickname, token: sC.sessionToken };
  const { board, pages } = await createBoard(db, { title: 'Three-User Conflict', session: sessionA });
  return { db, sessionA, sessionB, sessionC, boardId: board.id, pageId: pages[0].id };
}

test('regression: Undo-dismissed update keeps effect_active=true so A cannot overwrite B newer work', async () => {
  const { db, sessionA, sessionB, sessionC, boardId, pageId } = await setupThreeUsers();
  try {
    const rectRes = await createObject(db, {
      boardId,
      pageId,
      clientOpId: crypto.randomUUID(),
      type: 'rect',
      props: makeRect({ x: 0, y: 10 }),
      session: sessionA,
    });
    const rectId = rectRes.object.id;

    await updateObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rectId,
      patch: { x: 100 },
      session: sessionA,
    });
    await updateObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rectId,
      patch: { x: 200 },
      session: sessionB,
    });
    await updateObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rectId,
      patch: { x: 300 },
      session: sessionC,
    });

    // B attempts Undo -> conflicts with C -> B explicitly dismisses
    const bConflict = await undoAction(db, { boardId, session: sessionB });
    assert.equal(bConflict.status, 'conflict');
    const bDismiss = await dismissConflict(db, {
      boardId,
      actionId: bConflict.actionId,
      session: sessionB,
    });
    assert.equal(bDismiss.status, 'dismissed');

    // Verify DB invariant: invalidated from Undo keeps effect_active=true
    const bRow = await db.query(`SELECT state, effect_active FROM user_actions WHERE id = $1`, [
      bConflict.actionId,
    ]);
    assert.equal(bRow.rows[0].state, 'invalidated');
    assert.equal(bRow.rows[0].effect_active, true);

    // C undoes their update -> restores x=200
    const cUndo = await undoAction(db, { boardId, session: sessionC });
    assert.equal(cUndo.status, 'applied');
    assert.equal(cUndo.object.props.x, 200);

    // A attempts Undo -> MUST conflict, MUST NOT overwrite B's x=200 back to 0
    const beforeA = await getBoardSnapshot(db, boardId, sessionA.id);
    assert.equal(beforeA.historySummary.nextUndo.hasConflict, true);

    const aUndo = await undoAction(db, { boardId, session: sessionA });
    assert.equal(aUndo.status, 'conflict');
    assert.match(aUndo.reason, /Bob \(dismissed action\)/i);
    assert.equal(aUndo.historySummary.canRedo, false);

    const afterA = await getBoardSnapshot(db, boardId, sessionA.id);
    assert.equal(afterA.board.currentSeq, beforeA.board.currentSeq);
    assert.equal(afterA.objects[0].props.x, 200);
  } finally {
    await db.close();
  }
});

test('regression: Redo-dismissed update keeps effect_active=false and causes no phantom conflict', async () => {
  const { db, sessionA, sessionB, sessionC, boardId, pageId } = await setupThreeUsers();
  try {
    const rectRes = await createObject(db, {
      boardId,
      pageId,
      clientOpId: crypto.randomUUID(),
      type: 'rect',
      props: makeRect({ x: 0, y: 10 }),
      session: sessionA,
    });
    const rectId = rectRes.object.id;

    await updateObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rectId,
      patch: { x: 100 },
      session: sessionA,
    });
    await updateObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rectId,
      patch: { x: 200 },
      session: sessionB,
    });
    assert.equal((await undoAction(db, { boardId, session: sessionB })).status, 'applied');

    await updateObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rectId,
      patch: { x: 300 },
      session: sessionC,
    });

    // B attempts Redo -> conflicts with C -> B explicitly dismisses Redo entry
    const bRedoConflict = await redoAction(db, { boardId, session: sessionB });
    assert.equal(bRedoConflict.status, 'conflict');
    const bDismiss = await dismissConflict(db, {
      boardId,
      actionId: bRedoConflict.actionId,
      session: sessionB,
    });
    assert.equal(bDismiss.status, 'dismissed');

    // Verify DB invariant: invalidated from Redo keeps effect_active=false
    const bRow = await db.query(`SELECT state, effect_active FROM user_actions WHERE id = $1`, [
      bRedoConflict.actionId,
    ]);
    assert.equal(bRow.rows[0].state, 'invalidated');
    assert.equal(bRow.rows[0].effect_active, false);

    // C undoes -> x=100; A can now cleanly undo back to x=0 without phantom conflict
    assert.equal((await undoAction(db, { boardId, session: sessionC })).object.props.x, 100);
    const aUndo = await undoAction(db, { boardId, session: sessionA });
    assert.equal(aUndo.status, 'applied');
    assert.equal(aUndo.object.props.x, 0);
  } finally {
    await db.close();
  }
});

test('regression: Undo-dismissed edit protects earlier create Undo and delete Redo', async () => {
  const { db, sessionA, sessionB, sessionC, boardId, pageId } = await setupThreeUsers();
  try {
    // Case 1: create Undo protected after B dismisses fill edit and C undoes
    const rect1 = await createObject(db, {
      boardId,
      pageId,
      clientOpId: crypto.randomUUID(),
      type: 'rect',
      props: makeRect({ x: 10, fill: '#bfdbfe' }),
      session: sessionA,
    });
    await updateObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rect1.object.id,
      patch: { fill: '#fca5a5' },
      session: sessionB,
    });
    await updateObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rect1.object.id,
      patch: { fill: '#bbf7d0' },
      session: sessionC,
    });
    const bConf1 = await undoAction(db, { boardId, session: sessionB });
    assert.equal(bConf1.status, 'conflict');
    await dismissConflict(db, { boardId, actionId: bConf1.actionId, session: sessionB });
    await undoAction(db, { boardId, session: sessionC });

    const aUndoCreate = await undoAction(db, { boardId, session: sessionA });
    assert.equal(aUndoCreate.status, 'conflict');
    const snap1 = await getBoardSnapshot(db, boardId, sessionA.id);
    assert.equal(snap1.objects.find((o) => o.id === rect1.object.id).props.fill, '#fca5a5');

    // Case 2: delete Redo protected after B dismisses move and C undoes
    const rect2 = await createObject(db, {
      boardId,
      pageId,
      clientOpId: crypto.randomUUID(),
      type: 'rect',
      props: makeRect({ x: 0 }),
      session: sessionA,
    });
    await deleteObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rect2.object.id,
      session: sessionA,
    });
    await undoAction(db, { boardId, session: sessionA }); // delete now in A's redo stack

    await updateObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rect2.object.id,
      patch: { x: 222 },
      session: sessionB,
    });
    await updateObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rect2.object.id,
      patch: { x: 333 },
      session: sessionC,
    });
    const bConf2 = await undoAction(db, { boardId, session: sessionB });
    assert.equal(bConf2.status, 'conflict');
    await dismissConflict(db, { boardId, actionId: bConf2.actionId, session: sessionB });
    assert.equal((await undoAction(db, { boardId, session: sessionC })).object.props.x, 222);

    const aRedoDelete = await redoAction(db, { boardId, session: sessionA });
    assert.equal(aRedoDelete.status, 'conflict');
    const snap2 = await getBoardSnapshot(db, boardId, sessionA.id);
    const survived = snap2.objects.find((o) => o.id === rect2.object.id);
    assert.ok(survived, 'Rectangle must NOT be deleted over B dismissed move');
    assert.equal(survived.props.x, 222);
  } finally {
    await db.close();
  }
});

test('regression: own dismissed edit still protects own create Undo, and branch-invalidated redo causes no conflict', async () => {
  const { db, sessionA, sessionB, boardId, pageId } = await setup();
  try {
    // Own dismissed update still protects own create even after B undoes
    const rect1 = await createObject(db, {
      boardId,
      pageId,
      clientOpId: crypto.randomUUID(),
      type: 'rect',
      props: makeRect({ x: 0 }),
      session: sessionA,
    });
    await updateObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rect1.object.id,
      patch: { x: 100 },
      session: sessionA,
    });
    await updateObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rect1.object.id,
      patch: { x: 200 },
      session: sessionB,
    });
    const aConf = await undoAction(db, { boardId, session: sessionA });
    assert.equal(aConf.status, 'conflict');
    await dismissConflict(db, { boardId, actionId: aConf.actionId, session: sessionA });
    assert.equal((await undoAction(db, { boardId, session: sessionB })).object.props.x, 100);

    const aUndoCreate = await undoAction(db, { boardId, session: sessionA });
    assert.equal(aUndoCreate.status, 'conflict');

    // Branch-invalidated redo entry keeps effect_active=false and allows A to undo create
    const rect2 = await createObject(db, {
      boardId,
      pageId,
      clientOpId: crypto.randomUUID(),
      type: 'rect',
      props: makeRect({ x: 0 }),
      session: sessionA,
    });
    await updateObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rect2.object.id,
      patch: { x: 150 },
      session: sessionB,
    });
    await undoAction(db, { boardId, session: sessionB });
    await createObject(db, {
      boardId,
      pageId,
      clientOpId: crypto.randomUUID(),
      type: 'circle',
      props: makeCircle(),
      session: sessionB,
    });
    const invalidatedRows = await db.query(
      `SELECT effect_active FROM user_actions WHERE target_object_id = $1 AND actor_id = $2`,
      [rect2.object.id, sessionB.id],
    );
    assert.equal(invalidatedRows.rows[0].effect_active, false);

    // Dismiss A's blocked rect1? No, create rect2 was A's latest applied action.
    const undoRect2 = await undoAction(db, { boardId, session: sessionA });
    assert.equal(undoRect2.status, 'applied');
    assert.equal(undoRect2.title, 'Add rectangle');
  } finally {
    await db.close();
  }
});

test('regression: schema migration accurately backfills effect_active for pre-existing invalidated rows', async () => {
  const { db, sessionA, sessionB, sessionC, boardId, pageId } = await setupThreeUsers();
  try {
    const rect = await createObject(db, {
      boardId,
      pageId,
      clientOpId: crypto.randomUUID(),
      type: 'rect',
      props: makeRect({ x: 0 }),
      session: sessionA,
    });
    await updateObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rect.object.id,
      patch: { x: 100 },
      session: sessionB,
    });
    await updateObject(db, {
      boardId,
      clientOpId: crypto.randomUUID(),
      objectId: rect.object.id,
      patch: { x: 200 },
      session: sessionC,
    });
    const bConf = await undoAction(db, { boardId, session: sessionB });
    await dismissConflict(db, { boardId, actionId: bConf.actionId, session: sessionB });

    const cUndo = await undoAction(db, { boardId, session: sessionC });
    await createObject(db, {
      boardId,
      pageId,
      clientOpId: crypto.randomUUID(),
      type: 'circle',
      props: makeCircle(),
      session: sessionC,
    });

    // Simulate an older DB without effect_active column and re-run schema.sql migration
    await db.query(`ALTER TABLE user_actions DROP COLUMN effect_active`);
    await db.initSchema();

    const rows = await db.query(
      `SELECT id, state, effect_active FROM user_actions WHERE id = ANY($1::uuid[])`,
      [[bConf.actionId, cUndo.actionId]],
    );
    const byId = new Map(rows.rows.map((r) => [r.id, r]));
    assert.equal(byId.get(bConf.actionId).state, 'invalidated');
    assert.equal(byId.get(bConf.actionId).effect_active, true);
    assert.equal(byId.get(cUndo.actionId).state, 'invalidated');
    assert.equal(byId.get(cUndo.actionId).effect_active, false);
  } finally {
    await db.close();
  }
});
