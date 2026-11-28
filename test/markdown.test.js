import { test } from 'node:test';
import assert from 'node:assert/strict';
import { renderMarkdown, extractTitle, sanitizeUrl, escapeHtml } from '../web/markdown.js';

const md = (s, o) => renderMarkdown(s, o);

// ---------------------------------------------------------------------------
// A tiny structural checker: every tag must be on the allow-list, every
// attribute on the per-tag allow-list, attribute values must be quoted and
// contain no raw quotes, and every URL attribute must be safe.

const ALLOWED = {
  h1: [], h2: [], h3: [], h4: [], h5: [], h6: [], p: [], br: [], hr: [],
  strong: [], em: [], del: [], code: ['class'], pre: [], blockquote: [],
  ul: ['class'], ol: ['start', 'class'], li: ['class'],
  input: ['type', 'disabled', 'checked'],
  table: [], thead: [], tbody: [], tr: [], th: ['class'], td: ['class'],
  div: ['class'], span: ['class'],
  a: ['href', 'title', 'target', 'rel'],
  img: ['src', 'alt', 'title', 'loading'],
};

function assertSafeHtml(html, label = '') {
  const tagRe = /<(\/?)([a-zA-Z0-9]+)((?:\s+[a-z-]+(?:="[^"<>]*")?)*)\s*>/y;
  for (let i = 0; i < html.length; i++) {
    if (html[i] === '>') assert.fail(`${label}: stray ">" at ${i} in ${html}`);
    if (html[i] !== '<') continue;
    tagRe.lastIndex = i;
    const m = tagRe.exec(html);
    assert.ok(m, `${label}: raw "<" at ${i}: ${html.slice(i, i + 40)}`);
    const tag = m[2].toLowerCase();
    assert.ok(tag in ALLOWED, `${label}: tag <${tag}> not allowed`);
    const attrRe = /\s+([a-z-]+)(?:="([^"]*)")?/g;
    let a;
    while ((a = attrRe.exec(m[3]))) {
      const [, name, value = ''] = a;
      assert.ok(ALLOWED[tag].includes(name), `${label}: attribute ${name} on <${tag}>`);
      if (name === 'href' || name === 'src') {
        const decoded = value.replace(/&amp;/g, '&').replace(/&quot;/g, '"').replace(/&#39;/g, "'")
          .replace(/&lt;/g, '<').replace(/&gt;/g, '>');
        const u = sanitizeUrl(decoded);
        assert.ok(u, `${label}: unusable url ${value}`);
        if (name === 'href') assert.ok(['', 'http', 'https', 'mailto'].includes(u.scheme), `${label}: href scheme ${value}`);
        else assert.equal(u.scheme, '', `${label}: img src must be relative: ${value}`);
        assert.ok(!/^[\\/]{2}/.test(decoded.trim()), `${label}: protocol-relative ${value}`);
      }
      if (name === 'class') assert.match(value, /^[a-z0-9 -]+$/, `${label}: class ${value}`);
      if (name === 'start') assert.match(value, /^\d+$/);
    }
    i += m[0].length - 1;
  }
}

// ---------------------------------------------------------------------------
// Basic rendering

test('headings and paragraphs', () => {
  assert.equal(md('# Hello'), '<h1>Hello</h1>');
  assert.equal(md('###### six ###'), '<h6>six</h6>');
  assert.equal(md('#nope'), '<p>#nope</p>');
  assert.equal(md('Title\n===='), '<h1>Title</h1>');
  assert.equal(md('Sub\n---'), '<h2>Sub</h2>');
  assert.equal(md('one\ntwo\n\nthree'), '<p>one\ntwo</p>\n<p>three</p>');
});

test('line breaks', () => {
  assert.equal(md('a  \nb'), '<p>a<br>\nb</p>');
  assert.equal(md('a\\\nb'), '<p>a<br>\nb</p>');
  assert.equal(md('a\nb', { breaks: true }), '<p>a<br>\nb</p>');
});

test('emphasis, strike and code', () => {
  assert.equal(md('**b** *i* _i_ ~~s~~ `c`'), '<p><strong>b</strong> <em>i</em> <em>i</em> <del>s</del> <code>c</code></p>');
  assert.equal(md('***both***'), '<p><em><strong>both</strong></em></p>');
  assert.equal(md('snake_case_name'), '<p>snake_case_name</p>');
  assert.equal(md('2 * 3 * 4'), '<p>2 * 3 * 4</p>');
  assert.equal(md('`` a ` b ``'), '<p><code>a ` b</code></p>');
  assert.equal(md('`<b>&`'), '<p><code>&lt;b&gt;&amp;</code></p>');
  assert.equal(md('\\*not em\\*'), '<p>*not em*</p>');
  assert.equal(md('**unclosed'), '<p>**unclosed</p>');
});

test('fenced code blocks', () => {
  assert.equal(md('```js\nlet a = "<b>";\n```'), '<pre><code class="language-js">let a = &quot;&lt;b&gt;&quot;;\n</code></pre>');
  assert.equal(md('~~~\nx\n~~~'), '<pre><code>x\n</code></pre>');
  assert.equal(md('```\nunclosed'), '<pre><code>unclosed\n</code></pre>');
  assert.equal(md('```C++ extra\nx\n```'), '<pre><code class="language-c">x\n</code></pre>');
  const evil = md('```"><script>alert(1)</script>\nx\n```');
  assert.ok(!evil.includes('<script'), evil);
  assertSafeHtml(evil);
});

test('blockquotes', () => {
  assert.equal(md('> a\n> > b'), '<blockquote>\n<p>a</p>\n<blockquote>\n<p>b</p>\n</blockquote>\n</blockquote>');
});

test('lists', () => {
  assert.equal(md('- a\n- b'), '<ul>\n<li>a</li>\n<li>b</li>\n</ul>');
  assert.equal(md('3. a\n4. b'), '<ol start="3">\n<li>a</li>\n<li>b</li>\n</ol>');
  assert.equal(md('- a\n  - b\n- c'), '<ul>\n<li>a\n<ul>\n<li>b</li>\n</ul></li>\n<li>c</li>\n</ul>');
  assert.equal(md('1. a\n  - nested'), '<ol>\n<li>a\n<ul>\n<li>nested</li>\n</ul></li>\n</ol>');
  assert.equal(md('- a\n\n- b'), '<ul>\n<li><p>a</p></li>\n<li><p>b</p></li>\n</ul>');
  assert.equal(md('- a\n* b'), '<ul>\n<li>a</li>\n</ul>\n<ul>\n<li>b</li>\n</ul>');
  assert.equal(md('* * *'), '<hr>');
});

test('task lists', () => {
  assert.equal(md('- [ ] todo\n- [x] done'),
    '<ul class="task-list">\n<li class="task-item"><input type="checkbox" disabled> todo</li>\n' +
    '<li class="task-item"><input type="checkbox" disabled checked> done</li>\n</ul>');
});

test('horizontal rules', () => {
  assert.equal(md('---'), '<hr>');
  assert.equal(md('a\n\n***\n\nb'), '<p>a</p>\n<hr>\n<p>b</p>');
});

test('tables', () => {
  const html = md('| a | b | c |\n|:--|:-:|--:|\n| 1 | **2** | 3 \\| x |\n| 4 |');
  assert.equal(html, '<div class="table-wrap"><table>\n<thead>\n' +
    '<tr><th class="al-left">a</th><th class="al-center">b</th><th class="al-right">c</th></tr>\n</thead>\n<tbody>\n' +
    '<tr><td class="al-left">1</td><td class="al-center"><strong>2</strong></td><td class="al-right">3 | x</td></tr>\n' +
    '<tr><td class="al-left">4</td><td class="al-center"></td><td class="al-right"></td></tr>\n</tbody>\n</table></div>');
  assert.equal(md('a | b\n-- | --'), '<div class="table-wrap"><table>\n<thead>\n<tr><th>a</th><th>b</th></tr>\n</thead>\n</table></div>');
  assert.ok(!md('a | b\n--').includes('<table'));
});

test('links and autolinks', () => {
  assert.equal(md('[t](https://x.org/a "T")'),
    '<p><a href="https://x.org/a" title="T" target="_blank" rel="noopener noreferrer">t</a></p>');
  assert.equal(md('[rel](notes/b.md)'), '<p><a href="notes/b.md">rel</a></p>');
  assert.equal(md('[hash](#x)'), '<p><a href="#x">hash</a></p>');
  assert.equal(md('[m](mailto:a@b.c)'), '<p><a href="mailto:a@b.c">m</a></p>');
  assert.equal(md('<https://a.b/c?d=1&e=2>'),
    '<p><a href="https://a.b/c?d=1&amp;e=2" target="_blank" rel="noopener noreferrer">https://a.b/c?d=1&amp;e=2</a></p>');
  assert.equal(md('<me@example.com>'), '<p><a href="mailto:me@example.com">me@example.com</a></p>');
  assert.equal(md('see https://example.com/x_(y).'),
    '<p>see <a href="https://example.com/x_(y)" target="_blank" rel="noopener noreferrer">https://example.com/x_(y)</a>.</p>');
  assert.equal(md('(https://example.com)'),
    '<p>(<a href="https://example.com" target="_blank" rel="noopener noreferrer">https://example.com</a>)</p>');
  assert.equal(md('[a <b>](<my file.md>)'), '<p><a href="my file.md">a &lt;b&gt;</a></p>');
  assert.equal(md('[not a link]'), '<p>[not a link]</p>');
  assert.equal(md('[outer [inner](a.md)](b.md)'), '<p><a href="b.md">outer [inner](a.md)</a></p>');
});

test('query strings with &name are not entity-decoded', () => {
  assert.equal(md('[q](https://x.org/?a=1&num=10&lt=2)'),
    '<p><a href="https://x.org/?a=1&amp;num=10&amp;lt=2" target="_blank" rel="noopener noreferrer">q</a></p>');
  assert.equal(md('[q](https://x.org/?a=1&amp;b=2)'),
    '<p><a href="https://x.org/?a=1&amp;b=2" target="_blank" rel="noopener noreferrer">q</a></p>');
  // Callback results are not decoded a second time.
  const out = md('[q](a.md)', { resolveLink: () => ({ href: '#/a&amp;b.md' }) });
  assert.equal(out, '<p><a href="#/a&amp;amp;b.md">q</a></p>');
});

test('long and odd bare URLs', () => {
  assert.equal(md('http:///x'), '<p>http:///x</p>');
  const long = md('https://a' + 'b'.repeat(5000));
  assert.ok(long.startsWith('<p><a href="https://abbb'));
  assert.equal(md('(see http://a.b/c))'),
    '<p>(see <a href="http://a.b/c" target="_blank" rel="noopener noreferrer">http://a.b/c</a>))</p>');
  assert.equal(md('http://a.b/(x)'),
    '<p><a href="http://a.b/(x)" target="_blank" rel="noopener noreferrer">http://a.b/(x)</a></p>');
});

test('images', () => {
  assert.equal(md('![a cat](cat.jpg "Cat")'), '<p><img src="cat.jpg" alt="a cat" title="Cat" loading="lazy"></p>');
  assert.equal(md('![x](https://tracker.example/p.gif)'),
    '<p><a href="https://tracker.example/p.gif" target="_blank" rel="noopener noreferrer">' +
    '<span class="md-external-image">[external image: x]</span></a></p>');
  assert.ok(!md('![x](http://tracker.example/p.gif)').includes('<img'));
});

test('callbacks resolve links and images', () => {
  const opts = {
    resolveLink: (u) => (u.startsWith('http') ? { href: u, external: true } : { href: '#/' + u, external: false }),
    resolveImage: (u) => '/api/file?path=' + encodeURIComponent('a/' + u),
  };
  assert.equal(md('[n](b.md) ![p](p q.jpg)', opts).includes('href="#/b.md"'), true);
  assert.ok(md('![p](<p q.jpg>)', opts).includes('src="/api/file?path=a%2Fp%20q.jpg"'));
  // Callback output is re-validated.
  const bad = { resolveLink: () => ({ href: 'javascript:alert(1)' }), resolveImage: () => 'javascript:alert(1)' };
  const out = md('[x](a.md) ![y](b.png)', bad);
  assert.ok(!/javascript/i.test(out), out);
  assert.equal(out, '<p>x <span class="md-blocked-image">[image: y]</span></p>');
  assert.equal(md('![y](b.png)', { resolveImage: () => '//evil.example/x.png' }), '<p><span class="md-blocked-image">[image: y]</span></p>');
  assert.equal(md('![y](b.png)', { resolveImage: () => null }), '<p><span class="md-blocked-image">[image: y]</span></p>');
  assert.equal(md('[x](a.md)', { resolveLink: () => null }), '<p>x</p>');
});

test('extractTitle', () => {
  assert.equal(extractTitle('intro\n\n## The *Day* ##\n# Later'), 'The Day');
  assert.equal(extractTitle('```\n# not\n```\nno title'), null);
  assert.equal(extractTitle('# [Link](x.md) and `code`'), 'Link and code');
});

// ---------------------------------------------------------------------------
// XSS

test('raw HTML is never passed through', () => {
  const cases = [
    '<script>alert(1)</script>',
    '<img src=x onerror=alert(1)>',
    '<svg onload=alert(1)>',
    '<a href="javascript:alert(1)">x</a>',
    '<iframe src="https://evil"></iframe>',
    '<style>body{display:none}</style>',
    '<!-- comment --><b>bold</b>',
    '<div\nonclick="x">multi\nline</div>',
    '&lt;script&gt; &#60;script&#62;',
    '# <script>x</script>',
    '- <img src=x onerror=1>',
    '> <script>x</script>',
    '| <b>a</b> |\n|---|\n| <i>b</i> |',
    '`<script>`',
    '**<script>**',
    '[<script>](x.md)',
    '![<script>"](x.png)',
  ];
  for (const c of cases) {
    const out = md(c);
    assert.ok(!/<(script|img\s+src=x|svg|iframe|style|div(?! class="table-wrap")|b>|i>|!--)/i.test(out), `${c} -> ${out}`);
    assertSafeHtml(out, c);
  }
  assert.equal(md('<script>alert(1)</script>'), '<p>&lt;script&gt;alert(1)&lt;/script&gt;</p>');
  assert.equal(md('&lt;b&gt;'), '<p>&amp;lt;b&amp;gt;</p>');
});

test('dangerous link URLs are rejected', () => {
  const urls = [
    'javascript:alert(1)',
    'JaVaScRiPt:alert(1)',
    ' javascript:alert(1)',
    'java\tscript:alert(1)',
    'jav&#x61;script:alert(1)',
    'jav&#97;script:alert(1)',
    'jav&#x0061;script&colon;alert(1)',
    'javascript&#58;alert(1)',
    '&#106;&#97;&#118;&#97;&#115;&#99;&#114;&#105;&#112;&#116;&#58;alert(1)',
    '&#x6A&#x61&#x76&#x61&#x73&#x63&#x72&#x69&#x70&#x74&#x3A;alert(1)',
    'javascript&NewLine;:alert(1)',
    'java&Tab;script:alert(1)',
    '\\javascript:alert(1)',
    'vbscript:msgbox(1)',
    'data:text/html,<script>alert(1)</script>',
    'DATA:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    'file:///etc/passwd',
    '//evil.example/x',
    '\\\\evil.example/x',
    '/\\evil.example/x',
    'blob:https://x/y',
  ];
  for (const u of urls) {
    for (const src of [`[x](${u})`, `[x](<${u}>)`, `<${u}>`]) {
      const out = md(src);
      assert.ok(!/href="(?!https?:)[^"]*:/i.test(out), `${src} -> ${out}`);
      assert.ok(!/href="[\\/]{2}/.test(out) && !/href="\/\\/.test(out), `${src} -> ${out}`);
      assert.ok(!/javascript|vbscript/i.test(out.replace(/>[^<]*</g, '><')), `${src} -> ${out}`);
      assertSafeHtml(out, src);
    }
  }
  // \x01 and other control characters inside a URL are rejected outright.
  assert.ok(!md('[x](java\u0001script:alert(1))').includes('href'));
  assert.ok(!md('[x](<java\u0001script:alert(1)>)').includes('href'));
  assert.equal(sanitizeUrl('java\u0001script:x'), null);
  assert.equal(sanitizeUrl('java\nscript:x').scheme, 'javascript');
});

test('dangerous image URLs are rejected', () => {
  const urls = [
    'javascript:alert(1)', 'data:image/svg+xml,<svg onload=alert(1)>',
    'data:image/png;base64,iVBORw0KGgo=', 'DaTa:image/png;base64,xx', '//evil.example/a.png',
    'file:///etc/passwd', 'jav&#x61;script:alert(1)', 'blob:https://x/y', 'mailto:a@b.c',
  ];
  for (const u of urls) {
    const out = md(`![alt](${u})`);
    assert.ok(!out.includes('<img'), `${u} -> ${out}`);
    assertSafeHtml(out, u);
  }
});

test('attribute values cannot break out', () => {
  const cases = [
    '[x](a"onmouseover="alert(1))',
    '[x](<a" onmouseover="alert(1)>)',
    '[x](a.md "t\\" onmouseover=\\"alert(1)")',
    "[x](a.md 't\" onclick=\"y')",
    '![a" onerror="alert(1)](x.png)',
    '![a](x.png "\\" onerror=\\"alert(1)")',
    '<https://a.b/"onmouseover="alert(1)>',
    'https://a.b/"onmouseover="alert(1)',
    '```x" onclick="y\nz\n```',
  ];
  for (const c of cases) {
    const out = md(c);
    assertSafeHtml(out, c);
    assert.ok(!/\son[a-z]+=/.test(out.replace(/"[^"]*"/g, '""')), `${c} -> ${out}`);
  }
});

test('random inputs always produce allow-listed HTML', () => {
  const alphabet = ['*', '_', '~', '`', '[', ']', '(', ')', '!', '<', '>', '"', "'", '&', '#', '\\', '|', '-',
    ':', '/', ' ', ' ', '\n', '\n\n', 'a', 'b', 'x', '1.', '- ', '> ', '```', 'http://', 'https://e.x',
    'javascript:', '&#x61;', 'onerror=', '<script>', '![', '](', '"', '\t', '    ', '- [x] ', '---'];
  let seed = 42;
  const rand = (n) => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed % n; };
  for (let k = 0; k < 3000; k++) {
    let s = '';
    const len = 1 + rand(40);
    for (let j = 0; j < len; j++) s += alphabet[rand(alphabet.length)];
    const out = md(s);
    assertSafeHtml(out, JSON.stringify(s));
  }
});

test('escapeHtml', () => {
  assert.equal(escapeHtml(`<a href="x" b='y'>&</a>`), '&lt;a href=&quot;x&quot; b=&#39;y&#39;&gt;&amp;&lt;/a&gt;');
});

// ---------------------------------------------------------------------------
// Performance: pathological inputs must render quickly (no catastrophic
// backtracking or quadratic scanning).

test('pathological inputs render fast', () => {
  const N = 100_000;
  const inputs = {
    stars: '*a'.repeat(N / 2),
    underscores: '_a'.repeat(N / 2),
    mixed: '*_'.repeat(N / 2),
    strongOpen: '**a '.repeat(N / 4),
    tildes: '~~a'.repeat(N / 3),
    brackets: '['.repeat(N),
    closeBrackets: ']'.repeat(N),
    linkOpen: '[a]('.repeat(N / 4),
    linkParen: '[a](b('.repeat(N / 6),
    linkTitle: '[a](b "'.repeat(N / 7),
    linkTitleParen: '[a](b ('.repeat(N / 7),
    images: '![a]('.repeat(N / 5),
    backticks: Array.from({ length: 400 }, (_, i) => '`'.repeat(i + 1) + 'x').join(''),
    ticks: '`'.repeat(N),
    autolinks: '<a'.repeat(N / 2),
    autolinkSchemes: '<http:'.repeat(N / 6),
    emails: '<a@'.repeat(N / 3),
    bareUrls: 'https://'.repeat(N / 8),
    spaces: 'a' + ' '.repeat(N) + 'b',
    heading: '# ' + ' #'.repeat(N / 2) + ' x',
    headingSpaces: '#' + ' '.repeat(N) + 'x',
    setext: 'a\n' + '='.repeat(N) + 'x',
    quotes: '>'.repeat(N),
    quoteLines: '> '.repeat(200) + 'x\n'.repeat(100),
    nestedLists: Array.from({ length: 2000 }, (_, i) => ' '.repeat(i) + '- x').join('\n'),
    listLines: '- a\n'.repeat(N / 4),
    tableish: ('|' + ' a |'.repeat(50) + '\n').repeat(200),
    tableDelims: 'a|b\n' + '|-'.repeat(N / 2),
    entities: '[x](' + '&#x61;'.repeat(N / 6) + ')',
    escapes: '\\'.repeat(N),
    newlines: 'a  \n'.repeat(N / 4),
    fences: '```\n'.repeat(N / 4),
    bareUrlParens: 'http://a' + ')'.repeat(N),
    bareUrlSlashes: 'http:///'.repeat(N / 8),
    bareUrlRepeat: 'http://a/'.repeat(N / 9),
    bareUrlLong: 'https://a' + 'b'.repeat(N),
    bareUrlControl: ('https://a\u0001b ').repeat(N / 12),
  };
  for (const [name, src] of Object.entries(inputs)) {
    const t0 = performance.now();
    const out = md(src);
    const ms = performance.now() - t0;
    const limit = name.startsWith('bareUrl') ? 200 : 1500;
    assert.ok(ms < limit, `${name} took ${ms.toFixed(0)} ms`);
    assert.equal(typeof out, 'string');
  }
});
