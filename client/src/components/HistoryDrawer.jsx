import { RefreshCw, X } from 'lucide-react';

function formatTime(iso) {
  if (!iso) return '';
  return new Date(iso).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit', second: '2-digit' });
}

export function HistoryDrawer({ events, loading, currentActorId, onRefresh, onClose }) {
  return (
    <aside className="history-drawer" aria-label="Combined activity history">
      <div className="drawer-header">
        <h2>Activity History</h2>
        <div style={{ display: 'flex', gap: 4 }}>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={onRefresh}
            aria-label="Refresh history"
            disabled={loading}
          >
            <RefreshCw size={15} />
          </button>
          <button
            type="button"
            className="btn btn-ghost btn-icon"
            onClick={onClose}
            aria-label="Close history"
          >
            <X size={16} />
          </button>
        </div>
      </div>

      <div className="drawer-body">
        {loading && events.length === 0 ? (
          <p style={{ fontSize: '0.84rem', color: '#64748b', textAlign: 'center', marginTop: 24 }}>
            Loading history…
          </p>
        ) : events.length === 0 ? (
          <p style={{ fontSize: '0.84rem', color: '#64748b', textAlign: 'center', marginTop: 24 }}>
            No actions recorded yet.
          </p>
        ) : (
          events.map((ev) => (
            <div key={`${ev.boardId}-${ev.seq}`} className="history-item">
              <div className="history-item-top">
                <span className="history-actor">
                  {ev.actorName}
                  {ev.actorId === currentActorId ? ' (You)' : ''}
                </span>
                <span className="history-seq">#{ev.seq}</span>
              </div>
              <div className="history-title">{ev.title}</div>
              <div className="history-meta">
                <span className={`event-badge ${ev.eventType}`}>
                  {ev.eventType.replace('_', ' ')}
                </span>
                <span>{formatTime(ev.createdAt)}</span>
              </div>
            </div>
          ))
        )}
      </div>
    </aside>
  );
}
