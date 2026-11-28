// Diary path handling. Diary paths are virtual: they only exist inside the
// encrypted metadata, never on disk. They still get strict validation so the
// tree stays sane and nothing weird reaches the UI or an export directory.

export class PathError extends Error {}

const MAX_PATH = 1024;
const MAX_SEGMENT = 255;
// Control characters, backslash and characters that are invalid on common
// filesystems (so `diary export` always works).
// eslint-disable-next-line no-control-regex
const BAD_CHARS = /[\u0000-\u001f\u007f\\:*?"<>|]/;
// Invisible / direction-changing characters that could disguise a name.
const INVISIBLE = /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/;
// Names Windows cannot create (so exports work everywhere).
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/**
 * Normalise a user-supplied diary path.
 * - accepts leading/trailing slashes, repeated slashes, "./" segments
 * - rejects "..", control chars, empty result (unless allowRoot)
 * @returns {string} e.g. "journal/2026/notes.md" ("" for root)
 */
export function normalizePath(input, { allowRoot = false } = {}) {
  if (typeof input !== 'string') throw new PathError('Path must be a string.');
  if (INVISIBLE.test(input)) throw new PathError('Invalid invisible character in path.');
  const s = input.normalize('NFC').trim();
  if (s.length > MAX_PATH) throw new PathError('Path is too long.');
  const parts = [];
  for (const raw of s.split('/')) {
    const seg = raw.trim();
    if (seg === '' || seg === '.') continue;
    if (seg === '..') throw new PathError('".." is not allowed in diary paths.');
    if (Buffer.byteLength(seg, 'utf8') > MAX_SEGMENT) throw new PathError('Path segment is too long (max 255 bytes).');
    if (BAD_CHARS.test(seg) || INVISIBLE.test(seg)) throw new PathError(`Invalid character in path segment "${seg}".`);
    if (RESERVED.test(seg)) throw new PathError(`"${seg}" is a reserved file name.`);
    if (seg.endsWith('.')) throw new PathError('Path segments may not end with ".".');
    parts.push(seg);
  }
  const out = parts.join('/');
  if (Buffer.byteLength(out, 'utf8') > MAX_PATH) throw new PathError('Path is too long.');
  if (!out && !allowRoot) throw new PathError('Path must not be empty.');
  return out;
}

/**
 * Resolve `target` relative to the folder `baseFolder` (both diary paths).
 * Leading "/" in target means diary root. ".." is allowed but may not escape root.
 */
export function resolveRelative(baseFolder, target) {
  const stack = target.startsWith('/') ? [] : baseFolder.split('/').filter(Boolean);
  for (const seg of target.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (!stack.length) throw new PathError('Path escapes the diary root.');
      stack.pop();
    } else stack.push(seg);
  }
  return normalizePath(stack.join('/'), { allowRoot: true });
}

export function dirname(p) {
  const i = p.lastIndexOf('/');
  return i === -1 ? '' : p.slice(0, i);
}

export function basename(p) {
  const i = p.lastIndexOf('/');
  return i === -1 ? p : p.slice(i + 1);
}

/** True if `p` is `folder` itself or inside it. folder "" is the root. */
export function isWithin(p, folder) {
  if (!folder) return true;
  return p === folder || p.startsWith(folder + '/');
}

/** All ancestor folders of a path, outermost first. "a/b/c.md" -> ["a", "a/b"] */
export function ancestors(p) {
  const parts = p.split('/');
  const out = [];
  for (let i = 1; i < parts.length; i++) out.push(parts.slice(0, i).join('/'));
  return out;
}
