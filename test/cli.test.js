import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Vault } from '../src/vault.js';
import { generateKey } from '../src/crypto.js';
import { initVault, runCli, tmpDir, git, initGitRepo, walkFiles, ROOT } from './helpers.js';

const KEY_RE = /adk1-[A-Za-z0-9_-]{43}/g;
const KEY_ALLOWED = new Set(['init', 'rotate-key', 'keygen']);
const LOG = []; // every CLI run, to check afterwards that the key never leaks

/** Run the CLI against a context created by initVault(). */
function run(ctx, args, opts = {}) {
  const r = runCli(args, { vault: ctx.dir, key: ctx.key, ...opts });
  LOG.push({ key: opts.key ?? ctx.key, args, out: r.stdout + r.stderr });
  return r;
}

function ctxWithUtc() {
  const ctx = initVault();
  const r = run(ctx, ['config', 'timezone', 'UTC']);
  assert.equal(r.code, 0, r.stderr);
  ctx.vault.cache.clear();
  return ctx;
}

const today = (ctx) => run(ctx, ['today', '--path']).stdout.trim();
const cat = (ctx, p) => run(ctx, ['cat', p]).stdout;

describe('init / keygen / help', () => {
  test('init prints a key that opens the new vault', () => {
    const dir = path.join(tmpDir(), 'v');
    const r = runCli(['init'], { vault: dir });
    assert.equal(r.code, 0, r.stderr);
    const keys = [...new Set(r.stdout.match(KEY_RE))];
    assert.equal(keys.length, 1);
    assert.ok(Vault.open(dir, keys[0]));
    assert.match(r.stdout, /Created a new encrypted vault/);
    assert.equal(r.stderr, '');
  });

  test('init refuses an existing vault', () => {
    const ctx = initVault();
    const r = runCli(['init'], { vault: ctx.dir });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /already exists/);
    assert.ok(!r.stdout.match(KEY_RE));
  });

  test('init --key uses the given key; invalid --key fails', () => {
    const dir = path.join(tmpDir(), 'v');
    const k = generateKey();
    const r = runCli(['init', '--key', k], { vault: dir });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.includes(k));
    assert.ok(Vault.open(dir, k));
    const bad = runCli(['init', '--key', 'nope'], { vault: path.join(tmpDir(), 'w') });
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /Invalid diary key/);
  });

  test('keygen prints a valid, fresh key and needs no vault', () => {
    const a = runCli(['keygen']);
    const b = runCli(['keygen']);
    assert.equal(a.code, 0);
    assert.match(a.stdout.trim(), /^adk1-[A-Za-z0-9_-]{43}$/);
    assert.notEqual(a.stdout, b.stdout);
  });

  test('no command and --help/help print usage with exit 0; unknown command exits 2', () => {
    for (const args of [[], ['help'], ['--help'], ['-h']]) {
      const r = runCli(args);
      assert.equal(r.code, 0, JSON.stringify(args));
      assert.match(r.stdout, /Usage: diary <command>/);
    }
    const u = runCli(['frobnicate']);
    assert.equal(u.code, 2);
    assert.match(u.stderr, /Unknown command "frobnicate"/);
    assert.equal(u.stdout, '');
  });

  test('unknown option exits 1 with a message; --key rejected on other commands', () => {
    const ctx = initVault();
    const r = run(ctx, ['ls', '--bogus']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /diary:/);
    const k = run(ctx, ['ls', '--key', generateKey()]);
    assert.equal(k.code, 2);
    assert.match(k.stderr, /only accepted by init and rotate-key/);
  });
});

describe('key / vault errors', () => {
  test('missing key: clear error, exit 1, nothing on stdout', () => {
    const ctx = initVault();
    for (const args of [['ls'], ['today'], ['note', 'x'], ['cat', 'a.md'], ['verify'], ['context']]) {
      const r = runCli(args, { vault: ctx.dir });
      assert.equal(r.code, 1, args.join(' '));
      assert.match(r.stderr, /DIARY_KEY is not set/);
      assert.equal(r.stdout, '');
    }
  });

  test('wrong key and malformed key', () => {
    const ctx = initVault();
    const wrong = generateKey();
    const r1 = runCli(['ls'], { vault: ctx.dir, key: wrong });
    assert.equal(r1.code, 1);
    assert.match(r1.stderr, /Wrong diary key/);
    assert.ok(!(r1.stdout + r1.stderr).includes(wrong));
    const bad = ctx.key + 'X';
    const r2 = runCli(['ls'], { vault: ctx.dir, key: bad });
    assert.equal(r2.code, 1);
    assert.match(r2.stderr, /Invalid diary key/);
    assert.ok(!(r2.stdout + r2.stderr).includes(ctx.key));
  });

  test('no vault -> exit 1 with hint', () => {
    const r = runCli(['ls'], { vault: path.join(tmpDir(), 'nope'), key: generateKey() });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /No vault found/);
    assert.match(r.stderr, /diary init/);
  });

  test('DIARY_KEY_FILE works (and warns when group/world readable)', () => {
    const ctx = initVault();
    const dir = tmpDir();
    const f = path.join(dir, 'key');
    fs.writeFileSync(f, ctx.key + '\n', { mode: 0o600 });
    fs.chmodSync(f, 0o600);
    const r = runCli(['ls'], { vault: ctx.dir, env: { DIARY_KEY_FILE: f } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, '');
    fs.chmodSync(f, 0o644);
    const w = runCli(['ls'], { vault: ctx.dir, env: { DIARY_KEY_FILE: f } });
    assert.equal(w.code, 0);
    assert.match(w.stderr, /readable by other users/);
    assert.ok(!(w.stdout + w.stderr).includes(ctx.key));
    const missing = runCli(['ls'], { vault: ctx.dir, env: { DIARY_KEY_FILE: path.join(dir, 'absent') } });
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /Cannot read DIARY_KEY_FILE/);
  });

  test('DIARY_KEY takes precedence over DIARY_KEY_FILE', () => {
    const ctx = initVault();
    const f = path.join(tmpDir(), 'key');
    fs.writeFileSync(f, generateKey(), { mode: 0o600 });
    const r = runCli(['ls'], { vault: ctx.dir, key: ctx.key, env: { DIARY_KEY_FILE: f } });
    assert.equal(r.code, 0, r.stderr);
  });

  test('status reports key state without printing it', () => {
    const ctx = initVault();
    const ok = run(ctx, ['status']);
    assert.equal(ok.code, 0);
    assert.match(ok.stdout, /Key:\s+OK/);
    assert.match(ok.stdout, /Files:\s+2 in 1 folders/);
    const nokey = runCli(['status'], { vault: ctx.dir });
    assert.match(nokey.stdout, /Key:\s+not set/);
    const bad = runCli(['status'], { vault: ctx.dir, key: generateKey() });
    assert.match(bad.stdout, /Wrong diary key/);
    const novault = runCli(['status'], { vault: path.join(tmpDir(), 'x'), key: ctx.key });
    assert.match(novault.stdout, /not initialised/);
    assert.ok(!(ok.stdout + nokey.stdout + bad.stdout + novault.stdout).includes(ctx.key));
  });
});

describe('notes and today', () => {
  test('note creates today\'s entry with heading and "## HH:MM"', () => {
    const ctx = ctxWithUtc();
    const p = today(ctx);
    assert.match(p, /^journal\/\d{4}\/\d{2}\/\d{4}-\d{2}-\d{2}\.md$/);
    assert.match(run(ctx, ['today']).stdout, /\(not created yet\)/);
    const r = run(ctx, ['note', 'Went', 'for', 'a', 'walk']);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), `Added to ${p}`);
    const text = cat(ctx, p);
    assert.match(text, /^# \w+,? \d{1,2} \w+ \d{4}\n/);
    assert.match(text, /\n## \d{2}:\d{2}\n\nWent for a walk\n$/);
    assert.match(run(ctx, ['today']).stdout, /Went for a walk/);
  });

  test('second note appends under a new time heading, keeping a single title', () => {
    const ctx = ctxWithUtc();
    run(ctx, ['note', 'first']);
    run(ctx, ['note', 'second']);
    const text = cat(ctx, today(ctx));
    assert.equal(text.match(/^# /gm).length, 1);
    assert.equal(text.match(/^## \d{2}:\d{2}$/gm).length, 2);
    assert.ok(text.indexOf('first') < text.indexOf('second'));
  });

  test('note via stdin (multi-line, unicode), --text, --no-time', () => {
    const ctx = ctxWithUtc();
    run(ctx, ['note'], { input: 'line one\nline two — żółć\n' });
    run(ctx, ['note', '--text', 'via flag']);
    run(ctx, ['note', '--no-time', 'bare']);
    const text = cat(ctx, today(ctx));
    assert.ok(text.includes('line one\nline two — żółć'));
    assert.ok(text.includes('via flag'));
    assert.match(text, /\n\nbare\n$/);
    assert.equal(text.match(/^## \d{2}:\d{2}$/gm).length, 2, 'no heading for --no-time');
  });

  test('note with no text and empty stdin is a usage error (exit 2) and writes nothing', () => {
    const ctx = ctxWithUtc();
    const r = run(ctx, ['note']);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /No text given/);
    assert.match(run(ctx, ['today']).stdout, /not created yet/);
  });

  test('note --date for another day (no time heading), alias "add"', () => {
    const ctx = ctxWithUtc();
    run(ctx, ['add', '--date', '2020-01-02', 'old news']);
    const p = 'journal/2020/01/2020-01-02.md';
    assert.match(cat(ctx, p), /old news/);
    assert.ok(!/## \d\d:\d\d/.test(cat(ctx, p)));
    assert.equal(run(ctx, ['today', '--date', '2020-01-02', '--path']).stdout.trim(), p);
  });

  test('respects configured timezone and dailyPath', () => {
    const ctx = ctxWithUtc();
    assert.equal(run(ctx, ['config', 'dailyPath', 'days/{YYYY}-{MM}-{DD}.md']).code, 0);
    assert.match(today(ctx), /^days\/\d{4}-\d{2}-\d{2}\.md$/);
    run(ctx, ['note', 'x']);
    assert.match(run(ctx, ['ls', 'days']).stdout, /\d{4}-\d{2}-\d{2}\.md/);
  });

  test('context prints instructions, settings, folders and recent entries', () => {
    const ctx = ctxWithUtc();
    run(ctx, ['note', 'remember the milk']);
    run(ctx, ['mkdir', 'projects/alpha']);
    const r = run(ctx, ['context']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /# Diary context/);
    assert.match(r.stdout, /Personal instructions/);
    assert.match(r.stdout, /"dailyPath"/);
    assert.match(r.stdout, /- projects\/alpha\//);
    assert.match(r.stdout, /remember the milk/);
    assert.ok(!/- \.diary\//.test(r.stdout), '.diary folder is hidden from the folder list');
    const none = run(ctx, ['context', '--days', '0']);
    assert.ok(!none.stdout.includes('remember the milk'));
  });
});

describe('write / append / cat', () => {
  test('write via --text and via stdin; --create-only', () => {
    const ctx = initVault();
    let r = run(ctx, ['write', 'a/b.md', '--text', 'hello']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Wrote a\/b\.md \(5 B\)/);
    assert.equal(cat(ctx, 'a/b.md'), 'hello');
    r = run(ctx, ['write', 'a/b.md'], { input: 'from stdin\nsecond line\n' });
    assert.equal(r.code, 0);
    assert.equal(cat(ctx, 'a/b.md'), 'from stdin\nsecond line\n');
    r = run(ctx, ['write', 'a/b.md', '--text', 'again', '--create-only']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /already exists/);
    assert.equal(cat(ctx, 'a/b.md'), 'from stdin\nsecond line\n');
  });

  test('write usage errors and bad paths', () => {
    const ctx = initVault();
    assert.equal(run(ctx, ['write']).code, 2);
    const r = run(ctx, ['write', '../evil.md', '--text', 'x']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /not allowed/);
    assert.equal(run(ctx, ['write', 'a:b.md', '--text', 'x']).code, 1);
  });

  test('append creates then appends (arg and stdin)', () => {
    const ctx = initVault();
    assert.equal(run(ctx, ['append', 'log.md', 'one']).code, 0);
    assert.equal(run(ctx, ['append', 'log.md'], { input: 'two\n' }).code, 0);
    assert.equal(run(ctx, ['append', 'log.md', '--text', 'three']).code, 0);
    assert.equal(cat(ctx, 'log.md'), 'one\n\ntwo\n\nthree\n');
    assert.equal(run(ctx, ['append']).code, 2);
  });

  test('cat: several files get separators, missing file fails, binary is not dumped', () => {
    const ctx = initVault();
    run(ctx, ['write', 'a.md', '--text', 'AAA']);
    run(ctx, ['write', 'b.md', '--text', 'BBB\n']);
    const r = run(ctx, ['cat', 'a.md', 'b.md']);
    assert.equal(r.stdout, '----- a.md -----\nAAA\n----- b.md -----\nBBB\n');
    const missing = run(ctx, ['cat', 'nope.md']);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /No such file/);
    assert.equal(run(ctx, ['cat']).code, 2);
    ctx.vault.writeFile('img.png', Buffer.from('PNGDATA-RAW'));
    const bin = run(ctx, ['cat', 'img.png']);
    assert.match(bin.stdout, /binary/);
    assert.ok(!bin.stdout.includes('PNGDATA-RAW'));
    assert.equal(run(ctx, ['cat', '--raw', 'img.png']).stdout, 'PNGDATA-RAW');
    assert.equal(run(ctx, ['show', 'a.md']).stdout, 'AAA', 'alias show');
    assert.equal(run(ctx, ['cat', 'journal']).code, 1, 'folder');
  });
});

describe('ls / tree / recent / search', () => {
  function populated() {
    const ctx = initVault();
    for (const [p, t] of [
      ['journal/2026/01/a.md', 'alpha entry\nwith Needle inside'],
      ['journal/2026/02/b.md', 'beta entry'],
      ['projects/x/plan.md', 'the plan has a needle too'],
      ['top.md', 'top level'],
    ]) assert.equal(run(ctx, ['write', p, '--text', t]).code, 0);
    run(ctx, ['mkdir', 'empty']);
    return ctx;
  }

  test('ls root, folder, recursive, file, empty, missing, json', () => {
    const ctx = populated();
    const root = run(ctx, ['ls']).stdout.split('\n');
    assert.ok(root.includes('journal/') && root.includes('projects/') && root.includes('empty/'));
    assert.ok(root.some((l) => /^top\.md {2}\d+ B {2}\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(l)), root.join('|'));
    assert.ok(!root.some((l) => l.includes('journal/2026')), 'not recursive');
    assert.deepEqual(run(ctx, ['ls', 'journal/2026']).stdout.trim().split('\n'), ['01/', '02/']);
    const rec = run(ctx, ['ls', '-r', 'journal']).stdout;
    assert.match(rec, /^journal\/2026\/01\/a\.md/m);
    assert.match(rec, /^journal\/2026\/$/m);
    assert.equal(run(ctx, ['ls', 'empty']).stdout.trim(), '(empty)');
    const missing = run(ctx, ['ls', 'nope']);
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /No such folder/);
    assert.match(run(ctx, ['ls', 'top.md']).stdout, /^top\.md/);
    const json = JSON.parse(run(ctx, ['ls', '--json', 'journal/2026/01']).stdout);
    assert.equal(json.length, 1);
    assert.equal(json[0].path, 'journal/2026/01/a.md');
    assert.equal(json[0].kind, 'file');
    assert.equal(json[0].size, 'alpha entry\nwith Needle inside'.length);
    assert.deepEqual(Object.keys(json[0]).sort(), ['created', 'kind', 'mime', 'path', 'size', 'updated']);
    assert.equal(run(ctx, ['list', 'empty']).code, 0, 'alias list');
  });

  test('tree', () => {
    const ctx = populated();
    const out = run(ctx, ['tree']).stdout;
    assert.match(out, /^\.\n/);
    assert.match(out, /├── empty\/\n/);
    assert.match(out, /│\s+└── 02\/\n/);
    assert.match(out, /└── top\.md$/m);
    // folders sort before files
    assert.ok(out.indexOf('journal/') < out.indexOf('top.md'));
    const sub = run(ctx, ['tree', 'journal/2026']).stdout;
    assert.match(sub, /^journal\/2026\/\n├── 01\/\n│   └── a\.md\n└── 02\/\n    └── b\.md\n$/);
    assert.match(run(ctx, ['tree', 'empty']).stdout, /\(empty\)/);
  });

  test('recent lists newest first, hides .diary, honours --limit', () => {
    const ctx = populated();
    const lines = run(ctx, ['recent']).stdout.trim().split('\n');
    assert.equal(lines.length, 4);
    assert.ok(lines.every((l) => /^\d{4}-\d{2}-\d{2} \d{2}:\d{2} {2}\S/.test(l)));
    assert.ok(!lines.some((l) => l.includes('.diary')));
    assert.equal(run(ctx, ['recent', '--limit', '2']).stdout.trim().split('\n').length, 2);
    assert.match(run(initVault(), ['recent']).stdout, /no entries yet/);
  });

  test('search: case-insensitive, regex, --in, --json, names, no matches', () => {
    const ctx = populated();
    const s = run(ctx, ['search', 'NEEDLE']).stdout.trim().split('\n').sort();
    assert.deepEqual(s, ['journal/2026/01/a.md:2: with Needle inside', 'projects/x/plan.md:1: the plan has a needle too']);
    assert.equal(run(ctx, ['search', 'needle', '--in', 'projects']).stdout.trim(), 'projects/x/plan.md:1: the plan has a needle too');
    assert.match(run(ctx, ['search', '^beta\\s+entry$', '--regex']).stdout, /journal\/2026\/02\/b\.md:1: beta entry/);
    assert.equal(run(ctx, ['search', 'zzzzzz']).stdout.trim(), 'No matches.');
    assert.match(run(ctx, ['search', 'plan.md']).stdout, /projects\/x\/plan\.md \(name match\)/);
    const json = JSON.parse(run(ctx, ['search', 'needle', '--json']).stdout);
    assert.equal(json.length, 2);
    assert.deepEqual(Object.keys(json[0]).sort(), ['line', 'path', 'snippet']);
    assert.equal(run(ctx, ['search', 'two', 'words', '--in', 'journal']).stdout.trim(), 'No matches.');
    assert.equal(run(ctx, ['search']).code, 2);
    assert.equal(run(ctx, ['find', 'beta']).code, 0, 'alias find');
  });
});

describe('attach / import / export', () => {
  test('attach --move deletes the plaintext source', () => {
    const ctx = initVault();
    const dir = tmpDir();
    const src = path.join(dir, 'photo.jpg');
    fs.writeFileSync(src, 'FAKE-JPEG-BYTES');
    const r = run(ctx, ['attach', src, 'journal/2026/11', '--move']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Encrypted .*photo\.jpg → journal\/2026\/11\/photo\.jpg/);
    assert.match(r.stdout, /Removed plaintext/);
    assert.equal(fs.existsSync(src), false);
    assert.equal(run(ctx, ['cat', '--raw', 'journal/2026/11/photo.jpg']).stdout, 'FAKE-JPEG-BYTES');
    assert.equal(ctx.vault.stat('journal/2026/11/photo.jpg').mime, 'image/jpeg');
  });

  test('attach without --move keeps the source; exact destination path; several files; refuses overwrite', () => {
    const ctx = initVault();
    const dir = tmpDir();
    const a = path.join(dir, 'a.png');
    const b = path.join(dir, 'b.txt');
    fs.writeFileSync(a, 'AAA');
    fs.writeFileSync(b, 'BBB');
    assert.equal(run(ctx, ['attach', a, 'pics/renamed.png']).code, 0);
    assert.ok(fs.existsSync(a));
    assert.equal(run(ctx, ['cat', '--raw', 'pics/renamed.png']).stdout, 'AAA');
    assert.equal(run(ctx, ['attach', a, b, 'multi']).code, 0);
    assert.equal(cat(ctx, 'multi/b.txt'), 'BBB');
    assert.ok(ctx.vault.stat('multi/a.png'));
    const again = run(ctx, ['attach', a, 'pics/renamed.png']);
    assert.equal(again.code, 1);
    assert.match(again.stderr, /already exists/);
    assert.equal(run(ctx, ['attach', a, 'pics/renamed.png', '--force']).code, 0);
    assert.equal(run(ctx, ['attach', a]).code, 2);
    const missing = run(ctx, ['attach', path.join(dir, 'none.png'), 'x']);
    assert.equal(missing.code, 1);
  });

  test('attach --move keeps the source when encryption fails', () => {
    const ctx = initVault();
    const src = path.join(tmpDir(), 'a.png');
    fs.writeFileSync(src, 'AAA');
    run(ctx, ['write', 'dest/a.png', '--text', 'existing']);
    const r = run(ctx, ['attach', src, 'dest', '--move']);
    assert.equal(r.code, 1);
    assert.ok(fs.existsSync(src), 'source must survive a failed attach');
  });

  test('import encrypts a directory tree, skipping .git', () => {
    const ctx = initVault();
    const src = tmpDir();
    fs.mkdirSync(path.join(src, 'sub'));
    fs.mkdirSync(path.join(src, '.git'));
    fs.writeFileSync(path.join(src, 'one.md'), 'one');
    fs.writeFileSync(path.join(src, 'sub', 'two.md'), 'two');
    fs.writeFileSync(path.join(src, '.git', 'config'), 'nope');
    const r = run(ctx, ['import', src, 'imported']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Imported 2 of 2 file\(s\) into imported\//);
    assert.equal(cat(ctx, 'imported/sub/two.md'), 'two');
    assert.equal(ctx.vault.stat('imported/.git'), null);
    assert.ok(fs.existsSync(path.join(src, 'one.md')), 'originals untouched');
    assert.equal(run(ctx, ['import']).code, 2);
  });

  test('export decrypts a file and a folder outside the project', () => {
    const ctx = initVault();
    run(ctx, ['write', 'f/a.md', '--text', 'AAA']);
    run(ctx, ['write', 'f/s/b.md', '--text', 'BBB']);
    const out = tmpDir();
    let r = run(ctx, ['export', 'f/a.md', path.join(out, 'single.md')]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(fs.readFileSync(path.join(out, 'single.md'), 'utf8'), 'AAA');
    r = run(ctx, ['export', 'f', path.join(out, 'tree')]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Exported 2 decrypted file/);
    assert.equal(fs.readFileSync(path.join(out, 'tree', 'a.md'), 'utf8'), 'AAA');
    assert.equal(fs.readFileSync(path.join(out, 'tree', 's', 'b.md'), 'utf8'), 'BBB');
    assert.equal(fs.statSync(path.join(out, 'single.md')).mode & 0o077, 0, 'private permissions');
    assert.equal(run(ctx, ['export', 'nope', path.join(out, 'x')]).code, 1);
    assert.equal(run(ctx, ['export', 'f']).code, 2);
  });

  test('export refuses to write inside the project dir without --force', () => {
    const ctx = initVault();
    run(ctx, ['write', 'a.md', '--text', 'SECRET-EXPORT-CHECK']);
    for (const target of [path.join(ROOT, 'exported-by-test.md'), path.join(ROOT, 'src', 'nested', 'x.md'), path.join(ROOT, 'vault', 'a.md')]) {
      const r = run(ctx, ['export', 'a.md', target]);
      assert.equal(r.code, 2, target);
      assert.match(r.stderr, /Refusing to write decrypted files inside the project/);
      assert.equal(fs.existsSync(target), false, `${target} must not exist`);
    }
    // relative paths resolve against cwd: running from inside the project is also refused
    const rel = run(ctx, ['export', 'a.md', 'rel-export.md'], { cwd: ROOT });
    assert.equal(rel.code, 2);
    assert.equal(fs.existsSync(path.join(ROOT, 'rel-export.md')), false);
    // ...but a sibling directory whose name merely starts with the project dir name is fine
    const sibling = tmpDir(path.basename(ROOT) + '-sibling-');
    assert.equal(run(ctx, ['export', 'a.md', path.join(sibling, 'a.md')]).code, 0);
  });
});

describe('organising', () => {
  test('mkdir, mv (rename, into folder, folder), rm, rm -r', () => {
    const ctx = initVault();
    assert.match(run(ctx, ['mkdir', 'x/y', 'z']).stdout, /Created x\/y\/\nCreated z\//);
    run(ctx, ['write', 'x/y/a.md', '--text', 'A']);
    let r = run(ctx, ['mv', 'x/y/a.md', 'z']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Moved x\/y\/a\.md → z/);
    assert.equal(cat(ctx, 'z/a.md'), 'A');
    r = run(ctx, ['mv', 'z', 'renamed']);
    assert.equal(r.code, 0);
    assert.equal(cat(ctx, 'renamed/a.md'), 'A');
    assert.equal(run(ctx, ['move', 'nope', 'x']).code, 1);
    assert.equal(run(ctx, ['mv', 'a']).code, 2);
    run(ctx, ['write', 'renamed/b.md', '--text', 'B']);
    r = run(ctx, ['mv', 'renamed/b.md', 'renamed/a.md']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Destination exists/);
    assert.equal(run(ctx, ['mv', 'renamed/b.md', 'renamed/a.md', '--force']).code, 0);
    assert.equal(cat(ctx, 'renamed/a.md'), 'B');
    // rm
    assert.equal(run(ctx, ['rm', 'renamed']).code, 1, 'non-empty folder needs -r');
    assert.match(run(ctx, ['rm', 'renamed']).stderr, /not empty/i);
    assert.equal(cat(ctx, 'renamed/a.md'), 'B');
    assert.equal(run(ctx, ['rm', 'renamed/a.md']).stdout.trim(), 'Deleted renamed/a.md');
    assert.equal(run(ctx, ['rm', '-r', 'x', 'renamed']).code, 0);
    assert.equal(ctx.vault.stat('x'), null);
    assert.equal(ctx.vault.stat('renamed'), null);
    assert.equal(run(ctx, ['delete', 'nope']).code, 1);
    assert.equal(run(ctx, ['rm']).code, 2);
  });
});

describe('config', () => {
  test('show, set timezone (valid), reject invalid zone, set JSON values', () => {
    const ctx = initVault();
    const shown = JSON.parse(run(ctx, ['config']).stdout);
    assert.equal(shown.recentDays, 7);
    let r = run(ctx, ['config', 'timezone', 'Asia/Tokyo']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Set timezone = "Asia\/Tokyo"/);
    assert.equal(JSON.parse(run(ctx, ['config']).stdout).timezone, 'Asia/Tokyo');
    r = run(ctx, ['config', 'timezone', 'Mars/Olympus_Mons']);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /Unknown time zone/);
    assert.equal(JSON.parse(run(ctx, ['config']).stdout).timezone, 'Asia/Tokyo', 'unchanged');
    assert.equal(run(ctx, ['config', 'recentDays', '14']).code, 0);
    assert.equal(JSON.parse(run(ctx, ['config']).stdout).recentDays, 14);
    assert.equal(run(ctx, ['config', 'bad key', 'x']).code, 2);
    assert.equal(run(ctx, ['config', 'onlykey']).code, 2);
    // the config file itself is a normal encrypted vault file
    assert.match(cat(ctx, '.diary/config.json'), /"timezone": "Asia\/Tokyo"/);
  });

  test('time zone changes what "today" means', () => {
    const ctx = initVault();
    run(ctx, ['config', 'timezone', 'Pacific/Kiritimati']); // UTC+14
    const kiri = run(ctx, ['context']).stdout.match(/Now: (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) \(Pacific\/Kiritimati\)/);
    assert.ok(kiri, 'context shows the zone');
    run(ctx, ['config', 'timezone', 'Pacific/Pago_Pago']); // UTC-11
    const pago = run(ctx, ['context']).stdout.match(/Now: (\d{4}-\d{2}-\d{2}) /);
    const diffDays = (Date.parse(kiri[1]) - Date.parse(pago[1])) / 864e5;
    assert.equal(diffDays, 1, 'UTC+14 is always exactly one calendar day ahead of UTC-11');
  });
});

describe('verify / check', () => {
  test('verify: clean, missing blob (exit 1), orphans and --fix', () => {
    const ctx = initVault();
    run(ctx, ['write', 'a.md', '--text', 'A']);
    let r = run(ctx, ['verify']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Checked 3 file\(s\)\.\nAll good\./);
    const meta = ctx.vault.stat('a.md');
    // orphan + temp
    fs.copyFileSync(path.join(ctx.dir, 'd', meta.blob), path.join(ctx.dir, 'd', 'f'.repeat(32)));
    fs.writeFileSync(path.join(ctx.dir, '.tmp-leftover'), 'x');
    r = run(ctx, ['verify']);
    assert.equal(r.code, 0);
    assert.match(r.stdout, /1 orphaned content blob\(s\) \(run with --fix/);
    assert.match(r.stdout, /1 temp file\(s\)/);
    r = run(ctx, ['verify', '--fix']);
    assert.match(r.stdout, /1 orphaned content blob\(s\) removed/);
    assert.equal(fs.existsSync(path.join(ctx.dir, 'd', 'f'.repeat(32))), false);
    assert.equal(fs.existsSync(path.join(ctx.dir, '.tmp-leftover')), false);
    fs.rmSync(path.join(ctx.dir, 'd', meta.blob));
    r = run(ctx, ['verify']);
    assert.equal(r.code, 1);
    assert.match(r.stdout, /problem: a\.md:/);
  });

  test('check passes on a clean vault without a key', () => {
    const ctx = initVault();
    run(ctx, ['write', 'a.md', '--text', 'A']);
    const r = runCli(['check'], { vault: ctx.dir });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /7 blob\(s\) checked, 0 problem\(s\)/);
  });

  test('check exits non-zero when the vault contains plaintext', () => {
    const ctx = initVault();
    fs.writeFileSync(path.join(ctx.dir, 'm', 'a'.repeat(32)), 'my plaintext secret '.repeat(30));
    let r = runCli(['check'], { vault: ctx.dir });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /vault\/m\/a{32} is not an encrypted blob/);
    assert.match(r.stdout, /1 problem\(s\)/);
    fs.rmSync(path.join(ctx.dir, 'm', 'a'.repeat(32)));
    fs.writeFileSync(path.join(ctx.dir, 'photo.jpg'), crypto.randomBytes(64));
    r = runCli(['check'], { vault: ctx.dir });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /unexpected file vault\/photo\.jpg/);
  });
});

describe('rotate-key', () => {
  test('prints a new key; old key stops working; data survives', () => {
    const ctx = initVault();
    run(ctx, ['write', 'a.md', '--text', 'keep me']);
    const r = run(ctx, ['rotate-key']);
    assert.equal(r.code, 0, r.stderr);
    const nk = [...new Set(r.stdout.match(KEY_RE))];
    assert.equal(nk.length, 1);
    assert.notEqual(nk[0], ctx.key);
    assert.equal(runCli(['ls'], { vault: ctx.dir, key: ctx.key }).code, 1);
    const ok = runCli(['cat', 'a.md'], { vault: ctx.dir, key: nk[0] });
    assert.equal(ok.stdout, 'keep me');
  });

  test('--key sets the new key explicitly', () => {
    const ctx = initVault();
    const nk = generateKey();
    const r = run(ctx, ['rotate-key', '--key', nk]);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.includes(nk));
    assert.equal(runCli(['ls'], { vault: ctx.dir, key: nk }).code, 0);
  });
});

describe('sync', () => {
  test('commits only the vault with a neutral message (--no-push)', () => {
    const repo = initGitRepo();
    const dir = path.join(repo, 'vault');
    const key = Vault.init(dir);
    fs.writeFileSync(path.join(repo, 'stray-plaintext.md'), 'SECRET-STRAY');
    const env = { GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e.x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e.x', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
    const v = Vault.open(dir, key);
    v.writeFile('journal/secret-title.md', Buffer.from('SECRET-BODY'));
    const r = runCli(['sync', '--no-push'], { vault: dir, key, env });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Committed \d+ encrypted file change/);
    const msg = git(repo, ['log', '-1', '--format=%s']).stdout.trim();
    assert.equal(msg, 'Update diary');
    const files = git(repo, ['show', '--name-only', '--format=', 'HEAD']).stdout.trim().split('\n');
    assert.ok(files.every((f) => f.startsWith('vault/')), files.join(','));
    assert.ok(!files.includes('stray-plaintext.md'));
    const again = runCli(['sync', '--no-push'], { vault: dir, key, env });
    assert.match(again.stdout, /Nothing new to commit/);
    const custom = (v.writeFile('x.md', Buffer.from('x')), runCli(['sync', '--no-push', '-m', 'neutral msg'], { vault: dir, key, env }));
    assert.equal(custom.code, 0, custom.stderr);
    assert.equal(git(repo, ['log', '-1', '--format=%s']).stdout.trim(), 'neutral msg');
    // no blob committed contains the markers
    for (const f of git(repo, ['ls-files', 'vault']).stdout.trim().split('\n')) {
      const data = fs.readFileSync(path.join(repo, f));
      assert.ok(!data.includes('SECRET-BODY') && !data.includes('secret-title'), f);
    }
  });
});

describe('the key is never printed', () => {
  test('stdout/stderr of every command except init/rotate-key/keygen are free of the key', () => {
    const ctx = ctxWithUtc();
    const other = tmpDir();
    fs.writeFileSync(path.join(other, 'p.png'), 'PIC');
    const cmds = [
      ['status'], ['context'], ['today'], ['note', 'n'], ['write', 'a.md', '--text', 'x'], ['append', 'a.md', 'y'],
      ['cat', 'a.md'], ['ls'], ['ls', '-r', '--json'], ['tree'], ['recent'], ['search', 'x'], ['mkdir', 'd'],
      ['mv', 'a.md', 'd'], ['attach', path.join(other, 'p.png'), 'd'], ['verify'], ['check'], ['config'],
      ['config', 'recentDays', '9'], ['export', 'd', path.join(other, 'out')], ['import', other, 'imp'], ['rm', '-r', 'd'],
      ['help'], ['nonsense'], ['cat', 'missing.md'], ['write'], ['ls', '--bogus'], ['mv', '../x', 'y'],
    ];
    for (const c of cmds) run(ctx, c);
    // error paths with a bad/malformed key variants
    runCli(['ls'], { vault: ctx.dir, key: ctx.key + 'x' });
    runCli(['ls'], { vault: ctx.dir, key: ctx.key.slice(0, -3) });
    const leaks = LOG.filter((e) => !KEY_ALLOWED.has(e.args[0]) && e.key && (e.out.includes(e.key) || e.out.includes(e.key.slice(5))));
    assert.deepEqual(leaks.map((l) => l.args), []);
    // generic: no adk1- key-looking string at all in non-allowed commands
    const anyKey = LOG.filter((e) => !KEY_ALLOWED.has(e.args[0]) && (e.out.match(KEY_RE) || []).length > 0);
    assert.deepEqual(anyKey.map((l) => l.args), []);
  });

  test('plaintext markers never touch the project dir or vault dir as files', () => {
    const ctx = initVault();
    run(ctx, ['write', 'SECRET-DIR-NAME/SECRET-FILE.md', '--text', 'SECRET-CLI-BODY']);
    run(ctx, ['note', 'SECRET-NOTE-BODY']);
    for (const f of walkFiles(ctx.dir)) {
      const rel = path.relative(ctx.dir, f);
      const data = fs.readFileSync(f, 'latin1');
      assert.ok(!/SECRET/.test(rel + data), rel);
    }
  });
});
