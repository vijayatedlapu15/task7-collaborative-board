import { useState } from 'react';
import { Clock, Layers, LogOut, PenTool, Plus, RefreshCw, Shapes } from 'lucide-react';
import { MiniPreview } from './MiniPreview.jsx';

function formatRelative(iso) {
  if (!iso) return 'Just now';
  const diffSec = Math.max(0, Math.floor((Date.now() - new Date(iso).getTime()) / 1000));
  if (diffSec < 60) return 'Just now';
  const diffMin = Math.floor(diffSec / 60);
  if (diffMin < 60) return `${diffMin}m ago`;
  const diffHr = Math.floor(diffMin / 60);
  if (diffHr < 24) return `${diffHr}h ago`;
  return new Date(iso).toLocaleDateString();
}

export function BoardsDashboard({
  session,
  boards,
  loading,
  error,
  onRefresh,
  onCreateBoard,
  onOpenBoard,
  onChangeNickname,
}) {
  const [showCreate, setShowCreate] = useState(false);
  const [title, setTitle] = useState('');
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');

  async function handleCreate(e) {
    e.preventDefault();
    const trimmed = title.trim();
    if (!trimmed) {
      setCreateError('Enter a board title.');
      return;
    }
    setCreateError('');
    setCreating(true);
    try {
      await onCreateBoard(trimmed);
      setTitle('');
      setShowCreate(false);
    } catch (err) {
      setCreateError(err.message || 'Could not create board.');
    } finally {
      setCreating(false);
    }
  }

  const shortId = session.sessionId.slice(0, 6);

  return (
    <div className="dashboard">
      <header className="dashboard-header">
        <div className="dashboard-header-inner">
          <div className="brand-inline">
            <div className="brand-mark" aria-hidden="true">
              <PenTool size={18} />
            </div>
            <span>SketchSync</span>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: 10 }}>
            <div
              className="user-pill"
              title={`Internal session ID: ${session.sessionId}`}
            >
              <span className="avatar-dot" aria-hidden="true">
                {session.nickname.charAt(0).toUpperCase()}
              </span>
              <strong>{session.nickname}</strong>
              <span className="id-tag">#{shortId}</span>
            </div>

            <button
              type="button"
              className="btn btn-ghost btn-sm"
              onClick={onChangeNickname}
              aria-label="Change nickname"
            >
              <LogOut size={15} />
              <span className="btn-text-hide-sm">Switch</span>
            </button>
          </div>
        </div>
      </header>

      <main className="dashboard-main">
        <div className="dashboard-toolbar">
          <div>
            <h1>Collaborative Boards</h1>
            <p>Create a new canvas or join any existing board to draw together in real time.</p>
          </div>
          <div style={{ display: 'flex', gap: 8 }}>
            <button
              type="button"
              className="btn btn-secondary"
              onClick={onRefresh}
              disabled={loading}
              aria-label="Refresh boards"
            >
              <RefreshCw size={15} />
              <span className="btn-text-hide-sm">Refresh</span>
            </button>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setShowCreate((v) => !v)}
            >
              <Plus size={16} />
              New Board
            </button>
          </div>
        </div>

        {showCreate && (
          <form className="create-board-bar" onSubmit={handleCreate}>
            <label htmlFor="new-board-title" className="sr-only">
              Board title
            </label>
            <input
              id="new-board-title"
              className="input"
              type="text"
              placeholder="Board title (e.g. Architecture Brainstorm)"
              value={title}
              onChange={(e) => {
                setTitle(e.target.value);
                if (createError) setCreateError('');
              }}
              maxLength={80}
              autoFocus
            />
            <button type="submit" className="btn btn-primary" disabled={creating}>
              {creating ? 'Creating…' : 'Create & Open'}
            </button>
            <button
              type="button"
              className="btn btn-ghost"
              onClick={() => {
                setShowCreate(false);
                setCreateError('');
              }}
            >
              Cancel
            </button>
            {createError && (
              <div className="alert alert-error" style={{ width: '100%' }} role="alert">
                {createError}
              </div>
            )}
          </form>
        )}

        {error && (
          <div className="alert alert-error" style={{ marginBottom: 18 }} role="alert">
            <span>{error}</span>
          </div>
        )}

        {loading && boards.length === 0 ? (
          <div className="empty-state" role="status">
            <div className="spinner" style={{ margin: '0 auto 12px' }} />
            <p style={{ margin: 0 }}>Loading boards…</p>
          </div>
        ) : boards.length === 0 ? (
          <div className="empty-state">
            <Shapes size={36} style={{ color: '#94a3b8' }} />
            <h2>No boards yet</h2>
            <p>Create your first drawing board and share its URL with collaborators.</p>
            <button
              type="button"
              className="btn btn-primary"
              onClick={() => setShowCreate(true)}
            >
              <Plus size={16} />
              Create First Board
            </button>
          </div>
        ) : (
          <div className="boards-grid">
            {boards.map((board) => (
              <button
                key={board.id}
                type="button"
                className="board-card"
                onClick={() => onOpenBoard(board.id)}
              >
                <div className="board-thumb">
                  <MiniPreview objects={board.previewObjects} width={280} height={156} />
                  {board.onlineCount > 0 && (
                    <span className="online-badge">
                      <span className="live-dot" />
                      {board.onlineCount} online
                    </span>
                  )}
                </div>
                <div className="board-card-body">
                  <h2 className="board-card-title">{board.title}</h2>
                  <div className="board-meta">
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <Layers size={13} />
                      {board.pageCount} {board.pageCount === 1 ? 'page' : 'pages'}
                    </span>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <Shapes size={13} />
                      {board.objectCount} {board.objectCount === 1 ? 'item' : 'items'}
                    </span>
                    <span style={{ display: 'inline-flex', alignItems: 'center', gap: 4 }}>
                      <Clock size={13} />
                      {formatRelative(board.updatedAt)}
                    </span>
                  </div>
                </div>
              </button>
            ))}
          </div>
        )}
      </main>
    </div>
  );
}
