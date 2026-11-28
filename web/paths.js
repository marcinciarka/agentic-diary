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
  if (h.startsWith('search?')) {
    const q = new URLSearchParams(h.slice(7)).get('q') || '';
    return { type: 'search', q };
  }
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
};

export function guessMime(path) {
  return MIME_BY_EXT[extname(path)] || '';
}

/** One of: markdown, image, json, text, other. */
export function fileKind(path, mime) {
  const m = String(mime || guessMime(path)).toLowerCase().split(';')[0].trim();
  const ext = extname(path);
  if (ext === 'md' || ext === 'markdown' || m === 'text/markdown') return 'markdown';
  if (m.startsWith('image/') && m !== 'image/heic') return 'image';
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

/** Clean a name for an uploaded file while keeping it recognisable. */
export function cleanUploadName(name) {
  const b = basename(String(name).replace(/\\/g, '/'))
    .replace(/[\u0000-\u001f\u007f/]/g, '')
    .trim();
  if (!b || b === '.' || b === '..') return 'upload';
  return b.startsWith('.') ? '_' + b.slice(1) : b;
}
