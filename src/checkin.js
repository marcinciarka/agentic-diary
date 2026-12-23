// Check-ins: decide whether a scheduled agent session should reach out to the
// owner because the diary has been quiet (see docs/CHECK-INS.md).
// Pure functions, no I/O: the CLI opens the vault and prints the result.

import { dayInfo } from './dates.js';
import { normalizePath } from './paths.js';

/** Starts every note an agent leaves in an entry. Never translated: it tells the agent's words from the owner's. */
export const CHECK_IN_MARKER = '**Agent check-in:**';

export const DEFAULT_CHECK_IN = { afterDays: 2, from: '17:00', to: '21:00' };

const KEYS = ['afterDays', 'from', 'to', 'pausedUntil'];
const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

function isDate(s) {
  if (typeof s !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(s)) return false;
  try {
    dayInfo({}, s);
    return true;
  } catch {
    return false; // e.g. 2027-02-30
  }
}

/** Throws an Error explaining what is wrong with a `checkIn` config value. */
export function validateCheckIn(val) {
  const fail = (why) => {
    throw new Error(`checkIn ${why}. Example: '{"afterDays": 2, "from": "17:00", "to": "21:00"}', optionally with "pausedUntil": "2027-01-12".`);
  };
  if (!val || typeof val !== 'object' || Array.isArray(val)) fail('must be a JSON object');
  const unknown = Object.keys(val).find((k) => !KEYS.includes(k));
  if (unknown !== undefined) fail(`has an unknown key "${unknown}"`);
  if (!Number.isInteger(val.afterDays) || val.afterDays < 1) fail('needs "afterDays", a whole number of 1 or more');
  for (const k of ['from', 'to']) {
    if (typeof val[k] !== 'string' || !TIME.test(val[k])) fail(`needs "${k}" as HH:MM`);
  }
  if (val.from >= val.to) fail('needs "from" to be earlier than "to"');
  if (val.pausedUntil !== undefined && !isDate(val.pausedUntil)) fail('takes "pausedUntil" only as YYYY-MM-DD');
}

/** `checkIn` from the config; the defaults if it is missing or not valid (e.g. edited by hand). */
export function checkInSettings(cfg) {
  try {
    validateCheckIn(cfg.checkIn);
    return cfg.checkIn;
  } catch {
    return { ...DEFAULT_CHECK_IN };
  }
}

/**
 * Matches exactly the paths `dailyPath` can produce. Stricter than a glob:
 * with a short dailyPath, `*` would also match transcripts and topic files,
 * and those must not count as entries.
 */
function dailyPattern(dailyPath) {
  const p = normalizePath(dailyPath || 'journal/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md');
  const parts = p.split(/(\{(?:YYYY|MM|DD)\})/).map((s) => {
    if (s === '{YYYY}') return '\\d{4}';
    if (s === '{MM}' || s === '{DD}') return '\\d{2}';
    return s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  });
  return new RegExp(`^${parts.join('')}$`);
}

const count = (n) => `${n} day${n === 1 ? '' : 's'}`;

/**
 * Whether a check-in is due now, and why or why not.
 * @param {object} cfg diary config
 * @param {object[]} entries what Vault.list() returns
 * @returns {{due: boolean, reason: string}}
 */
export function checkInStatus(cfg, entries, now = new Date()) {
  const { afterDays, from, to, pausedUntil } = checkInSettings(cfg);
  const today = dayInfo(cfg, now);
  if (pausedUntil && today.date < pausedUntil) return { due: false, reason: `paused until ${pausedUntil}` };
  if (today.time < from || today.time > to) {
    return { due: false, reason: `it is ${today.time}, check-ins run ${from}-${to} (${today.timeZone})` };
  }
  const daily = dailyPattern(cfg.dailyPath);
  const last = entries.filter((e) => e.kind === 'file' && daily.test(e.path)).map((e) => e.updated).sort().at(-1);
  if (!last) return { due: true, reason: 'no daily entry yet' };
  // Whole calendar days between two local dates, so a day with a clock change is still one day.
  // Not below 0: an entry can come from a device whose clock runs ahead.
  const days = Math.max(0, (Date.parse(today.date) - Date.parse(dayInfo(cfg, new Date(last)).date)) / 864e5);
  if (days >= afterDays) return { due: true, reason: `no daily entry for ${count(days)}` };
  return { due: false, reason: `last daily entry was ${days ? `${count(days)} ago` : 'today'}` };
}
