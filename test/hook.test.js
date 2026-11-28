import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { encryptBlob, randomId } from '../src/crypto.js';
import { initGitRepo, git, ROOT } from './helpers.js';

const HOOK = path.join(ROOT, 'src', 'hook.js');
const KEY = crypto.randomBytes(32);
const blob = (kind = 'meta', id = randomId(), data = 'x') => encryptBlob(KEY, kind, id, Buffer.from(data));

function put(repo, rel, data) {
  const f = path.join(repo, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, data);
  const r = git(repo, ['add', '-f', '--', rel]);
  assert.equal(r.code, 0, r.stderr);
}

function runHook(repo, env = {}) {
  const e = { ...process.env, ...env };
  if (!('DIARY_ALLOW_PLAINTEXT' in env)) delete e.DIARY_ALLOW_PLAINTEXT;
  const r = spawnSync(process.execPath, [HOOK], { cwd: repo, env: e, encoding: 'utf8' });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

const fresh = () => initGitRepo();

describe('pre-commit hook (src/hook.js)', () => {
  test('nothing staged passes', () => {
    assert.equal(runHook(fresh()).code, 0);
  });

  test('valid blobs in vault/m, vault/d and keycheck pass, plus the marker files', () => {
    const repo = fresh();
    put(repo, `vault/m/${randomId()}`, blob('meta'));
    put(repo, `vault/d/${randomId()}`, blob('data', 'x', 'y'.repeat(5000)));
    put(repo, 'vault/keycheck', blob('keycheck', 'vault'));
    put(repo, 'vault/vault.json', '{"format":"agentic-diary","version":1}');
    put(repo, 'vault/.gitignore', '*\n');
    put(repo, 'vault/m/.gitkeep', '');
    put(repo, 'vault/d/.gitkeep', '');
    const r = runHook(repo);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stderr, '');
  });

  test('plaintext in vault/m/<id> is blocked and named in the message', () => {
    const repo = fresh();
    const id = randomId();
    put(repo, `vault/m/${id}`, '# my diary\n'.repeat(50));
    const r = runHook(repo);
    assert.equal(r.code, 1);
    assert.match(r.stderr, new RegExp(`vault/m/${id}: is NOT an encrypted blob`));
    assert.match(r.stderr, /commit blocked/);
  });

  test('plaintext in vault/d/<id> and in keycheck is blocked', () => {
    const repo = fresh();
    put(repo, `vault/d/${randomId()}`, 'plain');
    put(repo, 'vault/keycheck', 'plain');
    const r = runHook(repo);
    assert.equal(r.code, 1);
    assert.equal(r.stderr.match(/is NOT an encrypted blob/g).length, 2);
  });

  test('real-looking but invalid blobs are blocked (bad magic, truncated, appended junk, random)', () => {
    for (const mutate of [
      (b) => { const c = Buffer.from(b); c[0] ^= 1; return c; },
      (b) => b.subarray(0, b.length - 1),
      (b) => Buffer.concat([b, Buffer.from('trailer')]),
      () => crypto.randomBytes(320),
    ]) {
      const repo = fresh();
      put(repo, `vault/m/${randomId()}`, mutate(blob()));
      assert.equal(runHook(repo).code, 1);
    }
  });

  test('unexpected names inside vault/ are blocked', () => {
    for (const rel of [
      'vault/secret.md', 'vault/photo.jpg', 'vault/m/notes.md', 'vault/m/' + 'A'.repeat(32), 'vault/m/' + 'a'.repeat(31),
      'vault/m/' + 'a'.repeat(33), 'vault/d/sub/' + 'a'.repeat(32), 'vault/other/' + 'a'.repeat(32), 'vault/x/keycheck',
      'vault/m/2024-photo.jpg', 'vault/d/face.jpg',
    ]) {
      const repo = fresh();
      put(repo, rel, blob());
      const r = runHook(repo);
      assert.equal(r.code, 1, rel);
      assert.match(r.stderr, /unexpected file inside the vault/, rel);
    }
  });

  test('files outside the vault and project code are blocked', () => {
    for (const rel of [
      'photo.jpg', 'notes.md', 'diary-2026.md', 'images/a.png', 'vault.json', 'keycheck', 'm/' + 'a'.repeat(32),
      'srcx/a.js', 'vaultx/m/' + 'a'.repeat(32), 'my photo.jpg', 'sub/src/x.js', '.env', 'NOTES.txt', 'README.md.bak',
    ]) {
      const repo = fresh();
      put(repo, rel, 'content');
      const r = runHook(repo);
      assert.equal(r.code, 1, rel);
      assert.match(r.stderr, /file outside the vault and the project code/, rel);
    }
  });

  test('project code and well-known root files pass', () => {
    const repo = fresh();
    for (const rel of [
      'src/crypto.js', 'src/deep/x.js', 'bin/diary.js', 'test/a.test.js', 'web/app.js', 'docs/FORMAT.md', '.github/workflows/x.yml',
      '.githooks/pre-commit', '.claude/settings.json', '.gitignore', '.gitattributes', 'package.json', 'README.md', 'SECURITY.md',
      'CLAUDE.md', 'AGENTS.md', 'LICENSE', 'diary',
    ]) put(repo, rel, 'ok');
    const r = runHook(repo);
    assert.equal(r.code, 0, r.stderr);
  });

  test('DIARY_ALLOW_PLAINTEXT=1 overrides; other values do not', () => {
    const repo = fresh();
    put(repo, 'photo.jpg', 'x');
    put(repo, `vault/m/${randomId()}`, 'plaintext');
    assert.equal(runHook(repo).code, 1);
    assert.equal(runHook(repo, { DIARY_ALLOW_PLAINTEXT: '1' }).code, 0);
    for (const v of ['0', 'true', 'yes', '']) assert.equal(runHook(repo, { DIARY_ALLOW_PLAINTEXT: v }).code, 1, JSON.stringify(v));
  });

  test('the staged (index) content is checked, not the working tree', () => {
    const repo = fresh();
    const rel = `vault/m/${randomId()}`;
    put(repo, rel, 'plaintext staged');
    fs.writeFileSync(path.join(repo, rel), blob()); // working tree now looks fine
    assert.equal(runHook(repo).code, 1);
    // the reverse: valid blob staged, then plaintext in the working tree only -> allowed (not part of the commit)
    const repo2 = fresh();
    put(repo2, rel, blob());
    fs.writeFileSync(path.join(repo2, rel), 'plaintext unstaged');
    assert.equal(runHook(repo2).code, 0);
  });

  test('staged deletions are not checked; modifications are', () => {
    const repo = fresh();
    put(repo, 'photo.jpg', 'x');
    assert.equal(git(repo, ['commit', '-q', '--no-verify', '-m', 'seed']).code, 0);
    assert.equal(git(repo, ['rm', '-q', '--', 'photo.jpg']).code, 0);
    assert.equal(runHook(repo).code, 0, 'removing a plaintext file must be allowed');
    git(repo, ['reset', '-q']);
    put(repo, 'photo.jpg', 'changed');
    assert.equal(runHook(repo).code, 1);
  });

  test('mixed: one bad file among good ones is reported, good ones are not', () => {
    const repo = fresh();
    const good = `vault/m/${randomId()}`;
    put(repo, good, blob());
    put(repo, 'src/a.js', '1');
    put(repo, 'secret.pdf', 'x');
    const r = runHook(repo);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /secret\.pdf/);
    assert.ok(!r.stderr.includes(good));
    assert.ok(!r.stderr.includes('src/a.js'));
  });

  test('large staged blob (5 MB) is verified', () => {
    const repo = fresh();
    put(repo, `vault/d/${randomId()}`, encryptBlob(KEY, 'data', 'x', crypto.randomBytes(5 * 1024 * 1024)));
    assert.equal(runHook(repo).code, 0);
  });
});

describe('.githooks/pre-commit end to end', () => {
  function repoWithHook() {
    const repo = fresh();
    fs.cpSync(path.join(ROOT, 'src'), path.join(repo, 'src'), { recursive: true });
    fs.cpSync(path.join(ROOT, '.githooks'), path.join(repo, '.githooks'), { recursive: true });
    fs.chmodSync(path.join(repo, '.githooks', 'pre-commit'), 0o755);
    fs.writeFileSync(path.join(repo, 'package.json'), '{"type":"module"}');
    git(repo, ['config', 'core.hooksPath', '.githooks']);
    return repo;
  }

  test('git commit is refused for plaintext and accepted for blobs and code', () => {
    const repo = repoWithHook();
    put(repo, 'src/new.js', '// code');
    put(repo, `vault/m/${randomId()}`, blob());
    let r = git(repo, ['commit', '-q', '-m', 'ok']);
    assert.equal(r.code, 0, r.stderr);
    put(repo, 'photo.jpg', 'PLAINTEXT-PHOTO');
    r = git(repo, ['commit', '-q', '-m', 'bad']);
    assert.notEqual(r.code, 0);
    assert.match(r.stderr, /commit blocked/);
    assert.match(r.stderr, /photo\.jpg/);
    assert.equal(git(repo, ['log', '--format=%s']).stdout.trim(), 'ok');
    r = git(repo, ['commit', '-q', '-m', 'forced'], { env: { DIARY_ALLOW_PLAINTEXT: '1' } });
    assert.equal(r.code, 0, r.stderr);
  });
});
