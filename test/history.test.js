import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { History, record } from '../src/history.js';
import { Vault } from '../src/vault.js';
import { generateKey } from '../src/crypto.js';
import { git, initVault } from './helpers.js';
import { localRepo, buf } from './sync-helpers.js';

const TODAY = '2026-12-21';
const commit = (repo, msg = 'x') => {
  assert.equal(git(repo, ['add', '--all', '--', 'vault']).code, 0);
  assert.equal(git(repo, ['commit', '-q', '-m', msg]).code, 0);
};
// .diary/ (config, instructions) exists in every vault: left out here.
const summary = (events) => events.filter((e) => !e.path.startsWith('.diary/')).map((e) => [e.type, e.path, e.from].filter(Boolean).join(' ')).sort();
const all = (v) => new History(v).page({ limit: 10000, today: TODAY });

test('added, edited, moved and deleted across commits', () => {
  const c = localRepo();
  const v = c.vault;
  v.writeFile('a.md', buf('one'));
  v.writeFile('b.md', buf('b'));
  v.writeFile('pic.png', buf('png'));
  commit(c.repo);
  v.writeFile('a.md', buf('two'));
  commit(c.repo);
  v.move('b.md', 'notes/b.md');
  commit(c.repo);
  v.move('pic.png', 'img/pic.png');
  v.writeFile('img/pic.png', buf('png2')); // moved and edited between two commits
  v.remove('a.md');
  commit(c.repo);
  const { events, source, skipped } = all(v);
  assert.equal(source, 'git');
  assert.equal(skipped, 0);
  assert.deepEqual(summary(events), [
    'added a.md', 'added b.md', 'added pic.png', 'deleted a.md', 'edited a.md',
    'moved img/pic.png pic.png', 'moved notes/b.md b.md',
  ]);
  const del = events.find((e) => e.type === 'deleted');
  assert.equal(del.dateOnly, true);
  assert.ok(events.every((e, i) => i === 0 || events[i - 1].time >= e.time), 'newest first');
});

test('uncommitted changes are included, and deletions get today', () => {
  const c = localRepo();
  const v = c.vault;
  v.writeFile('a.md', buf('one'));
  v.writeFile('gone.md', buf('x'));
  commit(c.repo);
  v.writeFile('a.md', buf('two'));
  v.writeFile('new.md', buf('n'));
  v.remove('gone.md');
  const { events } = all(v);
  assert.deepEqual(summary(events), ['added a.md', 'added gone.md', 'added new.md', 'deleted gone.md', 'edited a.md']);
  assert.equal(events.find((e) => e.type === 'deleted').time, `${TODAY}T00:00:00.000Z`);
  // Committing them changes nothing that is shown.
  commit(c.repo);
  assert.deepEqual(summary(all(v).events), summary(events));
});

test('blobs under a rotated key are skipped; the rotation itself adds no edits', () => {
  const c = localRepo();
  const v = c.vault;
  v.writeFile('old.md', buf('1'));
  commit(c.repo);
  v.writeFile('old.md', buf('2'));
  commit(c.repo);
  const newKey = generateKey();
  v.rotateKey(newKey);
  commit(c.repo, 'rotate');
  const v2 = Vault.open(c.dir, newKey);
  v2.writeFile('fresh.md', buf('f'));
  commit(c.repo);
  const { events, skipped } = all(v2);
  assert.ok(skipped > 0);
  // Only what the current files still tell: created, last updated, and the new file.
  assert.deepEqual(summary(events), ['added fresh.md', 'added old.md', 'edited old.md']);
});

test('a key rotation done earlier in the same history does not duplicate events', () => {
  const seenSet = new Set();
  const seen = { has: (k) => seenSet.has(k), add: (k) => seenSet.add(k) };
  const events = [];
  const a = { path: 'a.md', blob: 'b1', rev: 'r1', created: 't1', updated: 't1', mime: 'text/markdown' };
  record(seen, events, [], [a], 'd');
  const edited = { ...a, blob: 'b2', rev: 'r2', updated: 't2' };
  record(seen, events, [a], [edited], 'd');
  // Re-encrypted copy (same rev and times), its predecessor unreadable.
  record(seen, events, [], [{ ...edited }], 'd');
  assert.deepEqual(events.map((e) => e.type), ['added', 'edited']);
});

test('the encrypted cache is reused and only new commits are read', () => {
  const c = localRepo();
  const v = c.vault;
  v.writeFile('journal/a.md', buf('a'));
  commit(c.repo);
  const first = all(v);
  const cache = path.join(c.repo, '.git', 'agentic-diary', 'history');
  const raw = fs.readFileSync(cache);
  assert.ok(!raw.includes('journal'), 'cache is not plaintext');
  v.writeFile('journal/a.md', buf('b'));
  commit(c.repo);
  const h = new History(v);
  let walked = null;
  const orig = h._commits.bind(h);
  h._commits = (range) => { walked = range; return orig(range); };
  const second = h.page({ limit: 1000, today: TODAY });
  assert.match(walked, /^[0-9a-f]+\.\.[0-9a-f]+$/, 'incremental range');
  assert.equal(second.events.length, first.events.length + 1);
  // A cache under another key is ignored and rebuilt.
  const other = Vault.open(c.dir, c.key);
  other.key = Buffer.alloc(32, 7);
  assert.doesNotThrow(() => new History(other)._loadCache());
});

test('paging: before, limit and since', () => {
  const c = localRepo();
  const v = c.vault;
  for (let i = 0; i < 5; i++) v.writeFile(`n${i}.md`, buf(String(i)));
  commit(c.repo);
  const h = new History(v);
  const total = h.page({ limit: 1000, today: TODAY }).events;
  assert.equal(total.length, 7); // 5 notes + the 2 settings files
  const p1 = h.page({ limit: 2, today: TODAY });
  assert.deepEqual(p1.events, total.slice(0, 2));
  assert.equal(p1.more, true);
  const p2 = h.page({ before: p1.events[1].time, limit: 100, today: TODAY });
  assert.equal(p2.more, false);
  assert.ok(p2.events.every((e) => e.time < p1.events[1].time));
  const t = total[3].time;
  assert.deepEqual(h.page({ since: t, today: TODAY }).events, total.filter((e) => e.time >= t));
});

test('without git, history comes from created and updated', () => {
  const { vault } = initVault();
  vault.writeFile('a.md', buf('1'));
  vault.writeFile('a.md', buf('2'));
  const r = all(vault);
  assert.equal(r.source, 'files');
  assert.deepEqual(summary(r.events), ['added a.md', 'edited a.md']);
});
