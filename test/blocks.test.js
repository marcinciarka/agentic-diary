import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import {
  findBlocks, parseSpec, resolveVaultPath, parseCsv, pickPath, evaluateBlock, checkMarkdown, BlockError,
  localDate, daysBetween, todayIn, timeMinutes, axisMinutes, entryDate, LIMITS,
} from '../web/blocks.js';

/** An in-memory vault for evaluateBlock. */
function fakeIo(files = {}, { timeZone = 'UTC', now = new Date('2026-11-28T12:00:00Z'), dailyPath } = {}) {
  const entries = Object.entries(files).map(([path, v]) => ({
    path, kind: 'file', size: typeof v === 'string' ? Buffer.byteLength(v) : v.size,
    mime: path.endsWith('.png') ? 'image/png' : path.endsWith('.svg') ? 'image/svg+xml' : 'text/plain',
    updated: typeof v === 'object' ? v.updated : '2026-01-01T00:00:00Z', rev: 'r',
  }));
  return {
    timeZone, now, dailyPath,
    stat: (p) => entries.find((e) => e.path === p) || null,
    list: () => entries,
    readText: async (p) => {
      const v = files[p];
      if (v === undefined) throw new Error('missing');
      return typeof v === 'string' ? v : '';
    },
  };
}

const ev = (spec, io = fakeIo(), file = 'dash/index.md') => evaluateBlock(JSON.stringify(spec), file, io);
const rejects = (spec, re, io, file) => assert.rejects(ev(spec, io, file), (e) => e instanceof BlockError && re.test(e.message));

describe('blocks: finding and parsing', () => {
  test('findBlocks returns the JSON and the line of each ```diary fence, like the renderer', () => {
    const md = '# T\n\n```diary\n{"a":1}\n```\n\n```js\n```diary inside js\n```\n\n~~~diary extra words\n{"b":2}\n~~~\n```Diary\nx\n```\n';
    assert.deepEqual(findBlocks(md), [{ line: 3, text: '{"a":1}' }, { line: 11, text: '{"b":2}' }, { line: 14, text: 'x' }]);
    assert.deepEqual(findBlocks('```diary\n{"unclosed":true}'), [{ line: 1, text: '{"unclosed":true}' }]);
  });

  test('parseSpec reports JSON, type, title, field and shape errors', () => {
    const bad = [
      ['{nope', /invalid JSON/],
      ['[1]', /JSON object/],
      ['{"title":"x"}', /missing "type"/],
      ['{"type":"pie","title":"x"}', /unknown type "pie"/],
      ['{"type":"stat","value":1}', /missing "title"/],
      ['{"type":"stat","title":"x","value":1,"colour":"red"}', /unknown field "colour"/],
      ['{"type":"bar","title":"x","data":"no"}', /"data" must be array/],
      ['{"type":"ranges","title":"x","data":[],"axis":"moon"}', /"axis" must be one of: day, night/],
      ['{"type":"bar","title":"x","data":[],"source":"a.json"}', /either "data" or "source"/],
      ['{"type":"bar","title":"x"}', /needs "data"/],
      ['{"type":"bar","title":"x","data":[],"path":"a"}', /"path" only applies/],
      ['{"type":"bar","title":"x","data":[],"y":[]}', /"y" must be/],
      ['{"type":"bar","title":"x","data":[],"labels":{"a":{}}}', /"labels" values/],
    ];
    for (const [text, re] of bad) assert.throws(() => parseSpec(text), (e) => e instanceof BlockError && re.test(e.message), text);
    assert.throws(() => parseSpec(' '.repeat(LIMITS.blockChars + 1)), /too long/);
    assert.equal(parseSpec('{"type":"stat","title":"ok","value":3}').value, 3);
  });

  test('vault paths: relative, absolute, and no way out of the vault', () => {
    assert.equal(resolveVaultPath('dash/index.md', 'data.json'), 'dash/data.json');
    assert.equal(resolveVaultPath('dash/index.md', '../data/x.json'), 'data/x.json');
    assert.equal(resolveVaultPath('dash/index.md', '/data/x.json'), 'data/x.json');
    for (const ref of ['../../x.json', '/../x.json', 'https://evil.example/x.json', 'file:///etc/passwd', 'a\\..\\..\\x.json', 'x.json?y', '/', '..']) {
      assert.throws(() => resolveVaultPath('dash/index.md', ref), BlockError, ref);
    }
  });

  test('vault paths: the .diary settings folder is off limits', () => {
    assert.throws(() => resolveVaultPath('notes/a.md', '../.diary/config.json'), /settings/);
    assert.throws(() => resolveVaultPath('a.md', '/.diary/labels.json'), /settings/);
    assert.throws(() => resolveVaultPath('a.md', '.diary/x.csv', 'images'), /settings/);
    assert.equal(resolveVaultPath('a.md', 'data/x.csv'), 'data/x.csv');
  });

  test('CSV: header row, quotes, escaped quotes, CRLF, BOM, newlines in quotes', () => {
    assert.deepEqual(parseCsv('﻿date,note\r\n2026-11-01,"a, ""b"""\r\n2026-11-02,"two\nlines"\n'), [
      { date: '2026-11-01', note: 'a, "b"' }, { date: '2026-11-02', note: 'two\nlines' },
    ]);
    assert.deepEqual(parseCsv(''), []);
    assert.throws(() => parseCsv('a\n"open'), /unclosed quote/);
  });

  test('pickPath walks dotted paths and needs an array', () => {
    assert.deepEqual(pickPath({ a: { b: [1] } }, 'a.b'), [1]);
    assert.deepEqual(pickPath([1, 2]), [1, 2]);
    assert.throws(() => pickPath({ a: {} }, 'a.c'), /not found/);
    assert.throws(() => pickPath({ a: 1 }, 'a'), /not an array/);
    assert.throws(() => pickPath({ a: [] }), /set "path"/);
    assert.throws(() => pickPath({}, '__proto__'), /not found/);
  });
});

describe('blocks: dates and times', () => {
  test('today and local dates follow the diary time zone', () => {
    const now = new Date('2026-11-28T23:30:00Z');
    assert.equal(todayIn('UTC', now), '2026-11-28');
    assert.equal(todayIn('Europe/Warsaw', now), '2026-11-29');
    assert.equal(todayIn('America/Los_Angeles', now), '2026-11-28');
    assert.equal(todayIn('Not/AZone', now), '2026-11-28', 'bad zone falls back to UTC');
    assert.equal(localDate('2026-11-28T23:30:00Z', 'Europe/Warsaw'), '2026-11-29', 'Z datetimes convert');
    assert.equal(localDate('2026-11-28T23:30:00+01:00', 'UTC'), '2026-11-28');
    assert.equal(localDate('2026-11-28T23:30', 'Pacific/Kiritimati'), '2026-11-28', 'no offset = wall time');
    assert.throws(() => localDate('2026-02-30', 'UTC'), /not a date/);
    assert.throws(() => localDate(20261128, 'UTC'), /not a date/);
  });

  test('daysBetween counts calendar days across DST changes', () => {
    assert.equal(daysBetween('2026-03-28', '2026-03-30'), 2); // EU spring forward on the 29th
    assert.equal(daysBetween('2026-10-24', '2026-10-26'), 2); // EU fall back on the 25th
    assert.equal(daysBetween('2026-03-07', '2026-03-09'), 2); // US spring forward on the 8th
    assert.equal(daysBetween('2026-12-31', '2027-01-01'), 1);
    assert.equal(daysBetween('2026-11-28', '2026-11-20'), -8);
  });

  test('times and the night axis', () => {
    assert.equal(timeMinutes('07:05', 'UTC'), 425);
    assert.equal(timeMinutes('2026-11-28T23:10', 'UTC'), 1390);
    assert.equal(timeMinutes('2026-11-28T22:10:00Z', 'Europe/Warsaw'), 1390);
    assert.throws(() => timeMinutes('24:00', 'UTC'), /not a time/);
    assert.throws(() => timeMinutes('7pm', 'UTC'), /not a time/);
    assert.equal(axisMinutes(18 * 60, 'night'), 0);
    assert.equal(axisMinutes(23 * 60, 'night'), 300);
    assert.equal(axisMinutes(0, 'night'), 360);
    assert.equal(axisMinutes(7 * 60, 'night'), 780);
    assert.equal(axisMinutes(17 * 60 + 59, 'night'), 1439);
    assert.equal(axisMinutes(21 * 60, 'night', 20 * 60), 60);
    assert.equal(axisMinutes(7 * 60, 'day'), 420);
  });
});

describe('blocks: components', () => {
  const days = [
    { date: '2026-11-20', count: 2, status: 'done' },
    { date: '2026-11-22', count: '1', status: 'partial' },
    { date: '2026-11-23', count: 0, status: 'missed' },
  ];
  const io = fakeIo({ 'data/habit.json': JSON.stringify({ log: { days } }), 'data/h.csv': 'date,count\n2026-11-01,3\n2026-11-03,\n' });

  test('stat: value, count, sum, last, daysSince/daysUntil with where', async () => {
    assert.equal((await ev({ type: 'stat', title: 't', value: 42 })).value, 42);
    const src = { source: '/data/habit.json', path: 'log.days' };
    assert.equal((await ev({ type: 'stat', title: 't', ...src, aggregate: 'count' }, io)).value, 3);
    assert.equal((await ev({ type: 'stat', title: 't', ...src, aggregate: 'sum', field: 'count' }, io)).value, 3);
    assert.equal((await ev({ type: 'stat', title: 't', ...src, aggregate: 'last', field: 'status' }, io)).value, 'missed');
    assert.equal((await ev({ type: 'stat', title: 't', ...src, aggregate: 'daysSince', field: 'date' }, io)).value, 5);
    assert.equal((await ev({ type: 'stat', title: 't', ...src, aggregate: 'daysSince', field: 'date', where: { status: 'done' } }, io)).value, 8);
    assert.equal((await ev({ type: 'stat', title: 't', aggregate: 'daysUntil', value: '2026-12-24' }, io)).value, 26);
    assert.equal((await ev({ type: 'stat', title: 't', aggregate: 'daysSince', value: '2026-12-24' }, io)).value, null);
    await rejects({ type: 'stat', title: 't', ...src, aggregate: 'sum' }, /needs "field"/, io);
    await rejects({ type: 'stat', title: 't', ...src, aggregate: 'sum', field: 'nope' }, /"field": field "nope" not found in the data \(fields: date, count, status\)/, io);
    await rejects({ type: 'stat', title: 't' }, /needs "value" or "aggregate"/);
  });

  test('stat daysSince uses the diary time zone, also across DST', async () => {
    // 2026-03-29 22:30Z is already 2026-03-30 in Warsaw (after the spring DST change).
    const now = new Date('2026-03-29T22:30:00Z');
    const spec = { type: 'stat', title: 't', aggregate: 'daysSince', value: '2026-03-28T23:30:00Z' }; // = 03-29 00:30 in Warsaw
    assert.equal((await ev(spec, fakeIo({}, { timeZone: 'Europe/Warsaw', now }))).value, 1);
    assert.equal((await ev(spec, fakeIo({}, { timeZone: 'UTC', now }))).value, 1);
    assert.equal((await ev(spec, fakeIo({}, { timeZone: 'America/New_York', now }))).value, 1); // 03-28 19:30 → 03-29 18:30
    const late = { ...spec, value: '2026-03-29T22:10:00Z' }; // 03-30 00:10 in Warsaw, 07:10 in Tokyo
    assert.equal((await ev(late, fakeIo({}, { timeZone: 'Europe/Warsaw', now }))).value, 0, 'same local day');
    assert.equal((await ev(late, fakeIo({}, { timeZone: 'Asia/Tokyo', now }))).value, 0);
  });

  test('progress: value of total, dots coloured by a field in category order', async () => {
    const m = await ev({ type: 'progress', title: 't', source: '/data/habit.json', path: 'log.days', total: 25, dots: 'status', categories: ['done', 'partial', 'missed'], labels: { done: 'Done' } }, io);
    assert.equal(m.value, 3);
    assert.equal(m.total, 25);
    assert.deepEqual(m.dots.map((d) => d.slot), [1, 2, 3]);
    assert.deepEqual(m.categories.map((c) => c.label), ['Done', 'partial', 'missed']);
    assert.equal((await ev({ type: 'progress', title: 't', value: 11, total: 25 })).value, 11);
    await rejects({ type: 'progress', title: 't', value: 1 }, /"total"/);
    await rejects({ type: 'progress', title: 't', value: 1, total: 2, dots: 's' }, /"dots" needs/);
    await rejects({ type: 'progress', title: 't', data: [1, 2].map((i) => ({ s: `c${i}` })).concat([...'abcdefgh'].map((s) => ({ s }))), total: 9, dots: 's' }, /too many categories/);
  });

  test('bar/line: date axis keeps gaps as null, numbers from strings, several series', async () => {
    const m = await ev({ type: 'bar', title: 't', source: '/data/habit.json', path: 'log.days', x: 'date', y: 'count' }, io);
    assert.equal(m.isDate, true);
    assert.deepEqual(m.xs, ['2026-11-20', '2026-11-21', '2026-11-22', '2026-11-23']);
    assert.deepEqual(m.series[0].values, [2, null, 1, 0]);
    const l = await ev({ type: 'line', title: 't', data: [{ k: 'a', p: 1, q: 2 }, { k: 'b', p: -3, q: null }], x: 'k', y: ['p', 'q'], labels: { p: 'P' } });
    assert.equal(l.isDate, false);
    assert.deepEqual(l.series.map((s) => [s.label, s.slot, s.values]), [['P', 1, [1, -3]], ['q', 2, [2, null]]]);
    assert.equal(l.min, -3);
    const csv = await ev({ type: 'bar', title: 't', source: '../data/h.csv', x: 'date', y: 'count' }, io);
    assert.deepEqual(csv.series[0].values, [3, null, null]);
    await rejects({ type: 'bar', title: 't', data: [{ x: 'a', y: 'lots' }], x: 'x', y: 'y' }, /row 1, "y": "lots" is not a number/);
    await rejects({ type: 'bar', title: 't', data: [{ x: '2020-01-01', y: 1 }, { x: '2026-01-01', y: 1 }], x: 'x', y: 'y' }, /date axis is too long/);
    await rejects({ type: 'bar', title: 't', data: [{ x: 'a', y: 1 }], y: 'y' }, /needs "x"/);
  });

  test('ranges: night axis crosses midnight, categories, and bad segments', async () => {
    const data = [{ night: 'Mon', phases: [['22:30', '01:00', 'deep'], ['01:00', '06:30', 'light']] }];
    const m = await ev({ type: 'ranges', title: 't', data, label: 'night', segments: 'phases', axis: 'night', labels: { deep: 'Deep' } });
    assert.deepEqual(m.rows[0].segs.map((s) => [s.start, s.end, s.slot]), [[270, 420, 1], [420, 750, 2]]);
    assert.deepEqual(m.domain, [240, 780]);
    assert.equal(m.ticks[0].label, '22:00');
    assert.equal(m.categories[0].label, 'Deep');
    const custom = await ev({ type: 'ranges', title: 't', data: [{ label: 'x', segments: [['21:00', '23:00', 'a']] }], axis: 'night', cutoff: '20:00' });
    assert.deepEqual([custom.rows[0].segs[0].start, custom.rows[0].segs[0].end], [60, 180]);
    const day = await ev({ type: 'ranges', title: 't', data: [{ label: 'shift', segments: [['09:00', '17:30', 'work'], ['23:00', '00:00', 'x']] }] });
    assert.deepEqual(day.rows[0].segs.map((s) => [s.start, s.end]), [[540, 1050], [1380, 1440]]);
    await rejects({ type: 'ranges', title: 't', data: [{ label: 'x', segments: [['23:00', '07:00', 'sleep']] }] }, /crosses midnight\? use "axis": "night"/);
    await rejects({ type: 'ranges', title: 't', data: [{ label: 'x', segments: [['17:00', '19:00']] }], axis: 'night' }, /crosses the 18:00 cutoff/);
    await rejects({ type: 'ranges', title: 't', data: [{ label: 'x', segments: [['7pm', '8pm']] }] }, /row 1, segment 1: "7pm" is not a time/);
    await rejects({ type: 'ranges', title: 't', data: [{ label: 'x', segments: 'no' }] }, /must be a list of \[start, end, category\]/);
  });

  test('calendar: month grid and year heatmap', async () => {
    const m = await ev({ type: 'calendar', title: 't', data: days, category: 'status' }, io);
    assert.equal(m.view, 'month');
    assert.equal(m.cells.length, 30);
    assert.equal(m.cells[0].weekday, 6, '2026-11-01 is a Sunday');
    assert.equal(m.cells.find((c) => c.date === '2026-11-22').slot, 2);
    assert.equal(m.cells.find((c) => c.date === '2026-11-28').today, true);
    const feb = await ev({ type: 'calendar', title: 't', data: [], month: '2028-02' }, io);
    assert.equal(feb.cells.length, 29, 'leap February');
    const dec = await ev({ type: 'calendar', title: 't', data: [], month: '2026-12' }, io);
    assert.equal(dec.last, '2026-12-31');
    const y = await ev({ type: 'calendar', title: 't', data: days, value: 'count', view: 'year' }, io);
    assert.equal(y.cells.length, 365);
    assert.deepEqual(['2026-11-20', '2026-11-22', '2026-11-23', '2026-11-24'].map((d) => y.cells.find((c) => c.date === d).level), [4, 2, 1, 0], 'a recorded 0 differs from no data');
    await rejects({ type: 'calendar', title: 't', data: [], month: '2026-13' }, /"month" must be YYYY-MM/);
    await rejects({ type: 'calendar', title: 't', data: days, value: 'count', category: 'status' }, /either "value" or "category"/);
  });

  test('timeline: upcoming and past split by today in the diary time zone', async () => {
    const data = [{ date: '2026-11-29', title: 'Tomorrow?', kind: 'a' }, { date: '2026-11-28', title: 'Today', kind: 'b' }, { date: '2026-11-01', title: 'Past', kind: 'a' }, { date: '2026-10-01', title: 'Older' }];
    const utc = await ev({ type: 'timeline', title: 't', data, kind: 'kind', limit: 1 }, fakeIo({}, { now: new Date('2026-11-28T23:30:00Z') }));
    assert.deepEqual(utc.upcoming.map((e) => [e.label, e.days]), [['Today', 0], ['Tomorrow?', 1]]);
    assert.deepEqual(utc.past.map((e) => e.label), ['Past'], 'newest past first, limited');
    const waw = await ev({ type: 'timeline', title: 't', data, kind: 'kind' }, fakeIo({}, { timeZone: 'Europe/Warsaw', now: new Date('2026-11-28T23:30:00Z') }));
    assert.deepEqual(waw.upcoming.map((e) => e.label), ['Tomorrow?'], 'already the 29th in Warsaw');
    assert.equal(waw.past[0].label, 'Today');
    await rejects({ type: 'timeline', title: 't', data: [{ when: '2026-01-01', title: 'x' }] }, /"date": field "date" not found/);
  });

  test('gallery: glob relative to the file, newest first, captions, only safe images inside the vault', async () => {
    const gio = fakeIo({
      'memes/out/a.png': { size: 10, updated: '2026-11-01T00:00:00Z' },
      'memes/out/b.png': { size: 10, updated: '2026-11-05T00:00:00Z' },
      'memes/out/sub/c.png': { size: 10, updated: '2026-11-09T00:00:00Z' },
      'memes/out/x.svg': { size: 10, updated: '2026-11-09T00:00:00Z' },
      'memes/captions.json': '{"a.png": "first", "b.png": 3}',
    });
    const m = await ev({ type: 'gallery', title: 't', images: 'out/*.png', captions: 'captions.json' }, gio, 'memes/index.md');
    assert.deepEqual(m.images.map((i) => [i.path, i.caption]), [['memes/out/b.png', ''], ['memes/out/a.png', 'first']]);
    const list = await ev({ type: 'gallery', title: 't', images: ['/memes/out/a.png'] }, gio, 'x.md');
    assert.equal(list.images.length, 1);
    assert.equal((await ev({ type: 'gallery', title: 't', images: 'nothing/*.png' }, gio)).images.length, 0);
    await rejects({ type: 'gallery', title: 't', images: 'out/*' }, /not an image the web app can show/, gio, 'memes/index.md');
    await rejects({ type: 'gallery', title: 't', images: '../../*.png' }, /leaves the diary/, gio, 'memes/index.md');
    await rejects({ type: 'gallery', title: 't', images: ['nope.png'] }, /not found/, gio);
    await rejects({ type: 'gallery', title: 't', images: 'out/*.png', captions: 'out/a.png' }, /must be a \.json file/, gio, 'memes/index.md');
  });

  test('table: chosen columns and limit', async () => {
    const m = await ev({ type: 'table', title: 't', data: days, columns: ['status', 'date'], limit: 2 });
    assert.deepEqual(m.columns, ['status', 'date']);
    assert.deepEqual(m.rows, [['done', '2026-11-20'], ['partial', '2026-11-22']]);
    await rejects({ type: 'table', title: 't', data: days, columns: ['nope'] }, /column: field "nope"/);
    await rejects({ type: 'table', title: 't', data: [1, 2] }, /row 1 is not an object/);
  });

  test('sources: missing, too big, wrong type, bad JSON, too many rows', async () => {
    const sio = fakeIo({ 'big.json': { size: LIMITS.sourceBytes + 1 }, 'x.txt': 'a', 'bad.json': '{', 'many.json': JSON.stringify(Array.from({ length: LIMITS.rows + 1 }, () => ({ a: 1 }))) });
    await rejects({ type: 'table', title: 't', source: '/none.json' }, /source "none.json" not found/, sio);
    await rejects({ type: 'table', title: 't', source: '/big.json' }, /too big/, sio);
    await rejects({ type: 'table', title: 't', source: '/x.txt' }, /must be a \.json or \.csv file/, sio);
    await rejects({ type: 'table', title: 't', source: '/bad.json' }, /not valid JSON/, sio);
    await rejects({ type: 'table', title: 't', source: '/many.json' }, /too many rows/, sio);
    await rejects({ type: 'table', title: 't', source: '/../etc/passwd.json' }, /leaves the diary/, sio);
  });

  test('checkMarkdown reports each broken block with its line and keeps going', async () => {
    const md = 'x\n```diary\n{"type":"stat","title":"ok","value":1}\n```\n\n```diary\n{"type":"bar","title":"b","source":"nope.json","x":"a","y":"b"}\n```\n```diary\noops\n```\n';
    const res = await checkMarkdown(md, 'a.md', fakeIo());
    assert.equal(res.blocks, 3);
    assert.deepEqual(res.problems.map((p) => p.line), [6, 9]);
    assert.match(res.problems[0].message, /source "nope.json" not found/);
  });
});

describe('blocks: anchor and window', () => {
  const ENTRY = 'journal/2026/11/2026-11-28.md';
  const later = { now: new Date('2027-03-10T12:00:00Z') }; // "today" is far from the entry date

  test('entryDate reads the date from paths that match dailyPath', () => {
    assert.equal(entryDate(ENTRY), '2026-11-28', 'default template');
    assert.equal(entryDate(ENTRY, 'journal/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md'), '2026-11-28');
    assert.equal(entryDate('days/2026-11-28.md', 'days/{YYYY}-{MM}-{DD}.md'), '2026-11-28');
    assert.equal(entryDate('log/28.11.2026 (diary).md', 'log/{DD}.{MM}.{YYYY} (diary).md'), '2026-11-28');
    assert.equal(entryDate('journal/2026/12/2026-11-28.md'), null, 'repeated tokens must agree');
    assert.equal(entryDate('days/2026-11-28.md'), null, 'other template');
    assert.equal(entryDate('days/2026-02-29.md', 'days/{YYYY}-{MM}-{DD}.md'), null, 'not a real date');
    assert.equal(entryDate('days/2028-02-29.md', 'days/{YYYY}-{MM}-{DD}.md'), '2028-02-29');
    assert.equal(entryDate('days/2026-11-28.mdx', 'days/{YYYY}-{MM}-{DD}.md'), null);
    assert.equal(entryDate('daysX2026-11-28.md', 'days.{YYYY}-{MM}-{DD}.md'), null, '"." in the template is literal');
    assert.equal(entryDate('months/2026-11.md', 'months/{YYYY}-{MM}.md'), null, 'no {DD}: no date');
  });

  test('"anchor": "entry" uses the entry date for daysSince/daysUntil; default is today', async () => {
    const io = fakeIo({}, later);
    assert.equal((await ev({ type: 'stat', title: 't', aggregate: 'daysSince', value: '2026-11-01', anchor: 'entry' }, io, ENTRY)).value, 27);
    assert.equal((await ev({ type: 'stat', title: 't', aggregate: 'daysSince', value: '2026-11-01' }, io, ENTRY)).value, 129);
    assert.equal((await ev({ type: 'stat', title: 't', aggregate: 'daysSince', value: '2026-11-01', anchor: 'today' }, io, ENTRY)).value, 129);
    assert.equal((await ev({ type: 'stat', title: 't', aggregate: 'daysUntil', value: '2026-12-24', anchor: 'entry' }, io, ENTRY)).value, 26);
    const custom = fakeIo({}, { ...later, dailyPath: 'days/{YYYY}-{MM}-{DD}.md' });
    assert.equal((await ev({ type: 'stat', title: 't', aggregate: 'daysSince', value: '2026-11-01', anchor: 'entry' }, custom, 'days/2026-11-03.md')).value, 2);
  });

  test('"anchor": "entry" outside a daily entry is an error', async () => {
    await rejects({ type: 'stat', title: 't', value: 1, anchor: 'entry' }, /"anchor": "entry" only works in a daily entry \(a file matching dailyPath "journal\/\{YYYY\}\/\{MM\}\/\{YYYY\}-\{MM\}-\{DD\}\.md"\); "notes\/x\.md" is not one/, fakeIo(), 'notes/x.md');
    await rejects({ type: 'stat', title: 't', value: 1, anchor: 'entry' }, /only works in a daily entry/, fakeIo({}, { dailyPath: 'days/{YYYY}-{MM}-{DD}.md' }), ENTRY);
    await rejects({ type: 'stat', title: 't', value: 1, anchor: 'yesterday' }, /"anchor" must be one of: today, entry/);
  });

  test('timeline splits upcoming/past on the anchor, with "in N days" from it', async () => {
    const data = [{ date: '2026-11-27', title: 'before' }, { date: '2026-11-29', title: 'next' }, { date: '2026-11-28', title: 'same day' }, { date: '2026-12-02', title: 'later' }];
    const m = await ev({ type: 'timeline', title: 't', data, anchor: 'entry' }, fakeIo({}, later), ENTRY);
    assert.deepEqual(m.upcoming.map((e) => [e.label, e.days]), [['same day', 0], ['next', 1], ['later', 4]]);
    assert.deepEqual(m.past.map((e) => [e.label, e.days]), [['before', -1]]);
    assert.equal(m.today, '2026-11-28');
    const cal = await ev({ type: 'calendar', title: 't', data: [{ date: '2027-01-05' }], anchor: 'entry' }, fakeIo({}, later), ENTRY);
    assert.equal(cal.cells.find((c) => c.today).date, '2026-11-28', 'today highlight follows the anchor');
    const empty = await ev({ type: 'calendar', title: 't', data: [], anchor: 'entry' }, fakeIo({}, later), ENTRY);
    assert.equal(empty.first, '2026-11-01', 'default month follows the anchor');
  });

  test('window keeps rows from anchor+from to anchor+to, inclusive, either end optional', async () => {
    const data = ['2026-11-26', '2026-11-27', '2026-11-28', '2026-12-01', '2026-12-02', null].map((date, i) => ({ date, n: i }));
    const io = fakeIo({}, later);
    const rows = async (window) => (await ev({ type: 'table', title: 't', data, anchor: 'entry', window }, io, ENTRY)).rows.map((r) => r[0]);
    assert.deepEqual(await rows({ field: 'date', from: -1, to: 3 }), ['2026-11-27', '2026-11-28', '2026-12-01']);
    assert.deepEqual(await rows({ from: 0, to: 0 }), ['2026-11-28'], 'field defaults to "date"');
    assert.deepEqual(await rows({ from: 4 }), ['2026-12-02']);
    assert.deepEqual(await rows({ to: -2 }), ['2026-11-26']);
    const today = await ev({ type: 'table', title: 't', data: [{ date: '2027-03-09' }, { date: '2027-03-12' }], window: { to: 0 } }, io, ENTRY);
    assert.deepEqual(today.rows, [['2027-03-09']], 'default anchor is today');
    const csv = fakeIo({ 'e.csv': 'when,what\n2026-11-29,a\n2026-12-05,b\n' }, later);
    const tl = await ev({ type: 'timeline', title: 't', source: '/e.csv', date: 'when', label: 'what', anchor: 'entry', window: { field: 'when', from: 0, to: 3 } }, csv, ENTRY);
    assert.deepEqual(tl.upcoming.map((e) => e.label), ['a'], 'upcoming 3 days');
  });

  test('a DST change inside the window keeps whole calendar days', async () => {
    // Europe/Warsaw switches to summer time on 2026-03-29.
    const io = fakeIo({}, { timeZone: 'Europe/Warsaw', now: new Date('2026-03-27T12:00:00Z') });
    const data = [
      { at: '2026-03-27T00:30', what: 'wall time, first day' },
      { at: '2026-03-29T21:59:00Z', what: '03-29 23:59 local' },
      { at: '2026-03-30T21:30:00Z', what: '03-30 23:30 local, last day' },
      { at: '2026-03-30T22:30:00Z', what: '03-31 00:30 local, outside' },
      { at: '2026-03-26T23:30:00Z', what: '03-27 00:30 local (winter time)' },
      { at: '2026-03-26T22:30:00Z', what: '03-26 23:30 local, outside' },
    ];
    const m = await ev({ type: 'table', title: 't', data, columns: ['what'], window: { field: 'at', from: 0, to: 3 } }, io);
    assert.deepEqual(m.rows.map((r) => r[0]), ['wall time, first day', '03-29 23:59 local', '03-30 23:30 local, last day', '03-27 00:30 local (winter time)']);
  });

  test('window is validated like other fields', async () => {
    const data = [{ date: '2026-11-28' }];
    await rejects({ type: 'table', title: 't', data, window: { from: 0, until: 2 } }, /unknown field "window.until"/);
    await rejects({ type: 'table', title: 't', data, window: { from: 0.5 } }, /"window.from" must be a whole number/);
    await rejects({ type: 'table', title: 't', data, window: { to: '3' } }, /"window.to" must be a whole number/);
    await rejects({ type: 'table', title: 't', data, window: { from: 3, to: 1 } }, /must not be after/);
    await rejects({ type: 'table', title: 't', data, window: {} }, /needs "from", "to" or both/);
    await rejects({ type: 'table', title: 't', data, window: { field: 5, from: 0 } }, /"window.field" must be a field name/);
    await rejects({ type: 'table', title: 't', data, window: [1] }, /"window" must be object/);
    await rejects({ type: 'table', title: 't', data, window: { field: 'when', from: 0 } }, /"window.field": field "when" not found/);
    await rejects({ type: 'table', title: 't', data: [{ date: 'soon' }], window: { from: 0 } }, /row 1, "date": "soon" is not a date/);
    await rejects({ type: 'stat', title: 't', aggregate: 'daysSince', value: '2026-11-01', window: { from: 0 } }, /"window" needs "data" or "source"/);
    await rejects({ type: 'gallery', title: 't', images: [], window: { from: 0 } }, /a gallery has none/);
  });
});
