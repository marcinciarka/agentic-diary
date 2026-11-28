// Text editor with live Markdown preview, image paste/drop and conflict handling.

import { api } from './api.js';
import { h, toast, confirmDialog } from './dom.js';
import { renderMarkdown } from './markdown.js';
import { setRenderedHtml } from './files.js';
import { attachmentName, basename, dirname, joinPath } from './paths.js';

const MAX_UPLOAD = 50 * 1024 * 1024;

/**
 * Mount an editor into `container`.
 * opts: {path, text, rev, kind, contentType, resolvers, breadcrumb,
 *        onSaved(entry), onClose(), onUploaded()}
 * Returns {isDirty(), markClean(), save({close}), focus(), destroy()}.
 */
export function mountEditor(container, opts) {
  const { path, kind } = opts;
  let rev = opts.rev || null;
  let savedText = opts.text;
  let saving = false;
  let destroyed = false;
  const isMarkdown = kind === 'markdown';

  const textarea = h('textarea', {
    class: 'editor-text',
    'aria-label': 'Text of ' + basename(path),
    spellcheck: isMarkdown ? 'true' : 'false',
  });
  textarea.value = opts.text;

  const preview = h('div', { class: 'editor-preview markdown', 'aria-label': 'Preview', 'aria-live': 'off' });
  const status = h('span', { class: 'editor-status', role: 'status' });
  const conflict = h('div', { class: 'banner warning', role: 'alert', hidden: true });

  const writeTab = h('button', { type: 'button', class: 'tab', 'aria-pressed': 'true', text: 'Write' });
  const previewTab = h('button', { type: 'button', class: 'tab', 'aria-pressed': 'false', text: 'Preview' });
  const tabs = isMarkdown ? h('div', { class: 'editor-tabs', role: 'group', 'aria-label': 'Editor view' }, writeTab, previewTab) : null;

  const saveBtn = h('button', { type: 'button', class: 'btn primary', text: 'Save' });
  const cancelBtn = h('button', { type: 'button', class: 'btn', text: 'Cancel' });

  const root = h('section', { class: 'editor' + (isMarkdown ? ' with-preview' : '') },
    h('div', { class: 'editor-head' },
      opts.breadcrumb,
      h('div', { class: 'editor-toolbar' }, tabs, h('span', { class: 'spacer' }), status, cancelBtn, saveBtn)),
    conflict,
    h('div', { class: 'editor-panes' }, textarea, isMarkdown ? preview : null),
    h('p', { class: 'editor-hint' },
      isMarkdown ? 'Paste or drop images to attach them. ' : '',
      h('kbd', { text: navigator.platform.startsWith('Mac') ? '⌘S' : 'Ctrl+S' }), ' saves.'),
  );
  container.replaceChildren(root);

  // --- preview -------------------------------------------------------------
  let previewTimer = null;
  const renderPreview = () => {
    previewTimer = null;
    if (destroyed || !isMarkdown) return;
    setRenderedHtml(preview, renderMarkdown(textarea.value, opts.resolvers), opts.revOf);
  };
  renderPreview();

  const updateStatus = () => {
    if (saving) return;
    status.textContent = isDirty() ? 'Unsaved changes' : '';
    status.classList.toggle('dirty', isDirty());
  };

  textarea.addEventListener('input', () => {
    updateStatus();
    if (isMarkdown && previewTimer === null) previewTimer = setTimeout(renderPreview, 120);
  });

  const setTab = (showPreview) => {
    root.classList.toggle('show-preview', showPreview);
    writeTab.setAttribute('aria-pressed', String(!showPreview));
    previewTab.setAttribute('aria-pressed', String(showPreview));
    if (showPreview) renderPreview(); else textarea.focus();
  };
  writeTab.addEventListener('click', () => setTab(false));
  previewTab.addEventListener('click', () => setTab(true));

  // --- saving --------------------------------------------------------------
  function isDirty() {
    return !destroyed && textarea.value !== savedText;
  }

  async function save({ close = false, force = false } = {}) {
    if (saving || destroyed) return false;
    if (!isDirty() && !force) {
      if (close) opts.onClose();
      else status.textContent = 'No changes';
      return true;
    }
    saving = true;
    saveBtn.disabled = true;
    status.textContent = 'Saving…';
    status.classList.remove('dirty');
    const text = textarea.value;
    try {
      const res = await api.writeFile(path, text, {
        contentType: opts.contentType,
        baseRev: force ? null : rev,
      });
      savedText = text;
      if (res && res.entry && res.entry.rev) rev = res.entry.rev;
      conflict.hidden = true;
      saving = false;
      status.textContent = 'Saved';
      opts.onSaved(res && res.entry);
      if (close) opts.onClose();
      return true;
    } catch (e) {
      saving = false;
      if (e.status === 409) showConflict();
      else if (e.status !== 401) {
        status.textContent = 'Not saved';
        toast('Could not save: ' + e.message, 'error');
      } else {
        status.textContent = 'Not saved — unlock and save again';
      }
      return false;
    } finally {
      saveBtn.disabled = false;
      if (!saving && status.textContent === '') updateStatus();
    }
  }

  function showConflict() {
    status.textContent = 'Not saved';
    const overwrite = h('button', { type: 'button', class: 'btn danger', text: 'Overwrite with my version' });
    const reload = h('button', { type: 'button', class: 'btn', text: 'Discard mine, load theirs' });
    const keep = h('button', { type: 'button', class: 'btn', text: 'Keep editing' });
    overwrite.addEventListener('click', () => save({ force: true }));
    reload.addEventListener('click', async () => {
      if (!(await confirmDialog('Discard your changes?', 'Your edits will be replaced by the version that is saved now.', { okLabel: 'Discard', danger: true }))) return;
      try {
        const res = await api.readFile(path);
        const t = await res.text();
        if (destroyed) return;
        rev = res.headers.get('X-Diary-Rev') || rev;
        savedText = t;
        textarea.value = t;
        conflict.hidden = true;
        renderPreview();
        updateStatus();
        status.textContent = 'Loaded the latest version';
      } catch (e) {
        if (e.status !== 401) toast('Could not load: ' + e.message, 'error');
      }
    });
    keep.addEventListener('click', () => { conflict.hidden = true; textarea.focus(); });
    conflict.replaceChildren(
      h('p', null, h('strong', { text: 'This file was changed somewhere else' }),
        ' (perhaps by your AI agent) after you started editing. Your version has not been saved.'),
      h('div', { class: 'banner-actions' }, overwrite, reload, keep),
    );
    conflict.hidden = false;
  }

  saveBtn.addEventListener('click', () => save({ close: true }));
  cancelBtn.addEventListener('click', async () => {
    if (isDirty() && !(await confirmDialog('Discard unsaved changes?', 'Your edits to ' + basename(path) + ' will be lost.', { okLabel: 'Discard', danger: true }))) return;
    savedText = textarea.value;
    opts.onClose();
  });

  // --- attachments (paste / drop) -------------------------------------------
  const folder = dirname(path);

  async function uploadAttachment(file) {
    if (file.size > MAX_UPLOAD) throw new Error(`${file.name || 'File'} is larger than 50 MB`);
    let name = attachmentName(file.name, file.type);
    for (let n = 1; n < 20; n++) {
      try {
        await api.writeFile(joinPath(folder, name), file, { contentType: file.type || 'application/octet-stream', createOnly: true });
        return name;
      } catch (e) {
        if (e.status !== 409) throw e;
        name = name.replace(/(-\d+)?(\.[a-z0-9]+)$/, `-${n}$2`);
      }
    }
    throw new Error('Could not find a free file name');
  }

  async function insertFiles(files) {
    if (!files.length) return;
    const start = textarea.selectionStart;
    const end = textarea.selectionEnd;
    status.textContent = files.length === 1 ? 'Uploading…' : `Uploading ${files.length} files…`;
    const parts = [];
    for (const f of files) {
      try {
        const name = await uploadAttachment(f);
        parts.push(f.type.startsWith('image/') ? `![](${name})` : `[${name}](${name})`);
      } catch (e) {
        if (e.status !== 401) toast('Upload failed: ' + e.message, 'error');
      }
    }
    if (destroyed) return;
    if (parts.length) {
      textarea.focus();
      textarea.setSelectionRange(start, end);
      // Put attachments on their own lines so they do not merge into a list item or paragraph.
      const v = textarea.value;
      const head = v.slice(0, start);
      const before = start === 0 || head.endsWith('\n\n') ? '' : head.endsWith('\n') ? '\n' : '\n\n';
      const after = v[end] === '\n' ? '' : '\n';
      textarea.setRangeText(before + parts.join('\n\n') + after, start, end, 'end');
      textarea.dispatchEvent(new Event('input'));
      opts.onUploaded();
      toast(parts.length === 1 ? 'Attached 1 file' : `Attached ${parts.length} files`);
    }
    updateStatus();
  }

  if (isMarkdown) {
    textarea.addEventListener('paste', (e) => {
      const files = [...(e.clipboardData?.files || [])];
      if (files.length) {
        e.preventDefault();
        insertFiles(files);
      }
    });
    textarea.addEventListener('dragover', (e) => {
      if (e.dataTransfer && [...e.dataTransfer.types].includes('Files')) {
        e.preventDefault();
        textarea.classList.add('drop-target');
      }
    });
    textarea.addEventListener('dragleave', () => textarea.classList.remove('drop-target'));
    textarea.addEventListener('drop', (e) => {
      textarea.classList.remove('drop-target');
      const files = [...(e.dataTransfer?.files || [])];
      if (files.length) {
        e.preventDefault();
        insertFiles(files);
      }
    });
  }

  return {
    isDirty,
    markClean() { savedText = textarea.value; },
    save,
    focus() {
      textarea.focus();
      if (textarea.selectionStart === 0 && textarea.selectionEnd === 0) {
        const len = textarea.value.length;
        textarea.setSelectionRange(len, len);
      }
    },
    destroy() {
      destroyed = true;
      clearTimeout(previewTimer);
      textarea.value = '';
      root.remove();
    },
  };
}
