const configured = (import.meta.env.VITE_API_URL || '').trim().replace(/\/+$/, '');

// Empty string in local dev uses Vite's proxy to localhost:4000; in production set VITE_API_URL to your Render URL.
export const API_BASE_URL = configured;
export const SOCKET_URL = configured || window.location.origin;

export const SESSION_STORAGE_KEY = 'sketchsync_session_v1';

export function loadStoredSession() {
  try {
    const raw = window.sessionStorage.getItem(SESSION_STORAGE_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw);
    if (
      parsed &&
      typeof parsed.sessionToken === 'string' &&
      typeof parsed.sessionId === 'string' &&
      typeof parsed.nickname === 'string'
    ) {
      return parsed;
    }
    return null;
  } catch {
    return null;
  }
}

export function saveStoredSession(session) {
  window.sessionStorage.setItem(SESSION_STORAGE_KEY, JSON.stringify(session));
}

export function clearStoredSession() {
  window.sessionStorage.removeItem(SESSION_STORAGE_KEY);
}
