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

function git(cwd, args, extraEnv) {
  return execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], env: { ...childEnv(), ...extraEnv } });
}

/** Midnight UTC of the day of `now`: commits carry the date, not the time of day. */
export function syncDate(now = new Date()) {
  return now.toISOString().slice(0, 10) + 'T00:00:00Z';
}

const dateEnv = () => ({ GIT_AUTHOR_DATE: syncDate(), GIT_COMMITTER_DATE: syncDate() });

function tryGit(cwd, args) {
  try {
    return git(cwd, args);
  } catch {
    return null;
  }
}

/** Point core.hooksPath at .githooks unless it is already set. Never throws. True if it set it. */
export function ensureHooksInstalled(root) {
  if (tryGit(root, ['config', '--get', 'core.hooksPath']) || !fs.existsSync(path.join(root, '.githooks', 'pre-commit'))) return false;
  return tryGit(root, ['config', 'core.hooksPath', '.githooks']) !== null;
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
  ensureHooksInstalled(root);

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
    git(root, ['commit', '-q', '-m', message, '--', rel], dateEnv());
    committed = true;
    log(`Committed ${staged.split('\n').length} encrypted file change(s).`);
  } else {
    log('Nothing new to commit.');
  }
  if (!push) return { committed, pushed: false };
  if (!verifyBlob) {
    throw new SyncError('Refusing to push without the diary key: set DIARY_KEY so every outgoing blob can be checked (or use --no-push).');
  }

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
      git(root, ['rebase', '-q', '--autostash', '@{u}'], dateEnv());
    } catch (e) {
      tryGit(root, ['rebase', '--abort']);
      throw new SyncError(`Rebasing onto the remote failed and was aborted; resolve manually.\n${e.stderr || e.message}`);
    }
  }
  // Every vault blob in ANY outgoing commit (not just the final tree) must be
  // encrypted with the current key: otherwise entries written under a rotated
  // (possibly leaked) key would be published through the history.
  const range = hasUpstream ? ['@{u}..HEAD'] : ['HEAD', '--not', '--remotes'];
  let bad = foreignOutgoingBlobs(root, rel, range, verifyBlob);
  if (bad.length) {
    const headOk = foreignTreeBlobs(root, rel, verifyBlob).length === 0;
    const outgoing = (tryGit(root, ['log', '--format=%H', ...range]) || '').split('\n').filter(Boolean);
    const onlyVault = outgoing.every((c) => (tryGit(root, ['diff-tree', '--no-commit-id', '--name-only', '-r', c]) || '')
      .split('\n').filter(Boolean).every((f) => f === rel || f.startsWith(rel + '/')));
    if (hasUpstream && headOk && onlyVault) {
      // The working state is clean (e.g. after "diary recover"): squash the
      // outgoing diary commits so the old-key blobs never leave this machine.
      git(root, ['reset', '-q', '--soft', '@{u}']);
      git(root, ['commit', '-q', '-m', message, '--', rel], dateEnv());
      log('Squashed local diary commits so blobs written under an old key are not published.');
      bad = foreignOutgoingBlobs(root, rel, range, verifyBlob);
    }
    if (bad.length) {
      throw new SyncError(
        'Refusing to push: outgoing commits contain blobs that are not encrypted with the current key:\n  ' +
        bad.slice(0, 10).join('\n  ') +
        '\nIf the key was rotated, run "diary recover --old-key-file <old key file>" and then "diary sync" again.',
      );
    }
  }
  const args = hasUpstream ? ['push', '-q'] : ['push', '-q', '-u', 'origin', branch];
  let lastErr;
  for (let attempt = 0; attempt < 4; attempt++) {
    try {
      git(root, args);
      log(`Pushed to ${hasUpstream ? 'upstream' : 'origin/' + branch}.`);
      pushToMain(root, rel, branch, log);
      return { committed, pushed: true };
    } catch (e) {
      lastErr = e;
      if (attempt < 3) Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 2000 * 2 ** attempt);
    }
  }
  throw new SyncError(`git push failed: ${lastErr.stderr || lastErr.message}`);
}

/**
 * On a side branch (e.g. a cloud session's), also fast-forward origin's main
 * when the branch changes only the vault. Never forced; a refusal (no
 * permission, or main moved) is only reported: the next session merges it.
 */
function pushToMain(root, rel, branch, log) {
  const main = mainBranch(root);
  if (branch === main || !tryGit(root, ['rev-parse', '--verify', '-q', `refs/remotes/origin/${main}`])) return;
  const changed = tryGit(root, ['diff', '--name-only', `origin/${main}...HEAD`]);
  if (changed === null || !changed.split('\n').filter(Boolean).every((f) => f === rel || f.startsWith(rel + '/'))) return;
  if (tryGit(root, ['push', '-q', 'origin', `HEAD:refs/heads/${main}`]) !== null) log(`Also pushed to origin/${main}.`);
  else log(`Could not push to origin/${main} (not allowed here, or it moved on); the next session will merge this branch.`);
}

/** The remote's default branch ("main" unless origin/HEAD says otherwise). */
export function mainBranch(root) {
  const out = tryGit(root, ['symbolic-ref', '-q', '--short', 'refs/remotes/origin/HEAD']);
  return out ? out.trim().replace(/^origin\//, '') : 'main';
}

/**
 * Merge every origin branch that has diary entries this checkout lacks (e.g. a
 * cloud session that could only push to its own branch) into the current
 * branch. Only branches that change nothing outside the vault are merged, with
 * the neutral message (git's default message would contain the branch name).
 * Never merges over unsynced vault changes. Problems become notices, not errors.
 * @returns {{ merged: string[], notices: string[] }}
 */
export function catchUp(vaultDir, { fetchTimeoutMs = 10000, message = 'Update diary' } = {}) {
  const root = fs.existsSync(vaultDir) ? (() => { try { return repoRoot(vaultDir); } catch { return null; } })() : null;
  if (!root) throw new SyncError('The diary is not in a git repository.');
  const rel = path.relative(root, fs.realpathSync(vaultDir)).split(path.sep).join('/') || '.';
  const inVault = (f) => rel === '.' || f === rel || f.startsWith(rel + '/');
  const merged = [];
  const notices = [];
  // A vault at the repository root would make every file "inside the vault", code and git hooks included.
  if (rel === '.') return { merged, notices: ['The diary is the repository root, so other branches are never merged automatically.'] };
  const gitDir = path.resolve(root, git(root, ['rev-parse', '--git-dir']).trim());
  if (['rebase-merge', 'rebase-apply', 'MERGE_HEAD', 'CHERRY_PICK_HEAD'].some((m) => fs.existsSync(path.join(gitDir, m)))) {
    return { merged, notices: ['A git rebase/merge is in progress, so entries from other diary branches were not merged.'] };
  }
  if (currentBranch(root) === 'HEAD') return { merged, notices: ['Detached HEAD, so entries from other diary branches were not merged.'] };
  if (!tryGit(root, ['rev-parse', '--verify', '-q', 'HEAD'])) return { merged, notices };

  try {
    // Explicit refspec: cloud checkouts are often single-branch clones.
    execFileSync('git', ['fetch', '-q', '--prune', 'origin', '+refs/heads/*:refs/remotes/origin/*'], {
      cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: childEnv(), timeout: fetchTimeoutMs,
    });
  } catch (e) {
    const why = e.code === 'ETIMEDOUT' ? 'timed out' : String(e.stderr || e.message).trim().split('\n')[0];
    notices.push(`Could not fetch from origin (${why}): entries written in other sessions may be missing.`);
  }

  const refs = (tryGit(root, ['for-each-ref', '--format=%(refname:short)', 'refs/remotes/origin']) || '')
    .split('\n').filter((r) => r && r !== 'origin' && r !== 'origin/HEAD');
  const ahead = refs.filter((r) => Number((tryGit(root, ['rev-list', '--count', `HEAD..${r}`]) || '0').trim()) > 0);
  if (!ahead.length) return { merged, notices };
  if ((tryGit(root, ['status', '--porcelain', '--', rel]) || '').trim()) {
    notices.push(`Not merged because the diary has unsynced changes: ${ahead.join(', ')}. ` +
      'Run "./diary sync --no-push", then "./diary catch-up".');
    return { merged, notices };
  }
  const keycheck = blobHash(root, 'HEAD', `${rel}/keycheck`);
  for (const ref of ahead) {
    if (!tryGit(root, ['merge-base', 'HEAD', ref])) {
      notices.push(`${ref}: not merged, no common history with this branch (a shallow clone?); merge it by hand.`);
      continue;
    }
    const changed = (tryGit(root, ['diff', '--name-only', `HEAD...${ref}`]) || '').split('\n').filter(Boolean);
    if (!changed.some(inVault)) continue; // no diary entries on it (e.g. a code feature branch)
    const refKeycheck = blobHash(root, ref, `${rel}/keycheck`);
    if (keycheck && refKeycheck && refKeycheck !== keycheck) {
      // Merging would bring in blobs under another key, and sync would then refuse to push.
      notices.push(`${ref}: not merged, it was written under a different diary key (the key was rotated). See "diary recover".`);
      continue;
    }
    if (!changed.every(inVault)) {
      notices.push(`${ref}: skipped, it changes files outside the diary.`);
      continue;
    }
    try {
      git(root, ['merge', '-q', '--no-edit', '--no-log', '-m', message, ref], dateEnv()); // --no-log: merge.log would add the branch name
      merged.push(ref);
    } catch {
      tryGit(root, ['merge', '--abort']);
      notices.push(`${ref}: could not be merged (git reported a conflict); merge it by hand.`);
    }
  }
  return { merged, notices };
}

function checkBlob(root, sha, file, verifyBlob) {
  const m = /(?:^|\/)(m|d)\/([0-9a-f]{32})$/.exec(file);
  const isKeycheck = /(?:^|\/)keycheck$/.test(file);
  if (!m && !isKeycheck) return true;
  const buf = execFileSync('git', ['cat-file', 'blob', sha], { cwd: root, maxBuffer: 1 << 30, env: childEnv() });
  return isKeycheck ? verifyBlob('keycheck', 'vault', buf) : verifyBlob(m[1] === 'm' ? 'meta' : 'data', m[2], buf);
}

/** Vault blobs added/modified by any commit in `range` that fail verifyBlob. */
function foreignOutgoingBlobs(root, rel, range, verifyBlob) {
  const out = tryGit(root, ['log', '--raw', '--no-renames', '--no-abbrev', '--format=', '--diff-filter=AM', ...range, '--', rel]) || '';
  const bad = [];
  for (const line of out.split('\n')) {
    const m = /^:\d+ \d+ [0-9a-f]+ ([0-9a-f]+) [AM]\t(.+)$/.exec(line);
    if (m && !checkBlob(root, m[1], m[2], verifyBlob)) bad.push(m[2]);
  }
  return [...new Set(bad)];
}

/** Vault blobs in the HEAD tree that fail verifyBlob. */
function foreignTreeBlobs(root, rel, verifyBlob) {
  const out = tryGit(root, ['ls-tree', '-r', '--full-tree', 'HEAD', '--', rel]) || '';
  const bad = [];
  for (const line of out.split('\n')) {
    const m = /^\d+ blob ([0-9a-f]+)\t(.+)$/.exec(line);
    if (m && !checkBlob(root, m[1], m[2], verifyBlob)) bad.push(m[2]);
  }
  return bad;
}
