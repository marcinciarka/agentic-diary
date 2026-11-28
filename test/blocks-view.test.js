// The block view under a minimal fake DOM: every component draws from a
// model, data stays text (never markup), and broken blocks become error boxes
// while the other blocks still render.
import { test, describe, before } from 'node:test';
import assert from 'node:assert/strict';

class FakeNode {
  constructor(tag, ns = null) {
    this.tag = tag;
    this.ns = ns;
    this.attrs = {};
    this.children = [];
    this.parentNode = null;
    this.listeners = {};
    const self = this;
    this.classList = {
      add: (...c) => { self.attrs.class = [...new Set([...(self.attrs.class || '').split(' ').filter(Boolean), ...c])].join(' '); },
      remove: (...c) => { self.attrs.class = (self.attrs.class || '').split(' ').filter((x) => !c.includes(x)).join(' '); },
      contains: (c) => (self.attrs.class || '').split(' ').includes(c),
    };
  }

  set className(v) { this.attrs.class = v; }
  get className() { return this.attrs.class || ''; }
  set textContent(v) { this.children = [new FakeText(String(v))]; }
  get textContent() { return this.children.map((c) => c.textContent).join(''); }
  get isConnected() { return false; }
  get parentElement() { return this.parentNode; }
  setAttribute(k, v) { this.attrs[k] = String(v); }
  getAttribute(k) { return this.attrs[k] ?? null; }
  removeAttribute(k) { delete this.attrs[k]; }
  addEventListener(type, fn) { (this.listeners[type] ||= []).push(fn); }
  append(...items) {
    for (const it of items) {
      const n = it instanceof FakeNode || it instanceof FakeText ? it : new FakeText(String(it));
      n.parentNode = this;
      this.children.push(n);
    }
  }
  replaceWith(n) {
    const p = this.parentNode;
    p.children[p.children.indexOf(this)] = n;
    n.parentNode = p;
  }
  all() { return [this, ...this.children.flatMap((c) => (c instanceof FakeNode ? c.all() : []))]; }
  querySelectorAll(sel) {
    if (sel !== 'pre > code.language-diary') throw new Error('unsupported selector ' + sel);
    return this.all().filter((n) => n.tag === 'code' && n.classList.contains('language-diary') && n.parentNode?.tag === 'pre');
  }
}

class FakeText {
  constructor(t) { this.text = t; this.parentNode = null; }
  get textContent() { return this.text; }
}

const esc = (s) => s.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;').replace(/"/g, '&quot;');
function serialize(n) {
  if (n instanceof FakeText) return esc(n.text);
  const attrs = Object.entries(n.attrs).map(([k, v]) => ` ${k}="${esc(v)}"`).join('');
  return `<${n.tag}${attrs}>${n.children.map(serialize).join('')}</${n.tag}>`;
}

let view;
let blocks;
before(async () => {
  globalThis.Node = FakeNode;
  globalThis.document = {
    createElement: (tag) => new FakeNode(tag),
    createElementNS: (ns, tag) => new FakeNode(tag, ns),
  };
  view = await import('../web/blocks-view.js');
  blocks = await import('../web/blocks.js');
});

const io = {
  timeZone: 'UTC', now: new Date('2026-11-28T12:00:00Z'),
  stat: () => null, list: () => [], readText: async () => { throw new Error('none'); },
};
const EVIL = '<img src=x onerror=alert(1)>';

function codeBlock(json) {
  const pre = new FakeNode('pre');
  const code = new FakeNode('code');
  code.className = 'language-diary';
  code.textContent = json;
  pre.append(code);
  return pre;
}

describe('block view', () => {
  test('every component draws, with its title and a data table, and data stays text', async () => {
    const data = [{ date: '2026-11-20', n: 2, s: EVIL, seg: [['22:00', '06:00', EVIL]] }, { date: '2026-11-22', n: 1, s: 'ok', seg: [] }];
    const specs = [
      { type: 'stat', title: EVIL, value: 3, label: EVIL, unit: 'days' },
      { type: 'progress', title: 't', data, total: 5, dots: 's' },
      { type: 'bar', title: 't', data, x: 'date', y: 'n' },
      { type: 'line', title: 't', data, x: 's', y: ['n', 'n'] },
      { type: 'ranges', title: 't', data, label: 's', segments: 'seg', axis: 'night' },
      { type: 'calendar', title: 't', data, category: 's' },
      { type: 'calendar', title: 't', data, value: 'n', view: 'year' },
      { type: 'timeline', title: 't', data, label: 's', kind: 's' },
      { type: 'table', title: 't', data, columns: ['s'] },
      { type: 'gallery', title: 't', images: [] },
    ];
    for (const spec of specs) {
      const el = view.blockElement(await blocks.evaluateBlock(JSON.stringify(spec), 'a.md', io), 400);
      const html = serialize(el);
      assert.match(html, /^<figure class="diary-block block-/, spec.type);
      assert.ok(!html.includes('<img src=x'), `${spec.type}: data must never become markup`);
      assert.ok(!/ on[a-z]+="/.test(html), `${spec.type}: no event handler attributes`);
      if (spec.type !== 'table' && spec.type !== 'gallery' && spec.data) assert.match(html, /<details class="block-data"><summary>Data<\/summary>/, spec.type);
      if (spec.title === EVIL) assert.ok(html.includes(esc(EVIL)), 'title is shown as text');
    }
  });

  test('a broken block becomes an error box and the other blocks still render', async () => {
    const container = new FakeNode('div');
    const good = codeBlock('{"type":"stat","title":"Fine","value":1}');
    container.append(codeBlock('{not json'), good, codeBlock(`{"type":"${EVIL}","title":"x"}`), codeBlock('{"type":"bar","title":"t","source":"missing.json","x":"a","y":"b"}'));
    await view.renderBlocks(container, 'a.md', io);
    const kids = container.children.map(serialize);
    assert.match(kids[0], /^<div class="diary-block block-error" role="note"><strong>Block error:<\/strong> <span>invalid JSON/);
    assert.match(kids[1], /^<figure class="diary-block block-stat">/);
    assert.match(kids[2], /block-error/);
    assert.ok(kids[2].includes(esc(EVIL)) && !kids[2].includes(EVIL), 'error text is escaped');
    assert.match(kids[3], /source &quot;missing.json&quot; not found/);
  });

  test('an unexpected failure is reported in the box, not thrown', async () => {
    const container = new FakeNode('div');
    container.append(codeBlock('{"type":"table","title":"t","source":"x.json"}'));
    await view.renderBlocks(container, 'a.md', { ...io, stat: () => ({ size: 1 }), readText: async () => { throw new Error('network down'); } });
    assert.match(serialize(container.children[0]), /could not draw this block \(network down\)/);
  });
});
