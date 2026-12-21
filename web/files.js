// Authenticated access to diary files for <img>, <audio> and downloads.
//
// <img src> and <a href download> cannot send the bearer token, so files are
// fetched with fetch() and shown through object URLs. Object URLs live in a
// registry and are revoked on navigation and on lock (revokeAll).
//
// Security: a blob: URL has the app's origin. If it were opened top-level and
// contained active content (SVG, HTML) its script would run with access to
// the session token. So blob: URLs are only ever created for allow-listed
// raster image and audio types, with the type forced by us (never the server's
// Content-Type), and downloads use application/octet-stream.

import { api } from './api.js';
import { safeImageType, safeAudioType, basename } from './paths.js';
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
  return blobUrl(path, rev, safeImageType(path, mime));
}

/** Object URL for a diary audio file, like imageUrl but for allow-listed audio. */
export function audioUrl(path, rev = '', mime = '') {
  return blobUrl(path, rev, safeAudioType(path, mime));
}

function blobUrl(path, rev, type) {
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
  audioObserver?.disconnect();
  audioObserver = null;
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

// Audio is fetched only when its player comes near the viewport, so a page
// with many recordings stays light. One observer for the view; revokeAll
// drops it. Players removed by a re-render without navigation stay observed
// (they never intersect) until then.
let audioObserver = null;
const audioStart = new WeakMap(); // <audio> -> function that loads it

function observeAudio(audio, start) {
  if (typeof IntersectionObserver !== 'function') { start(); return; }
  audioObserver ||= new IntersectionObserver((seen) => {
    for (const e of seen) {
      if (!e.isIntersecting) continue;
      audioObserver.unobserve(e.target);
      audioStart.get(e.target)?.();
      audioStart.delete(e.target);
    }
  }, { rootMargin: '200px' });
  audioStart.set(audio, start);
  audioObserver.observe(audio);
}

/**
 * Point an <audio> at a diary audio file once it scrolls into view. Never
 * autoplays. Adds the class "broken" (and calls onError) if it cannot be played.
 */
export function loadAudio(audio, path, rev, mime, onError) {
  audio.removeAttribute('src');
  audio.autoplay = false;
  audio.preload = 'none';
  if (!audio.getAttribute('aria-label')) audio.setAttribute('aria-label', basename(path));
  const fail = () => { audio.classList.add('broken'); if (onError) onError(); };
  if (!safeAudioType(path, mime)) { fail(); return; }
  audio.classList.add('pending');
  observeAudio(audio, async () => {
    const url = await audioUrl(path, rev, mime);
    audio.classList.remove('pending');
    if (!url) { fail(); return; }
    audio.addEventListener('error', fail, { once: true });
    audio.preload = 'metadata'; // the bytes are local now; show the duration
    audio.src = url;
  });
}

/**
 * Insert renderer HTML into `container` without letting the browser fetch
 * any image or audio directly: the HTML is parsed into an inert <template>
 * first, every image that points at /api/file is loaded through imageUrl()
 * and every audio player through audioUrl() (when it scrolls into view).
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
    pending.push([img, path, loadImage]);
  }
  for (const audio of tpl.content.querySelectorAll('audio')) {
    const src = audio.getAttribute('src') || '';
    audio.removeAttribute('src');
    if (!src.startsWith(FILE_PREFIX)) { audio.classList.add('broken'); continue; }
    let path;
    try { path = decodeURIComponent(src.slice(FILE_PREFIX.length)); } catch { audio.classList.add('broken'); continue; }
    pending.push([audio, path, loadAudio]);
  }
  container.replaceChildren(tpl.content);
  for (const [el, path, load] of pending) {
    const meta = metaOf(path) || {};
    load(el, path, meta.rev, meta.mime);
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
