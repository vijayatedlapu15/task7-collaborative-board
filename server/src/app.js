import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { ZodError } from 'zod';
import { config, isOriginAllowed } from './config.js';
import { createSession, requireSession } from './auth.js';
import {
  createBoardSchema,
  createObjectSchema,
  createPageSchema,
  deleteObjectSchema,
  formatZodError,
  nicknameSchema,
  updateObjectSchema,
  uuidSchema,
} from './validation.js';
import {
  AppError,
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
} from './engine.js';

function parseUuid(value, label = 'ID') {
  const result = uuidSchema.safeParse(value);
  if (!result.success) {
    throw new AppError(400, `Invalid ${label}.`);
  }
  return result.data;
}

export function createApp({ db, presence = null }) {
  const app = express();

  app.use(helmet());
  app.use(
    cors({
      origin(origin, callback) {
        if (isOriginAllowed(origin)) return callback(null, true);
        return callback(new AppError(403, `Origin not allowed: ${origin}`));
      },
      credentials: false,
    }),
  );
  app.use(express.json({ limit: config.maxBodySize }));

  // Public health check for Render / monitoring / curl
  app.get('/api/health', async (_req, res) => {
    const pool = typeof db.getPoolStats === 'function' ? db.getPoolStats() : undefined;
    try {
      await db.query('SELECT 1');
      res.json({
        status: 'ok',
        database: 'connected',
        ...(pool ? { pool } : {}),
        timestamp: new Date().toISOString(),
      });
    } catch (err) {
      const latestPool = typeof db.getPoolStats === 'function' ? db.getPoolStats() : undefined;
      console.error('Health check failed:', {
        code: err?.code,
        message: err?.message,
        pool: latestPool,
      });
      res.status(503).json({
        status: 'error',
        database: 'disconnected',
        ...(latestPool ? { pool: latestPool } : {}),
      });
    }
  });

  // Create session from arbitrary non-unique nickname
  app.post('/api/sessions', async (req, res, next) => {
    try {
      const parsed = nicknameSchema.parse(req.body);
      const session = await createSession(db, parsed.nickname);
      res.status(201).json(session);
    } catch (err) {
      next(err);
    }
  });

  // Verify existing session token
  app.get('/api/sessions/me', requireSession(db), (req, res) => {
    res.json({
      sessionId: req.session.id,
      nickname: req.session.nickname,
      createdAt: req.session.createdAt,
    });
  });

  // Boards list (with live online count + real preview objects)
  app.get('/api/boards', requireSession(db), async (_req, res, next) => {
    try {
      const boards = await listBoards(db);
      const enriched = boards.map((board) => ({
        ...board,
        onlineCount: presence ? presence.getBoardCount(board.id) : 0,
      }));
      res.json({ boards: enriched });
    } catch (err) {
      next(err);
    }
  });

  // Create a new board
  app.post('/api/boards', requireSession(db), async (req, res, next) => {
    try {
      const parsed = createBoardSchema.parse(req.body);
      const result = await createBoard(db, { title: parsed.title, session: req.session });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  // Fetch board snapshot + pages + objects + caller's undo/redo summary
  app.get('/api/boards/:boardId', requireSession(db), async (req, res, next) => {
    try {
      const boardId = parseUuid(req.params.boardId, 'boardId');
      const snapshot = await getBoardSnapshot(db, boardId, req.session.id);
      const participants = presence ? presence.getBoardParticipants(boardId) : [];
      res.json({ ...snapshot, participants });
    } catch (err) {
      next(err);
    }
  });

  // Delta sync events since sequence number
  app.get('/api/boards/:boardId/events', requireSession(db), async (req, res, next) => {
    try {
      const boardId = parseUuid(req.params.boardId, 'boardId');
      const since = Number(req.query.since ?? 0);
      if (!Number.isInteger(since) || since < 0) {
        throw new AppError(400, 'Query param "since" must be a non-negative integer.');
      }
      const result = await getBoardEventsSince(db, boardId, since);
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Combined history panel of all users' actions
  app.get('/api/boards/:boardId/history', requireSession(db), async (req, res, next) => {
    try {
      const boardId = parseUuid(req.params.boardId, 'boardId');
      const limit = req.query.limit ?? config.historyDefaultLimit;
      const events = await getCombinedHistory(db, boardId, limit);
      res.json({ events });
    } catch (err) {
      next(err);
    }
  });

  // Add a page
  app.post('/api/boards/:boardId/pages', requireSession(db), async (req, res, next) => {
    try {
      const boardId = parseUuid(req.params.boardId, 'boardId');
      const parsed = createPageSchema.parse(req.body || {});
      const result = await createPage(db, {
        boardId,
        title: parsed.title,
        session: req.session,
      });
      res.status(201).json(result);
    } catch (err) {
      next(err);
    }
  });

  // Delete a page
  app.delete('/api/boards/:boardId/pages/:pageId', requireSession(db), async (req, res, next) => {
    try {
      const boardId = parseUuid(req.params.boardId, 'boardId');
      const pageId = parseUuid(req.params.pageId, 'pageId');
      const result = await deletePage(db, { boardId, pageId, session: req.session });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // REST object mutation endpoints (useful for curl/Postman verification & fallback)
  app.post('/api/boards/:boardId/objects', requireSession(db), async (req, res, next) => {
    try {
      const boardId = parseUuid(req.params.boardId, 'boardId');
      const parsed = createObjectSchema.parse(req.body);
      const result = await createObject(db, {
        boardId,
        pageId: parsed.pageId,
        clientOpId: parsed.clientOpId,
        objectId: parsed.objectId,
        type: parsed.type,
        props: parsed.props,
        title: parsed.title,
        session: req.session,
      });
      res.status(result.duplicate ? 200 : 201).json(result);
    } catch (err) {
      next(err);
    }
  });

  app.patch('/api/boards/:boardId/objects/:objectId', requireSession(db), async (req, res, next) => {
    try {
      const boardId = parseUuid(req.params.boardId, 'boardId');
      const objectId = parseUuid(req.params.objectId, 'objectId');
      const parsed = updateObjectSchema.parse({ ...req.body, objectId });
      const result = await updateObject(db, {
        boardId,
        clientOpId: parsed.clientOpId,
        objectId: parsed.objectId,
        patch: parsed.patch,
        title: parsed.title,
        session: req.session,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  app.delete('/api/boards/:boardId/objects/:objectId', requireSession(db), async (req, res, next) => {
    try {
      const boardId = parseUuid(req.params.boardId, 'boardId');
      const objectId = parseUuid(req.params.objectId, 'objectId');
      const parsed = deleteObjectSchema.parse({ ...req.body, objectId });
      const result = await deleteObject(db, {
        boardId,
        clientOpId: parsed.clientOpId,
        objectId: parsed.objectId,
        title: parsed.title,
        session: req.session,
      });
      res.json(result);
    } catch (err) {
      next(err);
    }
  });

  // Strict per-user Undo / Redo / explicit conflict dismissal
  app.post('/api/boards/:boardId/undo', requireSession(db), async (req, res, next) => {
    try {
      const boardId = parseUuid(req.params.boardId, 'boardId');
      const result = await undoAction(db, { boardId, session: req.session });
      if (result.status === 'conflict') {
        return res.status(409).json(result);
      }
      return res.json(result);
    } catch (err) {
      return next(err);
    }
  });

  app.post('/api/boards/:boardId/redo', requireSession(db), async (req, res, next) => {
    try {
      const boardId = parseUuid(req.params.boardId, 'boardId');
      const result = await redoAction(db, { boardId, session: req.session });
      if (result.status === 'conflict') {
        return res.status(409).json(result);
      }
      return res.json(result);
    } catch (err) {
      return next(err);
    }
  });

  app.post(
    '/api/boards/:boardId/actions/:actionId/dismiss',
    requireSession(db),
    async (req, res, next) => {
      try {
        const boardId = parseUuid(req.params.boardId, 'boardId');
        const actionId = parseUuid(req.params.actionId, 'actionId');
        const result = await dismissConflict(db, {
          boardId,
          actionId,
          session: req.session,
        });
        res.json(result);
      } catch (err) {
        next(err);
      }
    },
  );

  // Unknown API route
  app.use('/api/*', (_req, res) => {
    res.status(404).json({ error: 'API endpoint not found.' });
  });

  // Centralized error handler
  app.use((err, _req, res, _next) => {
    if (err instanceof ZodError) {
      return res.status(400).json({ error: formatZodError(err) });
    }
    if (err instanceof AppError) {
      return res.status(err.status).json({ error: err.message, details: err.details });
    }
    if (err?.type === 'entity.too.large') {
      return res.status(413).json({ error: 'Request payload is too large.' });
    }
    if (err?.type === 'entity.parse.failed') {
      return res.status(400).json({ error: 'Malformed JSON payload.' });
    }
    console.error('Unhandled server error:', err);
    return res.status(500).json({ error: 'Internal server error.' });
  });

  return app;
}
