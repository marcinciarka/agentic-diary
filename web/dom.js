// DOM helpers, modal dialogs and toasts. All user data goes through
// textContent / setAttribute, never innerHTML.

import { t } from './labels.js';

export function h(tag, props, ...children) {
  const el = document.createElement(tag);
  if (props) {
    for (const [k, v] of Object.entries(props)) {
      if (v == null || v === false) continue;
      if (k === 'class') el.className = v;
      else if (k === 'text') el.textContent = v;
      else if (k.startsWith('on') && typeof v === 'function') el.addEventListener(k.slice(2), v);
      else if (v === true) el.setAttribute(k, '');
      else el.setAttribute(k, String(v));
    }
  }
  for (const c of children.flat(Infinity)) {
    if (c == null || c === false) continue;
    el.append(c instanceof Node ? c : String(c));
  }
  return el;
}

export function icon(name) {
  const ns = 'http://www.w3.org/2000/svg';
  const svg = document.createElementNS(ns, 'svg');
  svg.setAttribute('class', 'icon');
  svg.setAttribute('aria-hidden', 'true');
  const use = document.createElementNS(ns, 'use');
  use.setAttribute('href', '#i-' + name);
  svg.append(use);
  return svg;
}

// ---------------------------------------------------------------------------
// Dialogs

const $ = (id) => document.getElementById(id);
let dialogBusy = Promise.resolve();

/**
 * Show a modal dialog. Resolves with the value of the clicked button (for a
 * prompt, the input text for the primary button) or null when cancelled.
 */
function openDialog({ title, message = '', input = null, hint = '', buttons }) {
  const run = () => new Promise((resolve) => {
    const dlg = $('dialog');
    const inp = $('dialog-input');
    $('dialog-title').textContent = title;
    $('dialog-message').textContent = message;
    $('dialog-message').hidden = !message;
    $('dialog-hint').textContent = hint;
    $('dialog-hint').hidden = !hint;
    inp.hidden = input === null;
    $('dialog-label').textContent = input?.label || title;
    inp.value = input?.value || '';
    const box = $('dialog-buttons');
    box.replaceChildren();
    let result = null;
    for (const b of buttons) {
      const btn = h('button', {
        type: b.primary ? 'submit' : 'button',
        class: 'btn' + (b.primary ? ' primary' : '') + (b.danger ? ' danger' : ''),
        text: b.label,
      });
      btn.addEventListener('click', (e) => {
        e.preventDefault();
        result = b.value === '$input' ? inp.value : b.value;
        dlg.close();
      });
      box.append(btn);
    }
    const onSubmit = (e) => {
      e.preventDefault();
      const primary = buttons.find((b) => b.primary);
      if (primary) result = primary.value === '$input' ? inp.value : primary.value;
      dlg.close();
    };
    const form = $('dialog-form');
    form.addEventListener('submit', onSubmit);
    dlg.addEventListener('close', () => {
      form.removeEventListener('submit', onSubmit);
      inp.value = '';
      resolve(result);
    }, { once: true });
    dlg.showModal();
    if (input) {
      inp.focus();
      const sel = input.select;
      if (sel) inp.setSelectionRange(sel[0], sel[1]);
      else inp.select();
    } else {
      const primary = box.querySelector('.primary') || box.lastElementChild;
      primary?.focus();
    }
  });
  const p = dialogBusy.then(run);
  dialogBusy = p.catch(() => {});
  return p;
}

export function promptDialog(title, value, { message, okLabel = t('dialog.ok'), hint, select } = {}) {
  return openDialog({
    title, message, hint,
    input: { value, select },
    buttons: [{ label: t('dialog.cancel'), value: null }, { label: okLabel, value: '$input', primary: true }],
  });
}

export async function confirmDialog(title, message, { okLabel = t('dialog.ok'), danger = false } = {}) {
  const r = await openDialog({
    title, message,
    buttons: [{ label: t('dialog.cancel'), value: null }, { label: okLabel, value: true, primary: true, danger }],
  });
  return r === true;
}

export function choiceDialog(title, message, buttons) {
  return openDialog({ title, message, buttons });
}

export function closeDialog() {
  const dlg = $('dialog');
  if (dlg.open) dlg.close();
}

// ---------------------------------------------------------------------------
// Toasts

let toastTimer = null;

export function toast(message, kind = 'info') {
  const el = $('toast');
  el.textContent = message;
  el.className = 'toast show ' + kind;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = 'toast ' + kind; }, kind === 'error' ? 6000 : 2600);
}

export function clearToast() {
  const el = $('toast');
  clearTimeout(toastTimer);
  el.className = 'toast';
  // Empty the text only after the fade-out, so no blank pill is shown.
  toastTimer = setTimeout(() => { el.textContent = ''; }, 250);
}

// ---------------------------------------------------------------------------
// Formatting

let dateFmt, dateTimeFmt, timeFmt;

/** Dates follow the diary's locale (config.locale), not the browser's. */
export function setDateLocale(locale) {
  let loc = 'en-GB';
  try { loc = Intl.getCanonicalLocales(locale)[0] || loc; } catch { /* invalid: keep en-GB */ }
  dateFmt = new Intl.DateTimeFormat(loc, { dateStyle: 'medium' });
  dateTimeFmt = new Intl.DateTimeFormat(loc, { dateStyle: 'medium', timeStyle: 'short' });
  timeFmt = new Intl.DateTimeFormat(loc, { timeStyle: 'short' });
}
setDateLocale('en-GB');

export function formatDate(iso, withTime = false) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  return (withTime ? dateTimeFmt : dateFmt).format(d);
}

export function formatRelative(iso) {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const startOf = (x) => new Date(x.getFullYear(), x.getMonth(), x.getDate()).getTime();
  const days = Math.round((startOf(now) - startOf(d)) / 86400000);
  if (days === 0) return t('date.today', { time: timeFmt.format(d) });
  if (days === 1) return t('date.yesterday', { time: timeFmt.format(d) });
  return dateFmt.format(d);
}

export function formatSize(n) {
  if (!Number.isFinite(n)) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(n < 10240 ? 1 : 0) + ' KB';
  return (n / 1024 / 1024).toFixed(1) + ' MB';
}
