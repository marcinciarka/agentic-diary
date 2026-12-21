// Activity history of the vault (what was added, edited, moved, deleted and
// when), derived from git. There is no history in the vault format itself:
// every write stores a new metadata blob under a fresh id and deletes the old
// one, and `diary sync` commits both, so the git log of vault/m holds every
// synced version of every file's metadata. Each version carries its own
// `updated` time, so an edit lands on the day it was made, not the day it
// was synced.
//
//   added    first version of a file (or one whose predecessor is unreadable)
//   edited   a new version at the same path
//   moved    a new version at another path with the same data blob, or the
//            same `created` (a move and an edit between two syncs)
//   deleted  a version removed with no successor; only the commit's date is
//            known (sync commits carry the date, not the time)
//
// Limits: several edits between two syncs show as the last one; blobs under
// a rotated key cannot be read (counted in `skipped`); without git only
// `created` and `updated` of the current files are known.
//
// Nothing decrypted is written to disk in plaintext. The derived history is
// cached per clone in <git dir>/agentic-diary/history, encrypted with the
// vault key, so only new commits are read on the next start.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { encryptBlob, decryptBlob } from './crypto.js';
import { validateMeta } from './vault.js';
import { childEnv, readObjects } from './hook.js';

const CACHE_VERSION = 1;
const ID_RE = /^[0-9a-f]{32}$/;
const READ_CHUNK = 5000; // metadata blobs per git read (~10 MB)

function git(cwd, args) {
  try {
    return execFileSync('git', args, { cwd, encoding: 'utf8', env: childEnv(), maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'ignore'] });
  } catch {
    return null;
  }
}

/** The fields of a file's metadata that history needs; null for folders. */
function version(meta) {
  if (meta.kind !== 'file') return null;
  const { path: p, blob, rev, created, updated, mime } = meta;
  return { path: p, blob, rev, created, updated, mime };
}

/**
 * Pair each added version with the removed version it replaces: same path
 * first (edit), then same data blob (move), then same `created` (move+edit).
 */
function pair(removed, added) {
  const used = new Set();
  const pred = new Map();
  const rules = [(a, r) => a.path === r.path, (a, r) => a.blob === r.blob, (a, r) => a.created === r.created];
  for (const rule of rules) {
    for (const a of added) {
      if (pred.has(a)) continue;
      const r = removed.find((x) => !used.has(x) && rule(a, x));
      if (r) { pred.set(a, r); used.add(r); }
    }
  }
  return { pred, gone: removed.filter((r) => !used.has(r)) };
}

/**
 * Turn one change set (a commit, or the uncommitted changes) into events.
 * `seen` ({has, add}) holds the keys of versions already recorded, so a
 * version that reappears (key rotation, rebased commits, merged branches)
 * adds nothing. `deletedAt` is the ISO time given to deletions.
 */
export function record(seen, events, removed, added, deletedAt) {
  const { pred, gone } = pair(removed, added);
  for (const a of added) {
    const r = pred.get(a);
    const fileKey = 'a' + a.created + '\u0000' + a.path; // "this file existed at this path"
    if (!seen.has(a.rev)) {
      const ev = { path: a.path, time: a.updated, mime: a.mime };
      if (r && r.path !== a.path) events.push({ type: 'moved', from: r.path, ...ev });
      else if (r) events.push({ type: 'edited', ...ev });
      else {
        if (!seen.has(fileKey)) events.push({ type: 'added', path: a.path, time: a.created, mime: a.mime });
        if (a.updated !== a.created) events.push({ type: 'edited', ...ev });
      }
    }
    seen.add(a.rev);
    seen.add(fileKey);
  }
  for (const r of gone) {
    const k = 'x' + r.rev;
    if (seen.has(k)) continue;
    seen.add(k);
    events.push({ type: 'deleted', path: r.path, time: deletedAt, dateOnly: true, mime: r.mime });
  }
}

const byTimeDesc = (a, b) => (b.time < a.time ? -1 : b.time > a.time ? 1 : 0);

/**
 * History of one vault. `vault` is an open Vault (its key decrypts the git
 * blobs). Call events() whenever needed: it reads only what changed since.
 */
export class History {
  constructor(vault) {
    this.vault = vault;
    this.dir = fs.realpathSync(vault.dir);
    this.root = (git(this.dir, ['rev-parse', '--show-toplevel']) || '').trim() || null;
    this.rel = this.root ? path.relative(fs.realpathSync(this.root), this.dir).split(path.sep).join('/') : null;
    this.cacheFile = null;
    if (this.root) {
      const gitDir = (git(this.root, ['rev-parse', '--absolute-git-dir']) || '').trim();
      if (gitDir) this.cacheFile = path.join(gitDir, 'agentic-diary', 'history');
    }
    this.reset();
    this.loaded = false;
  }

  reset() {
    this.head = null;
    this.events = [];      // committed history, newest first
    this.seen = new Set();
    this.alive = new Map(); // meta id -> version, files present at `head`
    this.skipped = new Set(); // meta ids that do not decrypt with this key
  }

  get metaPrefix() {
    return this.rel ? this.rel + '/m/' : 'm/';
  }

  _decrypt(id, buf) {
    try {
      return version(validateMeta(JSON.parse(decryptBlob(this.vault.key, 'meta', id, buf).toString('utf8'))));
    } catch {
      this.skipped.add(id);
      return null;
    }
  }

  _read(names) {
    try {
      return readObjects(this.root, names);
    } catch {
      // A missing object (e.g. a shallow clone) must not lose the rest.
      const out = new Map();
      for (const n of names) {
        try { out.set(n, readObjects(this.root, [n]).get(n)); } catch { /* skip */ }
      }
      return out;
    }
  }

  /** Commits in `range` touching vault/m, oldest first: [{time, changes: [{status, id, old, new}]}]. */
  _commits(range) {
    const out = git(this.root, ['log', '--full-history', '--no-merges', '--reverse', '--topo-order', '--raw',
      '--no-renames', '--no-abbrev', '--format=%x01%cI', range, '--', this.metaPrefix.slice(0, -1)]);
    if (out === null) return null;
    const commits = [];
    for (const chunk of out.split('\x01').slice(1)) {
      const lines = chunk.split('\n');
      const changes = [];
      for (const line of lines.slice(1)) {
        const m = /^:\d+ \d+ ([0-9a-f]+) ([0-9a-f]+) ([AMDT])\t(.+)$/.exec(line);
        if (!m || !m[4].startsWith(this.metaPrefix)) continue;
        const id = m[4].slice(this.metaPrefix.length);
        if (ID_RE.test(id)) changes.push({ status: m[3], id, old: m[1], new: m[2] });
      }
      commits.push({ time: new Date(lines[0].trim()).toISOString(), changes });
    }
    return commits;
  }

  /** Apply commits in order, reading their blobs in chunks. */
  _apply(commits) {
    const known = (id, addedHere) => this.alive.has(id) || addedHere.has(id);
    for (let i = 0; i < commits.length;) {
      // One chunk: commits until about READ_CHUNK blobs are needed.
      const chunk = [];
      const need = [];
      const addedHere = new Set();
      while (i < commits.length && (need.length < READ_CHUNK || !chunk.length)) {
        const c = commits[i++];
        chunk.push(c);
        for (const ch of c.changes) {
          if (ch.status !== 'A' && !known(ch.id, addedHere)) need.push(ch.old);
          if (ch.status !== 'D') { need.push(ch.new); addedHere.add(ch.id); }
        }
      }
      const blobs = this._read(need);
      for (const c of chunk) {
        const removed = [];
        const added = [];
        for (const ch of c.changes) {
          if (ch.status !== 'A') {
            let v = this.alive.get(ch.id);
            if (!v && !this.skipped.has(ch.id) && blobs.has(ch.old)) v = this._decrypt(ch.id, blobs.get(ch.old));
            this.alive.delete(ch.id);
            if (v) removed.push(v);
          }
          if (ch.status !== 'D' && blobs.has(ch.new)) {
            const v = this._decrypt(ch.id, blobs.get(ch.new));
            if (v) { added.push(v); this.alive.set(ch.id, v); }
          }
        }
        record(this.seen, this.events, removed, added, c.time);
      }
    }
  }

  _loadCache() {
    if (!this.cacheFile) return;
    try {
      const c = JSON.parse(decryptBlob(this.vault.key, 'history', 'local', fs.readFileSync(this.cacheFile)).toString('utf8'));
      if (c.v !== CACHE_VERSION || c.rel !== this.rel) return;
      this.head = c.head;
      this.events = c.events;
      this.seen = new Set(c.seen);
      this.alive = new Map(c.alive);
      this.skipped = new Set(c.skipped);
    } catch {
      this.reset(); // missing, or under another key after rotation: rebuild
    }
  }

  _saveCache() {
    if (!this.cacheFile) return;
    const json = JSON.stringify({
      v: CACHE_VERSION, rel: this.rel, head: this.head, events: this.events,
      seen: [...this.seen], alive: [...this.alive], skipped: [...this.skipped],
    });
    try {
      fs.mkdirSync(path.dirname(this.cacheFile), { recursive: true, mode: 0o700 });
      const tmp = `${this.cacheFile}.tmp-${crypto.randomBytes(6).toString('hex')}`;
      fs.writeFileSync(tmp, encryptBlob(this.vault.key, 'history', 'local', Buffer.from(json)), { mode: 0o600 });
      fs.renameSync(tmp, this.cacheFile);
    } catch { /* a cache is optional */ }
  }

  /** Bring the committed history up to HEAD. */
  _update() {
    if (!this.root) return;
    if (!this.loaded) { this._loadCache(); this.loaded = true; }
    const head = (git(this.root, ['rev-parse', '-q', '--verify', 'HEAD^{commit}']) || '').trim() || null;
    if (head === this.head) return;
    let commits = null;
    if (head && this.head && git(this.root, ['cat-file', '-e', this.head + '^{commit}']) !== null) {
      commits = this._commits(`${this.head}..${head}`);
    }
    if (commits === null) {
      // First run, history rewritten past the cached commit, or no commits.
      this.reset();
      commits = head ? this._commits(head) || [] : [];
    }
    this._apply(commits);
    this.events.sort(byTimeDesc);
    this.head = head;
    this._saveCache();
  }

  /** Events for changes not committed yet: the working vault against HEAD. */
  _pending(today) {
    const current = this.vault.metas().filter((m) => m.kind === 'file');
    let headIds = new Set();
    if (this.root && this.head) {
      const out = git(this.root, ['ls-tree', '--name-only', this.head, '--', this.metaPrefix]) || '';
      headIds = new Set(out.split('\n').map((f) => f.slice(this.metaPrefix.length)).filter((id) => ID_RE.test(id)));
    }
    const curIds = new Set(current.map((m) => m.id));
    const added = current.filter((m) => !headIds.has(m.id)).map(version);
    const removed = [];
    const unknown = [];
    for (const id of headIds) {
      if (curIds.has(id)) continue;
      const v = this.alive.get(id);
      if (v) removed.push(v);
      else if (!this.skipped.has(id)) unknown.push(id);
    }
    if (unknown.length) {
      const blobs = this._read(unknown.map((id) => `${this.head}:${this.metaPrefix}${id}`));
      for (const id of unknown) {
        const buf = blobs.get(`${this.head}:${this.metaPrefix}${id}`);
        const v = buf && this._decrypt(id, buf);
        if (v) removed.push(v);
      }
    }
    const local = new Set();
    const seen = { has: (k) => this.seen.has(k) || local.has(k), add: (k) => local.add(k) };
    const events = [];
    record(seen, events, removed, added, `${today}T00:00:00.000Z`);
    return events.sort(byTimeDesc);
  }

  /**
   * One page of history, newest first: events strictly older than `before`
   * (ISO time, default: no bound), at most `limit`, or with `since` every
   * event at or after that time. `today` (YYYY-MM-DD in the diary's zone)
   * dates deletions that are not committed yet.
   */
  page({ before = null, since = null, limit = 300, today }) {
    this._update();
    const pending = this._pending(today);
    const merged = pending.length ? [...pending, ...this.events].sort(byTimeDesc) : this.events;
    let start = 0;
    if (before) {
      let lo = 0, hi = merged.length; // first index with time < before
      while (lo < hi) { const mid = (lo + hi) >> 1; if (merged[mid].time >= before) lo = mid + 1; else hi = mid; }
      start = lo;
    }
    let end = merged.length;
    if (since) {
      end = start;
      while (end < merged.length && merged[end].time >= since) end++;
    } else end = Math.min(merged.length, start + limit);
    return {
      events: merged.slice(start, end),
      more: end < merged.length,
      skipped: this.skipped.size,
      source: this.root ? 'git' : 'files',
    };
  }
}
