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

describe('stricter rules', () => {
  test('segments are limited to 255 UTF-8 bytes', () => {
    assert.equal(normalizePath('a'.repeat(255)), 'a'.repeat(255));
    assert.throws(() => normalizePath('ż'.repeat(128)), PathError); // 256 bytes
    assert.equal(normalizePath('ż'.repeat(127)), 'ż'.repeat(127));
  });

  test('path length limit is 1024 UTF-8 bytes, not characters', () => {
    const seg = (c, n) => c.repeat(n);
    const ok = [seg('a', 255), seg('a', 255), seg('a', 255), seg('a', 255)].join('/'); // 1023 bytes
    assert.equal(Buffer.byteLength(ok), 1023);
    assert.equal(normalizePath(ok), ok);
    const tooLong = [...ok.split('/'), 'a'].join('/'); // 1025 bytes
    assert.throws(() => normalizePath(tooLong), PathError);
    // 3 x 200 two-byte chars = 1200 bytes but only ~603 characters
    const multi = [seg('é', 200), seg('é', 200), seg('é', 200)].join('/');
    assert.ok(multi.length < 1024 && Buffer.byteLength(multi) > 1024);
    assert.throws(() => normalizePath(multi), PathError);
    // exactly 1024 bytes passes: 1023 ascii + ... build with 2-byte char
    const edge = [seg('a', 255), seg('a', 255), seg('a', 255), seg('a', 200), seg('a', 53) + 'é'].join('/'); // 1024 bytes
    assert.equal(Buffer.byteLength(edge), 1024);
    assert.equal(normalizePath(edge), edge);
    assert.throws(() => normalizePath(edge + 'x'.repeat(0) + '/b'), PathError);
  });

  test('invisible and bidirectional control characters are rejected', () => {
    const chars = ['\u00ad', '\u061c', '\u180e', '\u200b', '\u200c', '\u200d', '\u200e', '\u200f', '\u202a', '\u202b', '\u202c', '\u202d', '\u202e',
      '\u2060', '\u2061', '\u2062', '\u2063', '\u2064', '\u2066', '\u2067', '\u2068', '\u2069', '\u206a', '\u206f', '\ufeff'];
    for (const c of chars) {
      const name = `U+${c.codePointAt(0).toString(16).toUpperCase().padStart(4, '0')}`;
      assert.throws(() => normalizePath(`report${c}.md`), PathError, name);
      assert.throws(() => normalizePath(`dir/a${c}b/file.md`), PathError, name);
      assert.throws(() => normalizePath(`a/b${c}`), PathError, name);
    }
    // the classic RTL-override trick for fake extensions
    assert.throws(() => normalizePath('invoice\u202Efdp.exe'), PathError);
  });

  test('ordinary non-ASCII text, emoji, ZWJ-free names and CJK still work', () => {
    for (const p of ['日記/今日.md', 'Привет/мир.md', 'emoji 🎉/party.md', 'Ünïcödé/ñ.md', 'עברית.md']) assert.equal(normalizePath(p), p.normalize('NFC'));
  });

  test('Windows reserved device names are rejected as any segment, with or without extension, any case', () => {
    for (const n of ['CON', 'con', 'PRN', 'AUX', 'NUL', 'nul.txt', 'COM1', 'com9', 'COM0', 'LPT1', 'lpt9.md', 'Con.tar.gz', 'aux.', 'NuL.TXT']) {
      assert.throws(() => normalizePath(n), PathError, n);
      assert.throws(() => normalizePath(`dir/${n}`), PathError, n);
      assert.throws(() => normalizePath(`${n}/file.md`), PathError, n);
    }
    for (const n of ['console', 'conf.md', 'com10', 'com', 'lpt', 'LPT10', 'nullable.md', 'auxiliary', 'prn2', 'my-con.md', 'con-x', 'xcon', 'communication.md', 'a.con', '.con']) {
      assert.doesNotThrow(() => normalizePath(n), n);
    }
  });

  test('resolveRelative applies the same rules to its result', () => {
    assert.throws(() => resolveRelative('a', 'nul.txt'), PathError);
    assert.throws(() => resolveRelative('a', 'x\u202ey'), PathError);
  });
});
