// Thin git wrapper used by `diary sync`. It only ever stages the vault
// directory and refuses to commit or push anything suspicious:
//   * runs the same staged-content guard as the pre-commit hook (which may not
//     be installed, e.g. in a fresh cloud checkout)
//   * when the key is available, checks every new blob decrypts with it
//   * refuses to push if the vault key was rotated upstream
//   * refuses to pull code changes (outside the vault) unless allowed, so a
//     compromised writer cannot silently get code executed on your machine

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { checkStaged, stagedVaultBlobs, readStaged } from './hook.js';

/** Environment for child processes: never hand the diary key to git & co. */
export function childEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env.DIARY_KEY;
  delete env.DIARY_KEY_FILE;
  return env;
}

function git(cwd, args) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: childEnv() });
}

function tryGit(cwd, args) {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
}

export function repoRoot(dir) {
  return git(dir, ['rev-parse', '--show-toplevel']).trim();
}

/** Current branch name, or "HEAD" when detached (works on unborn branches). */
export function currentBranch(root) {
  const out = tryGit(root, ['symbolic-ref', '-q', '--short', 'HEAD']);
  return out ? out.trim() : 'HEAD';
}

export class SyncError extends Error {}

function blobHash(root, rev, file) {
  const out = tryGit(root, ['rev-parse', '--verify', '-q', `${rev}:${file}`]);
  return out ? out.trim() : null;
}

/**
 * Commit the vault and (optionally) push.
 * @param {string} vaultDir
 * @param {object} o
 * @param {(kind: string, id: string, buf: Buffer) => boolean} [o.verifyBlob] returns true if
 *   the blob decrypts with the current key (omit when no key is available)
 * @param {object} [o.fixed] expected contents of vault.json / .gitignore
 */
export function sync(vaultDir, {
  push = true, pull = true, message = 'Update diary', log = console.log, verifyBlob = null,
  fixed = {}, allowCodeChanges = false,
} = {}) {
  const root = repoRoot(vaultDir);
  const rel = path.relative(root, fs.realpathSync(vaultDir)).split(path.sep).join('/') || '.';
  const gitDir = path.resolve(root, git(root, ['rev-parse', '--git-dir']).trim());
  for (const marker of ['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD']) {
    if (fs.existsSync(path.join(gitDir, marker))) {
      throw new SyncError('A git rebase/merge is in progress. Finish or abort it first (git status).');
    }
  }
  const branch = currentBranch(root);
  if (branch === 'HEAD') throw new SyncError('Detached HEAD: check out a branch first.');

  // Make sure the pre-commit guard is active for manual commits too.
  if (!tryGit(root, ['config', '--get', 'core.hooksPath']) && fs.existsSync(path.join(root, '.githooks', 'pre-commit'))) {
    tryGit(root, ['config', 'core.hooksPath', '.githooks']);
  }

  git(root, ['add', '--all', '--', rel]);
  const problems = checkStaged(root, { vaultPrefix: rel, expectedFixed: (n) => fixed[n] ?? null });
  if (verifyBlob) {
    for (const f of stagedVaultBlobs(root, rel)) {
      const m = /(?:^|\/)(m|d)\/([0-9a-f]{32})$/.exec(f);
      const isKeycheck = f === `${rel}/keycheck`;
      if (!m && !isKeycheck) continue;
      const ok = isKeycheck
        ? verifyBlob('keycheck', 'vault', readStaged(root, f))
        : verifyBlob(m[1] === 'm' ? 'meta' : 'data', m[2], readStaged(root, f));
      if (!ok) problems.push(`${f}: not encrypted with the current diary key`);
    }
  }
  if (problems.length) {
    tryGit(root, ['reset', '-q', '--', rel]);
    throw new SyncError(`Refusing to commit — these files could leak data or are under a different key:\n  ${problems.join('\n  ')}`);
  }
  const staged = git(root, ['diff', '--cached', '--name-only', '--', rel]).trim();
  let committed = false;
  if (staged) {
    git(root, ['commit', '-q', '-m', message, '--', rel]);
    committed = true;
    log(`Committed ${staged.split('\n').length} encrypted file change(s).`);
  } else {
    log('Nothing new to commit.');
  }
  if (!push) return { committed, pushed: false };

  const hasUpstream = !!tryGit(root, ['rev-parse', '--abbrev-ref', '--symbolic-full-name', '@{u}']);
  if (pull && hasUpstream) {
    try {
      git(root, ['fetch', '-q']);
    } catch (e) {
      throw new SyncError(`git fetch failed: ${e.stderr || e.message}`);
    }
    const incoming = (tryGit(root, ['diff', '--name-only', 'HEAD...@{u}']) || '').split('\n').filter(Boolean);
    const code = incoming.filter((f) => f !== rel && !f.startsWith(rel + '/'));
    if (code.length && !allowCodeChanges) {
      throw new SyncError(
        'The remote contains changes to the diary SOFTWARE (not just encrypted entries):\n  ' +
        code.slice(0, 20).join('\n  ') + (code.length > 20 ? `\n  … and ${code.length - 20} more` : '') +
        '\nReview them (git log -p HEAD..@{u}) and re-run with --allow-code-changes if you trust them.\n' +
        'Your entries are committed locally and safe.',
      );
    }
    // Rotated upstream = the remote's keycheck differs from the common ancestor
    // (a rotation done locally only changes our side, which is fine).
    const base = (tryGit(root, ['merge-base', 'HEAD', '@{u}']) || '').trim();
    const kcLocal = blobHash(root, 'HEAD', `${rel}/keycheck`);
    const kcRemote = blobHash(root, '@{u}', `${rel}/keycheck`);
    const kcBase = base ? blobHash(root, base, `${rel}/keycheck`) : null;
    if (kcRemote && kcBase && kcRemote !== kcBase && kcRemote !== kcLocal) {
      throw new SyncError(
        'The diary key was rotated on another device. Nothing was pushed.\n' +
        '1. Set DIARY_KEY to the NEW key.\n' +
        '2. git pull --rebase   (your commits stay on top)\n' +
        '3. diary recover --old-key-file <file with the OLD key>   (re-encrypts what you wrote here)\n' +
        '4. diary sync',
      );
    }
    try {
      git(root, ['rebase', '-q', '--autostash', '@{u}']);
    } catch (e) {
      tryGit(root, ['rebase', '--abort']);
      throw new SyncError(`Rebasing onto the remote failed and was aborted; resolve manually.\n${e.stderr || e.message}`);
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
      if (attempt < 3) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000 * 2 ** attempt);
    }
  }
  throw new SyncError(`git push failed: ${lastErr.stderr || lastErr.message}`);
}
