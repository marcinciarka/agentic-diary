// Shared by the cli*.test.js files: run the CLI and fail on the spot if its output contains the key.
import assert from 'node:assert/strict';
import { initVault, runCli } from './helpers.js';

export const KEY_RE = /adk1-[A-Za-z0-9_-]{43}/g;
const KEY_ALLOWED = new Set(['init', 'rotate-key', 'keygen']);

/** Fail if a command that must never print the key printed it (or anything key-shaped). */
export function assertNoKey(args, key, out) {
  if (KEY_ALLOWED.has(args[0])) return;
  assert.ok(!(key && (out.includes(key) || out.includes(key.slice(5)))), `"${args.join(' ')}" printed the key`);
  assert.ok(!out.match(KEY_RE), `"${args.join(' ')}" printed a key-shaped string`);
}

/** Run the CLI against a context created by initVault(). */
export function run(ctx, args, opts = {}) {
  const r = runCli(args, { vault: ctx.dir, key: ctx.key, ...opts });
  assertNoKey(args, opts.key ?? ctx.key, r.stdout + r.stderr);
  return r;
}

export function ctxWithUtc() {
  const ctx = initVault();
  const r = run(ctx, ['config', 'timezone', 'UTC']);
  assert.equal(r.code, 0, r.stderr);
  ctx.vault.cache.clear();
  return ctx;
}

export const today = (ctx) => run(ctx, ['today', '--path']).stdout.trim();
export const cat = (ctx, p) => run(ctx, ['cat', p]).stdout;
