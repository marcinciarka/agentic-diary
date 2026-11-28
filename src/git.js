// Thin git wrapper used by `diary sync`. Only ever stages the vault directory,
// so stray plaintext files in the working tree can never be committed by it.

import { execFileSync } from 'node:child_process';
import path from 'node:path';

function git(cwd, args, opts = {}) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: opts.inherit ? 'inherit' : ['ignore', 'pipe', 'pipe'],
    env: { ...process.env, GIT_TERMINAL_PROMPT: '0' },
  });
}

export function repoRoot(dir) {
  return git(dir, ['rev-parse', '--show-toplevel']).trim();
}

export function currentBranch(root) {
  return git(root, ['rev-parse', '--abbrev-ref', 'HEAD']).trim();
}

/**
 * Commit the vault and (optionally) push.
 * Commit messages are deliberately content-free.
 */
export function sync(vaultDir, { push = true, pull = true, message = 'Update diary', log = console.log } = {}) {
  const root = repoRoot(vaultDir);
  const rel = path.relative(root, vaultDir) || '.';
  git(root, ['add', '--all', '--', rel]);
  const staged = git(root, ['diff', '--cached', '--name-only', '--', rel]).trim();
  let committed = false;
  if (staged) {
    // --no-verify is NOT used: the pre-commit hook double-checks the vault.
    git(root, ['commit', '-q', '-m', message, '--', rel]);
    committed = true;
    log(`Committed ${staged.split('\n').length} encrypted file change(s).`);
  } else {
    log('Nothing new to commit.');
  }
  if (!push) return { committed, pushed: false };
  const branch = currentBranch(root);
  let hasUpstream = true;
  try {
    git(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  } catch {
    hasUpstream = false;
  }
  if (pull && hasUpstream) {
    try {
      git(root, ['pull', '-q', '--rebase', '--autostash']);
    } catch (e) {
      throw new Error(`git pull --rebase failed; resolve manually.\n${e.stderr || e.message}`);
    }
  }
  const args = hasUpstream ? ['push', '-q'] : ['push', '-q', '-u', 'origin', branch];
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      git(root, args);
      log(`Pushed to ${hasUpstream ? 'upstream' : 'origin/' + branch}.`);
      return { committed, pushed: true };
    } catch (e) {
      lastErr = e;
      const wait = 2000 * 2 ** attempt;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, wait);
    }
  }
  throw new Error(`git push failed: ${lastErr.stderr || lastErr.message}`);
}
