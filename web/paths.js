// Pure helpers for diary paths and hash routes (no DOM).

export function dirname(p) {
  const i = p.lastIndexOf('/');
  return i === -1 ? '' : p.slice(0, i);
}

export function basename(p) {
  const i = p.lastIndexOf('/');
  return i === -1 ? p : p.slice(i + 1);
}

export function extname(p) {
  const b = basename(p);
  const i = b.lastIndexOf('.');
  return i <= 0 ? '' : b.slice(i + 1).toLowerCase();
}

export function stripExt(name) {
  const i = name.lastIndexOf('.');
  return i <= 0 ? name : name.slice(0, i);
}

export function joinPath(folder, name) {
  return folder ? folder + '/' + name : name;
}

/** Normalise a user-typed diary path. Returns null if it escapes the root. */
export function normalizePath(p) {
  const out = [];
  for (const seg of String(p).replace(/\\/g, '/').split('/')) {
    const s = seg.trim();
    if (s === '' || s === '.') continue;
    if (s === '..') {
      if (!out.length) return null;
      out.pop();
      continue;
    }
    out.push(s);
  }
  return out.join('/');
}

/**
 * Resolve a reference found in a Markdown entry (link or image) against the
 * folder of that entry. A leading "/" means the diary root. Query strings and
 * fragments are dropped. Returns {path, folder} or null if it leaves the diary.
 */
export function resolveRef(baseFolder, ref) {
  let r = String(ref);
  const cut = r.search(/[?#]/);
  if (cut !== -1) r = r.slice(0, cut);
  try { r = decodeURIComponent(r); } catch { /* keep raw */ }
  const absolute = r.startsWith('/');
  const isFolder = r.endsWith('/');
  const segs = absolute || !baseFolder ? [] : baseFolder.split('/');
  for (const seg of r.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (seg === '..') {
      if (!segs.length) return null;
      segs.pop();
      continue;
    }
    segs.push(seg);
  }
  return { path: segs.join('/'), folder: isFolder || segs.length === 0 };
}

/**
 * Colour hue (0-340, steps of 20 so neighbours stay apart) of the top-level
 * folder a path belongs to, from the folder's name: the same name always gets
 * the same colour. null for files at the top level and for settings.
 */
export function folderHue(path, isFolder = false) {
  const i = path.indexOf('/');
  const top = i === -1 ? (isFolder ? path : '') : path.slice(0, i);
  if (!top || top === '.diary') return null;
  let h = 0x811c9dc5; // FNV-1a
  for (const ch of top) h = Math.imul(h ^ ch.codePointAt(0), 0x01000193) >>> 0;
  return (h % 18) * 20;
}

export function encodePath(p) {
  return p.split('/').map(encodeURIComponent).join('/');
}

export function hashFor(path, isFolder = false) {
  if (!path) return '#/';
  return '#/' + encodePath(path) + (isFolder ? '/' : '');
}

export function fileUrl(path) {
  return '/api/file?path=' + encodeURIComponent(path);
}

/** Parse location.hash into a route object. */
export function parseHash(hash) {
  const h = String(hash || '').replace(/^#/, '');
  // The query itself is kept in memory only, never in the URL or history.
  if (h === 'search' || h.startsWith('search?')) return { type: 'search' };
  if (!h.startsWith('/') || h === '/') return { type: 'recent' };
  let rest = h.slice(1);
  let edit = false;
  const qi = rest.indexOf('?');
  if (qi !== -1) {
    edit = new URLSearchParams(rest.slice(qi + 1)).has('edit');
    rest = rest.slice(0, qi);
  }
  const isFolder = rest.endsWith('/');
  const segs = rest.split('/').filter(Boolean).map((s) => {
    try { return decodeURIComponent(s); } catch { return s; }
  });
  const path = segs.join('/');
  if (!path) return { type: 'recent' };
  return isFolder ? { type: 'folder', path } : { type: 'file', path, edit };
}

const MIME_BY_EXT = {
  md: 'text/markdown', markdown: 'text/markdown', txt: 'text/plain', json: 'application/json',
  csv: 'text/csv', log: 'text/plain', yaml: 'text/yaml', yml: 'text/yaml', toml: 'text/plain',
  png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp',
  svg: 'image/svg+xml', avif: 'image/avif', bmp: 'image/bmp', ico: 'image/x-icon', heic: 'image/heic',
  pdf: 'application/pdf',
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
  opus: 'audio/ogg', flac: 'audio/flac', weba: 'audio/webm',
};

export function guessMime(path) {
  return MIME_BY_EXT[extname(path)] || '';
}

// Raster image types that may be shown inline. Anything else (notably SVG,
// which can carry script) is download-only and never gets a blob: URL.
const SAFE_IMAGE_TYPES = {
  'image/png': 'image/png', 'image/jpeg': 'image/jpeg', 'image/jpg': 'image/jpeg', 'image/gif': 'image/gif',
  'image/webp': 'image/webp', 'image/avif': 'image/avif', 'image/bmp': 'image/bmp',
};
const SAFE_IMAGE_EXT = { png: 'image/png', jpg: 'image/jpeg', jpeg: 'image/jpeg', gif: 'image/gif', webp: 'image/webp', avif: 'image/avif', bmp: 'image/bmp' };

/**
 * The allow-listed image type to use for a blob of this file, or null when
 * the file must not be displayed inline. Both the stored MIME type (if any)
 * and the extension must agree that it is a safe raster image.
 */
export function safeImageType(path, mime) {
  const byExt = SAFE_IMAGE_EXT[extname(path)] || null;
  if (!mime) return byExt;
  const m = String(mime).toLowerCase().split(';')[0].trim();
  const byMime = SAFE_IMAGE_TYPES[m] || null;
  return byMime && byExt ? byMime : null;
}

// Audio types that may be played inline, keyed by stored MIME type (with the
// common aliases browsers and tools report) and by extension.
const SAFE_AUDIO_TYPES = {
  'audio/mpeg': 'audio/mpeg', 'audio/mp3': 'audio/mpeg', 'audio/mp4': 'audio/mp4', 'audio/x-m4a': 'audio/mp4',
  'audio/aac': 'audio/aac', 'audio/wav': 'audio/wav', 'audio/x-wav': 'audio/wav', 'audio/wave': 'audio/wav',
  'audio/vnd.wave': 'audio/wav', 'audio/ogg': 'audio/ogg', 'audio/opus': 'audio/ogg', 'audio/flac': 'audio/flac',
  'audio/x-flac': 'audio/flac', 'audio/webm': 'audio/webm',
};
const SAFE_AUDIO_EXT = {
  mp3: 'audio/mpeg', m4a: 'audio/mp4', aac: 'audio/aac', wav: 'audio/wav', ogg: 'audio/ogg', oga: 'audio/ogg',
  opus: 'audio/ogg', flac: 'audio/flac', weba: 'audio/webm',
};

/**
 * The allow-listed audio type to use for a blob of this file, or null when
 * it must not be played inline. Same rule as safeImageType: the stored MIME
 * type (if any) and the extension must both say it is allow-listed audio.
 */
export function safeAudioType(path, mime) {
  const byExt = SAFE_AUDIO_EXT[extname(path)] || null;
  if (!mime) return byExt;
  const m = String(mime).toLowerCase().split(';')[0].trim();
  const byMime = SAFE_AUDIO_TYPES[m] || null;
  return byMime && byExt ? byMime : null;
}

/** One of: markdown, image, audio, json, text, other. */
export function fileKind(path, mime) {
  const m = String(mime || guessMime(path)).toLowerCase().split(';')[0].trim();
  const ext = extname(path);
  if (ext === 'md' || ext === 'markdown' || m === 'text/markdown') return 'markdown';
  if (safeImageType(path, mime)) return 'image';
  if (m.startsWith('image/')) return 'other';
  if (safeAudioType(path, mime)) return 'audio';
  if (m === 'application/json' || m.endsWith('+json') || ext === 'json') return 'json';
  if (m.startsWith('text/') || ['txt', 'csv', 'log', 'yaml', 'yml', 'toml', 'ini'].includes(ext)) return 'text';
  return 'other';
}

export function isEditable(kind) {
  return kind === 'markdown' || kind === 'json' || kind === 'text';
}

const EXT_BY_MIME = {
  'image/png': 'png', 'image/jpeg': 'jpg', 'image/gif': 'gif', 'image/webp': 'webp',
  'image/svg+xml': 'svg', 'image/avif': 'avif', 'image/heic': 'heic', 'application/pdf': 'pdf',
};

function stamp(d) {
  const p = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
}

/** Safe, unique-ish name for a file pasted or dropped into the editor. */
export function attachmentName(originalName, mime, date = new Date()) {
  const name = String(originalName || '');
  let ext = extname(name) || EXT_BY_MIME[String(mime).toLowerCase()] || 'bin';
  ext = ext.replace(/[^a-z0-9]/g, '').slice(0, 8) || 'bin';
  let base = stripExt(basename(name.replace(/\\/g, '/')));
  if (/^image$/i.test(base) || !base) base = 'pasted';
  base = base.normalize('NFKD').replace(/[̀-ͯ]/g, '').toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-').replace(/-{2,}/g, '-').replace(/^[-._]+|[-._]+$/g, '').slice(0, 40) || 'file';
  return `${base}-${stamp(date)}.${ext}`;
}

// Same rules as the server's path validation (src/paths.js).
const INVISIBLE_RE = /[\u00ad\u061c\u180e\u200b-\u200f\u202a-\u202e\u2060-\u2064\u2066-\u206f\ufeff]/g;
const BAD_CHARS_RE = /[\u0000-\u001f\u007f\\/:*?"<>|]/g;
const RESERVED_RE = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;

/** Clean a name for an uploaded file while keeping it recognisable. */
export function cleanUploadName(name) {
  let b = String(name).replace(INVISIBLE_RE, '').normalize('NFC');
  b = b.slice(Math.max(b.lastIndexOf('/'), b.lastIndexOf('\\')) + 1);
  b = b.replace(BAD_CHARS_RE, '_').trim().replace(/[. ]+$/, '');
  if (b.startsWith('.')) b = '_' + b.slice(1);
  if (RESERVED_RE.test(b)) b = '_' + b;
  if (b.length > 200) {
    const ext = extname(b);
    b = b.slice(0, 200 - (ext ? ext.length + 1 : 0)).replace(/[. ]+$/, '') + (ext ? '.' + ext : '');
  }
  return b || 'upload';
}
