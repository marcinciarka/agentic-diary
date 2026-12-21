// Thin client for the diary server's JSON API. Same origin only.

import { fileUrl } from './paths.js';
import { t } from './labels.js';

export class ApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body || {};
  }
}

let unauthorizedHandler = () => {};

// ---------------------------------------------------------------------------
// Session token. Sent as a bearer token (no cookies: those are shared by every
// port on 127.0.0.1). Kept in sessionStorage, which is scoped to this origin
// (including the port) and to this tab; falls back to memory only.

const TOKEN_KEY = 'diary-session';
let memoryToken = null;

export function getToken() {
  if (memoryToken) return memoryToken;
  try { memoryToken = sessionStorage.getItem(TOKEN_KEY) || null; } catch { /* storage unavailable */ }
  return memoryToken;
}

export function setToken(token) {
  memoryToken = token ? String(token) : null;
  try {
    if (memoryToken) sessionStorage.setItem(TOKEN_KEY, memoryToken);
    else sessionStorage.removeItem(TOKEN_KEY);
  } catch { /* storage unavailable: memory only */ }
}

export function clearToken() {
  setToken(null);
}

export function authHeaders() {
  const token = getToken();
  return token ? { Authorization: 'Bearer ' + token } : {};
}

/**
 * Take a session token handed over in the URL fragment (`#session=...`, from
 * the startup link) and remove it from the address bar and history entry.
 * Returns true if a token was found.
 */
export function consumeHashToken() {
  const h = location.hash;
  if (!h.startsWith('#session=')) return false;
  const token = new URLSearchParams(h.slice(1)).get('session');
  history.replaceState(null, '', location.pathname + '#/');
  if (!token) return false;
  setToken(token);
  return true;
}

export function onUnauthorized(fn) {
  unauthorizedHandler = fn;
}

async function request(method, url, opts = {}) {
  const headers = { ...authHeaders(), ...(opts.headers || {}) };
  let body = opts.body;
  if (method !== 'GET' && method !== 'HEAD') headers['X-Diary-Request'] = '1';
  if (opts.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.json);
  }
  let res;
  try {
    res = await fetch(url, { method, headers, body, credentials: 'omit', cache: 'no-store', signal: opts.signal });
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw new ApiError(t('error.unreachable'), 0);
  }
  if (res.status === 401 && !opts.allow401) {
    clearToken();
    unauthorizedHandler();
    throw new ApiError(t('error.sessionEnded'), 401);
  }
  if (!res.ok) {
    let data = {};
    try { data = await res.json(); } catch { /* not JSON */ }
    throw new ApiError(data.error || t('error.requestFailed', { status: res.status }), res.status, data);
  }
  if (opts.raw) return res;
  return res.json();
}

export const api = {
  session: () => request('GET', '/api/session', { allow401: true }),
  async unlock(key) {
    const res = await request('POST', '/api/unlock', { json: { key }, allow401: true });
    if (!res || typeof res.session !== 'string' || !res.session) throw new ApiError(t('error.noSession'), 500);
    setToken(res.session);
    return res;
  },
  async lock() {
    try { return await request('POST', '/api/lock', { allow401: true }); } finally { clearToken(); }
  },
  tree: () => request('GET', '/api/tree'),
  /**
   * Follow the server's change stream until it ends or `signal` aborts. Calls
   * onEvent({changed, removed}) per event. EventSource cannot send the bearer
   * token, so this reads the Server-Sent Events from a fetch body instead.
   */
  async events(onEvent, signal) {
    const res = await request('GET', '/api/events', { raw: true, signal });
    const reader = res.body.pipeThrough(new TextDecoderStream()).getReader();
    let buf = '';
    for (;;) {
      const { value, done } = await reader.read();
      if (done) return;
      buf += value;
      let i;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const data = buf.slice(0, i).split('\n').filter((l) => l.startsWith('data:')).map((l) => l.slice(5)).join('\n');
        buf = buf.slice(i + 2);
        let event = null;
        try { event = data ? JSON.parse(data) : null; } catch { /* ignore a malformed event */ }
        if (event) onEvent(event);
      }
    }
  },
  today: () => request('GET', '/api/today'),
  activity: (params) => request('GET', '/api/activity?' + params),
  search: (q, signal) => request('GET', '/api/search?q=' + encodeURIComponent(q), { signal }),
  readFile: (path) => request('GET', fileUrl(path), { raw: true }),
  writeFile(path, body, { contentType, baseRev, createOnly } = {}) {
    const headers = { 'Content-Type': contentType || 'application/octet-stream' };
    if (baseRev) headers['X-Diary-Base-Rev'] = String(baseRev);
    if (createOnly) headers['X-Diary-Create-Only'] = '1';
    return request('PUT', fileUrl(path), { headers, body });
  },
  createFolder: (path) => request('POST', '/api/folder', { json: { path } }),
  move: (from, to) => request('POST', '/api/move', { json: { from, to } }),
  deleteFile: (path) => request('DELETE', fileUrl(path)),
  deleteFolder: (path) => request('DELETE', '/api/folder?path=' + encodeURIComponent(path)),
};
