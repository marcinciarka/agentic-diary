// Thin client for the diary server's JSON API. Same origin only.

import { fileUrl } from './paths.js';

export class ApiError extends Error {
  constructor(message, status, body) {
    super(message);
    this.status = status;
    this.body = body || {};
  }
}

let unauthorizedHandler = () => {};

export function onUnauthorized(fn) {
  unauthorizedHandler = fn;
}

async function request(method, url, opts = {}) {
  const headers = { ...(opts.headers || {}) };
  let body = opts.body;
  if (method !== 'GET' && method !== 'HEAD') headers['X-Diary-Request'] = '1';
  if (opts.json !== undefined) {
    headers['Content-Type'] = 'application/json';
    body = JSON.stringify(opts.json);
  }
  let res;
  try {
    res = await fetch(url, { method, headers, body, credentials: 'same-origin', cache: 'no-store', signal: opts.signal });
  } catch (e) {
    if (e && e.name === 'AbortError') throw e;
    throw new ApiError('Cannot reach the diary server. Is `diary serve` still running?', 0);
  }
  if (res.status === 401 && !opts.allow401) {
    unauthorizedHandler();
    throw new ApiError('Your session has ended. Unlock the diary again.', 401);
  }
  if (!res.ok) {
    let data = {};
    try { data = await res.json(); } catch { /* not JSON */ }
    throw new ApiError(data.error || `Request failed (${res.status})`, res.status, data);
  }
  if (opts.raw) return res;
  return res.json();
}

export const api = {
  session: () => request('GET', '/api/session', { allow401: true }),
  unlock: (key) => request('POST', '/api/unlock', { json: { key }, allow401: true }),
  lock: () => request('POST', '/api/lock', { allow401: true }),
  tree: () => request('GET', '/api/tree'),
  today: () => request('GET', '/api/today'),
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
