import { API_BASE_URL } from './config.js';

export class ApiError extends Error {
  constructor(status, message, data = null) {
    super(message);
    this.name = 'ApiError';
    this.status = status;
    this.data = data;
  }
}

async function request(path, { method = 'GET', token = null, body = undefined } = {}) {
  const headers = {};
  if (body !== undefined) {
    headers['Content-Type'] = 'application/json';
  }
  if (token) {
    headers.Authorization = `Bearer ${token}`;
  }

  let res;
  try {
    res = await fetch(`${API_BASE_URL}${path}`, {
      method,
      headers,
      body: body !== undefined ? JSON.stringify(body) : undefined,
    });
  } catch {
    throw new ApiError(0, 'Unable to reach the server. Check your connection and try again.');
  }

  let data = null;
  try {
    data = await res.json();
  } catch {
    data = null;
  }

  if (!res.ok) {
    throw new ApiError(
      res.status,
      data?.error || data?.reason || `Request failed (${res.status})`,
      data,
    );
  }
  return data;
}

export function createSessionApi(nickname) {
  return request('/api/sessions', {
    method: 'POST',
    body: { nickname },
  });
}

export function verifySessionApi(token) {
  return request('/api/sessions/me', { token });
}

export function listBoardsApi(token) {
  return request('/api/boards', { token });
}

export function createBoardApi(token, title) {
  return request('/api/boards', {
    method: 'POST',
    token,
    body: { title },
  });
}

export function getBoardApi(token, boardId) {
  return request(`/api/boards/${boardId}`, { token });
}

export function getHistoryApi(token, boardId, limit = 100) {
  return request(`/api/boards/${boardId}/history?limit=${limit}`, { token });
}

export function generateUuid() {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    const v = c === 'x' ? r : (r & 0x3) | 0x8;
    return v.toString(16);
  });
}
