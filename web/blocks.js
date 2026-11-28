// Data blocks: small built-in components drawn from ```diary fenced blocks.
//
// Pure module (no DOM), shared by the web app (which draws the model, see
// blocks-view.js) and by `diary check-blocks` (which only reports errors).
// No user code ever runs: a block is JSON naming one of a fixed set of
// component types. Data comes inline (`data`) or from a .json/.csv file in
// the vault (`source` + dotted `path`), and paths may not leave the vault.
//
// evaluateBlock(text, filePath, io) -> Promise<model>   throws BlockError
//   io.stat(path)     -> {size, mime, updated} | null
//   io.readText(path) -> Promise<string>
//   io.list()         -> [{path, kind, mime, updated}]
//   io.timeZone       -> IANA zone for "today" (the diary's time zone)
//   io.dailyPath      -> the dailyPath setting (for "anchor": "entry")
//   io.now            -> Date (optional, for tests)
//
// Every date comparison uses the block's anchor: today in the diary's time
// zone, or with "anchor": "entry" the date of the daily entry the block is in.

import { findFencedBlocks } from './markdown.js';
import { dirname, basename, extname, resolveRef, safeImageType } from './paths.js';
import { matchGlob } from './glob.js';

export const LIMITS = {
  blockChars: 20000,       // JSON of one block
  sourceBytes: 1024 * 1024, // one .json/.csv source
  rows: 5000,
  days: 1100,               // longest date axis / calendar
  images: 200,
  categories: 8,            // one colour per category, never cycled
  series: 8,
};

export const BLOCK_TYPES = ['stat', 'progress', 'bar', 'line', 'ranges', 'calendar', 'timeline', 'gallery', 'table'];

export class BlockError extends Error {}

const fail = (msg) => { throw new BlockError(msg); };

/** The ```diary blocks of a markdown file: [{line, text}]. */
export function findBlocks(markdown) {
  return findFencedBlocks(markdown, 'diary');
}

// ---------------------------------------------------------------------------
// Schema

const COMMON = {
  type: 'string', title: 'string', caption: 'string', data: 'array', source: 'string', path: 'string', where: 'object',
  anchor: 'string', window: 'object',
};
const WINDOW_KEYS = ['field', 'from', 'to'];
const SCHEMA = {
  stat: { value: 'number|string', aggregate: 'string', field: 'string', label: 'string', unit: 'string' },
  progress: { value: 'number', total: 'number', dots: 'string', categories: 'array', labels: 'object', label: 'string' },
  bar: { x: 'string', y: 'string|array', labels: 'object' },
  line: { x: 'string', y: 'string|array', labels: 'object' },
  ranges: { label: 'string', segments: 'string', axis: 'string', cutoff: 'string', categories: 'array', labels: 'object' },
  calendar: { date: 'string', value: 'string', category: 'string', view: 'string', month: 'string', year: 'number', categories: 'array', labels: 'object' },
  timeline: { date: 'string', label: 'string', kind: 'string', labels: 'object', limit: 'number' },
  gallery: { images: 'string|array', captions: 'string', limit: 'number' },
  table: { columns: 'array', limit: 'number' },
};
const ENUMS = {
  aggregate: ['count', 'sum', 'last', 'daysSince', 'daysUntil'],
  axis: ['day', 'night'],
  view: ['month', 'year'],
  anchor: ['today', 'entry'],
};
// Types that need rows (from data or source).
const NEEDS_ROWS = new Set(['bar', 'line', 'ranges', 'calendar', 'timeline', 'table']);

function typeOf(v) {
  if (Array.isArray(v)) return 'array';
  if (v === null) return 'null';
  return typeof v;
}

/** Parse and check the shape of a block. Returns the spec object. */
export function parseSpec(text) {
  if (text.length > LIMITS.blockChars) fail(`block is too long (more than ${LIMITS.blockChars} characters); move the data to a source file`);
  let spec;
  try {
    spec = JSON.parse(text);
  } catch (e) {
    fail(`invalid JSON: ${e.message}`);
  }
  if (typeOf(spec) !== 'object') fail('a block must be a JSON object like {"type": "bar", ...}');
  if (typeof spec.type !== 'string') fail(`missing "type" (one of: ${BLOCK_TYPES.join(', ')})`);
  if (!BLOCK_TYPES.includes(spec.type)) fail(`unknown type "${spec.type}" (use one of: ${BLOCK_TYPES.join(', ')})`);
  const allowed = { ...COMMON, ...SCHEMA[spec.type] };
  for (const [k, v] of Object.entries(spec)) {
    if (!Object.hasOwn(allowed, k)) fail(`unknown field "${k}" for type "${spec.type}" (allowed: ${Object.keys(allowed).join(', ')})`);
    if (!allowed[k].split('|').includes(typeOf(v))) fail(`"${k}" must be ${allowed[k].replace('|', ' or ')}, not ${typeOf(v)}`);
    if (ENUMS[k] && !ENUMS[k].includes(v)) fail(`"${k}" must be one of: ${ENUMS[k].join(', ')}`);
  }
  if (!spec.title || !spec.title.trim()) fail('missing "title" (every block needs one)');
  if (spec.data !== undefined && spec.source !== undefined) fail('use either "data" or "source", not both');
  if (spec.path !== undefined && spec.source === undefined) fail('"path" only applies to a "source"');
  if (NEEDS_ROWS.has(spec.type) && spec.data === undefined && spec.source === undefined) fail(`type "${spec.type}" needs "data" (an array) or "source" (a .json or .csv file)`);
  for (const k of ['categories', 'columns']) {
    if (spec[k] && !spec[k].every((c) => typeof c === 'string')) fail(`"${k}" must be a list of strings`);
  }
  if (Array.isArray(spec.y) && (!spec.y.length || !spec.y.every((c) => typeof c === 'string'))) fail('"y" must be a field name or a list of field names');
  if (spec.window) {
    const w = spec.window;
    for (const k of Object.keys(w)) if (!WINDOW_KEYS.includes(k)) fail(`unknown field "window.${k}" (allowed: ${WINDOW_KEYS.join(', ')})`);
    if (w.field !== undefined && (typeof w.field !== 'string' || !w.field)) fail('"window.field" must be a field name');
    for (const k of ['from', 'to']) {
      if (w[k] !== undefined && !Number.isInteger(w[k])) fail(`"window.${k}" must be a whole number of days (e.g. -1, 0, 3)`);
    }
    if (w.from === undefined && w.to === undefined) fail('"window" needs "from", "to" or both');
    if (w.from !== undefined && w.to !== undefined && w.from > w.to) fail('"window.from" must not be after "window.to"');
    if (spec.type === 'gallery') fail('"window" applies to data rows; a gallery has none');
  }
  for (const k of ['labels', 'where']) {
    if (spec[k] && !Object.values(spec[k]).every((v) => ['string', 'number', 'boolean'].includes(typeOf(v)))) fail(`"${k}" values must be strings, numbers or booleans`);
  }
  return spec;
}

// ---------------------------------------------------------------------------
// Sources

/** Resolve a vault path referenced by a block in `filePath` ("/" = diary root). */
export function resolveVaultPath(filePath, ref, what = 'source') {
  if (/^[a-z][a-z0-9+.-]*:/i.test(ref) || /[?#\\]/.test(ref)) fail(`${what} "${ref}" must be a path inside the diary`);
  const r = resolveRef(dirname(filePath), ref);
  if (!r || !r.path) fail(`${what} "${ref}" leaves the diary`);
  if (r.path === '.diary' || r.path.startsWith('.diary/')) fail(`${what} "${ref}" points into the .diary settings folder`);
  return r.path;
}

/** Parse CSV (RFC 4180: quotes, "" escapes, newlines in quotes). First row = header. */
export function parseCsv(text) {
  const rows = [];
  let row = [];
  let cell = '';
  let quoted = false;
  let i = 0;
  if (text.charCodeAt(0) === 0xfeff) i = 1;
  for (; i < text.length; i++) {
    const c = text[i];
    if (quoted) {
      if (c === '"' && text[i + 1] === '"') { cell += '"'; i++; } else if (c === '"') quoted = false;
      else cell += c;
    } else if (c === '"' && cell === '') quoted = true;
    else if (c === ',') { row.push(cell); cell = ''; } else if (c === '\n' || c === '\r') {
      if (c === '\r' && text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else cell += c;
  }
  if (quoted) fail('CSV has an unclosed quote');
  if (cell !== '' || row.length) { row.push(cell); rows.push(row); }
  const data = rows.filter((r) => r.length > 1 || r[0] !== '');
  if (!data.length) return [];
  const header = data[0].map((h) => h.trim());
  return data.slice(1).map((r) => Object.fromEntries(header.map((h, j) => [h, r[j] ?? ''])));
}

/** The array at a dotted `path` ("days", "log.entries", "items.0.list"). */
export function pickPath(data, dotted) {
  let cur = data;
  if (dotted) {
    for (const seg of dotted.split('.')) {
      if (cur === null || typeof cur !== 'object' || !Object.hasOwn(cur, seg)) fail(`"path": "${dotted}" not found in the source (no "${seg}")`);
      cur = cur[seg];
    }
  }
  if (!Array.isArray(cur)) fail(dotted ? `"path": "${dotted}" is not an array` : 'the source is not an array; set "path" to the array inside it');
  return cur;
}

async function readSource(io, p, ext) {
  const st = io.stat(p);
  if (!st || st.kind === 'folder') fail(`source "${p}" not found`);
  if (st.size > LIMITS.sourceBytes) fail(`source "${p}" is too big (${st.size} bytes, limit ${LIMITS.sourceBytes})`);
  if (ext && extname(p) !== ext && !(Array.isArray(ext) && ext.includes(extname(p)))) fail(`source "${p}" must be a ${[].concat(ext).map((e) => '.' + e).join(' or ')} file`);
  return io.readText(p);
}

async function loadRows(spec, filePath, io) {
  if (spec.data !== undefined) return spec.data;
  if (spec.source === undefined) return null;
  const p = resolveVaultPath(filePath, spec.source);
  const text = await readSource(io, p, ['json', 'csv']);
  if (extname(p) === 'csv') {
    if (spec.path) fail('"path" only applies to JSON sources');
    return parseCsv(text);
  }
  let json;
  try {
    json = JSON.parse(text);
  } catch (e) {
    fail(`source "${p}" is not valid JSON: ${e.message}`);
  }
  return pickPath(json, spec.path);
}

// ---------------------------------------------------------------------------
// Values, dates and times

/** A number from a JSON number or a numeric string; null for empty/missing (a gap). */
export function toNumber(v, what) {
  if (v === null || v === undefined || v === '') return null;
  if (typeof v === 'number' && Number.isFinite(v)) return v;
  if (typeof v === 'string' && /^\s*-?(\d+\.?\d*|\.\d+)([eE][-+]?\d+)?\s*$/.test(v)) return Number(v);
  if (typeof v === 'boolean') return v ? 1 : 0;
  return fail(`${what}: "${String(v).slice(0, 40)}" is not a number`);
}

function zoneParts(date, timeZone) {
  let fmt;
  try {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  } catch {
    fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
  }
  const p = {};
  for (const x of fmt.formatToParts(date)) p[x.type] = x.value;
  return { date: `${p.year}-${p.month}-${p.day}`, minutes: Number(p.hour) * 60 + Number(p.minute) };
}

export const DEFAULT_DAILY_PATH = 'journal/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md';

/**
 * The date of a daily entry from its path and the dailyPath template
 * ({YYYY}, {MM}, {DD}; a token used twice must match the same value), or null
 * when the path is not a daily entry.
 */
export function entryDate(filePath, dailyPath = DEFAULT_DAILY_PATH) {
  if (typeof dailyPath !== 'string' || !/\{DD\}/.test(dailyPath)) return null;
  const seen = new Set();
  const names = { YYYY: 'y', MM: 'm', DD: 'd' };
  const re = dailyPath.split(/(\{YYYY\}|\{MM\}|\{DD\})/).map((part) => {
    const tok = /^\{(YYYY|MM|DD)\}$/.exec(part)?.[1];
    if (!tok) return part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const n = names[tok];
    if (seen.has(n)) return `\\k<${n}>`;
    seen.add(n);
    return `(?<${n}>\\d{${tok === 'YYYY' ? 4 : 2}})`;
  }).join('');
  const m = new RegExp(`^${re}$`).exec(filePath);
  if (!m || !m.groups.y || !m.groups.m) return null;
  const iso = `${m.groups.y}-${m.groups.m}-${m.groups.d}`;
  return validDate(iso) ? iso : null;
}

/** Keep rows whose `window.field` date lies within anchor+from … anchor+to (inclusive). */
function applyWindow(rows, w, env) {
  if (!w) return rows;
  const field = w.field || 'date';
  if (rows.length) fieldIn(rows, field, '"window.field"');
  const lo = w.from === undefined ? null : addDays(env.today, w.from);
  const hi = w.to === undefined ? null : addDays(env.today, w.to);
  return rows.filter((r, i) => {
    const v = r?.[field];
    if (v === null || v === undefined || v === '') return false;
    const d = localDate(v, env.timeZone, `row ${i + 1}, "${field}"`);
    return (lo === null || d >= lo) && (hi === null || d <= hi);
  });
}

/** Today's date (YYYY-MM-DD) in the diary's time zone. */
export function todayIn(timeZone, now = new Date()) {
  return zoneParts(now, timeZone).date;
}

const DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const DATETIME_RE = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}):(\d{2})(?::\d{2}(?:\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?$/;

function validDate(iso) {
  const m = DATE_RE.exec(iso);
  if (!m) return false;
  const d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  return d.getUTCFullYear() === +m[1] && d.getUTCMonth() === +m[2] - 1 && d.getUTCDate() === +m[3];
}

export function isDateValue(v) {
  return typeof v === 'string' && (validDate(v) || (DATETIME_RE.test(v) && validDate(v.slice(0, 10))));
}

/**
 * The calendar date of a date or datetime in the diary's time zone. A
 * datetime with Z or an offset is converted; one without is a local wall time.
 */
export function localDate(v, timeZone, what = 'date') {
  if (typeof v !== 'string') return fail(`${what}: ${JSON.stringify(v)} is not a date (use YYYY-MM-DD)`);
  if (validDate(v)) return v;
  const m = DATETIME_RE.exec(v);
  if (!m || !validDate(m[1])) return fail(`${what}: "${v.slice(0, 40)}" is not a date (use YYYY-MM-DD or YYYY-MM-DDTHH:MM)`);
  if (!m[4]) return m[1];
  return zoneParts(new Date(v), timeZone).date;
}

/** Whole days from date a to date b (both YYYY-MM-DD), DST-proof. */
export function daysBetween(a, b) {
  const n = (s) => Date.UTC(+s.slice(0, 4), +s.slice(5, 7) - 1, +s.slice(8, 10)) / 864e5;
  return n(b) - n(a);
}

export function addDays(iso, k) {
  return new Date(Date.UTC(+iso.slice(0, 4), +iso.slice(5, 7) - 1, +iso.slice(8, 10) + k)).toISOString().slice(0, 10);
}

/** Minutes after midnight for "HH:MM" or a datetime (wall time in the diary's zone). */
export function timeMinutes(v, timeZone, what = 'time') {
  if (typeof v === 'string') {
    const t = /^(\d{1,2}):(\d{2})(?::\d{2})?$/.exec(v.trim());
    if (t && +t[1] < 24 && +t[2] < 60) return +t[1] * 60 + +t[2];
    const m = DATETIME_RE.exec(v);
    if (m && validDate(m[1]) && +m[2] < 24 && +m[3] < 60) return m[4] ? zoneParts(new Date(v), timeZone).minutes : +m[2] * 60 + +m[3];
  }
  return fail(`${what}: ${JSON.stringify(v)} is not a time (use HH:MM or YYYY-MM-DDTHH:MM)`);
}

/**
 * Position of a time on the axis, in minutes from the axis start. The night
 * axis starts at `cutoff` (default 18:00): times from the cutoff on belong to
 * the evening, earlier ones to the following morning (+24 h).
 */
export function axisMinutes(minutes, axis = 'day', cutoff = 18 * 60) {
  if (axis !== 'night') return minutes;
  return minutes >= cutoff ? minutes - cutoff : minutes + 1440 - cutoff;
}

// ---------------------------------------------------------------------------
// Helpers for models

function fieldIn(rows, field, what) {
  if (!rows.some((r) => r && typeof r === 'object' && Object.hasOwn(r, field))) {
    const keys = [...new Set(rows.slice(0, 50).flatMap((r) => (r && typeof r === 'object' ? Object.keys(r) : [])))];
    fail(`${what}: field "${field}" not found in the data${keys.length ? ` (fields: ${keys.slice(0, 12).join(', ')})` : ''}`);
  }
  return field;
}

function checkRows(rows) {
  if (rows.length > LIMITS.rows) fail(`too many rows (${rows.length}, limit ${LIMITS.rows})`);
  rows.forEach((r, i) => {
    if (r === null || typeof r !== 'object' || Array.isArray(r)) fail(`row ${i + 1} is not an object`);
  });
  return rows;
}

function applyWhere(rows, where) {
  if (!where) return rows;
  return rows.filter((r) => Object.entries(where).every(([k, v]) => r[k] === v || String(r[k]) === String(v)));
}

/** Categories in a fixed order (explicit list first, then first appearance), with labels and colour slots. */
function categoryList(values, spec) {
  const keys = [...(spec.categories || [])];
  for (const v of values) if (v !== null && v !== undefined && v !== '' && !keys.includes(String(v))) keys.push(String(v));
  if (keys.length > LIMITS.categories) fail(`too many categories (${keys.length}, limit ${LIMITS.categories}): ${keys.join(', ')}`);
  return keys.map((key, i) => ({ key, label: spec.labels && Object.hasOwn(spec.labels, key) ? String(spec.labels[key]) : key, slot: i + 1 }));
}

const slotOf = (cats, v) => cats.find((c) => c.key === String(v))?.slot ?? 0;

/** The underlying data as a table (for the <details> view and the table component). */
function dataTable(rows, columns) {
  const cols = columns || [...new Set(rows.slice(0, 200).flatMap((r) => Object.keys(r)))].slice(0, 16);
  return { columns: cols, rows: rows.map((r) => cols.map((c) => cellText(r[c]))) };
}

function cellText(v) {
  if (v === null || v === undefined) return '';
  if (typeof v === 'object') return JSON.stringify(v);
  return String(v);
}

// ---------------------------------------------------------------------------
// Components

const BUILD = {
  stat(spec, rows, env) {
    let value = spec.value;
    if (spec.aggregate) {
      const agg = spec.aggregate;
      if (agg !== 'count' && !spec.field && !(rows === null && typeof spec.value === 'string')) fail(`aggregate "${agg}" needs "field"`);
      if (rows === null && agg !== 'daysSince' && agg !== 'daysUntil') fail(`aggregate "${agg}" needs "data" or "source"`);
      const data = rows === null ? null : applyWhere(checkRows(rows), spec.where);
      if (data && spec.field && data.length) fieldIn(data, spec.field, '"field"');
      if (agg === 'count') value = data.length;
      else if (agg === 'sum') value = data.reduce((n, r, i) => n + (toNumber(r[spec.field], `row ${i + 1}`) ?? 0), 0);
      else if (agg === 'last') value = data.length ? data[data.length - 1][spec.field] ?? null : null;
      else {
        const dates = data === null
          ? [localDate(spec.value, env.timeZone, '"value"')]
          : data.flatMap((r, i) => (r[spec.field] == null || r[spec.field] === '' ? [] : [localDate(r[spec.field], env.timeZone, `row ${i + 1}`)]));
        if (agg === 'daysSince') {
          const past = dates.filter((d) => d <= env.today).sort();
          value = past.length ? daysBetween(past[past.length - 1], env.today) : null;
        } else {
          const future = dates.filter((d) => d >= env.today).sort();
          value = future.length ? daysBetween(env.today, future[0]) : null;
        }
      }
    } else if (value === undefined) fail('stat needs "value" or "aggregate"');
    return { value, label: spec.label || '', unit: spec.unit || '', table: rows ? dataTable(applyWhere(rows, spec.where)) : null };
  },

  progress(spec, rows) {
    let dots = null;
    let cats = [];
    let value = spec.value;
    if (rows !== null) {
      const data = applyWhere(checkRows(rows), spec.where);
      if (spec.dots) {
        if (data.length) fieldIn(data, spec.dots, '"dots"');
        cats = categoryList(data.map((r) => r[spec.dots]), spec);
        dots = data.map((r) => ({ category: r[spec.dots] == null ? '' : String(r[spec.dots]), slot: slotOf(cats, r[spec.dots]), title: Object.values(r).map(cellText).join(' · ') }));
      }
      if (value === undefined) value = data.length;
    } else if (spec.dots) fail('"dots" needs "data" or "source"');
    if (value === undefined) fail('progress needs "value" (or data to count)');
    if (spec.total === undefined || !(spec.total > 0)) fail('progress needs "total" greater than 0');
    if (value < 0) fail('"value" must not be negative');
    if (dots && dots.length > 400) fail('too many dots (more than 400)');
    return { value, total: spec.total, label: spec.label || '', dots, categories: cats, table: rows ? dataTable(applyWhere(rows, spec.where)) : null };
  },

  bar(spec, rows) {
    return seriesModel(spec, rows);
  },

  line(spec, rows) {
    return seriesModel(spec, rows);
  },

  ranges(spec, rows, env) {
    const data = applyWhere(checkRows(rows), spec.where);
    const labelField = spec.label || 'label';
    const segField = spec.segments || 'segments';
    const axis = spec.axis || 'day';
    const cutoff = spec.cutoff ? timeMinutes(spec.cutoff, env.timeZone, '"cutoff"') : 18 * 60;
    if (data.length) {
      fieldIn(data, labelField, '"label"');
      fieldIn(data, segField, '"segments"');
    }
    const raw = data.map((r, i) => {
      const segs = r[segField];
      if (!Array.isArray(segs)) fail(`row ${i + 1}: "${segField}" must be a list of [start, end, category]`);
      return {
        label: cellText(r[labelField]),
        segs: segs.map((s, j) => {
          const where = `row ${i + 1}, segment ${j + 1}`;
          if (!Array.isArray(s) || s.length < 2 || s.length > 3) fail(`${where}: use [start, end, category]`);
          const start = axisMinutes(timeMinutes(s[0], env.timeZone, where), axis, cutoff);
          let end = axisMinutes(timeMinutes(s[1], env.timeZone, where), axis, cutoff);
          if (end === 0 && start > 0) end = 1440; // ends exactly at the axis end
          if (end < start) fail(`${where}: ends before it starts${axis === 'day' ? ' (crosses midnight? use "axis": "night")' : ` (crosses the ${spec.cutoff || '18:00'} cutoff)`}`);
          return { start, end, category: s[2] == null ? '' : String(s[2]), from: String(s[0]), to: String(s[1]) };
        }),
      };
    });
    const cats = categoryList(raw.flatMap((r) => r.segs.map((s) => s.category)), spec);
    for (const r of raw) for (const s of r.segs) s.slot = slotOf(cats, s.category);
    const all = raw.flatMap((r) => r.segs);
    const lo = all.length ? Math.floor(Math.min(...all.map((s) => s.start)) / 60) * 60 : 0;
    const hi = all.length ? Math.ceil(Math.max(...all.map((s) => s.end)) / 60) * 60 : 1440;
    const tick = (m) => {
      const real = axis === 'night' ? (m + cutoff) % 1440 : m % 1440;
      return `${String(Math.floor(real / 60)).padStart(2, '0')}:${String(real % 60).padStart(2, '0')}`;
    };
    const ticks = [];
    const step = hi - lo > 12 * 60 ? 180 : hi - lo > 6 * 60 ? 120 : 60;
    for (let m = lo; m <= hi; m += step) ticks.push({ at: m, label: tick(m) });
    return {
      rows: raw, categories: cats, domain: [lo, Math.max(hi, lo + 60)], ticks, axis,
      table: { columns: [labelField, 'start', 'end', 'category'], rows: raw.flatMap((r) => r.segs.map((s) => [r.label, s.from, s.to, cats.find((c) => c.key === s.category)?.label ?? s.category])) },
    };
  },

  calendar(spec, rows, env) {
    const data = applyWhere(checkRows(rows), spec.where);
    const dateField = spec.date || 'date';
    if (spec.value && spec.category) fail('use either "value" or "category", not both');
    const mode = spec.category ? 'category' : spec.value ? 'value' : 'presence';
    if (data.length) {
      fieldIn(data, dateField, '"date"');
      if (spec.value) fieldIn(data, spec.value, '"value"');
      if (spec.category) fieldIn(data, spec.category, '"category"');
    }
    const byDate = new Map();
    data.forEach((r, i) => {
      const d = localDate(r[dateField], env.timeZone, `row ${i + 1}`);
      byDate.set(d, mode === 'value' ? toNumber(r[spec.value], `row ${i + 1}`) : mode === 'category' ? r[spec.category] : true);
    });
    const cats = mode === 'category' ? categoryList([...byDate.values()], spec) : [];
    const view = spec.view || 'month';
    // Default month/year: in a daily entry ("anchor": "entry") the entry's, otherwise the latest in the data.
    const latest = spec.anchor === 'entry' ? env.today : [...byDate.keys()].sort().pop() || env.today;
    let first;
    let last;
    if (view === 'month') {
      const month = spec.month || latest.slice(0, 7);
      if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(month)) fail('"month" must be YYYY-MM');
      first = `${month}-01`;
      last = addDays(first, new Date(Date.UTC(+month.slice(0, 4), +month.slice(5), 0)).getUTCDate() - 1);
    } else {
      const year = spec.year ?? +latest.slice(0, 4);
      if (!Number.isInteger(year) || year < 1000 || year > 9999) fail('"year" must be a four-digit year');
      first = `${year}-01-01`;
      last = `${year}-12-31`;
    }
    const nums = mode === 'value' ? [...byDate.values()].filter((v) => v !== null) : [];
    const max = nums.length ? Math.max(...nums) : 0;
    const min = nums.length ? Math.min(0, ...nums) : 0;
    const cells = [];
    for (let d = first; d <= last; d = addDays(d, 1)) {
      const v = byDate.has(d) ? byDate.get(d) : null;
      let level = 0;
      if (mode === 'value' && v !== null) level = max > min ? Math.max(1, Math.ceil(((v - min) / (max - min)) * 4)) : 4;
      if (mode === 'presence' && v) level = 4;
      cells.push({
        date: d, weekday: (new Date(`${d}T12:00:00Z`).getUTCDay() + 6) % 7, value: v, level,
        slot: mode === 'category' && v != null ? slotOf(cats, v) : 0, today: d === env.today,
      });
    }
    return {
      view, mode, cells, categories: cats, first, last, max,
      table: { columns: [dateField, spec.value || spec.category || 'value'], rows: [...byDate.entries()].sort().map(([d, v]) => [d, mode === 'category' ? (cats.find((c) => c.key === String(v))?.label ?? cellText(v)) : cellText(v)]) },
    };
  },

  timeline(spec, rows, env) {
    const data = applyWhere(checkRows(rows), spec.where);
    const dateField = spec.date || 'date';
    const labelField = spec.label || 'title';
    if (data.length) {
      fieldIn(data, dateField, '"date"');
      fieldIn(data, labelField, '"label"');
      if (spec.kind) fieldIn(data, spec.kind, '"kind"');
    }
    const events = data.map((r, i) => {
      const date = localDate(r[dateField], env.timeZone, `row ${i + 1}`);
      return { date, label: cellText(r[labelField]), kind: spec.kind && r[spec.kind] != null ? String(r[spec.kind]) : '', days: daysBetween(env.today, date) };
    });
    const cats = spec.kind ? categoryList(events.map((e) => e.kind), spec) : [];
    for (const e of events) e.slot = spec.kind ? slotOf(cats, e.kind) : 1;
    const upcoming = events.filter((e) => e.date >= env.today).sort((a, b) => (a.date < b.date ? -1 : a.date > b.date ? 1 : 0));
    let past = events.filter((e) => e.date < env.today).sort((a, b) => (a.date > b.date ? -1 : a.date < b.date ? 1 : 0));
    if (spec.limit !== undefined) past = past.slice(0, Math.max(0, spec.limit));
    return {
      upcoming, past, categories: cats, today: env.today,
      table: { columns: [dateField, labelField, ...(spec.kind ? [spec.kind] : [])], rows: [...events].sort((a, b) => (a.date < b.date ? -1 : 1)).map((e) => [e.date, e.label, ...(spec.kind ? [cats.find((c) => c.key === e.kind)?.label ?? e.kind] : [])]) },
    };
  },

  table(spec, rows) {
    const data = applyWhere(checkRows(rows), spec.where);
    if (spec.columns && data.length) for (const c of spec.columns) fieldIn(data, c, 'column');
    const t = dataTable(spec.limit !== undefined ? data.slice(0, Math.max(0, spec.limit)) : data, spec.columns);
    return { ...t, table: null };
  },
};

function seriesModel(spec, rows) {
  const data = applyWhere(checkRows(rows), spec.where);
  if (!spec.x) fail(`${spec.type} needs "x" (the category or date field)`);
  if (!spec.y) fail(`${spec.type} needs "y" (a numeric field, or a list of them)`);
  const ys = [].concat(spec.y);
  if (ys.length > LIMITS.series) fail(`too many series (${ys.length}, limit ${LIMITS.series})`);
  if (data.length) {
    fieldIn(data, spec.x, '"x"');
    for (const y of ys) fieldIn(data, y, '"y"');
  }
  const xsRaw = data.map((r) => r[spec.x]);
  const isDate = xsRaw.length > 0 && xsRaw.every((v) => typeof v === 'string' && validDate(v));
  let xs;
  const index = new Map();
  if (isDate) {
    const sorted = [...xsRaw].sort();
    const span = daysBetween(sorted[0], sorted[sorted.length - 1]) + 1;
    if (span > LIMITS.days) fail(`date axis is too long (${span} days, limit ${LIMITS.days}); filter the data or use a calendar`);
    xs = [];
    for (let d = sorted[0]; d <= sorted[sorted.length - 1]; d = addDays(d, 1)) {
      index.set(d, xs.length);
      xs.push(d);
    }
  } else {
    xs = [];
    for (const v of xsRaw) {
      const k = cellText(v);
      if (!index.has(k)) {
        index.set(k, xs.length);
        xs.push(k);
      }
    }
  }
  const series = ys.map((y, si) => {
    const values = xs.map(() => null); // days without data stay gaps
    data.forEach((r, i) => { values[index.get(isDate ? r[spec.x] : cellText(r[spec.x]))] = toNumber(r[y], `row ${i + 1}, "${y}"`); });
    return { key: y, label: spec.labels && Object.hasOwn(spec.labels, y) ? String(spec.labels[y]) : y, values, slot: si + 1 };
  });
  const all = series.flatMap((s) => s.values).filter((v) => v !== null);
  const min = Math.min(0, ...all);
  const max = Math.max(0, ...all);
  return {
    xs, isDate, series, min, max: max === min ? min + 1 : max,
    table: { columns: [spec.x, ...series.map((s) => s.label)], rows: xs.map((x, i) => [x, ...series.map((s) => cellText(s.values[i]))]) },
  };
}

async function galleryModel(spec, filePath, io) {
  if (spec.images === undefined) fail('gallery needs "images": a pattern like "memes/out/*.png" or a list of image paths');
  const files = io.list().filter((e) => e.kind === 'file');
  let picked;
  if (typeof spec.images === 'string') {
    const pattern = resolveVaultPath(filePath, spec.images, 'images');
    picked = files.filter((e) => matchGlob(pattern, e.path));
  } else {
    picked = spec.images.map((ref, i) => {
      if (typeof ref !== 'string') fail(`images[${i}] must be a path`);
      const p = resolveVaultPath(filePath, ref, 'image');
      const e = files.find((f) => f.path === p);
      if (!e) fail(`image "${p}" not found`);
      return e;
    });
  }
  for (const e of picked) if (!safeImageType(e.path, e.mime)) fail(`"${e.path}" is not an image the web app can show (jpg, png, gif, webp, avif, bmp)`);
  picked.sort((a, b) => String(b.updated || '').localeCompare(String(a.updated || '')) || (a.path < b.path ? -1 : 1));
  if (picked.length > LIMITS.images) fail(`too many images (${picked.length}, limit ${LIMITS.images}); narrow the pattern or set "limit"`);
  if (spec.limit !== undefined) picked = picked.slice(0, Math.max(0, spec.limit));
  let captions = {};
  if (spec.captions) {
    const p = resolveVaultPath(filePath, spec.captions, 'captions');
    let json;
    try {
      json = JSON.parse(await readSource(io, p, 'json'));
    } catch (e) {
      if (e instanceof BlockError) throw e;
      fail(`captions "${p}" is not valid JSON: ${e.message}`);
    }
    if (typeOf(json) !== 'object') fail(`captions "${p}" must be an object keyed by file name`);
    captions = json;
  }
  const images = picked.map((e) => ({ path: e.path, rev: e.rev, mime: e.mime, name: basename(e.path), caption: typeof captions[basename(e.path)] === 'string' ? captions[basename(e.path)] : '' }));
  return { images, table: { columns: ['file', 'caption'], rows: images.map((i) => [i.path, i.caption]) } };
}

/** Parse, load and check one block. Returns the model the view draws. */
export async function evaluateBlock(text, filePath, io) {
  const spec = parseSpec(text);
  const timeZone = io.timeZone || 'UTC';
  let anchor;
  if (spec.anchor === 'entry') {
    const dailyPath = io.dailyPath || DEFAULT_DAILY_PATH;
    anchor = entryDate(filePath, dailyPath);
    if (!anchor) fail(`"anchor": "entry" only works in a daily entry (a file matching dailyPath "${dailyPath}"); "${filePath}" is not one`);
  } else anchor = todayIn(timeZone, io.now || new Date());
  // env.today is the anchor date: today, or the date of the daily entry.
  const env = { timeZone, today: anchor };
  let model;
  if (spec.type === 'gallery') model = await galleryModel(spec, filePath, io);
  else {
    let rows = await loadRows(spec, filePath, io);
    if (rows !== null && rows.length > LIMITS.rows) fail(`too many rows (${rows.length}, limit ${LIMITS.rows})`);
    if (spec.window) {
      if (rows === null) fail('"window" needs "data" or "source"');
      rows = applyWindow(checkRows(rows), spec.window, env);
    }
    model = BUILD[spec.type](spec, rows, env);
  }
  return { type: spec.type, title: spec.title, caption: spec.caption || '', today: env.today, ...model };
}

/** Every problem in a markdown file's blocks: [{line, message}]. */
export async function checkMarkdown(markdown, filePath, io) {
  const problems = [];
  const blocks = findBlocks(markdown);
  for (const b of blocks) {
    try {
      await evaluateBlock(b.text, filePath, io);
    } catch (e) {
      if (!(e instanceof BlockError)) throw e;
      problems.push({ line: b.line, message: e.message });
    }
  }
  return { blocks: blocks.length, problems };
}
