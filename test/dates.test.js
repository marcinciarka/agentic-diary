import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import { dayInfo } from '../src/dates.js';

const cfg = (o = {}) => ({ timezone: 'UTC', locale: 'en-GB', dailyPath: 'journal/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md', ...o });

describe('dayInfo', () => {
  test('explicit YYYY-MM-DD date', () => {
    const d = dayInfo(cfg(), '2026-03-09');
    assert.equal(d.date, '2026-03-09');
    assert.equal(d.path, 'journal/2026/03/2026-03-09.md');
    assert.equal(d.time, null);
    assert.match(d.heading, /^Monday,? 9 March 2026$/);
    assert.equal(d.timeZone, 'UTC');
  });

  test('weekday is independent of the time zone for explicit dates', () => {
    for (const tz of ['UTC', 'Pacific/Kiritimati', 'Pacific/Pago_Pago', 'Asia/Tokyo']) {
      assert.match(dayInfo(cfg({ timezone: tz }), '2026-03-09').heading, /^Monday,? 9 March 2026$/, tz);
    }
  });

  test('a Date near midnight UTC lands on different days in different zones', () => {
    const when = new Date('2026-06-15T23:30:00Z');
    const utc = dayInfo(cfg({ timezone: 'UTC' }), when);
    assert.equal(utc.date, '2026-06-15');
    assert.equal(utc.time, '23:30');
    const tokyo = dayInfo(cfg({ timezone: 'Asia/Tokyo' }), when);
    assert.equal(tokyo.date, '2026-06-16');
    assert.equal(tokyo.time, '08:30');
    assert.equal(tokyo.path, 'journal/2026/06/2026-06-16.md');
    const la = dayInfo(cfg({ timezone: 'America/Los_Angeles' }), when);
    assert.equal(la.date, '2026-06-15');
    assert.equal(la.time, '16:30');
  });

  test('crossing a year and month boundary', () => {
    const d = dayInfo(cfg({ timezone: 'Asia/Tokyo' }), new Date('2026-12-31T20:00:00Z'));
    assert.equal(d.date, '2027-01-01');
    assert.equal(d.path, 'journal/2027/01/2027-01-01.md');
    assert.equal(dayInfo(cfg({ timezone: 'Pacific/Auckland' }), new Date('2026-01-31T12:30:00Z')).date, '2026-02-01');
  });

  test('midnight is 00:00 (h23 cycle, not 24:00)', () => {
    const d = dayInfo(cfg(), new Date('2026-06-15T00:00:00Z'));
    assert.equal(d.time, '00:00');
    assert.equal(d.date, '2026-06-15');
  });

  test('DST: Europe/Warsaw summer vs winter offsets', () => {
    assert.equal(dayInfo(cfg({ timezone: 'Europe/Warsaw' }), new Date('2026-07-01T10:00:00Z')).time, '12:00');
    assert.equal(dayInfo(cfg({ timezone: 'Europe/Warsaw' }), new Date('2026-01-01T10:00:00Z')).time, '11:00');
  });

  test('invalid time zone falls back to UTC', () => {
    const d = dayInfo(cfg({ timezone: 'Not/AZone' }), new Date('2026-06-15T23:30:00Z'));
    assert.equal(d.timeZone, 'UTC');
    assert.equal(d.date, '2026-06-15');
    assert.equal(d.time, '23:30');
    assert.equal(dayInfo({ timezone: '' }, new Date('2026-06-15T23:30:00Z')).timeZone, 'UTC');
    assert.equal(dayInfo({}, new Date('2026-06-15T23:30:00Z')).timeZone, 'UTC');
  });

  test('defaults: no config fields', () => {
    const d = dayInfo({}, '2026-02-03');
    assert.equal(d.path, 'journal/2026/02/2026-02-03.md');
    assert.match(d.heading, /^Tuesday,? 3 February 2026$/);
  });

  test('custom dailyPath templates', () => {
    assert.equal(dayInfo(cfg({ dailyPath: 'diary/{YYYY}-{MM}-{DD}.md' }), '2026-03-09').path, 'diary/2026-03-09.md');
    assert.equal(dayInfo(cfg({ dailyPath: '{YYYY}/{MM}/{DD}.txt' }), '2026-03-09').path, '2026/03/09.txt');
    assert.equal(dayInfo(cfg({ dailyPath: '{DD}.{MM}.{YYYY}/{DD}-{DD}.md' }), '2026-03-09').path, '09.03.2026/09-09.md');
    assert.equal(dayInfo(cfg({ dailyPath: 'static.md' }), '2026-03-09').path, 'static.md');
  });

  test('locale affects the heading; bad locale falls back to ISO date', () => {
    assert.equal(dayInfo(cfg({ locale: 'en-US' }), '2026-03-09').heading, 'Monday, March 9, 2026');
    assert.equal(dayInfo(cfg({ locale: 'de-DE' }), '2026-03-09').heading, 'Montag, 9. März 2026');
    assert.equal(dayInfo(cfg({ locale: 'not a locale!!' }), '2026-03-09').heading, '2026-03-09');
  });

  test('"yesterday" is about 24 h before now', () => {
    const today = dayInfo(cfg());
    const y = dayInfo(cfg(), 'yesterday');
    const diff = Date.parse(today.date) - Date.parse(y.date);
    assert.equal(diff, 864e5);
  });

  test('a Date object with default argument gives "now" with HH:MM', () => {
    const d = dayInfo(cfg());
    assert.match(d.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(d.time, /^\d{2}:\d{2}$/);
  });

  test('impossible dates are rejected with RangeError', () => {
    for (const d of ['2026-13-45', '2026-02-30', '2027-02-29', '2026-00-10', '2026-04-31', '2026-01-00', '0000-00-00', '2026-11-31']) {
      assert.throws(() => dayInfo(cfg(), d), RangeError, d);
      assert.throws(() => dayInfo(cfg(), d), /Invalid date/, d);
    }
  });

  test('strings other than YYYY-MM-DD / today / yesterday are rejected with RangeError', () => {
    for (const d of ['2026-1-5', '2026-01-5', '26-01-05', '20260105', '2026/01/05', '05-01-2026', 'tomorrow', 'Today', 'YESTERDAY', ' today', 'today ', '',
      'now', 'next friday', '2026-01-05T10:00:00Z', '2026-01-05 ', '+002026-01-05', 'NaN', 'constructor']) {
      assert.throws(() => dayInfo(cfg(), d), RangeError, JSON.stringify(d));
      assert.throws(() => dayInfo(cfg(), d), /use YYYY-MM-DD/, JSON.stringify(d));
    }
  });

  test('"today" and "yesterday" are accepted', () => {
    const t = dayInfo(cfg(), 'today');
    assert.match(t.date, /^\d{4}-\d{2}-\d{2}$/);
    assert.match(t.time, /^\d{2}:\d{2}$/);
    assert.equal(Date.parse(t.date) - Date.parse(dayInfo(cfg(), 'yesterday').date), 864e5);
  });

  test('Date objects are still accepted and not subject to the string rules', () => {
    assert.equal(dayInfo(cfg(), new Date('2026-06-15T10:00:00Z')).date, '2026-06-15');
  });

  test('leap day', () => {
    assert.match(dayInfo(cfg(), '2028-02-29').heading, /^Tuesday,? 29 February 2028$/);
  });
});
