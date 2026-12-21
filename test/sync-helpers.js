// Shared by the sync and catch-up tests: real git repositories in temp dirs.
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { Vault } from '../src/vault.js';
import { generateKey } from '../src/crypto.js';
import { runCli, tmpDir, git, initGitRepo } from './helpers.js';

export const GITENV = {
  GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@e.x', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@e.x',
  GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null',
};
export const buf = (s) => Buffer.from(s);

/** A local repo with a vault in ./vault and a known key. */
export function localRepo(key = generateKey()) {
  const repo = initGitRepo();
  const dir = path.join(repo, 'vault');
  Vault.init(dir, key);
  return { repo, dir, key, vault: Vault.open(dir, key) };
}

export const sync = (c, args = [], extra = {}) => runCli(['sync', ...args], { vault: c.dir, key: extra.key === undefined ? c.key : extra.key, env: { ...GITENV, ...(extra.env || {}) } });
export const staged = (repo) => git(repo, ['diff', '--cached', '--name-only']).stdout.trim();
export const logCount = (repo) => Number(git(repo, ['rev-list', '--count', 'HEAD']).stdout.trim() || 0);

/** Build the bare origin + A + B once (~0.5 s); each setup() gets a fresh copy (~40 ms). */
let template = null;

/** A bare origin, device A (pushed main with an empty vault) and a clone B: fresh copies for each call. */
export function setup() {
  template ??= buildSetup();
  const base = tmpDir();
  fs.cpSync(template.base, base, { recursive: true, verbatimSymlinks: true });
  const bare = path.join(base, 'origin.git');
  for (const n of ['A', 'B']) assert.equal(git(path.join(base, n), ['remote', 'set-url', 'origin', bare]).code, 0);
  const { key } = template;
  const mk = (repo) => ({ repo, dir: path.join(repo, 'vault'), key, get vault() { return Vault.open(path.join(repo, 'vault'), key); } });
  return { base, bare, key, a: mk(path.join(base, 'A')), b: mk(path.join(base, 'B')), mk };
}

function buildSetup() {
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
  clone('B');
  return { base, key };
}

