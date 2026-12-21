// UI text. Every user-visible string in the browser code is looked up here
// with t(key, vars), so an owner can override any of it in .diary/labels.json
// (see docs/CUSTOMIZING.md). The keys below are a stable contract: renaming
// one breaks owners' overrides. No DOM access here (tested under node).

// Keys ending in .one / .other (and .zero/.two/.few/.many in overrides) are
// plural forms, picked with Intl.PluralRules for the diary's locale.
export const DEFAULT_LABELS = {
  'app.title': 'Diary',

  // Top bar, sidebar, dialogs (index.html)
  'nav.menu': 'Show folders',
  'nav.actions': 'Diary actions',
  'nav.today': 'Today',
  'nav.todayTitle': 'Open today’s entry',
  'nav.newEntry': 'New entry',
  'nav.newFolder': 'New folder',
  'nav.upload': 'Upload',
  'nav.uploadTitle': 'Upload files',
  'nav.lock': 'Lock',
  'nav.lockTitle': 'Lock the diary',
  'nav.search': 'Search',
  'nav.searchLabel': 'Search the diary',
  'nav.folders': 'Folders',
  'nav.closeFolders': 'Close folders',
  'dialog.value': 'Value',
  'dialog.ok': 'OK',
  'dialog.cancel': 'Cancel',
  'dialog.create': 'Create',

  // Sidebar tree
  'tree.empty': 'No entries yet.',
  'tree.expand': 'Expand {name}',
  'tree.collapse': 'Collapse {name}',
  'tree.settings': '⚙ .diary (settings)',
  'breadcrumb.label': 'Location',
  'breadcrumb.settings': '⚙ .diary',

  // Views
  'recent.title': 'Activity',
  'recent.empty': 'Your diary is empty.',
  'recent.emptyHint': 'Press “Today” to write your first entry.',
  'activity.today': 'Today',
  'activity.yesterday': 'Yesterday',
  'activity.added': 'added',
  'activity.edited': 'edited',
  'activity.deleted': 'deleted',
  'activity.movedFrom': 'moved from {from}',
  'activity.movedFromTo': 'moved from {from} to {to}',
  'activity.renamedFrom': 'renamed from {from}',
  'activity.addedTo': 'added to {folder}',
  'activity.editedIn': 'edited in {folder}',
  'activity.deletedFrom': 'deleted from {folder}',
  'activity.topLevel': 'the top level',
  'activity.journalEntry': 'Journal entry',
  'activity.journalStarted': 'New entry, last written at {time}',
  'activity.journalUpdated': 'Last written at {time}',
  'activity.moved': 'moved',
  'activity.files.one': '{count} file',
  'activity.files.other': '{count} files',
  'activity.showHidden': 'Show transcripts and hidden folders',
  'activity.loading': 'Loading older days…',
  'activity.skipped.one': '{count} older change could not be read: it was saved under a previous diary key.',
  'activity.skipped.other': '{count} older changes could not be read: they were saved under a previous diary key.',
  'activity.group.journal': 'Journal',
  'activity.group.topics': 'Topics',
  'activity.group.notes': 'Notes',
  'activity.group.tools': 'Tools',
  'activity.group.media': 'Media',
  'activity.group.hidden': 'Hidden',
  'folder.newEntry': 'New entry here',
  'folder.upload': 'Upload here',
  'folder.settingsTitle': '⚙ Settings (.diary)',
  'folder.settingsIntro': 'Settings for your diary. instructions.md holds your personal instructions for the AI agent; config.json holds diary settings.',
  'folder.empty': 'This folder is empty.',
  'folder.folders': 'Folders',
  'folder.entries': 'Entries & files',
  'folder.images': 'Images',
  'items.one': '{count} item',
  'items.other': '{count} items',
  'action.move': 'Rename / move',
  'action.delete': 'Delete',
  'file.updated': 'Updated {date}',
  'file.edit': 'Edit',
  'file.imageBroken': 'This image could not be displayed.',
  'file.audioBroken': 'This recording could not be played.',
  'file.cannotShow': 'This file cannot be shown here.',
  'file.download': 'Download {name}',
  'file.empty': 'This entry is empty.',
  'date.today': 'Today, {time}',
  'date.yesterday': 'Yesterday, {time}',

  // Search
  'search.title': 'Search',
  'search.hint': 'Type in the search box to search all entries.',
  'search.searching': 'Searching…',
  'search.summary': '{matches} in {files} for “{query}”',
  'search.matches.one': '{count} match',
  'search.matches.other': '{count} matches',
  'search.files.one': '{count} file',
  'search.files.other': '{count} files',
  'search.nothing': 'Nothing found for “{query}”.',
  'search.line': 'line {line}',
  'search.more': 'and {count} more',

  // Creating, moving, deleting
  'entry.untitled': 'Untitled',
  'entry.newTitle': 'New entry',
  'entry.newHint': 'Path inside the diary. “.md” is added if you leave out the extension.',
  'entry.invalidPath': 'Please enter a valid path inside the diary.',
  'entry.exists': '“{path}” already exists.',
  'newFolder.title': 'New folder',
  'newFolder.hint': 'Path of the new folder inside the diary.',
  'newFolder.invalid': 'Please enter a valid folder path.',
  'move.title': 'Rename or move',
  'move.folderTitle': 'Rename or move folder',
  'move.ok': 'Move',
  'move.hint': 'New path inside the diary. Change the folder part to move it.',
  'move.invalid': 'Please enter a valid path.',
  'delete.folderTitle': 'Delete folder “{name}”?',
  'delete.fileTitle': 'Delete this file?',
  'delete.folderBody': 'The folder and everything in it ({items}) will be deleted.',
  'delete.emptyFolderBody': 'The empty folder will be deleted.',
  'delete.fileBody': '“{name}” will be deleted from the diary.',

  // Uploads
  'upload.file': 'File',
  'upload.uploading': 'Uploading {name}…',
  'upload.existsTitle': '“{name}” already exists',
  'upload.existsBody': 'What should happen with the file you are uploading?',
  'upload.skip': 'Skip',
  'upload.keepBoth': 'Keep both',
  'upload.replace': 'Replace',
  'upload.someDone': '{done} of {total} files were uploaded.',
  'upload.noneDone': 'No files were uploaded.',
  'upload.failedTitle.one': 'A file could not be uploaded',
  'upload.failedTitle.other': '{count} files could not be uploaded',
  'upload.done.one': 'Uploaded 1 file',
  'upload.done.other': 'Uploaded {count} files',

  // Editor
  'editor.textOf': 'Text of {name}',
  'editor.preview': 'Preview',
  'editor.write': 'Write',
  'editor.view': 'Editor view',
  'editor.save': 'Save',
  'editor.hintImages': 'Paste or drop images to attach them.',
  'editor.hintSaves': 'saves.',
  'editor.unsaved': 'Unsaved changes',
  'editor.noChanges': 'No changes',
  'editor.saving': 'Saving…',
  'editor.saved': 'Saved',
  'editor.notSaved': 'Not saved',
  'editor.notSavedLocked': 'Not saved — unlock and save again',
  'editor.recreate': 'Save it here again',
  'editor.keepEditing': 'Keep editing',
  'editor.goneTitle': 'This file was deleted or moved somewhere else',
  'editor.changedTitle': 'This file was changed somewhere else',
  'editor.conflictBody': '(perhaps by your AI agent) after you started editing. Your version has not been saved.',
  'editor.overwrite': 'Overwrite with my version',
  'editor.loadTheirs': 'Discard mine, load theirs',
  'editor.discardTitle': 'Discard your changes?',
  'editor.discardBody': 'Your edits will be replaced by the version that is saved now.',
  'editor.discard': 'Discard',
  'editor.loadedLatest': 'Loaded the latest version',
  'editor.discardUnsavedTitle': 'Discard unsaved changes?',
  'editor.discardUnsavedBody': 'Your edits to {name} will be lost.',
  'editor.uploading.one': 'Uploading…',
  'editor.uploading.other': 'Uploading {count} files…',

  // Session, navigation guards, live updates
  'unlock.sessionEnded': 'Your session ended. Unlock to continue.',
  'unlock.lockedElsewhere': 'The diary was locked. Unlock to continue.',
  'unlock.lockedInOtherTab': 'The diary was locked in another tab.',
  'lock.unsavedTitle': 'Lock with unsaved changes?',
  'lock.unsavedBody': 'Your unsaved edits will be lost.',
  'lock.discardAndLock': 'Discard and lock',
  'leave.title': 'Leave without saving?',
  'leave.body': 'You have unsaved changes in this entry.',
  'leave.discard': 'Discard changes',
  'live.goneWhileEditing': 'This file was moved or deleted elsewhere.',
  'live.changedWhileEditing': 'This entry was changed elsewhere. Saving will ask which version to keep.',

  // Toasts
  'toast.loadDiaryFailed': 'Could not load the diary: {error}',
  'toast.unlockedResume': 'Unlocked. Your unsaved changes are still here — save again.',
  'toast.lockFailed': 'Could not lock: {error}',
  'toast.downloadFailed': 'Could not download: {error}',
  'toast.todayFailed': 'Could not open today’s entry: {error}',
  'toast.createEntryFailed': 'Could not create the entry: {error}',
  'toast.createFolderFailed': 'Could not create the folder: {error}',
  'toast.moveFailed': 'Could not move: {error}',
  'toast.moved': 'Moved to {path}',
  'toast.deleteFailed': 'Could not delete: {error}',
  'toast.deleted': 'Deleted {name}',
  'toast.saveFailed': 'Could not save: {error}',
  'toast.loadFailed': 'Could not load: {error}',
  'toast.savedNoLink': 'Saved {name} (the placeholder was removed, so no link was added)',
  'toast.uploadFailed': 'Upload failed: {error}',
  'toast.attached.one': 'Attached 1 file',
  'toast.attached.other': 'Attached {count} files',
  'toast.labelsInvalid': 'labels.json could not be read ({error}); using the default labels.',

  // Data blocks (```diary in Markdown, see docs/BLOCKS.md)
  'block.data': 'Data',
  'block.error': 'Block error:',
  'block.failed': 'could not draw this block ({error})',
  'block.upcoming': 'Upcoming',
  'block.past': 'Past',
  'block.nothingUpcoming': 'Nothing upcoming.',
  'block.noImages': 'No images yet.',

  // Errors composed in the browser
  'error.unreachable': 'Cannot reach the diary server. Is `diary serve` still running?',
  'error.sessionEnded': 'Your session has ended. Unlock the diary again.',
  'error.requestFailed': 'Request failed ({status})',
  'error.noSession': 'The server did not return a session.',
  'error.notFoundTitle': 'Not found',
  'error.notFoundBody': 'This file or folder does not exist (any more).',
  'error.somethingWrong': 'Something went wrong',
  'error.backToRecent': 'Back to recent entries',
  'error.invalidPath': 'The server returned an invalid path',
  'error.tooLarge': '{name} is larger than 50 MB',
  'error.noFreeName': 'Could not find a free file name',
};

const CATEGORIES = new Set(['zero', 'one', 'two', 'few', 'many', 'other']);
const FALLBACK_LOCALE = 'en-GB';

let overrides = {};
let locale = FALLBACK_LOCALE;
let plurals = new Intl.PluralRules(FALLBACK_LOCALE);

// Buttons and titles that confirm deleting or discarding writing. Overrides
// are ignored so a tampered labels.json cannot disguise them (docs/CUSTOMIZING.md).
export const PROTECTED_LABELS = /^(action\.delete|delete\..+|editor\.discard.*|editor\.loadTheirs|editor\.overwrite|upload\.replace|lock\.discardAndLock|leave\.discard)$/;

/** True for a default key, or `<base>.<plural category>` of a plural default. */
function isKnownKey(key) {
  if (Object.hasOwn(DEFAULT_LABELS, key)) return true;
  const dot = key.lastIndexOf('.');
  return dot > 0 && CATEGORIES.has(key.slice(dot + 1)) && Object.hasOwn(DEFAULT_LABELS, key.slice(0, dot) + '.other');
}

export function setLabels(next, nextLocale) {
  overrides = {};
  for (const [k, v] of Object.entries(next || {})) {
    if (typeof v === 'string' && isKnownKey(k) && !PROTECTED_LABELS.test(k)) overrides[k] = v;
  }
  try {
    locale = Intl.getCanonicalLocales(nextLocale)[0] || FALLBACK_LOCALE;
    plurals = new Intl.PluralRules(locale);
  } catch {
    locale = FALLBACK_LOCALE;
    plurals = new Intl.PluralRules(FALLBACK_LOCALE);
  }
}

export function resetLabels() {
  setLabels({}, FALLBACK_LOCALE);
}

export function getLocale() {
  return locale;
}

function lookup(key) {
  if (Object.hasOwn(overrides, key)) return overrides[key];
  if (Object.hasOwn(DEFAULT_LABELS, key)) return DEFAULT_LABELS[key];
  return undefined;
}

export function t(key, vars = {}) {
  let s;
  if (typeof vars.count === 'number') s = lookup(`${key}.${plurals.select(vars.count)}`) ?? lookup(`${key}.other`);
  s ??= lookup(key) ?? key;
  return s.replace(/\{(\w+)\}/g, (m, name) => (Object.hasOwn(vars, name) ? String(vars[name]) : m));
}

/** Parse .diary/labels.json text (null = no file). Never throws. */
export function parseLabels(text) {
  if (text == null) return { overrides: {}, error: null };
  try {
    const v = JSON.parse(text);
    if (!v || typeof v !== 'object' || Array.isArray(v)) return { overrides: {}, error: 'expected a JSON object of "key": "text" pairs' };
    return { overrides: v, error: null };
  } catch (e) {
    return { overrides: {}, error: e.message };
  }
}
