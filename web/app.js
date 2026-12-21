// agentic-diary browser UI. No dependencies, no external requests.

import { api, onUnauthorized, consumeHashToken, getToken, clearToken } from './api.js';
import { loadImage, loadAudio, setRenderedHtml, downloadFile, revokeAll } from './files.js';
import { h, toast, clearToast, promptDialog, confirmDialog, choiceDialog, closeDialog,
  formatDate, formatRelative, formatSize } from './dom.js';
import { renderMarkdown } from './markdown.js';
import { t, getLocale } from './labels.js';
import { buildDays, dayOf, folderInfo } from './activity.js';
import { loadCustomization, clearCustomization, CUSTOM_PATHS } from './customize.js';
import { mountEditor } from './editor.js';
import { basename, dirname, joinPath, stripExt, normalizePath, resolveRef, hashFor, fileUrl,
  parseHash, fileKind, isEditable, guessMime, cleanUploadName, safeImageType, safeAudioType, folderHue } from './paths.js';

const $ = (id) => document.getElementById(id);
const SETTINGS = '.diary';
const MAX_UPLOAD = 50 * 1024 * 1024;

const state = {
  entries: [],
  byPath: new Map(),
  children: new Map(),   // folder path -> {folders: [], files: []}
  config: {},
  expanded: new Set(),   // expanded folders (memory only)
  route: { type: 'recent' },
  editor: null,
  renderToken: 0,
  resumeEditor: false,
  currentHash: '',
  searchAbort: null,
  searchQuery: '',       // kept in memory only, never in the URL
  lastSessionCheck: 0,
  live: null,            // AbortController of the live-update stream
  shown: null,           // {path, keys, els} of the file on screen, to find what changed
  customRevs: null,      // revisions of CUSTOM_PATHS last applied, to notice any change (also our own saves)
  activity: null,        // {events, more, skipped} loaded for the home page (memory only)
};

// Tabs of this app tell each other when the diary is locked.
let lockChannel = null;
try { lockChannel = new BroadcastChannel('diary'); } catch { /* not supported */ }

// ---------------------------------------------------------------------------
// Session

async function boot() {
  consumeHashToken();   // startup link: /#session=<token>, removed from the URL at once
  wireUi();
  onUnauthorized(handleUnauthorized);
  await checkSession();
}

async function checkSession() {
  let s = { authenticated: false, unlocked: false };
  if (getToken()) {
    try { s = await api.session(); } catch { /* treated as locked */ }
  }
  if (s.authenticated && s.unlocked) {
    await enterApp();
  } else {
    clearToken();
    showUnlock();
  }
}

function showUnlock(message = '') {
  closeDialog();
  closeDrawer();
  $('app').hidden = true;
  $('unlock-screen').hidden = false;
  $('unlock-error').textContent = message;
  document.title = 'Diary (locked)';
  $('unlock-key').focus();
}

async function submitUnlock(e) {
  e.preventDefault();
  const input = $('unlock-key');
  const key = input.value.trim();
  input.value = '';   // never keep the key around
  if (!key) return;
  const btn = $('unlock-submit');
  btn.disabled = true;
  $('unlock-error').textContent = '';
  try {
    await api.unlock(key);
    await enterApp();
  } catch (err) {
    $('unlock-error').textContent = err.status === 401 ? 'That key did not unlock the diary.' : err.message;
    input.focus();
  } finally {
    btn.disabled = false;
  }
}

async function enterApp() {
  $('unlock-screen').hidden = true;
  $('app').hidden = false;
  $('unlock-error').textContent = '';
  try {
    await loadTree();
    await applyCustomization();
  } catch (e) {
    if (e.status !== 401) toast(t('toast.loadDiaryFailed', { error: e.message }), 'error');
    return;
  }
  startLive();
  if (state.resumeEditor && state.editor) {
    state.resumeEditor = false;
    renderTree();
    toast(t('toast.unlockedResume'));
    state.editor.focus();
    return;
  }
  state.resumeEditor = false;
  state.currentHash = location.hash;
  await render();
}

function handleUnauthorized() {
  clearToken();
  if ($('app').hidden) return;
  // Keep a dirty editor alive so an expired session does not lose writing.
  if (state.editor && state.editor.isDirty()) {
    state.resumeEditor = true;
    // The unlock screen must not show owner customisation; enterApp() re-applies it.
    clearCustomization();
    applyStaticLabels();
  } else {
    wipe({ keepHash: true });
  }
  showUnlock(t('unlock.sessionEnded'));
}

/** Forget everything decrypted that we hold in memory. */
function wipe({ keepHash = false } = {}) {
  stopLive();
  clearCustomization();
  state.customRevs = null;
  applyStaticLabels();
  state.shown = null;
  if (state.editor) { state.editor.destroy(); state.editor = null; }
  if (state.searchAbort) state.searchAbort.abort();
  revokeAll();
  state.entries = [];
  state.activity = null;
  state.byPath = new Map();
  state.children = new Map();
  state.config = {};
  state.expanded.clear();
  state.resumeEditor = false;
  state.renderToken++;
  $('main').replaceChildren();
  $('tree').replaceChildren();
  $('search-input').value = '';
  state.searchQuery = '';
  clearToast();
  if (!keepHash) history.replaceState(null, '', location.pathname);
  state.currentHash = keepHash ? location.hash : '';
}

async function lock() {
  if (state.editor && state.editor.isDirty() &&
      !(await confirmDialog(t('lock.unsavedTitle'), t('lock.unsavedBody'), { okLabel: t('lock.discardAndLock'), danger: true }))) return;
  try { await api.lock(); } catch (e) { if (e.status !== 401 && e.status !== 0) { toast(t('toast.lockFailed', { error: e.message }), 'error'); } }
  clearToken();   // the local token is gone either way
  try { lockChannel?.postMessage('lock'); } catch { /* ignore */ }
  wipe();
  showUnlock();
}

/** Load .diary theme/labels/config and apply them. Only a 401 propagates. */
async function applyCustomization() {
  let labelsError = null;
  state.customRevs = CUSTOM_PATHS.map((p) => state.byPath.get(p)?.rev);
  try {
    ({ labelsError } = await loadCustomization((p) => state.byPath.get(p)?.kind === 'file'));
  } catch (e) {
    if (e.status === 401) throw e;
    console.warn('[diary] customisation not loaded:', e);
  }
  applyStaticLabels();
  if (labelsError) toast(t('toast.labelsInvalid', { error: labelsError }), 'error');
}

/**
 * Fill the static text of index.html from the labels: data-label sets the
 * text, data-label-attr="attr:key;attr:key" sets attributes.
 */
function applyStaticLabels() {
  for (const el of document.querySelectorAll('[data-label]')) el.textContent = t(el.dataset.label);
  for (const el of document.querySelectorAll('[data-label-attr]')) {
    for (const pair of el.dataset.labelAttr.split(';')) {
      const [attr, key] = pair.split(':');
      el.setAttribute(attr, t(key));
    }
  }
}

// ---------------------------------------------------------------------------
// Tree data

async function loadTree() {
  const data = await api.tree();
  setTree(data.entries || [], data.config || {});
}

function setTree(entries, config) {
  state.config = config;
  const byPath = new Map();
  for (const e of entries) {
    const path = String(e.path || '').replace(/^\/+|\/+$/g, '');
    if (!path) continue;
    byPath.set(path, { ...e, path });
  }
  // Make sure every ancestor folder exists.
  for (const path of [...byPath.keys()]) {
    let d = dirname(path);
    while (d && !byPath.has(d)) {
      byPath.set(d, { path: d, kind: 'folder' });
      d = dirname(d);
    }
  }
  const children = new Map([['', { folders: [], files: [] }]]);
  for (const e of byPath.values()) if (e.kind === 'folder') children.set(e.path, { folders: [], files: [] });
  for (const e of byPath.values()) {
    const parent = children.get(dirname(e.path));
    if (!parent) continue;
    (e.kind === 'folder' ? parent.folders : parent.files).push(e.path);
  }
  const coll = new Intl.Collator(undefined, { numeric: true, sensitivity: 'base' });
  const byName = (a, b) => coll.compare(basename(a), basename(b));
  for (const [folder, c] of children) {
    c.files.sort(byName);
    c.folders.sort((a, b) => {
      if (folder === '' && (a === SETTINGS || b === SETTINGS)) return a === SETTINGS ? 1 : -1;
      return byName(a, b);
    });
  }
  state.entries = [...byPath.values()];
  state.byPath = byPath;
  state.children = children;
}

function isFolder(path) {
  const e = state.byPath.get(path);
  return !!e && e.kind === 'folder';
}

function displayName(path) {
  const b = basename(path);
  return fileKind(path, state.byPath.get(path)?.mime) === 'markdown' ? stripExt(b) : b;
}

function currentFolder() {
  const r = state.route;
  if (r.type === 'folder') return r.path;
  if (r.type === 'file') return dirname(r.path);
  return '';
}

// ---------------------------------------------------------------------------
// Sidebar tree

// ---------------------------------------------------------------------------
// Folder colours, and lighting up every place a file or folder appears.

/** Give `el` the colour of the top-level folder of `path` (--hue, used by .tinted in style.css). */
function tint(el, path, isFolder = false) {
  const hue = folderHue(path, isFolder);
  if (hue !== null) {
    el.style.setProperty('--hue', String(hue)); // CSSOM, allowed by the CSP (style attributes are not)
    el.classList.add('tinted');
  }
  return el;
}

let litPath = null;
/**
 * Highlight every element with data-hl = path (for a folder, also what is in it);
 * in the sidebar, the nearest visible folder if the path is collapsed away.
 */
function lightUp(path) {
  if (path === litPath) return;
  litPath = path;
  for (const el of document.querySelectorAll('.lit')) el.classList.remove('lit');
  if (!path) return;
  const sel = (p) => `[data-hl="${CSS.escape(p)}"]`;
  const els = [...document.querySelectorAll(sel(path))];
  // A folder also lights up everything shown from inside it (outside the sidebar, which nests them visibly).
  if (isFolder(path)) {
    for (const el of document.querySelectorAll('main [data-hl]')) if (el.dataset.hl.startsWith(path + '/')) els.push(el);
  }
  if (!document.querySelector('#tree ' + sel(path))) {
    for (let q = dirname(path); q; q = dirname(q)) {
      const row = document.querySelector('#tree ' + sel(q));
      if (row) { els.push(row); break; }
    }
  }
  for (const el of els) el.classList.add('lit');
}

function renderTree() {
  const nav = $('tree');
  const scroll = $('sidebar').scrollTop;
  const root = state.children.get('');
  if (!root || (!root.folders.length && !root.files.length)) {
    nav.replaceChildren(h('p', { class: 'tree-empty', text: t('tree.empty') }));
    return;
  }
  nav.replaceChildren(buildTreeList(''));
  $('sidebar').scrollTop = scroll;
}

function activePath() {
  const r = state.route;
  return r.type === 'file' || r.type === 'folder' ? r.path : null;
}

function buildTreeList(folder) {
  const c = state.children.get(folder) || { folders: [], files: [] };
  const ul = h('ul', { class: 'tree-list' });
  const active = activePath();
  for (const p of c.folders) {
    const open = state.expanded.has(p);
    const settings = p === SETTINGS;
    const toggle = h('button', {
      type: 'button', class: 'tree-toggle', 'aria-expanded': String(open),
      'aria-label': t(open ? 'tree.collapse' : 'tree.expand', { name: basename(p) }),
    });
    toggle.append(chevron());
    toggle.addEventListener('click', () => {
      if (state.expanded.has(p)) state.expanded.delete(p); else state.expanded.add(p);
      renderTree();
      document.querySelector(`.tree-toggle[data-path="${CSS.escape(p)}"]`)?.focus();
    });
    toggle.dataset.path = p;
    const link = h('a', {
      href: hashFor(p, true),
      class: 'tree-link folder' + (settings ? ' settings' : ''),
      'aria-current': active === p ? 'page' : null,
      text: settings ? t('tree.settings') : basename(p),
    });
    const li = h('li', { class: settings ? 'tree-settings' : null },
      h('div', { class: 'tree-row' + (active === p ? ' active' : ''), 'data-path': p, 'data-hl': p }, toggle, link));
    if (!folder) tint(li, p, true);
    if (open) li.append(buildTreeList(p));
    ul.append(li);
  }
  for (const p of c.files) {
    const kind = fileKind(p, state.byPath.get(p)?.mime);
    ul.append(h('li', null, h('div', { class: 'tree-row' + (active === p ? ' active' : ''), 'data-path': p, 'data-hl': p },
      h('span', { class: 'tree-spacer', 'aria-hidden': 'true' }),
      h('a', {
        href: hashFor(p),
        class: 'tree-link file kind-' + kind,
        'aria-current': active === p ? 'page' : null,
        title: basename(p),
        text: displayName(p),
      }))));
  }
  return ul;
}

function chevron() {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'icon chevron');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', '#i-chevron');
  svg.append(use);
  return svg;
}

function expandTo(path) {
  let d = isFolder(path) ? path : dirname(path);
  while (d) { state.expanded.add(d); d = dirname(d); }
}

// ---------------------------------------------------------------------------
// Routing

function navigate(hash) {
  if (location.hash === hash || (hash === '#/' && location.hash === '')) render();
  else location.hash = hash;
}

async function onHashChange() {
  if (location.hash.startsWith('#session=')) {
    // A startup link was opened in this tab while it was running.
    consumeHashToken();
    if ($('app').hidden) await checkSession();
    else { state.currentHash = location.hash; render(); }
    return;
  }
  const next = location.hash;
  if (state.editor && state.editor.isDirty()) {
    const target = next;
    history.replaceState(null, '', state.currentHash || '#/');
    const ok = await confirmDialog(t('leave.title'), t('leave.body'), { okLabel: t('leave.discard'), danger: true });
    if (!ok) return;
    state.editor.markClean();
    history.pushState(null, '', target);
  }
  state.currentHash = location.hash;
  render();
}

async function render() {
  const token = ++state.renderToken;
  closeDrawer();
  if (state.editor) { state.editor.destroy(); state.editor = null; }
  revokeAll();   // object URLs of the previous view
  activityObserver?.disconnect();
  if (state.searchAbort && parseHash(location.hash).type !== 'search') state.searchAbort.abort();
  const route = parseHash(location.hash);
  state.route = route;
  if (route.type === 'file' || route.type === 'folder') expandTo(route.path);
  renderTree();
  const main = $('main');
  try {
    if (route.type === 'recent') {
      state.activity = null; // fresh on every visit; live updates refresh it in place
      await renderActivity(main, token);
    }
    else if (route.type === 'search') await renderSearch(main, state.searchQuery, token);
    else if (route.type === 'folder') renderFolder(main, route.path);
    else if (route.edit) await renderEditor(main, route.path, token);
    else await renderFile(main, route.path, token);
  } catch (e) {
    if (token !== state.renderToken || e.status === 401) return;
    main.replaceChildren(h('section', { class: 'view' },
      h('h1', { class: 'view-title', text: e.status === 404 ? t('error.notFoundTitle') : t('error.somethingWrong') }),
      h('p', { class: 'muted', text: e.status === 404 ? t('error.notFoundBody') : e.message }),
      h('p', null, h('a', { href: '#/', text: t('error.backToRecent') }))));
  }
  if (token === state.renderToken && !(route.type === 'file' && route.edit)) {
    main.scrollTop = 0;
  }
}

// Entry names are private: keep them out of the window title (and thus out of
// browser history, task switchers and screen sharing previews).
function setTitle() {
  document.title = t('app.title');
}

// ---------------------------------------------------------------------------
// Views

function breadcrumb(path, { isFolder: folder = false } = {}) {
  const nav = h('nav', { class: 'breadcrumb', 'aria-label': t('breadcrumb.label') });
  const ol = h('ol');
  ol.append(h('li', null, h('a', { href: '#/', text: t('app.title') })));
  const segs = path ? path.split('/') : [];
  let acc = '';
  segs.forEach((s, i) => {
    acc = acc ? acc + '/' + s : s;
    const last = i === segs.length - 1;
    const label = acc === SETTINGS ? t('breadcrumb.settings') : s;
    if (last) ol.append(h('li', { 'aria-current': 'page' }, h('span', { text: label })));
    else ol.append(h('li', null, h('a', { href: hashFor(acc, true), text: label })));
  });
  if (!folder && !segs.length) return nav;
  nav.append(ol);
  return nav;
}

// ---------------------------------------------------------------------------
// Home page: activity timeline (history from /api/activity, grouped by web/activity.js)

const ACTIVITY_PAGE = 300;
const SHOW_HIDDEN_KEY = 'diary.activity.showHidden'; // a UI preference, nothing from the diary
let activityObserver = null;

function showHiddenActivity() {
  try { return localStorage.getItem(SHOW_HIDDEN_KEY) === '1'; } catch { return false; }
}

async function loadActivityPage() {
  const a = state.activity;
  const last = a.events[a.events.length - 1];
  const q = new URLSearchParams({ limit: String(ACTIVITY_PAGE) });
  if (last) q.set('before', last.time);
  const page = await api.activity(q);
  if (state.activity !== a) return;
  a.events.push(...page.events);
  a.more = page.more;
  a.skipped = page.skipped;
}

/** After a live change: reload everything back to the oldest event shown. */
async function refreshActivity() {
  const a = state.activity;
  if (!a || !a.events.length) { state.activity = null; return; }
  const q = new URLSearchParams({ since: a.events[a.events.length - 1].time });
  const page = await api.activity(q);
  if (state.activity !== a) return;
  a.events = page.events;
  a.skipped = page.skipped;
}

function activityTime(iso) {
  try {
    return new Intl.DateTimeFormat(getLocale(), { hour: '2-digit', minute: '2-digit', timeZone: state.config.timezone || undefined }).format(new Date(iso));
  } catch {
    return iso.slice(11, 16);
  }
}

/** The date rail of one day: {num: "21", name: "Today" or weekday, month: "December" (+ year if not this year)}. */
function activityDate(date) {
  const now = new Date();
  const zone = state.config.timezone || 'UTC';
  const noon = new Date(`${date}T12:00:00Z`);
  const fmt = (opts) => {
    try { return new Intl.DateTimeFormat(getLocale(), { ...opts, timeZone: 'UTC' }).format(noon); } catch { return ''; }
  };
  let name = fmt({ weekday: 'long' });
  if (date === dayOf({ time: now.toISOString() }, zone)) name = t('activity.today');
  else if (date === dayOf({ time: new Date(now - 864e5).toISOString() }, zone)) name = t('activity.yesterday');
  const month = fmt(noon.getUTCFullYear() === now.getFullYear() ? { month: 'long' } : { month: 'long', year: 'numeric' });
  return { num: String(noon.getUTCDate()), name, month };
}

function activityType(type) {
  return { added: t('activity.added'), edited: t('activity.edited'), deleted: t('activity.deleted'), moved: t('activity.moved') }[type] || type;
}

function activityGroup(group) {
  return {
    journal: t('activity.group.journal'), topics: t('activity.group.topics'), notes: t('activity.group.notes'),
    tools: t('activity.group.tools'), media: t('activity.group.media'), hidden: t('activity.group.hidden'),
  }[group] || group;
}

const folderWords = (p) => p || t('activity.topLevel');

/** What happened, as a short phrase: "edited in notes", "moved from topics to archive". */
function activityWhat(e) {
  const folder = folderWords(dirname(e.path));
  if (e.type === 'added') return t('activity.addedTo', { folder });
  if (e.type === 'edited') return t('activity.editedIn', { folder });
  if (e.type === 'deleted') return t('activity.deletedFrom', { folder });
  if (basename(e.from) === basename(e.path)) return t('activity.movedFromTo', { from: folderWords(dirname(e.from)), to: folder });
  if (dirname(e.from) === dirname(e.path)) return t('activity.renamedFrom', { from: displayName(e.from) });
  return t('activity.movedFrom', { from: e.from });
}

/** File name as a link while it still exists there; deleted or since moved files are plain text. */
function activityName(e, text = displayName(e.path)) {
  const exists = e.type !== 'deleted' && state.byPath.get(e.path)?.kind === 'file';
  return exists
    ? h('a', { href: hashFor(e.path), class: 'activity-name', 'data-hl': e.path, text })
    : h('span', { class: 'activity-name gone', 'data-hl': e.path, text });
}

function activityTimeCell(e) {
  return h('span', { class: 'activity-time', text: e.dateOnly ? '' : activityTime(e.time) });
}

function activityItem(e) {
  const title = [e.path, e.description].filter(Boolean).join('\n');
  const li = h('li', { class: 'activity-row type-' + e.type, title },
    activityTimeCell(e),
    h('div', { class: 'activity-main' }, activityName(e), ' ', h('span', { class: 'activity-what', text: activityWhat(e) })));
  return tint(li, e.path);
}

function activityRow(row) {
  if (!row.events) return activityItem(row.event);
  const desc = folderInfo(row.folder, state.config.folders)?.description;
  const li = h('li', { class: 'activity-row collapsed type-' + row.type },
    h('details', null,
      h('summary', { title: [row.folder + '/', desc].filter(Boolean).join('\n') },
        activityTimeCell(row.events[0]),
        h('div', { class: 'activity-main' },
          h('span', { class: 'activity-name', 'data-hl': row.folder }, folderWords(row.folder)), ' ',
          h('span', { class: 'activity-what', text: t('activity.files', { count: row.events.length }) + ' ' + activityType(row.type) }))),
      h('ul', { class: 'activity-sublist' }, row.events.map((e) => h('li', { class: 'type-' + e.type }, activityName(e))))));
  return tint(li, row.folder, true);
}

/** That day's journal entry, shown as the first thing of the day. */
function activityJournal(e) {
  const exists = e.type !== 'deleted' && state.byPath.get(e.path)?.kind === 'file';
  const time = activityTime(e.time);
  const what = e.type === 'deleted' ? t('activity.deleted')
    : e.type === 'added' ? t('activity.journalStarted', { time }) : t('activity.journalUpdated', { time });
  return tint(h(exists ? 'a' : 'div', { class: 'activity-journal', href: exists ? hashFor(e.path) : null, 'data-hl': e.path },
    h('span', { class: 'activity-journal-title', text: t('activity.journalEntry') }),
    h('span', { class: 'activity-journal-meta', text: what })), e.path);
}

function activityDay(day) {
  const d = activityDate(day.date);
  const body = h('div', { class: 'activity-body' });
  for (const g of day.groups) {
    const primary = g.rows.find((r) => r.primary);
    if (primary) body.append(activityJournal(primary.event));
    const rows = g.rows.filter((r) => !r.primary);
    if (!rows.length) continue;
    const titled = g.group !== 'notes';
    body.append(h('div', { class: 'activity-group group-' + g.group },
      titled ? h('h3', { class: 'activity-group-title', text: activityGroup(g.group) }) : null,
      h('ul', { class: 'activity-list' }, rows.map(activityRow))));
  }
  return h('section', { class: 'activity-day' },
    h('h2', { class: 'activity-date' },
      h('span', { class: 'activity-daynum', text: d.num }),
      h('span', { class: 'activity-dayname', text: d.name }),
      h('span', { class: 'activity-month', text: d.month })),
    body);
}

async function renderActivity(main, token) {
  setTitle();
  activityObserver?.disconnect();
  if (!state.activity) {
    state.activity = { events: [], more: true, skipped: 0 };
    await loadActivityPage();
    if (token !== state.renderToken) return;
  }
  const a = state.activity;
  const showHidden = showHiddenActivity();
  const toggle = h('input', { type: 'checkbox', checked: showHidden });
  toggle.addEventListener('change', () => {
    try { localStorage.setItem(SHOW_HIDDEN_KEY, toggle.checked ? '1' : '0'); } catch { /* not remembered */ }
    const scroll = main.scrollTop;
    renderActivity(main, state.renderToken).then(() => { main.scrollTop = scroll; });
  });
  const view = h('section', { class: 'view activity' },
    h('div', { class: 'view-head' },
      h('h1', { class: 'view-title', text: t('recent.title') }),
      h('label', { class: 'activity-toggle' }, toggle, h('span', { text: t('activity.showHidden') }))));
  const days = buildDays(a.events, state.config, { showHidden });
  if (!a.events.length) {
    view.append(h('div', { class: 'empty' },
      h('p', { text: t('recent.empty') }),
      h('p', { class: 'muted', text: t('recent.emptyHint') })));
  }
  if (days.length) view.append(h('div', { class: 'activity-days' }, days.map(activityDay)));
  if (a.more) {
    const sentinel = h('p', { class: 'muted activity-more', text: t('activity.loading') });
    view.append(sentinel);
    activityObserver = new IntersectionObserver(async (seen) => {
      if (!seen.some((x) => x.isIntersecting) || a.loading) return;
      a.loading = true;
      activityObserver.disconnect();
      try { await loadActivityPage(); } catch { /* shown again on the next scroll */ } finally { a.loading = false; }
      if (token !== state.renderToken || state.activity !== a) return;
      const scroll = main.scrollTop;
      await renderActivity(main, token);
      main.scrollTop = scroll;
    }, { rootMargin: '400px' });
    activityObserver.observe(sentinel);
  } else if (a.skipped) {
    view.append(h('p', { class: 'muted activity-more', text: t('activity.skipped', { count: a.skipped }) }));
  }
  main.replaceChildren(view);
}

function entryItem(e, showFolder) {
  const folder = dirname(e.path);
  return h('li', null, h('a', { href: hashFor(e.path), class: 'entry-link' },
    h('span', { class: 'entry-name', text: displayName(e.path) }),
    h('span', { class: 'entry-meta' },
      showFolder && folder ? h('span', { class: 'entry-folder', text: folder }) : null,
      h('span', { class: 'entry-date', text: e.updated ? formatRelative(e.updated) : formatSize(e.size) }))));
}

function actionButton(label, onClick, extra = '') {
  const b = h('button', { type: 'button', class: 'btn small' + (extra ? ' ' + extra : ''), text: label });
  b.addEventListener('click', onClick);
  return b;
}

function renderFolder(main, path) {
  const c = state.children.get(path);
  if (!c) {
    const err = new Error('not found');
    err.status = 404;
    throw err;
  }
  setTitle();
  const images = c.files.filter((p) => fileKind(p, state.byPath.get(p)?.mime) === 'image');
  const others = c.files.filter((p) => !images.includes(p));
  const view = h('section', { class: 'view' },
    breadcrumb(path, { isFolder: true }),
    h('div', { class: 'view-head' },
      tint(h('h1', { class: 'view-title', text: path === SETTINGS ? t('folder.settingsTitle') : basename(path) }), path, true),
      h('div', { class: 'view-actions' },
        actionButton(t('folder.newEntry'), () => newEntry(path)),
        actionButton(t('folder.upload'), () => pickUpload(path)),
        actionButton(t('action.move'), () => moveItem(path, true)),
        actionButton(t('action.delete'), () => deleteItem(path, true), 'danger-text'))));
  if (path === SETTINGS) {
    view.append(h('p', { class: 'muted intro', text: t('folder.settingsIntro') }));
  }
  const about = folderInfo(path, state.config.folders)?.description;
  if (about) view.append(h('p', { class: 'muted intro', text: about }));
  if (!c.folders.length && !c.files.length) {
    view.append(h('p', { class: 'empty muted', text: t('folder.empty') }));
  }
  if (c.folders.length) {
    view.append(h('h2', { class: 'section-title', text: t('folder.folders') }),
      h('ul', { class: 'folder-list' }, c.folders.map((p) => h('li', null,
        h('a', { href: hashFor(p, true), class: 'folder-link' },
          h('span', { class: 'folder-glyph', 'aria-hidden': 'true' }),
          h('span', { text: basename(p) }),
          h('span', { class: 'entry-date', text: countLabel(p) }))))));
  }
  if (others.length) {
    view.append(h('h2', { class: 'section-title', text: t('folder.entries') }),
      h('ul', { class: 'entry-list' }, others.map((p) => entryItem(state.byPath.get(p), false))));
  }
  if (images.length) {
    view.append(h('h2', { class: 'section-title', text: t('folder.images') }),
      h('ul', { class: 'thumbs' }, images.map((p) => h('li', null,
        h('a', { href: hashFor(p), class: 'thumb' },
          thumbImage(p),
          h('span', { class: 'thumb-name', text: basename(p) }))))));
  }
  main.replaceChildren(view);
}

function thumbImage(path) {
  const img = h('img', { alt: '', decoding: 'async' });
  const e = state.byPath.get(path);
  loadImage(img, path, e?.rev, e?.mime);
  return img;
}

/**
 * File access for data blocks (blocks.js). Every path a block reads is
 * recorded in `deps` ("*" for a whole-tree listing) so a live update of the
 * data redraws the page that shows it.
 */
function blockIo(deps = new Set()) {
  return {
    timeZone: state.config.timezone || undefined,
    dailyPath: state.config.dailyPath || undefined,
    stat: (p) => { deps.add(p); return state.byPath.get(p) || null; },
    list: () => { deps.add('*'); return [...state.byPath.values()]; },
    readText: async (p) => { deps.add(p); return (await api.readFile(p)).text(); },
  };
}

function metaOf(path) {
  const e = state.byPath.get(path);
  return e ? { rev: e.rev, mime: e.mime } : null;
}

function countLabel(folder) {
  const c = state.children.get(folder);
  if (!c) return '';
  const n = c.folders.length + c.files.length;
  return t('items', { count: n });
}

function fileHeader(path, entry, kind, extraActions = []) {
  const meta = [];
  if (entry && entry.updated) meta.push(t('file.updated', { date: formatDate(entry.updated, true) }));
  if (entry && Number.isFinite(entry.size) && kind !== 'markdown') meta.push(formatSize(entry.size));
  return h('header', { class: 'file-head' },
    breadcrumb(path),
    h('div', { class: 'file-head-row' },
      h('p', { class: 'file-meta', text: meta.join(' · ') }),
      h('div', { class: 'view-actions' },
        extraActions,
        actionButton(t('action.move'), () => moveItem(path, false)),
        actionButton(t('action.delete'), () => deleteItem(path, false), 'danger-text'))));
}

function linkResolvers(path) {
  const folder = dirname(path);
  return {
    resolveLink(url) {
      const m = /^([a-z][a-z0-9+.-]*):/i.exec(url);
      if (m) {
        const scheme = m[1].toLowerCase();
        if (scheme === 'http' || scheme === 'https') return { href: url, external: true };
        if (scheme === 'mailto') return { href: url, external: false };
        return null;
      }
      if (url.startsWith('#')) return null; // in-page anchors have no meaning with hash routing
      const target = resolveRef(folder, url);
      if (!target) return null;
      const folderTarget = target.folder || isFolder(target.path);
      return { href: hashFor(target.path, folderTarget), external: false };
    },
    resolveImage(url) {
      const target = resolveRef(folder, url);
      if (!target || !target.path || target.folder) return null;
      // Only allow-listed raster images are shown inline (never SVG).
      if (!safeImageType(target.path, state.byPath.get(target.path)?.mime)) return null;
      return fileUrl(target.path);
    },
    resolveAudio(url) {
      const target = resolveRef(folder, url);
      if (!target || !target.path || target.folder) return null;
      if (!safeAudioType(target.path, state.byPath.get(target.path)?.mime)) return null;
      return fileUrl(target.path);
    },
  };
}

async function fetchText(path) {
  const res = await api.readFile(path);
  return { text: await res.text(), rev: res.headers.get('X-Diary-Rev'), type: res.headers.get('Content-Type') || '' };
}

async function renderFile(main, path, token, { quiet = false } = {}) {
  state.shown = null;
  const entry = state.byPath.get(path);
  if (entry && entry.kind === 'folder') { navigate(hashFor(path, true)); return; }
  const kind = fileKind(path, entry?.mime);
  setTitle();
  const editBtn = isEditable(kind) ? actionButton(t('file.edit'), () => navigate(hashFor(path) + '?edit'), 'primary') : null;
  const header = fileHeader(path, entry, kind, editBtn ? [editBtn] : []);
  const view = h('article', { class: 'view file-view kind-' + kind });

  if (kind === 'image') {
    const img = h('img', { alt: basename(path), class: 'image-full' });
    const fig = h('figure', { class: 'image-figure' }, img, h('figcaption', { text: basename(path) }));
    view.append(header, fig);
    main.replaceChildren(view);
    state.shown = { path, keys: [entry?.rev], els: [fig] };
    loadImage(img, path, entry?.rev, entry?.mime, () => {
      if (img.isConnected) img.replaceWith(h('p', { class: 'muted', text: t('file.imageBroken') }));
    });
    return;
  }
  if (kind === 'audio') {
    const audio = h('audio', { controls: true, class: 'audio-full' });
    const fig = h('figure', { class: 'audio-figure' }, audio, h('figcaption', { text: basename(path) }),
      actionButton(t('file.download', { name: basename(path) }), () => download(path)));
    view.append(header, fig);
    main.replaceChildren(view);
    state.shown = { path, keys: [entry?.rev], els: [fig] };
    loadAudio(audio, path, entry?.rev, entry?.mime, () => {
      if (audio.isConnected) audio.replaceWith(h('p', { class: 'muted', text: t('file.audioBroken') }));
    });
    return;
  }
  if (kind === 'other') {
    view.append(header, h('div', { class: 'download-card' },
      h('p', { text: t('file.cannotShow') }),
      actionButton(t('file.download', { name: basename(path) }), () => download(path), 'primary')));
    main.replaceChildren(view);
    return;
  }

  if (!quiet) main.replaceChildren(h('div', { class: 'view loading', 'aria-busy': 'true' }, header));
  const { text } = await fetchText(path);
  if (token !== state.renderToken) return;
  let shown;
  if (kind === 'markdown') {
    const html = renderMarkdown(text, linkResolvers(path));
    const body = h('div', { class: 'markdown' });
    const deps = new Set();
    await setRenderedHtml(body, html, metaOf, { filePath: path, io: blockIo(deps) });
    if (token !== state.renderToken) return;
    const els = blocksOf(body);
    // A drawn data block replaced its code block: compare what it shows, not its source.
    const keys = markdownBlockKeys(html).map((k, i) => (els[i]?.classList.contains('diary-block') ? 'block\u0000' + els[i].textContent : k));
    shown = { path, keys, els, deps };
    if (!text.trim()) body.append(h('p', { class: 'muted', text: t('file.empty') }));
    view.append(header, body);
  } else {
    let shownText = text;
    if (kind === 'json') {
      try { shownText = JSON.stringify(JSON.parse(text), null, 2); } catch { /* show as-is */ }
    }
    // One element per line, so a live update can highlight the lines that changed.
    const lines = shownText.split('\n');
    const pre = h('pre', { class: 'plain' }, lines.map((l) => h('span', { class: 'line', text: l })));
    shown = { path, keys: lines, els: [...pre.children] };
    view.append(header, pre);
  }
  main.replaceChildren(view);
  state.shown = shown;
}

async function renderEditor(main, path, token) {
  const entry = state.byPath.get(path);
  const kind = fileKind(path, entry?.mime);
  if (!isEditable(kind)) { navigate(hashFor(path)); return; }
  setTitle();
  main.replaceChildren(h('div', { class: 'view loading', 'aria-busy': 'true' }, breadcrumb(path)));
  const { text, rev, type } = await fetchText(path);
  if (token !== state.renderToken) return;
  const contentType = kind === 'markdown' ? 'text/markdown; charset=utf-8'
    : kind === 'json' ? 'application/json; charset=utf-8'
      : ((entry?.mime || type || guessMime(path) || 'text/plain').split(';')[0] + '; charset=utf-8');
  const holder = h('div', { class: 'editor-holder' });
  main.replaceChildren(holder);
  state.editor = mountEditor(holder, {
    path, text, rev, kind, contentType,
    resolvers: linkResolvers(path),
    metaOf,
    blocks: { filePath: path, io: blockIo() },
    breadcrumb: breadcrumb(path),
    onSaved: (e) => {
      if (e && e.path) state.byPath.set(e.path, { ...state.byPath.get(e.path), ...e });
      refreshTreeQuietly();
    },
    onClose: () => navigate(hashFor(path)),
    onUploaded: () => refreshTreeQuietly(),
  });
  state.editor.focus();
}

async function download(path) {
  try {
    await downloadFile(path, basename(path));
  } catch (e) {
    if (e.status !== 401) toast(t('toast.downloadFailed', { error: e.message }), 'error');
  }
}

async function refreshTreeQuietly() {
  try {
    await loadTree();
    renderTree();
  } catch { /* ignore; next navigation retries */ }
}

// ---------------------------------------------------------------------------
// Live updates. The server pushes an event whenever the vault changes (an
// agent writing through the CLI, another tab, a git pull). We reload the tree,
// compare revisions with what we had, re-render the view if it is affected and
// give whatever changed a fading yellow background. Our own saves already
// updated state.byPath, so they do not light up.

function startLive() {
  if (state.live) return;
  const ctl = new AbortController();
  state.live = ctl;
  (async () => {
    let delay = 1000;
    while (!ctl.signal.aborted) {
      const started = Date.now();
      try {
        await api.events(() => applyLiveChange(), ctl.signal);
      } catch (e) {
        if (e.status === 401) return; // handleUnauthorized takes over
      }
      if (ctl.signal.aborted) return;
      if (Date.now() - started > 30000) delay = 1000;
      await new Promise((r) => setTimeout(r, delay));
      delay = Math.min(delay * 2, 30000);
      if (!ctl.signal.aborted) applyLiveChange(); // catch up on anything missed while disconnected
    }
  })();
}

function stopLive() {
  state.live?.abort();
  state.live = null;
}

let liveBusy = false;
let livePending = false;
async function applyLiveChange() {
  if (liveBusy) { livePending = true; return; }
  liveBusy = true;
  try {
    do {
      livePending = false;
      await refreshFromServer();
    } while (livePending);
  } finally {
    liveBusy = false;
  }
}

async function refreshFromServer() {
  if ($('app').hidden) return;
  const before = state.byPath;
  try { await loadTree(); } catch { return; }
  const changed = new Set();
  const removed = new Set();
  for (const [p, e] of state.byPath) {
    const old = before.get(p);
    if (!old || old.kind !== e.kind || (e.kind === 'file' && old.rev !== e.rev)) changed.add(p);
  }
  for (const p of before.keys()) if (!state.byPath.has(p)) removed.add(p);
  // Compared with what was last applied, not with `before`: our own saves in
  // the web editor already updated state.byPath, but still need applying.
  const customChanged = CUSTOM_PATHS.some((p, i) => state.byPath.get(p)?.rev !== state.customRevs?.[i]);
  if (!changed.size && !removed.size && !customChanged) return;
  if (customChanged) await applyCustomization();
  renderTree();
  // Light up each changed row, or its nearest visible folder when collapsed.
  for (const p of changed) {
    for (let q = p; q; q = dirname(q)) {
      const row = document.querySelector(`#tree .tree-row[data-path="${CSS.escape(q)}"]`);
      if (row) { flash(row); break; }
    }
  }
  if (customChanged) {
    // New labels or locale: redraw the view, but never under an open editor
    // (it picks them up on the next navigation).
    if (state.route.type === 'file' && state.route.edit) return;
    const main = $('main');
    const scroll = main.scrollTop;
    await render();
    main.scrollTop = scroll;
    return;
  }
  await refreshMain(changed, removed);
}

async function refreshMain(changed, removed) {
  const r = state.route;
  const main = $('main');
  const scroll = main.scrollTop;
  if (r.type === 'recent') {
    const token = state.renderToken;
    await refreshActivity();
    if (token !== state.renderToken) return;
    await renderActivity(main, token);
    main.scrollTop = scroll;
    flashLinks(main, changed);
  } else if (r.type === 'folder') {
    if (removed.has(r.path)) { render(); return; }
    if (![...changed, ...removed].some((p) => dirname(p) === r.path)) return;
    renderFolder(main, r.path);
    main.scrollTop = scroll;
    flashLinks(main, changed);
  } else if (r.type === 'file') {
    if (r.edit) {
      // Never reload under the user's cursor; the editor's own conflict check runs on save.
      if (removed.has(r.path)) toast(t('live.goneWhileEditing'), 'error');
      else if (changed.has(r.path)) toast(t('live.changedWhileEditing'));
      return;
    }
    if (removed.has(r.path)) { render(); return; }
    // The file itself, something next to it (e.g. an image it shows), or data its blocks read.
    const old = state.shown;
    const deps = old?.path === r.path ? old.deps : null;
    const usesData = deps && (deps.has('*') ? changed.size + removed.size > 0 : [...changed, ...removed].some((p) => deps.has(p)));
    if (!changed.has(r.path) && !usesData && ![...changed].some((p) => dirname(p) === dirname(r.path))) return;
    const token = ++state.renderToken;
    await renderFile(main, r.path, token, { quiet: true });
    if (token !== state.renderToken) return;
    main.scrollTop = scroll;
    flashBlocks(old, state.shown);
  }
}

/** Light up the blocks of `cur` whose content was not in `old` (a multiset compare). */
function flashBlocks(old, cur) {
  if (!old || !cur || old.path !== cur.path) return;
  const counts = new Map();
  for (const k of old.keys) counts.set(k, (counts.get(k) || 0) + 1);
  let first = null;
  cur.keys.forEach((k, i) => {
    const n = counts.get(k);
    if (n) { counts.set(k, n - 1); return; }
    flash(cur.els[i]);
    first ||= cur.els[i];
  });
  first?.scrollIntoView({ block: 'nearest', behavior: 'smooth' });
}

function flashLinks(root, changed) {
  const hrefs = new Set([...changed].flatMap((p) => [hashFor(p), hashFor(p, true)]));
  for (const a of root.querySelectorAll('a[href]')) if (hrefs.has(a.getAttribute('href'))) flash(a);
}

function flash(el) {
  if (!el) return;
  el.classList.remove('flash');
  void el.offsetWidth; // restart the animation if it is already running
  el.classList.add('flash');
  el.addEventListener('animationend', () => el.classList.remove('flash'), { once: true });
}

// Highlightable blocks of rendered Markdown: list items, table rows and every
// other top-level element.
function blocksOf(root) {
  return [...root.querySelectorAll(':scope > :not(ul, ol, table, :has(> table)), li, tr')]
    .filter((el) => !el.parentElement.closest('.diary-block')); // a data block is one block
}

/**
 * A comparison key per block of renderer output, in blocksOf() order. Parsed
 * in an inert <template> (no image loads); images and audio add their
 * revision, so a replaced file counts as a change even when the Markdown is
 * the same.
 */
function markdownBlockKeys(html) {
  const tpl = document.createElement('template');
  tpl.innerHTML = '<div>' + html + '</div>';
  return blocksOf(tpl.content.firstElementChild).map((el) => {
    let key = el.outerHTML;
    for (const media of el.querySelectorAll('img[src^="/api/file?path="], audio[src^="/api/file?path="]')) {
      let p = '';
      try { p = decodeURIComponent(media.getAttribute('src').slice('/api/file?path='.length)); } catch { /* keep '' */ }
      key += '\u0000' + (state.byPath.get(p)?.rev || '');
    }
    return key;
  });
}

// ---------------------------------------------------------------------------
// Search

let searchTimer = null;

async function renderSearch(main, q, token) {
  setTitle();
  const input = $('search-input');
  if (document.activeElement !== input) input.value = q;
  const view = h('section', { class: 'view' }, h('h1', { class: 'view-title', text: t('search.title') }));
  main.replaceChildren(view);
  q = q.trim();
  if (!q) {
    view.append(h('p', { class: 'muted', text: t('search.hint') }));
    return;
  }
  const status = h('p', { class: 'muted search-status', text: t('search.searching') });
  view.append(status);
  if (state.searchAbort) state.searchAbort.abort();
  const ctl = new AbortController();
  state.searchAbort = ctl;
  let data;
  try {
    data = await api.search(q, ctl.signal);
  } catch (e) {
    if (e.name === 'AbortError') return;
    throw e;
  }
  if (token !== state.renderToken) return;
  const results = data.results || [];
  const groups = new Map();
  for (const r of results) {
    if (!groups.has(r.path)) groups.set(r.path, []);
    groups.get(r.path).push(r);
  }
  status.textContent = results.length
    ? t('search.summary', { matches: t('search.matches', { count: results.length }), files: t('search.files', { count: groups.size }), query: q })
    : t('search.nothing', { query: q });
  const terms = q.toLowerCase().split(/\s+/).filter(Boolean);
  const list = h('ul', { class: 'search-results' });
  for (const [path, hits] of groups) {
    list.append(h('li', { class: 'search-group' },
      h('a', { href: hashFor(path), class: 'search-file' },
        h('span', { class: 'entry-name', text: displayName(path) }),
        h('span', { class: 'entry-folder', text: dirname(path) })),
      h('ul', { class: 'search-hits' }, hits.slice(0, 5).map((r) => h('li', null,
        h('span', { class: 'search-line', text: r.line ? t('search.line', { line: r.line }) : '' }),
        highlight(String(r.snippet || ''), terms)))),
      hits.length > 5 ? h('p', { class: 'muted small', text: t('search.more', { count: hits.length - 5 }) }) : null));
  }
  view.append(list);
}

/** Build a snippet element with <mark>ed terms, using text nodes only. */
function highlight(text, terms) {
  const p = h('p', { class: 'snippet' });
  const lower = text.toLowerCase();
  if (lower.length !== text.length || !terms.length) { p.textContent = text; return p; }
  let i = 0;
  while (i < text.length) {
    let best = -1;
    let len = 0;
    for (const t of terms) {
      const k = lower.indexOf(t, i);
      if (k !== -1 && (best === -1 || k < best || (k === best && t.length > len))) { best = k; len = t.length; }
    }
    if (best === -1) { p.append(text.slice(i)); break; }
    if (best > i) p.append(text.slice(i, best));
    p.append(h('mark', { text: text.slice(best, best + len) }));
    i = best + len;
  }
  return p;
}

function showSearch(q) {
  state.searchQuery = q;
  if (parseHash(location.hash).type === 'search') render();
  else navigate('#search');
}

function onSearchInput() {
  clearTimeout(searchTimer);
  const q = $('search-input').value;
  searchTimer = setTimeout(() => {
    if (q.trim().length < 2) return;
    if (state.editor && state.editor.isDirty()) return;
    showSearch(q);
  }, 350);
}

function onSearchSubmit(e) {
  e.preventDefault();
  clearTimeout(searchTimer);
  const q = $('search-input').value.trim();
  if (q) showSearch(q);
}

// ---------------------------------------------------------------------------
// Actions

function todayHeading(path) {
  const m = /(\d{4})-(\d{2})-(\d{2})/.exec(basename(path));
  let d;
  if (m) d = new Date(Date.UTC(+m[1], +m[2] - 1, +m[3]));
  const opts = { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric', timeZone: m ? 'UTC' : (state.config.timezone || undefined) };
  let parts;
  try {
    parts = new Intl.DateTimeFormat('en-GB', opts).formatToParts(d || new Date());
  } catch {
    parts = new Intl.DateTimeFormat('en-GB', { ...opts, timeZone: undefined }).formatToParts(d || new Date());
  }
  const get = (type) => parts.find((p) => p.type === type)?.value || '';
  return `${get('weekday')}, ${get('day')} ${get('month')} ${get('year')}`;
}

async function openToday() {
  try {
    const today = await api.today();
    const path = normalizePath(today.path);
    if (!path) throw new Error(t('error.invalidPath'));
    if (today.exists) { navigate(hashFor(path)); return; }
    try {
      const heading = typeof today.heading === 'string' && today.heading.trim() ? today.heading.trim() : todayHeading(path);
      await api.writeFile(path, `# ${heading}\n\n`, { contentType: 'text/markdown; charset=utf-8', createOnly: true });
    } catch (e) {
      if (e.status !== 409) throw e;
    }
    await loadTree();
    navigate(hashFor(path) + '?edit');
  } catch (e) {
    if (e.status !== 401) toast(t('toast.todayFailed', { error: e.message }), 'error');
  }
}

function titleFromName(name) {
  const base = stripExt(basename(name)).replace(/[-_]+/g, ' ').trim();
  if (!base) return t('entry.untitled');
  return base.charAt(0).toUpperCase() + base.slice(1);
}

async function newEntry(folder = currentFolder()) {
  const prefix = folder ? folder + '/' : '';
  const value = prefix + 'untitled.md';
  const input = await promptDialog(t('entry.newTitle'), value, {
    okLabel: t('dialog.create'),
    hint: t('entry.newHint'),
    select: [prefix.length, prefix.length + 'untitled'.length],
  });
  if (input == null) return;
  let path = normalizePath(input);
  if (!path) { toast(t('entry.invalidPath'), 'error'); return; }
  if (!/\.[A-Za-z0-9]+$/.test(basename(path))) path += '.md';
  const kind = fileKind(path);
  const body = kind === 'markdown' ? `# ${titleFromName(path)}\n\n` : kind === 'json' ? '{}\n' : '';
  const type = kind === 'markdown' ? 'text/markdown; charset=utf-8' : (guessMime(path) || 'text/plain') + '; charset=utf-8';
  try {
    await api.writeFile(path, body, { contentType: type, createOnly: true });
  } catch (e) {
    if (e.status === 409) toast(t('entry.exists', { path }), 'error');
    else if (e.status !== 401) toast(t('toast.createEntryFailed', { error: e.message }), 'error');
    return;
  }
  await refreshTreeQuietly();
  navigate(hashFor(path) + (isEditable(kind) ? '?edit' : ''));
}

async function newFolder() {
  const folder = currentFolder();
  const input = await promptDialog(t('newFolder.title'), folder ? folder + '/' : '', { okLabel: t('dialog.create'), hint: t('newFolder.hint'), select: [(folder ? folder.length + 1 : 0), (folder ? folder.length + 1 : 0)] });
  if (input == null) return;
  const path = normalizePath(input);
  if (!path) { toast(t('newFolder.invalid'), 'error'); return; }
  try {
    await api.createFolder(path);
  } catch (e) {
    if (e.status !== 401) toast(t('toast.createFolderFailed', { error: e.message }), 'error');
    return;
  }
  await refreshTreeQuietly();
  state.expanded.add(path);
  navigate(hashFor(path, true));
}

async function moveItem(path, folder) {
  const input = await promptDialog(folder ? t('move.folderTitle') : t('move.title'), path, {
    okLabel: t('move.ok'),
    hint: t('move.hint'),
    select: folder ? undefined : [path.length - basename(path).length, path.length - (basename(path).length - stripExt(basename(path)).length)],
  });
  if (input == null) return;
  const to = normalizePath(input);
  if (!to) { toast(t('move.invalid'), 'error'); return; }
  if (to === path) return;
  try {
    await api.move(path, to);
  } catch (e) {
    if (e.status !== 401) toast(t('toast.moveFailed', { error: e.message }), 'error');
    return;
  }
  // Keep expanded folders under their new names.
  for (const p of [...state.expanded]) {
    if (p === path || p.startsWith(path + '/')) { state.expanded.delete(p); state.expanded.add(to + p.slice(path.length)); }
  }
  await refreshTreeQuietly();
  toast(t('toast.moved', { path: to }));
  const cur = activePath();
  if (cur === path || (cur && cur.startsWith(path + '/'))) {
    const dest = to + cur.slice(path.length);
    navigate(hashFor(dest, state.route.type === 'folder'));
  } else {
    render();
  }
}

async function deleteItem(path, folder) {
  let message;
  if (folder) {
    const n = state.entries.filter((e) => e.path.startsWith(path + '/')).length;
    message = n ? t('delete.folderBody', { items: t('items', { count: n }) }) : t('delete.emptyFolderBody');
  } else {
    message = t('delete.fileBody', { name: basename(path) });
  }
  const ok = await confirmDialog(folder ? t('delete.folderTitle', { name: basename(path) }) : t('delete.fileTitle'), message, { okLabel: t('action.delete'), danger: true });
  if (!ok) return;
  try {
    if (folder) await api.deleteFolder(path); else await api.deleteFile(path);
  } catch (e) {
    if (e.status !== 401) toast(t('toast.deleteFailed', { error: e.message }), 'error');
    return;
  }
  await refreshTreeQuietly();
  toast(t('toast.deleted', { name: basename(path) }));
  const cur = activePath();
  if (cur === path || (cur && cur.startsWith(path + '/'))) {
    const parent = dirname(path);
    navigate(parent ? hashFor(parent, true) : '#/');
  } else {
    render();
  }
}

let uploadTarget = '';

function pickUpload(folder = currentFolder()) {
  uploadTarget = folder;
  const input = $('upload-input');
  input.value = '';
  input.click();
}

async function uploadFiles(files, folder) {
  if (!files.length) return;
  let done = 0;
  const failed = [];
  for (const f of files) {
    if (f.size > MAX_UPLOAD) { failed.push(t('error.tooLarge', { name: f.name })); continue; }
    const name = cleanUploadName(f.name);
    let path = joinPath(folder, name);
    toast(t('upload.uploading', { name }));
    const put = (p, createOnly) => api.writeFile(p, f, { contentType: f.type || 'application/octet-stream', createOnly });
    try {
      await put(path, true);
      done++;
    } catch (e) {
      if (e.status === 401) return;
      if (e.status !== 409) { failed.push(`${name}: ${e.message}`); continue; }
      const choice = await choiceDialog(t('upload.existsTitle', { name }), t('upload.existsBody'), [
        { label: t('upload.skip'), value: 'skip' },
        { label: t('upload.keepBoth'), value: 'both' },
        { label: t('upload.replace'), value: 'replace', primary: true, danger: true },
      ]);
      try {
        if (choice === 'replace') { await put(path, false); done++; }
        else if (choice === 'both') {
          const stem = stripExt(name);
          const ext = name.slice(stem.length);
          for (let n = 2; n < 100; n++) {
            path = joinPath(folder, `${stem} (${n})${ext}`);
            try { await put(path, true); done++; break; } catch (e2) { if (e2.status !== 409) throw e2; }
          }
        }
      } catch (e2) {
        if (e2.status === 401) return;
        failed.push(`${name}: ${e2.message}`);
      }
    }
  }
  await refreshTreeQuietly();
  if (state.route.type === 'folder' || state.route.type === 'recent') render();
  if (failed.length) {
    clearToast();
    const head = done ? t('upload.someDone', { done, total: files.length }) : t('upload.noneDone');
    await choiceDialog(t('upload.failedTitle', { count: failed.length }),
      head + '\n\n' + failed.join('\n'), [{ label: t('dialog.ok'), value: true, primary: true }]);
  } else if (done) {
    toast(t('upload.done', { count: done }));
  }
}

// ---------------------------------------------------------------------------
// Other tabs and stale sessions

function lockedElsewhere(message) {
  if ($('app').hidden) return;
  clearToken();
  wipe({ keepHash: false });
  showUnlock(message);
}

async function recheckSession() {
  if ($('app').hidden || Date.now() - state.lastSessionCheck < 2000) return;
  state.lastSessionCheck = Date.now();
  let ok = false;
  try {
    const s = await api.session();
    ok = !!(s.authenticated && s.unlocked);
  } catch { ok = false; }
  if (!ok) lockedElsewhere(t('unlock.lockedElsewhere'));
}

// ---------------------------------------------------------------------------
// Drawer (phones)

function openDrawer() {
  $('app').classList.add('drawer-open');
  $('menu-btn').setAttribute('aria-expanded', 'true');
  const target = $('tree').querySelector('[aria-current="page"]') || $('tree').querySelector('a, button');
  target?.focus();
}

function closeDrawer() {
  if (!$('app').classList.contains('drawer-open')) return;
  $('app').classList.remove('drawer-open');
  $('menu-btn').setAttribute('aria-expanded', 'false');
}

// ---------------------------------------------------------------------------

function wireUi() {
  const hlOf = (e) => e.target.closest?.('[data-hl]')?.dataset.hl || null;
  document.addEventListener('mouseover', (e) => lightUp(hlOf(e)));
  document.addEventListener('focusin', (e) => lightUp(hlOf(e)));
  document.addEventListener('mouseout', (e) => { if (!e.relatedTarget) lightUp(null); });
  $('unlock-form').addEventListener('submit', submitUnlock);
  $('today-btn').addEventListener('click', openToday);
  $('new-entry-btn').addEventListener('click', () => newEntry());
  $('new-folder-btn').addEventListener('click', newFolder);
  $('upload-btn').addEventListener('click', () => pickUpload());
  $('upload-input').addEventListener('change', (e) => {
    const files = [...e.target.files];
    e.target.value = '';
    uploadFiles(files, uploadTarget);
  });
  $('lock-btn').addEventListener('click', lock);
  $('search-form').addEventListener('submit', onSearchSubmit);
  $('search-input').addEventListener('input', onSearchInput);
  $('menu-btn').addEventListener('click', () => {
    if ($('app').classList.contains('drawer-open')) closeDrawer(); else openDrawer();
  });
  $('backdrop').addEventListener('click', closeDrawer);
  window.addEventListener('hashchange', onHashChange);
  if (lockChannel) {
    lockChannel.addEventListener('message', (e) => {
      if (e.data === 'lock') lockedElsewhere(t('unlock.lockedInOtherTab'));
    });
  }
  document.addEventListener('visibilitychange', () => { if (document.visibilityState === 'visible') recheckSession(); });
  window.addEventListener('focus', recheckSession);
  // A file dropped anywhere outside the editor must not make the browser
  // navigate away from the app; upload it into the current folder instead.
  const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');
  document.addEventListener('dragover', (e) => { if (hasFiles(e)) e.preventDefault(); });
  document.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    const handled = e.defaultPrevented; // the Markdown editor attaches dropped files itself
    e.preventDefault();
    if (handled) return;
    if ($('app').hidden || $('dialog').open) return;
    const files = [...e.dataTransfer.files];
    if (files.length) uploadFiles(files, currentFolder());
  });
  window.addEventListener('beforeunload', (e) => {
    if (state.editor && state.editor.isDirty()) {
      e.preventDefault();
      e.returnValue = '';
    }
  });
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 's' || e.key === 'S')) {
      if (state.editor && !$('app').hidden) {
        e.preventDefault();
        state.editor.save({ close: false });
      }
      return;
    }
    if (e.key === 'Escape' && $('app').classList.contains('drawer-open')) { closeDrawer(); $('menu-btn').focus(); return; }
    const target = e.target;
    const typing = target instanceof HTMLElement && (target.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(target.tagName));
    if (e.key === '/' && !typing && !e.ctrlKey && !e.metaKey && !$('app').hidden && !$('dialog').open) {
      e.preventDefault();
      $('search-input').focus();
    }
  });
}

boot();
