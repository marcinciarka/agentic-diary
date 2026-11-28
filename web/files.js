// Authenticated access to diary files for <img> and downloads.
//
// <img src> and <a href download> cannot send the bearer token, so files are
// fetched with fetch() and shown through object URLs. Object URLs live in a
// registry and are revoked on navigation and on lock (revokeAll).
//
// Security: a blob: URL has the app's origin. If it were opened top-level and
// contained active content (SVG, HTML) its script would run with access to
// the session token. So blob: URLs are only ever created for allow-listed
// raster image types, with the type forced by us (never the server's
// Content-Type), and downloads use application/octet-stream.

import { api } from './api.js';
import { safeImageType } from './paths.js';
import { renderBlocks } from './blocks-view.js';

const FILE_PREFIX = '/api/file?path=';
const FAILURE_TTL = 5000; // ms to remember that an image could not be loaded

let generation = 0;
const cache = new Map();   // key -> Promise<string|null>
const live = new Set();    // object URLs currently alive

/**
 * Object URL for a diary image, or null if it is not a safe raster image or
 * cannot be loaded. `mime` is the type from the tree (optional).
 */
export function imageUrl(path, rev = '', mime = '') {
  const type = safeImageType(path, mime);
  if (!type) return Promise.resolve(null);
  const key = path + '\u0000' + (rev || '');
  if (cache.has(key)) return cache.get(key);
  const gen = generation;
  const p = (async () => {
    try {
      const res = await api.readFile(path);
      const buf = await res.arrayBuffer();
      if (gen !== generation) return null;
      const url = URL.createObjectURL(new Blob([buf], { type }));
      live.add(url);
      return url;
    } catch {
      // Negative cache: do not refetch on every preview keystroke.
      setTimeout(() => { if (gen === generation && cache.get(key) === p) cache.delete(key); }, FAILURE_TTL);
      return null;
    }
  })();
  cache.set(key, p);
  return p;
}

/** Revoke every object URL handed out so far and forget the cache. */
export function revokeAll() {
  generation++;
  for (const url of live) URL.revokeObjectURL(url);
  live.clear();
  cache.clear();
}

/**
 * Point an <img> at a diary image. Adds the class "broken" (and calls
 * onError) if it cannot be shown.
 */
export async function loadImage(img, path, rev, mime, onError) {
  img.removeAttribute('src');
  img.classList.add('pending');
  const url = await imageUrl(path, rev, mime);
  img.classList.remove('pending');
  if (url) {
    img.addEventListener('error', () => { img.classList.add('broken'); if (onError) onError(); }, { once: true });
    img.src = url;
  } else {
    img.classList.add('broken');
    if (onError) onError();
  }
}

/**
 * Insert renderer HTML into `container` without letting the browser fetch
 * any image directly: the HTML is parsed into an inert <template> first, and
 * every image that points at /api/file is loaded through imageUrl().
 * `metaOf(path)` may return {rev, mime} from the tree. With `blocks`
 * ({filePath, io}, see blocks.js), ```diary blocks are drawn as components;
 * the returned promise resolves when they are.
 */
export function setRenderedHtml(container, html, metaOf = () => null, blocks = null) {
  const tpl = document.createElement('template');
  tpl.innerHTML = html; // output of the escape-first Markdown renderer only
  const pending = [];
  for (const img of tpl.content.querySelectorAll('img')) {
    const src = img.getAttribute('src') || '';
    img.removeAttribute('src');
    if (!src.startsWith(FILE_PREFIX)) { img.classList.add('broken'); continue; }
    let path;
    try { path = decodeURIComponent(src.slice(FILE_PREFIX.length)); } catch { img.classList.add('broken'); continue; }
    pending.push([img, path]);
  }
  container.replaceChildren(tpl.content);
  for (const [img, path] of pending) {
    const meta = metaOf(path) || {};
    loadImage(img, path, meta.rev, meta.mime);
  }
  return blocks ? renderBlocks(container, blocks.filePath, blocks.io) : Promise.resolve();
}

/** Download a diary file through a temporary, inert object URL. */
export async function downloadFile(path, name) {
  const res = await api.readFile(path);
  const buf = await res.arrayBuffer();
  const url = URL.createObjectURL(new Blob([buf], { type: 'application/octet-stream' }));
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.hidden = true;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
