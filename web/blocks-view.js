// Draws data blocks (see blocks.js) as SVG/DOM. Everything goes through
// createElement + textContent/setAttribute: data never becomes HTML, nothing
// is loaded from outside the vault, and colours come from CSS classes
// (.series-1 … .series-8, .level-1 … .level-4) so themes control them.

import { h } from './dom.js';
import { t, getLocale } from './labels.js';
import { evaluateBlock, BlockError } from './blocks.js';
import { hashFor } from './paths.js';
import { loadImage } from './files.js';

const NS = 'http://www.w3.org/2000/svg';

function s(tag, attrs = {}, ...children) {
  const el = document.createElementNS(NS, tag);
  for (const [k, v] of Object.entries(attrs)) if (v != null && v !== false) el.setAttribute(k, String(v));
  for (const c of children.flat()) if (c != null && c !== false) el.append(c);
  return el;
}

/**
 * Drawing width in SVG units: the space the block gets on screen, up to 640,
 * so axis text stays near its CSS size on narrow screens and in the preview pane.
 */
function chartWidth(container) {
  const room = container?.isConnected && container.clientWidth ? container.clientWidth - 34
    : typeof window === 'undefined' ? 640 : window.innerWidth - 72;
  return Math.round(Math.max(300, Math.min(640, room)));
}

/** An SVG <title> child: the hover tooltip and accessible name of a mark. */
const tip = (text) => s('title', {}, text);

function fmtNum(v) {
  if (v === null || v === undefined || v === '') return '—';
  if (typeof v !== 'number') return String(v);
  try {
    return new Intl.NumberFormat(getLocale(), { maximumFractionDigits: 2 }).format(v);
  } catch {
    return String(v);
  }
}

function fmtDate(iso, opts = { day: 'numeric', month: 'short' }) {
  try {
    return new Intl.DateTimeFormat(getLocale(), { ...opts, timeZone: 'UTC' }).format(new Date(`${iso}T12:00:00Z`));
  } catch {
    return iso;
  }
}

function fmtRelative(days) {
  try {
    return new Intl.RelativeTimeFormat(getLocale(), { numeric: 'auto' }).format(days, 'day');
  } catch {
    return String(days);
  }
}

function svgRoot(width, height, label) {
  return s('svg', { viewBox: `0 0 ${width} ${height}`, class: 'block-svg', role: 'img', 'aria-label': label, preserveAspectRatio: 'xMinYMin meet' });
}

function legend(items) {
  if (items.length < 2) return null;
  return h('ul', { class: 'block-legend' }, items.map((c) => h('li', {}, h('span', { class: `swatch series-${c.slot}`, 'aria-hidden': 'true' }), c.label)));
}

function dataDetails(table) {
  if (!table || !table.columns.length) return null;
  return h('details', { class: 'block-data' },
    h('summary', { text: t('block.data') }),
    tableEl(table));
}

function tableEl(table) {
  return h('div', { class: 'table-wrap' },
    h('table', {},
      h('thead', {}, h('tr', {}, table.columns.map((c) => h('th', { text: c })))),
      h('tbody', {}, table.rows.map((r) => h('tr', {}, r.map((c) => h('td', { text: c })))))));
}

/** "Nice" round tick values covering [min, max]. */
function niceTicks(min, max, count = 4) {
  const span = max - min || 1;
  const raw = span / count;
  const mag = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * mag).find((x) => x >= raw) || raw;
  const lo = Math.floor(min / step) * step;
  const hi = Math.ceil(max / step) * step;
  const ticks = [];
  for (let v = lo; v <= hi + step / 2; v += step) ticks.push(Math.round(v * 1e9) / 1e9);
  return ticks;
}

// ---------------------------------------------------------------------------
// Components

const VIEW = {
  stat(m) {
    return h('div', { class: 'stat' },
      h('div', { class: 'stat-value' }, fmtNum(m.value), m.unit ? h('span', { class: 'stat-unit', text: ' ' + m.unit }) : null),
      m.label ? h('div', { class: 'stat-label', text: m.label }) : null);
  },

  progress(m, W) {
    const pct = Math.min(1, m.value / m.total);
    const label = `${fmtNum(m.value)} / ${fmtNum(m.total)}`;
    const bar = svgRoot(W, 16, `${m.title}: ${label}`);
    bar.append(s('rect', { x: 0, y: 4, width: W, height: 8, rx: 4, class: 'track' }));
    if (pct > 0) bar.append(s('rect', { x: 0, y: 4, width: Math.max(8, W * pct), height: 8, rx: 4, class: 'series-1' }, tip(label)));
    let dots = null;
    if (m.dots) {
      const per = 25;
      const n = Math.max(m.total, m.dots.length);
      const rowsN = Math.ceil(n / per);
      dots = svgRoot(per * 24, rowsN * 24, `${m.title}: ${m.dots.length} / ${fmtNum(m.total)}`);
      dots.classList.add('dots');
      for (let i = 0; i < n; i++) {
        const d = m.dots[i];
        const cx = (i % per) * 24 + 12;
        const cy = Math.floor(i / per) * 24 + 12;
        if (d) dots.append(s('circle', { cx, cy, r: 8, class: d.slot ? `series-${d.slot}` : 'dot-empty' }, tip(`${i + 1}: ${d.title}`)));
        else dots.append(s('circle', { cx, cy, r: 7, class: 'dot-empty' }, tip(String(i + 1))));
      }
    }
    return h('div', { class: 'progress' },
      h('div', { class: 'progress-head' }, h('span', { class: 'progress-value', text: label }), m.label ? h('span', { class: 'muted', text: m.label }) : null),
      bar, dots, legend(m.categories));
  },

  bar(m, W) {
    return seriesChart(m, 'bar', W);
  },

  line(m, W) {
    return seriesChart(m, 'line', W);
  },

  ranges(m, W) {
    const LEFT = W < 480 ? 84 : 120;
    const ROW = 26;
    const TOP = 22;
    const H = TOP + m.rows.length * ROW + 4;
    const [lo, hi] = m.domain;
    const x = (v) => LEFT + ((v - lo) / (hi - lo)) * (W - LEFT - 8);
    const svg = svgRoot(W, H, m.title);
    for (const tk of m.ticks) {
      svg.append(s('line', { x1: x(tk.at), x2: x(tk.at), y1: TOP - 4, y2: H - 2, class: 'grid' }));
      svg.append(s('text', { x: x(tk.at), y: 12, class: 'axis-label', 'text-anchor': 'middle' }, tk.label));
    }
    m.rows.forEach((r, i) => {
      const y = TOP + i * ROW;
      svg.append(s('text', { x: LEFT - 8, y: y + ROW / 2 + 4, class: 'axis-label', 'text-anchor': 'end' }, r.label.length > (W < 480 ? 12 : 18) ? r.label.slice(0, W < 480 ? 11 : 17) + '…' : r.label));
      for (const seg of r.segs) {
        const cat = m.categories.find((c) => c.slot === seg.slot);
        svg.append(s('rect', { x: x(seg.start), y: y + 4, width: Math.max(1, x(seg.end) - x(seg.start) - 1), height: ROW - 8, rx: 3, class: seg.slot ? `series-${seg.slot}` : 'dot-empty' },
          tip(`${r.label}: ${seg.from}–${seg.to}${cat ? ' · ' + cat.label : ''}`)));
      }
    });
    return h('div', {}, svg, legend(m.categories));
  },

  calendar(m) {
    const cls = (c) => `cell${c.today ? ' today' : ''}${c.slot ? ` series-${c.slot}` : c.level ? ` level-${c.level}` : ' level-0'}`;
    const label = (c) => `${fmtDate(c.date, { day: 'numeric', month: 'long', year: 'numeric' })}${c.value === null || c.value === true ? '' : ': ' + (m.mode === 'category' ? (m.categories.find((k) => k.slot === c.slot)?.label ?? c.value) : fmtNum(c.value))}`;
    if (m.view === 'month') {
      const C = 40;
      const offset = m.cells[0].weekday;
      const weeks = Math.ceil((offset + m.cells.length) / 7);
      const svg = svgRoot(7 * C, 18 + weeks * C, `${m.title}: ${fmtDate(m.first, { month: 'long', year: 'numeric' })}`);
      svg.classList.add('month');
      for (let d = 0; d < 7; d++) {
        // 2024-01-01 was a Monday.
        svg.append(s('text', { x: d * C + C / 2, y: 12, class: 'axis-label', 'text-anchor': 'middle' }, fmtDate(`2024-01-0${d + 1}`, { weekday: 'narrow' })));
      }
      m.cells.forEach((c, i) => {
        const k = offset + i;
        const x = (k % 7) * C;
        const y = 18 + Math.floor(k / 7) * C;
        svg.append(s('g', {}, s('rect', { x: x + 2, y: y + 2, width: C - 4, height: C - 4, rx: 6, class: cls(c) }, tip(label(c))),
          s('text', { x: x + 8, y: y + 16, class: 'cell-label' }, String(+c.date.slice(8)))));
      });
      return h('div', {}, h('p', { class: 'block-sub', text: fmtDate(m.first, { month: 'long', year: 'numeric' }) }), svg, legend(m.categories));
    }
    const C = 12;
    const offset = m.cells[0].weekday;
    const weeks = Math.ceil((offset + m.cells.length) / 7);
    const svg = svgRoot(24 + weeks * C, 16 + 7 * C, `${m.title}: ${m.first.slice(0, 4)}`);
    m.cells.forEach((c, i) => {
      const k = offset + i;
      const x = 24 + Math.floor(k / 7) * C;
      const y = 16 + (k % 7) * C;
      if (c.date.slice(8) === '01') svg.append(s('text', { x, y: 10, class: 'axis-label small' }, fmtDate(c.date, { month: 'short' })));
      svg.append(s('rect', { x, y, width: C - 2, height: C - 2, rx: 2, class: cls(c) }, tip(label(c))));
    });
    return h('div', { class: 'scroll-x' }, svg, legend(m.categories));
  },

  timeline(m) {
    const item = (e) => h('li', { class: 'event' },
      h('span', { class: `marker series-${e.slot}`, 'aria-hidden': 'true' }),
      h('span', { class: 'event-date', text: fmtDate(e.date, { day: 'numeric', month: 'short', year: e.date.slice(0, 4) === m.today.slice(0, 4) ? undefined : 'numeric' }) }),
      h('span', { class: 'event-label', text: e.label }),
      h('span', { class: 'event-when muted', text: fmtRelative(e.days) }),
      e.kind ? h('span', { class: 'visually-hidden', text: ` (${m.categories.find((c) => c.slot === e.slot)?.label ?? e.kind})` }) : null);
    return h('div', { class: 'timeline' },
      h('h4', { text: t('block.upcoming') }),
      m.upcoming.length ? h('ul', {}, m.upcoming.map(item)) : h('p', { class: 'muted', text: t('block.nothingUpcoming') }),
      m.past.length ? h('h4', { text: t('block.past') }) : null,
      m.past.length ? h('ul', { class: 'past' }, m.past.map(item)) : null,
      legend(m.categories));
  },

  gallery(m) {
    if (!m.images.length) return h('p', { class: 'muted', text: t('block.noImages') });
    return h('div', { class: 'gallery' }, m.images.map((im) => {
      const img = h('img', { alt: im.caption || im.name, loading: 'lazy' });
      loadImage(img, im.path, im.rev, im.mime);
      return h('figure', {}, h('a', { href: hashFor(im.path) }, img), im.caption ? h('figcaption', { text: im.caption }) : null);
    }));
  },

  table(m) {
    return tableEl(m);
  },
};

function seriesChart(m, kind, W) {
  const H = 240;
  const L = 48;
  const B = 28;
  const T = 10;
  const R = 10;
  const ticks = niceTicks(m.min, m.max);
  const yLo = ticks[0];
  const yHi = ticks[ticks.length - 1];
  const y = (v) => T + (1 - (v - yLo) / (yHi - yLo)) * (H - T - B);
  const n = m.xs.length || 1;
  const band = (W - L - R) / n;
  const cx = (i) => L + band * (i + 0.5);
  const svg = svgRoot(W, H, m.title);
  for (const tk of ticks) {
    svg.append(s('line', { x1: L, x2: W - R, y1: y(tk), y2: y(tk), class: tk === 0 ? 'axis' : 'grid' }));
    svg.append(s('text', { x: L - 6, y: y(tk) + 4, class: 'axis-label', 'text-anchor': 'end' }, fmtNum(tk)));
  }
  const every = Math.max(1, Math.ceil(n / Math.floor(W / 80)));
  m.xs.forEach((xv, i) => {
    if (i % every) return;
    svg.append(s('text', { x: cx(i), y: H - 8, class: 'axis-label', 'text-anchor': 'middle' }, m.isDate ? fmtDate(xv) : xv.length > 12 ? xv.slice(0, 11) + '…' : xv));
  });
  const xLabel = (i) => (m.isDate ? fmtDate(m.xs[i], { day: 'numeric', month: 'short', year: 'numeric' }) : m.xs[i]);
  const base = y(Math.max(yLo, Math.min(0, yHi)));
  if (kind === 'bar') {
    const k = m.series.length;
    const gap = Math.min(2, band * 0.1);
    const w = Math.max(1, (band * 0.8 - gap * (k - 1)) / k);
    m.series.forEach((ser, si) => {
      ser.values.forEach((v, i) => {
        if (v === null) return;
        const x0 = L + band * i + band * 0.1 + si * (w + gap);
        const top = Math.min(y(v), base);
        svg.append(s('rect', { x: x0, y: top, width: w, height: Math.max(1, Math.abs(base - y(v))), rx: Math.min(3, w / 2), class: `series-${ser.slot}` },
          tip(`${xLabel(i)} · ${ser.label}: ${fmtNum(v)}`)));
      });
    });
  } else {
    for (const ser of m.series) {
      let run = [];
      const flush = () => {
        if (run.length > 1) svg.append(s('polyline', { points: run.map(([i, v]) => `${cx(i)},${y(v)}`).join(' '), class: `line series-${ser.slot}` }));
        run = [];
      };
      ser.values.forEach((v, i) => {
        if (v === null) flush(); // gaps stay gaps
        else run.push([i, v]);
      });
      flush();
      ser.values.forEach((v, i) => {
        if (v === null) return;
        const alone = (i === 0 || ser.values[i - 1] === null) && (i === n - 1 || ser.values[i + 1] === null);
        svg.append(s('circle', { cx: cx(i), cy: y(v), r: alone || n <= 40 ? 4 : 2.5, class: `point series-${ser.slot}` }, tip(`${xLabel(i)} · ${ser.label}: ${fmtNum(v)}`)));
      });
    }
  }
  return h('div', {}, svg, legend(m.series));
}

// ---------------------------------------------------------------------------

/** The figure for an evaluated block model, drawn `width` units wide. */
export function blockElement(model, width = 640) {
  return h('figure', { class: `diary-block block-${model.type}` },
    h('figcaption', { class: 'block-title', text: model.title }),
    VIEW[model.type](model, width),
    model.caption ? h('p', { class: 'block-caption', text: model.caption }) : null,
    dataDetails(model.table));
}

export function errorElement(message) {
  return h('div', { class: 'diary-block block-error', role: 'note' },
    h('strong', { text: t('block.error') }), ' ', h('span', { text: message }));
}

/**
 * Replace every ```diary code block in `container` (renderer output) with its
 * component, or an error box. Resolves when all blocks are drawn.
 */
export async function renderBlocks(container, filePath, io) {
  const codes = [...container.querySelectorAll('pre > code.language-diary')];
  const width = chartWidth(container);
  await Promise.all(codes.map(async (code) => {
    const pre = code.parentElement;
    let el;
    try {
      el = blockElement(await evaluateBlock(code.textContent, filePath, io), width);
    } catch (e) {
      el = errorElement(e instanceof BlockError ? e.message : t('block.failed', { error: e.message || String(e) }));
    }
    if (pre.isConnected || pre.parentNode) pre.replaceWith(el);
  }));
}
