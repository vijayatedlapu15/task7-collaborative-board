import { useState } from 'react';
import { ArrowRight, PenTool, ShieldCheck } from 'lucide-react';

export function NicknameScreen({ onEnter, loading, error }) {
  const [nickname, setNickname] = useState('');
  const [localError, setLocalError] = useState('');

  async function handleSubmit(e) {
    e.preventDefault();
    const trimmed = nickname.trim();
    if (!trimmed) {
      setLocalError('Please enter a nickname to continue.');
      return;
    }
    if (trimmed.length > 32) {
      setLocalError('Nickname must be 32 characters or fewer.');
      return;
    }
    setLocalError('');
    await onEnter(trimmed);
  }

  return (
    <div className="fullscreen-center">
      <div className="entry-card">
        <div className="brand-mark" aria-hidden="true">
          <PenTool size={22} />
        </div>
        <h1>SketchSync</h1>
        <p className="entry-subtitle">
          Enter any nickname to start collaborating in real time. No account or password required.
        </p>

        <form onSubmit={handleSubmit} noValidate>
          <div className="field">
            <label htmlFor="nickname-input">Your nickname</label>
            <input
              id="nickname-input"
              className="input"
              type="text"
              placeholder="e.g. Alex"
              value={nickname}
              onChange={(e) => {
                setNickname(e.target.value);
                if (localError) setLocalError('');
              }}
              maxLength={32}
              autoFocus
              autoComplete="nickname"
            />
            <span className="field-hint">
              Nicknames do not need to be unique — two people can both join as &ldquo;Alex&rdquo;.
            </span>
          </div>

          {(localError || error) && (
            <div className="alert alert-error" role="alert" style={{ marginBottom: '16px' }}>
              <span>{localError || error}</span>
            </div>
          )}

          <button
            type="submit"
            className="btn btn-primary"
            style={{ width: '100%', padding: '11px 16px' }}
            disabled={loading}
          >
            {loading ? (
              <>
                <span className="spinner" style={{ width: 16, height: 16, borderWidth: 2 }} />
                Creating session…
              </>
            ) : (
              <>
                Enter Workspace
                <ArrowRight size={16} />
              </>
            )}
          </button>
        </form>

        <div className="entry-footer-note">
          <ShieldCheck size={16} style={{ flexShrink: 0, color: '#2563eb' }} />
          <span>
            Each browser tab gets its own private internal ID for independent Undo/Redo history.
          </span>
        </div>
      </div>
    </div>
  );
}
