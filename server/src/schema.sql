-- Task 7 Collaborative Drawing Board — PostgreSQL Schema
-- All mutations are atomic under a per-board row lock (SELECT current_seq FROM boards WHERE id = $1 FOR UPDATE).

CREATE TABLE IF NOT EXISTS sessions (
  id UUID PRIMARY KEY,
  token_hash TEXT UNIQUE NOT NULL,
  nickname TEXT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_seen_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS boards (
  id UUID PRIMARY KEY,
  title TEXT NOT NULL,
  current_seq BIGINT NOT NULL DEFAULT 0,
  created_by UUID REFERENCES sessions(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS board_pages (
  id UUID PRIMARY KEY,
  board_id UUID NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  title TEXT NOT NULL,
  position INT NOT NULL,
  deleted BOOLEAN NOT NULL DEFAULT FALSE,
  created_by UUID REFERENCES sessions(id) ON DELETE SET NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS board_objects (
  id UUID PRIMARY KEY,
  board_id UUID NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  page_id UUID NOT NULL REFERENCES board_pages(id) ON DELETE CASCADE,
  type TEXT NOT NULL CHECK (type IN ('rect', 'circle', 'text', 'stroke')),
  props JSONB NOT NULL,
  field_seq JSONB NOT NULL,
  deleted BOOLEAN NOT NULL DEFAULT FALSE,
  deleted_seq BIGINT,
  created_by UUID REFERENCES sessions(id) ON DELETE SET NULL,
  created_seq BIGINT NOT NULL,
  version INT NOT NULL DEFAULT 1,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS user_actions (
  id UUID PRIMARY KEY,
  board_id UUID NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  page_id UUID NOT NULL REFERENCES board_pages(id) ON DELETE CASCADE,
  actor_id UUID NOT NULL REFERENCES sessions(id) ON DELETE CASCADE,
  client_op_id UUID UNIQUE NOT NULL,
  stack_pos INT NOT NULL,
  kind TEXT NOT NULL CHECK (kind IN ('create', 'update', 'delete')),
  title TEXT NOT NULL,
  target_object_id UUID NOT NULL REFERENCES board_objects(id) ON DELETE CASCADE,
  before_props JSONB,
  after_props JSONB,
  state TEXT NOT NULL CHECK (state IN ('applied', 'undone', 'invalidated')),
  effect_active BOOLEAN NOT NULL DEFAULT TRUE,
  created_seq BIGINT NOT NULL,
  last_event_seq BIGINT NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

CREATE TABLE IF NOT EXISTS board_events (
  board_id UUID NOT NULL REFERENCES boards(id) ON DELETE CASCADE,
  seq BIGINT NOT NULL,
  page_id UUID NOT NULL,
  action_id UUID REFERENCES user_actions(id) ON DELETE SET NULL,
  actor_id UUID REFERENCES sessions(id) ON DELETE SET NULL,
  actor_name TEXT NOT NULL,
  event_type TEXT NOT NULL CHECK (
    event_type IN ('create', 'update', 'delete', 'undo', 'redo', 'page_create', 'page_delete')
  ),
  target_object_id UUID,
  title TEXT NOT NULL,
  patch JSONB NOT NULL,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  PRIMARY KEY (board_id, seq)
);

-- Idempotent migration for existing databases created before effect_active was introduced.
-- Reconstructs effect_active from the append-only board_events log so Undo-dismissed
-- invalidated rows stay TRUE while Redo-dismissed / branch-invalidated rows stay FALSE.
ALTER TABLE user_actions
  ADD COLUMN IF NOT EXISTS effect_active BOOLEAN;

UPDATE user_actions ua
SET effect_active = COALESCE(
  (
    SELECT be.event_type <> 'undo'
    FROM board_events be
    WHERE be.board_id = ua.board_id AND be.action_id = ua.id
    ORDER BY be.seq DESC
    LIMIT 1
  ),
  ua.state = 'applied'
)
WHERE ua.effect_active IS NULL;

ALTER TABLE user_actions
  ALTER COLUMN effect_active SET NOT NULL,
  ALTER COLUMN effect_active SET DEFAULT TRUE;

CREATE INDEX IF NOT EXISTS idx_boards_updated
  ON boards (updated_at DESC);

CREATE INDEX IF NOT EXISTS idx_board_pages_active
  ON board_pages (board_id, position)
  WHERE deleted = FALSE;

CREATE INDEX IF NOT EXISTS idx_board_objects_active
  ON board_objects (board_id, page_id)
  WHERE deleted = FALSE;

CREATE INDEX IF NOT EXISTS idx_user_actions_actor_stack
  ON user_actions (board_id, actor_id, state, stack_pos DESC);

DROP INDEX IF EXISTS idx_user_actions_target_applied;

CREATE INDEX IF NOT EXISTS idx_user_actions_target_effective
  ON user_actions (target_object_id, created_seq)
  WHERE effect_active = TRUE;

CREATE INDEX IF NOT EXISTS idx_board_events_board_created
  ON board_events (board_id, seq DESC);
