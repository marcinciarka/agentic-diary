import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  Vault, VaultError, DATA_PAD, checkVaultFormat, validateMeta, CONFIG_PATH, INSTRUCTIONS_PATH, DEFAULT_INSTRUCTIONS, FORMAT, VAULT_GITIGNORE,
} from '../src/vault.js';
import { generateKey, parseKey, padmeLength, encryptBlob, decryptBlob, DiaryKeyError, randomId } from '../src/crypto.js';
import { PathError } from '../src/paths.js';
import { initVault, tmpDir, walkFiles } from './helpers.js';

const buf = (s) => Buffer.from(s);
const paths = (v) => v.list().map((e) => e.path);
const files = (v) => v.list().filter((e) => e.kind === 'file').map((e) => e.path);
const code = (c) => (e) => e instanceof VaultError && e.code === c;
const sleep = (ms) => { const t = Date.now() + ms; while (Date.now() < t); };
const META_FILE_SIZE = 48 + 2048 + 16;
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

  test('overwrite keeps created, gets a NEW meta id and rev, removes old meta and data blobs', () => {
    const { vault: v, dir } = initVault();
    const a = v.writeFile('a.md', buf('one'));
    sleep(5);
    const dBefore = ls(path.join(dir, 'd'));
    const mBefore = ls(path.join(dir, 'm'));
    const b = v.writeFile('a.md', buf('two'));
    assert.equal(b.created, a.created);
    assert.notEqual(b.rev, a.rev);
    assert.notEqual(b.blob, a.blob);
    assert.notEqual(b.id, a.id, 'every write gets a new meta id');
    assert.ok(b.updated > a.updated);
    assert.equal(v.readText('a.md'), 'two');
    assert.ok(!fs.existsSync(path.join(dir, 'm', a.id)), 'old meta blob deleted');
    assert.ok(fs.existsSync(path.join(dir, 'm', b.id)));
    assert.ok(!fs.existsSync(path.join(dir, 'd', a.blob)), 'old data blob deleted');
    assert.equal(ls(path.join(dir, 'd')).length, dBefore.length, 'no leaked data blob');
    assert.equal(ls(path.join(dir, 'm')).length, mBefore.length, 'metadata blob count unchanged');
    assert.equal(v._loadMetas().filter((m) => m.path === 'a.md').length, 1, 'exactly one meta for the path');
    // also visible to a fresh instance
    const v2 = Vault.open(dir, v2key(v));
    assert.equal(v2._loadMetas().filter((m) => m.path === 'a.md').length, 1);
    assert.equal(v2.readText('a.md'), 'two');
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
    const { key: newKey, skipped } = v.rotateKey();
    assert.deepEqual(skipped, []);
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
    for (const f of ls(path.join(dir, 'm'))) assert.equal(fs.statSync(path.join(dir, 'm', f)).size, META_FILE_SIZE, 'meta padding survives rotation');
    // the rotated instance keeps working with the new key
    v.writeFile('after.md', buf('post'));
    assert.equal(Vault.open(dir, newKey).readText('after.md'), 'post');
    assert.equal(checkVaultFormat(dir).problems.length, 0);
  });

  test('uses a given key and leaves no temp directories behind', () => {
    const { vault: v, dir, root } = initVault();
    v.writeFile('a.md', buf('A'));
    const nk = generateKey();
    assert.equal(v.rotateKey(nk).key, nk);
    assert.deepEqual(fs.readdirSync(root), ['vault']);
    assert.equal(Vault.open(dir, nk).readText('a.md'), 'A');
    assert.throws(() => v.rotateKey('bad'), DiaryKeyError);
    assert.deepEqual(fs.readdirSync(root), ['vault']);
  });

  test('no blob from the old key remains', () => {
    const { vault: v, dir, key } = initVault();
    v.writeFile('a.md', buf('A'));
    v.rotateKey();
    const old = parseKey(key);
    for (const f of walkFiles(dir).filter((x) => /\/(m|d)\/[0-9a-f]{32}$/.test(x))) {
      const kind = f.includes('/m/') ? 'meta' : 'data';
      assert.throws(() => decryptBlob(old, kind, path.basename(f), fs.readFileSync(f)));
    }
  });

  test('a missing data blob is skipped with a warning instead of aborting', () => {
    const { vault: v, dir, root } = initVault();
    v.writeFile('good.md', buf('good'));
    const bad = v.writeFile('lost.md', buf('lost'));
    fs.rmSync(path.join(dir, 'd', bad.blob));
    const warnings = [];
    const { key: nk, skipped } = v.rotateKey(undefined, { log: (m) => warnings.push(m) });
    assert.deepEqual(skipped, ['lost.md']);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /lost\.md/);
    const v2 = Vault.open(dir, nk);
    assert.equal(v2.readText('good.md'), 'good');
    assert.equal(v2.stat('lost.md'), null);
    assert.deepEqual(v2.verify().problems, []);
    assert.deepEqual(fs.readdirSync(root), ['vault']);
  });

  test('refuses (code "broken") when a metadata blob cannot be decrypted; leaves nothing behind', () => {
    const { vault: v, dir, root, key } = initVault();
    v.writeFile('a.md', buf('A'));
    fs.writeFileSync(path.join(dir, 'm', randomId()), crypto.randomBytes(2112));
    const before = ls(path.join(dir, 'm')).length;
    assert.throws(() => v.rotateKey(), code('broken'));
    assert.deepEqual(fs.readdirSync(root), ['vault'], 'no .vault-rotate-* directory');
    assert.equal(ls(path.join(dir, 'm')).length, before);
    assert.equal(Vault.open(dir, key).readText('a.md'), 'A', 'vault untouched, old key still works');
  });
});

describe('recoverForeign', () => {
  test('re-encrypts items written under the old key after a rotation elsewhere', () => {
    const { vault: base, dir, root, key: oldKey } = initVault();
    base.writeFile('shared.md', buf('shared'));
    base.close();
    const dirB = path.join(root, 'deviceB');
    fs.cpSync(dir, dirB, { recursive: true });
    // device A rotates
    const a = Vault.open(dir, oldKey);
    const { key: newKey } = a.rotateKey();
    // device B (still on the old key) writes a file, a nested file and a folder
    const b = Vault.open(dirB, oldKey);
    b.writeFile('journal/2026/offline.md', buf('written with the old key'));
    b.writeFile('pic.png', crypto.randomBytes(500));
    b.mkdir('only-b/folder');
    const bPng = b.readFile('pic.png').data;
    // "git merge": bring B's new blobs into A's rotated vault
    const known = new Set([...ls(path.join(dir, 'm')), ...ls(path.join(dir, 'd'))]);
    for (const sub of ['m', 'd']) {
      for (const f of ls(path.join(dirB, sub))) {
        if (!fs.existsSync(path.join(dir, sub, f)) && !known.has(f)) fs.copyFileSync(path.join(dirB, sub, f), path.join(dir, sub, f));
      }
    }
    const v = Vault.open(dir, newKey);
    assert.ok(v.brokenMetas().length > 0, 'foreign metadata shows up as broken');
    assert.throws(() => v.readFile('journal/2026/offline.md'), code('notfound'));
    assert.ok(v.verify().problems.length > 0);
    const recovered = v.recoverForeign(oldKey).recovered;
    assert.ok(recovered.includes('journal/2026/offline.md'));
    assert.ok(recovered.includes('pic.png'));
    const v2 = Vault.open(dir, newKey);
    assert.equal(v2.readText('journal/2026/offline.md'), 'written with the old key');
    assert.ok(v2.readFile('pic.png').data.equals(bPng));
    assert.equal(v2.readText('shared.md'), 'shared');
    assert.equal(v2.stat('only-b/folder').kind, 'folder');
    assert.deepEqual(v2.brokenMetas(), []);
    assert.deepEqual(v2.verify().problems, []);
    assert.deepEqual(v2.verify().orphans, []);
    assert.deepEqual(checkVaultFormat(dir).problems, []);
    // nothing is left that the old key can read
    const old = parseKey(oldKey);
    for (const f of walkFiles(dir).filter((x) => /\/(m|d)\/[0-9a-f]{32}$/.test(x))) {
      const kind = f.includes('/m/') ? 'meta' : 'data';
      assert.throws(() => decryptBlob(old, kind, path.basename(f), fs.readFileSync(f)), `${f} still readable with the old key`);
    }
    // second run is a no-op
    assert.deepEqual(v2.recoverForeign(oldKey).recovered, []);
  });

  test('ignores blobs from a third key; wrong old key recovers nothing; bad key throws', () => {
    const { vault: v, dir } = initVault();
    const third = generateKey();
    const tmp = initVault(third);
    tmp.vault.writeFile('x.md', buf('from another vault'));
    for (const sub of ['m', 'd']) for (const f of ls(path.join(tmp.dir, sub))) fs.copyFileSync(path.join(tmp.dir, sub, f), path.join(dir, sub, f));
    assert.ok(v.brokenMetas().length > 0);
    assert.deepEqual(v.recoverForeign(generateKey()).recovered, []);
    assert.ok(v.brokenMetas().length > 0, 'still broken');
    assert.throws(() => v.recoverForeign('nope').recovered, DiaryKeyError);
    // with the right (third) key it does get imported
    assert.ok(v.recoverForeign(third).recovered.includes('x.md'));
    assert.equal(v.readText('x.md'), 'from another vault');
  });

  test('foreign metadata whose data blob is missing is skipped, not fatal', () => {
    const { vault: v, dir } = initVault();
    const third = generateKey();
    const tmp = initVault(third);
    tmp.vault.writeFile('x.md', buf('data'));
    for (const f of ls(path.join(tmp.dir, 'm'))) fs.copyFileSync(path.join(tmp.dir, 'm', f), path.join(dir, 'm', f));
    assert.deepEqual(v.recoverForeign(third).recovered.filter((p) => p === 'x.md'), []);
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

  test('a conflict copy that both devices renamed stays one copy', () => {
    const { dirA, dirB, a, b } = twoDevices();
    a.writeFile('day.md', buf('from device A'));
    sleep(5);
    b.writeFile('day.md', buf('from device B'));
    merge(dirA, dirB);
    merge(dirB, dirA);
    // Only reading the diary is enough for each device to name the copy, under its own random id.
    const names = files(a);
    assert.deepEqual(files(b), names);
    merge(dirA, dirB);
    merge(dirB, dirA);
    for (const v of [a, b]) {
      assert.deepEqual(files(v), names);
      assert.equal(v.readText(names.find((p) => p.startsWith('day (conflict'))), 'from device A');
      assert.deepEqual(v.verify(), { files: 4, problems: [], orphans: [], temps: [], orphansKept: false });
    }
    assert.deepEqual(ls(path.join(dirA, 'm')), ls(path.join(dirB, 'm')), 'both devices keep the same one');
  });

  test('deleting, overwriting or replacing a file keeps contents that another file still uses', () => {
    // Moved to different names on two devices: after the merge both names share one data blob.
    const shared = () => {
      const { vault: base, dir, key, root } = initVault();
      base.writeFile('box/a.md', buf('only copy'));
      const dirB = path.join(root, 'deviceB');
      fs.cpSync(dir, dirB, { recursive: true });
      base.move('box/a.md', 'box/b.md');
      Vault.open(dirB, key).move('box/a.md', 'c.md');
      merge(dir, dirB);
      return base;
    };
    for (const change of [
      (v) => v.remove('box/b.md'),
      (v) => v.remove('box', { recursive: true }),
      (v) => v.writeFile('box/b.md', buf('new')),
      (v) => { v.writeFile('n.md', buf('new')); v.move('n.md', 'box/b.md', { overwrite: true }); },
    ]) {
      const v = shared();
      change(v);
      assert.equal(v.readText('c.md'), 'only copy', String(change));
      v.remove('c.md');
      assert.deepEqual(v.verify().orphans, [], 'deleted with the last file that uses it');
    }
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

describe('metadata padding', () => {
  const metaSizes = (dir) => ls(path.join(dir, 'm')).map((f) => fs.statSync(path.join(dir, 'm', f)).size);

  test('every m/ file has exactly the same size, whatever it describes', () => {
    const { vault: v, dir } = initVault();
    v.mkdir('f');
    v.writeFile('a.md', buf('x'));
    v.writeFile('journal/2026/11/a-much-longer-entry-name.md', buf('y'.repeat(100_000)));
    v.writeFile('img.png', crypto.randomBytes(10_000));
    const longPath = ['a'.repeat(250), 'b'.repeat(250), 'c'.repeat(250), 'd'.repeat(250), 'file.md'].join('/');
    assert.ok(Buffer.byteLength(longPath) > 1000);
    v.writeFile(longPath, buf('z'));
    v.mkdir('é'.repeat(100) + '/' + 'ü'.repeat(100));
    const sizes = metaSizes(dir);
    assert.ok(sizes.length > 10);
    assert.deepEqual([...new Set(sizes)], [META_FILE_SIZE]);
    assert.equal(META_FILE_SIZE, 2112);
    // the files still read back
    assert.equal(v.readText(longPath), 'z');
  });

  test('padding holds after move, overwrite, config change and for the keycheck-independent m/ set', () => {
    const { vault: v, dir } = initVault();
    v.writeFile('a.md', buf('1'));
    v.writeFile('a.md', buf('2'));
    v.move('a.md', 'x/y/b.md');
    v.move('x', 'z');
    v.appendText('z/y/b.md', 'more');
    assert.deepEqual([...new Set(metaSizes(dir))], [META_FILE_SIZE]);
  });

  test('data blobs are not padded to the metadata size (they use padme)', () => {
    const { vault: v, dir } = initVault();
    const m = v.writeFile('big.bin', crypto.randomBytes(100_000));
    assert.ok(fs.statSync(path.join(dir, 'd', m.blob)).size > 100_000);
  });
});

describe('validateMeta', () => {
  const good = () => ({
    v: 1, kind: 'file', path: 'a/b.md', mime: 'text/markdown; charset=utf-8', size: 3, blob: 'a'.repeat(32), rev: 'b'.repeat(32),
    created: '2026-01-01T00:00:00.000Z', updated: '2026-01-01T00:00:00Z',
  });
  const folder = () => ({ v: 1, kind: 'folder', path: 'a', created: '2026-01-01T00:00:00.000Z', updated: '2026-01-01T00:00:00.000Z' });

  test('accepts well-formed file and folder metadata', () => {
    assert.doesNotThrow(() => validateMeta(good()));
    assert.doesNotThrow(() => validateMeta(folder()));
    assert.equal(validateMeta(good()).path, 'a/b.md');
  });

  test('rejects malformed metadata', () => {
    const bad = [
      null, undefined, 'str', 5, [], [good()],
      { ...good(), kind: 'symlink' }, { ...good(), kind: undefined },
      { ...good(), path: undefined }, { ...good(), path: 5 }, { ...good(), path: '../x' }, { ...good(), path: '/abs.md' },
      { ...good(), path: 'a//b.md' }, { ...good(), path: 'a\\b.md' }, { ...good(), path: '' }, { ...good(), path: 'a‮b' }, { ...good(), path: 'con.txt' },
      { ...good(), created: 'yesterday' }, { ...good(), updated: undefined }, { ...good(), created: 1700000000000 }, { ...folder(), updated: '2026-01-01' },
      { ...good(), blob: 'xyz' }, { ...good(), blob: 'A'.repeat(32) }, { ...good(), blob: undefined }, { ...good(), blob: '../../etc/passwd' },
      { ...good(), rev: 'nothex' }, { ...good(), rev: undefined },
      { ...good(), size: -1 }, { ...good(), size: 1.5 }, { ...good(), size: '3' }, { ...good(), size: Number.MAX_SAFE_INTEGER + 2 },
      { ...good(), mime: 5 }, { ...good(), mime: 'x'.repeat(101) },
    ];
    for (const m of bad) assert.throws(() => validateMeta(m), Error, JSON.stringify(m));
  });

  test('malformed (but correctly encrypted) metadata is "broken", never crashes list()', () => {
    const { vault: v, dir, key } = initVault();
    v.writeFile('ok.md', buf('fine'));
    const k = parseKey(key);
    const evil = [
      { ...good(), path: '../../escape.md' }, { ...good(), kind: 'weird' }, { ...good(), blob: '../x' }, [], 'string', null,
      { ...good(), size: 'big' }, { kind: 'file' },
    ];
    const ids = evil.map((m) => {
      const id = randomId();
      fs.writeFileSync(path.join(dir, 'm', id), encryptBlob(k, 'meta', id, Buffer.from(JSON.stringify(m)), { minPadded: 2048 }));
      return id;
    });
    // also: valid JSON/shape but not JSON at all
    const nj = randomId();
    fs.writeFileSync(path.join(dir, 'm', nj), encryptBlob(k, 'meta', nj, Buffer.from('not json{'), { minPadded: 2048 }));
    ids.push(nj);
    let listed;
    assert.doesNotThrow(() => { listed = v.list(); });
    assert.deepEqual(listed.map((e) => e.path).filter((p) => !p.startsWith('.diary')), ['ok.md']);
    const broken = v.brokenMetas().map((b) => b.id).sort();
    assert.deepEqual(broken, ids.sort());
    assert.ok(v.verify().problems.length >= ids.length);
    assert.equal(v.readText('ok.md'), 'fine');
    assert.deepEqual(v.search('fine').map((r) => r.path), ['ok.md']);
    assert.doesNotThrow(() => v.stat('ok.md'));
    assert.doesNotThrow(() => v.writeFile('new.md', buf('still writable')));
  });
});

describe('verify --fix with broken metadata', () => {
  test('orphans are KEPT (orphansKept) while broken metadata exists', () => {
    const { vault: v, dir } = initVault();
    v.writeFile('a.md', buf('A'));
    const oid = randomId();
    fs.writeFileSync(path.join(dir, 'd', oid), encryptBlob(v.key, 'data', oid, buf('maybe referenced by foreign meta')));
    fs.writeFileSync(path.join(dir, 'm', randomId()), crypto.randomBytes(2112));
    fs.writeFileSync(path.join(dir, 'm', '.tmp-x'), 'tmp');
    const r = v.verify({ fix: true });
    assert.deepEqual(r.orphans, [oid]);
    assert.equal(r.orphansKept, true);
    assert.ok(fs.existsSync(path.join(dir, 'd', oid)), 'orphan not deleted');
    assert.ok(!fs.existsSync(path.join(dir, 'm', '.tmp-x')), 'temp files are still cleaned');
    assert.ok(r.problems.length >= 1);
  });

  test('orphansKept is false without --fix or without broken metadata', () => {
    const { vault: v, dir } = initVault();
    const oid = randomId();
    fs.writeFileSync(path.join(dir, 'd', oid), encryptBlob(v.key, 'data', oid, buf('o')));
    assert.equal(v.verify().orphansKept, false);
    assert.equal(v.verify({ fix: true }).orphansKept, false);
    assert.ok(!fs.existsSync(path.join(dir, 'd', oid)));
    fs.writeFileSync(path.join(dir, 'm', randomId()), crypto.randomBytes(2112));
    assert.equal(v.verify().orphansKept, false, 'only meaningful with fix');
  });
});

describe('checkVaultFormat: fixed files and structure', () => {
  test('VAULT_GITIGNORE export matches the file written by init', () => {
    const { dir } = initVault();
    assert.equal(fs.readFileSync(path.join(dir, '.gitignore'), 'utf8'), VAULT_GITIGNORE);
    assert.equal(fs.readFileSync(path.join(dir, 'vault.json'), 'utf8'), JSON.stringify(FORMAT, null, 2) + '\n');
    assert.match(VAULT_GITIGNORE, /^\*\n/);
  });

  test('missing or altered vault.json / .gitignore', () => {
    const { dir } = initVault();
    fs.rmSync(path.join(dir, 'vault.json'));
    fs.rmSync(path.join(dir, '.gitignore'));
    assert.deepEqual(checkVaultFormat(dir).problems, ['vault/vault.json is missing', 'vault/.gitignore is missing']);
    fs.writeFileSync(path.join(dir, 'vault.json'), '{"format":"agentic-diary","version":1}');
    fs.writeFileSync(path.join(dir, '.gitignore'), VAULT_GITIGNORE + '!secret.md\n');
    assert.deepEqual(checkVaultFormat(dir).problems, ['vault/vault.json has unexpected content', 'vault/.gitignore has unexpected content']);
    fs.writeFileSync(path.join(dir, 'vault.json'), JSON.stringify(FORMAT, null, 2) + '\n');
    fs.writeFileSync(path.join(dir, '.gitignore'), VAULT_GITIGNORE);
    assert.deepEqual(checkVaultFormat(dir).problems, []);
  });

  test('.gitkeep files must be empty', () => {
    const { dir } = initVault();
    fs.writeFileSync(path.join(dir, 'm', '.gitkeep'), 'PLAINTEXT SMUGGLED IN A GITKEEP');
    fs.writeFileSync(path.join(dir, 'd', '.gitkeep'), 'x');
    assert.deepEqual(checkVaultFormat(dir).problems.sort(), ['vault/d/.gitkeep must be empty', 'vault/m/.gitkeep must be empty']);
  });

  test('subdirectories and non-regular files in m/ or d/ are problems (no crash)', () => {
    const { dir } = initVault();
    fs.mkdirSync(path.join(dir, 'm', 'subdir'));
    fs.mkdirSync(path.join(dir, 'd', 'a'.repeat(32)));
    fs.symlinkSync('/etc/hostname', path.join(dir, 'm', 'b'.repeat(32)));
    fs.symlinkSync(path.join(dir, 'keycheck'), path.join(dir, 'd', 'c'.repeat(32)));
    let r;
    assert.doesNotThrow(() => { r = checkVaultFormat(dir); });
    assert.deepEqual(r.problems.sort(), [
      `vault/d/${'a'.repeat(32)} is not a regular file`,
      `vault/d/${'c'.repeat(32)} is not a regular file`,
      `vault/m/${'b'.repeat(32)} is not a regular file`,
      'vault/m/subdir is not a regular file',
    ]);
  });

  test('extra directories at the vault root, and m/ or d/ being plain files', () => {
    const { dir } = initVault();
    fs.mkdirSync(path.join(dir, 'extra'));
    assert.ok(checkVaultFormat(dir).problems.includes('unexpected folder vault/extra'));
    const { dir: d2 } = initVault();
    fs.rmSync(path.join(d2, 'm'), { recursive: true });
    fs.writeFileSync(path.join(d2, 'm'), 'x');
    let r;
    assert.doesNotThrow(() => { r = checkVaultFormat(d2); });
    assert.ok(r.problems.includes('unexpected file vault/m'));
  });

  test('keycheck as a directory or symlink is a problem', () => {
    const { dir } = initVault();
    fs.rmSync(path.join(dir, 'keycheck'));
    fs.mkdirSync(path.join(dir, 'keycheck'));
    let r;
    assert.doesNotThrow(() => { r = checkVaultFormat(dir); });
    assert.ok(r.problems.length >= 1);
  });
});

test('search: all words must occur in the file, in any order', () => {
  const { vault } = initVault();
  vault.writeFile('a.md', Buffer.from('Lunch with Anna\nat the new café\n'));
  vault.writeFile('b.md', Buffer.from('Anna only\n'));
  const res = vault.search('café anna');
  assert.deepEqual([...new Set(res.map((r) => r.path))], ['a.md']);
  assert.deepEqual(res.map((r) => r.line), [1, 2]);
  assert.equal(vault.search('anna').filter((r) => r.line).length, 2);
  assert.deepEqual(vault.search('   '), []);
});

describe('data blob minimum size', () => {
  test('small files all get a 4 KiB blob, larger ones grow, all read back', () => {
    assert.equal(padmeLength(DATA_PAD), DATA_PAD);
    const { dir, vault } = initVault();
    const sizes = {};
    for (const n of [0, 1, 4092, 4093]) {
      const before = new Set(ls(path.join(dir, 'd')));
      const data = Buffer.alloc(n, 97);
      vault.writeFile(`f${n}.txt`, data);
      const [id] = ls(path.join(dir, 'd')).filter((x) => !before.has(x));
      sizes[n] = fs.statSync(path.join(dir, 'd', id)).size;
      assert.deepEqual(vault.readFile(`f${n}.txt`).data, data);
    }
    assert.equal(sizes[0], 48 + DATA_PAD + 16);
    assert.equal(sizes[1], sizes[0]);
    assert.equal(sizes[4092], sizes[0]);
    assert.ok(sizes[4093] > sizes[0]);
    assert.deepEqual(checkVaultFormat(dir).problems, []);
  });
});
