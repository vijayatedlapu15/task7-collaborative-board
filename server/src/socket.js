import { Server } from 'socket.io';
import { isOriginAllowed } from './config.js';
import { findSessionByToken } from './auth.js';
import {
  createObjectSchema,
  createPageSchema,
  deleteObjectSchema,
  formatZodError,
  joinBoardSchema,
  previewObjectSchema,
  updateObjectSchema,
  uuidSchema,
} from './validation.js';
import {
  AppError,
  createObject,
  createPage,
  deleteObject,
  deletePage,
  dismissConflict,
  getBoardEventsSince,
  getBoardSnapshot,
  getUserHistorySummary,
  redoAction,
  undoAction,
  updateObject,
} from './engine.js';
import { ZodError } from 'zod';

export function createPresenceTracker() {
  // boardId -> Map<socketId, { actorId, nickname, pageId, color, joinedAt }>
  const boards = new Map();

  function colorForActor(actorId) {
    const palette = [
      '#2563eb',
      '#dc2626',
      '#059669',
      '#d97706',
      '#7c3aed',
      '#db2777',
      '#0891b2',
      '#4f46e5',
    ];
    let hash = 0;
    for (let i = 0; i < actorId.length; i += 1) {
      hash = (hash * 31 + actorId.charCodeAt(i)) >>> 0;
    }
    return palette[hash % palette.length];
  }

  return {
    join(boardId, socketId, { actorId, nickname, pageId = null }) {
      if (!boards.has(boardId)) boards.set(boardId, new Map());
      boards.get(boardId).set(socketId, {
        actorId,
        nickname,
        pageId,
        color: colorForActor(actorId),
        joinedAt: Date.now(),
      });
    },
    setPage(boardId, socketId, pageId) {
      const room = boards.get(boardId);
      if (room?.has(socketId)) {
        room.get(socketId).pageId = pageId;
      }
    },
    leave(boardId, socketId) {
      const room = boards.get(boardId);
      if (!room) return;
      room.delete(socketId);
      if (room.size === 0) boards.delete(boardId);
    },
    leaveAll(socketId) {
      const touched = [];
      for (const [boardId, room] of boards.entries()) {
        if (room.delete(socketId)) {
          touched.push(boardId);
          if (room.size === 0) boards.delete(boardId);
        }
      }
      return touched;
    },
    getBoardParticipants(boardId) {
      const room = boards.get(boardId);
      if (!room) return [];
      // Deduplicate by actorId in case the same tab reconnects briefly
      const byActor = new Map();
      for (const entry of room.values()) {
        byActor.set(entry.actorId, entry);
      }
      return Array.from(byActor.values()).sort((a, b) => a.joinedAt - b.joinedAt);
    },
    getBoardCount(boardId) {
      return this.getBoardParticipants(boardId).length;
    },
  };
}

function safeAck(ack, payload) {
  if (typeof ack === 'function') {
    ack(payload);
  }
}

function toErrorPayload(err) {
  if (err instanceof ZodError) {
    return { ok: false, status: 400, error: formatZodError(err) };
  }
  if (err instanceof AppError) {
    return { ok: false, status: err.status, error: err.message };
  }
  console.error('Socket error:', err);
  return { ok: false, status: 500, error: 'Internal server error.' };
}

export function attachSocket({ httpServer, db, presence }) {
  const io = new Server(httpServer, {
    maxHttpBufferSize: 256 * 1024, // 256 KB safety limit
    cors: {
      origin(origin, callback) {
        if (isOriginAllowed(origin)) return callback(null, true);
        return callback(new Error(`Origin not allowed: ${origin}`));
      },
      methods: ['GET', 'POST'],
    },
    pingInterval: 20_000,
    pingTimeout: 20_000,
  });

  // Authenticate every socket handshake via server-stored token_hash
  io.use(async (socket, next) => {
    try {
      const token = socket.handshake.auth?.token;
      const session = await findSessionByToken(db, token);
      if (!session) {
        return next(new Error('Unauthorized: invalid or missing session token.'));
      }
      socket.data.session = session;
      socket.data.activeBoardId = null;
      return next();
    } catch (err) {
      return next(err);
    }
  });

  async function notifyAllHistorySummaries(boardId, precomputed = null) {
    const roomName = `board:${boardId}`;
    const sockets = await io.in(roomName).fetchSockets();
    const cache = new Map();
    if (precomputed?.actorId && precomputed?.historySummary) {
      cache.set(precomputed.actorId, precomputed.historySummary);
    }
    for (const s of sockets) {
      const actorId = s.data.session.id;
      if (!cache.has(actorId)) {
        try {
          cache.set(actorId, await getUserHistorySummary(db, boardId, actorId));
        } catch {
          cache.set(actorId, null);
        }
      }
      const summary = cache.get(actorId);
      if (summary) {
        s.emit('history:state', { boardId, historySummary: summary });
      }
    }
  }

  function emitHistorySummariesAsync(boardId, precomputed = null) {
    notifyAllHistorySummaries(boardId, precomputed).catch((err) => {
      console.error('Failed to broadcast history summaries:', err);
    });
  }

  function broadcastPresence(boardId) {
    io.to(`board:${boardId}`).emit('presence:updated', {
      boardId,
      participants: presence.getBoardParticipants(boardId),
    });
  }

  io.on('connection', (socket) => {
    const session = socket.data.session;

    socket.on('board:join', async (rawPayload, ack) => {
      try {
        const parsed = joinBoardSchema.parse(rawPayload);
        const { boardId, lastSeq } = parsed;

        // Leave previous room cleanly if switching boards
        if (socket.data.activeBoardId && socket.data.activeBoardId !== boardId) {
          const prev = socket.data.activeBoardId;
          socket.leave(`board:${prev}`);
          presence.leave(prev, socket.id);
          broadcastPresence(prev);
        }

        const snapshot = await getBoardSnapshot(db, boardId, session.id);
        let delta = null;
        if (typeof lastSeq === 'number' && lastSeq > 0 && lastSeq <= snapshot.board.currentSeq) {
          delta = await getBoardEventsSince(db, boardId, lastSeq);
        }

        socket.join(`board:${boardId}`);
        socket.data.activeBoardId = boardId;
        presence.join(boardId, socket.id, {
          actorId: session.id,
          nickname: session.nickname,
          pageId: snapshot.pages[0]?.id || null,
        });
        broadcastPresence(boardId);

        safeAck(ack, {
          ok: true,
          mode: delta ? 'delta' : 'snapshot',
          snapshot,
          delta,
          participants: presence.getBoardParticipants(boardId),
        });
      } catch (err) {
        safeAck(ack, toErrorPayload(err));
      }
    });

    socket.on('board:leave', (rawPayload) => {
      const boardId = rawPayload?.boardId || socket.data.activeBoardId;
      if (!boardId) return;
      socket.leave(`board:${boardId}`);
      presence.leave(boardId, socket.id);
      if (socket.data.activeBoardId === boardId) {
        socket.data.activeBoardId = null;
      }
      broadcastPresence(boardId);
    });

    socket.on('page:select', (rawPayload) => {
      const boardId = socket.data.activeBoardId;
      if (!boardId) return;
      const parsedPage = uuidSchema.safeParse(rawPayload?.pageId);
      if (!parsedPage.success) return;
      presence.setPage(boardId, socket.id, parsedPage.data);
      broadcastPresence(boardId);
    });

    socket.on('cursor:move', (rawPayload) => {
      const boardId = socket.data.activeBoardId;
      if (!boardId) return;
      const x = Number(rawPayload?.x);
      const y = Number(rawPayload?.y);
      const pageId = rawPayload?.pageId;
      if (!Number.isFinite(x) || !Number.isFinite(y) || typeof pageId !== 'string') return;
      const participant = presence
        .getBoardParticipants(boardId)
        .find((p) => p.actorId === session.id);
      socket.to(`board:${boardId}`).emit('cursor:update', {
        actorId: session.id,
        nickname: session.nickname,
        color: participant?.color || '#2563eb',
        pageId,
        x,
        y,
      });
    });

    // Ephemeral drawing/drag/resize preview — NOT persisted to DB
    socket.on('object:preview', (rawPayload) => {
      const parsed = previewObjectSchema.safeParse(rawPayload);
      if (!parsed.success) return;
      if (socket.data.activeBoardId !== parsed.data.boardId) return;
      socket.to(`board:${parsed.data.boardId}`).emit('object:preview', {
        ...parsed.data,
        actorId: session.id,
        nickname: session.nickname,
      });
    });

    socket.on('object:preview:clear', (rawPayload) => {
      const boardId = socket.data.activeBoardId;
      if (!boardId) return;
      socket.to(`board:${boardId}`).emit('object:preview:clear', {
        actorId: session.id,
        previewId: typeof rawPayload?.previewId === 'string' ? rawPayload.previewId : null,
      });
    });

    socket.on('object:create', async (rawPayload, ack) => {
      try {
        const boardId = uuidSchema.parse(rawPayload?.boardId);
        if (socket.data.activeBoardId !== boardId) {
          throw new AppError(400, 'Join the board before drawing on it.');
        }
        const { boardId: _ignored, ...rest } = rawPayload;
        const parsed = createObjectSchema.parse(rest);
        const result = await createObject(db, {
          boardId,
          pageId: parsed.pageId,
          clientOpId: parsed.clientOpId,
          objectId: parsed.objectId,
          type: parsed.type,
          props: parsed.props,
          title: parsed.title,
          session,
        });

        if (!result.duplicate && result.event) {
          io.to(`board:${boardId}`).emit('board:event', {
            boardId,
            event: result.event,
            object: result.object,
            clientOpId: parsed.clientOpId,
          });
          emitHistorySummariesAsync(boardId, {
            actorId: session.id,
            historySummary: result.historySummary,
          });
        }
        safeAck(ack, { ok: true, ...result });
      } catch (err) {
        safeAck(ack, toErrorPayload(err));
      }
    });

    socket.on('object:update', async (rawPayload, ack) => {
      try {
        const boardId = uuidSchema.parse(rawPayload?.boardId);
        if (socket.data.activeBoardId !== boardId) {
          throw new AppError(400, 'Join the board before editing objects.');
        }
        const { boardId: _ignored, ...rest } = rawPayload;
        const parsed = updateObjectSchema.parse(rest);
        const result = await updateObject(db, {
          boardId,
          clientOpId: parsed.clientOpId,
          objectId: parsed.objectId,
          patch: parsed.patch,
          title: parsed.title,
          session,
        });

        if (result.status === 'applied' && !result.duplicate && result.event) {
          io.to(`board:${boardId}`).emit('board:event', {
            boardId,
            event: result.event,
            object: result.object,
            clientOpId: parsed.clientOpId,
          });
          emitHistorySummariesAsync(boardId, {
            actorId: session.id,
            historySummary: result.historySummary,
          });
        }
        safeAck(ack, { ok: true, ...result });
      } catch (err) {
        safeAck(ack, toErrorPayload(err));
      }
    });

    socket.on('object:delete', async (rawPayload, ack) => {
      try {
        const boardId = uuidSchema.parse(rawPayload?.boardId);
        if (socket.data.activeBoardId !== boardId) {
          throw new AppError(400, 'Join the board before deleting objects.');
        }
        const { boardId: _ignored, ...rest } = rawPayload;
        const parsed = deleteObjectSchema.parse(rest);
        const result = await deleteObject(db, {
          boardId,
          clientOpId: parsed.clientOpId,
          objectId: parsed.objectId,
          title: parsed.title,
          session,
        });

        if (result.status === 'applied' && !result.duplicate && result.event) {
          io.to(`board:${boardId}`).emit('board:event', {
            boardId,
            event: result.event,
            object: result.object,
            clientOpId: parsed.clientOpId,
          });
          emitHistorySummariesAsync(boardId, {
            actorId: session.id,
            historySummary: result.historySummary,
          });
        }
        safeAck(ack, { ok: true, ...result });
      } catch (err) {
        safeAck(ack, toErrorPayload(err));
      }
    });

    socket.on('action:undo', async (rawPayload, ack) => {
      try {
        const boardId = uuidSchema.parse(rawPayload?.boardId);
        if (socket.data.activeBoardId !== boardId) {
          throw new AppError(400, 'Join the board before undoing actions.');
        }
        const result = await undoAction(db, { boardId, session });
        if (result.status === 'applied' && result.event) {
          io.to(`board:${boardId}`).emit('board:event', {
            boardId,
            event: result.event,
            object: result.object,
          });
          emitHistorySummariesAsync(boardId, {
            actorId: session.id,
            historySummary: result.historySummary,
          });
        } else {
          socket.emit('history:state', { boardId, historySummary: result.historySummary });
        }
        safeAck(ack, { ok: result.status !== 'conflict', ...result });
      } catch (err) {
        safeAck(ack, toErrorPayload(err));
      }
    });

    socket.on('action:redo', async (rawPayload, ack) => {
      try {
        const boardId = uuidSchema.parse(rawPayload?.boardId);
        if (socket.data.activeBoardId !== boardId) {
          throw new AppError(400, 'Join the board before redoing actions.');
        }
        const result = await redoAction(db, { boardId, session });
        if (result.status === 'applied' && result.event) {
          io.to(`board:${boardId}`).emit('board:event', {
            boardId,
            event: result.event,
            object: result.object,
          });
          emitHistorySummariesAsync(boardId, {
            actorId: session.id,
            historySummary: result.historySummary,
          });
        } else {
          socket.emit('history:state', { boardId, historySummary: result.historySummary });
        }
        safeAck(ack, { ok: result.status !== 'conflict', ...result });
      } catch (err) {
        safeAck(ack, toErrorPayload(err));
      }
    });

    socket.on('action:dismiss', async (rawPayload, ack) => {
      try {
        const boardId = uuidSchema.parse(rawPayload?.boardId);
        const actionId = uuidSchema.parse(rawPayload?.actionId);
        if (socket.data.activeBoardId !== boardId) {
          throw new AppError(400, 'Join the board before dismissing a conflict.');
        }
        const result = await dismissConflict(db, { boardId, actionId, session });
        socket.emit('history:state', { boardId, historySummary: result.historySummary });
        safeAck(ack, { ok: true, ...result });
      } catch (err) {
        safeAck(ack, toErrorPayload(err));
      }
    });

    socket.on('page:create', async (rawPayload, ack) => {
      try {
        const boardId = uuidSchema.parse(rawPayload?.boardId);
        if (socket.data.activeBoardId !== boardId) {
          throw new AppError(400, 'Join the board before adding a page.');
        }
        const parsed = createPageSchema.parse({
          title: rawPayload?.title,
        });
        const result = await createPage(db, {
          boardId,
          title: parsed.title,
          session,
        });
        io.to(`board:${boardId}`).emit('page:updated', {
          boardId,
          pages: result.pages,
          event: result.event,
          createdPage: result.page,
        });
        emitHistorySummariesAsync(boardId);
        safeAck(ack, { ok: true, ...result });
      } catch (err) {
        safeAck(ack, toErrorPayload(err));
      }
    });

    socket.on('page:delete', async (rawPayload, ack) => {
      try {
        const boardId = uuidSchema.parse(rawPayload?.boardId);
        const pageId = uuidSchema.parse(rawPayload?.pageId);
        if (socket.data.activeBoardId !== boardId) {
          throw new AppError(400, 'Join the board before deleting a page.');
        }
        const result = await deletePage(db, { boardId, pageId, session });
        io.to(`board:${boardId}`).emit('page:updated', {
          boardId,
          pages: result.pages,
          event: result.event,
          deletedPageId: result.deletedPageId,
        });
        emitHistorySummariesAsync(boardId);
        safeAck(ack, { ok: true, ...result });
      } catch (err) {
        safeAck(ack, toErrorPayload(err));
      }
    });

    socket.on('disconnect', () => {
      const touchedBoards = presence.leaveAll(socket.id);
      for (const boardId of touchedBoards) {
        broadcastPresence(boardId);
        io.to(`board:${boardId}`).emit('cursor:remove', { actorId: session.id });
      }
    });
  });

  return io;
}
