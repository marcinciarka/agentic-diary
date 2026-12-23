// Shared test helpers. Everything lives in temp dirs that are removed on exit.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { Vault } from '../src/vault.js';
import { generateKey, parseKey } from '../src/crypto.js';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
export const CLI = path.join(ROOT, 'bin', 'diary.js');

const created = new Set();

export function tmpDir(prefix = 'diary-test-') {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  created.add(d);
  return d;
}

export function rmTmp(dir) {
  fs.rmSync(dir, { recursive: true, force: true });
  created.delete(dir);
}

process.on('exit', () => {
  for (const d of created) {
    try {
      fs.rmSync(d, { recursive: true, force: true });
    } catch { /* ignore */ }
  }
});

/** Create a fresh vault in a temp dir. Returns { dir (vault dir), root (parent temp dir), key, vault }. */
export function initVault(keyString = generateKey()) {
  const root = tmpDir();
  const dir = path.join(root, 'vault');
  Vault.init(dir, keyString);
  const vault = Vault.open(dir, keyString);
  return { dir, root, key: keyString, vault };
}

/** Open another Vault instance (e.g. to simulate another process/device). */
export function reopen(dir, keyString) {
  return Vault.open(dir, keyString);
}

export function keyBuf(keyString) {
  return parseKey(keyString);
}

/** Recursively list all regular files (absolute paths) under dir. */
export function walkFiles(dir) {
  const out = [];
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const p = path.join(dir, ent.name);
    if (ent.isDirectory()) out.push(...walkFiles(p));
    else if (ent.isFile()) out.push(p);
  }
  return out;
}

/** Run the CLI as a child process. */
export function runCli(args, { vault, key, input, env = {}, cwd } = {}) {
  const e = { ...process.env, ...env };
  delete e.DIARY_KEY;
  delete e.DIARY_KEY_FILE;
  delete e.DIARY_VAULT;
  delete e.CLAUDECODE; // ambient when Claude Code runs the tests; tests opt in via env
  delete e.FORCE_COLOR; // node --test sets it in a terminal; it colours console.log(number)
  if (vault) e.DIARY_VAULT = vault;
  if (key) e.DIARY_KEY = key;
  Object.assign(e, env);
  const r = spawnSync(process.execPath, [CLI, ...args], {
    env: e,
    input: input === undefined ? '' : input,
    cwd: cwd || ROOT,
    encoding: 'utf8',
    timeout: 30000,
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr, signal: r.signal };
}

/** Run git in a directory, with a neutral identity. */
export function git(cwd, args, { input, env = {}, encoding = 'utf8' } = {}) {
  const r = spawnSync('git', args, {
    cwd,
    input,
    encoding,
    env: {
      ...process.env,
      GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.com',
      GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.com',
      GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
      ...env,
    },
  });
  return { code: r.status, stdout: r.stdout, stderr: r.stderr };
}

/** Create a temp git repo. */
export function initGitRepo() {
  const dir = tmpDir('diary-git-');
  const r = git(dir, ['init', '-q']);
  if (r.code !== 0) throw new Error(`git init failed: ${r.stderr}`);
  return dir;
}
