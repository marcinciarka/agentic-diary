import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { Vault } from '../src/vault.js';
import { generateKey } from '../src/crypto.js';
import { initVault, runCli, tmpDir, git, initGitRepo, ROOT } from './helpers.js';

import { run, cat, KEY_RE } from './cli-helpers.js';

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
  test('mv and attach refuse .diary/: only settings-write changes settings', () => {
    const ctx = initVault();
    run(ctx, ['write', 'x.md', '--text', 'hello']);
    const local = path.join(tmpDir(), 'x.md');
    fs.writeFileSync(local, 'hello');
    const before = run(ctx, ['cat', '--raw', '.diary/instructions.md']).stdout;
    for (const args of [
      ['mv', 'x.md', '.diary/instructions.md', '--force'], ['mv', '.diary/instructions.md', 'y.md'], ['mv', '.diary', 'y'],
      ['attach', local, '.diary/instructions.md', '--force'], ['attach', local, '.diary/'],
    ]) {
      const r = run(ctx, args);
      assert.equal(r.code, 2, args.join(' '));
      assert.match(r.stderr, /settings-write/);
    }
    assert.equal(run(ctx, ['cat', '--raw', '.diary/instructions.md']).stdout, before);
  });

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
