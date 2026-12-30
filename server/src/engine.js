import crypto from 'node:crypto';
import { parseObjectPatch, parseObjectProps } from './validation.js';

export class AppError extends Error {
  constructor(status, message, details = undefined) {
    super(message);
    this.name = 'AppError';
    this.status = status;
    this.details = details;
  }
}

const TYPE_LABEL = {
  rect: 'rectangle',
  circle: 'circle',
  text: 'text',
  stroke: 'stroke',
};

function defaultActionTitle(kind, type, changedKeys = []) {
  const label = TYPE_LABEL[type] || 'shape';
  if (kind === 'create') {
    return type === 'stroke' ? 'Draw stroke' : `Add ${label}`;
  }
  if (kind === 'delete') {
    return `Delete ${label}`;
  }
  if (kind === 'update') {
    const keySet = new Set(changedKeys);
    const hasSize = keySet.has('w') || keySet.has('h') || keySet.has('r');
    const hasMove =
      keySet.has('x') || keySet.has('y') || keySet.has('offsetX') || keySet.has('offsetY');
    const hasColor = keySet.has('fill') || keySet.has('stroke');
    const hasText = keySet.has('text') || keySet.has('fontSize');
    const hasWidth = keySet.has('strokeWidth');

    if (hasText && !hasMove && !hasSize) return 'Edit text';
    if (hasSize) return `Resize ${label}`;
    if (hasMove && !hasColor && !hasWidth) return `Move ${label}`;
    if (hasColor && !hasMove && !hasWidth) return `Recolor ${label}`;
    if (hasWidth && !hasMove && !hasColor) return `Restyle ${label}`;
    return `Update ${label}`;
  }
  return `Update ${label}`;
}

function valuesEqual(a, b) {
  if (a === b) return true;
  if (a === null || b === null || typeof a !== 'object' || typeof b !== 'object') {
    return false;
  }
  return JSON.stringify(a) === JSON.stringify(b);
}

function formatObject(row) {
  return {
    id: row.id,
    boardId: row.board_id,
    pageId: row.page_id,
    type: row.type,
    props: row.props,
    fieldSeq: row.field_seq,
    deleted: Boolean(row.deleted),
    deletedSeq: row.deleted_seq === null ? null : Number(row.deleted_seq),
    createdBy: row.created_by,
    createdSeq: Number(row.created_seq),
    version: Number(row.version),
    updatedAt: row.updated_at,
  };
}

function formatPage(row) {
  return {
    id: row.id,
    boardId: row.board_id,
    title: row.title,
    position: Number(row.position),
    createdAt: row.created_at,
  };
}

function formatEvent(row) {
  return {
    boardId: row.board_id,
    seq: Number(row.seq),
    pageId: row.page_id,
    actionId: row.action_id,
    actorId: row.actor_id,
    actorName: row.actor_name,
    eventType: row.event_type,
    targetObjectId: row.target_object_id,
    title: row.title,
    patch: row.patch,
    createdAt: row.created_at,
  };
}

async function lockBoard(tx, boardId) {
  const { rows } = await tx.query(
    `SELECT id, title, current_seq
     FROM boards
     WHERE id = $1
     FOR UPDATE`,
    [boardId],
  );
  if (rows.length === 0) {
    throw new AppError(404, 'Board not found.');
  }
  return {
    id: rows[0].id,
    title: rows[0].title,
    currentSeq: Number(rows[0].current_seq),
  };
}

async function bumpBoardSeq(tx, boardId, currentSeq) {
  const nextSeq = currentSeq + 1;
  await tx.query(
    `UPDATE boards
     SET current_seq = $2, updated_at = NOW()
     WHERE id = $1`,
    [boardId, nextSeq],
  );
  return nextSeq;
}

async function invalidateRedoStack(tx, boardId, actorId) {
  await tx.query(
    `UPDATE user_actions
     SET state = 'invalidated'
     WHERE board_id = $1 AND actor_id = $2 AND state = 'undone'`,
    [boardId, actorId],
  );
}

async function nextStackPos(tx, boardId, actorId) {
  const { rows } = await tx.query(
    `SELECT COALESCE(MAX(stack_pos), 0) AS max_pos
     FROM user_actions
     WHERE board_id = $1 AND actor_id = $2`,
    [boardId, actorId],
  );
  return Number(rows[0].max_pos) + 1;
}

async function getIdempotentAction(tx, clientOpId, boardId, actorId) {
  const { rows } = await tx.query(
    `SELECT id, board_id, page_id, actor_id, kind, title, target_object_id, last_event_seq, state
     FROM user_actions
     WHERE client_op_id = $1`,
    [clientOpId],
  );
  if (rows.length === 0) return null;
  const existing = rows[0];
  if (existing.board_id !== boardId || existing.actor_id !== actorId) {
    throw new AppError(409, 'clientOpId already belongs to a different board or user.');
  }
  const objRes = await tx.query(`SELECT * FROM board_objects WHERE id = $1`, [
    existing.target_object_id,
  ]);
  const evRes = await tx.query(
    `SELECT * FROM board_events WHERE board_id = $1 AND seq = $2`,
    [boardId, existing.last_event_seq],
  );
  return {
    duplicate: true,
    actionId: existing.id,
    object: objRes.rows[0] ? formatObject(objRes.rows[0]) : null,
    event: evRes.rows[0] ? formatEvent(evRes.rows[0]) : null,
  };
}

async function detectConflict(tx, action, obj, mode) {
  const label = TYPE_LABEL[obj.type] || 'shape';

  const pageRes = await tx.query(
    `SELECT deleted FROM board_pages WHERE id = $1`,
    [action.page_id],
  );
  if (pageRes.rows.length === 0 || pageRes.rows[0].deleted) {
    return {
      reason: `Cannot ${mode} "${action.title}" because its page was removed.`,
      conflictingKeys: [],
      conflictingActors: [],
    };
  }

  const otherRes = await tx.query(
    `SELECT ua.id, ua.actor_id, ua.kind, ua.title, ua.after_props, ua.state, ua.created_seq,
            COALESCE(s.nickname, 'another user') AS actor_name
     FROM user_actions ua
     LEFT JOIN sessions s ON s.id = ua.actor_id
     WHERE ua.target_object_id = $1
       AND ua.effect_active = TRUE
       AND ua.id <> $2
       AND ua.created_seq > $3
     ORDER BY ua.created_seq ASC`,
    [action.target_object_id, action.id, Number(action.created_seq)],
  );
  const others = otherRes.rows;

  const actorLabel = (row) => {
    const base = row.actor_id === action.actor_id ? 'you' : row.actor_name;
    return row.state === 'invalidated' ? `${base} (dismissed action)` : base;
  };

  if (mode === 'undo') {
    if (action.kind === 'create') {
      if (obj.deleted) {
        return {
          reason: `Cannot undo "${action.title}" because this ${label} was already deleted.`,
          conflictingKeys: ['deleted'],
          conflictingActors: [],
        };
      }
      if (others.length > 0) {
        const names = [...new Set(others.map(actorLabel))];
        return {
          reason: `Cannot undo "${action.title}" because ${names.join(', ')} later modified this ${label}.`,
          conflictingKeys: [
            ...new Set(others.flatMap((o) => Object.keys(o.after_props || {}))),
          ],
          conflictingActors: names,
        };
      }
      return null;
    }

    if (action.kind === 'update') {
      if (obj.deleted) {
        return {
          reason: `Cannot undo "${action.title}" because this ${label} was deleted.`,
          conflictingKeys: ['deleted'],
          conflictingActors: [],
        };
      }
      const actionKeys = Object.keys(action.after_props || {});
      const conflicting = others.filter((o) => {
        if (o.kind === 'delete') return true;
        const otherKeys = Object.keys(o.after_props || {});
        return otherKeys.some((k) => actionKeys.includes(k));
      });
      if (conflicting.length > 0) {
        const sharedKeys = [
          ...new Set(
            conflicting.flatMap((o) =>
              Object.keys(o.after_props || {}).filter((k) => actionKeys.includes(k)),
            ),
          ),
        ];
        const names = [...new Set(conflicting.map(actorLabel))];
        const detail =
          sharedKeys.length > 0 ? ` (${sharedKeys.join(', ')})` : '';
        return {
          reason: `Cannot undo "${action.title}" because ${names.join(', ')} later updated this ${label}${detail}.`,
          conflictingKeys: sharedKeys,
          conflictingActors: names,
        };
      }
      return null;
    }

    if (action.kind === 'delete') {
      if (!obj.deleted) {
        return {
          reason: `Cannot undo "${action.title}" because this ${label} is already restored.`,
          conflictingKeys: ['deleted'],
          conflictingActors: [],
        };
      }
      if (Number(obj.deleted_seq) !== Number(action.last_event_seq)) {
        return {
          reason: `Cannot undo "${action.title}" because this ${label} was deleted again by a newer action.`,
          conflictingKeys: ['deleted'],
          conflictingActors: [],
        };
      }
      return null;
    }
  }

  if (mode === 'redo') {
    if (action.kind === 'create') {
      if (!obj.deleted) {
        return {
          reason: `Cannot redo "${action.title}" because this ${label} is already visible.`,
          conflictingKeys: ['deleted'],
          conflictingActors: [],
        };
      }
      if (Number(obj.deleted_seq) !== Number(action.last_event_seq)) {
        return {
          reason: `Cannot redo "${action.title}" because this ${label} was modified after your undo.`,
          conflictingKeys: ['deleted'],
          conflictingActors: [],
        };
      }
      return null;
    }

    if (action.kind === 'update') {
      if (obj.deleted) {
        return {
          reason: `Cannot redo "${action.title}" because this ${label} was deleted.`,
          conflictingKeys: ['deleted'],
          conflictingActors: [],
        };
      }
      const actionKeys = Object.keys(action.after_props || {});
      const conflicting = others.filter((o) => {
        if (o.kind === 'delete') return true;
        const otherKeys = Object.keys(o.after_props || {});
        return otherKeys.some((k) => actionKeys.includes(k));
      });
      if (conflicting.length > 0) {
        const sharedKeys = [
          ...new Set(
            conflicting.flatMap((o) =>
              Object.keys(o.after_props || {}).filter((k) => actionKeys.includes(k)),
            ),
          ),
        ];
        const names = [...new Set(conflicting.map(actorLabel))];
        const detail =
          sharedKeys.length > 0 ? ` (${sharedKeys.join(', ')})` : '';
        return {
          reason: `Cannot redo "${action.title}" because ${names.join(', ')} later updated this ${label}${detail}.`,
          conflictingKeys: sharedKeys,
          conflictingActors: names,
        };
      }
      return null;
    }

    if (action.kind === 'delete') {
      if (obj.deleted) {
        return {
          reason: `Cannot redo "${action.title}" because this ${label} is already deleted.`,
          conflictingKeys: ['deleted'],
          conflictingActors: [],
        };
      }
      if (others.length > 0) {
        const names = [...new Set(others.map(actorLabel))];
        return {
          reason: `Cannot redo "${action.title}" because ${names.join(', ')} later modified this ${label}.`,
          conflictingKeys: [
            ...new Set(others.flatMap((o) => Object.keys(o.after_props || {}))),
          ],
          conflictingActors: names,
        };
      }
      return null;
    }
  }

  return null;
}

async function computeHistorySummary(tx, boardId, actorId) {
  // Single query replaces 3 separate round-trips for undo top, redo top, and counts.
  const { rows } = await tx.query(
    `SELECT
       (SELECT COUNT(*) FROM user_actions WHERE board_id = $1 AND actor_id = $2 AND state = 'applied') AS undo_count,
       (SELECT COUNT(*) FROM user_actions WHERE board_id = $1 AND actor_id = $2 AND state = 'undone') AS redo_count,
       (SELECT id FROM user_actions WHERE board_id = $1 AND actor_id = $2 AND state = 'applied' ORDER BY stack_pos DESC LIMIT 1) AS undo_action_id,
       (SELECT id FROM user_actions WHERE board_id = $1 AND actor_id = $2 AND state = 'undone' ORDER BY stack_pos ASC LIMIT 1) AS redo_action_id`,
    [boardId, actorId],
  );
  const meta = rows[0];
  const candidateIds = [meta.undo_action_id, meta.redo_action_id].filter(Boolean);

  let nextUndo = null;
  let nextRedo = null;

  if (candidateIds.length > 0) {
    const detailsRes = await tx.query(
      `SELECT ua.*, o.id AS obj_exists, o.type AS obj_type, o.deleted AS obj_deleted, o.deleted_seq AS obj_deleted_seq
       FROM user_actions ua
       LEFT JOIN board_objects o ON o.id = ua.target_object_id
       WHERE ua.id = ANY($1::uuid[])`,
      [candidateIds],
    );
    const byId = new Map(detailsRes.rows.map((r) => [r.id, r]));

    for (const [mode, actionId] of [
      ['undo', meta.undo_action_id],
      ['redo', meta.redo_action_id],
    ]) {
      if (!actionId) continue;
      const row = byId.get(actionId);
      if (!row) continue;
      const conflict = row.obj_exists
        ? await detectConflict(
            tx,
            row,
            {
              type: row.obj_type,
              deleted: row.obj_deleted,
              deleted_seq: row.obj_deleted_seq,
            },
            mode,
          )
        : { reason: 'Target object no longer exists.', conflictingKeys: [], conflictingActors: [] };
      const summary = {
        id: row.id,
        title: row.title,
        hasConflict: Boolean(conflict),
        conflictReason: conflict ? conflict.reason : null,
      };
      if (mode === 'undo') nextUndo = summary;
      else nextRedo = summary;
    }
  }

  return {
    canUndo: Boolean(nextUndo),
    canRedo: Boolean(nextRedo),
    undoCount: Number(meta.undo_count),
    redoCount: Number(meta.redo_count),
    nextUndo,
    nextRedo,
  };
}

export async function getUserHistorySummary(db, boardId, actorId) {
  // Read-only summary queries do not need a dedicated BEGIN/COMMIT transaction client.
  return computeHistorySummary(db, boardId, actorId);
}

export async function createBoard(db, { title, session }) {
  return db.withTransaction(async (tx) => {
    const boardId = crypto.randomUUID();
    const pageId = crypto.randomUUID();

    await tx.query(
      `INSERT INTO boards (id, title, current_seq, created_by)
       VALUES ($1, $2, 1, $3)`,
      [boardId, title, session.id],
    );

    const pageRes = await tx.query(
      `INSERT INTO board_pages (id, board_id, title, position, created_by)
       VALUES ($1, $2, $3, 1, $4)
       RETURNING id, board_id, title, position, created_at`,
      [pageId, boardId, 'Page 1', session.id],
    );

    await tx.query(
      `INSERT INTO board_events (board_id, seq, page_id, actor_id, actor_name, event_type, target_object_id, title, patch)
       VALUES ($1, 1, $2, $3, $4, 'page_create', NULL, $5, $6)`,
      [
        boardId,
        pageId,
        session.id,
        session.nickname,
        'Created board with Page 1',
        JSON.stringify({ page: formatPage(pageRes.rows[0]) }),
      ],
    );

    const boardRes = await tx.query(
      `SELECT id, title, current_seq, created_at, updated_at FROM boards WHERE id = $1`,
      [boardId],
    );

    return {
      board: {
        id: boardRes.rows[0].id,
        title: boardRes.rows[0].title,
        currentSeq: Number(boardRes.rows[0].current_seq),
        createdAt: boardRes.rows[0].created_at,
        updatedAt: boardRes.rows[0].updated_at,
        pageCount: 1,
        objectCount: 0,
        previewObjects: [],
      },
      pages: [formatPage(pageRes.rows[0])],
    };
  });
}

export async function listBoards(db) {
  const { rows } = await db.query(
    `SELECT
       b.id,
       b.title,
       b.current_seq,
       b.created_at,
       b.updated_at,
       (
         SELECT COUNT(*)
         FROM board_pages p
         WHERE p.board_id = b.id AND p.deleted = FALSE
       ) AS page_count,
       (
         SELECT COUNT(*)
         FROM board_objects o
         JOIN board_pages p ON p.id = o.page_id
         WHERE o.board_id = b.id AND o.deleted = FALSE AND p.deleted = FALSE
       ) AS object_count,
       (
         SELECT p.id
         FROM board_pages p
         WHERE p.board_id = b.id AND p.deleted = FALSE
         ORDER BY p.position ASC
         LIMIT 1
       ) AS first_page_id
     FROM boards b
     ORDER BY b.updated_at DESC`,
  );

  const firstPageIds = rows.map((r) => r.first_page_id).filter(Boolean);
  const previewMap = new Map();

  if (firstPageIds.length > 0) {
    const objRes = await db.query(
      `SELECT id, page_id, type, props
       FROM board_objects
       WHERE page_id = ANY($1::uuid[]) AND deleted = FALSE
       ORDER BY created_seq ASC`,
      [firstPageIds],
    );
    for (const obj of objRes.rows) {
      const list = previewMap.get(obj.page_id) || [];
      if (list.length < 60) {
        list.push({ id: obj.id, type: obj.type, props: obj.props });
        previewMap.set(obj.page_id, list);
      }
    }
  }

  return rows.map((r) => ({
    id: r.id,
    title: r.title,
    currentSeq: Number(r.current_seq),
    createdAt: r.created_at,
    updatedAt: r.updated_at,
    pageCount: Number(r.page_count),
    objectCount: Number(r.object_count),
    firstPageId: r.first_page_id,
    previewObjects: r.first_page_id ? previewMap.get(r.first_page_id) || [] : [],
  }));
}

export async function getBoardSnapshot(db, boardId, actorId = null) {
  const boardRes = await db.query(
    `SELECT id, title, current_seq, created_at, updated_at
     FROM boards
     WHERE id = $1`,
    [boardId],
  );
  if (boardRes.rows.length === 0) {
    throw new AppError(404, 'Board not found.');
  }

  const pagesRes = await db.query(
    `SELECT id, board_id, title, position, created_at
     FROM board_pages
     WHERE board_id = $1 AND deleted = FALSE
     ORDER BY position ASC`,
    [boardId],
  );

  const objectsRes = await db.query(
    `SELECT o.*
     FROM board_objects o
     JOIN board_pages p ON p.id = o.page_id
     WHERE o.board_id = $1 AND o.deleted = FALSE AND p.deleted = FALSE
     ORDER BY o.created_seq ASC`,
    [boardId],
  );

  const historySummary = actorId
    ? await getUserHistorySummary(db, boardId, actorId)
    : null;

  return {
    board: {
      id: boardRes.rows[0].id,
      title: boardRes.rows[0].title,
      currentSeq: Number(boardRes.rows[0].current_seq),
      createdAt: boardRes.rows[0].created_at,
      updatedAt: boardRes.rows[0].updated_at,
    },
    pages: pagesRes.rows.map(formatPage),
    objects: objectsRes.rows.map(formatObject),
    historySummary,
  };
}

export async function getBoardEventsSince(db, boardId, sinceSeq = 0) {
  const boardRes = await db.query(`SELECT id, current_seq FROM boards WHERE id = $1`, [boardId]);
  if (boardRes.rows.length === 0) {
    throw new AppError(404, 'Board not found.');
  }
  const { rows } = await db.query(
    `SELECT *
     FROM board_events
     WHERE board_id = $1 AND seq > $2
     ORDER BY seq ASC`,
    [boardId, sinceSeq],
  );
  return {
    currentSeq: Number(boardRes.rows[0].current_seq),
    events: rows.map(formatEvent),
  };
}

export async function getCombinedHistory(db, boardId, limit = 100) {
  const boardRes = await db.query(`SELECT id FROM boards WHERE id = $1`, [boardId]);
  if (boardRes.rows.length === 0) {
    throw new AppError(404, 'Board not found.');
  }
  const safeLimit = Math.min(Math.max(Number(limit) || 100, 1), 300);
  const { rows } = await db.query(
    `SELECT *
     FROM board_events
     WHERE board_id = $1
     ORDER BY seq DESC
     LIMIT $2`,
    [boardId, safeLimit],
  );
  return rows.map(formatEvent);
}

export async function createPage(db, { boardId, title, session }) {
  return db.withTransaction(async (tx) => {
    const board = await lockBoard(tx, boardId);
    const posRes = await tx.query(
      `SELECT COALESCE(MAX(position), 0) AS max_pos, COUNT(*) FILTER (WHERE deleted = FALSE) AS active_count
       FROM board_pages
       WHERE board_id = $1`,
      [boardId],
    );
    const position = Number(posRes.rows[0].max_pos) + 1;
    const pageTitle = title || `Page ${Number(posRes.rows[0].active_count) + 1}`;
    const pageId = crypto.randomUUID();

    const pageRes = await tx.query(
      `INSERT INTO board_pages (id, board_id, title, position, created_by)
       VALUES ($1, $2, $3, $4, $5)
       RETURNING id, board_id, title, position, created_at`,
      [pageId, boardId, pageTitle, position, session.id],
    );
    const page = formatPage(pageRes.rows[0]);
    const nextSeq = await bumpBoardSeq(tx, boardId, board.currentSeq);

    const evRes = await tx.query(
      `INSERT INTO board_events (board_id, seq, page_id, actor_id, actor_name, event_type, target_object_id, title, patch)
       VALUES ($1, $2, $3, $4, $5, 'page_create', NULL, $6, $7)
       RETURNING *`,
      [
        boardId,
        nextSeq,
        pageId,
        session.id,
        session.nickname,
        `Added ${pageTitle}`,
        JSON.stringify({ page }),
      ],
    );

    const pagesRes = await tx.query(
      `SELECT id, board_id, title, position, created_at
       FROM board_pages
       WHERE board_id = $1 AND deleted = FALSE
       ORDER BY position ASC`,
      [boardId],
    );

    return {
      page,
      pages: pagesRes.rows.map(formatPage),
      event: formatEvent(evRes.rows[0]),
    };
  });
}

export async function deletePage(db, { boardId, pageId, session }) {
  return db.withTransaction(async (tx) => {
    const board = await lockBoard(tx, boardId);
    const pagesRes = await tx.query(
      `SELECT id, title FROM board_pages WHERE board_id = $1 AND deleted = FALSE ORDER BY position ASC`,
      [boardId],
    );
    const target = pagesRes.rows.find((p) => p.id === pageId);
    if (!target) {
      throw new AppError(404, 'Page not found.');
    }
    if (pagesRes.rows.length <= 1) {
      throw new AppError(409, 'A board must keep at least one page.');
    }

    await tx.query(`UPDATE board_pages SET deleted = TRUE WHERE id = $1`, [pageId]);
    const nextSeq = await bumpBoardSeq(tx, boardId, board.currentSeq);

    const evRes = await tx.query(
      `INSERT INTO board_events (board_id, seq, page_id, actor_id, actor_name, event_type, target_object_id, title, patch)
       VALUES ($1, $2, $3, $4, $5, 'page_delete', NULL, $6, $7)
       RETURNING *`,
      [
        boardId,
        nextSeq,
        pageId,
        session.id,
        session.nickname,
        `Removed ${target.title}`,
        JSON.stringify({ pageId }),
      ],
    );

    const remainingRes = await tx.query(
      `SELECT id, board_id, title, position, created_at
       FROM board_pages
       WHERE board_id = $1 AND deleted = FALSE
       ORDER BY position ASC`,
      [boardId],
    );

    return {
      deletedPageId: pageId,
      pages: remainingRes.rows.map(formatPage),
      event: formatEvent(evRes.rows[0]),
    };
  });
}

export async function createObject(
  db,
  { boardId, pageId, clientOpId, objectId, type, props, title, session, includeHistorySummary = true },
) {
  const cleanProps = parseObjectProps(type, props);

  return db.withTransaction(async (tx) => {
    const board = await lockBoard(tx, boardId);
    const objId = objectId || crypto.randomUUID();

    // Combine idempotency, page validity, ID collision, and stack_pos into 1 round-trip.
    const preRes = await tx.query(
      `SELECT
         (SELECT id FROM user_actions WHERE client_op_id = $1) AS existing_action_id,
         (SELECT id FROM board_pages WHERE id = $2 AND board_id = $3 AND deleted = FALSE) AS valid_page_id,
         (SELECT id FROM board_objects WHERE id = $4) AS existing_object_id,
         (SELECT COALESCE(MAX(stack_pos), 0) FROM user_actions WHERE board_id = $3 AND actor_id = $5) AS max_stack_pos`,
      [clientOpId, pageId, boardId, objId, session.id],
    );
    const pre = preRes.rows[0];

    if (pre.existing_action_id) {
      const existing = await getIdempotentAction(tx, clientOpId, boardId, session.id);
      const historySummary = includeHistorySummary
        ? await computeHistorySummary(tx, boardId, session.id)
        : undefined;
      return { status: 'applied', ...existing, historySummary };
    }
    if (!pre.valid_page_id) {
      throw new AppError(404, 'Page not found on this board.');
    }
    if (pre.existing_object_id) {
      throw new AppError(409, 'Object ID already exists.');
    }

    const nextSeq = board.currentSeq + 1;
    const stackPos = Number(pre.max_stack_pos) + 1;
    const fieldSeq = {};
    for (const key of Object.keys(cleanProps)) {
      fieldSeq[key] = nextSeq;
    }

    // Atomic CTE combines board sequence bump, redo invalidation, and object insert into 1 round-trip.
    const objRes = await tx.query(
      `WITH
         seq_bump AS (
           UPDATE boards SET current_seq = $2, updated_at = NOW() WHERE id = $1
         ),
         redo_inv AS (
           UPDATE user_actions SET state = 'invalidated'
           WHERE board_id = $1 AND actor_id = $3 AND state = 'undone'
         )
       INSERT INTO board_objects (id, board_id, page_id, type, props, field_seq, deleted, deleted_seq, created_by, created_seq, version)
       VALUES ($4, $1, $5, $6, $7, $8, FALSE, NULL, $3, $2, 1)
       RETURNING *`,
      [
        boardId,
        nextSeq,
        session.id,
        objId,
        pageId,
        type,
        JSON.stringify(cleanProps),
        JSON.stringify(fieldSeq),
      ],
    );
    const obj = formatObject(objRes.rows[0]);

    const actionId = crypto.randomUUID();
    const actionTitle = title || defaultActionTitle('create', type);

    await tx.query(
      `INSERT INTO user_actions
        (id, board_id, page_id, actor_id, client_op_id, stack_pos, kind, title, target_object_id, before_props, after_props, state, effect_active, created_seq, last_event_seq)
       VALUES ($1, $2, $3, $4, $5, $6, 'create', $7, $8, NULL, $9, 'applied', TRUE, $10, $10)`,
      [
        actionId,
        boardId,
        pageId,
        session.id,
        clientOpId,
        stackPos,
        actionTitle,
        objId,
        JSON.stringify(cleanProps),
        nextSeq,
      ],
    );

    const evRes = await tx.query(
      `INSERT INTO board_events
        (board_id, seq, page_id, action_id, actor_id, actor_name, event_type, target_object_id, title, patch)
       VALUES ($1, $2, $3, $4, $5, $6, 'create', $7, $8, $9)
       RETURNING *`,
      [
        boardId,
        nextSeq,
        pageId,
        actionId,
        session.id,
        session.nickname,
        objId,
        actionTitle,
        JSON.stringify({ object: obj }),
      ],
    );

    const historySummary = includeHistorySummary
      ? await computeHistorySummary(tx, boardId, session.id)
      : undefined;

    return {
      status: 'applied',
      duplicate: false,
      actionId,
      object: obj,
      event: formatEvent(evRes.rows[0]),
      ...(includeHistorySummary ? { historySummary } : {}),
    };
  });
}

export async function updateObject(
  db,
  { boardId, clientOpId, objectId, patch, title, session, includeHistorySummary = true },
) {
  return db.withTransaction(async (tx) => {
    const board = await lockBoard(tx, boardId);

    // Combine idempotency, stack_pos, and target object fetch into 1 round-trip.
    const preRes = await tx.query(
      `SELECT
         (SELECT id FROM user_actions WHERE client_op_id = $1) AS existing_action_id,
         (SELECT COALESCE(MAX(stack_pos), 0) FROM user_actions WHERE board_id = $2 AND actor_id = $3) AS max_stack_pos,
         p.id AS active_page_id,
         o.id, o.board_id, o.page_id, o.type, o.props, o.field_seq, o.deleted, o.deleted_seq,
         o.created_by, o.created_seq, o.version, o.updated_at
       FROM (SELECT 1) AS dummy
       LEFT JOIN board_objects o ON o.id = $4 AND o.board_id = $2
       LEFT JOIN board_pages p ON p.id = o.page_id AND p.deleted = FALSE`,
      [clientOpId, boardId, session.id, objectId],
    );
    const row = preRes.rows[0];

    if (row?.existing_action_id) {
      const existing = await getIdempotentAction(tx, clientOpId, boardId, session.id);
      const historySummary = includeHistorySummary
        ? await computeHistorySummary(tx, boardId, session.id)
        : undefined;
      return { status: 'applied', ...existing, ...(includeHistorySummary ? { historySummary } : {}) };
    }
    if (!row || !row.id || !row.active_page_id) {
      throw new AppError(404, 'Object not found on this board.');
    }
    if (row.deleted) {
      throw new AppError(409, 'Object was deleted and cannot be edited.');
    }

    const cleanPatch = parseObjectPatch(row.type, patch);
    const beforeProps = {};
    const afterProps = {};
    const changedKeys = [];

    for (const [key, nextVal] of Object.entries(cleanPatch)) {
      if (nextVal === undefined) continue;
      if (!valuesEqual(row.props[key], nextVal)) {
        beforeProps[key] = row.props[key];
        afterProps[key] = nextVal;
        changedKeys.push(key);
      }
    }

    if (changedKeys.length === 0) {
      const historySummary = includeHistorySummary
        ? await computeHistorySummary(tx, boardId, session.id)
        : undefined;
      return {
        status: 'noop',
        object: formatObject(row),
        event: null,
        ...(includeHistorySummary ? { historySummary } : {}),
      };
    }

    const nextSeq = board.currentSeq + 1;
    const stackPos = Number(row.max_stack_pos) + 1;

    const nextProps = { ...row.props, ...afterProps };
    const nextFieldSeq = { ...row.field_seq };
    for (const key of changedKeys) {
      nextFieldSeq[key] = nextSeq;
    }

    // Atomic CTE combines board sequence bump, redo invalidation, and object update into 1 round-trip.
    const updatedRes = await tx.query(
      `WITH
         seq_bump AS (
           UPDATE boards SET current_seq = $2, updated_at = NOW() WHERE id = $1
         ),
         redo_inv AS (
           UPDATE user_actions SET state = 'invalidated'
           WHERE board_id = $1 AND actor_id = $3 AND state = 'undone'
         )
       UPDATE board_objects
       SET props = $5, field_seq = $6, version = version + 1, updated_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [boardId, nextSeq, session.id, objectId, JSON.stringify(nextProps), JSON.stringify(nextFieldSeq)],
    );
    if (updatedRes.rows.length === 0) {
      throw new AppError(404, 'Object not found on this board.');
    }
    const obj = formatObject(updatedRes.rows[0]);

    const actionId = crypto.randomUUID();
    const actionTitle = title || defaultActionTitle('update', row.type, changedKeys);

    await tx.query(
      `INSERT INTO user_actions
        (id, board_id, page_id, actor_id, client_op_id, stack_pos, kind, title, target_object_id, before_props, after_props, state, effect_active, created_seq, last_event_seq)
       VALUES ($1, $2, $3, $4, $5, $6, 'update', $7, $8, $9, $10, 'applied', TRUE, $11, $11)`,
      [
        actionId,
        boardId,
        row.page_id,
        session.id,
        clientOpId,
        stackPos,
        actionTitle,
        objectId,
        JSON.stringify(beforeProps),
        JSON.stringify(afterProps),
        nextSeq,
      ],
    );

    const evRes = await tx.query(
      `INSERT INTO board_events
        (board_id, seq, page_id, action_id, actor_id, actor_name, event_type, target_object_id, title, patch)
       VALUES ($1, $2, $3, $4, $5, $6, 'update', $7, $8, $9)
       RETURNING *`,
      [
        boardId,
        nextSeq,
        row.page_id,
        actionId,
        session.id,
        session.nickname,
        objectId,
        actionTitle,
        JSON.stringify({ object: obj, changedKeys }),
      ],
    );

    const historySummary = includeHistorySummary
      ? await computeHistorySummary(tx, boardId, session.id)
      : undefined;

    return {
      status: 'applied',
      duplicate: false,
      actionId,
      object: obj,
      event: formatEvent(evRes.rows[0]),
      ...(includeHistorySummary ? { historySummary } : {}),
    };
  });
}

export async function deleteObject(
  db,
  { boardId, clientOpId, objectId, title, session, includeHistorySummary = true },
) {
  return db.withTransaction(async (tx) => {
    const board = await lockBoard(tx, boardId);

    const preRes = await tx.query(
      `SELECT
         (SELECT id FROM user_actions WHERE client_op_id = $1) AS existing_action_id,
         (SELECT COALESCE(MAX(stack_pos), 0) FROM user_actions WHERE board_id = $2 AND actor_id = $3) AS max_stack_pos,
         p.id AS active_page_id,
         o.id, o.board_id, o.page_id, o.type, o.props, o.field_seq, o.deleted, o.deleted_seq,
         o.created_by, o.created_seq, o.version, o.updated_at
       FROM (SELECT 1) AS dummy
       LEFT JOIN board_objects o ON o.id = $4 AND o.board_id = $2
       LEFT JOIN board_pages p ON p.id = o.page_id AND p.deleted = FALSE`,
      [clientOpId, boardId, session.id, objectId],
    );
    const row = preRes.rows[0];

    if (row?.existing_action_id) {
      const existing = await getIdempotentAction(tx, clientOpId, boardId, session.id);
      const historySummary = includeHistorySummary
        ? await computeHistorySummary(tx, boardId, session.id)
        : undefined;
      return { status: 'applied', ...existing, ...(includeHistorySummary ? { historySummary } : {}) };
    }
    if (!row || !row.id || !row.active_page_id) {
      throw new AppError(404, 'Object not found on this board.');
    }
    if (row.deleted) {
      const historySummary = includeHistorySummary
        ? await computeHistorySummary(tx, boardId, session.id)
        : undefined;
      return {
        status: 'noop',
        object: formatObject(row),
        event: null,
        ...(includeHistorySummary ? { historySummary } : {}),
      };
    }

    const nextSeq = board.currentSeq + 1;
    const stackPos = Number(row.max_stack_pos) + 1;

    const updatedRes = await tx.query(
      `WITH
         seq_bump AS (
           UPDATE boards SET current_seq = $2, updated_at = NOW() WHERE id = $1
         ),
         redo_inv AS (
           UPDATE user_actions SET state = 'invalidated'
           WHERE board_id = $1 AND actor_id = $3 AND state = 'undone'
         )
       UPDATE board_objects
       SET deleted = TRUE, deleted_seq = $2, version = version + 1, updated_at = NOW()
       WHERE id = $4
       RETURNING *`,
      [boardId, nextSeq, session.id, objectId],
    );
    if (updatedRes.rows.length === 0) {
      throw new AppError(404, 'Object not found on this board.');
    }
    const obj = formatObject(updatedRes.rows[0]);

    const actionId = crypto.randomUUID();
    const actionTitle = title || defaultActionTitle('delete', row.type);

    await tx.query(
      `INSERT INTO user_actions
        (id, board_id, page_id, actor_id, client_op_id, stack_pos, kind, title, target_object_id, before_props, after_props, state, effect_active, created_seq, last_event_seq)
       VALUES ($1, $2, $3, $4, $5, $6, 'delete', $7, $8, $9, NULL, 'applied', TRUE, $10, $10)`,
      [
        actionId,
        boardId,
        row.page_id,
        session.id,
        clientOpId,
        stackPos,
        actionTitle,
        objectId,
        JSON.stringify(row.props),
        nextSeq,
      ],
    );

    const evRes = await tx.query(
      `INSERT INTO board_events
        (board_id, seq, page_id, action_id, actor_id, actor_name, event_type, target_object_id, title, patch)
       VALUES ($1, $2, $3, $4, $5, $6, 'delete', $7, $8, $9)
       RETURNING *`,
      [
        boardId,
        nextSeq,
        row.page_id,
        actionId,
        session.id,
        session.nickname,
        objectId,
        actionTitle,
        JSON.stringify({ object: obj }),
      ],
    );

    const historySummary = includeHistorySummary
      ? await computeHistorySummary(tx, boardId, session.id)
      : undefined;

    return {
      status: 'applied',
      duplicate: false,
      actionId,
      object: obj,
      event: formatEvent(evRes.rows[0]),
      ...(includeHistorySummary ? { historySummary } : {}),
    };
  });
}

export async function undoAction(db, { boardId, session }) {
  return db.withTransaction(async (tx) => {
    const board = await lockBoard(tx, boardId);

    // STRICT RULE: Only inspect the caller's SINGLE latest applied action. Never silently skip.
    const latestRes = await tx.query(
      `SELECT *
       FROM user_actions
       WHERE board_id = $1 AND actor_id = $2 AND state = 'applied'
       ORDER BY stack_pos DESC
       LIMIT 1`,
      [boardId, session.id],
    );

    if (latestRes.rows.length === 0) {
      const historySummary = await computeHistorySummary(tx, boardId, session.id);
      return {
        status: 'empty',
        message: 'Nothing to undo.',
        historySummary,
      };
    }

    const action = latestRes.rows[0];
    const objRes = await tx.query(`SELECT * FROM board_objects WHERE id = $1`, [
      action.target_object_id,
    ]);
    if (objRes.rows.length === 0) {
      const historySummary = await computeHistorySummary(tx, boardId, session.id);
      return {
        status: 'conflict',
        mode: 'undo',
        actionId: action.id,
        title: action.title,
        reason: `Cannot undo "${action.title}" because the target object no longer exists.`,
        conflictingKeys: [],
        conflictingActors: [],
        historySummary,
      };
    }

    const row = objRes.rows[0];
    const conflict = await detectConflict(tx, action, row, 'undo');
    if (conflict) {
      // Leave board, current_seq, and redo stack completely unchanged.
      const historySummary = await computeHistorySummary(tx, boardId, session.id);
      return {
        status: 'conflict',
        mode: 'undo',
        actionId: action.id,
        title: action.title,
        reason: conflict.reason,
        conflictingKeys: conflict.conflictingKeys,
        conflictingActors: conflict.conflictingActors,
        historySummary,
      };
    }

    const nextSeq = await bumpBoardSeq(tx, boardId, board.currentSeq);
    let updatedRow;

    if (action.kind === 'create') {
      const res = await tx.query(
        `UPDATE board_objects
         SET deleted = TRUE, deleted_seq = $2, version = version + 1, updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [row.id, nextSeq],
      );
      updatedRow = res.rows[0];
    } else if (action.kind === 'delete') {
      const res = await tx.query(
        `UPDATE board_objects
         SET deleted = FALSE, deleted_seq = NULL, version = version + 1, updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [row.id],
      );
      updatedRow = res.rows[0];
    } else if (action.kind === 'update') {
      const nextProps = { ...row.props, ...(action.before_props || {}) };
      const nextFieldSeq = { ...row.field_seq };
      for (const key of Object.keys(action.before_props || {})) {
        nextFieldSeq[key] = nextSeq;
      }
      const res = await tx.query(
        `UPDATE board_objects
         SET props = $2, field_seq = $3, version = version + 1, updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [row.id, JSON.stringify(nextProps), JSON.stringify(nextFieldSeq)],
      );
      updatedRow = res.rows[0];
    }

    await tx.query(
      `UPDATE user_actions
       SET state = 'undone', effect_active = FALSE, last_event_seq = $2
       WHERE id = $1`,
      [action.id, nextSeq],
    );

    const obj = formatObject(updatedRow);
    const evTitle = `Undo: ${action.title}`;
    const evRes = await tx.query(
      `INSERT INTO board_events
        (board_id, seq, page_id, action_id, actor_id, actor_name, event_type, target_object_id, title, patch)
       VALUES ($1, $2, $3, $4, $5, $6, 'undo', $7, $8, $9)
       RETURNING *`,
      [
        boardId,
        nextSeq,
        action.page_id,
        action.id,
        session.id,
        session.nickname,
        row.id,
        evTitle,
        JSON.stringify({ object: obj, undoneKind: action.kind }),
      ],
    );

    const historySummary = await computeHistorySummary(tx, boardId, session.id);

    return {
      status: 'applied',
      mode: 'undo',
      actionId: action.id,
      title: action.title,
      object: obj,
      event: formatEvent(evRes.rows[0]),
      historySummary,
    };
  });
}

export async function redoAction(db, { boardId, session }) {
  return db.withTransaction(async (tx) => {
    const board = await lockBoard(tx, boardId);

    const latestRes = await tx.query(
      `SELECT *
       FROM user_actions
       WHERE board_id = $1 AND actor_id = $2 AND state = 'undone'
       ORDER BY stack_pos ASC
       LIMIT 1`,
      [boardId, session.id],
    );

    if (latestRes.rows.length === 0) {
      const historySummary = await computeHistorySummary(tx, boardId, session.id);
      return {
        status: 'empty',
        message: 'Nothing to redo.',
        historySummary,
      };
    }

    const action = latestRes.rows[0];
    const objRes = await tx.query(`SELECT * FROM board_objects WHERE id = $1`, [
      action.target_object_id,
    ]);
    if (objRes.rows.length === 0) {
      const historySummary = await computeHistorySummary(tx, boardId, session.id);
      return {
        status: 'conflict',
        mode: 'redo',
        actionId: action.id,
        title: action.title,
        reason: `Cannot redo "${action.title}" because the target object no longer exists.`,
        conflictingKeys: [],
        conflictingActors: [],
        historySummary,
      };
    }

    const row = objRes.rows[0];
    const conflict = await detectConflict(tx, action, row, 'redo');
    if (conflict) {
      const historySummary = await computeHistorySummary(tx, boardId, session.id);
      return {
        status: 'conflict',
        mode: 'redo',
        actionId: action.id,
        title: action.title,
        reason: conflict.reason,
        conflictingKeys: conflict.conflictingKeys,
        conflictingActors: conflict.conflictingActors,
        historySummary,
      };
    }

    const nextSeq = await bumpBoardSeq(tx, boardId, board.currentSeq);
    let updatedRow;

    if (action.kind === 'create') {
      const res = await tx.query(
        `UPDATE board_objects
         SET deleted = FALSE, deleted_seq = NULL, version = version + 1, updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [row.id],
      );
      updatedRow = res.rows[0];
    } else if (action.kind === 'delete') {
      const res = await tx.query(
        `UPDATE board_objects
         SET deleted = TRUE, deleted_seq = $2, version = version + 1, updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [row.id, nextSeq],
      );
      updatedRow = res.rows[0];
    } else if (action.kind === 'update') {
      const nextProps = { ...row.props, ...(action.after_props || {}) };
      const nextFieldSeq = { ...row.field_seq };
      for (const key of Object.keys(action.after_props || {})) {
        nextFieldSeq[key] = nextSeq;
      }
      const res = await tx.query(
        `UPDATE board_objects
         SET props = $2, field_seq = $3, version = version + 1, updated_at = NOW()
         WHERE id = $1
         RETURNING *`,
        [row.id, JSON.stringify(nextProps), JSON.stringify(nextFieldSeq)],
      );
      updatedRow = res.rows[0];
    }

    await tx.query(
      `UPDATE user_actions
       SET state = 'applied', effect_active = TRUE, last_event_seq = $2
       WHERE id = $1`,
      [action.id, nextSeq],
    );

    const obj = formatObject(updatedRow);
    const evTitle = `Redo: ${action.title}`;
    const evRes = await tx.query(
      `INSERT INTO board_events
        (board_id, seq, page_id, action_id, actor_id, actor_name, event_type, target_object_id, title, patch)
       VALUES ($1, $2, $3, $4, $5, $6, 'redo', $7, $8, $9)
       RETURNING *`,
      [
        boardId,
        nextSeq,
        action.page_id,
        action.id,
        session.id,
        session.nickname,
        row.id,
        evTitle,
        JSON.stringify({ object: obj, redoneKind: action.kind }),
      ],
    );

    const historySummary = await computeHistorySummary(tx, boardId, session.id);

    return {
      status: 'applied',
      mode: 'redo',
      actionId: action.id,
      title: action.title,
      object: obj,
      event: formatEvent(evRes.rows[0]),
      historySummary,
    };
  });
}

export async function dismissConflict(db, { boardId, actionId, session }) {
  return db.withTransaction(async (tx) => {
    await lockBoard(tx, boardId);

    const { rows } = await tx.query(
      `SELECT * FROM user_actions WHERE id = $1 AND board_id = $2`,
      [actionId, boardId],
    );
    if (rows.length === 0) {
      throw new AppError(404, 'Action not found.');
    }
    const action = rows[0];
    if (action.actor_id !== session.id) {
      throw new AppError(403, 'You can only dismiss conflicts on your own actions.');
    }
    if (action.state !== 'applied' && action.state !== 'undone') {
      throw new AppError(409, 'This action is already invalidated.');
    }

    const mode = action.state === 'applied' ? 'undo' : 'redo';
    const objRes = await tx.query(`SELECT * FROM board_objects WHERE id = $1`, [
      action.target_object_id,
    ]);
    const conflict =
      objRes.rows.length > 0
        ? await detectConflict(tx, action, objRes.rows[0], mode)
        : { reason: 'Target object no longer exists.' };

    if (!conflict) {
      throw new AppError(
        409,
        'This action is not currently conflicted and can be undone or redone normally.',
      );
    }

    // Only remove from the actor's Undo/Redo stack.
    // Preserve effect_active as-is: TRUE for Undo-side dismissal (effect stays on board),
    // FALSE for Redo-side dismissal (action remains undone).
    const keepEffectActive = action.state === 'applied';
    await tx.query(
      `UPDATE user_actions
       SET state = 'invalidated', effect_active = $2
       WHERE id = $1`,
      [actionId, keepEffectActive],
    );

    const historySummary = await computeHistorySummary(tx, boardId, session.id);

    return {
      status: 'dismissed',
      actionId,
      title: action.title,
      historySummary,
    };
  });
}
