import { useCallback, useEffect, useState } from 'react';
import {
  clearStoredSession,
  loadStoredSession,
  saveStoredSession,
} from './config.js';
import {
  createBoardApi,
  createSessionApi,
  listBoardsApi,
  verifySessionApi,
} from './api.js';
import { NicknameScreen } from './components/NicknameScreen.jsx';
import { BoardsDashboard } from './components/BoardsDashboard.jsx';
import { BoardWorkspace } from './components/BoardWorkspace.jsx';

function parseBoardIdFromPath(pathname) {
  const match = pathname.match(/^\/boards\/([0-9a-f-]{36})\/?$/i);
  return match ? match[1] : null;
}

export function App() {
  const [session, setSession] = useState(null);
  const [booting, setBooting] = useState(true);
  const [authLoading, setAuthLoading] = useState(false);
  const [authError, setAuthError] = useState('');

  const [routeBoardId, setRouteBoardId] = useState(() =>
    parseBoardIdFromPath(window.location.pathname),
  );

  const [boards, setBoards] = useState([]);
  const [boardsLoading, setBoardsLoading] = useState(false);
  const [boardsError, setBoardsError] = useState('');

  // Keep React route synced with browser Back/Forward
  useEffect(() => {
    const onPopState = () => {
      setRouteBoardId(parseBoardIdFromPath(window.location.pathname));
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  const navigate = useCallback((path) => {
    if (window.location.pathname !== path) {
      window.history.pushState({}, '', path);
    }
    setRouteBoardId(parseBoardIdFromPath(path));
  }, []);

  // Re-verify existing sessionToken stored in sessionStorage across refreshes
  useEffect(() => {
    let active = true;
    async function restore() {
      const stored = loadStoredSession();
      if (!stored) {
        if (active) setBooting(false);
        return;
      }
      try {
        const verified = await verifySessionApi(stored.sessionToken);
        if (active) {
          setSession({
            sessionToken: stored.sessionToken,
            sessionId: verified.sessionId,
            nickname: verified.nickname,
          });
        }
      } catch (err) {
        if (err.status === 401) {
          clearStoredSession();
        }
        if (active) {
          setAuthError(err.status === 401 ? '' : err.message || 'Could not restore session.');
        }
      } finally {
        if (active) setBooting(false);
      }
    }
    restore();
    return () => {
      active = false;
    };
  }, []);

  const fetchBoards = useCallback(async (token) => {
    if (!token) return;
    setBoardsLoading(true);
    setBoardsError('');
    try {
      const data = await listBoardsApi(token);
      setBoards(data.boards || []);
    } catch (err) {
      if (err.status === 401) {
        clearStoredSession();
        setSession(null);
      } else {
        setBoardsError(err.message || 'Could not load boards.');
      }
    } finally {
      setBoardsLoading(false);
    }
  }, []);

  useEffect(() => {
    if (session && !routeBoardId) {
      fetchBoards(session.sessionToken);
    }
  }, [session, routeBoardId, fetchBoards]);

  const handleEnter = useCallback(async (nickname) => {
    setAuthLoading(true);
    setAuthError('');
    try {
      const created = await createSessionApi(nickname);
      const nextSession = {
        sessionToken: created.sessionToken,
        sessionId: created.sessionId,
        nickname: created.nickname,
      };
      saveStoredSession(nextSession);
      setSession(nextSession);
    } catch (err) {
      setAuthError(err.message || 'Could not start session.');
    } finally {
      setAuthLoading(false);
    }
  }, []);

  const handleCreateBoard = useCallback(
    async (title) => {
      const data = await createBoardApi(session.sessionToken, title);
      navigate(`/boards/${data.board.id}`);
    },
    [session, navigate],
  );

  const handleChangeNickname = useCallback(() => {
    clearStoredSession();
    setSession(null);
    setBoards([]);
    navigate('/');
  }, [navigate]);

  const handleAuthExpired = useCallback(() => {
    clearStoredSession();
    setSession(null);
    setAuthError('Your session expired. Please enter a nickname again.');
  }, []);

  if (booting) {
    return (
      <div className="fullscreen-center">
        <div className="spinner" aria-label="Loading application" />
      </div>
    );
  }

  if (!session) {
    return (
      <NicknameScreen
        onEnter={handleEnter}
        loading={authLoading}
        error={authError}
      />
    );
  }

  if (routeBoardId) {
    return (
      <BoardWorkspace
        session={session}
        boardId={routeBoardId}
        onBack={() => navigate('/')}
        onAuthExpired={handleAuthExpired}
      />
    );
  }

  return (
    <BoardsDashboard
      session={session}
      boards={boards}
      loading={boardsLoading}
      error={boardsError}
      onRefresh={() => fetchBoards(session.sessionToken)}
      onCreateBoard={handleCreateBoard}
      onOpenBoard={(id) => navigate(`/boards/${id}`)}
      onChangeNickname={handleChangeNickname}
    />
  );
}

export default App;
