import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { encryptBlob, randomId } from '../src/crypto.js';
import { checkStaged, stagedVaultBlobs, readStaged, readObjects, isAllowedProjectFile } from '../src/hook.js';
import { FORMAT, VAULT_GITIGNORE } from '../src/vault.js';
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
const FORMAT_JSON = JSON.stringify(FORMAT, null, 2) + '\n';
const expectedFixed = (n) => (n === '.gitignore' ? VAULT_GITIGNORE : FORMAT_JSON);

function putLink(repo, rel, target) {
  const f = path.join(repo, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.symlinkSync(target, f);
  const r = git(repo, ['add', '-f', '--', rel]);
  assert.equal(r.code, 0, r.stderr);
}

function putExec(repo, rel, data) {
  put(repo, rel, data);
  const r = git(repo, ['update-index', '--chmod=+x', '--', rel]);
  assert.equal(r.code, 0, r.stderr);
}

describe('pre-commit hook (src/hook.js)', () => {
  test('nothing staged passes', () => {
    assert.equal(runHook(fresh()).code, 0);
  });

  test('valid blobs in vault/m, vault/d and keycheck pass, plus the marker files', () => {
    const repo = fresh();
    put(repo, `vault/m/${randomId()}`, blob('meta'));
    put(repo, `vault/d/${randomId()}`, blob('data', 'x', 'y'.repeat(5000)));
    put(repo, 'vault/keycheck', blob('keycheck', 'vault'));
    put(repo, 'vault/vault.json', FORMAT_JSON);
    put(repo, 'vault/.gitignore', VAULT_GITIGNORE);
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
      'docs/photo.jpg', 'docs/scan.pdf', '.claude/settings.local.json', '.claude/notes.md', 'test/fixture.jpg', 'src/data.csv', 'src/x.sh', 'src/noext',
      'bin/diary', 'web/photo.png', '.githooks/x.sh', '.claude/skills/diary/photo.png', '.github/secrets.env',
      'test/fixture.json', 'web/photo.txt', 'docs/notes.txt', '.claude/skills/diary/notes.txt', 'src/x.md', 'src/data.json', 'web/data.json',
    ]) {
      const repo = fresh();
      put(repo, rel, 'content');
      const r = runHook(repo);
      assert.equal(r.code, 1, rel);
      assert.match(r.stderr, /not a known project file \(could be unencrypted diary data\)/, rel);
    }
  });

  test('project code and well-known root files pass', () => {
    const repo = fresh();
    for (const rel of [
      'src/crypto.js', 'src/deep/x.js', 'bin/diary.js', 'test/a.test.js', 'web/app.js', 'docs/FORMAT.md', '.github/workflows/x.yml',
      '.githooks/pre-commit', '.claude/settings.json', '.claude/skills/diary/SKILL.md', 'web/icon.svg', 'web/app.css', 'web/favicon.svg', 'docs/X.md', 'src/X.JS', 'src/lib.mjs', 'src/lib.cjs', '.github/a.yaml', '.github/workflows/y.yml', '.gitignore', '.gitattributes', 'package.json', 'README.md', 'SECURITY.md',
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

describe('stricter rules', () => {
  test('symlinks are blocked inside and outside the vault', () => {
    for (const rel of [`vault/m/${randomId()}`, `vault/d/${randomId()}`, 'vault/keycheck', 'src/link.js', 'docs/link.md', 'web/app.js']) {
      const repo = fresh();
      putLink(repo, rel, '/etc/passwd');
      const r = runHook(repo);
      assert.equal(r.code, 1, rel);
      assert.match(r.stderr, rel.startsWith('vault/') ? /not a regular file \(mode 120000\)/ : /submodules and symlinks are not allowed/, rel);
    }
  });

  test('executable blobs in the vault are blocked (must be mode 100644)', () => {
    const repo = fresh();
    putExec(repo, `vault/m/${randomId()}`, blob());
    const r = runHook(repo);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /not a regular file \(mode 100755\)/);
  });

  test('submodules (gitlinks) are blocked', () => {
    const repo = fresh();
    const sub = fresh();
    git(sub, ['commit', '-q', '--allow-empty', '-m', 'x']);
    const sha = git(sub, ['rev-parse', 'HEAD']).stdout.trim();
    const r0 = git(repo, ['update-index', '--add', '--cacheinfo', `160000,${sha},src/sub`]);
    assert.equal(r0.code, 0, r0.stderr);
    const r = runHook(repo);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /submodules and symlinks are not allowed/);
  });

  test('.gitkeep files in the vault must be empty', () => {
    const repo = fresh();
    put(repo, 'vault/m/.gitkeep', 'smuggled plaintext');
    put(repo, 'vault/d/.gitkeep', '');
    const r = runHook(repo);
    assert.equal(r.code, 1);
    assert.match(r.stderr, /vault\/m\/\.gitkeep: must be empty/);
    assert.ok(!r.stderr.includes('vault/d/.gitkeep'));
  });

  test('vault.json / .gitignore must have the exact expected content (script mode)', () => {
    for (const [rel, content] of [['vault/vault.json', '{"format":"agentic-diary","version":1}'], ['vault/vault.json', FORMAT_JSON + 'extra plaintext'],
      ['vault/.gitignore', '*\n'], ['vault/.gitignore', VAULT_GITIGNORE + '!secret.md\n']]) {
      const repo = fresh();
      put(repo, rel, content);
      const r = runHook(repo);
      assert.equal(r.code, 1, rel);
      assert.match(r.stderr, new RegExp(`${rel.replace('.', '\\.')}: unexpected content`));
    }
    const ok = fresh();
    put(ok, 'vault/vault.json', FORMAT_JSON);
    put(ok, 'vault/.gitignore', VAULT_GITIGNORE);
    assert.equal(runHook(ok).code, 0);
  });

  test('"not a known project file" wording for outside files', () => {
    const repo = fresh();
    put(repo, 'docs/photo.jpg', 'x');
    const r = runHook(repo);
    assert.match(r.stderr, /docs\/photo\.jpg: not a known project file \(could be unencrypted diary data\)/);
  });
});

describe('exported API', () => {
  test('checkStaged returns problem strings (no process exit), honours vaultPrefix and expectedFixed', () => {
    const repo = fresh();
    put(repo, `secrets/vault/m/${randomId()}`, 'plaintext');
    put(repo, `secrets/vault/d/${randomId()}`, blob('data'));
    put(repo, 'secrets/vault/vault.json', 'tampered');
    put(repo, 'photo.jpg', 'x');
    const none = checkStaged(repo, { vaultPrefix: 'secrets/vault' });
    assert.equal(none.length, 2, none.join('|'));
    assert.ok(none.some((p) => /is NOT an encrypted blob/.test(p)));
    assert.ok(none.some((p) => /^photo\.jpg:/.test(p)));
    const strict = checkStaged(repo, { vaultPrefix: 'secrets/vault/', expectedFixed });
    assert.equal(strict.length, 3);
    assert.ok(strict.some((p) => p === 'secrets/vault/vault.json: unexpected content'));
    // default prefix "vault": those files are just "outside files" now
    assert.ok(checkStaged(repo).every((p) => /not a known project file/.test(p)));
    assert.deepEqual(checkStaged(fresh()), []);
  });

  test('stagedVaultBlobs lists added/modified vault files only; readStaged returns the staged bytes', () => {
    const repo = fresh();
    const id1 = randomId();
    const id2 = randomId();
    const b1 = blob();
    put(repo, `vault/m/${id1}`, b1);
    put(repo, `vault/d/${id2}`, blob('data'));
    put(repo, 'vault/keycheck', blob('keycheck', 'vault'));
    put(repo, 'src/x.js', '1');
    assert.deepEqual(stagedVaultBlobs(repo).sort(), [`vault/d/${id2}`, `vault/keycheck`, `vault/m/${id1}`].sort());
    assert.ok(readStaged(repo, `vault/m/${id1}`).equals(b1));
    fs.writeFileSync(path.join(repo, `vault/m/${id1}`), 'changed in worktree only');
    assert.ok(readStaged(repo, `vault/m/${id1}`).equals(b1), 'reads the index, not the working tree');
    git(repo, ['commit', '-q', '--no-verify', '-m', 'seed']);
    assert.deepEqual(stagedVaultBlobs(repo), []);
    git(repo, ['rm', '-q', '-f', '--', `vault/m/${id1}`]);
    assert.deepEqual(stagedVaultBlobs(repo), [], 'deletions are not listed');
    assert.deepEqual(checkStaged(repo), [], 'deleting a vault file is fine');
  });

  test('importing the module does not run the hook (only when it is the entry script)', () => {
    const repo = fresh();
    put(repo, 'photo.jpg', 'x');
    const r = spawnSync(process.execPath, ['--input-type=module', '-e', `await import(${JSON.stringify(HOOK)}); console.log('imported')`], { cwd: repo, encoding: 'utf8' });
    assert.equal(r.status, 0, r.stderr);
    assert.match(r.stdout, /imported/);
    assert.equal(r.stderr, '');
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

describe('isAllowedProjectFile', () => {
  test('every tracked file of this repository outside vault/ is allowed', () => {
    const files = git(ROOT, ['ls-files', '-z']).stdout.split('\0').filter((f) => f && !f.startsWith('vault/'));
    assert.deepEqual(files.filter((f) => !isAllowedProjectFile(f)), []);
  });

  test('refuses unknown files and wrong extensions', () => {
    for (const f of ['docs/draft.txt', 'notes.md', 'src/a.json', '.githooks/x.js', 'unknown/a.js']) assert.equal(isAllowedProjectFile(f), false, f);
    for (const f of ['src/a.js', 'README.md', '.githooks/pre-commit', 'docs/x.md']) assert.equal(isAllowedProjectFile(f), true, f);
    for (const f of ['docs/images/other.png', 'docs/images/hero-entry.jpg', 'docs/hero-entry.png', 'images/hero-entry.png']) assert.equal(isAllowedProjectFile(f), false, f);
    // Every image the README shows can be committed: allowed here and in .gitignore.
    const shown = [...fs.readFileSync(path.join(ROOT, 'README.md'), 'utf8').matchAll(/docs\/images\/[\w-]+\.png/g)].map((m) => m[0]);
    assert.ok(shown.includes('docs/images/hero-entry.png'));
    const ignore = fs.readFileSync(path.join(ROOT, '.gitignore'), 'utf8').split('\n');
    for (const f of shown) {
      assert.equal(isAllowedProjectFile(f), true, f);
      assert.ok(ignore.includes(`!/${f}`), `${f} in .gitignore`);
    }
  });
});

describe('readObjects (batched blob reads)', () => {
  test('reads many objects, split into several git calls, and refuses missing ones', () => {
    const repo = initGitRepo();
    const contents = ['', 'a', 'bb'.repeat(50), 'line\nbreak\n'];
    const shas = contents.map((c) => git(repo, ['hash-object', '-w', '--stdin'], { input: c }).stdout.trim());
    // batchBytes bounds memory: 1 byte forces one `cat-file --batch` per non-empty object.
    for (const [batchBytes, batches] of [[1 << 20, 1], [1, 3]]) {
      const trace = path.join(initGitRepo(), 'trace');
      process.env.GIT_TRACE = trace;
      let got;
      try {
        got = readObjects(repo, [...shas, shas[1]], batchBytes);
      } finally {
        delete process.env.GIT_TRACE;
      }
      assert.deepEqual(shas.map((s) => got.get(s).toString()), contents);
      assert.equal(fs.readFileSync(trace, 'utf8').split('\n').filter((l) => l.includes('built-in: git cat-file --batch\n') || /built-in: git cat-file --batch$/.test(l)).length, batches);
    }
    assert.throws(() => readObjects(repo, ['0'.repeat(40)]), /cannot read/);
    assert.throws(() => readObjects(repo, ['a\nb']), /newlines/);
  });

  test('the git processes of the guard never see DIARY_KEY, even when the caller still has it', () => {
    const repo = initGitRepo();
    fs.mkdirSync(path.join(repo, 'vault', 'm'), { recursive: true });
    const id = randomId();
    fs.writeFileSync(path.join(repo, 'vault', 'm', id), encryptBlob(crypto.randomBytes(32), 'meta', id, Buffer.from('{}'), { minPadded: 2048 }));
    git(repo, ['add', 'vault']);
    // A stand-in git first on PATH records whether the key reached it, then runs the real git.
    const bin = initGitRepo();
    const log = path.join(bin, 'log');
    const realGit = spawnSync('sh', ['-c', 'command -v git'], { encoding: 'utf8' }).stdout.trim();
    fs.writeFileSync(path.join(bin, 'git'), `#!/bin/sh\necho "$1 \${DIARY_KEY:+LEAK}\${DIARY_KEY_FILE:+LEAK}" >> '${log}'\nexec '${realGit}' "$@"\n`, { mode: 0o755 });
    const saved = { PATH: process.env.PATH, DIARY_KEY: process.env.DIARY_KEY, DIARY_KEY_FILE: process.env.DIARY_KEY_FILE };
    Object.assign(process.env, { PATH: `${bin}:${saved.PATH}`, DIARY_KEY: 'adk1-secret', DIARY_KEY_FILE: '/x/y' });
    try {
      assert.deepEqual(checkStaged(repo), []);
      readStaged(repo, `vault/m/${id}`);
    } finally {
      for (const [n, v] of Object.entries(saved)) {
        if (v === undefined) delete process.env[n]; else process.env[n] = v;
      }
    }
    const calls = fs.readFileSync(log, 'utf8').trim().split('\n');
    assert.ok(calls.some((l) => l.startsWith('cat-file')));
    assert.deepEqual(calls.filter((l) => l.includes('LEAK')), []);
  });
});
