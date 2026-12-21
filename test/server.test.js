import { test, describe, after } from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import net from 'node:net';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { createApp, startServer, isLoopback } from '../src/server.js';
import { Vault, VaultError } from '../src/vault.js';
import { generateKey } from '../src/crypto.js';
import { initVault, tmpDir, ROOT } from './helpers.js';

const apps = [];
after(() => {
  for (const a of apps) {
    a.server.closeAllConnections?.();
    a.server.close();
  }
});

async function freePort() {
  const s = net.createServer();
  await new Promise((r) => s.listen(0, '127.0.0.1', r));
  const { port } = s.address();
  await new Promise((r) => s.close(r));
  return port;
}

/** Start a server. withKey=false starts it "locked" (like `diary serve` without DIARY_KEY). */
async function start({ withKey = true, host = '127.0.0.1' } = {}) {
  const ctx = initVault();
  const port = await freePort();
  const app = createApp({ vaultDir: ctx.dir, keyString: withKey ? ctx.key : undefined, port, host, log: () => {} });
  await new Promise((r) => app.server.listen(port, '127.0.0.1', r));
  apps.push(app);
  const s = { ...ctx, app, port, state: app.state };
  s.req = (method, p, opts = {}) => request(s, method, p, opts);
  return s;
}

function request(s, method, p, { headers = {}, body, cookie, host, mutating } = {}) {
  const isMut = mutating ?? !['GET', 'HEAD'].includes(method);
  const h = { ...(isMut ? { 'X-Diary-Request': '1' } : {}), ...headers };
  if (cookie) h.Authorization = cookie;
  if (host !== undefined) h.Host = host;
  return new Promise((resolve, reject) => {
    const req = http.request({ host: '127.0.0.1', port: s.port, method, path: p, headers: h }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const buf = Buffer.concat(chunks);
        resolve({
          status: res.statusCode,
          headers: res.headers,
          body: buf,
          text: buf.toString('utf8'),
          json: () => JSON.parse(buf.toString('utf8')),
          cookie: (res.headers['set-cookie'] || [])[0],
        });
      });
    });
    req.on('error', reject);
    if (body !== undefined) req.write(body);
    req.end();
  });
}

const JSON_H = { 'Content-Type': 'application/json' };
const jbody = (o) => JSON.stringify(o);
const q = (o) => new URLSearchParams(o).toString();

/** Create a session by unlocking with the key; returns the Authorization header value. */
async function unlock(s, key = s.key) {
  const r = await s.req('POST', '/api/unlock', { headers: JSON_H, body: jbody({ key }) });
  assert.equal(r.status, 200, r.text);
  return `Bearer ${r.json().session}`;
}
const login = unlock;

const put = (s, cookie, p, body, headers = {}) =>
  s.req('PUT', `/api/file?${q({ path: p })}`, { cookie, body, headers });
const get = (s, cookie, p) => s.req('GET', `/api/file?${q({ path: p })}`, { cookie });

describe('authentication (bearer sessions, no cookies)', () => {
  test('API without a session is 401; /api/session reports unauthenticated', async () => {
    const s = await start();
    for (const [m, p] of [['GET', '/api/tree'], ['GET', '/api/today'], ['GET', '/api/search?q=x'], ['GET', '/api/file?path=a'],
      ['PUT', '/api/file?path=a'], ['DELETE', '/api/file?path=a'], ['POST', '/api/folder'], ['DELETE', '/api/folder?path=a'],
      ['POST', '/api/move'], ['POST', '/api/lock']]) {
      const r = await s.req(m, p, { headers: JSON_H, body: m === 'POST' || m === 'PUT' ? '{}' : undefined });
      assert.equal(r.status, 401, `${m} ${p}`);
      assert.ok(r.json().error);
    }
    const sess = await s.req('GET', '/api/session');
    assert.equal(sess.status, 200);
    assert.deepEqual(sess.json(), { authenticated: false, unlocked: false });
  });

  test('garbage, malformed or unknown Authorization headers are not sessions', async () => {
    const s = await start();
    for (const a of ['Bearer nope', 'Bearer ', 'Bearer', 'Basic ' + 'A'.repeat(43), 'bearer ' + 'A'.repeat(43), 'Bearer ' + 'A'.repeat(43),
      'Bearer ' + 'A'.repeat(43) + ' x', 'Bearer ' + 'A'.repeat(200), 'Bearer a b', '']) {
      const r = await s.req('GET', '/api/tree', { headers: { Authorization: a } });
      assert.equal(r.status, 401, JSON.stringify(a));
    }
  });

  test('cookies are NOT a session mechanism and are never set', async () => {
    const s = await start();
    const auth = await login(s);
    const sid = auth.slice('Bearer '.length);
    for (const c of [`diary_sid=${sid}`, `session=${sid}`, sid]) {
      assert.equal((await s.req('GET', '/api/tree', { headers: { Cookie: c } })).status, 401, c);
    }
    const urls = [['GET', '/'], ['GET', '/api/session'], ['GET', '/api/tree'], ['POST', '/api/unlock']];
    for (const [m, p] of urls) {
      const r = await s.req(m, p, { cookie: auth, headers: JSON_H, body: m === 'POST' ? jbody({ key: s.key }) : undefined });
      assert.equal(r.headers['set-cookie'], undefined, `${m} ${p}`);
    }
    const a = await s.req('GET', `/auth?token=${s.state.startToken}`);
    assert.equal(a.headers['set-cookie'], undefined);
  });

  test('/auth: wrong or missing token is 403, sets nothing, and does not burn the real token', async () => {
    const s = await start();
    for (const p of ['/auth', '/auth?token=', '/auth?token=wrong', `/auth?token=${s.state.startToken}x`, `/auth?token=${s.state.startToken.slice(1)}`]) {
      const r = await s.req('GET', p);
      assert.equal(r.status, 403, p);
      assert.equal(r.headers.location, undefined);
      assert.equal(r.headers['set-cookie'], undefined);
    }
    assert.equal((await s.req('GET', `/auth?token=${s.state.startToken}`)).status, 303);
  });

  test('/auth: correct token -> 303 to /#session=<token>, single use', async () => {
    const s = await start();
    const tok = s.state.startToken;
    const r = await s.req('GET', `/auth?token=${tok}`);
    assert.equal(r.status, 303);
    assert.match(r.headers.location, /^\/#session=[A-Za-z0-9_-]{43}$/);
    const session = r.headers.location.split('=')[1];
    assert.notEqual(session, tok, 'the session is not the start token');
    assert.equal(r.headers['set-cookie'], undefined);
    const auth = `Bearer ${session}`;
    assert.deepEqual((await s.req('GET', '/api/session', { cookie: auth })).json(), { authenticated: true, unlocked: true });
    assert.equal((await s.req('GET', '/api/tree', { cookie: auth })).status, 200);
    // the link is dead now
    const again = await s.req('GET', `/auth?token=${tok}`);
    assert.equal(again.status, 403);
    assert.equal(again.headers.location, undefined);
    assert.equal(s.state.startToken, null);
    // the first session keeps working
    assert.equal((await s.req('GET', '/api/tree', { cookie: auth })).status, 200);
  });

  test('/auth: the start link expires after 10 minutes', async () => {
    const s = await start();
    const tok = s.state.startToken;
    const left = s.state.startTokenExpires - Date.now();
    assert.ok(left > 9 * 60 * 1000 && left <= 10 * 60 * 1000, `ttl ${left}`);
    s.state.startTokenExpires = Date.now() - 1;
    const r = await s.req('GET', `/auth?token=${tok}`);
    assert.equal(r.status, 403);
    assert.equal(s.state.sessions.size, 0);
  });

  test('a session in the URL fragment form is accepted only as an Authorization header, not in the query', async () => {
    const s = await start();
    const auth = await login(s);
    const sid = auth.slice(7);
    assert.equal((await s.req('GET', `/api/tree?session=${sid}`)).status, 401);
    assert.equal((await s.req('GET', `/api/tree?token=${sid}`)).status, 401);
    assert.equal((await s.req('GET', '/api/tree', { headers: { 'X-Session': sid } })).status, 401);
  });

  test('every unlock creates a fresh, unpredictable session', async () => {
    const s = await start();
    const a = await login(s);
    const b = await login(s);
    assert.notEqual(a, b);
    assert.match(a, /^Bearer [A-Za-z0-9_-]{43}$/);
    assert.equal(s.state.sessions.size, 2);
  });

  test('session expiry (12 h, sliding)', async () => {
    const s = await start();
    const auth = await login(s);
    const sid = auth.slice(7);
    s.state.sessions.set(sid, Date.now() - 1);
    assert.equal((await s.req('GET', '/api/tree', { cookie: auth })).status, 401);
    assert.equal(s.state.sessions.has(sid), false);
    const auth2 = await login(s);
    const sid2 = auth2.slice(7);
    s.state.sessions.set(sid2, Date.now() + 1000);
    assert.equal((await s.req('GET', '/api/tree', { cookie: auth2 })).status, 200);
    assert.ok(s.state.sessions.get(sid2) > Date.now() + 11 * 3600 * 1000, 'expiry slides forward');
  });

  test('startUrl contains the token and the port', async () => {
    const s = await start();
    const u = new URL(s.app.startUrl());
    assert.equal(u.hostname, '127.0.0.1');
    assert.equal(Number(u.port), s.port);
    assert.equal(u.pathname, '/auth');
    assert.equal(u.searchParams.get('token'), s.state.startToken);
    assert.match(s.state.startToken, /^[A-Za-z0-9_-]{43}$/);
  });
});

describe('isLoopback', () => {
  test('loopback names and addresses', () => {
    for (const h of ['localhost', '127.0.0.1', '127.1.2.3', '127.255.255.255', '::1']) assert.equal(isLoopback(h), true, h);
  });
  test('everything else, including look-alike host names', () => {
    for (const h of ['127.evil.com', '127.0.0.1.evil.com', '0.0.0.0', '::', '192.168.1.1', '10.0.0.1', 'example.com', '', 'LOCALHOST.evil.com',
      '128.0.0.1', '127.0.0', '::ffff:7f00:1x', '1::1', 'localhost.']) {
      assert.equal(isLoopback(h), false, JSON.stringify(h));
    }
  });
});

describe('request guards', () => {
  test('Host header allow-list (DNS rebinding) -> 421', async () => {
    const s = await start();
    for (const host of ['evil.example.com', `evil.example.com:${s.port}`, `127.0.0.1:${s.port + 1}`, '127.0.0.1', 'localhost', `0.0.0.0:${s.port}`, `127.0.0.1.evil.com:${s.port}`]) {
      for (const p of ['/', '/api/session', `/auth?token=${s.state.startToken}`]) {
        const r = await s.req('GET', p, { host });
        assert.equal(r.status, 421, `${host} ${p}`);
        assert.equal(r.cookie, undefined);
      }
    }
    for (const host of [`127.0.0.1:${s.port}`, `localhost:${s.port}`, `LOCALHOST:${s.port}`, `[::1]:${s.port}`]) {
      assert.equal((await s.req('GET', '/api/session', { host })).status, 200, host);
    }
  });

  test('DIARY_ALLOWED_HOSTS and non-loopback bind host extend the allow-list', async () => {
    const ctx = initVault();
    const port = await freePort();
    process.env.DIARY_ALLOWED_HOSTS = 'diary.example.org:443, other.example.org';
    let app;
    try {
      app = createApp({ vaultDir: ctx.dir, keyString: ctx.key, port, host: '192.0.2.7', log: () => {} });
    } finally {
      delete process.env.DIARY_ALLOWED_HOSTS;
    }
    await new Promise((r) => app.server.listen(port, '127.0.0.1', r));
    apps.push(app);
    const s = { port, state: app.state };
    for (const host of ['diary.example.org:443', 'other.example.org', `192.0.2.7:${port}`]) {
      assert.equal((await request(s, 'GET', '/api/session', { host })).status, 200, host);
    }
    assert.equal((await request(s, 'GET', '/api/session', { host: 'nope.example.org' })).status, 421);
  });

  test('mutating requests need X-Diary-Request: 1', async () => {
    const s = await start();
    const cookie = await login(s);
    const cases = [
      ['PUT', '/api/file?path=a.md', 'x'], ['DELETE', '/api/file?path=a.md'], ['POST', '/api/folder', '{"path":"x"}'],
      ['DELETE', '/api/folder?path=x'], ['POST', '/api/move', '{"from":"a","to":"b"}'], ['POST', '/api/lock', '{}'],
      ['POST', '/api/unlock', '{"key":"x"}'], ['POST', '/', ''], ['PATCH', '/api/file', ''],
    ];
    for (const [m, p, b] of cases) {
      for (const h of [{}, { 'X-Diary-Request': '0' }, { 'X-Diary-Request': 'true' }, { 'X-Diary-Request': '' }]) {
        const r = await s.req(m, p, { cookie, body: b, mutating: false, headers: { ...JSON_H, ...h } });
        assert.equal(r.status, 403, `${m} ${p} ${JSON.stringify(h)}`);
      }
    }
    assert.equal(s.vault.stat('a.md'), null);
    // nothing was changed
    assert.equal(s.vault.stat('x'), null);
  });

  test('foreign / null Origin on mutating requests -> 403, same origin OK', async () => {
    const s = await start();
    const cookie = await login(s);
    for (const origin of ['http://evil.example.com', 'null', `https://127.0.0.1:${s.port}`, `http://localhost:${s.port}`, `http://127.0.0.1:${s.port + 1}`, 'http://127.0.0.1']) {
      const r = await put(s, cookie, 'o.md', 'x', { Origin: origin });
      assert.equal(r.status, 403, origin);
    }
    assert.equal(s.vault.stat('o.md'), null);
    const ok = await put(s, cookie, 'o.md', 'x', { Origin: `http://127.0.0.1:${s.port}` });
    assert.equal(ok.status, 200, ok.text);
    // Origin is not required
    assert.equal((await put(s, cookie, 'o2.md', 'x')).status, 200);
  });

  test('Sec-Fetch-Site other than same-origin -> 403', async () => {
    const s = await start();
    const cookie = await login(s);
    for (const site of ['cross-site', 'same-site', 'none']) {
      const r = await put(s, cookie, 'f.md', 'x', { 'Sec-Fetch-Site': site });
      assert.equal(r.status, 403, site);
    }
    assert.equal(s.vault.stat('f.md'), null);
    assert.equal((await put(s, cookie, 'f.md', 'x', { 'Sec-Fetch-Site': 'same-origin' })).status, 200);
  });

  test('guards also protect unlock', async () => {
    const s = await start({ withKey: false });
    for (const h of [{ Origin: 'http://evil.example.com' }, { 'Sec-Fetch-Site': 'cross-site' }]) {
      const r = await s.req('POST', '/api/unlock', { headers: { ...JSON_H, ...h }, body: jbody({ key: s.key }) });
      assert.equal(r.status, 403);
    }
    assert.equal(s.state.vault, null);
  });

  test('GET with cross-site headers is not blocked by the CSRF checks (read-only)', async () => {
    const s = await start();
    const cookie = await login(s);
    const r = await s.req('GET', '/api/tree', { cookie, headers: { Origin: 'http://evil.example.com', 'Sec-Fetch-Site': 'cross-site' } });
    assert.equal(r.status, 200, 'cookies are SameSite=Strict, so browsers never send them cross-site');
  });

  test('security headers on API responses', async () => {
    const s = await start();
    const cookie = await login(s);
    const r = await s.req('GET', '/api/tree', { cookie });
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(r.headers['x-frame-options'], 'DENY');
    assert.equal(r.headers['referrer-policy'], 'no-referrer');
    assert.equal(r.headers['content-security-policy'], "default-src 'none'");
    assert.equal(r.headers['cross-origin-resource-policy'], 'same-origin');
    assert.match(r.headers['content-type'], /^application\/json/);
    const e = await s.req('GET', '/api/tree');
    assert.equal(e.headers['cache-control'], 'no-store');
  });

  test('JSON bodies: wrong content type 415, invalid JSON 400', async () => {
    const s = await start();
    const cookie = await login(s);
    let r = await s.req('POST', '/api/folder', { cookie, headers: { 'Content-Type': 'text/plain' }, body: '{"path":"x"}' });
    assert.equal(r.status, 415);
    r = await s.req('POST', '/api/folder', { cookie, headers: JSON_H, body: '{nope' });
    assert.equal(r.status, 400);
    r = await s.req('POST', '/api/folder', { cookie, headers: JSON_H, body: '"string"' });
    assert.equal(r.status, 400);
    r = await s.req('POST', '/api/folder', { cookie, headers: JSON_H, body: 'null' });
    assert.equal(r.status, 400);
  });
});

describe('unlock / lock', () => {
  const unlockReq = (s, key) => s.req('POST', '/api/unlock', { headers: JSON_H, body: jbody({ key }) });

  test('server started WITH a key: unlock needs the same key; right key -> {ok, session}', async () => {
    const s = await start();
    const bad = await unlockReq(s, generateKey());
    assert.equal(bad.status, 401);
    assert.equal(bad.json().session, undefined);
    assert.match(bad.json().error, /Wrong diary key/);
    for (const key of ['', 'garbage', 123, null, undefined]) {
      const r = await unlockReq(s, key);
      assert.equal(r.status, 401, String(key));
      assert.equal(r.json().session, undefined);
    }
    assert.equal(s.state.sessions.size, 0);
    const ok = await unlockReq(s, s.key);
    assert.equal(ok.status, 200);
    const j = ok.json();
    assert.equal(j.ok, true);
    assert.match(j.session, /^[A-Za-z0-9_-]{43}$/);
    assert.equal(ok.headers['set-cookie'], undefined);
    const auth = `Bearer ${j.session}`;
    assert.equal((await s.req('GET', '/api/tree', { cookie: auth })).status, 200);
    assert.equal((await unlockReq(s, ` ${s.key}\n`)).status, 200, 'whitespace around the key is tolerated');
  });

  test('server started WITHOUT a key stays locked until the right key is submitted', async () => {
    const s = await start({ withKey: false });
    assert.equal(s.state.vault, null);
    // the start link gives a session, but the vault is locked
    const r = await s.req('GET', `/auth?token=${s.state.startToken}`);
    assert.equal(r.status, 303);
    const auth = `Bearer ${r.headers.location.split('=')[1]}`;
    assert.deepEqual((await s.req('GET', '/api/session', { cookie: auth })).json(), { authenticated: true, unlocked: false });
    const locked = await s.req('GET', '/api/tree', { cookie: auth });
    assert.equal(locked.status, 401);
    assert.equal(locked.json().locked, true);
    assert.equal((await s.req('GET', '/api/tree')).status, 401);
    const bad = await unlockReq(s, generateKey());
    assert.equal(bad.status, 401);
    assert.equal(s.state.vault, null, 'wrong key must not unlock');
    assert.equal((await s.req('GET', '/api/tree', { cookie: auth })).status, 401);
    const ck = await unlock(s);
    assert.ok(s.state.vault);
    assert.equal((await s.req('GET', '/api/tree', { cookie: ck })).status, 200);
    assert.equal((await s.req('GET', '/api/tree', { cookie: auth })).status, 200, 'other session sees the unlocked vault');
  });

  test('lock ends ALL sessions, burns the start link, and forgets a typed-in key', async () => {
    const s = await start({ withKey: false });
    const c1 = await unlock(s);
    const c2 = await unlock(s);
    const keyBuf = s.state.vault.key;
    const r = await s.req('POST', '/api/lock', { cookie: c1 });
    assert.equal(r.status, 200);
    assert.equal(r.headers['set-cookie'], undefined);
    assert.equal(s.state.vault, null, 'key forgotten even though another session existed');
    assert.ok(keyBuf.every((b) => b === 0), 'key material wiped');
    assert.equal(s.state.sessions.size, 0);
    assert.equal(s.state.startToken, null);
    for (const c of [c1, c2]) assert.equal((await s.req('GET', '/api/tree', { cookie: c })).status, 401);
    assert.deepEqual((await s.req('GET', '/api/session', { cookie: c2 })).json(), { authenticated: false, unlocked: false });
    // old start link is dead
    assert.equal((await s.req('GET', '/auth?token=')).status, 403);
    // unlocking again works
    const c3 = await unlock(s);
    assert.equal((await s.req('GET', '/api/tree', { cookie: c3 })).status, 200);
  });

  test('lock with an env key ends all sessions but the server keeps its key', async () => {
    const s = await start();
    const c1 = await login(s);
    const c2 = await login(s);
    assert.equal((await s.req('POST', '/api/lock', { cookie: c1 })).status, 200);
    assert.ok(s.state.vault);
    assert.equal(s.state.sessions.size, 0);
    assert.equal(s.state.startToken, null);
    for (const c of [c1, c2]) assert.equal((await s.req('GET', '/api/tree', { cookie: c })).status, 401);
    // the start link no longer works; unlocking with the key is the way back in
    assert.equal(s.state.startToken, null);
    assert.equal((await s.req('GET', '/api/tree', { cookie: await login(s) })).status, 200);
  });

  test('createApp validation', () => {
    const ctx = initVault();
    assert.throws(() => createApp({ vaultDir: ctx.dir, keyString: generateKey(), log() {} }), (e) => e instanceof VaultError && e.code === 'badkey');
    assert.throws(() => createApp({ vaultDir: path.join(tmpDir(), 'nope'), log() {} }), (e) => e instanceof VaultError && e.code === 'novault');
    assert.throws(() => createApp({ vaultDir: path.join(tmpDir(), 'nope'), keyString: ctx.key, log() {} }), (e) => e.code === 'novault');
    assert.doesNotThrow(() => createApp({ vaultDir: ctx.dir, log() {} }));
  });

  test('startServer refuses non-loopback hosts (including look-alikes) without allowRemote', async () => {
    const ctx = initVault();
    for (const host of ['0.0.0.0', '127.evil.com', '192.168.0.5', '::']) {
      await assert.rejects(
        startServer({ vaultDir: ctx.dir, keyString: ctx.key, port: await freePort(), host }),
        (e) => e instanceof VaultError && /Refusing to listen/.test(e.message),
        host,
      );
    }
  });
});

describe('API', () => {
  test('tree: public fields only, plus a config subset', async () => {
    const s = await start();
    const cookie = await login(s);
    await put(s, cookie, 'a/b.md', 'hello');
    const r = await s.req('GET', '/api/tree', { cookie });
    assert.equal(r.status, 200);
    const j = r.json();
    const e = j.entries.find((x) => x.path === 'a/b.md');
    assert.deepEqual(Object.keys(e).sort(), ['created', 'kind', 'mime', 'path', 'rev', 'size', 'updated']);
    assert.equal(e.size, 5);
    assert.ok(j.entries.some((x) => x.path === 'a' && x.kind === 'folder'));
    const allowed = ['contextPinned', 'dailyPath', 'folders', 'locale', 'timezone', 'transcriptGlob'];
    assert.ok(Object.keys(j.config).every((k) => allowed.includes(k)), Object.keys(j.config).join());
    assert.ok(!r.text.includes('"blob"') && !r.text.includes('"id"'), 'internal ids are not exposed');
  });

  test('activity: history newest first, signed in only, times checked', async () => {
    const s = await start();
    assert.equal((await s.req('GET', '/api/activity')).status, 401);
    const cookie = await login(s);
    await put(s, cookie, 'a/b.md', 'one');
    await put(s, cookie, 'a/b.md', 'two');
    const r = await s.req('GET', '/api/activity?limit=50', { cookie });
    assert.equal(r.status, 200);
    const j = r.json();
    const mine = j.events.filter((e) => e.path === 'a/b.md').map((e) => e.type);
    assert.deepEqual(mine, ['edited', 'added']);
    assert.ok(!r.text.includes('"blob"') && !r.text.includes('"rev"'), 'internal ids are not exposed');
    assert.equal((await s.req('GET', '/api/activity?before=nonsense', { cookie })).status, 400);
    const older = (await s.req('GET', '/api/activity?before=2000-01-01T00:00:00Z', { cookie })).json();
    assert.deepEqual(older.events, []);
  });

  test('today', async () => {
    const s = await start();
    const cookie = await login(s);
    let j = (await s.req('GET', '/api/today', { cookie })).json();
    assert.match(j.path, /^journal\/\d{4}\/\d{2}\/\d{4}-\d{2}-\d{2}\.md$/);
    assert.match(j.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.equal(j.exists, false);
    assert.ok(j.heading);
    await put(s, cookie, j.path, '# today');
    j = (await s.req('GET', '/api/today', { cookie })).json();
    assert.equal(j.exists, true);
  });

  test('file PUT / GET roundtrip with headers; text is served as text/plain with sandbox CSP', async () => {
    const s = await start();
    const cookie = await login(s);
    const body = '# Héllo\n<script>alert(1)</script>\n';
    const w = await put(s, cookie, 'notes/hello.md', body);
    assert.equal(w.status, 200, w.text);
    const entry = w.json().entry;
    assert.equal(entry.path, 'notes/hello.md');
    assert.equal(entry.size, Buffer.byteLength(body));
    assert.deepEqual(Object.keys(entry).sort(), ['created', 'kind', 'mime', 'path', 'rev', 'size', 'updated']);
    const r = await get(s, cookie, 'notes/hello.md');
    assert.equal(r.status, 200);
    assert.equal(r.text, body);
    assert.equal(r.headers['content-type'], 'text/plain; charset=utf-8');
    assert.match(r.headers['content-security-policy'], /^sandbox;/);
    assert.match(r.headers['content-security-policy'], /default-src 'none'/);
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.headers['x-diary-rev'], entry.rev);
    assert.equal(r.headers['cache-control'], 'no-store');
    assert.equal(r.headers['content-disposition'], undefined);
    assert.equal(r.headers['content-length'], String(Buffer.byteLength(body)));
  });

  test('HEAD /api/file has headers but no body', async () => {
    const s = await start();
    const cookie = await login(s);
    await put(s, cookie, 'h.md', 'hello');
    const r = await s.req('HEAD', `/api/file?${q({ path: 'h.md' })}`, { cookie });
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-length'], '5');
    assert.equal(r.body.length, 0);
    assert.ok(r.headers['x-diary-rev']);
  });

  test('HTML, JSON, CSV, JS-looking text files are all served as inert text/plain', async () => {
    const s = await start();
    const cookie = await login(s);
    for (const [name, type] of [['page.html', 'text/plain'], ['data.json', 'text/plain'], ['t.csv', 'text/plain'], ['x.txt', 'text/plain'], ['y.yaml', 'text/plain']]) {
      await put(s, cookie, name, '<script>alert(1)</script>');
      const r = await get(s, cookie, name);
      assert.match(r.headers['content-type'], new RegExp(`^${type}`), name);
      assert.match(r.headers['content-security-policy'], /sandbox/, name);
    }
  });

  test('SVG (scriptable) is served only as a sandboxed octet-stream download', async () => {
    const s = await start();
    const cookie = await login(s);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>';
    await put(s, cookie, 'pics/a.svg', svg);
    const r = await get(s, cookie, 'pics/a.svg');
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'application/octet-stream');
    assert.match(r.headers['content-disposition'], /^attachment;/);
    assert.match(r.headers['content-security-policy'], /^sandbox;/);
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.text, svg);
  });

  test('images/audio/video render inline; everything else is a download as octet-stream', async () => {
    const s = await start();
    const cookie = await login(s);
    const bin = crypto.randomBytes(300);
    for (const [name, type] of [['a.png', 'image/png'], ['a.jpg', 'image/jpeg'], ['a.webp', 'image/webp'], ['a.mp3', 'audio/mpeg'], ['a.mp4', 'video/mp4']]) {
      await put(s, cookie, name, bin);
      const r = await get(s, cookie, name);
      assert.equal(r.headers['content-type'], type, name);
      assert.equal(r.headers['content-disposition'], undefined, name);
      assert.ok(r.body.equals(bin));
      assert.match(r.headers['content-security-policy'], /^sandbox;/);
    }
    for (const name of ['a.bin', 'a.pdf', 'a.heic', 'a.unknownext', 'noext', 'a.js', 'a.exe', 'a.docx']) {
      await put(s, cookie, name, bin);
      const r = await get(s, cookie, name);
      assert.equal(r.headers['content-type'], 'application/octet-stream', name);
      assert.match(r.headers['content-disposition'], /^attachment; filename="/, name);
      assert.equal(r.headers['x-content-type-options'], 'nosniff');
      assert.ok(r.body.equals(bin));
    }
  });

  test('attachment file names are sanitised', async () => {
    const s = await start();
    const cookie = await login(s);
    await put(s, cookie, "dir/Café 'x'; y.bin", 'x');
    const r = await get(s, cookie, "dir/Café 'x'; y.bin");
    const cd = r.headers['content-disposition'];
    assert.match(cd, /^attachment; filename="[\w.\- ]+"$/);
    assert.ok(!cd.includes('dir/'));
    assert.ok(!/[^\x20-\x7e]/.test(cd));
  });

  test('bidi / invisible / reserved names are rejected with 400', async () => {
    const s = await start();
    const cookie = await login(s);
    for (const p of ['a\u202eb.md', 'a\u200bb.md', 'nul.txt', 'dir/CON', 'x'.repeat(1025)]) {
      assert.equal((await put(s, cookie, p, 'x')).status, 400, JSON.stringify(p));
    }
  });

  test('binary roundtrip of a 5 MB upload', async () => {
    const s = await start();
    const cookie = await login(s);
    const big = crypto.randomBytes(5 * 1024 * 1024);
    const w = await put(s, cookie, 'photos/big.jpg', big);
    assert.equal(w.status, 200, w.text);
    const r = await get(s, cookie, 'photos/big.jpg');
    assert.ok(r.body.equals(big));
  });

  test('GET missing file 404, GET folder 400, errors are JSON', async () => {
    const s = await start();
    const cookie = await login(s);
    await put(s, cookie, 'd/a.md', 'x');
    let r = await get(s, cookie, 'nope.md');
    assert.equal(r.status, 404);
    assert.match(r.headers['content-type'], /json/);
    assert.ok(r.json().error);
    r = await get(s, cookie, 'd');
    assert.equal(r.status, 400);
    r = await s.req('GET', '/api/file', { cookie });
    assert.equal(r.status, 400, 'missing path param');
  });

  test('PUT: baseRev conflict -> 409 with conflict:true; create-only -> 409; overwrite changes rev', async () => {
    const s = await start();
    const cookie = await login(s);
    const first = (await put(s, cookie, 'c.md', 'one', { 'X-Diary-Create-Only': '1' })).json().entry;
    const dup = await put(s, cookie, 'c.md', 'dup', { 'X-Diary-Create-Only': '1' });
    assert.equal(dup.status, 409);
    assert.equal(dup.json().conflict, undefined);
    assert.match(dup.json().error, /already exists/);
    const second = await put(s, cookie, 'c.md', 'two', { 'X-Diary-Base-Rev': first.rev });
    assert.equal(second.status, 200);
    assert.notEqual(second.json().entry.rev, first.rev);
    assert.equal(second.json().entry.created, first.created);
    const stale = await put(s, cookie, 'c.md', 'three', { 'X-Diary-Base-Rev': first.rev });
    assert.equal(stale.status, 409);
    assert.equal(stale.json().conflict, true);
    assert.equal((await get(s, cookie, 'c.md')).text, 'two');
    // plain PUT overwrites
    assert.equal((await put(s, cookie, 'c.md', 'four')).status, 200);
    assert.equal((await get(s, cookie, 'c.md')).text, 'four');
  });

  test('PUT over a folder / inside a file -> 400', async () => {
    const s = await start();
    const cookie = await login(s);
    await put(s, cookie, 'd/a.md', 'x');
    assert.equal((await put(s, cookie, 'd', 'x')).status, 400);
    assert.equal((await put(s, cookie, 'd/a.md/b.md', 'x')).status, 400);
  });

  test('DELETE file, 404 for missing / wrong kind', async () => {
    const s = await start();
    const cookie = await login(s);
    await put(s, cookie, 'd/a.md', 'x');
    const del = (p) => s.req('DELETE', `/api/file?${q({ path: p })}`, { cookie });
    assert.equal((await del('d')).status, 404, 'folder is not a file');
    assert.equal((await del('nope.md')).status, 404);
    assert.equal((await del('d/a.md')).status, 200);
    assert.equal(s.vault.stat('d/a.md'), null);
    assert.equal((await get(s, cookie, 'd/a.md')).status, 404);
  });

  test('folder POST / DELETE (recursive)', async () => {
    const s = await start();
    const cookie = await login(s);
    let r = await s.req('POST', '/api/folder', { cookie, headers: JSON_H, body: jbody({ path: 'x/y/z' }) });
    assert.equal(r.status, 200);
    assert.equal(r.json().entry.path, 'x/y/z');
    assert.equal(r.json().entry.kind, 'folder');
    await put(s, cookie, 'x/y/f.md', 'inner');
    const del = (p) => s.req('DELETE', `/api/folder?${q({ path: p })}`, { cookie });
    assert.equal((await del('x/y/f.md')).status, 404, 'a file is not a folder');
    assert.equal((await del('nope')).status, 404);
    assert.equal((await del('x')).status, 200, 'deletes non-empty folder recursively');
    assert.equal(s.vault.stat('x'), null);
    assert.equal(s.vault.stat('x/y/f.md'), null);
    r = await s.req('POST', '/api/folder', { cookie, headers: JSON_H, body: jbody({}) });
    assert.equal(r.status, 400, 'missing path');
    await put(s, cookie, 'afile.md', 'x');
    r = await s.req('POST', '/api/folder', { cookie, headers: JSON_H, body: jbody({ path: 'afile.md' }) });
    assert.equal(r.status, 409);
  });

  test('move', async () => {
    const s = await start();
    const cookie = await login(s);
    await put(s, cookie, 'a.md', 'A');
    await put(s, cookie, 'b.md', 'B');
    const mv = (from, to) => s.req('POST', '/api/move', { cookie, headers: JSON_H, body: jbody({ from, to }) });
    assert.equal((await mv('a.md', 'moved/a2.md')).status, 200);
    assert.equal((await get(s, cookie, 'moved/a2.md')).text, 'A');
    assert.equal((await get(s, cookie, 'a.md')).status, 404);
    assert.equal((await mv('nope.md', 'x.md')).status, 404);
    assert.equal((await mv('b.md', 'moved/a2.md')).status, 409, 'destination exists');
    assert.equal((await mv('moved', 'moved/inner')).status, 400, 'folder into itself');
    assert.equal((await mv('', 'x')).status, 400);
    assert.equal((await mv(undefined, undefined)).status, 400);
    assert.equal((await mv('moved', 'renamed')).status, 200);
    assert.equal((await get(s, cookie, 'renamed/a2.md')).text, 'A');
  });

  test('search', async () => {
    const s = await start();
    const cookie = await login(s);
    await put(s, cookie, 'a.md', 'Alpha\nthe NEEDLE is here\n');
    await put(s, cookie, 'b.png', 'needle in binary');
    const r = await s.req('GET', `/api/search?${q({ q: 'needle' })}`, { cookie });
    assert.equal(r.status, 200);
    assert.deepEqual(r.json().results, [{ path: 'a.md', line: 2, snippet: 'the NEEDLE is here' }]);
    assert.deepEqual((await s.req('GET', '/api/search', { cookie })).json().results, []);
    assert.deepEqual((await s.req('GET', '/api/search?q=', { cookie })).json().results, []);
    // regex metacharacters are literal
    assert.deepEqual((await s.req('GET', `/api/search?${q({ q: '.*' })}`, { cookie })).json().results, []);
    // overly long queries are cut, not an error
    assert.equal((await s.req('GET', `/api/search?${q({ q: 'x'.repeat(5000) })}`, { cookie })).status, 200);
  });

  test('unknown API endpoints / wrong methods are 404 JSON', async () => {
    const s = await start();
    const cookie = await login(s);
    for (const [m, p] of [['GET', '/api/nope'], ['POST', '/api/tree'], ['GET', '/api/move'], ['PUT', '/api/folder'], ['GET', '/api/'], ['DELETE', '/api/session']]) {
      const r = await s.req(m, p, { cookie, headers: JSON_H, body: m === 'POST' || m === 'PUT' ? '{}' : undefined });
      assert.equal(r.status, 404, `${m} ${p}`);
      assert.match(r.headers['content-type'], /json/);
    }
  });
});

describe('path traversal through the API', () => {
  const bad = ['../x.md', '..', 'a/../../x.md', '/../x.md', 'a/..', '..\\x.md', 'a\\b.md', 'a\u0000b.md', 'a\nb.md', 'x/y/../../../z', 'a:b', 'a/./../..', '', '/', '.', 'a.', 'a|b'];

  test('PUT/GET/DELETE with bad paths are 400 and never touch the vault', async () => {
    const s = await start();
    const cookie = await login(s);
    const before = s.vault.list().length;
    for (const p of bad) {
      for (const [m, url] of [['PUT', '/api/file'], ['GET', '/api/file'], ['DELETE', '/api/file'], ['DELETE', '/api/folder']]) {
        const r = await s.req(m, `${url}?${q({ path: p })}`, { cookie, body: m === 'PUT' ? 'x' : undefined });
        assert.equal(r.status, 400, `${m} ${url} ${JSON.stringify(p)}`);
        assert.ok(r.json().error);
      }
    }
    assert.equal(s.vault.list().length, before);
    // and nothing was written next to the vault on disk
    assert.deepEqual(fs.readdirSync(s.root), ['vault']);
  });

  test('raw percent-encoded traversal in the query string', async () => {
    const s = await start();
    const cookie = await login(s);
    for (const raw of ['..%2fx', '%2e%2e/x', '%2e%2e%2fx', 'a%2f..%2f..%2fx', '..%5cx', 'a%00b', '%252e%252e/x']) {
      const r = await s.req('PUT', `/api/file?path=${raw}`, { cookie, body: 'x' });
      if (raw === '%252e%252e/x') {
        // double-encoded: decodes once to the literal text "%2e%2e/x" which is a harmless file name
        assert.equal(r.status, 200);
        assert.ok(s.vault.list().some((e) => e.path === '%2e%2e/x'));
      } else {
        assert.equal(r.status, 400, raw);
      }
    }
    assert.deepEqual(fs.readdirSync(s.root), ['vault']);
  });

  test('folder / move with traversal are 400', async () => {
    const s = await start();
    const cookie = await login(s);
    await put(s, cookie, 'a.md', 'x');
    for (const p of bad.filter((x) => x !== '' && x !== '/' && x !== '.')) {
      let r = await s.req('POST', '/api/folder', { cookie, headers: JSON_H, body: jbody({ path: p }) });
      assert.equal(r.status, 400, `folder ${JSON.stringify(p)}`);
      r = await s.req('POST', '/api/move', { cookie, headers: JSON_H, body: jbody({ from: 'a.md', to: p }) });
      assert.equal(r.status, 400, `move to ${JSON.stringify(p)}`);
      r = await s.req('POST', '/api/move', { cookie, headers: JSON_H, body: jbody({ from: p, to: 'b.md' }) });
      assert.equal(r.status, 400, `move from ${JSON.stringify(p)}`);
    }
    assert.ok(s.vault.stat('a.md'));
    assert.deepEqual(fs.readdirSync(s.root), ['vault']);
  });
});

describe('static files', () => {
  const webFiles = fs.existsSync(path.join(ROOT, 'web')) ? fs.readdirSync(path.join(ROOT, 'web')) : [];
  const html = webFiles.find((f) => f === 'index.html') || webFiles.find((f) => f.endsWith('.html'));

  test('traversal attempts are 404 (even when signed in)', async () => {
    const s = await start();
    const cookie = await login(s);
    for (const p of ['/..%2fsrc%2fcrypto.js', '/%2e%2e/package.json', '/..%2fpackage.json', '/%2e%2e%2fpackage.json', '/..%5csrc%5ccrypto.js',
      '/../src/crypto.js', '/src/crypto.js', '/web/../package.json', '/%2e%2e%2f%2e%2e%2fetc%2fpasswd', '/.env', '/.git/config', '/%00', '/index.html%00.js',
      '/vault.json', '/package.json', '/Markdown.js', '/a/b.js', '//src/crypto.js', '/..%2Fsrc%2Fcrypto.js', '/%2E%2E/package.json']) {
      for (const c of [undefined, cookie]) {
        const r = await s.req('GET', p, { cookie: c });
        assert.equal(r.status, 404, p);
        assert.ok(!r.text.includes('createCipheriv'), p);
        assert.ok(!r.text.includes('"agentic-diary"'), p);
      }
    }
  });

  test('unknown extension / directory names are 404', async () => {
    const s = await start();
    for (const p of ['/nothing.js', '/web', '/x.php', '/markdown.txt', '/.hidden.js']) assert.equal((await s.req('GET', p)).status, 404, p);
  });

  test('existing static asset: right type, nosniff, strict app CSP', async (t) => {
    const js = webFiles.find((f) => f.endsWith('.js'));
    if (!js) return t.skip('no web/*.js yet');
    const s = await start();
    const r = await s.req('GET', `/${js}`);
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'text/javascript; charset=utf-8');
    assert.equal(r.headers['x-content-type-options'], 'nosniff');
    assert.equal(r.body.length, fs.statSync(path.join(ROOT, 'web', js)).size);
    const csp = r.headers['content-security-policy'];
    for (const d of ["default-src 'none'", "script-src 'self'", "style-src 'self'", "frame-ancestors 'none'", "base-uri 'none'", "connect-src 'self'"]) {
      assert.ok(csp.includes(d), d);
    }
    assert.ok(!/unsafe-inline|unsafe-eval|https?:|\*/.test(csp), csp);
    const head = await s.req('HEAD', `/${js}`);
    assert.equal(head.status, 200);
    assert.equal(head.body.length, 0);
  });

  test('HTML pages carry the strict CSP', async (t) => {
    if (!html) return t.skip('no web/*.html yet');
    const s = await start();
    for (const p of [`/${html}`, ...(html === 'index.html' ? ['/'] : [])]) {
      const r = await s.req('GET', p);
      assert.equal(r.status, 200, p);
      assert.equal(r.headers['content-type'], 'text/html; charset=utf-8');
      const csp = r.headers['content-security-policy'];
      assert.ok(csp.includes("default-src 'none'") && csp.includes("script-src 'self'") && csp.includes("frame-ancestors 'none'"));
      assert.ok(!/unsafe-inline|unsafe-eval/.test(csp));
      assert.equal(r.headers['x-frame-options'], 'DENY');
      assert.equal(r.headers['x-content-type-options'], 'nosniff');
      assert.ok(!/<script(?![^>]*\bsrc=)[^>]*>/i.test(r.text), 'no inline scripts (they would be blocked by the CSP)');
    }
  });

  test('non-GET on static paths: 405 (with CSRF header) or 403 (without)', async () => {
    const s = await start();
    assert.equal((await s.req('POST', '/', { body: '' })).status, 405);
    assert.equal((await s.req('POST', '/', { body: '', mutating: false })).status, 403);
    assert.equal((await s.req('PUT', '/index.html', { body: '' })).status, 405);
  });

  test('static files are served without a session but the vault never is', async () => {
    const s = await start();
    assert.equal((await s.req('GET', '/api/tree')).status, 401);
    assert.equal((await s.req('GET', '/vault/keycheck')).status, 404);
    assert.equal((await s.req('GET', `/${path.basename(s.dir)}/keycheck`)).status, 404);
  });
});

describe('uploads', () => {
  test('upload limit: a 51 MB streamed body is rejected and nothing is stored', async () => {
    const s = await start();
    const cookie = await login(s);
    const outcome = await new Promise((resolve) => {
      const req = http.request({
        host: '127.0.0.1', port: s.port, method: 'PUT', path: '/api/file?path=huge.bin',
        headers: { Authorization: cookie, 'X-Diary-Request': '1' },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode }));
      });
      req.on('error', (e) => resolve({ error: e.code }));
      const chunk = Buffer.alloc(1024 * 1024, 7);
      let n = 0;
      const write = () => {
        while (n < 51) {
          n++;
          if (!req.write(chunk)) return void req.once('drain', write);
        }
        req.end();
      };
      write();
    });
    // The upload must not succeed, and the server must stay healthy.
    assert.ok(outcome.status === 413 || outcome.error, JSON.stringify(outcome));
    assert.equal(s.vault.stat('huge.bin'), null);
    assert.equal((await s.req('GET', '/api/tree', { cookie })).status, 200);
  });

  test('upload over 50 MB: the client is told 413 (not just a reset connection)', {
  }, async () => {
    const s = await start();
    const cookie = await login(s);
    const outcome = await new Promise((resolve) => {
      const req = http.request({
        host: '127.0.0.1', port: s.port, method: 'PUT', path: '/api/file?path=huge.bin',
        headers: { Authorization: cookie, 'X-Diary-Request': '1' },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode }));
      });
      req.on('error', (e) => resolve({ error: e.code }));
      const chunk = Buffer.alloc(1024 * 1024, 7);
      let n = 0;
      const write = () => {
        while (n < 51) {
          n++;
          if (!req.write(chunk)) return void req.once('drain', write);
        }
        req.end();
      };
      write();
    });
    assert.equal(outcome.status, 413, JSON.stringify(outcome));
  });

  test('upload over 2 × 50 MB: the server stops discarding, stores nothing and stays healthy', { timeout: 60000 }, async () => {
    const s = await start();
    const cookie = await login(s);
    const outcome = await new Promise((resolve) => {
      const req = http.request({
        host: '127.0.0.1', port: s.port, method: 'PUT', path: '/api/file?path=huge.bin',
        headers: { Authorization: cookie, 'X-Diary-Request': '1' },
      }, (res) => {
        res.resume();
        res.on('end', () => resolve({ status: res.statusCode }));
      });
      req.on('error', (e) => resolve({ error: e.code }));
      const chunk = Buffer.alloc(1024 * 1024, 7);
      let n = 0;
      const write = () => {
        while (n < 120) {
          n++;
          if (!req.write(chunk)) return void req.once('drain', write);
        }
        req.end();
      };
      write();
    });
    // The server closes before the client is done, so a reset is allowed here.
    assert.ok(outcome.status === 413 || outcome.error, JSON.stringify(outcome));
    assert.equal(s.vault.stat('huge.bin'), null);
    assert.equal((await s.req('GET', '/api/tree', { cookie })).status, 200);
  });

  test('an upload just below the limit works (50 MB)', { timeout: 60000 }, async () => {
    const s = await start();
    const cookie = await login(s);
    const body = Buffer.alloc(50 * 1024 * 1024, 3);
    const r = await put(s, cookie, 'edge.bin', body);
    assert.equal(r.status, 200, r.text);
    assert.equal(s.vault.stat('edge.bin').size, body.length);
  });
});

describe('server never leaves plaintext on disk', () => {
  test('after API activity only encrypted blobs exist in the vault dir', async () => {
    const s = await start();
    const cookie = await login(s);
    await put(s, cookie, 'SECRET-SERVER-DIR/SECRET-SERVER-FILE.md', 'SECRET-SERVER-BODY');
    await s.req('POST', '/api/move', { cookie, headers: JSON_H, body: jbody({ from: 'SECRET-SERVER-DIR', to: 'SECRET-MOVED-DIR' }) });
    const walk = (d) => fs.readdirSync(d, { withFileTypes: true }).flatMap((e) => (e.isDirectory() ? walk(path.join(d, e.name)) : [path.join(d, e.name)]));
    for (const f of walk(s.root)) {
      assert.ok(!/SECRET/.test(f), f);
      assert.ok(!fs.readFileSync(f, 'latin1').includes('SECRET'), f);
    }
    assert.ok(Vault.open(s.dir, s.key).readText('SECRET-MOVED-DIR/SECRET-SERVER-FILE.md').includes('SECRET-SERVER-BODY'));
  });
});

describe('live updates (/api/events)', () => {
  /** Open the event stream; returns {events, ended, close}. */
  function openStream(s, cookie) {
    return new Promise((resolve, reject) => {
      const events = [];
      let buf = '';
      let ended = false;
      const req = http.get({ host: '127.0.0.1', port: s.port, path: '/api/events', headers: { Authorization: cookie } }, (res) => {
        res.setEncoding('utf8');
        res.on('data', (c) => {
          buf += c;
          for (let i; (i = buf.indexOf('\n\n')) >= 0; buf = buf.slice(i + 2)) {
            const line = buf.slice(0, i).split('\n').find((l) => l.startsWith('data:'));
            if (line) events.push(JSON.parse(line.slice(5)));
          }
        });
        res.on('end', () => { ended = true; });
        resolve({ status: res.statusCode, type: res.headers['content-type'], events, isEnded: () => ended, close: () => req.destroy() });
      });
      req.on('error', reject);
    });
  }

  async function until(fn, ms = 3000) {
    const end = Date.now() + ms;
    while (!fn()) {
      if (Date.now() > end) throw new Error('timed out');
      await new Promise((r) => setTimeout(r, 20));
    }
  }

  test('needs a session; reports writes from another process; ends on lock', async () => {
    const s = await start();
    assert.equal((await s.req('GET', '/api/events')).status, 401);
    const cookie = await login(s);
    const st = await openStream(s, cookie);
    assert.equal(st.status, 200);
    assert.match(st.type, /^text\/event-stream/);
    // Same as the CLI: a separate Vault instance writing to the same directory.
    const other = Vault.open(s.dir, s.key);
    other.writeFile('notes/a.md', Buffer.from('hello'));
    await until(() => st.events.length >= 1);
    assert.deepEqual(st.events[0], { changed: ['notes', 'notes/a.md'], removed: [] });
    other.move('notes/a.md', 'notes/b.md');
    await until(() => st.events.length >= 2);
    assert.deepEqual(st.events[1], { changed: ['notes/b.md'], removed: ['notes/a.md'] });
    assert.equal((await s.req('POST', '/api/lock', { cookie })).status, 200);
    await until(() => st.isEnded());
  });
});

describe('themes', () => {
  test('the built-in cozy theme is served like the app CSS', async () => {
    const s = await start();
    const r = await s.req('GET', '/theme-cozy.css');
    assert.equal(r.status, 200);
    assert.equal(r.headers['content-type'], 'text/css; charset=utf-8');
    assert.match(r.headers['content-security-policy'], /script-src 'self'/);
  });
});
