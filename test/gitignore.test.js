import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { Vault } from '../src/vault.js';
import { initGitRepo, git, ROOT } from './helpers.js';

const ID = () => crypto.randomBytes(16).toString('hex');
let repo;
let vaultDir;
let key;
let blobs;
let status; // path -> '??' | '!!'

function touch(rel, data = 'x') {
  const f = path.join(repo, rel);
  fs.mkdirSync(path.dirname(f), { recursive: true });
  fs.writeFileSync(f, data);
}

function ignored(rel) {
  const r = git(repo, ['check-ignore', '-q', '--no-index', '--', rel]);
  assert.ok(r.code === 0 || r.code === 1, r.stderr);
  return r.code === 0;
}

describe('.gitignore allow-list', () => {
  before(() => {
    repo = initGitRepo();
    fs.copyFileSync(path.join(ROOT, '.gitignore'), path.join(repo, '.gitignore'));
    vaultDir = path.join(repo, 'vault');
    key = Vault.init(vaultDir);
    const v = Vault.open(vaultDir, key);
    v.writeFile('journal/2026/11/entry.md', Buffer.from('hello'));
    v.writeFile('journal/2026/11/photo.jpg', crypto.randomBytes(3000));
    // plaintext that must never be committed
    for (const f of ['photo.jpg', 'notes.md', 'diary.txt', 'images/holiday.png', 'docs-draft/secret.docx', '.env', 'vault.json', 'keycheck']) touch(f);
    touch('vault/secret.md');
    touch('vault/photo.jpg');
    touch('vault/sub/dir/x.md');
    touch('vault/.tmp-abcdef');
    touch('vault/m/.tmp-abcdef');
    touch('vault/d/.tmp-abcdef');
    touch('.tmp-rootleftover');
    touch('vault/m/notes.md');
    touch('vault/d/notes.txt');
    // project files that should be tracked
    for (const f of ['src/a.js', 'bin/diary.js', 'test/a.test.js', 'web/app.js', 'docs/FORMAT.md', 'package.json', 'README.md', 'CLAUDE.md', 'AGENTS.md', 'LICENSE', 'diary', '.gitattributes', '.github/workflows/x.yml', '.githooks/pre-commit', '.claude/settings.json', 'SECURITY.md']) touch(f);
    for (const f of ['.claude/settings.local.json', '.claude/notes.md', '.claude/projects/x.json', 'src/photo.jpg', 'docs/scan.pdf', 'web/pic.png', 'test/clip.mp4', 'src/x.heic', 'docs/a.docx', 'bin/archive.zip', '.env.local', 'journal/a.jpeg', 'vault/pic.jpg']) touch(f);
    for (const f of ['.claude/skills/diary/SKILL.md', '.claude/settings.json']) touch(f);
    touch('node_modules/pkg/index.js');
    touch('server.log');
    touch('src/.DS_Store');
    const r = git(repo, ['status', '--porcelain', '--ignored', '-uall']);
    assert.equal(r.code, 0, r.stderr);
    status = new Map(r.stdout.split('\n').filter(Boolean).map((l) => [l.slice(3), l.slice(0, 2)]));
    blobs = fs.readdirSync(path.join(vaultDir, 'm')).filter((n) => /^[0-9a-f]{32}$/.test(n)).map((n) => `vault/m/${n}`)
      .concat(fs.readdirSync(path.join(vaultDir, 'd')).filter((n) => /^[0-9a-f]{32}$/.test(n)).map((n) => `vault/d/${n}`));
  });

  test('random files at the repository root and in unlisted folders are ignored', () => {
    for (const f of ['photo.jpg', 'notes.md', 'diary.txt', 'images/holiday.png', 'docs-draft/secret.docx', '.env', 'vault.json', 'keycheck', '.tmp-rootleftover']) {
      assert.equal(status.get(f), '!!', `${f}: ${status.get(f)}`);
      assert.equal(ignored(f), true, f);
    }
  });

  test('encrypted blobs (vault/m/<id>, vault/d/<id>) are NOT ignored', () => {
    assert.ok(blobs.length >= 6);
    for (const b of blobs) {
      assert.equal(status.get(b), '??', `${b}: ${status.get(b)}`);
      assert.equal(ignored(b), false, b);
    }
  });

  test('vault marker files are not ignored', () => {
    for (const f of ['vault/vault.json', 'vault/keycheck', 'vault/.gitignore', 'vault/m/.gitkeep', 'vault/d/.gitkeep']) {
      assert.equal(status.get(f), '??', `${f}: ${status.get(f)}`);
    }
  });

  test('vault temp files are ignored', () => {
    for (const f of ['vault/.tmp-abcdef', 'vault/m/.tmp-abcdef', 'vault/d/.tmp-abcdef']) {
      assert.equal(status.get(f), '!!', f);
      assert.equal(ignored(f), true, f);
    }
  });

  test('plaintext inside the vault dir is ignored', () => {
    for (const f of ['vault/secret.md', 'vault/photo.jpg', 'vault/sub/dir/x.md']) {
      assert.equal(status.get(f), '!!', `${f}: ${status.get(f)}`);
      assert.equal(ignored(f), true, f);
    }
  });

  test('plaintext named like a hex-prefixed file inside m/ or d/ is not hidden by .gitignore', {
  }, () => {
    touch('vault/m/2024-photo.jpg');
    touch('vault/d/cafe-notes.txt');
    for (const f of ['vault/m/2024-photo.jpg', 'vault/d/cafe-notes.txt']) assert.equal(ignored(f), true, f);
  });

  test('plaintext named like a hex-prefixed file is at least caught by the commit hook', () => {
    // Defence in depth: even if .gitignore lets such a file through, the hook must refuse it.
    touch('vault/m/2024-photo.jpg');
    const r = git(repo, ['add', '-f', '--', 'vault/m/2024-photo.jpg']);
    assert.equal(r.code, 0, r.stderr);
    const res = spawnSync(process.execPath, [path.join(ROOT, 'src', 'hook.js')], { cwd: repo, encoding: 'utf8' });
    assert.equal(res.status, 1);
    git(repo, ['reset', '-q']);
  });

  test('project code and files listed in the allow-list are not ignored', () => {
    for (const f of ['src/a.js', 'bin/diary.js', 'test/a.test.js', 'web/app.js', 'docs/FORMAT.md', 'package.json', 'README.md', 'CLAUDE.md', 'AGENTS.md', 'LICENSE', 'diary', '.gitattributes', '.github/workflows/x.yml', '.githooks/pre-commit', '.claude/settings.json', 'SECURITY.md', '.gitignore']) {
      assert.equal(ignored(f), false, f);
    }
    assert.equal(status.get('src/a.js'), '??');
  });

  test('.claude is ignored except settings.json and skills/', () => {
    for (const f of ['.claude/settings.local.json', '.claude/notes.md', '.claude/projects/x.json']) assert.equal(status.get(f), '!!', f);
    for (const f of ['.claude/settings.json', '.claude/skills/diary/SKILL.md']) {
      assert.equal(status.get(f), '??', f);
      assert.equal(ignored(f), false, f);
    }
  });

  test('media and documents are ignored everywhere, including inside code folders', () => {
    for (const f of ['src/photo.jpg', 'docs/scan.pdf', 'web/pic.png', 'test/clip.mp4', 'src/x.heic', 'docs/a.docx', 'bin/archive.zip', '.env.local', 'journal/a.jpeg', 'vault/pic.jpg']) {
      assert.equal(status.get(f), '!!', `${f}: ${status.get(f)}`);
    }
    for (const f of ['x.jpg', 'a/b/c.png', 'docs/a.pdf', 'x.mp3', 'x.m4a', 'x.ogg', 'x.wav', 'x.mov', 'x.gif', 'x.webp', 'x.avif', 'x.bmp', 'x.tif', 'x.tiff', 'x.heif', 'x.doc', '.env', '.env.production']) {
      assert.equal(ignored(f), true, f);
    }
    for (const f of ['src/ok.js', 'docs/ok.md', 'web/icon.svg', 'web/x.css']) assert.equal(ignored(f), false, f);
    // README screenshots are allowed by exact name only.
    assert.equal(ignored('docs/images/hero-entry.png'), false);
    for (const f of ['docs/images/other.png', 'docs/images/hero-entry.jpg', 'docs/hero-entry.png']) assert.equal(ignored(f), true, f);
  });

  test('node_modules, logs and .DS_Store are ignored', () => {
    assert.equal(status.get('node_modules/pkg/index.js'), '!!');
    assert.equal(status.get('server.log'), '!!');
    assert.equal(status.get('src/.DS_Store'), '!!');
  });

  test('git add -A stages blobs and code but never plaintext', () => {
    const r = git(repo, ['add', '-A']);
    assert.equal(r.code, 0, r.stderr);
    const staged = git(repo, ['diff', '--cached', '--name-only']).stdout.split('\n').filter(Boolean);
    for (const f of ['photo.jpg', 'notes.md', 'images/holiday.png', 'vault/secret.md', 'vault/photo.jpg', 'vault/.tmp-abcdef', '.env']) {
      assert.ok(!staged.includes(f), `${f} must not be staged`);
    }
    for (const b of blobs) assert.ok(staged.includes(b), b);
    assert.ok(staged.includes('src/a.js'));
    git(repo, ['reset', '-q']);
  });
});

describe('.claude/settings.json permissions', () => {
  const perms = JSON.parse(fs.readFileSync(path.join(ROOT, '.claude/settings.json'), 'utf8')).permissions;
  test('denies the key file and env dumps', () => {
    for (const d of ['Read(~/.diary-key)', 'Bash(env)', 'Bash(env:*)', 'Bash(printenv)', 'Bash(printenv:*)']) {
      assert.ok(perms.deny.includes(d), d);
    }
  });
  test('does not pre-approve settings-write, run or config', () => {
    for (const p of ['Bash(./diary settings-write', 'Bash(./diary run', 'Bash(./diary config']) {
      assert.ok(!perms.allow.some((a) => a.startsWith(p)), p);
    }
  });
  test('asks before commands that change settings, delete, decrypt to disk or run programs', () => {
    // delete and del are aliases of rm; the rules match by prefix.
    for (const c of ['config', 'settings-write', 'run', 'rm', 'delete', 'del', 'export', 'import', 'rotate-key']) {
      assert.ok(perms.ask.includes(`Bash(./diary ${c}:*)`), c);
    }
    for (const c of ['check-in', 'catch-up']) assert.ok(perms.allow.includes(`Bash(./diary ${c})`), c);
  });
});
