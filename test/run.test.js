import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { initVault, runCli, tmpDir, ROOT, CLI } from './helpers.js';
import { cleanStaleRunDirs } from '../src/cli.js';

const NODE = process.execPath;
const run = (ctx, args, opts = {}) => runCli(args, { vault: ctx.dir, key: ctx.key, ...opts });
const cat = (ctx, p) => run(ctx, ['cat', p]).stdout;

function setup() {
  const ctx = initVault();
  ctx.vault.writeFile('memes/templates/a.txt', Buffer.from('template A'));
  ctx.vault.writeFile('memes/data.json', Buffer.from('{"n":1}'));
  ctx.vault.writeFile('other/secret.md', Buffer.from('not decrypted'));
  return ctx;
}

describe('diary run', () => {
  test('decrypts --in, runs in the temp dir, writes back new and changed files, wipes the dir', () => {
    const ctx = setup();
    const script = `
      const fs = require('fs');
      const dir = process.env.DIARY_RUN_DIR;
      console.log(JSON.stringify({
        dir, cwdOk: fs.realpathSync(process.cwd()) === dir,
        mode: (fs.statSync(dir).mode & 0o777).toString(8),
        hasKey: 'DIARY_KEY' in process.env || 'DIARY_KEY_FILE' in process.env,
        tpl: fs.readFileSync('memes/templates/a.txt', 'utf8'),
        other: fs.existsSync('other/secret.md'),
        args: process.argv.slice(1),
      }));
      fs.mkdirSync('memes/out');
      fs.writeFileSync('memes/out/b.txt', 'made from ' + fs.readFileSync('memes/templates/a.txt', 'utf8'));
      fs.writeFileSync('memes/data.json', '{"n":2}');
    `;
    const r = run(ctx, ['run', '--in', 'memes', '--', NODE, '-e', script, '--', '--help', 'x']);
    assert.equal(r.code, 0, r.stderr);
    const info = JSON.parse(r.stdout.trim());
    assert.equal(info.cwdOk, true);
    assert.equal(info.mode, '700');
    assert.equal(info.hasKey, false, 'the key never reaches the command');
    assert.equal(info.tpl, 'template A');
    assert.equal(info.other, false, 'only --in folders are decrypted');
    assert.deepEqual(info.args, ['--help', 'x'], 'arguments after -- belong to the command');
    assert.ok(!fs.existsSync(info.dir), 'temp dir removed');
    assert.ok(!path.resolve(info.dir).startsWith(ROOT + path.sep));
    assert.match(r.stderr, /wrote 2 file\(s\) to the diary:\n {2}memes\/data\.json\n {2}memes\/out\/b\.txt/);
    assert.ok(!r.stderr.includes('templates/a.txt'), 'unchanged files are not rewritten');
    assert.equal(cat(ctx, 'memes/out/b.txt'), 'made from template A');
    assert.equal(cat(ctx, 'memes/data.json'), '{"n":2}');
    assert.ok(!r.stdout.includes(ctx.key) && !r.stderr.includes(ctx.key));
  });

  test('--out limits what is written back; several --in folders keep their paths', () => {
    const ctx = setup();
    const script = `
      const fs = require('fs');
      fs.mkdirSync('gen', { recursive: true });
      fs.writeFileSync('gen/x.txt', fs.readFileSync('other/secret.md', 'utf8') + '+' + fs.readFileSync('memes/data.json', 'utf8'));
      fs.writeFileSync('memes/data.json', 'changed but outside --out');
      fs.writeFileSync('stray.log', 'junk');
      fs.symlinkSync('/etc/hosts', 'gen/link.txt');
    `;
    const r = run(ctx, ['run', '--in', 'memes', '--in', 'other', '--out', 'gen', '--', NODE, '-e', script]);
    assert.equal(r.code, 0, r.stderr);
    assert.match(r.stderr, /wrote 1 file\(s\) to the diary:\n {2}gen\/x\.txt\n/);
    assert.equal(cat(ctx, 'gen/x.txt'), 'not decrypted+{"n":1}');
    assert.equal(cat(ctx, 'memes/data.json'), '{"n":1}');
    assert.equal(run(ctx, ['cat', 'gen/link.txt']).code, 1, 'symlinks are not followed into the vault');
    assert.equal(run(ctx, ['cat', 'stray.log']).code, 1);
  });

  test('a single file as --in; --out alone starts from an empty folder', () => {
    const ctx = setup();
    let r = run(ctx, ['run', '--in', 'memes/data.json', '--', NODE, '-e', "require('fs').writeFileSync('memes/new.json', '[]')"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(cat(ctx, 'memes/new.json'), '[]', 'default --out is the folder of a file --in');
    r = run(ctx, ['run', '--out', 'fresh', '--', NODE, '-e', "require('fs').mkdirSync('fresh'); require('fs').writeFileSync('fresh/a.md', 'hi')"]);
    assert.equal(r.code, 0, r.stderr);
    assert.equal(cat(ctx, 'fresh/a.md'), 'hi');
    r = run(ctx, ['run', '--out', 'fresh', '--', NODE, '-e', '0']);
    assert.match(r.stderr, /no new or changed files under fresh\//);
  });

  test('exit code is the command\'s, and a failed command writes nothing back', () => {
    const ctx = setup();
    const script = "const fs=require('fs'); fs.writeFileSync('memes/data.json','half-written'); console.log(process.env.DIARY_RUN_DIR); process.exit(3)";
    const r = run(ctx, ['run', '--in', 'memes', '--', NODE, '-e', script]);
    assert.equal(r.code, 3);
    assert.match(r.stderr, /exited with 3; nothing was written back/);
    assert.ok(!fs.existsSync(r.stdout.trim()));
    assert.equal(cat(ctx, 'memes/data.json'), '{"n":1}');
    const nf = run(ctx, ['run', '--in', 'memes', '--', 'no-such-command-xyz']);
    assert.equal(nf.code, 127);
    assert.match(nf.stderr, /cannot start "no-such-command-xyz"/);
  });

  test('stdin passes through to the command', () => {
    const ctx = setup();
    const r = run(ctx, ['run', '--in', 'memes', '--', NODE, '-e', "require('fs').writeFileSync('memes/in.txt', require('fs').readFileSync(0))"], { input: 'from stdin' });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(cat(ctx, 'memes/in.txt'), 'from stdin');
  });

  test('usage errors and missing folders', () => {
    const ctx = setup();
    assert.equal(run(ctx, ['run', '--in', 'memes']).code, 2, 'no command');
    assert.equal(run(ctx, ['run', '--in', 'memes', 'echo', 'x']).code, 2, 'command must follow --');
    assert.equal(run(ctx, ['run', '--', NODE, '-e', '0']).code, 2, 'needs --in or --out');
    assert.equal(run(ctx, ['run', '--in', 'nope', '--', NODE, '-e', '0']).code, 1);
    assert.equal(run(ctx, ['run', '--in', 'memes', '--out', 'memes/data.json', '--', NODE, '-e', '0']).code, 2);
    assert.equal(run(ctx, ['run', '--in', '../x', '--', NODE, '-e', '0']).code, 1);
  });

  test('refuses a temp dir inside the project and creates nothing there', () => {
    const ctx = setup();
    const inside = path.join(ROOT, 'tmp-run-test-should-not-exist');
    const r = run(ctx, ['run', '--in', 'memes', '--', NODE, '-e', '0'], { env: { TMPDIR: inside } });
    assert.equal(r.code, 2);
    assert.match(r.stderr, /temp directory is inside the project/);
    assert.ok(!fs.existsSync(inside));
  });

  test('SIGTERM stops the command and still wipes the temp dir', async () => {
    const ctx = setup();
    const env = { ...process.env, DIARY_VAULT: ctx.dir, DIARY_KEY: ctx.key };
    delete env.DIARY_KEY_FILE;
    const script = "console.log(process.env.DIARY_RUN_DIR); require('fs').writeFileSync('memes/data.json','partial'); setInterval(() => {}, 1000)";
    const child = spawn(NODE, [CLI, 'run', '--in', 'memes', '--', NODE, '-e', script], { env, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stderr.on('data', (d) => { stderr += d; });
    const code = await new Promise((resolve) => {
      child.stdout.on('data', (d) => {
        stdout += d;
        if (stdout.includes('\n')) child.kill('SIGTERM');
      });
      child.on('close', (c) => resolve(c));
    });
    assert.equal(code, 143, stderr);
    assert.match(stderr, /stopped by SIGTERM; nothing was written back/);
    const dir = stdout.trim();
    assert.ok(dir.includes('diary-run-'));
    assert.ok(!fs.existsSync(dir), 'temp dir removed after SIGTERM');
    assert.equal(cat(ctx, 'memes/data.json'), '{"n":1}');
  });

  test('works with DIARY_KEY_FILE and never passes it on', () => {
    const ctx = setup();
    const kf = path.join(tmpDir(), 'key');
    fs.writeFileSync(kf, ctx.key, { mode: 0o600 });
    const r = runCli(['run', '--in', 'memes', '--', NODE, '-e', "console.log(Object.keys(process.env).filter(k => k.startsWith('DIARY_KEY')).length)"],
      { vault: ctx.dir, env: { DIARY_KEY_FILE: kf } });
    assert.equal(r.code, 0, r.stderr);
    assert.equal(r.stdout.trim(), '0');
  });
});

describe('stale diary-run dirs', () => {
  const deadPid = () => {
    for (let pid = 4000000; ; pid--) {
      try { process.kill(pid, 0); } catch (e) { if (e.code === 'ESRCH') return pid; }
    }
  };

  test('removes dead-PID and old untagged dirs; keeps live, fresh, files and other names', () => {
    const root = tmpDir();
    const mk = (n) => fs.mkdirSync(path.join(root, n));
    const dead = `diary-run-${deadPid()}-abc`;
    const live = `diary-run-${process.pid}-abc`;
    mk(dead); mk(live); mk('diary-run-old123'); mk('diary-run-new123'); mk('other-1');
    fs.writeFileSync(path.join(root, 'diary-run-1-x'), '');
    const old = new Date(Date.now() - 25 * 3600 * 1000);
    fs.utimesSync(path.join(root, 'diary-run-old123'), old, old);
    const removed = cleanStaleRunDirs(root).map((p) => path.basename(p)).sort();
    assert.deepEqual(removed, [dead, 'diary-run-old123'].sort());
    assert.deepEqual(fs.readdirSync(root).sort(), [live, 'diary-run-1-x', 'diary-run-new123', 'other-1'].sort());
  });

  test('a symlink with a stale-looking name is not followed', () => {
    const root = tmpDir();
    const target = tmpDir();
    fs.writeFileSync(path.join(target, 'keep.txt'), 'x');
    fs.symlinkSync(target, path.join(root, `diary-run-${deadPid()}-x`));
    assert.deepEqual(cleanStaleRunDirs(root), []);
    assert.ok(fs.existsSync(path.join(target, 'keep.txt')));
  });

  test('diary run uses TMPDIR, tags the dir with its PID and leaves nothing behind', () => {
    const ctx = setup();
    const root = tmpDir();
    const stale = path.join(root, `diary-run-${deadPid()}-abc`);
    fs.mkdirSync(stale);
    const r = run(ctx, ['run', '--in', 'memes', '--', NODE, '-e', 'console.log(process.env.DIARY_RUN_DIR)'], { env: { TMPDIR: root } });
    assert.equal(r.code, 0, r.stderr);
    assert.match(path.basename(r.stdout.trim()), /^diary-run-\d+-[A-Za-z0-9]+$/);
    assert.ok(!fs.existsSync(stale), 'stale dir removed by the run');
    assert.deepEqual(fs.readdirSync(root).filter((n) => n.startsWith('diary-run-')), []);
  });
});
