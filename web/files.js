// Authenticated access to diary files for <img> and downloads.
//
// <img src> and <a href download> cannot send the bearer token, so files are
// fetched with fetch() and shown through object URLs. Object URLs live in a
// registry and are revoked on navigation and on lock (revokeAll).

import { api } from './api.js';
const FILE_PREFIX = '/api/file?path=';

let generation = 0;
const cache = new Map();   // key -> Promise<string|null>
const live = new Set();    // object URLs currently alive

/** Object URL for a diary file, or null if it cannot be loaded. */
export function blobUrl(path, rev = '') {
  const key = path + '\u0000' + (rev || '');
  if (cache.has(key)) return cache.get(key);
  const gen = generation;
  const p = (async () => {
    try {
      const res = await api.readFile(path);
      const blob = await res.blob();
      const url = URL.createObjectURL(blob);
      if (gen !== generation) { URL.revokeObjectURL(url); return null; }
      live.add(url);
      return url;
    } catch {
      if (gen === generation) cache.delete(key);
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
 * Point an <img> at a diary file. The image is marked busy while loading and
 * gets the class "broken" (and onError is called) if it cannot be loaded.
 */
export async function loadImage(img, path, rev, onError) {
  img.removeAttribute('src');
  img.classList.add('pending');
  const url = await blobUrl(path, rev);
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
 * every image that points at /api/file is loaded through blobUrl().
 * `revOf(path)` may return a revision used as cache key.
 */
export function setRenderedHtml(container, html, revOf = () => '') {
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
  for (const [img, path] of pending) loadImage(img, path, revOf(path));
}

/** Download a diary file through a temporary object URL. */
export async function downloadFile(path, name) {
  const res = await api.readFile(path);
  const blob = await res.blob();
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.hidden = true;
  document.body.append(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 30000);
}
