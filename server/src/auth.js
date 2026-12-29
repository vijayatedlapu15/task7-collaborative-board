import crypto from 'node:crypto';

export function hashSessionToken(rawToken) {
  return crypto.createHash('sha256').update(rawToken, 'utf8').digest('hex');
}

export async function createSession(db, nickname) {
  const id = crypto.randomUUID();
  const rawToken = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashSessionToken(rawToken);

  const { rows } = await db.query(
    `INSERT INTO sessions (id, token_hash, nickname)
     VALUES ($1, $2, $3)
     RETURNING id, nickname, created_at`,
    [id, tokenHash, nickname],
  );

  return {
    sessionToken: rawToken,
    sessionId: rows[0].id,
    nickname: rows[0].nickname,
    createdAt: rows[0].created_at,
  };
}

export async function findSessionByToken(db, rawToken) {
  if (typeof rawToken !== 'string' || rawToken.length < 20 || rawToken.length > 200) {
    return null;
  }
  const tokenHash = hashSessionToken(rawToken);
  const { rows } = await db.query(
    `UPDATE sessions
     SET last_seen_at = NOW()
     WHERE token_hash = $1
     RETURNING id, nickname, created_at`,
    [tokenHash],
  );
  if (rows.length === 0) return null;
  return {
    id: rows[0].id,
    nickname: rows[0].nickname,
    createdAt: rows[0].created_at,
  };
}

export function extractBearerToken(authHeader) {
  if (typeof authHeader !== 'string') return null;
  const parts = authHeader.trim().split(/\s+/);
  if (parts.length !== 2 || parts[0].toLowerCase() !== 'bearer') return null;
  return parts[1];
}

export function requireSession(db) {
  return async (req, res, next) => {
    try {
      const token = extractBearerToken(req.headers.authorization);
      if (!token) {
        return res.status(401).json({ error: 'Missing session token.' });
      }
      const session = await findSessionByToken(db, token);
      if (!session) {
        return res.status(401).json({ error: 'Invalid or expired session token.' });
      }
      req.session = session;
      return next();
    } catch (err) {
      return next(err);
    }
  };
}
