import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { Vault } from '../src/vault.js';
import { generateKey } from '../src/crypto.js';
import { initVault, runCli, tmpDir, git, initGitRepo, ROOT } from './helpers.js';

import { run, ctxWithUtc, today, cat } from './cli-helpers.js';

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

  test('folders: validated by config, descriptions listed by context', () => {
    const ctx = ctxWithUtc();
    run(ctx, ['write', 'tematy/zdrowie.md', '--text', 'x']);
    run(ctx, ['write', 'inne/a.md', '--text', 'y']);
    assert.equal(run(ctx, ['config', 'folders', '{"tematy/**": {"group": "nope"}}']).code, 2);
    assert.equal(run(ctx, ['config', 'folders', '["tematy/**"]']).code, 2);
    const r = run(ctx, ['config', 'folders', '{"tematy/**": {"group": "topics", "description": "Living topics"}}']);
    assert.equal(r.code, 0, r.stderr);
    const out = run(ctx, ['context']).stdout;
    assert.match(out, /^- tematy\/ — Living topics$/m);
    assert.match(out, /^- inne\/$/m);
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
