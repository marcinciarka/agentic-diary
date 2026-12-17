// Date helpers that respect the diary's configured time zone (cloud agents
// usually run in UTC, but "today" should mean the user's today).

function parts(date, timeZone) {
  const fmt = new Intl.DateTimeFormat('en-US', {
    timeZone,
    year: 'numeric',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hourCycle: 'h23',
  });
  const out = {};
  for (const p of fmt.formatToParts(date)) out[p.type] = p.value;
  return out;
}

function safeZone(tz) {
  try {
    new Intl.DateTimeFormat('en-US', { timeZone: tz });
    return tz;
  } catch {
    return 'UTC';
  }
}

/**
 * Information about a given day in the diary's time zone.
 * @param {object} config diary config ({dailyPath, timezone, locale})
 * @param {Date|string} [when] a Date, or "YYYY-MM-DD", or "yesterday"/"today"
 */
export function dayInfo(config, when = new Date()) {
  const timeZone = safeZone(config.timezone || 'UTC');
  let y, mo, d, time;
  if (typeof when === 'string' && !/^(\d{4}-\d{2}-\d{2}|today|yesterday)$/.test(when)) {
    throw new RangeError(`Invalid date "${when}": use YYYY-MM-DD, "today" or "yesterday".`);
  }
  if (typeof when === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(when)) {
    [y, mo, d] = when.split('-');
    time = null;
  } else {
    let date = when instanceof Date ? when : new Date();
    if (when === 'yesterday') date = new Date(Date.now() - 864e5);
    const p = parts(date, timeZone);
    y = p.year;
    mo = p.month;
    d = p.day;
    time = `${p.hour}:${p.minute}`;
  }
  const iso = `${y}-${mo}-${d}`;
  // Noon UTC avoids the weekday shifting across zones.
  const noon = new Date(`${iso}T12:00:00Z`);
  if (Number.isNaN(noon.getTime()) || noon.toISOString().slice(0, 10) !== iso) throw new RangeError(`Invalid date: ${iso}`);
  let heading;
  try {
    heading = new Intl.DateTimeFormat(config.locale || 'en-GB', {
      weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: 'UTC',
    }).format(noon);
  } catch {
    heading = iso;
  }
  const tpl = config.dailyPath || 'journal/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md';
  const filled = tpl.replace(/\{YYYY\}/g, y).replace(/\{MM\}/g, mo).replace(/\{DD\}/g, d);
  return { date: iso, time, heading, path: filled, timeZone };
}

/** "YYYY-MM-DD HH:MM" of an ISO time in a time zone (falls back to the UTC text). */
export function fmtTime(iso, tz) {
  try {
    const p = parts(new Date(iso), tz);
    return `${p.year}-${p.month}-${p.day} ${p.hour}:${p.minute}`;
  } catch {
    return String(iso).slice(0, 16).replace('T', ' ');
  }
}
