// Implementation of .githooks/pre-commit (see that file).
import { execFileSync } from 'node:child_process';
import { looksLikeBlob } from './crypto.js';

const ID = /^[0-9a-f]{32}$/;
// Project files that are allowed to be plaintext.
const CODE_PATHS = /^(src|bin|test|web|docs|\.github|\.githooks|\.claude)\//;
const ROOT_FILES = new Set([
  '.gitignore', '.gitattributes', 'package.json', 'README.md', 'SECURITY.md', 'CLAUDE.md', 'AGENTS.md', 'LICENSE', 'diary',
]);

function git(args, opts = {}) {
  return execFileSync('git', args, { encoding: opts.encoding ?? 'utf8', maxBuffer: 1 << 30 });
}

const staged = git(['diff', '--cached', '--name-only', '--diff-filter=ACMR', '-z']).split('\0').filter(Boolean);
const problems = [];

for (const f of staged) {
  if (f.startsWith('vault/')) {
    const rest = f.slice('vault/'.length);
    if (rest === 'vault.json' || rest === '.gitignore' || rest === 'm/.gitkeep' || rest === 'd/.gitkeep') continue;
    const m = /^(?:(m|d)\/([^/]+)|(keycheck))$/.exec(rest);
    if (!m || (m[2] && !ID.test(m[2]))) {
      problems.push(`${f}: unexpected file inside the vault`);
      continue;
    }
    const blob = git(['show', `:${f}`], { encoding: 'buffer' });
    if (!looksLikeBlob(blob)) problems.push(`${f}: is NOT an encrypted blob`);
    continue;
  }
  if (CODE_PATHS.test(f) || ROOT_FILES.has(f)) continue;
  problems.push(`${f}: file outside the vault and the project code`);
}

if (problems.length && process.env.DIARY_ALLOW_PLAINTEXT !== '1') {
  process.stderr.write('\n✋ agentic-diary: commit blocked — it could publish unencrypted data:\n\n');
  for (const p of problems) process.stderr.write(`   ${p}\n`);
  process.stderr.write('\nPut diary content into the vault with "diary attach" / "diary write" instead.\n');
  process.stderr.write('If this is an intentional change to the project itself, re-run with DIARY_ALLOW_PLAINTEXT=1.\n\n');
  process.exit(1);
}
