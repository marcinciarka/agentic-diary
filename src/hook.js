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
  'docs/images/hero-entry.png', 'docs/images/tracker.png', 'docs/images/theme-default.png',
  'docs/images/theme-dark.png', 'docs/images/theme-cozy.png', 'docs/images/theme-custom.png',
  'docs/images/labels-fr.png', 'docs/images/labels-it.png',
]);

/** Whether a path outside the vault is a known project file (shared by the hook and `diary check`). */
export function isAllowedProjectFile(f) {
  if (ROOT_FILES.has(f)) return true;
  const dir = [...ALLOWED_DIRS.keys()].find((d) => f.startsWith(d));
  return !!dir && ALLOWED_DIRS.get(dir).test(dir === '.githooks/' ? f.slice(dir.length) : f);
}

function gitIn(root, args, encoding = 'utf8') {
  return execFileSync('git', args, { cwd: root, encoding, maxBuffer: 1 << 30, stdio: ['ignore', 'pipe', 'pipe'] });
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
  const raw = gitIn(root, ['diff', '--cached', '--raw', '-z', '--no-renames', '--diff-filter=d']);
  const fields = raw.split('\0');
  const problems = [];
  const vp = vaultPrefix.replace(/\/$/, '') + '/';
  for (let i = 0; i + 1 < fields.length; i += 2) {
    const info = fields[i];
    const f = fields[i + 1];
    if (!info.startsWith(':')) continue;
    const newMode = info.slice(1).split(' ')[1];
    if (f.startsWith(vp)) {
      if (newMode !== '100644') {
        problems.push(`${f}: not a regular file (mode ${newMode})`);
        continue;
      }
      const rest = f.slice(vp.length);
      const blob = () => gitIn(root, ['show', `:${f}`], 'buffer');
      if (rest === 'vault.json' || rest === '.gitignore') {
        const expected = expectedFixed(rest);
        if (expected !== null && blob().toString('utf8') !== expected) problems.push(`${f}: unexpected content`);
        continue;
      }
      if (rest === 'm/.gitkeep' || rest === 'd/.gitkeep') {
        if (blob().length !== 0) problems.push(`${f}: must be empty`);
        continue;
      }
      const m = /^(?:(m|d)\/([^/]+)|(keycheck))$/.exec(rest);
      if (!m || (m[2] && !ID.test(m[2]))) {
        problems.push(`${f}: unexpected file inside the vault`);
        continue;
      }
      if (!looksLikeBlob(blob())) problems.push(`${f}: is NOT an encrypted blob`);
      continue;
    }
    if (newMode === '160000' || newMode === '120000') {
      problems.push(`${f}: submodules and symlinks are not allowed`);
      continue;
    }
    if (isAllowedProjectFile(f)) continue;
    problems.push(`${f}: not a known project file (could be unencrypted diary data)`);
  }
  return problems;
}

/** List of vault blob paths added/modified in the index (for key checks in sync). */
export function stagedVaultBlobs(root, vaultPrefix = 'vault') {
  const out = gitIn(root, ['diff', '--cached', '--name-only', '-z', '--no-renames', '--diff-filter=AM', '--', vaultPrefix]);
  return out.split('\0').filter(Boolean);
}

export function readStaged(root, file) {
  return gitIn(root, ['show', `:${file}`], 'buffer');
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
