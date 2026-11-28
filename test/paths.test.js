import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { normalizePath, resolveRelative, isWithin, ancestors, dirname, basename, PathError } from '../src/paths.js';

describe('normalizePath', () => {
  test('collapses slashes, "." segments and surrounding slashes', () => {
    assert.equal(normalizePath('a/b/c.md'), 'a/b/c.md');
    assert.equal(normalizePath('/a//b///c.md/'), 'a/b/c.md');
    assert.equal(normalizePath('./a/./b'), 'a/b');
    assert.equal(normalizePath('  a / b '), 'a/b');
  });

  test('rejects ".."', () => {
    for (const p of ['..', '../a', 'a/..', 'a/../b', '/../x', 'a/ .. /b']) {
      assert.throws(() => normalizePath(p), PathError, p);
    }
  });

  test('rejects empty unless allowRoot', () => {
    for (const p of ['', '/', '.', './', '  ', '//']) {
      assert.throws(() => normalizePath(p), PathError, JSON.stringify(p));
      assert.equal(normalizePath(p, { allowRoot: true }), '');
    }
  });

  test('rejects non-strings', () => {
    for (const p of [undefined, null, 1, {}, ['a']]) assert.throws(() => normalizePath(p), PathError);
  });

  test('rejects control characters and backslash', () => {
    for (const p of ['a\u0000b', 'a\nb', 'a\tb/c', 'a\u001fb', 'a\u007fb', 'a\\b', '..\\x']) {
      assert.throws(() => normalizePath(p), PathError, JSON.stringify(p));
    }
  });

  test('rejects characters invalid on common filesystems', () => {
    for (const c of [':', '*', '?', '"', '<', '>', '|']) {
      assert.throws(() => normalizePath(`a${c}b`), PathError, c);
    }
  });

  test('rejects segments ending with a dot (but not dotfiles)', () => {
    assert.throws(() => normalizePath('a./b'), PathError);
    assert.throws(() => normalizePath('a/b.'), PathError);
    assert.throws(() => normalizePath('a/...'), PathError);
    assert.equal(normalizePath('.diary/config.json'), '.diary/config.json');
    assert.equal(normalizePath('.hidden'), '.hidden');
  });

  test('normalises to NFC', () => {
    const decomposed = 'café/résumé.md';
    const composed = 'café/résumé.md';
    assert.equal(normalizePath(decomposed), composed);
    assert.equal(normalizePath(composed), composed);
  });

  test('length limits', () => {
    assert.throws(() => normalizePath('a'.repeat(256)), PathError);
    assert.equal(normalizePath('a'.repeat(255)).length, 255);
    assert.throws(() => normalizePath(('a/'.repeat(600))), PathError);
  });

  test('unicode and spaces are fine', () => {
    assert.equal(normalizePath('Journal/Café Ünï/日記 1.md'), 'Journal/Café Ünï/日記 1.md');
  });
});

describe('resolveRelative', () => {
  test('relative to a base folder', () => {
    assert.equal(resolveRelative('journal/2026', 'photo.jpg'), 'journal/2026/photo.jpg');
    assert.equal(resolveRelative('journal/2026', './x/y.png'), 'journal/2026/x/y.png');
    assert.equal(resolveRelative('journal/2026', '../photo.jpg'), 'journal/photo.jpg');
    assert.equal(resolveRelative('journal/2026', '../../a'), 'a');
    assert.equal(resolveRelative('', 'a//b'), 'a/b');
  });

  test('leading slash means root', () => {
    assert.equal(resolveRelative('journal/2026', '/top.md'), 'top.md');
    assert.equal(resolveRelative('journal/2026', '/a/../b.md'), 'b.md');
  });

  test('cannot escape the root', () => {
    assert.throws(() => resolveRelative('a', '../../x'), PathError);
    assert.throws(() => resolveRelative('', '../x'), PathError);
    assert.throws(() => resolveRelative('a/b', '../../../x'), PathError);
    assert.throws(() => resolveRelative('a', '/../x'), PathError);
  });

  test('result is validated', () => {
    assert.throws(() => resolveRelative('a', 'b\\c'), PathError);
    assert.throws(() => resolveRelative('a', 'x\u0000'), PathError);
    assert.equal(resolveRelative('a', '..'), '');
  });
});

describe('isWithin / ancestors / dirname / basename', () => {
  test('isWithin', () => {
    assert.equal(isWithin('a/b/c.md', 'a'), true);
    assert.equal(isWithin('a/b', 'a/b'), true);
    assert.equal(isWithin('a', 'a/b'), false);
    assert.equal(isWithin('ab/c', 'a'), false, 'prefix without slash boundary');
    assert.equal(isWithin('anything', ''), true);
    assert.equal(isWithin('', ''), true);
    assert.equal(isWithin('b/a', 'a'), false);
  });

  test('ancestors', () => {
    assert.deepEqual(ancestors('a/b/c.md'), ['a', 'a/b']);
    assert.deepEqual(ancestors('a/b'), ['a']);
    assert.deepEqual(ancestors('a'), []);
  });

  test('dirname / basename', () => {
    assert.equal(dirname('a/b/c.md'), 'a/b');
    assert.equal(dirname('c.md'), '');
    assert.equal(basename('a/b/c.md'), 'c.md');
    assert.equal(basename('c.md'), 'c.md');
  });
});
