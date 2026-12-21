// Local web app. Decrypts on this machine and only listens on loopback by
// default. Defence in depth:
//   * access requires a bearer session token (no cookies: browsers share
//     cookies across all ports of 127.0.0.1). It is obtained with the
//     single-use link printed at startup or by entering the diary key, and the
//     UI keeps it in sessionStorage, which is scoped to this exact origin.
//   * Host header allow-list (DNS rebinding), Origin + custom header checks
//     on every mutating request (CSRF)
//   * strict Content-Security-Policy, no third-party resources at all
//   * decrypted files are served with a sandboxing CSP and nosniff

import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { Vault, VaultError, projectRoot } from './vault.js';
import { PathError, normalizePath } from './paths.js';
import { DiaryKeyError, randomToken, safeEqual } from './crypto.js';
import { isText, isSafeInlineImage } from './mime.js';
import { dayInfo } from './dates.js';
import { childEnv } from './git.js';
import { History } from './history.js';
import { transcriptSettings, transcriptGlob } from './transcript.js';

const WEB_DIR = path.join(projectRoot(), 'web');
const SESSION_TTL_MS = 12 * 60 * 60 * 1000;
const MAX_UPLOAD = 50 * 1024 * 1024;
const MAX_JSON = 1024 * 1024;
const START_TOKEN_TTL_MS = 10 * 60 * 1000;

const APP_CSP = [
  "default-src 'none'",
  "script-src 'self'",
  "style-src 'self'",
  "img-src 'self' blob: data:",
  "media-src 'self' blob:",
  "connect-src 'self'",
  "font-src 'self'",
  "manifest-src 'self'",
  "form-action 'self'",
  "frame-ancestors 'none'",
  "base-uri 'none'",
].join('; ');

// Decrypted user files: never allowed to run anything, even if opened directly.
const FILE_CSP = "sandbox; default-src 'none'; img-src 'self' data:; media-src 'self'; style-src 'unsafe-inline'";

const STATIC_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.ico': 'image/x-icon',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json',
};

class HttpError extends Error {
  constructor(status, message, extra = {}, closeConnection = false) {
    super(message);
    this.status = status;
    this.extra = extra;
    this.closeConnection = closeConnection;
  }
}

export function isLoopback(host) {
  if (host === 'localhost') return true;
  if (net.isIPv4(host)) return host.startsWith('127.');
  if (net.isIPv6(host)) return host === '::1';
  return false;
}

function baseHeaders(extra = {}) {
  return {
    'X-Content-Type-Options': 'nosniff',
    'Referrer-Policy': 'no-referrer',
    'X-Frame-Options': 'DENY',
    'Cross-Origin-Opener-Policy': 'same-origin',
    'Cross-Origin-Resource-Policy': 'same-origin',
    'Permissions-Policy': 'camera=(), microphone=(), geolocation=(), interest-cohort=()',
    'Cache-Control': 'no-store',
    'X-DNS-Prefetch-Control': 'off',
    ...extra,
  };
}

function sendJson(res, status, obj, headers = {}) {
  const body = Buffer.from(JSON.stringify(obj));
  res.writeHead(status, baseHeaders({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Content-Security-Policy': "default-src 'none'",
    ...headers,
  }));
  res.end(body);
}

function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    const tooLargeError = () => new HttpError(413, `Upload too large (max ${Math.round(limit / 1024 / 1024)} MB).`, {}, true);
    // Over the limit we keep reading and discard the rest, and answer 413 on
    // 'end'. Closing the socket while the client is still sending makes the
    // kernel send a RST, and the client may never see the 413.
    let tooLarge = Number(req.headers['content-length']) > limit;
    let aborted = false;
    req.on('data', (c) => {
      if (aborted) return;
      size += c.length;
      if (size > limit) tooLarge = true;
      if (tooLarge) {
        chunks.length = 0;
        if (size > 2 * limit) {
          // Cap the discarding: stop reading; the socket is closed once the 413 is sent.
          aborted = true;
          req.pause();
          reject(tooLargeError());
        }
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => (tooLarge ? reject(tooLargeError()) : resolve(Buffer.concat(chunks))));
    req.on('error', reject);
  });
}

async function readJson(req) {
  const ct = req.headers['content-type'] || '';
  if (!/^application\/json\b/.test(ct)) throw new HttpError(415, 'Expected application/json.');
  const buf = await readBody(req, MAX_JSON);
  try {
    const v = JSON.parse(buf.toString('utf8'));
    if (!v || typeof v !== 'object') throw new Error();
    return v;
  } catch {
    throw new HttpError(400, 'Invalid JSON body.');
  }
}


function publicEntry(e) {
  if (!e) return e;
  const { path: p, kind, mime, size, created, updated, rev } = e;
  return { path: p, kind, mime, size, created, updated, rev };
}

function vaultErrorStatus(e) {
  switch (e.code) {
    case 'notfound':
    case 'missing':
      return 404;
    case 'exists':
    case 'conflict':
      return 409;
    default:
      return 400;
  }
}

/**
 * Create (but do not start) the HTTP server. Exposed for tests.
 */
export function createApp({ vaultDir, keyString, port = 4321, host = '127.0.0.1', log = console.log }) {
  const state = {
    vault: null,
    history: null, // activity timeline, built on first request (src/history.js)
    keyFromEnv: false,
    sessions: new Map(), // token -> expiry
    startToken: randomToken(32), // single use, short-lived
    startTokenExpires: Date.now() + START_TOKEN_TTL_MS,
  };
  const purge = setInterval(() => {
    const now = Date.now();
    for (const [t, exp] of state.sessions) if (exp < now) state.sessions.delete(t);
  }, 60 * 1000);
  purge.unref();
  if (keyString) {
    state.vault = Vault.open(vaultDir, keyString); // throws on wrong key
    state.keyFromEnv = true;
  } else if (!Vault.exists(vaultDir)) {
    throw new VaultError(`No vault found at ${vaultDir}. Run "diary init" first.`, 'novault');
  }

  const allowedHosts = new Set([`127.0.0.1:${port}`, `localhost:${port}`, `[::1]:${port}`]);
  if (!isLoopback(host)) allowedHosts.add(`${host}:${port}`);
  if (process.env.DIARY_ALLOWED_HOSTS) {
    for (const h of process.env.DIARY_ALLOWED_HOSTS.split(',')) if (h.trim()) allowedHosts.add(h.trim());
  }

  function newSession() {
    const sid = randomToken(32);
    state.sessions.set(sid, Date.now() + SESSION_TTL_MS);
    return sid;
  }

  function sessionOf(req) {
    const m = /^Bearer ([A-Za-z0-9_-]{20,100})$/.exec(req.headers.authorization || '');
    if (!m) return null;
    const sid = m[1];
    const exp = state.sessions.get(sid);
    if (!exp) return null;
    if (exp < Date.now()) {
      state.sessions.delete(sid);
      return null;
    }
    state.sessions.set(sid, Date.now() + SESSION_TTL_MS); // sliding expiry
    return sid;
  }

  function serveStatic(req, res, name) {
    if (!/^[a-z0-9][a-z0-9._-]*$/.test(name)) throw new HttpError(404, 'Not found.');
    const file = path.join(WEB_DIR, name);
    const type = STATIC_TYPES[path.extname(name)];
    if (!type || !fs.existsSync(file) || !fs.statSync(file).isFile()) throw new HttpError(404, 'Not found.');
    const body = fs.readFileSync(file);
    res.writeHead(200, baseHeaders({ 'Content-Type': type, 'Content-Length': body.length, 'Content-Security-Policy': APP_CSP }));
    res.end(req.method === 'HEAD' ? undefined : body);
  }

  function requireVault() {
    if (!state.vault) throw new HttpError(401, 'Diary is locked.', { locked: true });
    return state.vault;
  }

  function qpath(url, name = 'path', allowRoot = false) {
    const p = url.searchParams.get(name);
    if (p === null) throw new HttpError(400, `Missing "${name}" parameter.`);
    return normalizePath(p, { allowRoot });
  }

  // ------------------------------------------------------------ live updates
  // Every write, move and delete (from this server, the CLI in another process,
  // or a git pull) rewrites a blob in vault/m, so watching that one flat folder
  // is enough. After a short quiet period the tree is compared with the last
  // snapshot (path -> rev) and the changed paths go to every open
  // /api/events stream as Server-Sent Events.
  const live = { streams: new Set(), snapshot: null, watcher: null, timer: null };

  function snapshotOf(v) {
    return new Map(v.list().map((e) => [e.path, e.rev || e.kind]));
  }

  function endStreams() {
    for (const s of live.streams) s.res.end();
    live.streams.clear();
    live.snapshot = null;
  }

  function pushChanges() {
    if (!state.vault || !live.streams.size) return;
    let next;
    try {
      next = snapshotOf(state.vault);
    } catch (e) {
      log(`[diary] live update failed: ${e.message}`);
      return;
    }
    const prev = live.snapshot || new Map();
    live.snapshot = next;
    const changed = [...next.keys()].filter((p) => prev.get(p) !== next.get(p));
    const removed = [...prev.keys()].filter((p) => !next.has(p));
    if (changed.length || removed.length) sendEvent({ changed, removed });
  }

  function sendEvent(data) {
    const msg = data ? `data: ${JSON.stringify(data)}\n\n` : ': ping\n\n';
    for (const s of live.streams) {
      // A stream outlives neither its session (expiry, lock) nor the unlocked vault.
      if (!state.vault || !state.sessions.has(s.sid)) {
        s.res.end();
        live.streams.delete(s);
      } else s.res.write(msg);
    }
  }

  function startWatching() {
    if (live.watcher) return;
    try {
      live.watcher = fs.watch(path.join(vaultDir, 'm'), () => {
        clearTimeout(live.timer);
        live.timer = setTimeout(pushChanges, 150);
      });
      live.watcher.on('error', (e) => log(`[diary] live updates stopped: ${e.message}`));
      live.watcher.unref();
      const ping = setInterval(() => sendEvent(null), 25 * 1000); // keeps proxies/tunnels from closing idle streams
      ping.unref();
      live.watcher.on('close', () => clearInterval(ping));
    } catch (e) {
      log(`[diary] live updates unavailable: ${e.message}`);
    }
  }

  function openEvents(req, res, sid, v) {
    startWatching();
    if (!live.snapshot) live.snapshot = snapshotOf(v);
    res.writeHead(200, baseHeaders({ 'Content-Type': 'text/event-stream; charset=utf-8', 'Content-Security-Policy': "default-src 'none'" }));
    res.write(': connected\n\n');
    const s = { res, sid };
    live.streams.add(s);
    req.on('close', () => {
      live.streams.delete(s);
      if (!live.streams.size) live.snapshot = null; // the next stream starts from a fresh snapshot
    });
  }

  async function api(req, res, url, sid) {
    const route = `${req.method} ${url.pathname}`;

    if (route === 'GET /api/session') {
      return sendJson(res, 200, { authenticated: !!sid, unlocked: !!sid && !!state.vault });
    }

    if (route === 'POST /api/unlock') {
      const { key } = await readJson(req);
      try {
        const v = Vault.open(vaultDir, String(key || ''));
        if (state.vault) {
          // Already unlocked (env key): the submitted key must be the same one.
          const same = safeEqual(v.key.toString('hex'), state.vault.key.toString('hex'));
          v.close();
          if (!same) throw new VaultError('Wrong diary key for this vault.', 'badkey');
        } else state.vault = v;
      } catch (e) {
        if (e instanceof VaultError || e instanceof DiaryKeyError) {
          await new Promise((r) => setTimeout(r, 400)); // slow down guessing; keys are 256-bit anyway
          throw new HttpError(401, e instanceof DiaryKeyError ? e.message : 'Wrong diary key for this vault.');
        }
        throw e;
      }
      return sendJson(res, 200, { ok: true, session: newSession() });
    }

    if (!sid) throw new HttpError(401, 'Not signed in.');

    if (route === 'POST /api/lock') {
      // Lock means locked: end every session, and forget a key typed into the UI.
      state.sessions.clear();
      state.startToken = null;
      endStreams();
      if (!state.keyFromEnv && state.vault) {
        state.vault.close();
        state.vault = null;
      }
      state.history = null; // decrypted paths: forget them with the key
      return sendJson(res, 200, { ok: true });
    }

    const v = requireVault();

    switch (route) {
      case 'GET /api/tree': {
        const cfg = v.config();
        return sendJson(res, 200, {
          entries: v.list().map(publicEntry),
          config: {
            dailyPath: cfg.dailyPath, timezone: cfg.timezone, locale: cfg.locale,
            contextPinned: cfg.contextPinned, folders: cfg.folders,
            transcriptGlob: transcriptGlob(transcriptSettings(cfg).path),
          },
        });
      }
      case 'GET /api/activity': {
        const iso = (name) => {
          const s = url.searchParams.get(name);
          if (s === null) return null;
          const d = new Date(s);
          if (Number.isNaN(d.getTime())) throw new HttpError(400, `Bad "${name}" time.`);
          return d.toISOString();
        };
        const limit = Math.min(1000, Math.max(1, Number(url.searchParams.get('limit')) || 300));
        if (state.history?.vault !== v) state.history = new History(v);
        return sendJson(res, 200, state.history.page({ before: iso('before'), since: iso('since'), limit, today: dayInfo(v.config()).date }));
      }
      case 'GET /api/events':
        return openEvents(req, res, sid, v);
      case 'GET /api/today': {
        const info = dayInfo(v.config());
        return sendJson(res, 200, { path: info.path, exists: !!v.stat(info.path), heading: info.heading, date: info.date });
      }
      case 'GET /api/search': {
        const q = (url.searchParams.get('q') || '').slice(0, 500);
        return sendJson(res, 200, { results: v.search(q, { limit: 200 }) });
      }
      case 'HEAD /api/file':
      case 'GET /api/file': {
        const { meta, data } = v.readFile(qpath(url));
        let type = meta.mime;
        const headers = { 'Content-Security-Policy': FILE_CSP, 'X-Diary-Rev': meta.rev };
        if (isText(type)) type = 'text/plain; charset=utf-8';
        // SVG (scriptable), HTML, PDF and anything unknown are download-only.
        else if (!(isSafeInlineImage(type) || /^(audio|video)\//.test(type))) {
          type = 'application/octet-stream';
          const name = meta.path.split('/').pop().replace(/[^\w.\- ]/g, '_');
          headers['Content-Disposition'] = `attachment; filename="${name}"`;
        }
        res.writeHead(200, baseHeaders({ ...headers, 'Content-Type': type, 'Content-Length': data.length }));
        return res.end(req.method === 'HEAD' ? undefined : data);
      }
      case 'PUT /api/file': {
        const p = qpath(url);
        const body = await readBody(req, MAX_UPLOAD);
        const entry = v.writeFile(p, body, {
          baseRev: req.headers['x-diary-base-rev'] || undefined,
          createOnly: req.headers['x-diary-create-only'] === '1',
        });
        return sendJson(res, 200, { entry: publicEntry(entry) });
      }
      case 'DELETE /api/file': {
        const p = qpath(url);
        const st = v.stat(p);
        if (!st || st.kind !== 'file') throw new HttpError(404, `No such file: ${p}`);
        v.remove(p);
        return sendJson(res, 200, { ok: true });
      }
      case 'POST /api/folder': {
        const { path: p } = await readJson(req);
        return sendJson(res, 200, { entry: publicEntry(v.mkdir(String(p ?? ''))) });
      }
      case 'DELETE /api/folder': {
        const p = qpath(url);
        const st = v.stat(p);
        if (!st || st.kind !== 'folder') throw new HttpError(404, `No such folder: ${p}`);
        v.remove(p, { recursive: true });
        return sendJson(res, 200, { ok: true });
      }
      case 'POST /api/move': {
        const { from, to } = await readJson(req);
        v.move(String(from ?? ''), String(to ?? ''));
        return sendJson(res, 200, { ok: true });
      }
      default:
        throw new HttpError(404, 'Unknown API endpoint.');
    }
  }

  async function handle(req, res) {
    const hostHeader = (req.headers.host || '').toLowerCase();
    if (!allowedHosts.has(hostHeader)) throw new HttpError(421, 'Unexpected Host header.');
    const url = new URL(req.url, `http://${hostHeader}`);
    const mutating = !['GET', 'HEAD'].includes(req.method);

    if (mutating) {
      const origin = req.headers.origin;
      if (origin && origin !== `http://${hostHeader}`) throw new HttpError(403, 'Cross-origin request blocked.');
      const site = req.headers['sec-fetch-site'];
      if (site && site !== 'same-origin') throw new HttpError(403, 'Cross-site request blocked.');
      if (req.headers['x-diary-request'] !== '1') throw new HttpError(403, 'Missing X-Diary-Request header.');
    }

    if (url.pathname === '/auth' && req.method === 'GET') {
      const t = url.searchParams.get('token') || '';
      const valid = state.startToken && Date.now() < state.startTokenExpires && safeEqual(t, state.startToken);
      if (!valid) throw new HttpError(403, 'Invalid or already used link. Restart "diary serve" for a new one, or unlock with your key.');
      state.startToken = null; // single use
      // The UI reads the token from the fragment, stores it in sessionStorage
      // and removes it from the address bar.
      res.writeHead(303, baseHeaders({ Location: `/#session=${newSession()}` }));
      return res.end();
    }

    const sid = sessionOf(req);
    if (url.pathname.startsWith('/api/')) return api(req, res, url, sid);
    if (req.method !== 'GET' && req.method !== 'HEAD') throw new HttpError(405, 'Method not allowed.');
    if (url.pathname === '/') return serveStatic(req, res, 'index.html');
    return serveStatic(req, res, url.pathname.slice(1));
  }

  const server = http.createServer((req, res) => {
    handle(req, res).catch((e) => {
      let status = 500;
      let message = 'Internal error.';
      let extra = {};
      if (e instanceof HttpError) {
        status = e.status;
        message = e.message;
        extra = e.extra;
      } else if (e instanceof VaultError) {
        status = vaultErrorStatus(e);
        message = e.message;
        if (e.code === 'conflict') extra = { conflict: true };
      } else if (e instanceof PathError) {
        status = 400;
        message = e.message;
      } else {
        log(`[diary] error: ${e.stack || e}`);
      }
      if (res.headersSent) return res.destroy();
      if (e instanceof HttpError && e.closeConnection) {
        res.on('finish', () => req.destroy());
        return sendJson(res, status, { error: message, ...extra }, { Connection: 'close' });
      }
      sendJson(res, status, { error: message, ...extra });
    });
  });
  server.requestTimeout = 5 * 60 * 1000;
  server.on('close', () => {
    live.watcher?.close();
    clearTimeout(live.timer);
  });

  return { server, state, startUrl: () => `http://${host.includes(':') ? `[${host}]` : host}:${port}/auth?token=${state.startToken}` };
}

export async function startServer({ vaultDir, keyString, port = 4321, host = '127.0.0.1', allowRemote = false, open = false }) {
  if (!isLoopback(host) && !allowRemote) {
    throw new VaultError(
      `Refusing to listen on ${host}: the diary would be reachable from the network over plain HTTP.\n` +
      'Use an SSH tunnel instead, or pass --allow-remote if you really know what you are doing.',
      'invalid',
    );
  }
  const app = createApp({ vaultDir, keyString, port, host });
  await new Promise((resolve, reject) => {
    app.server.once('error', reject);
    app.server.listen(port, host, resolve);
  });
  const url = app.startUrl();
  console.log(`Diary web app running${keyString ? '' : ' (locked — unlock with your key in the browser)'}.`);
  console.log(`\n  Open: ${url}\n`);
  console.log('This link works once, within 10 minutes; afterwards unlock with your key. Press Ctrl+C to stop.');
  if (!keyString) {
    console.log('\nThe link signs you in, but the diary still needs your key. To skip that, start the server with');
    console.log('DIARY_KEY_FILE set, e.g.  DIARY_KEY_FILE=~/.diary-key ./diary serve');
  }
  if (open) {
    const cmd = process.platform === 'darwin' ? 'open' : process.platform === 'win32' ? 'explorer' : 'xdg-open';
    try {
      spawn(cmd, [url], { detached: true, stdio: 'ignore', env: childEnv() }).on('error', () => {}).unref();
    } catch { /* ignore */ }
  }
  const stop = () => {
    app.state.vault?.close();
    app.server.close();
    process.exit(0);
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
  return app;
}
