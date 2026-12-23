// Staged-changes guard: used by .githooks/pre-commit AND by `diary sync`
// (so it protects even where the hook is not installed, e.g. a fresh clone in
// a cloud sandbox). Refuses anything that could publish unencrypted data:
//   1. every staged file under vault/ must be an encrypted blob or one of the
//      fixed plaintext files with exactly the expected content
//   2. outside the vault only known project files with code-like extensions
//   3. only regular files (no symlinks, submodules or executables in vault/)

import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { looksLikeBlob } from './crypto.js';

const ID = /^[0-9a-f]{32}$/;
// One rule per directory: directory prefix -> allowed file names.
const JS = /\.(js|mjs|cjs)$/i;
const ALLOWED_DIRS = new Map([
  ['src/', JS], ['bin/', JS], ['test/', JS],
  ['web/', /\.(js|css|html|svg)$/i],
  ['docs/', /\.md$/i],
  ['.github/', /\.ya?ml$/i],
  ['.claude/skills/', /\.md$/i],
  ['.githooks/', /^[a-z-]+$/], // matched against the file name: hooks have no extension
]);
const ROOT_FILES = new Set([
  '.gitignore', '.gitattributes', 'package.json', 'README.md', 'SECURITY.md', 'CLAUDE.md', 'AGENTS.md',
  'LICENSE', 'diary', '.claude/settings.json',
  // README images, allowed by exact name (also in .gitignore). Any other image stays refused.
  'docs/images/wordmark-light.png', 'docs/images/wordmark-dark.png',
  'docs/images/home.png', 'docs/images/hero-entry.png', 'docs/images/tracker.png', 'docs/images/theme-default.png',
  'docs/images/theme-dark.png', 'docs/images/theme-cozy.png', 'docs/images/theme-custom.png',
  'docs/images/labels-fr.png', 'docs/images/labels-it.png',
]);

/** Whether a path outside the vault is a known project file (shared by the hook and `diary check`). */
export function isAllowedProjectFile(f) {
  if (ROOT_FILES.has(f)) return true;
  const dir = [...ALLOWED_DIRS.keys()].find((d) => f.startsWith(d));
  return !!dir && ALLOWED_DIRS.get(dir).test(dir === '.githooks/' ? f.slice(dir.length) : f);
}

/** Environment for child processes: never hand the diary key to git & co. */
export function childEnv() {
  const env = { ...process.env, GIT_TERMINAL_PROMPT: '0' };
  delete env.DIARY_KEY;
  delete env.DIARY_KEY_FILE;
  return env;
}

function gitIn(root, args, encoding = 'utf8', input) {
  return execFileSync('git', args, {
    env: childEnv(),
    cwd: root, encoding, input: input === undefined ? undefined : Buffer.from(input), maxBuffer: 1 << 30, stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
}

const BATCH_BYTES = 64 << 20; // memory bound for one `git cat-file --batch` call

/**
 * Contents of many git objects (shas or "rev:path" names, no newlines) with a
 * few git processes instead of one per object: one `--batch-check` for the
 * sizes, then one `--batch` per ~64 MB. Throws if an object is missing.
 * @returns {Map<string, Buffer>}
 */
export function readObjects(root, names, batchBytes = BATCH_BYTES) {
  const unique = [...new Set(names)];
  const result = new Map();
  if (!unique.length) return result;
  if (unique.some((n) => /[\n\r]/.test(n))) throw new Error('object names must not contain newlines');
  const sizes = gitIn(root, ['cat-file', '--batch-check'], 'utf8', unique.join('\n') + '\n').split('\n');
  const groups = [[]];
  let bytes = 0;
  unique.forEach((name, i) => {
    const m = /^[0-9a-f]+ blob (\d+)$/.exec(sizes[i]);
    if (!m) throw new Error(`cannot read ${name}: ${sizes[i]}`);
    if (bytes > 0 && bytes + Number(m[1]) > batchBytes) {
      groups.push([]);
      bytes = 0;
    }
    groups[groups.length - 1].push(name);
    bytes += Number(m[1]);
  });
  for (const group of groups) {
    const out = gitIn(root, ['cat-file', '--batch'], 'buffer', group.join('\n') + '\n');
    let pos = 0;
    for (const name of group) {
      const eol = out.indexOf(0x0a, pos);
      const m = /^[0-9a-f]+ blob (\d+)$/.exec(out.subarray(pos, eol).toString('utf8'));
      if (!m) throw new Error(`cannot read ${name}`);
      const start = eol + 1;
      const end = start + Number(m[1]);
      if (end >= out.length) throw new Error(`cannot read ${name}: output cut short`);
      result.set(name, out.subarray(start, end));
      pos = end + 1; // content is followed by a newline
    }
  }
  return result;
}

/**
 * Check the index of the repository at `root`.
 * @param {object} [opts]
 * @param {string} [opts.vaultPrefix] path of the vault relative to root ("vault")
 * @param {(fixedName: string) => string|null} [opts.expectedFixed] expected content of vault.json/.gitignore
 * @returns {string[]} problems
 */
export function checkStaged(root, { vaultPrefix = 'vault', expectedFixed = () => null } = {}) {
  // --raw -z: ":<oldmode> <newmode> <oldsha> <newsha> <status>\0<path>\0"
  const raw = gitIn(root, ['diff', '--cached', '--raw', '-z', '--no-abbrev', '--no-renames', '--diff-filter=d']);
  const fields = raw.split('\0');
  const problems = [];
  const contentChecks = []; // [file, sha, check(buf) -> problem or null], read together below
  const vp = vaultPrefix.replace(/\/$/, '') + '/';
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const info = fields[i];
    const f = fields[i + 1];
    if (!info.startsWith(':')) continue;
    const [, newMode, , newSha] = info.slice(1).split(' ');
    if (f.startsWith(vp)) {
      if (newMode !== '100644') {
        problems.push(`${f}: not a regular file (mode ${newMode})`);
        continue;
      }
      const rest = f.slice(vp.length);
      if (rest === 'vault.json' || rest === '.gitignore') {
        const expected = expectedFixed(rest);
        if (expected !== null) contentChecks.push([f, newSha, (b) => (b.toString('utf8') !== expected ? 'unexpected content' : null)]);
        continue;
      }
      if (rest === 'm/.gitkeep' || rest === 'd/.gitkeep') {
        contentChecks.push([f, newSha, (b) => (b.length !== 0 ? 'must be empty' : null)]);
        continue;
      }
      const m = /^(?:(m|d)\/([^/]+)|(keycheck))$/.exec(rest);
      if (!m || (m[2] && !ID.test(m[2]))) {
        problems.push(`${f}: unexpected file inside the vault`);
        continue;
      }
      contentChecks.push([f, newSha, (b) => (!looksLikeBlob(b) ? 'is NOT an encrypted blob' : null)]);
      continue;
    }
    if (newMode === '160000' || newMode === '120000') {
      problems.push(`${f}: submodules and symlinks are not allowed`);
      continue;
    }
    if (isAllowedProjectFile(f)) continue;
    problems.push(`${f}: not a known project file (could be unencrypted diary data)`);
  }
  const blobs = readObjects(root, contentChecks.map(([, sha]) => sha));
  for (const [f, sha, check] of contentChecks) {
    const problem = check(blobs.get(sha));
    if (problem) problems.push(`${f}: ${problem}`);
  }
  return problems;
}

/** List of vault blob paths added/modified in the index (for key checks in sync). */
export function stagedVaultBlobs(root, vaultPrefix = 'vault') {
  const out = gitIn(root, ['diff', '--cached', '--name-only', '-z', '--no-renames', '--diff-filter=AM', '--', vaultPrefix]);
  return out.split('\0').filter(Boolean);
}

export function readStaged(root, file) {
  return readObjects(root, [`:${file}`]).get(`:${file}`);
}

// Run as the git hook.
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const { VAULT_GITIGNORE, FORMAT } = await import('./vault.js');
  const root = gitIn(process.cwd(), ['rev-parse', '--show-toplevel']).trim();
  const problems = checkStaged(root, {
    expectedFixed: (n) => (n === '.gitignore' ? VAULT_GITIGNORE : JSON.stringify(FORMAT, null, 2) + '\n'),
  });
  if (problems.length && process.env.DIARY_ALLOW_PLAINTEXT !== '1') {
    process.stderr.write('\n✋ agentic-diary: commit blocked — it could publish unencrypted data:\n\n');
    for (const p of problems) process.stderr.write(`   ${p}\n`);
    process.stderr.write('\nPut diary content into the vault with "diary attach" / "diary write" instead.\n');
    process.stderr.write('If this is an intentional change to the project itself, re-run with DIARY_ALLOW_PLAINTEXT=1.\n\n');
    process.exit(1);
  }
}
