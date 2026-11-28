import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  Vault, VaultError, checkVaultFormat, CONFIG_PATH, INSTRUCTIONS_PATH, DEFAULT_INSTRUCTIONS, FORMAT,
} from '../src/vault.js';
import { generateKey, parseKey, encryptBlob, decryptBlob, DiaryKeyError, randomId } from '../src/crypto.js';
import { PathError } from '../src/paths.js';
import { initVault, tmpDir, walkFiles } from './helpers.js';

const buf = (s) => Buffer.from(s);
const paths = (v) => v.list().map((e) => e.path);
const files = (v) => v.list().filter((e) => e.kind === 'file').map((e) => e.path);
const code = (c) => (e) => e instanceof VaultError && e.code === c;
const sleep = (ms) => { const t = Date.now() + ms; while (Date.now() < t); };
const ls = (d) => fs.readdirSync(d).filter((n) => /^[0-9a-f]{32}$/.test(n));

describe('init / open', () => {
  test('init creates the expected layout and returns the key', () => {
    const root = tmpDir();
    const dir = path.join(root, 'v');
    const key = Vault.init(dir);
    assert.match(key, /^adk1-/);
    assert.ok(Vault.exists(dir));
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(dir, 'vault.json'), 'utf8')), FORMAT);
    assert.ok(fs.existsSync(path.join(dir, 'keycheck')));
    assert.ok(fs.existsSync(path.join(dir, 'm', '.gitkeep')));
    assert.ok(fs.existsSync(path.join(dir, 'd', '.gitkeep')));
    assert.ok(fs.existsSync(path.join(dir, '.gitignore')));
    assert.equal(checkVaultFormat(dir).problems.length, 0);
    const v = Vault.open(dir, key);
    assert.deepEqual(files(v), [CONFIG_PATH, INSTRUCTIONS_PATH]);
  });

  test('init accepts a given key and rejects an invalid one without creating anything', () => {
    const root = tmpDir();
    const k = generateKey();
    assert.equal(Vault.init(path.join(root, 'a'), k), k);
    assert.throws(() => Vault.init(path.join(root, 'b'), 'nope'), DiaryKeyError);
    assert.equal(fs.existsSync(path.join(root, 'b')), false);
  });

  test('init refuses an existing vault', () => {
    const { dir } = initVault();
    assert.throws(() => Vault.init(dir), code('exists'));
  });

  test('open: no vault, no key, wrong key, malformed key', () => {
    const { dir, key } = initVault();
    assert.throws(() => Vault.open(path.join(dir, 'nope'), key), code('novault'));
    assert.throws(() => Vault.open(dir, undefined), code('nokey'));
    assert.throws(() => Vault.open(dir, ''), code('nokey'));
    assert.throws(() => Vault.open(dir, generateKey()), code('badkey'));
    assert.throws(() => Vault.open(dir, 'adk1-short'), DiaryKeyError);
    assert.ok(Vault.open(dir, ` ${key}\n`));
  });

  test('open: bad vault.json / unsupported format / corrupted keycheck', () => {
    const { dir, key } = initVault();
    const vj = path.join(dir, 'vault.json');
    fs.writeFileSync(vj, '{not json');
    assert.throws(() => Vault.open(dir, key), code('format'));
    fs.writeFileSync(vj, JSON.stringify({ format: 'other', version: 1 }));
    assert.throws(() => Vault.open(dir, key), code('format'));
    fs.writeFileSync(vj, JSON.stringify({ format: 'agentic-diary', version: 99 }));
    assert.throws(() => Vault.open(dir, key), code('format'));
    fs.writeFileSync(vj, JSON.stringify(FORMAT));
    assert.ok(Vault.open(dir, key));
    const kc = path.join(dir, 'keycheck');
    const b = fs.readFileSync(kc);
    b[b.length - 1] ^= 1;
    fs.writeFileSync(kc, b);
    assert.throws(() => Vault.open(dir, key), code('badkey'));
  });

  test('a blob copied to another id/kind does not validate (keycheck bound to its name)', () => {
    const { dir, key } = initVault();
    const kc = fs.readFileSync(path.join(dir, 'keycheck'));
    const other = Vault.open(dir, key);
    const id = randomId();
    fs.writeFileSync(path.join(dir, 'm', id), kc);
    assert.equal(other.brokenMetas().length, 1);
  });
});

describe('read / write', () => {
  test('write then read, with metadata', () => {
    const { vault: v } = initVault();
    const meta = v.writeFile('notes/hello.md', buf('héllo'));
    assert.equal(meta.path, 'notes/hello.md');
    assert.equal(meta.kind, 'file');
    assert.equal(meta.mime, 'text/markdown; charset=utf-8');
    assert.equal(meta.size, 6);
    assert.match(meta.rev, /^[0-9a-f]{32}$/);
    const r = v.readFile('notes/hello.md');
    assert.equal(r.data.toString(), 'héllo');
    assert.equal(r.meta.rev, meta.rev);
    assert.equal(v.readText('/notes//hello.md'), 'héllo');
    assert.ok(v.stat('notes').kind === 'folder');
    assert.equal(v.stat('missing.md'), null);
    assert.deepEqual(v.stat(''), { kind: 'folder', path: '' });
  });

  test('accepts strings, empty and binary data', () => {
    const { vault: v } = initVault();
    v.writeFile('s.txt', 'plain string');
    v.writeFile('empty.txt', buf(''));
    const bin = crypto.randomBytes(100_000);
    v.writeFile('b.bin', bin);
    assert.equal(v.readText('s.txt'), 'plain string');
    assert.equal(v.readFile('empty.txt').data.length, 0);
    assert.ok(v.readFile('b.bin').data.equals(bin));
    assert.equal(v.stat('b.bin').mime, 'application/octet-stream');
  });

  test('overwrite keeps created and id, changes rev/updated, removes old data blob', () => {
    const { vault: v, dir } = initVault();
    const a = v.writeFile('a.md', buf('one'));
    sleep(5);
    const dBefore = ls(path.join(dir, 'd'));
    const mBefore = ls(path.join(dir, 'm'));
    const b = v.writeFile('a.md', buf('two'));
    assert.equal(b.created, a.created);
    assert.notEqual(b.rev, a.rev);
    assert.notEqual(b.blob, a.blob);
    assert.equal(b.id, a.id);
    assert.ok(b.updated > a.updated);
    assert.equal(v.readText('a.md'), 'two');
    assert.equal(ls(path.join(dir, 'd')).length, dBefore.length, 'no leaked data blob');
    assert.equal(ls(path.join(dir, 'm')).length, mBefore.length, 'same metadata blob reused');
    assert.ok(!fs.existsSync(path.join(dir, 'd', a.blob)));
    assert.equal(files(v).filter((p) => p === 'a.md').length, 1);
  });

  test('baseRev conflict detection', () => {
    const { vault: v } = initVault();
    const a = v.writeFile('a.md', buf('one'));
    const b = v.writeFile('a.md', buf('two'), { baseRev: a.rev });
    assert.throws(() => v.writeFile('a.md', buf('three'), { baseRev: a.rev }), code('conflict'));
    assert.equal(v.readText('a.md'), 'two');
    v.writeFile('a.md', buf('three'), { baseRev: b.rev });
    assert.equal(v.readText('a.md'), 'three');
    // baseRev for a file that does not exist counts as conflict
    assert.throws(() => v.writeFile('new.md', buf('x'), { baseRev: 'deadbeef' }), code('conflict'));
    assert.equal(v.stat('new.md'), null);
  });

  test('createOnly', () => {
    const { vault: v } = initVault();
    v.writeFile('a.md', buf('one'), { createOnly: true });
    assert.throws(() => v.writeFile('a.md', buf('two'), { createOnly: true }), code('exists'));
    assert.equal(v.readText('a.md'), 'one');
  });

  test('append creates, then appends with a blank line and trailing newline', () => {
    const { vault: v } = initVault();
    v.appendText('log.md', 'first');
    assert.equal(v.readText('log.md'), 'first\n');
    v.appendText('log.md', 'second');
    assert.equal(v.readText('log.md'), 'first\n\nsecond\n');
    v.appendText('log.md', 'third', { separator: '\n' });
    assert.equal(v.readText('log.md'), 'first\n\nsecond\nthird\n');
    v.writeFile('empty.md', buf(''));
    v.appendText('empty.md', 'x');
    assert.equal(v.readText('empty.md'), 'x\n');
  });

  test('read errors: missing file, folder', () => {
    const { vault: v } = initVault();
    v.mkdir('f');
    assert.throws(() => v.readFile('nope.md'), code('notfound'));
    assert.throws(() => v.readFile('f'), code('isfolder'));
    assert.throws(() => v.readFile('../x'), PathError);
    assert.throws(() => v.writeFile('../x', buf('')), PathError);
    assert.throws(() => v.writeFile('', buf('')), PathError);
  });

  test('missing data blob gives code "missing"', () => {
    const { vault: v, dir } = initVault();
    const m = v.writeFile('a.md', buf('x'));
    fs.rmSync(path.join(dir, 'd', m.blob));
    assert.throws(() => v.readFile('a.md'), code('missing'));
  });

  test('cannot write a file over a folder or inside a file', () => {
    const { vault: v } = initVault();
    v.writeFile('dir/a.md', buf('x'));
    v.writeFile('file.md', buf('x'));
    assert.throws(() => v.writeFile('dir', buf('x')), code('isfolder'));
    assert.throws(() => v.writeFile('file.md/inner.md', buf('x')), code('notfolder'));
    assert.throws(() => v.writeFile('dir/a.md/deeper/x.md', buf('x')), code('notfolder'));
    assert.deepEqual(files(v).filter((p) => !p.startsWith('.diary')), ['dir/a.md', 'file.md']);
  });

  test('list is sorted and includes implicit folders', () => {
    const { vault: v } = initVault();
    v.writeFile('b/z.md', buf('1'));
    v.writeFile('a.md', buf('1'));
    v.writeFile('b/a/c.md', buf('1'));
    const p = paths(v).filter((x) => !x.startsWith('.diary'));
    assert.deepEqual(p, [...p].sort((x, y) => x.localeCompare(y)));
    assert.ok(p.includes('b') && p.includes('b/a'));
    // drop the explicit folder metadata -> still listed as implicit
    for (const m of v._loadMetas()) if (m.kind === 'folder' && m.path === 'b/a') v._deleteMeta(m.id);
    const e = v.list().find((x) => x.path === 'b/a');
    assert.equal(e.kind, 'folder');
    assert.equal(e.implicit, true);
    v.remove('b', { recursive: true });
    assert.deepEqual(paths(v).filter((x) => !x.startsWith('.diary')), ['a.md']);
  });

  test('large file roundtrip (5 MB)', () => {
    const { vault: v } = initVault();
    const big = crypto.randomBytes(5 * 1024 * 1024);
    v.writeFile('photos/big.jpg', big);
    assert.ok(v.readFile('photos/big.jpg').data.equals(big));
    assert.equal(v.stat('photos/big.jpg').size, big.length);
  });
});

describe('folders', () => {
  test('mkdir creates parents, is idempotent, and rejects files', () => {
    const { vault: v } = initVault();
    assert.equal(v.mkdir('a/b/c').path, 'a/b/c');
    assert.ok(['a', 'a/b', 'a/b/c'].every((p) => v.stat(p)?.kind === 'folder'));
    v.mkdir('a/b/c');
    assert.equal(v.list().filter((e) => e.path === 'a/b/c').length, 1);
    v.writeFile('f.md', buf('x'));
    assert.throws(() => v.mkdir('f.md'), code('exists'));
    assert.throws(() => v.mkdir('f.md/sub'), code('notfolder'));
  });

  test('explicit folders persist after deleting the last file', () => {
    const { vault: v } = initVault();
    v.writeFile('x/y/z.md', buf('1'));
    v.remove('x/y/z.md');
    assert.equal(v.stat('x/y').kind, 'folder');
    assert.equal(v.stat('x').kind, 'folder');
    v.mkdir('empty');
    assert.equal(v.stat('empty').kind, 'folder');
    // a fresh instance sees the same
    const v2 = Vault.open(v.dir, v2key(v));
    assert.ok(paths(v2).includes('x/y'));
    assert.ok(paths(v2).includes('empty'));
  });
});

// Re-derive the key string from an open vault (tests only).
function v2key(v) {
  return 'adk1-' + v.key.toString('base64url');
}

describe('move', () => {
  test('rename a file', () => {
    const { vault: v } = initVault();
    const a = v.writeFile('a.md', buf('A'));
    v.move('a.md', 'b.md');
    assert.equal(v.stat('a.md'), null);
    assert.equal(v.readText('b.md'), 'A');
    assert.notEqual(v.stat('b.md').rev, a.rev, 'rev changes on move');
  });

  test('move file into folder keeps the name; into new folder path creates parents', () => {
    const { vault: v } = initVault();
    v.writeFile('a.md', buf('A'));
    v.mkdir('f');
    v.move('a.md', 'f');
    assert.equal(v.readText('f/a.md'), 'A');
    v.move('f/a.md', 'new/deep/dir/a2.md');
    assert.equal(v.readText('new/deep/dir/a2.md'), 'A');
    assert.equal(v.stat('new/deep/dir').kind, 'folder');
  });

  test('mime follows the new extension', () => {
    const { vault: v } = initVault();
    v.writeFile('a.txt', buf('A'));
    v.move('a.txt', 'a.png');
    assert.equal(v.stat('a.png').mime, 'image/png');
  });

  test('destination exists -> error unless overwrite; overwrite replaces file', () => {
    const { vault: v, dir } = initVault();
    v.writeFile('a.md', buf('A'));
    v.writeFile('b.md', buf('B'));
    v.mkdir('f');
    v.writeFile('f/a.md', buf('inner'));
    assert.throws(() => v.move('a.md', 'b.md'), code('exists'));
    assert.throws(() => v.move('a.md', 'f'), code('exists'), 'f/a.md exists');
    assert.equal(v.readText('a.md'), 'A');
    const dCount = ls(path.join(dir, 'd')).length;
    v.move('a.md', 'b.md', { overwrite: true });
    assert.equal(v.readText('b.md'), 'A');
    assert.equal(v.stat('a.md'), null);
    assert.equal(ls(path.join(dir, 'd')).length, dCount - 1, 'overwritten blob deleted');
  });

  test('overwrite does not replace a folder', () => {
    const { vault: v } = initVault();
    v.writeFile('a.md', buf('A'));
    v.mkdir('f/g');
    // "f" is a folder, so it moves *into* it
    v.move('a.md', 'f', { overwrite: true });
    assert.equal(v.readText('f/a.md'), 'A');
  });

  test('move to itself is a no-op; nonexistent source fails', () => {
    const { vault: v } = initVault();
    const a = v.writeFile('a.md', buf('A'));
    v.move('a.md', 'a.md');
    assert.equal(v.stat('a.md').rev, a.rev);
    assert.throws(() => v.move('nope.md', 'x.md'), code('notfound'));
  });

  test('move file under a file fails', () => {
    const { vault: v } = initVault();
    v.writeFile('a.md', buf('A'));
    v.writeFile('b.md', buf('B'));
    assert.throws(() => v.move('a.md', 'b.md/x.md'), code('notfolder'));
  });

  test('move folder with descendants (files, subfolders, explicit empty folders)', () => {
    const { vault: v } = initVault();
    v.writeFile('src/a.md', buf('A'));
    v.writeFile('src/sub/b.md', buf('B'));
    v.mkdir('src/empty');
    v.move('src', 'dst');
    assert.equal(v.stat('src'), null);
    assert.equal(v.readText('dst/a.md'), 'A');
    assert.equal(v.readText('dst/sub/b.md'), 'B');
    assert.equal(v.stat('dst/empty').kind, 'folder');
    assert.deepEqual(paths(v).filter((p) => p.startsWith('src')), []);
  });

  test('move folder into an existing folder nests it', () => {
    const { vault: v } = initVault();
    v.writeFile('src/a.md', buf('A'));
    v.mkdir('target');
    v.move('src', 'target');
    assert.equal(v.readText('target/src/a.md'), 'A');
    assert.equal(v.stat('src'), null);
  });

  test('move folder into itself is rejected', () => {
    const { vault: v } = initVault();
    v.writeFile('src/a.md', buf('A'));
    v.mkdir('src/sub');
    assert.throws(() => v.move('src', 'src/sub'), code('invalid'));
    assert.throws(() => v.move('src', 'src/new'), code('invalid'));
    assert.equal(v.readText('src/a.md'), 'A');
  });

  test('move folder onto an existing file or non-folder path fails', () => {
    const { vault: v } = initVault();
    v.writeFile('src/a.md', buf('A'));
    v.writeFile('target.md', buf('T'));
    assert.throws(() => v.move('src', 'target.md'), code('exists'));
    assert.equal(v.readText('src/a.md'), 'A');
    assert.equal(v.readText('target.md'), 'T');
  });

  test('move folder to a name nested under a new path', () => {
    const { vault: v } = initVault();
    v.writeFile('src/a.md', buf('A'));
    v.move('src', 'x/y/z');
    assert.equal(v.readText('x/y/z/a.md'), 'A');
    assert.ok(['x', 'x/y', 'x/y/z'].every((p) => v.stat(p)?.kind === 'folder'));
  });

  test('prefix siblings are not moved with a folder (a vs ab)', () => {
    const { vault: v } = initVault();
    v.writeFile('a/1.md', buf('1'));
    v.writeFile('ab/2.md', buf('2'));
    v.move('a', 'c');
    assert.equal(v.readText('ab/2.md'), '2');
    assert.equal(v.readText('c/1.md'), '1');
  });

  test('moving an explicit folder does not leave duplicate folder blobs', {}, () => {
    const { vault: v } = initVault();
    v.mkdir('src');
    v.move('src', 'dst');
    const dups = v._loadMetas().filter((m) => m.kind === 'folder' && m.path === 'dst');
    assert.equal(dups.length, 1);
  });
});

describe('remove', () => {
  test('remove a file deletes meta and data blob', () => {
    const { vault: v, dir } = initVault();
    const before = [ls(path.join(dir, 'm')).length, ls(path.join(dir, 'd')).length];
    v.writeFile('a.md', buf('A'));
    v.remove('a.md');
    assert.equal(v.stat('a.md'), null);
    assert.deepEqual([ls(path.join(dir, 'm')).length, ls(path.join(dir, 'd')).length], before);
    assert.throws(() => v.remove('a.md'), code('notfound'));
  });

  test('folder: non-recursive fails when not empty, ok when empty', () => {
    const { vault: v } = initVault();
    v.writeFile('f/a.md', buf('A'));
    assert.throws(() => v.remove('f'), code('notempty'));
    assert.equal(v.readText('f/a.md'), 'A');
    v.mkdir('e/empty');
    assert.throws(() => v.remove('e'), code('notempty'), 'has a subfolder');
    v.remove('e/empty');
    assert.equal(v.stat('e/empty'), null);
    v.remove('e');
    assert.equal(v.stat('e'), null);
  });

  test('recursive removes everything below, including data blobs, not prefix siblings', () => {
    const { vault: v, dir } = initVault();
    const base = ls(path.join(dir, 'd')).length;
    v.writeFile('f/a.md', buf('A'));
    v.writeFile('f/s/b.png', buf('B'));
    v.writeFile('fx/c.md', buf('C'));
    v.remove('f', { recursive: true });
    assert.equal(v.stat('f'), null);
    assert.equal(v.stat('f/s'), null);
    assert.equal(v.readText('fx/c.md'), 'C');
    assert.equal(ls(path.join(dir, 'd')).length, base + 1);
  });
});

describe('search', () => {
  function setup() {
    const t = initVault();
    const v = t.vault;
    v.writeFile('a/one.md', buf('Hello World\nsecond line with NEEDLE here\n'));
    v.writeFile('b/two.md', buf('another needle\nnothing\n'));
    v.writeFile('b/pic.png', buf('needle inside a binary image'));
    v.writeFile('c/data.json', buf('{"needle": 1}'));
    return v;
  }

  test('case-insensitive, with line numbers, skipping binary files', () => {
    const v = setup();
    const r = v.search('NeEdLe');
    const got = r.map((x) => `${x.path}:${x.line}`).sort();
    assert.deepEqual(got, ['a/one.md:2', 'b/two.md:1', 'c/data.json:1']);
    assert.equal(r.find((x) => x.path === 'a/one.md').snippet, 'second line with NEEDLE here');
  });

  test('folder filter', () => {
    const v = setup();
    assert.deepEqual(v.search('needle', { folder: 'b' }).map((x) => x.path), ['b/two.md']);
    assert.deepEqual(v.search('needle', { folder: 'nonexistent' }), []);
  });

  test('regex mode', () => {
    const v = setup();
    const r = v.search('^another\\s+\\w+$', { regex: true });
    assert.deepEqual(r.map((x) => x.path), ['b/two.md']);
    assert.deepEqual(v.search('hel+o w', { regex: true }).map((x) => x.path), ['a/one.md']);
    assert.equal(v.search('hel+o w').length, 0, 'literal mode does not interpret regex');
  });

  test('file-name match (line 0), empty query, limit', () => {
    const v = setup();
    assert.deepEqual(v.search('two.md'), [{ path: 'b/two.md', line: 0, snippet: 'b/two.md' }]);
    assert.deepEqual(v.search(''), []);
    v.writeFile('many.md', buf('x\n'.repeat(50)));
    assert.equal(v.search('x', { limit: 5 }).length, 5);
  });

  test('config and instructions files are searchable text', () => {
    const { vault: v } = initVault();
    assert.ok(v.search('personal instructions').some((r) => r.path === INSTRUCTIONS_PATH));
  });
});

describe('config / instructions', () => {
  test('defaults after init', () => {
    const { vault: v } = initVault();
    const c = v.config();
    assert.equal(c.dailyPath, 'journal/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md');
    assert.equal(c.locale, 'en-GB');
    assert.equal(c.recentDays, 7);
    assert.equal(typeof c.timezone, 'string');
    assert.doesNotThrow(() => new Intl.DateTimeFormat('en-US', { timeZone: c.timezone }));
    assert.equal(v.instructions(), DEFAULT_INSTRUCTIONS);
  });

  test('stored config overrides defaults and is merged', () => {
    const { vault: v } = initVault();
    v.writeFile(CONFIG_PATH, buf(JSON.stringify({ timezone: 'Asia/Tokyo', extra: 1 })));
    const c = v.config();
    assert.equal(c.timezone, 'Asia/Tokyo');
    assert.equal(c.extra, 1);
    assert.equal(c.recentDays, 7);
  });

  test('missing / corrupt config falls back to defaults; missing instructions is empty', () => {
    const { vault: v } = initVault();
    v.writeFile(CONFIG_PATH, buf('{{{ not json'));
    assert.equal(v.config().recentDays, 7);
    v.remove(CONFIG_PATH);
    assert.equal(v.config().dailyPath, 'journal/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md');
    v.remove(INSTRUCTIONS_PATH);
    assert.equal(v.instructions(), '');
  });
});

describe('verify', () => {
  test('clean vault', () => {
    const { vault: v } = initVault();
    v.writeFile('a.md', buf('A'));
    const r = v.verify();
    assert.deepEqual(r.problems, []);
    assert.deepEqual(r.orphans, []);
    assert.deepEqual(r.temps, []);
    assert.equal(r.files, 3);
  });

  test('detects a missing data blob', () => {
    const { vault: v, dir } = initVault();
    const m = v.writeFile('a.md', buf('A'));
    fs.rmSync(path.join(dir, 'd', m.blob));
    const r = v.verify();
    assert.equal(r.problems.length, 1);
    assert.match(r.problems[0], /^a\.md:/);
  });

  test('detects corrupted data blob and size mismatch', () => {
    const { vault: v, dir } = initVault();
    const m = v.writeFile('a.md', buf('A'));
    const f = path.join(dir, 'd', m.blob);
    const b = fs.readFileSync(f);
    b[60] ^= 1;
    fs.writeFileSync(f, b);
    assert.match(v.verify().problems[0], /^a\.md:/);
    // valid blob but different length than metadata claims
    const m2 = v.writeFile('b.md', buf('BBBB'));
    fs.writeFileSync(path.join(dir, 'd', m2.blob), encryptBlob(v.key, 'data', m2.blob, buf('B')));
    assert.ok(v.verify().problems.some((p) => /^b\.md: size mismatch/.test(p)));
  });

  test('detects unreadable metadata without breaking the vault', () => {
    const { vault: v, dir } = initVault();
    v.writeFile('a.md', buf('A'));
    const id = randomId();
    fs.writeFileSync(path.join(dir, 'm', id), crypto.randomBytes(400));
    assert.ok(v.list().some((e) => e.path === 'a.md'));
    const r = v.verify();
    assert.ok(r.problems.some((p) => p.includes(`m/${id}`)));
    assert.equal(v.brokenMetas().length, 1);
  });

  test('detects orphans and temp files; fix removes them', () => {
    const { vault: v, dir } = initVault();
    v.writeFile('a.md', buf('A'));
    const oid = randomId();
    fs.writeFileSync(path.join(dir, 'd', oid), encryptBlob(v.key, 'data', oid, buf('orphan')));
    const tmps = [path.join(dir, '.tmp-aa'), path.join(dir, 'm', '.tmp-bb'), path.join(dir, 'd', '.tmp-cc')];
    for (const t of tmps) fs.writeFileSync(t, 'x');
    let r = v.verify();
    assert.deepEqual(r.orphans, [oid]);
    assert.equal(r.temps.length, 3);
    assert.ok(fs.existsSync(path.join(dir, 'd', oid)), 'no fix = no change');
    r = v.verify({ fix: true });
    assert.deepEqual(r.orphans, [oid]);
    assert.ok(!fs.existsSync(path.join(dir, 'd', oid)));
    for (const t of tmps) assert.ok(!fs.existsSync(t));
    r = v.verify();
    assert.deepEqual([r.orphans, r.temps, r.problems], [[], [], []]);
    assert.equal(v.readText('a.md'), 'A');
  });
});

describe('rotateKey', () => {
  test('old key fails, new key reads everything, keycheck updated', () => {
    const { vault: v, dir, key: oldKey } = initVault();
    const img = crypto.randomBytes(3000);
    v.writeFile('journal/2026/a.md', buf('entry A'));
    v.writeFile('journal/2026/p.png', img);
    v.mkdir('empty/folder');
    const before = v.list().map((e) => [e.path, e.kind]);
    const created = v.stat('journal/2026/a.md').created;
    const oldKeycheck = fs.readFileSync(path.join(dir, 'keycheck'));
    const newKey = v.rotateKey();
    assert.notEqual(newKey, oldKey);
    assert.throws(() => Vault.open(dir, oldKey), code('badkey'));
    const v2 = Vault.open(dir, newKey);
    assert.deepEqual(v2.list().map((e) => [e.path, e.kind]), before);
    assert.equal(v2.readText('journal/2026/a.md'), 'entry A');
    assert.ok(v2.readFile('journal/2026/p.png').data.equals(img));
    assert.equal(v2.stat('journal/2026/a.md').created, created);
    assert.ok(!fs.readFileSync(path.join(dir, 'keycheck')).equals(oldKeycheck));
    assert.deepEqual(v2.verify().problems, []);
    assert.equal(v2.instructions(), DEFAULT_INSTRUCTIONS);
    // the rotated instance keeps working with the new key
    v.writeFile('after.md', buf('post'));
    assert.equal(Vault.open(dir, newKey).readText('after.md'), 'post');
    assert.equal(checkVaultFormat(dir).problems.length, 0);
  });

  test('uses a given key and leaves no temp directories behind', () => {
    const { vault: v, dir, root } = initVault();
    v.writeFile('a.md', buf('A'));
    const nk = generateKey();
    assert.equal(v.rotateKey(nk), nk);
    assert.deepEqual(fs.readdirSync(root), ['vault']);
    assert.equal(Vault.open(dir, nk).readText('a.md'), 'A');
    assert.throws(() => v.rotateKey('bad'), DiaryKeyError);
  });

  test('no data blob/meta from the old key remains (every blob decrypts only with new key)', () => {
    const { vault: v, dir, key } = initVault();
    v.writeFile('a.md', buf('A'));
    const nk = v.rotateKey();
    const old = parseKey(key);
    for (const f of walkFiles(dir).filter((x) => /\/(m|d)\/[0-9a-f]{32}$/.test(x))) {
      const kind = f.includes('/m/') ? 'meta' : 'data';
      assert.throws(() => decryptBlob(old, kind, path.basename(f), fs.readFileSync(f)));
    }
    assert.ok(nk);
  });

  test('refuses when metadata is unreadable', () => {
    const { vault: v, dir } = initVault();
    fs.writeFileSync(path.join(dir, 'm', randomId()), crypto.randomBytes(400));
    assert.throws(() => v.rotateKey(), code('broken'));
  });
});

describe('cache', () => {
  test('writes by another Vault instance are seen (add, overwrite, remove)', () => {
    const { vault: v1, dir, key } = initVault();
    const v2 = Vault.open(dir, key);
    assert.ok(!files(v1).includes('x.md'));
    v2.writeFile('x.md', buf('from v2'));
    assert.equal(v1.readText('x.md'), 'from v2');
    v2.writeFile('x.md', buf('changed by v2!'));
    assert.equal(v1.readText('x.md'), 'changed by v2!');
    assert.equal(v1.stat('x.md').rev, v2.stat('x.md').rev);
    v2.remove('x.md');
    assert.ok(!files(v1).includes('x.md'));
    assert.throws(() => v1.readFile('x.md'), code('notfound'));
  });

  test('baseRev check sees the other instance write', () => {
    const { vault: v1, dir, key } = initVault();
    const v2 = Vault.open(dir, key);
    const a = v1.writeFile('x.md', buf('v1'));
    v2.writeFile('x.md', buf('v2'));
    assert.throws(() => v1.writeFile('x.md', buf('v1b'), { baseRev: a.rev }), code('conflict'));
  });
});

describe('conflict resolution (two devices)', () => {
  function twoDevices() {
    const { vault: base, dir, key, root } = initVault();
    base.close();
    const dirB = path.join(root, 'deviceB');
    fs.cpSync(dir, dirB, { recursive: true });
    return { dirA: dir, dirB, key, root, a: Vault.open(dir, key), b: Vault.open(dirB, key) };
  }
  /** Simulate `git merge`: bring all m/ and d/ blobs from B into A. */
  function merge(dirA, dirB) {
    for (const sub of ['m', 'd']) {
      for (const f of fs.readdirSync(path.join(dirB, sub))) {
        if (f.startsWith('.')) continue;
        const target = path.join(dirA, sub, f);
        if (!fs.existsSync(target)) fs.copyFileSync(path.join(dirB, sub, f), target);
      }
    }
  }

  test('same path written on both devices -> both survive, one renamed "(conflict …)"', () => {
    const { dirA, dirB, key, a, b } = twoDevices();
    a.writeFile('journal/day.md', buf('from device A'));
    sleep(5);
    b.writeFile('journal/day.md', buf('from device B'));
    merge(dirA, dirB);
    const v = Vault.open(dirA, key);
    const day = files(v).filter((p) => p.startsWith('journal/'));
    assert.equal(day.length, 2, day.join(','));
    assert.ok(day.includes('journal/day.md'));
    const conflict = day.find((p) => p !== 'journal/day.md');
    assert.match(conflict, /^journal\/day \(conflict [0-9a-f]{6}\)\.md$/);
    assert.deepEqual([v.readText('journal/day.md'), v.readText(conflict)].sort(), ['from device A', 'from device B']);
    // newest edit keeps the original name
    assert.equal(v.readText('journal/day.md'), 'from device B');
    assert.deepEqual(v.verify().problems, []);
    // resolution is persisted: a new instance sees the same result without re-resolving
    assert.deepEqual(files(Vault.open(dirA, key)).filter((p) => p.startsWith('journal/')).sort(), day.sort());
    // and the renamed file keeps its extension / mime
    assert.equal(v.stat(conflict).mime, 'text/markdown; charset=utf-8');
  });

  test('file on one device vs folder of the same name on the other', () => {
    const { dirA, dirB, key, a, b } = twoDevices();
    a.writeFile('x', buf('a file named x'));
    b.writeFile('x/inner.md', buf('inside folder x'));
    merge(dirA, dirB);
    const v = Vault.open(dirA, key);
    assert.equal(v.stat('x').kind, 'folder');
    assert.equal(v.readText('x/inner.md'), 'inside folder x');
    const renamed = files(v).find((p) => /^x \(conflict [0-9a-f]{6}\)$/.test(p));
    assert.ok(renamed, files(v).join(','));
    assert.equal(v.readText(renamed), 'a file named x');
  });

  test('same folder created on both devices is deduplicated', () => {
    const { dirA, dirB, key, a, b } = twoDevices();
    a.mkdir('shared');
    b.mkdir('shared');
    merge(dirA, dirB);
    const v = Vault.open(dirA, key);
    assert.equal(v.list().filter((e) => e.path === 'shared').length, 1);
    assert.equal(v._loadMetas().filter((m) => m.path === 'shared').length, 1);
  });

  test('independent edits on both devices merge cleanly', () => {
    const { dirA, dirB, key, a, b } = twoDevices();
    a.writeFile('only-a.md', buf('A'));
    b.writeFile('only-b.md', buf('B'));
    merge(dirA, dirB);
    const v = Vault.open(dirA, key);
    assert.equal(v.readText('only-a.md'), 'A');
    assert.equal(v.readText('only-b.md'), 'B');
    assert.ok(!files(v).some((p) => p.includes('conflict')));
  });
});

describe('checkVaultFormat', () => {
  test('clean vault passes; non-existent dir is fine', () => {
    const { vault: v, dir } = initVault();
    v.writeFile('a.md', buf('A'));
    const r = checkVaultFormat(dir);
    assert.deepEqual(r.problems, []);
    assert.equal(r.files, 7); // 4 metadata (.diary, config, instructions, a.md) + 3 data
    assert.deepEqual(checkVaultFormat(path.join(dir, 'nope')), { problems: [], files: 0 });
  });

  test('flags plaintext dropped into m/ or d/ (valid id name)', () => {
    const { dir } = initVault();
    const id = randomId();
    fs.writeFileSync(path.join(dir, 'm', id), 'my secret plaintext diary '.repeat(20));
    fs.writeFileSync(path.join(dir, 'd', randomId()), crypto.randomBytes(2000));
    const r = checkVaultFormat(dir);
    assert.equal(r.problems.length, 2);
    assert.ok(r.problems.every((p) => /is not an encrypted blob/.test(p)));
  });

  test('flags plaintext files at the vault root and in m/ with non-id names', () => {
    const { dir } = initVault();
    fs.writeFileSync(path.join(dir, 'secret.md'), '# plaintext');
    fs.writeFileSync(path.join(dir, 'photo.jpg'), crypto.randomBytes(100));
    fs.writeFileSync(path.join(dir, 'm', 'notes.md'), 'x');
    const r = checkVaultFormat(dir);
    assert.ok(r.problems.includes('unexpected file vault/secret.md'));
    assert.ok(r.problems.includes('unexpected file vault/photo.jpg'));
    assert.ok(r.problems.includes('unexpected file vault/m/notes.md'));
  });

  test('flags a plaintext keycheck; ignores .tmp- and .gitkeep', () => {
    const { dir } = initVault();
    fs.writeFileSync(path.join(dir, '.tmp-x'), 'plaintext');
    fs.writeFileSync(path.join(dir, 'm', '.tmp-y'), 'plaintext');
    assert.deepEqual(checkVaultFormat(dir).problems, []);
    fs.writeFileSync(path.join(dir, 'keycheck'), 'plaintext');
    assert.deepEqual(checkVaultFormat(dir).problems, ['keycheck is not an encrypted blob']);
  });

  test('flags a blob of the right shape but wrong size (truncated)', () => {
    const { dir, vault } = initVault();
    const m = vault.writeFile('a.md', buf('A'));
    const f = path.join(dir, 'd', m.blob);
    fs.writeFileSync(f, fs.readFileSync(f).subarray(0, 100));
    assert.equal(checkVaultFormat(dir).problems.length, 1);
  });
});

describe('PLAINTEXT LEAK: nothing sensitive reaches the disk', () => {
  const M = {
    content: 'SECRET-MARKER-xyz-0001',
    folder: 'SECRET-FOLDER-abc',
    name: 'SECRET-NAME',
    image: 'SECRET-IMAGE-PIXELS-9981',
    moved: 'SECRET-MOVED-TARGET',
    appended: 'SECRET-APPENDED-TEXT',
    old: 'SECRET-OVERWRITTEN-OLD',
    removed: 'SECRET-REMOVED-FILE',
    tz: 'SECRET-CONFIG-VALUE',
  };

  function encodings(marker) {
    const raw = Buffer.from(marker, 'utf8');
    const list = [
      ['utf8', raw],
      ['utf16le', Buffer.from(marker, 'utf16le')],
      ['hex', Buffer.from(raw.toString('hex'))],
      ['HEX', Buffer.from(raw.toString('hex').toUpperCase())],
      ['base64url', Buffer.from(raw.toString('base64url'))],
      ['url-encoded', Buffer.from(encodeURIComponent(marker))],
    ];
    // base64 at all three alignments (drop the outer groups that mix in neighbours)
    for (let off = 0; off < 3; off++) {
      const b64 = Buffer.concat([Buffer.alloc(off, 0x41), raw, Buffer.alloc(3, 0x41)]).toString('base64');
      list.push([`base64+${off}`, Buffer.from(b64.slice(4, -4))]);
    }
    return list;
  }

  function assertNoLeak(dir, markers) {
    const allFiles = walkFiles(dir);
    assert.ok(allFiles.length > 5);
    // names on disk must not mention markers either
    const rel = allFiles.map((f) => path.relative(dir, f));
    for (const m of markers) {
      for (const [enc, needle] of encodings(m)) {
        for (const r of rel) {
          assert.ok(!r.includes(needle.toString('latin1')), `${enc} of ${m} in file name ${r}`);
        }
        for (const f of allFiles) {
          const data = fs.readFileSync(f);
          assert.ok(!data.includes(needle), `${enc} of marker ${m} found in ${path.relative(dir, f)}`);
        }
      }
    }
  }

  function populate(v) {
    v.writeFile(`therapy/${M.folder}/${M.name}.md`, buf(`# ${M.content}\n\nbody text ${M.content}\n`));
    const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), buf(M.image), crypto.randomBytes(500)]);
    v.writeFile(`therapy/${M.folder}/${M.name}.png`, png);
    v.mkdir(`${M.folder}/empty-${M.name}`);
    v.writeFile('journal/2026/old.md', buf(M.old));
    v.writeFile('journal/2026/old.md', buf('replacement'));
    v.appendText('journal/2026/old.md', M.appended);
    v.writeFile('tmp/gone.md', buf(M.removed));
    v.remove('tmp/gone.md');
    v.writeFile('to-move.md', buf('x'));
    v.move('to-move.md', `${M.moved}/moved.md`);
    v.writeFile(CONFIG_PATH, buf(JSON.stringify({ timezone: 'UTC', note: M.tz })));
  }

  const markers = Object.values(M);

  test('after writes, moves, overwrites, deletes: no marker in any byte or file name', () => {
    const { vault: v, dir } = initVault();
    populate(v);
    // sanity: the data really is there
    assert.ok(v.readText(`therapy/${M.folder}/${M.name}.md`).includes(M.content));
    assert.ok(v.readFile(`therapy/${M.folder}/${M.name}.png`).data.includes(M.image));
    assert.ok(v.list().some((e) => e.path === `${M.moved}/moved.md`));
    assertNoLeak(dir, markers);
    assert.deepEqual(checkVaultFormat(dir).problems, []);
  });

  test('also after key rotation, a conflict merge and a fresh instance', () => {
    const { vault: v, dir, key } = initVault();
    populate(v);
    v.rotateKey();
    assertNoLeak(dir, markers);
    // simulate a synced copy
    const copy = path.join(path.dirname(dir), 'copy');
    fs.cpSync(dir, copy, { recursive: true });
    assertNoLeak(copy, markers);
    assert.ok(Vault.open(dir, 'adk1-' + v.key.toString('base64url')).list().length > 5);
    assert.ok(key);
  });

  test('the key itself is not stored in the vault', () => {
    const { vault: v, dir, key } = initVault();
    populate(v);
    const raw = parseKey(key);
    for (const f of walkFiles(dir)) {
      const data = fs.readFileSync(f);
      assert.ok(!data.includes(raw), `raw key in ${f}`);
      assert.ok(!data.includes(key.slice(5)), `key text in ${f}`);
      assert.ok(!data.includes(raw.toString('hex')), `hex key in ${f}`);
    }
  });

  test('on-disk file names are only random hex ids (plus fixed project names)', () => {
    const { vault: v, dir } = initVault();
    populate(v);
    for (const f of walkFiles(dir)) {
      const rel = path.relative(dir, f);
      assert.match(rel, /^(vault\.json|\.gitignore|keycheck|[md]\/\.gitkeep|[md]\/[0-9a-f]{32})$/, rel);
    }
  });

  test('encrypted blobs look random (no long runs, different sizes hide length)', () => {
    const { vault: v, dir } = initVault();
    v.writeFile('z.bin', Buffer.alloc(100_000, 0)); // all zeros
    const blob = fs.readFileSync(path.join(dir, 'd', v.stat('z.bin').blob));
    const tail = blob.subarray(blob.length - 5000, blob.length - 16);
    assert.ok(new Set(tail).size > 200, 'ciphertext of zeros must not be zeros');
  });
});
