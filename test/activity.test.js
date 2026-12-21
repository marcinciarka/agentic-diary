import { test } from 'node:test';
import assert from 'node:assert/strict';
import { groupOf, folderInfo, validateFolders, buildDays, dayOf } from '../web/activity.js';

const cfg = {
  timezone: 'Europe/Warsaw',
  dailyPath: 'dziennik/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md',
  contextPinned: ['tematy/*.md'],
  transcriptGlob: 'transcripts/*-*-*-*.md',
  folders: {
    'tematy/**': { group: 'topics', description: 'Living topics' },
    'gitara/narzedzia/**': { group: 'tools', description: 'Guitar tools' },
    'memy/out/**': { group: 'media' },
    'archiwum/**': { group: 'hidden' },
    'gitara/**': { description: 'Guitar' },
  },
};

test('groupOf: dailyPath, contextPinned, transcripts, folders, default', () => {
  assert.equal(groupOf('dziennik/2026/12/2026-12-21.md', cfg).group, 'journal');
  assert.equal(groupOf('tematy/zdrowie.md', cfg).group, 'topics');
  assert.equal(groupOf('tematy/zdrowie.md', cfg).description, 'Living topics');
  assert.equal(groupOf('tematy/stare/x.md', cfg).group, 'topics'); // by the folders glob
  assert.equal(groupOf('transcripts/2026-12-21-abc.md', cfg).group, 'hidden');
  assert.equal(groupOf('.diary/config.json', cfg).group, 'hidden');
  assert.equal(groupOf('archiwum/a.md', cfg).group, 'hidden');
  assert.deepEqual(groupOf('gitara/narzedzia/stroik.md', cfg), { group: 'tools', description: 'Guitar tools' });
  assert.deepEqual(groupOf('gitara/nuty.md', cfg), { group: 'notes', description: 'Guitar' }); // first match wins, no group = notes
  assert.equal(groupOf('memy/out/1.png', cfg).group, 'media');
  assert.equal(groupOf('inne/x.md', cfg).group, 'notes');
  assert.equal(groupOf('inne/x.md', {}).group, 'notes');
});

test('folderInfo matches the folder itself for "folder/**"', () => {
  assert.equal(folderInfo('tematy', cfg.folders).description, 'Living topics');
  assert.equal(folderInfo('inne', cfg.folders), null);
  assert.equal(folderInfo('x', null), null);
  assert.equal(folderInfo('x', { 'x/**': { group: 'nonsense' } }).group, 'notes');
});

test('validateFolders', () => {
  assert.doesNotThrow(() => validateFolders(cfg.folders));
  assert.doesNotThrow(() => validateFolders({}));
  for (const bad of [null, [], 'x', { 'a/**': 'topics' }, { 'a/**': { group: 'other' } }, { '../x': {} },
    { 'a/**': { group: 'notes', extra: 1 } }, { 'a/**': { description: 'x'.repeat(301) } }, { ' ': {} }]) {
    assert.throws(() => validateFolders(bad), Error, JSON.stringify(bad));
  }
});

test('dayOf uses the diary time zone; deletions keep their date', () => {
  assert.equal(dayOf({ time: '2026-12-20T23:30:00.000Z' }, 'Europe/Warsaw'), '2026-12-21');
  assert.equal(dayOf({ time: '2026-12-20T23:30:00.000Z' }, 'UTC'), '2026-12-20');
  assert.equal(dayOf({ time: '2026-12-20T00:00:00.000Z', dateOnly: true }, 'America/New_York'), '2026-12-20');
});

const ev = (type, path, time, extra = {}) => ({ type, path, time, mime: path.endsWith('.md') ? 'text/markdown' : 'image/png', ...extra });

test('buildDays: newest day first, journal entry of the day first, group order', () => {
  const events = [
    ev('edited', 'notes/context.md', '2026-12-21T10:00:00.000Z'),
    ev('edited', 'tematy/plany.md', '2026-12-21T09:00:00.000Z'),
    ev('added', 'dziennik/2026/12/2026-12-21.md', '2026-12-21T08:00:00.000Z'),
    ev('edited', 'dziennik/2026/12/2026-12-20.md', '2026-12-21T07:00:00.000Z'),
    ev('edited', 'notes/context.md', '2026-12-17T10:00:00.000Z'),
    ev('added', 'transcripts/2026-12-21-a.md', '2026-12-21T11:00:00.000Z'),
  ];
  const days = buildDays(events, cfg);
  assert.deepEqual(days.map((d) => d.date), ['2026-12-21', '2026-12-17']);
  const today = days[0];
  assert.deepEqual(today.groups.map((g) => g.group), ['journal', 'notes', 'topics']);
  assert.equal(today.groups[0].rows[0].primary, true);
  assert.equal(today.groups[0].rows[0].event.path, 'dziennik/2026/12/2026-12-21.md');
  assert.equal(today.groups[0].rows[1].event.path, 'dziennik/2026/12/2026-12-20.md');
  // Edited again today, still shown on Dec 17.
  assert.equal(days[1].groups[0].rows[0].event.path, 'notes/context.md');
  // Transcripts only with the toggle.
  assert.ok(buildDays(events, cfg, { showHidden: true })[0].groups.some((g) => g.group === 'hidden'));
});

test('buildDays: one row per file per day; deleted and added win', () => {
  const days = buildDays([
    ev('deleted', 'n/a.md', '2026-12-21T00:00:00.000Z', { dateOnly: true }),
    ev('edited', 'n/a.md', '2026-12-21T10:00:00.000Z'),
    ev('edited', 'n/b.md', '2026-12-21T12:00:00.000Z'),
    ev('edited', 'n/b.md', '2026-12-21T11:00:00.000Z'),
    ev('added', 'n/b.md', '2026-12-21T09:00:00.000Z'),
  ], {}, { timeZone: 'UTC' });
  const rows = days[0].groups[0].rows.map((r) => [r.event.type, r.event.path]);
  assert.deepEqual(rows.sort(), [['added', 'n/b.md'], ['deleted', 'n/a.md']]);
});

test('buildDays: collapse many Markdown files (6+) and any 2+ other files per folder', () => {
  const t = (i) => `2026-12-21T10:${String(i).padStart(2, '0')}:00.000Z`;
  const five = Array.from({ length: 5 }, (_, i) => ev('added', `hobby/${i}.md`, t(i)));
  let rows = buildDays(five, {}, { timeZone: 'UTC' })[0].groups[0].rows;
  assert.equal(rows.length, 5);
  rows = buildDays([...five, ev('added', 'hobby/5.md', t(5))], {}, { timeZone: 'UTC' })[0].groups[0].rows;
  assert.equal(rows.length, 1);
  assert.equal(rows[0].folder, 'hobby');
  assert.equal(rows[0].events.length, 6);
  // Images: two collapse, one does not; edits and additions stay apart.
  rows = buildDays([ev('added', 'p/1.png', t(1)), ev('added', 'p/2.png', t(2)), ev('edited', 'p/3.png', t(3))], {}, { timeZone: 'UTC' })[0].groups[0].rows;
  assert.deepEqual(rows.map((r) => (r.events ? `${r.type} ${r.events.length}` : r.event.path)), ['p/3.png', 'added 2']);
  // The day's journal entry never collapses.
  const j = Array.from({ length: 6 }, (_, i) => ev('edited', `dziennik/2026/12/2026-12-1${i}.md`, t(i)));
  j.push(ev('edited', 'dziennik/2026/12/2026-12-21.md', t(9)));
  rows = buildDays(j, cfg)[0].groups[0].rows;
  assert.equal(rows[0].primary, true);
  assert.equal(rows[1].events.length, 6);
});

test('folderHue: one colour per top-level folder name, none at the top level or for settings', async () => {
  const { folderHue } = await import('../web/paths.js');
  const hue = folderHue('topics', true);
  assert.ok(Number.isInteger(hue) && hue >= 0 && hue < 360 && hue % 20 === 0);
  assert.equal(folderHue('topics/health.md'), hue);
  assert.equal(folderHue('topics/a/b/c.md'), hue);
  assert.equal(folderHue('topics/sub', true), hue);
  assert.equal(folderHue('readme.md'), null);
  assert.equal(folderHue('.diary/config.json'), null);
  assert.equal(folderHue('', true), null);
});
