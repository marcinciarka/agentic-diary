// Escape-first Markdown renderer for agentic-diary.
//
// Security model: every character of the source is HTML-escaped unless it is
// consumed by a Markdown construct that this module turns into a fixed,
// known-safe tag. Raw HTML in the source is NEVER passed through. URLs are
// decoded, normalised and checked against an allow-list before they are put
// into an attribute, and every attribute value is escaped.
//
// The module is pure (no DOM access) so it can be tested in Node.
//
// renderMarkdown(src, opts) -> HTML string
//   opts.resolveLink(url)  -> {href, external} | null   (optional)
//   opts.resolveImage(url) -> string | null              (optional)
//   opts.resolveAudio(url) -> string | null              (optional; image
//     syntax pointing at a playable audio file renders as <audio controls>)
//   opts.breaks            -> treat single newlines as <br> (default false)

const MAX_DEPTH = 24;          // nesting limit for blockquotes / lists
const MAX_URL = 4096;          // longest link destination we try to parse
const MAX_TITLE = 4096;        // longest link title we try to parse
const MAX_PAREN_DEPTH = 32;    // nested parentheses inside a destination

const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
const ESC_RE = /[&<>"']/g;

export function escapeHtml(s) {
  return String(s).replace(ESC_RE, (c) => ESC[c]);
}

export function renderMarkdown(src, opts) {
  if (typeof src !== 'string') src = src == null ? '' : String(src);
  if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);
  src = src.replace(/\r\n?/g, '\n').replace(/\u0000/g, '�');
  const ctx = { opts: opts || {}, breaks: !!(opts && opts.breaks) };
  const lines = src.split('\n').map(expandTabs);
  return parseBlocks(lines, 0, ctx, false);
}

/**
 * Fenced code blocks whose info string starts with `lang`, found the same way
 * the renderer finds them: [{line (1-based, of the opening fence), text}].
 */
export function findFencedBlocks(src, lang) {
  if (typeof src !== 'string') return [];
  if (src.charCodeAt(0) === 0xfeff) src = src.slice(1);
  const lines = src.replace(/\r\n?/g, '\n').split('\n').map(expandTabs);
  const found = [];
  for (let i = 0; i < lines.length; i++) {
    const m = fenceStart(lines[i]);
    if (!m) continue;
    const start = i;
    const body = [];
    for (i++; i < lines.length && !isClosingFence(lines[i], m[2][0], m[2].length); i++) body.push(stripIndent(lines[i], m[1].length));
    if (sanitizeLang(m[3].trim()) === lang) found.push({ line: start + 1, text: body.join('\n') });
  }
  return found;
}

// ---------------------------------------------------------------------------
// URL policy

const NAMED_ENTITIES = {
  amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", colon: ':', Tab: '\t',
  tab: '\t', NewLine: '\n', newline: '\n', nbsp: ' ', sol: '/', bsol: '\\',
  lpar: '(', rpar: ')', period: '.', comma: ',', num: '#', quest: '?',
  excl: '!', semi: ';', equals: '=', percnt: '%', plus: '+', commat: '@',
};
// Numeric references may omit the ";" (as browsers allow), named ones must
// have it, so ordinary query strings like "?a=1&num=10" stay intact.
const ENTITY_RE = /&(?:#[xX]([0-9a-fA-F]{1,8});?|#([0-9]{1,8});?|([A-Za-z][A-Za-z0-9]{1,31});)/g;

function decodeEntities(s) {
  if (s.indexOf('&') === -1) return s;
  return s.replace(ENTITY_RE, (m, hex, dec, name) => {
    if (hex !== undefined || dec !== undefined) {
      let cp = hex !== undefined ? parseInt(hex, 16) : parseInt(dec, 10);
      if (!(cp > 0 && cp <= 0x10ffff) || (cp >= 0xd800 && cp <= 0xdfff)) cp = 0xfffd;
      return String.fromCodePoint(cp);
    }
    const v = NAMED_ENTITIES[name] ?? NAMED_ENTITIES[name.toLowerCase()];
    return v !== undefined ? v : m;
  });
}

function trimC0(s) {
  // Browsers strip leading/trailing C0 controls and spaces from URLs.
  let a = 0;
  let b = s.length;
  while (a < b && s.charCodeAt(a) <= 0x20) a++;
  while (b > a && s.charCodeAt(b - 1) <= 0x20) b--;
  return s.slice(a, b);
}

const SCHEME_RE = /^([A-Za-z][A-Za-z0-9+.\-]*):/;

/**
 * Decode and normalise a URL the way a browser would see it, so the scheme
 * check cannot be bypassed by entities, case, whitespace or control chars.
 * Returns {url, scheme} (scheme '' for relative URLs) or null if unusable.
 */
export function sanitizeUrl(raw, { decode = true } = {}) {
  if (typeof raw !== 'string') return null;
  let u = decode ? decodeEntities(raw) : raw;
  u = u.replace(/[\t\n\r]/g, '');            // the URL parser removes these anywhere
  u = trimC0(u);
  if (/[\u0000-\u001f\u007f]/.test(u)) return null;
  const m = SCHEME_RE.exec(u);
  if (m) return { url: u, scheme: m[1].toLowerCase() };
  // Protocol-relative ("//host") and backslash variants the URL parser
  // treats as such ("\\host", "/\host", "\/host").
  if (/^[\\/]{2}/.test(u) || u[0] === '\\') return null;
  return { url: u, scheme: '' };
}

const LINK_SCHEMES = new Set(['http', 'https', 'mailto']);

function defaultLink(u) {
  if (u.scheme === '') return { href: u.url, external: false };
  if (!LINK_SCHEMES.has(u.scheme)) return null;
  return { href: u.url, external: u.scheme !== 'mailto' };
}

function resolveLinkSafe(rawUrl, ctx) {
  const u = sanitizeUrl(rawUrl);
  if (!u || u.url === '') return null;
  if (u.scheme !== '' && !LINK_SCHEMES.has(u.scheme)) return null;
  let r;
  if (typeof ctx.opts.resolveLink === 'function') {
    r = ctx.opts.resolveLink(u.url);
    if (!r || typeof r.href !== 'string') return null;
    // Defence in depth: re-check whatever the callback produced.
    const v = sanitizeUrl(r.href, { decode: false }); // already decoded; do not decode twice
    if (!v || (v.scheme !== '' && !LINK_SCHEMES.has(v.scheme))) return null;
    return { href: v.url, external: !!r.external };
  }
  return defaultLink(u);
}

function linkHtml(href, title, external, innerHtml) {
  let a = '<a href="' + escapeHtml(href) + '"';
  if (title) a += ' title="' + escapeHtml(title) + '"';
  if (external) a += ' target="_blank" rel="noopener noreferrer"';
  return a + '>' + innerHtml + '</a>';
}

function imageHtml(rawUrl, alt, title, ctx) {
  const u = sanitizeUrl(rawUrl);
  const label = alt ? ': ' + alt : '';
  if (u && (u.scheme === 'http' || u.scheme === 'https')) {
    // Never load remote images: that would leak reading activity.
    return linkHtml(u.url, title, true,
      '<span class="md-external-image">' + escapeHtml('[external image' + label + ']') + '</span>');
  }
  let src = null;
  if (u && u.scheme === '' && u.url !== '' && typeof ctx.opts.resolveAudio === 'function') {
    const r = ctx.opts.resolveAudio(u.url);
    const v = typeof r === 'string' ? sanitizeUrl(r, { decode: false }) : null;
    if (v && v.scheme === '' && v.url !== '') {
      // No autoplay, nothing preloaded; the app loads the bytes on demand.
      let a = '<span class="md-audio"><audio controls preload="none" src="' + escapeHtml(v.url) + '"';
      if (alt) a += ' aria-label="' + escapeHtml(alt) + '"';
      if (title) a += ' title="' + escapeHtml(title) + '"';
      a += '></audio>';
      if (alt) a += '<span class="md-audio-caption">' + escapeHtml(alt) + '</span>';
      return a + '</span>';
    }
  }
  if (u && u.scheme === '' && u.url !== '') {
    if (typeof ctx.opts.resolveImage === 'function') {
      const r = ctx.opts.resolveImage(u.url);
      if (typeof r === 'string') {
        const v = sanitizeUrl(r, { decode: false });
        if (v && v.scheme === '' && v.url !== '') src = v.url;
      }
    } else {
      src = u.url;
    }
  }
  if (src === null) {
    return '<span class="md-blocked-image">' + escapeHtml('[image' + label + ']') + '</span>';
  }
  let h = '<img src="' + escapeHtml(src) + '" alt="' + escapeHtml(alt) + '"';
  if (title) h += ' title="' + escapeHtml(title) + '"';
  return h + ' loading="lazy">';
}

// ---------------------------------------------------------------------------
// Small helpers

function isBlank(line) {
  for (let i = 0; i < line.length; i++) {
    const c = line.charCodeAt(i);
    if (c !== 32 && c !== 9) return false;
  }
  return true;
}

function indentOf(line) {
  let i = 0;
  while (i < line.length && line.charCodeAt(i) === 32) i++;
  return i;
}

function rtrim(s) {
  let b = s.length;
  while (b > 0) {
    const c = s.charCodeAt(b - 1);
    if (c !== 32 && c !== 9) break;
    b--;
  }
  return b === s.length ? s : s.slice(0, b);
}

function ltrim(s) {
  let a = 0;
  while (a < s.length) {
    const c = s.charCodeAt(a);
    if (c !== 32 && c !== 9) break;
    a++;
  }
  return a === 0 ? s : s.slice(a);
}

function expandTabs(line) {
  if (line.indexOf('\t') === -1) return line;
  let out = '';
  let col = 0;
  let i = 0;
  for (; i < line.length; i++) {
    const c = line[i];
    if (c === '\t') {
      const k = 4 - (col % 4);
      out += '    '.slice(0, k);
      col += k;
    } else if (c === ' ') {
      out += ' ';
      col++;
    } else break;
  }
  return out + line.slice(i);
}

function stripIndent(line, n) {
  let i = 0;
  while (i < n && i < line.length && line.charCodeAt(i) === 32) i++;
  return line.slice(i);
}

const ASCII_PUNCT_RE = /[!-\/:-@\[-`{-~]/;
const PUNCT_RE = /[\p{P}\p{S}]/u;
const WS_RE = /\s/;

function isAsciiPunct(c) { return c !== undefined && c.length === 1 && ASCII_PUNCT_RE.test(c); }
function isPunct(c) { return PUNCT_RE.test(c); }
function isWS(c) { return c === '\u0000' || WS_RE.test(c); }

function unescapeMd(s) {
  return s.indexOf('\\') === -1 ? s : s.replace(/\\([!-\/:-@\[-`{-~])/g, '$1');
}

function sanitizeLang(info) {
  const word = info.split(/[ \t]/, 1)[0] || '';
  return word.toLowerCase().replace(/[^a-z0-9-]/g, '').slice(0, 32);
}

// ---------------------------------------------------------------------------
// Block structure

const FENCE_RE = /^( {0,3})(`{3,}|~{3,})(.*)$/;
const HEADING_RE = /^ {0,3}(#{1,6})(?=[ \t]|$)/;
const BQ_RE = /^ {0,3}>/;
const BQ_STRIP_RE = /^ {0,3}> ?/;
const LIST_RE = /^( *)([-*+]|(\d{1,9})([.)]))([ \t]+|$)/;
const TASK_RE = /^\[([ xX])\](?:[ \t]+|$)/;
const SETEXT1_RE = /^ {0,3}=+[ \t]*$/;
const SETEXT2_RE = /^ {0,3}-+[ \t]*$/;

function fenceStart(line) {
  const m = FENCE_RE.exec(line);
  if (!m) return null;
  if (m[2][0] === '`' && m[3].indexOf('`') !== -1) return null;
  return m;
}

function isClosingFence(line, ch, len) {
  let i = indentOf(line);
  if (i > 3) return false;
  let k = 0;
  while (i < line.length && line[i] === ch) { i++; k++; }
  if (k < len) return false;
  return isBlank(line.slice(i));
}

function isHr(line) {
  let i = indentOf(line);
  if (i > 3) return false;
  const ch = line[i];
  if (ch !== '-' && ch !== '*' && ch !== '_') return false;
  let count = 0;
  for (; i < line.length; i++) {
    const c = line[i];
    if (c === ch) count++;
    else if (c !== ' ' && c !== '\t') return false;
  }
  return count >= 3;
}

// Can `line` start a new block in the middle of a paragraph?
function interrupts(line) {
  if (HEADING_RE.test(line) || BQ_RE.test(line) || isHr(line) || fenceStart(line)) return true;
  const m = LIST_RE.exec(line);
  if (m && m[0].length < line.length && !isBlank(line.slice(m[0].length))) {
    if (!m[3] || m[3] === '1') return true;
  }
  return false;
}

function splitRow(line) {
  let s = line.trim();
  if (s.startsWith('|')) s = s.slice(1);
  if (s.endsWith('|') && !s.endsWith('\\|')) s = s.slice(0, -1);
  const cells = [];
  let cur = '';
  let segStart = 0;
  for (let i = 0; i < s.length; i++) {
    const c = s[i];
    if (c === '\\' && s[i + 1] === '|') {
      cur += s.slice(segStart, i) + '|';
      i++;
      segStart = i + 1;
    } else if (c === '|') {
      cells.push((cur + s.slice(segStart, i)).trim());
      cur = '';
      segStart = i + 1;
    }
  }
  cells.push((cur + s.slice(segStart)).trim());
  return cells;
}

function delimRow(line) {
  if (line.indexOf('-') === -1 || !/^[ \t|:\-]+$/.test(line)) return null;
  const cells = splitRow(line);
  const aligns = [];
  for (const c of cells) {
    if (!/^:?-+:?$/.test(c)) return null;
    const l = c[0] === ':';
    const r = c[c.length - 1] === ':';
    aligns.push(l && r ? 'center' : r ? 'right' : l ? 'left' : '');
  }
  return aligns;
}

function parseBlocks(lines, depth, ctx, tight) {
  const out = [];
  const n = lines.length;
  const canNest = depth < MAX_DEPTH;
  let i = 0;
  while (i < n) {
    const line = lines[i];
    if (isBlank(line)) { i++; continue; }

    // Fenced code block
    let m = fenceStart(line);
    if (m) {
      const indent = m[1].length;
      const fch = m[2][0];
      const flen = m[2].length;
      const lang = sanitizeLang(m[3].trim());
      const body = [];
      i++;
      while (i < n) {
        const l = lines[i];
        i++;
        if (isClosingFence(l, fch, flen)) break;
        body.push(stripIndent(l, indent));
      }
      const code = body.length ? escapeHtml(body.join('\n')) + '\n' : '';
      out.push('<pre><code' + (lang ? ' class="language-' + lang + '"' : '') + '>' + code + '</code></pre>');
      continue;
    }

    // ATX heading
    m = HEADING_RE.exec(line);
    if (m) {
      const level = m[1].length;
      let text = rtrim(line.slice(m[0].length));
      let j = text.length;
      while (j > 0 && text[j - 1] === '#') j--;
      if (j < text.length && (j === 0 || text[j - 1] === ' ' || text[j - 1] === '\t')) {
        text = rtrim(text.slice(0, j));
      }
      text = ltrim(text);
      out.push('<h' + level + '>' + renderInline(text, ctx) + '</h' + level + '>');
      i++;
      continue;
    }

    if (isHr(line)) { out.push('<hr>'); i++; continue; }

    if (canNest && BQ_RE.test(line)) {
      const inner = [];
      while (i < n) {
        const l = lines[i];
        if (BQ_RE.test(l)) {
          inner.push(l.replace(BQ_STRIP_RE, ''));
          i++;
        } else if (!isBlank(l) && inner.length && !isBlank(inner[inner.length - 1]) && !interrupts(l)) {
          inner.push(l); // lazy continuation
          i++;
        } else break;
      }
      out.push('<blockquote>\n' + parseBlocks(inner, depth + 1, ctx, false) + '\n</blockquote>');
      continue;
    }

    if (canNest && LIST_RE.test(line)) {
      const r = parseList(lines, i, depth, ctx);
      out.push(r.html);
      i = r.next;
      continue;
    }

    // GFM table
    if (line.indexOf('|') !== -1 && i + 1 < n) {
      const aligns = delimRow(lines[i + 1]);
      const header = aligns && splitRow(line);
      if (aligns && header.length === aligns.length) {
        const cls = (k) => (aligns[k] ? ' class="al-' + aligns[k] + '"' : '');
        let h = '<div class="table-wrap"><table>\n<thead>\n<tr>';
        header.forEach((c, k) => { h += '<th' + cls(k) + '>' + renderInline(c, ctx) + '</th>'; });
        h += '</tr>\n</thead>\n';
        i += 2;
        const rows = [];
        while (i < n && !isBlank(lines[i]) && !interrupts(lines[i])) {
          const cells = splitRow(lines[i]);
          let r = '<tr>';
          for (let k = 0; k < aligns.length; k++) {
            r += '<td' + cls(k) + '>' + (k < cells.length ? renderInline(cells[k], ctx) : '') + '</td>';
          }
          rows.push(r + '</tr>');
          i++;
        }
        if (rows.length) h += '<tbody>\n' + rows.join('\n') + '\n</tbody>\n';
        out.push(h + '</table></div>');
        continue;
      }
    }

    // Paragraph (possibly a setext heading)
    const para = [line];
    let setext = 0;
    i++;
    while (i < n) {
      const l = lines[i];
      if (isBlank(l)) break;
      if (SETEXT1_RE.test(l)) { setext = 1; i++; break; }
      if (SETEXT2_RE.test(l)) { setext = 2; i++; break; }
      if (interrupts(l)) break;
      para.push(l);
      i++;
    }
    const parts = [];
    for (let k = 0; k < para.length; k++) {
      let l = ltrim(para[k]);
      if (k < para.length - 1) {
        const t = rtrim(l);
        // two or more trailing spaces = hard line break (sentinel \u0000)
        l = (l.length - t.length >= 2 && l.endsWith('  ')) ? t + '\u0000' : t;
      } else {
        l = rtrim(l);
      }
      parts.push(l);
    }
    const html = renderInline(parts.join('\n'), ctx);
    if (setext) out.push('<h' + setext + '>' + html + '</h' + setext + '>');
    else out.push(tight ? html : '<p>' + html + '</p>');
  }
  return out.join('\n');
}

function parseList(lines, start, depth, ctx) {
  const n = lines.length;
  const first = LIST_RE.exec(lines[start]);
  const ordered = first[3] !== undefined;
  const kind = ordered ? first[4] : first[2];
  const startNum = ordered ? parseInt(first[3], 10) : 1;
  const items = [];
  let loose = false;
  let i = start;

  const sameKind = (m) => m && (m[3] !== undefined) === ordered && (ordered ? m[4] : m[2]) === kind;

  for (;;) {
    const line = lines[i];
    const m = LIST_RE.exec(line);
    const markerIndent = m[1].length;
    const markerLen = m[2].length;
    const spacing = m[5];
    let rest = line.slice(m[0].length);
    let contentIndent;
    if (isBlank(rest)) {
      rest = '';
      contentIndent = markerIndent + markerLen + 1;
    } else if (spacing.length > 4) {
      contentIndent = markerIndent + markerLen + 1;
      rest = spacing.slice(1) + rest;
    } else {
      contentIndent = markerIndent + markerLen + spacing.length;
    }
    let task = null;
    const tm = TASK_RE.exec(rest);
    if (tm) {
      task = tm[1] !== ' ' ? 'checked' : 'open';
      rest = rest.slice(tm[0].length);
    }
    const itemLines = [rest];
    let j = i + 1;
    while (j < n) {
      const l = lines[j];
      if (isBlank(l)) {
        let k = j + 1;
        while (k < n && isBlank(lines[k])) k++;
        if (k < n && indentOf(lines[k]) > markerIndent) {
          for (; j < k; j++) itemLines.push('');
          loose = true;
          continue;
        }
        break;
      }
      const ind = indentOf(l);
      if (ind > markerIndent) {
        itemLines.push(l.slice(Math.min(ind, contentIndent)));
        j++;
        continue;
      }
      if (LIST_RE.test(l) || interrupts(l)) break;
      if (!isBlank(itemLines[itemLines.length - 1])) { // lazy continuation
        itemLines.push(ltrim(l));
        j++;
        continue;
      }
      break;
    }
    items.push({ lines: itemLines, task });

    let k = j;
    while (k < n && isBlank(lines[k])) k++;
    if (k < n && !isHr(lines[k]) && sameKind(LIST_RE.exec(lines[k]))) {
      if (k > j) loose = true;
      i = k;
      continue;
    }
    i = j;
    break;
  }

  const tag = ordered ? 'ol' : 'ul';
  const hasTask = items.some((it) => it.task);
  let html = '<' + tag + (ordered && startNum !== 1 ? ' start="' + startNum + '"' : '') +
    (hasTask ? ' class="task-list"' : '') + '>\n';
  for (const it of items) {
    let inner = parseBlocks(it.lines, depth + 1, ctx, !loose);
    if (it.task) {
      const box = '<input type="checkbox" disabled' + (it.task === 'checked' ? ' checked' : '') + '> ';
      inner = inner.startsWith('<p>') ? '<p>' + box + inner.slice(3) : box + inner;
      html += '<li class="task-item">' + inner + '</li>\n';
    } else {
      html += '<li>' + inner + '</li>\n';
    }
  }
  html += '</' + tag + '>';
  return { html, next: i };
}

// ---------------------------------------------------------------------------
// Inline content

const AUTOLINK_RE = /<([A-Za-z][A-Za-z0-9+.\-]{1,31}:[^\s<>\u0000]*)>/y;
const EMAIL_RE = /<([A-Za-z0-9.!#$%&'*+\/=?^_`{|}~\-]+@[A-Za-z0-9](?:[A-Za-z0-9\-]{0,61}[A-Za-z0-9])?(?:\.[A-Za-z0-9](?:[A-Za-z0-9\-]{0,61}[A-Za-z0-9])?)*)>/y;
const MAX_BARE_URL = 2048;
// The first character after "//" must start a host, so "http:///" never matches.
const BARE_URL_RE = /https?:\/\/[^\s<>\u0000\/?#][^\s<>\u0000]{0,2040}/iy;
const ALNUM_RE = /[\p{L}\p{N}]/u;

function renderInline(text, ctx) {
  if (text === '') return '';
  const st = { s: text, ctx, code: new Map(), bracket: new Map() };
  precompute(st);
  return renderRange(st, 0, text.length, false);
}

// Find code spans and matching brackets in one left-to-right pass each, so
// the main scanner never has to search forward (keeps rendering linear).
function precompute(st) {
  const s = st.s;
  const n = s.length;
  // Backtick runs grouped by length, positions ascending.
  const runsByLen = new Map();
  for (let i = 0; i < n;) {
    if (s.charCodeAt(i) === 96) {
      let j = i;
      while (j < n && s.charCodeAt(j) === 96) j++;
      const len = j - i;
      let arr = runsByLen.get(len);
      if (!arr) runsByLen.set(len, (arr = []));
      arr.push(i);
      i = j;
    } else i++;
  }
  const ptr = new Map();
  const findRun = (len, from) => {
    const arr = runsByLen.get(len);
    if (!arr) return -1;
    let p = ptr.get(len) || 0;
    while (p < arr.length && arr[p] < from) p++;
    ptr.set(len, p);
    return p < arr.length ? arr[p] : -1;
  };
  const codeRanges = [];
  if (runsByLen.size) {
    for (let i = 0; i < n;) {
      const c = s.charCodeAt(i);
      if (c === 92 && i + 1 < n && isAsciiPunct(s[i + 1])) { i += 2; continue; }
      if (c === 96) {
        let j = i;
        while (j < n && s.charCodeAt(j) === 96) j++;
        const len = j - i;
        // A closing run must be exactly `len` long, i.e. a whole run.
        const p = findRun(len, j);
        if (p !== -1) {
          st.code.set(i, p);
          codeRanges.push([i, p + len]);
          i = p + len;
        } else i = j;
        continue;
      }
      i++;
    }
  }
  // Brackets, skipping escapes and code spans.
  const stack = [];
  let r = 0;
  for (let i = 0; i < n; i++) {
    if (r < codeRanges.length && i === codeRanges[r][0]) { i = codeRanges[r][1] - 1; r++; continue; }
    const c = s.charCodeAt(i);
    if (c === 92) { if (i + 1 < n && isAsciiPunct(s[i + 1])) i++; continue; }
    if (c === 91) stack.push(i);
    else if (c === 93 && stack.length) st.bracket.set(stack.pop(), i);
  }
}

function skipSpace(s, i, end) {
  let nl = false;
  while (i < end) {
    const c = s[i];
    if (c === ' ' || c === '\t') i++;
    else if ((c === '\n' || c === '\u0000') && !nl) { nl = c === '\n' ? true : nl; i++; }
    else break;
  }
  return i;
}

function parseLinkTail(s, p, end) {
  if (p >= end || s[p] !== '(') return null;
  let i = skipSpace(s, p + 1, end);
  let url;
  if (s[i] === '<') {
    let j = i + 1;
    const lim = Math.min(end, j + MAX_URL);
    while (j < lim && s[j] !== '>' && s[j] !== '<' && s[j] !== '\n') {
      if (s[j] === '\\' && j + 1 < lim) j++;
      j++;
    }
    if (j >= lim || s[j] !== '>') return null;
    url = unescapeMd(s.slice(i + 1, j));
    i = j + 1;
  } else {
    let j = i;
    let depth = 0;
    const lim = Math.min(end, i + MAX_URL);
    while (j < lim) {
      const c = s[j];
      if (c === '\\' && j + 1 < lim && isAsciiPunct(s[j + 1])) { j += 2; continue; }
      if (c === '(') { if (++depth > MAX_PAREN_DEPTH) return null; }
      else if (c === ')') { if (depth === 0) break; depth--; }
      else if (c.charCodeAt(0) <= 32) break;
      j++;
    }
    if (j >= lim && lim < end) return null;
    if (depth !== 0) return null;
    url = unescapeMd(s.slice(i, j));
    i = j;
  }
  const afterUrl = i;
  i = skipSpace(s, i, end);
  let title = null;
  if (i > afterUrl && i < end && (s[i] === '"' || s[i] === "'" || s[i] === '(')) {
    const open = s[i];
    const close = open === '(' ? ')' : open;
    let j = i + 1;
    const lim = Math.min(end, j + MAX_TITLE);
    while (j < lim && s[j] !== close) {
      if (open === '(' && s[j] === '(') return null;
      if (s[j] === '\\' && j + 1 < lim) j++;
      j++;
    }
    if (j >= lim) return null;
    title = unescapeMd(s.slice(i + 1, j)).replace(/\u0000/g, '');
    i = skipSpace(s, j + 1, end);
  }
  if (i >= end || s[i] !== ')') return null;
  return { url, title, end: i + 1 };
}

function plainText(s) {
  // Used for image alt text: drop markup characters we would otherwise render.
  return unescapeMd(s).replace(/\u0000/g, '').replace(/\s+/g, ' ').trim();
}

function trimBareUrl(u) {
  // Count parentheses once, then keep the balance up to date while trimming.
  let open = 0;
  let close = 0;
  for (let k = 0; k < u.length; k++) {
    const c = u.charCodeAt(k);
    if (c === 40) open++;
    else if (c === 41) close++;
  }
  let end = u.length;
  while (end > 0) {
    const c = u[end - 1];
    if ('?!.,:;*_~\'"'.indexOf(c) !== -1) { end--; continue; }
    if (c === ')' && close > open) { close--; end--; continue; }
    break;
  }
  return u.slice(0, end);
}

function renderRange(st, start, end, inLink) {
  const s = st.s;
  const ctx = st.ctx;
  const nodes = [];
  let seg = start; // start of pending plain text
  const flushTo = (i) => {
    if (i > seg) nodes.push({ t: 0, v: escapeHtml(s.slice(seg, i)) });
  };
  const html = (v) => nodes.push({ t: 1, v });

  let i = start;
  while (i < end) {
    const c = s[i];
    switch (c) {
      case '\\': {
        const nx = s[i + 1];
        if (i + 1 < end && nx === '\n') {
          flushTo(i); html('<br>\n'); i += 2; seg = i; continue;
        }
        if (i + 1 < end && isAsciiPunct(nx)) {
          flushTo(i); html(escapeHtml(nx)); i += 2; seg = i; continue;
        }
        i++;
        continue;
      }
      case '\u0000': {
        flushTo(i); html('<br>'); i++; seg = i; continue;
      }
      case '\n': {
        if (ctx.breaks) { flushTo(i); html('<br>\n'); i++; seg = i; continue; }
        i++;
        continue;
      }
      case '`': {
        let j = i;
        while (j < end && s[j] === '`') j++;
        const close = st.code.get(i);
        if (close !== undefined && close + (j - i) <= end) {
          flushTo(i);
          let code = s.slice(j, close).replace(/\u0000/g, '').replace(/\n/g, ' ');
          if (code.length > 2 && code[0] === ' ' && code[code.length - 1] === ' ' && code.trim() !== '') {
            code = code.slice(1, -1);
          }
          html('<code>' + escapeHtml(code) + '</code>');
          i = close + (j - i);
          seg = i;
          continue;
        }
        i = j;
        continue;
      }
      case '!':
      case '[': {
        const isImg = c === '!';
        const open = isImg ? i + 1 : i;
        if (isImg && s[open] !== '[') { i++; continue; }
        const close = st.bracket.get(open);
        if (close === undefined || close >= end || (inLink && !isImg)) { i = open + 1; continue; }
        const tail = parseLinkTail(s, close + 1, end);
        if (!tail) { i = open + 1; continue; }
        flushTo(i);
        if (isImg) {
          html(imageHtml(tail.url, plainText(s.slice(open + 1, close)), tail.title, ctx));
        } else {
          const inner = renderRange(st, open + 1, close, true);
          const r = resolveLinkSafe(tail.url, ctx);
          html(r ? linkHtml(r.href, tail.title, r.external, inner) : inner);
        }
        i = tail.end;
        seg = i;
        continue;
      }
      case '<': {
        if (!inLink) {
          AUTOLINK_RE.lastIndex = i;
          let m = AUTOLINK_RE.exec(s);
          let email = false;
          if (!m) {
            EMAIL_RE.lastIndex = i;
            m = EMAIL_RE.exec(s);
            email = !!m;
          }
          if (m && i + m[0].length <= end) {
            const target = email ? 'mailto:' + m[1] : m[1];
            const r = resolveLinkSafe(target, ctx);
            if (r) {
              flushTo(i);
              html(linkHtml(r.href, null, r.external, escapeHtml(m[1])));
              i += m[0].length;
              seg = i;
              continue;
            }
          }
        }
        i++;
        continue;
      }
      case 'h':
      case 'H': {
        if (!inLink && (i === start || !ALNUM_RE.test(s[i - 1]))) {
          BARE_URL_RE.lastIndex = i;
          const m = BARE_URL_RE.exec(s);
          if (m) {
            const u = trimBareUrl(s.slice(i, Math.min(end, i + m[0].length, i + MAX_BARE_URL)));
            const r = /^https?:\/\/[^/?#]/i.test(u) ? resolveLinkSafe(u, ctx) : null;
            if (r) {
              flushTo(i);
              html(linkHtml(r.href, null, r.external, escapeHtml(u)));
              i += u.length;
              seg = i;
              continue;
            }
            // Not linkable: keep it as plain text and do not rescan it.
            i += Math.max(1, u.length);
            continue;
          }
        }
        i++;
        continue;
      }
      case '*':
      case '_':
      case '~': {
        let j = i;
        while (j < end && s[j] === c) j++;
        const count = j - i;
        if (c === '~' && count !== 2) { i = j; continue; }
        const before = i > start ? s[i - 1] : '\n';
        const after = j < end ? s[j] : '\n';
        const bW = isWS(before);
        const aW = isWS(after);
        const bP = !bW && isPunct(before);
        const aP = !aW && isPunct(after);
        const left = !aW && (!aP || bW || bP);
        const right = !bW && (!bP || aW || aP);
        let canOpen = left;
        let canClose = right;
        if (c === '_') {
          canOpen = left && (!right || bP);
          canClose = right && (!left || aP);
        }
        flushTo(i);
        if (canOpen || canClose) {
          nodes.push({ t: 2, ch: c, n: count, orig: count, canOpen, canClose, pre: '', post: '', prev: null, next: null, live: true });
        } else {
          nodes.push({ t: 0, v: escapeHtml(s.slice(i, j)) });
        }
        i = j;
        seg = i;
        continue;
      }
      default:
        i++;
    }
  }
  flushTo(end);
  processEmphasis(nodes);
  let out = '';
  for (const nd of nodes) {
    if (nd.t === 2) out += nd.pre + escapeHtml(nd.ch.repeat(nd.n)) + nd.post;
    else out += nd.v;
  }
  return out;
}

// CommonMark-style delimiter matching with an "openers bottom" table so the
// search is linear overall. Matched pairs are always properly nested, so the
// generated tags are well-formed.
function processEmphasis(nodes) {
  let head = null;
  let prev = null;
  let idx = 0;
  for (const nd of nodes) {
    if (nd.t !== 2) continue;
    nd.idx = idx++;
    nd.prev = prev;
    if (prev) prev.next = nd; else head = nd;
    prev = nd;
  }
  if (!head) return;
  const remove = (d) => {
    if (d.prev) d.prev.next = d.next;
    if (d.next) d.next.prev = d.prev;
    if (head === d) head = d.next;
    d.live = false;
  };
  const bottom = new Map();
  let closer = head;
  while (closer) {
    if (!closer.canClose) { closer = closer.next; continue; }
    const key = closer.ch + (closer.canOpen ? 'o' : 'c') + (closer.orig % 3);
    const stop = bottom.has(key) ? bottom.get(key) : -1;
    let opener = closer.prev;
    let found = false;
    while (opener && opener.idx > stop) {
      if (opener.ch === closer.ch && opener.canOpen) {
        const odd = (opener.canClose || closer.canOpen) &&
          (opener.orig + closer.orig) % 3 === 0 && !(opener.orig % 3 === 0 && closer.orig % 3 === 0);
        if (closer.ch === '~' || !odd) { found = true; break; }
      }
      opener = opener.prev;
    }
    if (found) {
      const use = closer.ch === '~' ? 2 : (closer.n >= 2 && opener.n >= 2 ? 2 : 1);
      const tag = closer.ch === '~' ? 'del' : use === 2 ? 'strong' : 'em';
      opener.n -= use;
      closer.n -= use;
      opener.post = '<' + tag + '>' + opener.post;
      closer.pre = closer.pre + '</' + tag + '>';
      // Delimiters between opener and closer can no longer match.
      let d = opener.next;
      while (d && d !== closer) { const nx = d.next; remove(d); d = nx; }
      if (opener.n === 0) remove(opener);
      if (closer.n === 0) { const nx = closer.next; remove(closer); closer = nx; }
    } else {
      bottom.set(key, closer.prev ? closer.prev.idx : -1);
      const nx = closer.next;
      if (!closer.canOpen) remove(closer);
      closer = nx;
    }
  }
}

// ---------------------------------------------------------------------------

/** First heading of a Markdown document as plain text, or null. */
export function extractTitle(src) {
  if (typeof src !== 'string') return null;
  const lines = src.replace(/\r\n?/g, '\n').split('\n');
  let fence = null;
  for (const line of lines) {
    if (fence) {
      if (isClosingFence(line, fence[0], fence.length)) fence = null;
      continue;
    }
    const f = fenceStart(line);
    if (f) { fence = f[2]; continue; }
    const m = HEADING_RE.exec(line);
    if (m) {
      let t = rtrim(line.slice(m[0].length));
      let j = t.length;
      while (j > 0 && t[j - 1] === '#') j--;
      if (j < t.length && (j === 0 || t[j - 1] === ' ')) t = t.slice(0, j);
      t = t.replace(/!?\[([^\]]*)\]\([^)]*\)/g, '$1');
      t = unescapeMd(t.replace(/(\*\*|__|~~|[*_`])/g, '')).trim();
      return t || null;
    }
  }
  return null;
}
