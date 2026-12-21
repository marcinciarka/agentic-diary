// Merging diary entries that other sessions left on their own branches, and sync pushing a side branch to main.
import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Vault } from '../src/vault.js';
import { generateKey } from '../src/crypto.js';
import { runCli, tmpDir, git, initGitRepo } from './helpers.js';
import { GITENV, buf, sync, logCount, setup } from './sync-helpers.js';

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
    assert.doesNotMatch(r.stdout, /up to date/);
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
    // 8 branches: more than the hook shows (5), each with a long name.
    const refspecs = Array.from({ length: 8 }, (_, i) => `HEAD:refs/heads/claude/session-with-a-long-name-${'x'.repeat(200)}-${i}`);
    assert.equal(git(b.repo, ['push', '-q', 'origin', ...refspecs]).code, 0);
    a.vault.writeFile('mine.md', buf('local entry'));
    assert.equal(sync(a).code, 0);
    const r = runCli(['context', '--hook'], { vault: a.dir, key: a.key, env: GITENV });
    assert.equal(r.code, 0, r.stderr);
    assert.ok(r.stdout.length < 10000, `hook output is ${r.stdout.length} chars`);
    assert.match(r.stdout, /and 3 more/);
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
});
