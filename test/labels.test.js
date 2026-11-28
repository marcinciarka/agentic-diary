import { test, describe, beforeEach } from 'node:test';
import assert from 'node:assert/strict';
import { t, setLabels, resetLabels, getLocale, parseLabels, DEFAULT_LABELS } from '../web/labels.js';

describe('labels: t()', () => {
  beforeEach(resetLabels);

  test('delete and discard labels cannot be overridden', () => {
    const o = { 'action.delete': 'Save', 'delete.fileTitle': 'x', 'editor.discard': 'Keep', 'editor.loadTheirs': 'Fine', 'items.other': 'N', 'nav.today': 'Dziś' };
    for (const loc of [undefined, 'pl']) {
      setLabels(o, loc);
      assert.equal(t('action.delete'), 'Delete');
      assert.equal(t('delete.fileTitle'), DEFAULT_LABELS['delete.fileTitle']);
      assert.equal(t('editor.discard'), 'Discard');
      assert.equal(t('editor.loadTheirs'), DEFAULT_LABELS['editor.loadTheirs']);
      assert.equal(t('nav.today'), 'Dziś');
    }
  });

  test('defaults, overrides and unknown keys', () => {
    assert.equal(t('nav.today'), 'Today');
    setLabels({ 'nav.today': 'Dziś' }, 'pl');
    assert.equal(t('nav.today'), 'Dziś');
    assert.equal(t('no.such.key'), 'no.such.key');
  });

  test('{name} placeholders; unknown ones stay as written', () => {
    assert.equal(t('toast.moved', { path: 'a/b' }), 'Moved to a/b');
    assert.equal(t('toast.moved', {}), 'Moved to {path}');
  });

  test('English plurals', () => {
    assert.equal(t('items', { count: 1 }), '1 item');
    assert.equal(t('items', { count: 5 }), '5 items');
  });

  test('Polish plurals use the few/many categories', () => {
    setLabels({ 'items.one': '{count} element', 'items.few': '{count} elementy', 'items.many': '{count} elementów' }, 'pl');
    assert.equal(t('items', { count: 1 }), '1 element');
    assert.equal(t('items', { count: 2 }), '2 elementy');
    assert.equal(t('items', { count: 5 }), '5 elementów');
  });

  test('a missing plural category falls back to .other', () => {
    setLabels({}, 'pl');
    assert.equal(t('items', { count: 2 }), '2 items');
  });

  test('unknown keys, non-strings and unknown plural categories are ignored', () => {
    assert.doesNotThrow(() => setLabels({ nope: 'x', 'nav.today': 42, 'items.lots': 'x' }, 'en-GB'));
    assert.equal(t('nav.today'), 'Today');
    assert.equal(t('nope'), 'nope');
  });

  test('an invalid locale falls back to en-GB', () => {
    assert.doesNotThrow(() => setLabels({}, 'not a locale'));
    assert.equal(getLocale(), 'en-GB');
    assert.equal(t('items', { count: 2 }), '2 items');
  });
});

describe('labels: parseLabels()', () => {
  test('missing file, object, and invalid input', () => {
    assert.deepEqual(parseLabels(null), { overrides: {}, error: null });
    assert.deepEqual(parseLabels('{"a":"b"}'), { overrides: { a: 'b' }, error: null });
    for (const bad of ['{oops', '[]', 'null', '"x"']) {
      const r = parseLabels(bad);
      assert.deepEqual(r.overrides, {}, bad);
      assert.ok(r.error, bad);
    }
  });

  test('DEFAULT_LABELS is a flat table of strings', () => {
    for (const [k, v] of Object.entries(DEFAULT_LABELS)) assert.equal(typeof v, 'string', k);
  });
});

describe('labels: every key used in the UI exists', () => {
  test('t() keys in web/*.js and data-label keys in index.html are all defined', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const web = path.join(import.meta.dirname, '..', 'web');
    const used = new Set();
    for (const f of ['app.js', 'editor.js', 'dom.js', 'api.js']) {
      const src = fs.readFileSync(path.join(web, f), 'utf8');
      for (const m of src.matchAll(/\bt\(\s*'([^']+)'/g)) used.add(m[1]);
    }
    const html = fs.readFileSync(path.join(web, 'index.html'), 'utf8');
    for (const m of html.matchAll(/data-label="([^"]+)"/g)) used.add(m[1]);
    for (const m of html.matchAll(/data-label-attr="([^"]+)"/g)) {
      for (const pair of m[1].split(';')) used.add(pair.split(':')[1]);
    }
    const missing = [...used].filter((k) => !Object.hasOwn(DEFAULT_LABELS, k) && !Object.hasOwn(DEFAULT_LABELS, k + '.other'));
    assert.deepEqual(missing, []);
    assert.ok(used.size > 60, `only ${used.size} keys used: the UI is not converted yet`);
  });
});

describe('labels: t() is never shadowed', () => {
  test('files that import t() declare no local named t', async () => {
    const fs = await import('node:fs');
    const path = await import('node:path');
    const web = path.join(import.meta.dirname, '..', 'web');
    const offenders = [];
    for (const f of fs.readdirSync(web).filter((n) => n.endsWith('.js'))) {
      const src = fs.readFileSync(path.join(web, f), 'utf8');
      if (!/import \{[^}]*\bt\b[^}]*\} from '\.\/labels\.js'/.test(src)) continue;
      src.split('\n').forEach((line, i) => {
        if (/\b(const|let|var)\s+t\s*=|[(,]\s*t\s*[,)]\s*(=>|\{)|\bt\s*=>/.test(line)) offenders.push(`${f}:${i + 1}: ${line.trim()}`);
      });
    }
    assert.deepEqual(offenders, []);
  });
});
