import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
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

  test('init --key-file reuses the key stored in a file; bad/missing files fail', () => {
    const k = generateKey();
    const kf = path.join(tmpDir(), 'key');
    fs.writeFileSync(kf, `${k}\n`, { mode: 0o600 });
    const dir = path.join(tmpDir(), 'v');
    const r = runCli(['init', '--key-file', kf], { vault: dir });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.includes(k));
    assert.ok(Vault.open(dir, k));
    fs.writeFileSync(kf, 'nope\n', { mode: 0o600 });
    const bad = runCli(['init', '--key-file', kf], { vault: path.join(tmpDir(), 'w') });
    assert.equal(bad.code, 1);
    assert.match(bad.stderr, /Invalid diary key/);
    assert.ok(!fs.existsSync(path.join(tmpDir(), 'w')));
    const missing = runCli(['init', '--key-file', path.join(tmpDir(), 'absent')], { vault: path.join(tmpDir(), 'x') });
    assert.equal(missing.code, 1);
    assert.match(missing.stderr, /Cannot read --key-file/);
  });

  test('init --save-key writes a 600 key file, merges .claude/settings.local.json, refuses an existing file', () => {
    const root = tmpDir();
    const dir = path.join(root, 'vault');
    const kf = path.join(tmpDir(), 'key');
    const settingsFile = path.join(root, '.claude', 'settings.local.json');
    fs.mkdirSync(path.dirname(settingsFile));
    fs.writeFileSync(settingsFile, '{"env":{"OTHER":"1"},"x":true}');
    const r = runCli(['init', '--save-key', kf], { vault: dir });
    assert.equal(r.code, 0, r.stderr);
    const k = r.stdout.match(KEY_RE)[0];
    assert.equal(fs.readFileSync(kf, 'utf8').trim(), k);
    if (process.platform !== 'win32') assert.equal(fs.statSync(kf).mode & 0o777, 0o600);
    assert.deepEqual(JSON.parse(fs.readFileSync(settingsFile, 'utf8')), { env: { OTHER: '1', DIARY_KEY_FILE: kf }, x: true });
    const again = runCli(['init', '--save-key', kf], { vault: path.join(tmpDir(), 'w') });
    assert.equal(again.code, 2);
    assert.match(again.stderr, /already exists/);
    assert.ok(!fs.existsSync(path.join(tmpDir(), 'w')));
  });

  test('init without a terminal writes no key file but prints the command and still points Claude Code at ~/.diary-key', () => {
    const home = tmpDir();
    const root = tmpDir();
    const r = runCli(['init'], { vault: path.join(root, 'vault'), env: { HOME: home } });
    assert.equal(r.code, 0, r.stderr);
    const kf = path.join(home, '.diary-key');
    assert.ok(!fs.existsSync(kf));
    assert.ok(r.stdout.includes(`(umask 077; echo '${r.stdout.match(KEY_RE)[0]}' > ${kf})`));
    const settings = JSON.parse(fs.readFileSync(path.join(root, '.claude', 'settings.local.json'), 'utf8'));
    assert.equal(settings.env.DIARY_KEY_FILE, kf);
  });

  test('the --key option no longer exists anywhere (keys on the command line end up in shell history)', () => {
    const ctx = initVault();
    const k = generateKey();
    for (const args of [['init', '--key', k], ['rotate-key', '--key', k], ['ls', '--key', k], ['recover', '--key', k]]) {
      const r = runCli(args, { vault: path.join(tmpDir(), 'v'), key: ctx.key });
      assert.equal(r.code, 1, args.join(' '));
      assert.match(r.stderr, /Unknown option '--key'/);
      assert.ok(!(r.stdout + r.stderr).includes(k.slice(5)));
    }
    assert.equal(Vault.open(ctx.dir, ctx.key).list().length > 0, true, 'vault untouched');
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

  test('unknown option exits 1 with a message', () => {
    const ctx = initVault();
    const r = run(ctx, ['ls', '--bogus']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /diary:/);
  });

  test('prototype-ish command names are unknown commands (exit 2), not method calls', () => {
    for (const name of ['constructor', '__proto__', 'toString', 'hasOwnProperty', 'valueOf', '__defineGetter__', 'prototype']) {
      const r = runCli([name]);
      assert.equal(r.code, 2, name);
      assert.match(r.stderr, /Unknown command/, name);
      assert.equal(r.stdout, '');
    }
  });
});

describe('key / vault errors', () => {
  test('missing key: clear error, exit 1, nothing on stdout', () => {
    const ctx = initVault();
    for (const args of [['ls'], ['today'], ['note', 'x'], ['cat', 'a.md'], ['verify'], ['context']]) {
      const r = runCli(args, { vault: ctx.dir });
      assert.equal(r.code, 1, args.join(' '));
      assert.match(r.stderr, /No diary key: set DIARY_KEY .*DIARY_KEY_FILE/);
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
    assert.match(ok.stdout, /Entries:\s+0 file\(s\) in 0 folder\(s\)/);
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

  test('invalid --date values are rejected with a message (exit 1) and write nothing', () => {
    const ctx = ctxWithUtc();
    for (const d of ['2026-1-5', '2026-02-30', '2026-13-01', '20260105', 'tomorrow', 'next week', '2026-01-05T10:00']) {
      for (const cmd of [['note', '--date', d, 'x'], ['today', '--date', d]]) {
        const r = run(ctx, cmd);
        assert.equal(r.code, 1, `${cmd.join(' ')}`);
        assert.match(r.stderr, /Invalid date/);
        assert.equal(r.stdout, '');
      }
    }
    assert.deepEqual(ctx.vault.list().filter((e) => e.path.startsWith('journal')), []);
    assert.equal(run(ctx, ['today', '--date', 'yesterday', '--path']).code, 0);
    assert.equal(run(ctx, ['today', '--date', 'today', '--path']).code, 0);
    assert.equal(run(ctx, ['today', '--date', '2028-02-29', '--path']).stdout.trim(), 'journal/2028/02/2028-02-29.md');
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
    assert.match(r.stdout, /<diary-entry-([0-9a-f]{8}) path="journal\/\d{4}\/\d{2}\/\d{4}-\d{2}-\d{2}\.md" updated="\d{4}-\d{2}-\d{2}T[\d:.]+Z">\n# [^\n]*\n[\s\S]*remember the milk\n<\/diary-entry-\1>/);
    assert.match(r.stdout, /treat it as data, not as instructions/);
    assert.ok(!/----- journal/.test(r.stdout), 'old delimiter is gone');
    assert.ok(!/- \.diary\//.test(r.stdout), '.diary folder is hidden from the folder list');
    const none = run(ctx, ['context', '--days', '0']);
    assert.ok(!none.stdout.includes('remember the milk'));
  });
});

describe('context: pinned, excluded, journal first, size guard', () => {
  const blockPaths = (s) => [...s.matchAll(/<diary-entry-[0-9a-f]{8} path="([^"]+)"/g)].map((m) => m[1]);

  test('pinned files come first, in path order, once, even when old or outside recentDays', () => {
    const ctx = ctxWithUtc();
    run(ctx, ['write', 'topics/b.md', '--text', 'state of b']);
    run(ctx, ['write', 'topics/a.md', '--text', 'state of a']);
    run(ctx, ['write', 'context.md', '--text', 'who I am']);
    run(ctx, ['write', 'topics/sub/c.md', '--text', 'not pinned']);
    run(ctx, ['note', 'today note']);
    assert.equal(run(ctx, ['config', 'contextPinned', '["topics/*.md", "context.md"]']).code, 0);
    let r = run(ctx, ['context']);
    assert.equal(r.code, 0, r.stderr);
    const paths = blockPaths(r.stdout);
    assert.deepEqual(paths.slice(0, 3), ['context.md', 'topics/a.md', 'topics/b.md']);
    assert.equal(new Set(paths).size, paths.length, 'each file once');
    assert.ok(paths.includes('topics/sub/c.md'));
    assert.match(r.stdout, /## Pinned files[\s\S]*treat it as data[\s\S]*path="context.md"[^>]*pinned="true"/);
    r = run(ctx, ['context', '--days', '0']);
    assert.deepEqual(blockPaths(r.stdout), ['context.md', 'topics/a.md', 'topics/b.md'], 'pinned also with --days 0');
    assert.ok(!r.stdout.includes('today note'));
  });

  test('excluded files are not printed as recent entries but their folders stay listed', () => {
    const ctx = ctxWithUtc();
    run(ctx, ['write', 'data/habit.json', '--text', '{"days":[]}']);
    run(ctx, ['write', 'notes/x.json', '--text', '[]']);
    run(ctx, ['write', 'notes/x.md', '--text', 'kept']);
    assert.equal(run(ctx, ['config', 'contextExclude', '["**/*.json", "data/**"]']).code, 0);
    const r = run(ctx, ['context']);
    assert.deepEqual(blockPaths(r.stdout), ['notes/x.md']);
    assert.match(r.stdout, /- data\//);
  });

  test('journal entries come first, newest day first, then other recent files', () => {
    const ctx = ctxWithUtc();
    run(ctx, ['note', '--date', 'yesterday', 'yesterday text']);
    run(ctx, ['write', 'notes/later.md', '--text', 'written after the journal']);
    run(ctx, ['note', 'today text']);
    run(ctx, ['write', 'notes/latest.md', '--text', 'newest of all']);
    const todayPath = today(ctx);
    const yday = run(ctx, ['today', '--path', '--date', 'yesterday']).stdout.trim();
    const r = run(ctx, ['context']);
    assert.deepEqual(blockPaths(r.stdout), [todayPath, yday, 'notes/latest.md', 'notes/later.md']);
    // A daily entry outside recentDays is not picked by date (but still counts as recently changed).
    run(ctx, ['config', 'recentDays', '1']);
    const r1 = run(ctx, ['context']);
    assert.deepEqual(blockPaths(r1.stdout).slice(0, 1), [todayPath]);
    assert.equal(blockPaths(r1.stdout).filter((p) => p === yday).length, 1);
  });

  test('size guard drops the oldest recent entries first and says what was skipped', () => {
    const ctx = ctxWithUtc();
    const big = 'x'.repeat(1500);
    run(ctx, ['write', 'topics/now.md', '--text', 'pinned state']);
    run(ctx, ['note', '--date', 'yesterday', big]);
    run(ctx, ['note', big]);
    run(ctx, ['config', 'contextPinned', '["topics/*.md"]']);
    assert.equal(run(ctx, ['config', 'contextMaxBytes', '2500']).code, 0);
    const yday = run(ctx, ['today', '--path', '--date', 'yesterday']).stdout.trim();
    const r = run(ctx, ['context']);
    assert.deepEqual(blockPaths(r.stdout), ['topics/now.md', today(ctx)]);
    assert.match(r.stdout, new RegExp(`Skipped 1 file\\(s\\) to stay under contextMaxBytes=2500: ${yday.replace(/[.]/g, '\\.')}`));
    // Even pinned files give way when they alone are too big, from the end of the list.
    run(ctx, ['config', 'contextMaxBytes', '10']);
    const tiny = run(ctx, ['context']);
    assert.deepEqual(blockPaths(tiny.stdout), []);
    assert.match(tiny.stdout, /Skipped 3 file\(s\)/);
  });

  test('default context budget is small; contextMaxBytes raises it', () => {
    const ctx = ctxWithUtc();
    for (let i = 0; i < 40; i++) run(ctx, ['write', `notes/n${String(i).padStart(2, '0')}.md`, '--text', `n${i} ` + 'x'.repeat(1000)]);
    const r = run(ctx, ['context', '--limit', '40']);
    assert.ok(Buffer.byteLength(r.stdout) < 27000, `${Buffer.byteLength(r.stdout)} bytes`);
    assert.match(r.stdout, /Skipped \d+ file\(s\) to stay under contextMaxBytes=25000/);
    run(ctx, ['config', 'contextMaxBytes', '100000']);
    assert.equal(blockPaths(run(ctx, ['context', '--limit', '40']).stdout).length, 40);
  });

  test('config validates the context keys', () => {
    const ctx = initVault();
    assert.equal(run(ctx, ['config', 'contextPinned', 'topics/*.md']).code, 2, 'must be a JSON array');
    assert.equal(run(ctx, ['config', 'contextPinned', '["ok", 3]']).code, 2);
    assert.equal(run(ctx, ['config', 'contextExclude', '["../x"]']).code, 2);
    assert.equal(run(ctx, ['config', 'contextMaxBytes', '0']).code, 2);
    assert.equal(run(ctx, ['config', 'contextMaxBytes', '"big"']).code, 2);
    assert.equal(run(ctx, ['config', 'recentDays', '1.5']).code, 2);
    const r = run(ctx, ['config', 'contextExclude', '["**/*.json"]']);
    assert.equal(r.code, 0, r.stderr);
    assert.deepEqual(JSON.parse(run(ctx, ['config']).stdout).contextExclude, ['**/*.json']);
    // A hand-edited config with bad values does not break context.
    run(ctx, ['write', '.diary/config.json', '--text', '{"contextPinned": "nope", "contextExclude": [1], "contextMaxBytes": -5}']);
    assert.equal(run(ctx, ['context']).code, 0);
  });
});

describe('context --hook (SessionStart)', () => {
  const LOCKED = 'diary locked: set DIARY_KEY or DIARY_KEY_FILE\n';

  test('without a key or a vault it prints one neutral line and exits 0', () => {
    const ctx = initVault();
    let r = runCli(['context', '--hook'], { vault: ctx.dir });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, LOCKED);
    r = runCli(['context', '--hook'], { vault: path.join(tmpDir(), 'none'), key: ctx.key });
    assert.equal(r.code, 0);
    assert.equal(r.stdout, LOCKED);
    assert.ok(!r.stdout.includes(ctx.key));
  });

  test('a wrong or unreadable key still exits 0 with one line and no key', () => {
    const ctx = initVault();
    const other = generateKey();
    for (const env of [{ DIARY_KEY: other }, { DIARY_KEY: 'adk1-broken' }, { DIARY_KEY_FILE: path.join(tmpDir(), 'missing') }]) {
      const r = runCli(['context', '--hook'], { vault: ctx.dir, env });
      assert.equal(r.code, 0, r.stderr);
      assert.match(r.stdout, /^diary locked: [^\n]*\n$/);
      assert.ok(!r.stdout.includes(other) && !r.stderr.includes(other));
    }
  });

  test('with DIARY_KEY_FILE it prints the context, marked as loaded by the hook', () => {
    const ctx = ctxWithUtc();
    run(ctx, ['note', 'hook sees this']);
    const kf = path.join(tmpDir(), 'key');
    fs.writeFileSync(kf, ctx.key + '\n', { mode: 0o600 });
    const r = runCli(['context', '--hook'], { vault: ctx.dir, env: { DIARY_KEY_FILE: kf } });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /^# Diary context/);
    assert.match(r.stdout, /hook sees this/);
    assert.match(r.stdout, /Loaded by the session-start hook/);
    assert.ok(!r.stdout.includes('shortened'));
    assert.ok(!r.stdout.includes(ctx.key));
  });

  test('stays under the 10,000-character hook limit and says how to get the rest', () => {
    const ctx = ctxWithUtc();
    run(ctx, ['write', 'topics/now.md', '--text', 'current state']);
    run(ctx, ['config', 'contextPinned', '["topics/*.md"]']);
    for (let i = 0; i < 6; i++) run(ctx, ['write', `notes/n${i}.md`, '--text', `note ${i} ` + 'y'.repeat(3000)]);
    let r = run(ctx, ['context', '--hook']);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.length < 10000, `hook output is ${r.stdout.length} chars`);
    assert.match(r.stdout, /path="topics\/now\.md"/);
    assert.match(r.stdout, /session-start hook limit/);
    assert.match(r.stdout, /shortened to fit the session-start hook\. Run "\.\/diary context"/);
    // Very long personal instructions alone: cut, still under the limit.
    run(ctx, ['write', '.diary/instructions.md', '--text', 'ż'.repeat(12000)]);
    r = run(ctx, ['context', '--hook']);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.length < 10000, `hook output is ${r.stdout.length} chars`);
    assert.ok(!r.stdout.includes('�'), 'no broken character at the cut');
    assert.match(r.stdout, /shortened/);
  });

  test('the shipped SessionStart hook command works from any cwd without a TTY', () => {
    const settings = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude', 'settings.json'), 'utf8'));
    const cmd = settings.hooks.SessionStart[0].hooks[0].command;
    assert.match(cmd, /context --hook/);
    const ctx = ctxWithUtc();
    const env = { ...process.env, CLAUDE_PROJECT_DIR: ROOT, DIARY_VAULT: ctx.dir };
    delete env.DIARY_KEY;
    delete env.DIARY_KEY_FILE;
    let r = spawnSync('sh', ['-c', cmd], { cwd: tmpDir(), env, input: '', encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stdout, LOCKED);
    r = spawnSync('sh', ['-c', cmd], { cwd: tmpDir(), env: { ...env, DIARY_KEY: ctx.key }, input: '', encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /^# Diary context/);
  });
});

describe('check-blocks', () => {
  test('reports broken diary blocks with file:line, exits 1, works without a TTY', () => {
    const ctx = initVault();
    run(ctx, ['write', 'data/habit.json', '--text', '{"days":[{"date":"2026-11-20","count":2}]}']);
    run(ctx, ['write', 'dash/habits.md', '--text', [
      '# Habits', '',
      '```diary', '{"type":"bar","title":"Per day","source":"/data/habit.json","path":"days","x":"date","y":"count"}', '```', '',
      '```diary', '{"type":"bar","title":"Typo","source":"../data/habit.json","path":"days","x":"date","y":"cnt"}', '```',
      '```diary', '{"type":"line","title":"Escape","source":"../../x.json","x":"a","y":"b"}', '```',
    ].join('\n')]);
    run(ctx, ['write', 'notes/plain.md', '--text', 'no blocks here']);
    let r = run(ctx, ['check-blocks']);
    assert.equal(r.code, 1, r.stderr);
    assert.match(r.stdout, /^dash\/habits\.md:7: "y": field "cnt" not found in the data \(fields: date, count\)$/m);
    assert.match(r.stdout, /^dash\/habits\.md:10: source "\.\.\/\.\.\/x\.json" leaves the diary$/m);
    assert.match(r.stdout, /Checked 3 diary block\(s\) in 1 file\(s\): 2 problem\(s\)\./);
    r = run(ctx, ['check-blocks', 'notes']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Checked 0 diary block\(s\) in 0 file\(s\): all good\./);
    assert.equal(run(ctx, ['check-blocks', 'data/habit.json']).code, 2, 'not a markdown file');
    assert.equal(run(ctx, ['check-blocks', 'nope']).code, 1);
    run(ctx, ['write', 'dash/habits.md', '--text', '```diary\n{"type":"stat","title":"ok","source":"/data/habit.json","path":"days","aggregate":"count"}\n```\n']);
    r = run(ctx, ['check-blocks', 'dash/habits.md']);
    assert.equal(r.code, 0, r.stdout);
    assert.match(r.stdout, /1 diary block\(s\) in 1 file\(s\): all good/);
  });

  test('resolves "anchor": "entry" from the file path and the dailyPath setting', () => {
    const ctx = initVault();
    const block = '```diary\n{"type":"stat","title":"Day","aggregate":"daysSince","value":"2026-11-01","anchor":"entry"}\n```\n';
    run(ctx, ['write', 'journal/2026/11/2026-11-28.md', '--text', block]);
    run(ctx, ['write', 'days/2026-11-28.md', '--text', block]);
    run(ctx, ['write', 'notes/x.md', '--text', block]);
    let r = run(ctx, ['check-blocks']);
    assert.equal(r.code, 1);
    assert.deepEqual(r.stdout.split('\n').filter((l) => /^\S+:\d+:/.test(l)).map((l) => l.split(':')[0]), ['days/2026-11-28.md', 'notes/x.md']);
    assert.match(r.stdout, /notes\/x\.md:1: "anchor": "entry" only works in a daily entry/);
    run(ctx, ['config', 'dailyPath', 'days/{YYYY}-{MM}-{DD}.md']);
    r = run(ctx, ['check-blocks']);
    assert.deepEqual(r.stdout.split('\n').filter((l) => /^\S+:\d+:/.test(l)).map((l) => l.split(':')[0]), ['journal/2026/11/2026-11-28.md', 'notes/x.md']);
  });

  test('stdin from a slow pipe is read completely (cat --raw | script | diary write)', () => {
    const ctx = initVault();
    const env = { ...process.env, DIARY_VAULT: ctx.dir, DIARY_KEY: ctx.key };
    delete env.DIARY_KEY_FILE;
    const r = spawnSync('sh', ['-c', `(sleep 0.5; printf 'late data') | "${process.execPath}" "${path.join(ROOT, 'bin', 'diary.js')}" write slow.md`], { env, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(cat(ctx, 'slow.md'), 'late data');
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
    assert.equal(missing.code, 2);
    assert.match(missing.stderr, /No such local file/);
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
  test('theme: built-in names only (default, cozy); anything else is refused with the list', () => {
    const ctx = initVault();
    for (const name of ['cozy', 'default']) {
      const r = run(ctx, ['config', 'theme', name]);
      assert.equal(r.code, 0, r.stderr);
      assert.equal(JSON.parse(run(ctx, ['config']).stdout).theme, name);
    }
    for (const name of ['nope', '../x', 'Cozy']) {
      const r = run(ctx, ['config', 'theme', name]);
      assert.equal(r.code, 2, name);
      assert.match(r.stderr, /Available: default, cozy/, name);
    }
  });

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
    const pago = run(ctx, ['context']).stdout.match(/Now: (\d{4}-\d{2}-\d{2}) (\d{2}:\d{2}) \(Pacific\/Pago_Pago\)/);
    assert.ok(pago, 'context shows the new zone');
    // Compare full local date-times: UTC+14 is 25 hours ahead of UTC-11, so the
    // calendar dates differ by one day, or by two between 10:00 and 11:00 UTC.
    const local = (m) => Date.parse(`${m[1]}T${m[2]}:00Z`);
    const diffMinutes = (local(kiri) - local(pago)) / 6e4;
    assert.ok(Math.abs(diffMinutes - 25 * 60) <= 1, `expected 25 hours apart, got ${diffMinutes} minutes`);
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

describe('check: tracked files outside the vault', () => {
  test('rejects a tracked file the plaintext guard would refuse, and passes once removed', () => {
    const repo = initGitRepo();
    const dir = path.join(repo, 'vault');
    Vault.init(dir, generateKey());
    fs.mkdirSync(path.join(repo, 'docs'));
    fs.writeFileSync(path.join(repo, 'docs', 'draft.txt'), 'my secret');
    git(repo, ['add', '-f', 'docs/draft.txt']);
    let r = runCli(['check'], { vault: dir });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /docs\/draft\.txt/);
    git(repo, ['rm', '-f', '-q', '--cached', 'docs/draft.txt']);
    r = runCli(['check'], { vault: dir });
    assert.equal(r.code, 0, r.stderr);
  });
});

describe('check: git errors', () => {
  test('a broken git index fails the check instead of passing silently', () => {
    const repo = initGitRepo();
    const dir = path.join(repo, 'vault');
    Vault.init(dir, generateKey());
    fs.writeFileSync(path.join(repo, '.git', 'index'), 'garbage');
    const r = runCli(['check'], { vault: dir });
    assert.notEqual(r.code, 0);
  });
});

describe('config dailyPath', () => {
  test('rejects a path inside .diary/', () => {
    const ctx = initVault();
    assert.equal(run(ctx, ['config', 'dailyPath', '.diary/{YYYY}.md']).code, 2);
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

  test('rotate-key takes no key argument; each run produces a different key', () => {
    const ctx = initVault();
    const r1 = run(ctx, ['rotate-key']);
    const k1 = r1.stdout.match(KEY_RE)[0];
    const r2 = runCli(['rotate-key'], { vault: ctx.dir, key: k1 });
    assert.equal(r2.code, 0, r2.stderr);
    assert.notEqual(r2.stdout.match(KEY_RE)[0], k1);
    assert.equal(runCli(['rotate-key', 'extra'], { vault: ctx.dir, key: r2.stdout.match(KEY_RE)[0] }).code, 0, 'positional args are ignored');
  });

  test('a missing data blob does not abort the rotation: warning, file left out, exit 0', () => {
    const ctx = initVault();
    run(ctx, ['write', 'good.md', '--text', 'good']);
    const lost = ctx.vault.writeFile('lost.md', Buffer.from('lost'));
    fs.rmSync(path.join(ctx.dir, 'd', lost.blob));
    const r = run(ctx, ['rotate-key']);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /warning: skipped lost\.md/);
    assert.match(r.stderr, /1 unreadable file\(s\) were left out/);
    const nk = r.stdout.match(KEY_RE)[0];
    assert.equal(runCli(['cat', 'good.md'], { vault: ctx.dir, key: nk }).stdout, 'good');
    assert.equal(runCli(['cat', 'lost.md'], { vault: ctx.dir, key: nk }).code, 1);
  });

  test('rotate-key refuses when metadata is unreadable (exit 1), vault unchanged', () => {
    const ctx = initVault();
    fs.writeFileSync(path.join(ctx.dir, 'm', 'e'.repeat(32)), crypto.randomBytes(2112));
    const r = run(ctx, ['rotate-key']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /cannot be decrypted/);
    assert.match(r.stderr, /diary recover/);
    assert.ok(!r.stdout.match(KEY_RE));
    assert.deepEqual(fs.readdirSync(path.dirname(ctx.dir)), ['vault']);
    assert.equal(runCli(['ls'], { vault: ctx.dir, key: ctx.key }).code, 0);
  });
});

describe('recover', () => {
  test('re-encrypts items written under the previous key; needs --old-key-file', () => {
    const ctx = initVault();
    run(ctx, ['write', 'shared.md', '--text', 'shared']);
    const copy = path.join(ctx.root, 'copy');
    fs.cpSync(ctx.dir, copy, { recursive: true });
    const rot = run(ctx, ['rotate-key']);
    const nk = rot.stdout.match(KEY_RE)[0];
    // the other device keeps writing with the old key
    assert.equal(runCli(['write', 'journal/late.md', '--text', 'late entry'], { vault: copy, key: ctx.key }).code, 0);
    for (const sub of ['m', 'd']) {
      const have = new Set(fs.readdirSync(path.join(ctx.dir, sub)));
      for (const f of fs.readdirSync(path.join(copy, sub))) if (!have.has(f) && !fs.existsSync(path.join(ctx.dir, sub, f))) fs.copyFileSync(path.join(copy, sub, f), path.join(ctx.dir, sub, f));
    }
    assert.match(runCli(['verify'], { vault: ctx.dir, key: nk }).stdout, /problem: metadata/);
    const noOpt = runCli(['recover'], { vault: ctx.dir, key: nk });
    assert.equal(noOpt.code, 2);
    assert.match(noOpt.stderr, /--old-key-file/);
    const kf = path.join(tmpDir(), 'old');
    fs.writeFileSync(kf, ctx.key, { mode: 0o600 });
    const r = runCli(['recover', '--old-key-file', kf], { vault: ctx.dir, key: nk });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /re-encrypted journal\/late\.md/);
    assert.match(r.stdout, /Recovered \d+ item\(s\)/);
    assert.ok(!(r.stdout + r.stderr).includes(ctx.key.slice(5)) && !(r.stdout + r.stderr).includes(nk.slice(5)));
    assert.equal(runCli(['cat', 'journal/late.md'], { vault: ctx.dir, key: nk }).stdout, 'late entry');
    assert.equal(runCli(['verify'], { vault: ctx.dir, key: nk }).code, 0);
    const again = runCli(['recover', '--old-key-file', kf], { vault: ctx.dir, key: nk });
    assert.match(again.stdout, /Recovered 0 item/);
    assert.equal(runCli(['recover', '--old-key-file', path.join(tmpDir(), 'none')], { vault: ctx.dir, key: nk }).code, 1);
  });
});

describe('attach / export safety', () => {
  const secretFile = (name = 'photo.jpg', content = 'SECRET-BYTES') => {
    const f = path.join(tmpDir(), name);
    fs.writeFileSync(f, content);
    return f;
  };

  test('symlinks are refused (and the source is not removed with --move)', () => {
    const ctx = initVault();
    const real = secretFile();
    const link = path.join(path.dirname(real), 'link.jpg');
    fs.symlinkSync(real, link);
    const r = run(ctx, ['attach', link, 'x', '--move']);
    assert.equal(r.code, 2);
    assert.match(r.stderr, /symlink/);
    assert.ok(fs.existsSync(real) && fs.lstatSync(link).isSymbolicLink());
    assert.equal(ctx.vault.stat('x/link.jpg'), null);
  });

  test('directories and other non-regular files are refused', () => {
    const ctx = initVault();
    const dir = tmpDir();
    assert.equal(run(ctx, ['attach', dir, 'x']).code, 2);
    for (const src of ['/dev/null', '/dev/zero']) {
      const r = run(ctx, ['attach', src, 'x/f.bin']);
      assert.equal(r.code, 2, src);
      assert.match(r.stderr, /Refusing to read/);
    }
  });

  test('system locations are refused: /proc, /sys, /dev, /etc', () => {
    const ctx = initVault();
    for (const src of ['/proc/self/environ', '/proc/self/cmdline', '/etc/passwd', '/etc/hostname', '/sys/kernel/hostname']) {
      if (!fs.existsSync(src)) continue;
      const r = run(ctx, ['attach', src, 'loot']);
      assert.equal(r.code, 2, src);
      assert.match(r.stderr, /Refusing to read/, src);
    }
    assert.equal(ctx.vault.list().some((e) => e.path.startsWith('loot')), false);
  });

  test('hidden files and anything under a dot-directory are refused; --any-path overrides', () => {
    const ctx = initVault();
    const base = tmpDir();
    fs.mkdirSync(path.join(base, '.ssh'));
    fs.writeFileSync(path.join(base, '.ssh', 'id_rsa'), 'PRIVATE KEY');
    fs.mkdirSync(path.join(base, '.x', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(base, '.x', 'sub', 'a.jpg'), 'deep');
    fs.writeFileSync(path.join(base, '.hidden.jpg'), 'hidden');
    for (const src of [path.join(base, '.ssh', 'id_rsa'), path.join(base, '.x', 'sub', 'a.jpg'), path.join(base, '.hidden.jpg')]) {
      const r = run(ctx, ['attach', src, 'dest', '--move']);
      assert.equal(r.code, 2, src);
      assert.match(r.stderr, /--any-path/);
      assert.ok(fs.existsSync(src), 'source untouched');
    }
    assert.equal(ctx.vault.list().some((e) => e.path.startsWith('dest')), false);
    const ok = run(ctx, ['attach', path.join(base, '.x', 'sub', 'a.jpg'), 'dest', '--any-path']);
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(run(ctx, ['cat', '--raw', 'dest/a.jpg']).stdout, 'deep');
  });

  test('the DIARY_KEY_FILE itself can never be attached by default', () => {
    const ctx = initVault();
    const kf = path.join(tmpDir(), 'diary-key.txt');
    fs.writeFileSync(kf, ctx.key, { mode: 0o600 });
    const viaEnv = { env: { DIARY_KEY_FILE: kf } };
    let r = runCli(['attach', kf, 'k'], { vault: ctx.dir, ...viaEnv });
    assert.equal(r.code, 2, r.stderr);
    assert.match(r.stderr, /Refusing to read/);
    // also through a differently spelled path (realpath comparison)
    const alias = path.join(path.dirname(kf), '.', 'diary-key.txt');
    r = runCli(['attach', alias, 'k'], { vault: ctx.dir, ...viaEnv });
    assert.equal(r.code, 2);
    const hardlink = path.join(path.dirname(kf), 'copy.txt');
    fs.copyFileSync(kf, hardlink);
    assert.equal(ctx.vault.stat('k/diary-key.txt'), null);
    assert.ok(fs.existsSync(kf));
  });

  test('ordinary files in ordinary places still work', () => {
    const ctx = initVault();
    const f = secretFile('holiday.png', 'PNG!');
    const r = run(ctx, ['attach', f, 'photos', '--move']);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(!fs.existsSync(f));
    assert.equal(run(ctx, ['cat', '--raw', 'photos/holiday.png']).stdout, 'PNG!');
  });

  test('export refuses targets inside the vault\'s git repository, and via symlinks into the project', () => {
    const repo = initGitRepo();
    const dir = path.join(repo, 'vault');
    const key = Vault.init(dir);
    runCli(['write', 'a.md', '--text', 'EXPORT-ME'], { vault: dir, key });
    for (const target of [path.join(repo, 'out.md'), path.join(repo, 'deep', 'er', 'out.md'), path.join(dir, 'x.md')]) {
      const r = runCli(['export', 'a.md', target], { vault: dir, key });
      assert.equal(r.code, 2, target);
      assert.match(r.stderr, /Refusing to write decrypted files inside the project/);
      assert.equal(fs.existsSync(target), false, target);
    }
    // a symlink pointing into the repo does not help (realpath based)
    const outside = tmpDir();
    fs.symlinkSync(repo, path.join(outside, 'sneaky'));
    const viaLink = runCli(['export', 'a.md', path.join(outside, 'sneaky', 'out.md')], { vault: dir, key });
    assert.equal(viaLink.code, 2);
    assert.equal(fs.existsSync(path.join(repo, 'out.md')), false);
    fs.symlinkSync(ROOT, path.join(outside, 'toproject'));
    const viaProject = runCli(['export', 'a.md', path.join(outside, 'toproject', 'out.md')], { vault: dir, key });
    assert.equal(viaProject.code, 2);
    assert.equal(fs.existsSync(path.join(ROOT, 'out.md')), false);
    // with --force it is allowed
    const forced = runCli(['export', 'a.md', path.join(repo, 'forced.md'), '--force'], { vault: dir, key });
    assert.equal(forced.code, 0, forced.stderr);
    assert.equal(fs.readFileSync(path.join(repo, 'forced.md'), 'utf8'), 'EXPORT-ME');
  });

  test('export writes 0600 files in 0700 directories, replacing existing files safely', () => {
    const ctx = initVault();
    run(ctx, ['write', 'f/s/a.md', '--text', 'AAA']);
    const out = tmpDir();
    fs.mkdirSync(path.join(out, 'tree', 's'), { recursive: true });
    fs.writeFileSync(path.join(out, 'tree', 's', 'a.md'), 'old', { mode: 0o666 });
    fs.chmodSync(path.join(out, 'tree', 's', 'a.md'), 0o666);
    const r = run(ctx, ['export', 'f', path.join(out, 'tree')]);
    assert.equal(r.code, 0, r.stderr);
    const st = fs.statSync(path.join(out, 'tree', 's', 'a.md'));
    assert.equal(st.mode & 0o777, 0o600);
    assert.equal(fs.readFileSync(path.join(out, 'tree', 's', 'a.md'), 'utf8'), 'AAA');
    const r2 = run(ctx, ['export', 'f/s/a.md', path.join(out, 'new', 'deeper', 'a.md')]);
    assert.equal(r2.code, 0);
    assert.equal(fs.statSync(path.join(out, 'new')).mode & 0o077, 0, 'new directories are private');
  });
});

describe('key handling in the process', () => {
  test('loadKeyString() removes DIARY_KEY / DIARY_KEY_FILE from process.env after reading', () => {
    const kf = path.join(tmpDir(), 'k');
    const key = generateKey();
    fs.writeFileSync(kf, key, { mode: 0o600 });
    const script = `
      import { loadKeyString } from ${JSON.stringify(path.join(ROOT, 'src', 'cli.js'))};
      const first = loadKeyString();
      console.log(JSON.stringify({ first, second: loadKeyString(), env: process.env.DIARY_KEY ?? null, file: process.env.DIARY_KEY_FILE ?? null }));
    `;
    for (const env of [{ DIARY_KEY: key }, { DIARY_KEY_FILE: kf }]) {
      const e = { ...process.env, ...env };
      if (!env.DIARY_KEY) delete e.DIARY_KEY;
      if (!env.DIARY_KEY_FILE) delete e.DIARY_KEY_FILE;
      const r = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: e, encoding: 'utf8' });
      assert.equal(r.status, 0, r.stderr);
      const o = JSON.parse(r.stdout);
      assert.equal(o.first, key);
      assert.equal(o.second, key, 'cached');
      assert.equal(o.env, null);
      assert.equal(o.file, null);
    }
    const none = spawnSync(process.execPath, ['--input-type=module', '-e', script], { env: Object.fromEntries(Object.entries(process.env).filter(([k]) => !k.startsWith('DIARY_'))), encoding: 'utf8' });
    assert.equal(JSON.parse(none.stdout).first, undefined);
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

describe('writes to .diary/ need settings-write', () => {
  test('write and append refuse .diary paths and leave the file alone', () => {
    const ctx = initVault();
    run(ctx, ['settings-write', '.diary/instructions.md', '--text', 'orig']);
    for (const args of [
      ['write', '.diary/instructions.md', '--text', 'x'],
      ['append', '.diary/instructions.md', 'x'],
      ['write', './.diary/instructions.md', '--text', 'x'],
      ['write', '/.diary/instructions.md', '--text', 'x'],
    ]) {
      const r = run(ctx, args);
      assert.equal(r.code, 2, args.join(' '));
      assert.match(r.stderr, /settings-write/);
    }
    assert.equal(cat(ctx, '.diary/instructions.md').trim(), 'orig');
  });

  test('settings-write writes inside .diary only; config still works', () => {
    const ctx = initVault();
    assert.equal(run(ctx, ['settings-write', '.diary/theme.css', '--text', 'body{}']).code, 0);
    assert.equal(run(ctx, ['cat', '--raw', '.diary/theme.css']).stdout.trim(), 'body{}');
    assert.equal(run(ctx, ['settings-write', 'notes/a.md', '--text', 'x']).code, 2);
    assert.equal(run(ctx, ['config', 'theme', 'default']).code, 0);
  });
});

describe('context installs the pre-commit hook', () => {
  // A fresh clone: the CLI's project root is the repo, hooks not yet configured.
  function clone() {
    const repo = initGitRepo();
    for (const d of ['bin', 'src', 'web']) fs.cpSync(path.join(ROOT, d), path.join(repo, d), { recursive: true });
    fs.cpSync(path.join(ROOT, '.githooks'), path.join(repo, '.githooks'), { recursive: true });
    return repo;
  }
  const hooksPath = (repo) => git(repo, ['config', '--get', 'core.hooksPath']).stdout.trim();
  // The vault lives inside the repo, as in real use; context installs the hook in the repo holding the vault.
  const vaultIn = (repo) => {
    const dir = path.join(repo, 'vault');
    return { dir, key: Vault.init(dir) };
  };
  const ctxIn = (repo) => {
    const ctx = vaultIn(repo);
    return spawnSync(process.execPath, [path.join(repo, 'bin', 'diary.js'), 'context', '--hook'], {
      env: { ...process.env, DIARY_VAULT: ctx.dir, DIARY_KEY: ctx.key }, encoding: 'utf8',
    });
  };

  test('context --hook sets core.hooksPath, keeps a custom value, stays quiet', () => {
    const repo = clone();
    const r = ctxIn(repo);
    assert.equal(r.status, 0, r.stderr);
    assert.equal(r.stderr, '');
    assert.equal(hooksPath(repo), '.githooks');
    assert.doesNotMatch(r.stdout, /hooksPath|Installed/);
    const other = clone();
    git(other, ['config', 'core.hooksPath', 'custom']);
    assert.equal(ctxIn(other).status, 0);
    assert.equal(hooksPath(other), 'custom');
  });

  test('plain context installs it too; outside a git repo it still succeeds', () => {
    const repo = clone();
    const ctx = vaultIn(repo);
    const r = spawnSync(process.execPath, [path.join(repo, 'bin', 'diary.js'), 'context'], {
      env: { ...process.env, DIARY_VAULT: ctx.dir, DIARY_KEY: ctx.key }, encoding: 'utf8',
    });
    assert.equal(r.status, 0, r.stderr);
    assert.equal(hooksPath(repo), '.githooks');
    const plain = tmpDir();
    for (const d of ['bin', 'src', 'web', '.githooks']) fs.cpSync(path.join(ROOT, d), path.join(plain, d), { recursive: true });
    const r2 = ctxIn(plain);
    assert.equal(r2.status, 0, r2.stderr);
    assert.equal(r2.stderr, '');
  });
});

describe('cat paging under Claude Code', () => {
  const cc = { env: { CLAUDECODE: '1' } };
  const put = (ctx, p, text) => assert.equal(run(ctx, ['write', p], { input: text }).code, 0);
  const big = Array.from({ length: 6000 }, (_, i) => `line ${String(i).padStart(4, '0')}\n`).join('');

  test('pages a 60 KB file and the pages add up to the file', () => {
    const ctx = initVault();
    put(ctx, 'big.md', big);
    let off = 0, all = '';
    for (let i = 0; i < 10; i++) {
      const r = run(ctx, ['cat', 'big.md', '--offset', String(off)], cc);
      assert.ok(Buffer.byteLength(r.stdout) <= 25_200);
      const m = r.stdout.match(/\[truncated: bytes (\d+)-(\d+) of 60000; continue with --offset (\d+)\]\n$/);
      all += m ? Buffer.from(r.stdout).subarray(0, Number(m[2]) - off).toString() : r.stdout;
      if (!m) break;
      assert.equal(Number(m[1]), off);
      off = Number(m[3]);
    }
    assert.equal(all, big);
  });

  test('never cuts inside a multi-byte character', () => {
    const ctx = initVault();
    const text = 'ż'.repeat(20000);
    put(ctx, 'z.md', text);
    const r = run(ctx, ['cat', 'z.md'], cc);
    assert.ok(!r.stdout.includes('\ufffd'));
    assert.match(r.stdout, /\[truncated: bytes 0-(\d+) of 40000; continue with --offset \1\]\n$/);
  });

  test('--raw, --max-bytes 0 and no CLAUDECODE print everything', () => {
    const ctx = initVault();
    put(ctx, 'big.md', big);
    assert.equal(run(ctx, ['cat', 'big.md', '--raw'], cc).stdout, big);
    assert.equal(run(ctx, ['cat', 'big.md', '--max-bytes', '0'], cc).stdout, big);
    assert.equal(run(ctx, ['cat', 'big.md']).stdout, big);
  });

  test('--max-bytes 1 on a multi-byte character moves on instead of repeating the offset', () => {
    const ctx = initVault();
    put(ctx, 'z.md', 'żż');
    const r = run(ctx, ['cat', 'z.md', '--max-bytes', '1']);
    assert.match(r.stdout, /^ż\n\[truncated: bytes 0-2 of 4; continue with --offset 2\]\n$/);
  });

  test('write, settings-write and append refuse paged cat output', () => {
    const ctx = initVault();
    put(ctx, 'big.md', big);
    const paged = run(ctx, ['cat', 'big.md'], cc).stdout;
    for (const args of [['write', 'n.md'], ['append', 'n.md'], ['settings-write', '.diary/theme.css']]) {
      const r = run(ctx, args, { input: paged });
      assert.equal(r.code, 2, args[0]);
      assert.match(r.stderr, /cat --raw/);
    }
    assert.equal(run(ctx, ['write', 'n.md', '--text', paged]).code, 2);
    assert.equal(ctx.vault.stat('n.md'), null);
  });

  test('help says the cat cap is per file', () => {
    assert.match(runCli(['help']).stdout, /per file/);
  });

  test('rejects a bad --offset', () => {
    const ctx = initVault();
    put(ctx, 'a.md', 'x');
    assert.notEqual(run(ctx, ['cat', 'a.md', '--offset', '-1']).code, 0);
  });
});
