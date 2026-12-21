// `diary sync` safety checks, exercised through the CLI with real git repositories.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Vault } from '../src/vault.js';
import { generateKey, encryptBlob, decryptBlob, randomId } from '../src/crypto.js';
import { childEnv, currentBranch, syncDate, SyncError } from '../src/git.js';
import { runCli, tmpDir, git, initGitRepo, ROOT } from './helpers.js';

const GITENV = {
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e.x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e.x',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
};
const buf = (s) => Buffer.from(s);

/** A local repo with a vault in ./vault and a known key. */
function localRepo(key = generateKey()) {
  const repo = initGitRepo();
  const dir = path.join(repo, 'vault');
  Vault.init(dir, key);
  return { repo, dir, key, vault: Vault.open(dir, key) };
}

const sync = (c, args = [], extra = {}) => runCli(['sync', ...args], { vault: c.dir, key: extra.key === undefined ? c.key : extra.key, env: { ...GITENV, ...(extra.env || {}) } });
const staged = (repo) => git(repo, ['diff', '--cached', '--name-only']).stdout.trim();
const logCount = (repo) => Number(git(repo, ['rev-list', '--count', 'HEAD']).stdout.trim() || 0);

describe('sync: staged-content guard', () => {
  test('plaintext dropped into vault/d/<32 hex> is NOT committed; the index is cleaned up', () => {
    const c = localRepo();
    c.vault.writeFile('ok.md', buf('fine'));
    const id = randomId();
    fs.writeFileSync(path.join(c.dir, 'd', id), 'SECRET PLAINTEXT DIARY ENTRY '.repeat(20));
    const r = sync(c, ['--no-push']);
    assert.equal(r.code, 1, r.stdout);
    assert.match(r.stderr, /Refusing to commit/);
    assert.match(r.stderr, new RegExp(`vault/d/${id}: is NOT an encrypted blob`));
    assert.equal(staged(c.repo), '', 'nothing left staged');
    assert.equal(git(c.repo, ['rev-parse', '--verify', '-q', 'HEAD']).code !== 0 || logCount(c.repo) === 0, true, 'no commit was made');
    // remove the offender, then it works
    fs.rmSync(path.join(c.dir, 'd', id));
    const ok = sync(c, ['--no-push']);
    assert.equal(ok.code, 0, ok.stderr);
    assert.equal(logCount(c.repo), 1);
    assert.ok(!git(c.repo, ['ls-files']).stdout.includes(id));
  });

  test('other unexpected vault files are refused as well (wrong name, tampered fixed files)', () => {
    const c = localRepo();
    fs.writeFileSync(path.join(c.dir, 'm', 'b'.repeat(32)), 'plain'.repeat(100));
    let r = sync(c, ['--no-push']);
    assert.equal(r.code, 1);
    fs.rmSync(path.join(c.dir, 'm', 'b'.repeat(32)));
    fs.appendFileSync(path.join(c.dir, 'vault.json'), '\nplaintext notes');
    r = sync(c, ['--no-push']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /vault\/vault\.json: unexpected content/);
    assert.equal(staged(c.repo), '');
  });

  test('a blob encrypted under ANOTHER key is refused when the key is known', () => {
    const c = localRepo();
    const other = crypto.randomBytes(32);
    const id = randomId();
    fs.writeFileSync(path.join(c.dir, 'm', id), encryptBlob(other, 'meta', id, buf('{}'), { minPadded: 2048 }));
    const r = sync(c, ['--no-push']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, new RegExp(`vault/m/${id}: not encrypted with the current diary key`));
    assert.equal(staged(c.repo), '');
    assert.equal(git(c.repo, ['rev-parse', '--verify', '-q', 'HEAD']).code === 0 && logCount(c.repo) > 0, false);
  });

  test('without a key only the format is checked, and a warning is printed', () => {
    const c = localRepo();
    const id = randomId();
    fs.writeFileSync(path.join(c.dir, 'm', id), encryptBlob(crypto.randomBytes(32), 'meta', id, buf('{}'), { minPadded: 2048 }));
    const r = sync(c, ['--no-push'], { key: null });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /DIARY_KEY not set/);
    assert.equal(logCount(c.repo), 1);
  });

  test('refuses on a detached HEAD and during merge / rebase / cherry-pick', () => {
    const c = localRepo();
    assert.equal(sync(c, ['--no-push']).code, 0);
    c.vault.writeFile('a.md', buf('x'));
    for (const marker of ['MERGE_HEAD', 'CHERRY_PICK_HEAD', 'rebase-merge', 'rebase-apply']) {
      const f = path.join(c.repo, '.git', marker);
      if (marker.startsWith('rebase')) fs.mkdirSync(f); else fs.writeFileSync(f, 'x');
      const r = sync(c, ['--no-push']);
      assert.equal(r.code, 1, marker);
      assert.match(r.stderr, /rebase\/merge is in progress/);
      fs.rmSync(f, { recursive: true });
    }
    assert.equal(logCount(c.repo), 1, 'nothing committed during the refusals');
    git(c.repo, ['checkout', '-q', '--detach']);
    const r = sync(c, ['--no-push']);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Detached HEAD/);
    assert.equal(logCount(c.repo), 1);
  });

  test('works on an unborn branch; currentBranch() handles unborn and detached', () => {
    const c = localRepo();
    assert.equal(currentBranch(c.repo), git(c.repo, ['symbolic-ref', '--short', 'HEAD']).stdout.trim());
    assert.equal(sync(c, ['--no-push']).code, 0);
    git(c.repo, ['checkout', '-q', '--detach']);
    assert.equal(currentBranch(c.repo), 'HEAD');
  });

  test('core.hooksPath is set automatically when .githooks/pre-commit exists', () => {
    const c = localRepo();
    fs.mkdirSync(path.join(c.repo, '.githooks'));
    fs.writeFileSync(path.join(c.repo, '.githooks', 'pre-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    assert.equal(git(c.repo, ['config', '--get', 'core.hooksPath']).code, 1);
    assert.equal(sync(c, ['--no-push']).code, 0);
    assert.equal(git(c.repo, ['config', '--get', 'core.hooksPath']).stdout.trim(), '.githooks');
    // an existing setting is left alone
    const d = localRepo();
    fs.mkdirSync(path.join(d.repo, '.githooks'));
    fs.writeFileSync(path.join(d.repo, '.githooks', 'pre-commit'), '#!/bin/sh\nexit 0\n', { mode: 0o755 });
    git(d.repo, ['config', 'core.hooksPath', 'custom-hooks']);
    sync(d, ['--no-push']);
    assert.equal(git(d.repo, ['config', '--get', 'core.hooksPath']).stdout.trim(), 'custom-hooks');
    // no .githooks -> nothing is set
    const e = localRepo();
    sync(e, ['--no-push']);
    assert.equal(git(e.repo, ['config', '--get', 'core.hooksPath']).code, 1);
  });

  test('git child processes (hooks) never see DIARY_KEY / DIARY_KEY_FILE', () => {
    const c = localRepo();
    const out = path.join(tmpDir(), 'env.txt');
    fs.mkdirSync(path.join(c.repo, '.githooks'));
    fs.writeFileSync(path.join(c.repo, '.githooks', 'pre-commit'), `#!/bin/sh\nenv > '${out}'\nexit 0\n`, { mode: 0o755 });
    c.vault.writeFile('a.md', buf('x'));
    const kf = path.join(tmpDir(), 'key');
    fs.writeFileSync(kf, c.key, { mode: 0o600 });
    const r = runCli(['sync', '--no-push'], { vault: c.dir, env: { ...GITENV, DIARY_KEY_FILE: kf } });
    assert.equal(r.code, 0, r.stderr);
    const env = fs.readFileSync(out, 'utf8');
    assert.ok(env.includes('GIT_AUTHOR_NAME'), 'hook ran with the environment');
    assert.ok(!/DIARY_KEY/.test(env), 'hook environment is clean');
    assert.ok(!env.includes(c.key));
    const r2 = runCli(['sync', '--no-push'], { vault: c.dir, key: c.key, env: GITENV });
    c.vault.writeFile('b.md', buf('y'));
    fs.rmSync(out);
    const r3 = runCli(['sync', '--no-push'], { vault: c.dir, key: c.key, env: GITENV });
    assert.equal(r3.code, 0, r3.stderr);
    const env3 = fs.readFileSync(out, 'utf8');
    assert.ok(!/DIARY_KEY/.test(env3) && !env3.includes(c.key));
    assert.equal(r2.code, 0);
  });

  test('childEnv() strips the key variables and disables git prompts', () => {
    const saved = { k: process.env.DIARY_KEY, f: process.env.DIARY_KEY_FILE };
    process.env.DIARY_KEY = 'adk1-secret';
    process.env.DIARY_KEY_FILE = '/x/y';
    try {
      const e = childEnv();
      assert.equal(e.DIARY_KEY, undefined);
      assert.equal(e.DIARY_KEY_FILE, undefined);
      assert.equal(e.GIT_TERMINAL_PROMPT, '0');
      assert.ok(e.PATH);
      assert.equal(process.env.DIARY_KEY, 'adk1-secret', 'does not mutate process.env');
    } finally {
      for (const [n, v] of [['DIARY_KEY', saved.k], ['DIARY_KEY_FILE', saved.f]]) {
        if (v === undefined) delete process.env[n]; else process.env[n] = v;
      }
    }
  });

  test('SyncError is exported and is an Error', () => {
    assert.ok(new SyncError('x') instanceof Error);
  });
});

/** Midnight UTC of the day `since` (ms) fell in, and of the next day: the run may cross midnight. */
const utcMidnights = (since) => [0, 1].map((d) => new Date(Math.floor(since / 864e5) * 864e5 + d * 864e5).toISOString());

describe('sync: commit dates', () => {

  test('syncDate is midnight UTC of the UTC day', () => {
    assert.equal(syncDate(new Date('2026-11-28T23:59:59+01:00')), '2026-11-28T00:00:00Z');
  });

  test('commits and rebased commits carry midnight UTC only', () => {
    const c = localRepo();
    const before = Date.now();
    c.vault.writeFile('a.md', buf('a'));
    assert.equal(sync(c, ['--no-push']).code, 0);
    const [au, co] = git(c.repo, ['log', '-1', '--format=%aI %cI']).stdout.trim().split(' ');
    assert.ok(utcMidnights(before).includes(new Date(au).toISOString()));
    assert.equal(new Date(co).toISOString(), new Date(au).toISOString());
  });
});

/** A bare origin, device A (pushed main with an empty vault) and a clone B. */
function setup() {
  const base = tmpDir();
  const bare = path.join(base, 'origin.git');
  assert.equal(git(base, ['init', '-q', '--bare', '-b', 'main', bare]).code, 0);
  const key = generateKey();
  const clone = (name) => {
    const dir = path.join(base, name);
    const r = git(base, ['clone', '-q', bare, dir]);
    assert.equal(r.code, 0, r.stderr);
    git(dir, ['checkout', '-q', '-B', 'main']);
    return dir;
  };
  const A = clone('A');
  Vault.init(path.join(A, 'vault'), key);
  const mk = (repo) => ({ repo, dir: path.join(repo, 'vault'), key, get vault() { return Vault.open(path.join(repo, 'vault'), key); } });
  const a = mk(A);
  const r = sync(a);
  assert.equal(r.code, 0, r.stderr);
  assert.match(r.stdout, /Pushed to origin\/main/);
  const b = mk(clone('B'));
  return { base, bare, key, a, b, mk };
}

describe('sync: two devices and a shared origin', () => {
  test('a rebase onto the remote rewrites committer dates to midnight UTC', () => {
    const { a, b } = setup();
    const before = Date.now();
    b.vault.writeFile('from-b.md', buf('B'));
    assert.equal(sync(b).code, 0);
    a.vault.writeFile('from-a.md', buf('A'));
    const real = { ...GITENV, GIT_AUTHOR_DATE: '2020-01-01T12:34:56Z', GIT_COMMITTER_DATE: '2020-01-01T12:34:56Z' };
    assert.equal(git(a.repo, ['add', 'vault'], { env: real }).code, 0);
    assert.equal(git(a.repo, ['commit', '-q', '-m', 'x'], { env: real }).code, 0);
    const r = sync(a);
    assert.equal(r.code, 0, r.stderr);
    const iso = (f) => new Date(git(a.repo, ['log', '-1', `--format=${f}`]).stdout.trim()).toISOString();
    assert.ok(utcMidnights(before).includes(iso('%cI')));
    assert.equal(iso('%aI'), '2020-01-01T12:34:56.000Z', 'author date kept');
  });

  test('first push sets the upstream; changes flow both ways; no code changes involved', () => {
    const { a, b, bare } = setup();
    assert.equal(git(bare, ['rev-list', '--count', 'main']).stdout.trim(), '1');
    b.vault.writeFile('from-b.md', buf('B wrote this'));
    let r = sync(b);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Pushed to upstream/);
    a.vault.writeFile('from-a.md', buf('A wrote this'));
    r = sync(a);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(a.vault.readText('from-b.md'), 'B wrote this', 'A picked up B\'s entry');
    assert.equal(a.vault.readText('from-a.md'), 'A wrote this');
    r = sync(b);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(b.vault.readText('from-a.md'), 'A wrote this');
    assert.deepEqual(a.vault.verify().problems, []);
    assert.equal(git(a.repo, ['rev-parse', 'HEAD']).stdout, git(bare, ['rev-parse', 'main']).stdout);
    for (const m of ['Update diary']) assert.equal(git(a.repo, ['log', '-1', '--format=%s']).stdout.trim(), m);
  });

  test('upstream changes outside the vault are refused unless --allow-code-changes', () => {
    const { a, b } = setup();
    fs.mkdirSync(path.join(b.repo, 'src'));
    fs.writeFileSync(path.join(b.repo, 'src', 'evil.js'), 'console.log("pwned")');
    git(b.repo, ['add', '-f', 'src/evil.js']);
    git(b.repo, ['commit', '-q', '--no-verify', '-m', 'code'], { env: GITENV });
    assert.equal(git(b.repo, ['push', '-q']).code, 0);
    a.vault.writeFile('mine.md', buf('local entry'));
    let r = sync(a);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /changes to the diary SOFTWARE/);
    assert.match(r.stderr, /src\/evil\.js/);
    assert.match(r.stderr, /--allow-code-changes/);
    assert.match(r.stderr, /committed locally and safe/);
    assert.ok(!fs.existsSync(path.join(a.repo, 'src', 'evil.js')), 'the code was NOT pulled in');
    assert.equal(git(a.repo, ['status', '--porcelain', '--', 'vault']).stdout, '', 'entry is committed locally');
    // explicit opt-in
    r = sync(a, ['--allow-code-changes']);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(fs.existsSync(path.join(a.repo, 'src', 'evil.js')));
    assert.equal(a.vault.readText('mine.md'), 'local entry');
  });

  test('vault-only upstream changes need no opt-in, even with many files', () => {
    const { a, b } = setup();
    for (let i = 0; i < 5; i++) b.vault.writeFile(`n${i}.md`, buf(String(i)));
    assert.equal(sync(b).code, 0);
    a.vault.writeFile('x.md', buf('x'));
    assert.equal(sync(a).code, 0);
  });

  test('a key rotated on another device blocks the push; recover + sync fixes it', () => {
    const { a, b, key, bare } = setup();
    a.vault.writeFile('shared.md', buf('before rotation'));
    assert.equal(sync(a).code, 0);
    assert.equal(sync(b).code, 0);
    // device B rotates the key and pushes
    const rot = runCli(['rotate-key'], { vault: b.dir, key, env: GITENV });
    assert.equal(rot.code, 0, rot.stderr);
    const newKey = rot.stdout.match(/adk1-[A-Za-z0-9_-]{43}/)[0];
    const pushed = sync({ dir: b.dir }, [], { key: newKey });
    assert.equal(pushed.code, 0, pushed.stderr);
    const remoteHead = git(bare, ['rev-parse', 'main']).stdout.trim();
    // device A still has the old key and writes an entry
    a.vault.writeFile('offline.md', buf('written with the old key'));
    const blocked = sync(a);
    assert.equal(blocked.code, 1);
    assert.match(blocked.stderr, /key was rotated on another device/);
    assert.match(blocked.stderr, /Nothing was pushed/);
    assert.match(blocked.stderr, /diary recover --old-key-file/);
    assert.equal(git(bare, ['rev-parse', 'main']).stdout.trim(), remoteHead, 'remote untouched');
    assert.equal(git(a.repo, ['status', '--porcelain', '--', 'vault']).stdout, '', 'but the entry is committed locally');
    // recovery as instructed
    const oldKeyFile = path.join(tmpDir(), 'old-key');
    fs.writeFileSync(oldKeyFile, key + '\n', { mode: 0o600 });
    const pull = git(a.repo, ['pull', '-q', '--rebase'], { env: GITENV });
    assert.equal(pull.code, 0, pull.stderr + pull.stdout);
    const rec = runCli(['recover', '--old-key-file', oldKeyFile], { vault: a.dir, key: newKey, env: GITENV });
    assert.equal(rec.code, 0, rec.stderr);
    assert.match(rec.stdout, /re-encrypted offline\.md/);
    assert.match(rec.stdout, /Recovered 1 item\(s\)/);
    const done = sync({ dir: a.dir }, [], { key: newKey });
    assert.equal(done.code, 0, done.stderr);
    assert.match(done.stdout, /Pushed/);
    const v = Vault.open(a.dir, newKey);
    assert.equal(v.readText('offline.md'), 'written with the old key');
    assert.equal(v.readText('shared.md'), 'before rotation');
    assert.deepEqual(v.verify().problems, []);
    assert.deepEqual(v.brokenMetas(), []);
    assert.equal(git(bare, ['rev-parse', 'main']).stdout, git(a.repo, ['rev-parse', 'HEAD']).stdout);
    assert.match(done.stdout, /Squashed local diary commits/);
    // No blob anywhere in the remote history decrypts the offline entry with the OLD key.
    const objs = git(bare, ['rev-list', '--objects', '--all']).stdout.split('\n').filter(Boolean);
    const oldKeyBuf = Buffer.from(key.slice(5), 'base64url');
    for (const line of objs) {
      const [sha, file] = line.split(' ');
      if (!file || !/^vault\/[md]\/[0-9a-f]{32}$/.test(file)) continue;
      const blob = git(bare, ['cat-file', 'blob', sha], { encoding: 'buffer' }).stdout;
      const id = file.slice(-32);
      for (const kind of ['meta', 'data']) {
        let pt = null;
        try {
          pt = decryptBlob(oldKeyBuf, kind, id, blob).toString('utf8');
        } catch { /* expected */ }
        assert.ok(!pt || !pt.includes('written with the old key') && !pt.includes('offline.md'), `old-key blob ${file} was published`);
      }
    }
  });

  test('after a rotation, pulling without recover cannot publish old-key blobs', () => {
    const { a, b, key } = setup();
    assert.equal(sync(a).code, 0);
    assert.equal(sync(b).code, 0);
    const rot = runCli(['rotate-key'], { vault: b.dir, key, env: GITENV });
    const newKey = rot.stdout.match(/adk1-[A-Za-z0-9_-]{43}/)[0];
    assert.equal(sync({ dir: b.dir }, [], { key: newKey }).code, 0);
    a.vault.writeFile('offline.md', buf('old key text'));
    assert.equal(sync(a).code, 1);
    assert.equal(git(a.repo, ['pull', '-q', '--rebase'], { env: GITENV }).code, 0);
    const r = sync({ dir: a.dir }, [], { key: newKey });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /not encrypted with the current key/);
    assert.match(r.stderr, /diary recover/);
  });

  test('pushing requires the key', () => {
    const { a } = setup();
    a.vault.writeFile('x.md', buf('x'));
    const r = sync(a, [], { key: '' });
    assert.equal(r.code, 1);
    assert.match(r.stderr, /Refusing to push without the diary key/);
    assert.equal(sync(a, ['--no-push'], { key: '' }).code, 0);
  });

  test('rotating the key locally (this device) and pushing is allowed', () => {
    const { a, key, bare } = setup();
    a.vault.writeFile('x.md', buf('x'));
    assert.equal(sync(a).code, 0);
    const rot = runCli(['rotate-key'], { vault: a.dir, key, env: GITENV });
    const nk = rot.stdout.match(/adk1-[A-Za-z0-9_-]{43}/)[0];
    const r = sync(a, [], { key: nk });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(git(bare, ['rev-parse', 'main']).stdout, git(a.repo, ['rev-parse', 'HEAD']).stdout);
  });
});

describe('catch-up: branches from other sessions', () => {
  const catchUp = (c) => runCli(['catch-up'], { vault: c.dir, key: c.key, env: GITENV });
  /** Commit what B wrote (no push) and publish it as origin/<branch>, the way a cloud session does. */
  const pushBranch = (b, branch = 'claude/x') => {
    git(b.repo, ['checkout', '-q', '-B', branch]);
    assert.equal(sync(b, ['--no-push']).code, 0);
    const r = git(b.repo, ['push', '-q', 'origin', `HEAD:${branch}`]);
    assert.equal(r.code, 0, r.stderr);
  };

  test('merges an entry from another branch, with a neutral message', () => {
    const { a, b } = setup();
    b.vault.writeFile('appt.md', buf('doctor on monday'));
    pushBranch(b);
    const r = catchUp(a);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(a.vault.readText('appt.md'), 'doctor on monday');
    assert.match(r.stdout, /origin\/claude\/x/);
    assert.equal(git(a.repo, ['log', '-1', '--format=%s']).stdout.trim(), 'Update diary');
  });

  test('skips a branch that changes files outside the diary', () => {
    const { a, b } = setup();
    git(b.repo, ['checkout', '-q', '-B', 'claude/x']);
    fs.mkdirSync(path.join(b.repo, 'src'));
    fs.writeFileSync(path.join(b.repo, 'src', 'evil.js'), 'console.log("pwned")');
    git(b.repo, ['add', '-f', 'src/evil.js']);
    git(b.repo, ['commit', '-q', '--no-verify', '-m', 'code'], { env: GITENV });
    b.vault.writeFile('appt.md', buf('doctor'));
    pushBranch(b);
    const r = catchUp(a);
    assert.equal(r.code, 0, r.stderr);
    assert.ok(!fs.existsSync(path.join(a.repo, 'src', 'evil.js')));
    assert.match(r.stdout, /origin\/claude\/x.*outside the diary/);
  });

  test('the same entry edited on both sides merges and keeps both versions', () => {
    const { a, b } = setup();
    a.vault.writeFile('today.md', buf('start'));
    assert.equal(sync(a).code, 0);
    assert.equal(git(b.repo, ['pull', '-q'], { env: GITENV }).code, 0);
    b.vault.writeFile('today.md', buf('from the phone'));
    pushBranch(b);
    a.vault.writeFile('today.md', buf('from the laptop'));
    assert.equal(sync(a, ['--no-push']).code, 0);
    const r = catchUp(a);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Merged 1/);
    const texts = a.vault.list().filter((m) => m.kind === 'file' && m.path.startsWith('today')).map((m) => a.vault.readText(m.path)).sort();
    assert.deepEqual(texts, ['from the laptop', 'from the phone']);
  });

  test('a git-level conflict is reported and leaves no merge in progress', () => {
    const { a, b } = setup();
    const blob = git(a.repo, ['ls-files', 'vault/m']).stdout.split('\n').find((f) => /[0-9a-f]{32}$/.test(f));
    const clobber = (c, text) => {
      fs.writeFileSync(path.join(c.repo, blob), text);
      git(c.repo, ['commit', '-q', '--no-verify', '-am', 'x'], { env: GITENV });
    };
    git(b.repo, ['checkout', '-q', '-B', 'claude/x']);
    clobber(b, 'one');
    assert.equal(git(b.repo, ['push', '-q', 'origin', 'HEAD:claude/x']).code, 0);
    clobber(a, 'two');
    const r = catchUp(a);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /origin\/claude\/x.*could not be merged/);
    assert.ok(!fs.existsSync(path.join(a.repo, '.git', 'MERGE_HEAD')));
    assert.equal(git(a.repo, ['status', '--porcelain']).stdout, '');
  });

  test('skips merging while the vault has unsynced changes', () => {
    const { a, b } = setup();
    b.vault.writeFile('appt.md', buf('doctor'));
    pushBranch(b);
    a.vault.writeFile('draft.md', buf('not synced yet'));
    const r = catchUp(a);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /diary sync --no-push/);
    assert.match(r.stdout, /origin\/claude\/x/);
    assert.equal(a.vault.readText('draft.md'), 'not synced yet');
    assert.throws(() => a.vault.readText('appt.md'));
  });

  test('works in a single-branch clone', () => {
    const { base, bare, b, mk } = setup();
    b.vault.writeFile('appt.md', buf('doctor'));
    pushBranch(b);
    const C = path.join(base, 'C');
    assert.equal(git(base, ['clone', '-q', '--single-branch', '-b', 'main', bare, C]).code, 0);
    const c = mk(C);
    const r = catchUp(c);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(c.vault.readText('appt.md'), 'doctor');
  });

  test('a branch without a common history is reported, not merged', () => {
    const { a, b } = setup();
    git(b.repo, ['checkout', '-q', '--orphan', 'claude/y']);
    b.vault.writeFile('other.md', buf('unrelated'));
    assert.equal(sync(b, ['--no-push']).code, 0);
    assert.equal(git(b.repo, ['push', '-q', 'origin', 'HEAD:claude/y']).code, 0);
    const r = catchUp(a);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /origin\/claude\/y.*no common history/);
  });

  test('a failed fetch is reported and is not an error', () => {
    const { a } = setup();
    git(a.repo, ['remote', 'set-url', 'origin', path.join(tmpDir(), 'missing.git')]);
    const r = catchUp(a);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Could not fetch/);
  });

  test('the session-start hook merges another branch before loading recent entries', () => {
    const { a, b } = setup();
    git(b.repo, ['checkout', '-q', '-B', 'claude/x']);
    assert.equal(runCli(['note', 'doctor appointment went fine'], { vault: b.dir, key: b.key }).code, 0);
    pushBranch(b);
    const r = runCli(['context', '--hook'], { vault: a.dir, key: a.key, env: GITENV });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /merged.*origin\/claude\/x/i);
    assert.match(r.stdout, /doctor appointment went fine/);
    assert.ok(r.stdout.length < 10000);
  });

  test('the session-start hook reports a failed fetch and still prints the context', () => {
    const { a } = setup();
    git(a.repo, ['remote', 'set-url', 'origin', path.join(tmpDir(), 'missing.git')]);
    const r = runCli(['context', '--hook'], { vault: a.dir, key: a.key, env: GITENV });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Could not fetch/);
    assert.match(r.stdout, /# Diary context/);
  });

  test('a branch that changes only code is not mentioned', () => {
    const { a, b } = setup();
    git(b.repo, ['checkout', '-q', '-B', 'feature']);
    fs.mkdirSync(path.join(b.repo, 'src'));
    fs.writeFileSync(path.join(b.repo, 'src', 'x.js'), '1');
    git(b.repo, ['add', '-f', 'src/x.js']);
    git(b.repo, ['commit', '-q', '--no-verify', '-m', 'code'], { env: GITENV });
    assert.equal(git(b.repo, ['push', '-q', 'origin', 'HEAD:feature']).code, 0);
    const r = catchUp(a);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout, 'Diary branches: up to date.\n');
  });

  test('many unmergeable branches keep the hook output under its limit', () => {
    const { a, b } = setup();
    git(b.repo, ['checkout', '-q', '-B', 'claude/x']);
    fs.mkdirSync(path.join(b.repo, 'src'));
    fs.writeFileSync(path.join(b.repo, 'src', 'x.js'), '1');
    git(b.repo, ['add', '-f', 'src/x.js']);
    git(b.repo, ['commit', '-q', '--no-verify', '-m', 'code'], { env: GITENV });
    b.vault.writeFile('appt.md', buf('doctor'));
    assert.equal(sync(b, ['--no-push']).code, 0);
    const refspecs = Array.from({ length: 150 }, (_, i) => `HEAD:refs/heads/claude/session-with-a-long-name-${i}`);
    assert.equal(git(b.repo, ['push', '-q', 'origin', ...refspecs]).code, 0);
    a.vault.writeFile('mine.md', buf('local entry'));
    assert.equal(sync(a).code, 0);
    const r = runCli(['context', '--hook'], { vault: a.dir, key: a.key, env: GITENV });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.length < 10000, `hook output is ${r.stdout.length} chars`);
    assert.match(r.stdout, /and \d+ more/);
    assert.match(r.stdout, /# Diary context/);
  });

  test('a branch written under an older key is not merged', () => {
    const { a, b, key } = setup();
    b.vault.writeFile('appt.md', buf('doctor'));
    pushBranch(b);
    const rot = runCli(['rotate-key'], { vault: a.dir, key, env: GITENV });
    const nk = rot.stdout.match(/adk1-[A-Za-z0-9_-]{43}/)[0];
    assert.equal(sync({ dir: a.dir }, [], { key: nk }).code, 0);
    const r = runCli(['catch-up'], { vault: a.dir, key: nk, env: GITENV });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /origin\/claude\/x.*different diary key/);
    Vault.open(a.dir, nk).writeFile('after.md', buf('x'));
    const s2 = sync({ dir: a.dir }, [], { key: nk });
    assert.equal(s2.code, 0, s2.stderr);
  });

  test('a vault at the repository root never merges branches', () => {
    const repo = initGitRepo();
    const key = generateKey();
    Vault.init(repo, key);
    git(repo, ['add', '-A']);
    git(repo, ['commit', '-q', '--no-verify', '-m', 'x'], { env: GITENV });
    const r = runCli(['catch-up'], { vault: repo, key, env: GITENV });
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /repository root/);
  });

  test('git merge.log cannot add the branch name to the merge message', () => {
    const { a, b } = setup();
    git(a.repo, ['config', 'merge.log', 'true']);
    b.vault.writeFile('appt.md', buf('doctor'));
    pushBranch(b);
    a.vault.writeFile('mine.md', buf('local'));
    assert.equal(sync(a, ['--no-push']).code, 0);
    assert.equal(catchUp(a).code, 0);
    assert.equal(git(a.repo, ['log', '-1', '--format=%B']).stdout.trim(), 'Update diary');
    assert.equal(git(a.repo, ['rev-list', '--parents', '-n', '1', 'HEAD']).stdout.trim().split(' ').length, 3, 'a merge commit');
  });

  test('catch-up does not claim "up to date" after a failure', () => {
    const { a } = setup();
    git(a.repo, ['remote', 'set-url', 'origin', path.join(tmpDir(), 'missing.git')]);
    const r = catchUp(a);
    assert.doesNotMatch(r.stdout, /up to date/);
  });

  test('a branch already merged is not reported again', () => {
    const { a, b } = setup();
    b.vault.writeFile('appt.md', buf('doctor'));
    pushBranch(b);
    assert.equal(catchUp(a).code, 0);
    const n = logCount(a.repo);
    const r = catchUp(a);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /up to date/);
    assert.equal(logCount(a.repo), n);
  });
});

describe('sync: from a side branch, also try main', () => {
  const onBranch = (c, branch = 'claude/x') => git(c.repo, ['checkout', '-q', '-B', branch]);
  const head = (repo, rev = 'HEAD') => git(repo, ['rev-parse', rev]).stdout.trim();

  test('a vault-only side branch fast-forwards main', () => {
    const { b, bare } = setup();
    onBranch(b);
    b.vault.writeFile('appt.md', buf('doctor'));
    const r = sync(b);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Also pushed to origin\/main/);
    assert.equal(head(bare, 'main'), head(b.repo));
  });

  test('a branch with code changes is never pushed to main', () => {
    const { b, bare } = setup();
    const before = head(bare, 'main');
    onBranch(b);
    fs.mkdirSync(path.join(b.repo, 'src'));
    fs.writeFileSync(path.join(b.repo, 'src', 'x.js'), '1');
    git(b.repo, ['add', '-f', 'src/x.js']);
    git(b.repo, ['commit', '-q', '--no-verify', '-m', 'code'], { env: GITENV });
    b.vault.writeFile('appt.md', buf('doctor'));
    const r = sync(b);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(head(bare, 'main'), before);
    assert.doesNotMatch(r.stdout, /origin\/main/);
  });

  test('a refused push to main is reported and is not an error', () => {
    const { a, b, bare } = setup();
    a.vault.writeFile('laptop.md', buf('moved main'));
    assert.equal(sync(a).code, 0);
    onBranch(b);
    b.vault.writeFile('appt.md', buf('doctor'));
    const r = sync(b);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stdout, /Could not push to origin\/main/);
    assert.equal(head(bare, 'claude/x'), head(b.repo));
    assert.equal(head(bare, 'main'), head(a.repo));
  });

  test('sync on main pushes once and says nothing about main', () => {
    const { a } = setup();
    a.vault.writeFile('x.md', buf('x'));
    const r = sync(a);
    assert.equal(r.code, 0, r.stderr);
    assert.doesNotMatch(r.stdout, /Also pushed|Could not push/);
  });
});
