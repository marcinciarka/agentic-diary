import { test } from 'node:test';
import assert from 'node:assert/strict';
import { matchGlob, matchAny, validateGlob } from '../web/glob.js';

test('glob: * and ? stay inside one segment', () => {
  assert.ok(matchGlob('topics/*.md', 'topics/health.md'));
  assert.ok(!matchGlob('topics/*.md', 'topics/sub/health.md'));
  assert.ok(matchGlob('day-?.md', 'day-1.md'));
  assert.ok(!matchGlob('day-?.md', 'day-10.md'));
  assert.ok(!matchGlob('a?b', 'a/b'));
});

test('glob: ** spans folders, including none', () => {
  assert.ok(matchGlob('**/*.json', 'x.json'));
  assert.ok(matchGlob('**/*.json', 'data/a/b/x.json'));
  assert.ok(!matchGlob('**/*.json', 'data/x.json.md'));
  assert.ok(matchGlob('data/**', 'data/a/b.csv'));
  assert.ok(!matchGlob('data/**', 'database/a.csv'));
  assert.ok(matchGlob('a/**/b.md', 'a/b.md'));
  assert.ok(matchGlob('a/**/b.md', 'a/x/y/b.md'));
  assert.ok(matchGlob('**', 'anything/at/all'));
  assert.ok(matchGlob('x**y', 'xaay') && !matchGlob('x**y', 'xa/ay'), '** inside a segment is a plain *');
});

test('glob: other characters are literal, leading slash is ignored', () => {
  assert.ok(matchGlob('/context.md', 'context.md'));
  assert.ok(!matchGlob('context.md', 'contextXmd'));
  assert.ok(matchGlob('a+(b).md', 'a+(b).md'));
  assert.ok(matchGlob('[x].md', '[x].md') && !matchGlob('[x].md', 'x.md'));
  assert.ok(matchAny(['nope', 'topics/*'], 'topics/a.md'));
  assert.ok(!matchAny([], 'topics/a.md'));
  assert.throws(() => validateGlob(''), TypeError);
  assert.throws(() => validateGlob(42), TypeError);
});

test('no exponential backtracking', () => {
  const start = Date.now();
  assert.equal(matchGlob('*a*a*a*a*a*a*a*a*a*a*ab', 'a'.repeat(60)), false);
  assert.equal(matchGlob('**/**/**/**/**/**/**/x', 'a/'.repeat(40) + 'y'), false);
  assert.ok(Date.now() - start < 200, `took ${Date.now() - start} ms`);
});
