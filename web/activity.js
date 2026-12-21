// Activity timeline for the home page (pure, no DOM; tested under node).
// Turns history events from /api/activity (src/history.js), newest first,
// into days -> groups -> rows, using the diary config:
//   dailyPath      -> journal
//   contextPinned  -> topics
//   transcripts, .diary/ -> hidden (shown only with the toggle)
//   folders        -> {"glob": {"group": ..., "description": ...}}, first match wins
//   anything else  -> notes

import { matchGlob, validateGlob } from './glob.js';
import { dirname, fileKind } from './paths.js';

// Display order in a day. Notes (the default) come right after the journal, without a heading.
export const GROUPS = ['journal', 'notes', 'topics', 'tools', 'media', 'hidden'];
export const COLLAPSE_MARKDOWN = 6; // Markdown changes of one kind in one folder on one day
export const COLLAPSE_OTHER = 2;    // images, data, audio: collapse from two
export const MAX_DESCRIPTION = 300;

const match = (glob, p) => {
  try { return matchGlob(glob, p); } catch { return false; }
};
const templateGlob = (tpl) => tpl.replace(/\{[A-Za-z]+\}/g, '*');

/** Throws an Error explaining what is wrong with a `folders` config value. */
export function validateFolders(val) {
  const usage = 'folders must be a JSON object of folder globs, e.g. \'{"topics/**": {"group": "topics", "description": "Living topics"}}\'.';
  if (!val || typeof val !== 'object' || Array.isArray(val)) throw new Error(usage);
  for (const [glob, v] of Object.entries(val)) {
    try { validateGlob(glob); } catch { throw new Error(`Invalid pattern "${glob}".`); }
    if (glob.split('/').includes('..')) throw new Error(`Invalid pattern "${glob}": ".." is not allowed.`);
    if (!v || typeof v !== 'object' || Array.isArray(v)) throw new Error(usage);
    for (const k of Object.keys(v)) if (k !== 'group' && k !== 'description') throw new Error(`Unknown key "${k}" for "${glob}": use group and description.`);
    if (v.group !== undefined && !GROUPS.includes(v.group)) throw new Error(`Unknown group "${v.group}" for "${glob}". Groups: ${GROUPS.join(', ')}.`);
    if (v.description !== undefined && (typeof v.description !== 'string' || v.description.length > MAX_DESCRIPTION)) {
      throw new Error(`The description for "${glob}" must be text of at most ${MAX_DESCRIPTION} characters.`);
    }
  }
}

/** The first `folders` entry whose glob matches the path: {glob, group, description}, or null. */
export function folderInfo(p, folders) {
  if (!folders || typeof folders !== 'object' || Array.isArray(folders)) return null;
  for (const [glob, v] of Object.entries(folders)) {
    if (!match(glob, p)) continue;
    return {
      glob,
      group: GROUPS.includes(v?.group) ? v.group : 'notes',
      description: typeof v?.description === 'string' ? v.description : '',
    };
  }
  return null;
}

/** {group, description} of a diary path. */
export function groupOf(p, cfg = {}) {
  if (p === '.diary' || p.startsWith('.diary/')) return { group: 'hidden', description: '' };
  if (cfg.transcriptGlob && match(cfg.transcriptGlob, p)) return { group: 'hidden', description: '' };
  const folder = folderInfo(p, cfg.folders);
  const description = folder?.description || '';
  if (cfg.dailyPath && match(templateGlob(cfg.dailyPath), p)) return { group: 'journal', description };
  if (Array.isArray(cfg.contextPinned) && cfg.contextPinned.some((g) => match(g, p))) return { group: 'topics', description };
  return { group: folder ? folder.group : 'notes', description };
}

const dayFormats = new Map();
/** YYYY-MM-DD of an event in the diary's time zone. Deletions only know their date. */
export function dayOf(ev, timeZone = 'UTC') {
  if (ev.dateOnly) return ev.time.slice(0, 10);
  let fmt = dayFormats.get(timeZone);
  if (!fmt) {
    try { fmt = new Intl.DateTimeFormat('en-US', { timeZone, year: 'numeric', month: '2-digit', day: '2-digit' }); }
    catch { fmt = new Intl.DateTimeFormat('en-US', { timeZone: 'UTC', year: 'numeric', month: '2-digit', day: '2-digit' }); }
    dayFormats.set(timeZone, fmt);
  }
  const p = Object.fromEntries(fmt.formatToParts(new Date(ev.time)).map((x) => [x.type, x.value]));
  return `${p.year}-${p.month}-${p.day}`;
}

/** The daily entry path for a date (YYYY-MM-DD), from dailyPath. */
export function dailyPathFor(cfg, date) {
  if (!cfg.dailyPath) return null;
  const [y, m, d] = date.split('-');
  return cfg.dailyPath.replace(/\{YYYY\}/g, y).replace(/\{MM\}/g, m).replace(/\{DD\}/g, d);
}

/**
 * Days, newest first: [{date, groups: [{group, rows}]}]. A row is
 * {event} (with `primary` for that day's journal entry), or
 * {folder, type, events} for many changes of one kind in one folder.
 * One row per file per day: a deletion wins, then "added" over "edited".
 */
export function buildDays(events, cfg = {}, { showHidden = false, timeZone = cfg.timezone || 'UTC' } = {}) {
  const days = new Map();
  for (const ev of events) {
    const g = groupOf(ev.path, cfg);
    if (g.group === 'hidden' && !showHidden) continue;
    const date = dayOf(ev, timeZone);
    if (!days.has(date)) days.set(date, new Map());
    const files = days.get(date);
    const prev = files.get(ev.path);
    if (!prev) files.set(ev.path, { ...ev, ...g });
    else if (ev.type === 'deleted' || (ev.type === 'added' && prev.type === 'edited')) Object.assign(prev, { type: ev.type, from: ev.from, dateOnly: ev.dateOnly });
  }
  const out = [];
  for (const [date, files] of [...days].sort((a, b) => (a[0] < b[0] ? 1 : -1))) {
    const daily = dailyPathFor(cfg, date);
    const groups = [];
    for (const group of GROUPS) {
      const evs = [...files.values()].filter((e) => e.group === group)
        .sort((a, b) => (a.path === daily ? -1 : b.path === daily ? 1 : a.time < b.time ? 1 : a.time > b.time ? -1 : 0));
      if (!evs.length) continue;
      const buckets = new Map();
      for (const e of evs) {
        if (e.path === daily) continue; // always its own, first row
        const k = e.type + '\u0000' + dirname(e.path) + '\u0000' + (fileKind(e.path, e.mime) === 'markdown' ? 'md' : 'other');
        if (!buckets.has(k)) buckets.set(k, []);
        buckets.get(k).push(e);
      }
      const rows = [];
      const done = new Set();
      for (const e of evs) {
        if (done.has(e)) continue;
        const md = fileKind(e.path, e.mime) === 'markdown';
        const bucket = buckets.get(e.type + '\u0000' + dirname(e.path) + '\u0000' + (md ? 'md' : 'other'));
        if (e.path !== daily && bucket.length >= (md ? COLLAPSE_MARKDOWN : COLLAPSE_OTHER)) {
          bucket.forEach((x) => done.add(x));
          rows.push({ folder: dirname(e.path), type: e.type, events: bucket });
        } else {
          done.add(e);
          rows.push(e.path === daily ? { event: e, primary: true } : { event: e });
        }
      }
      groups.push({ group, rows });
    }
    out.push({ date, groups });
  }
  return out;
}
