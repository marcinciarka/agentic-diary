// The encrypted vault.
//
// On disk (all of it safe to publish):
//   vault/vault.json   plaintext marker: {"format":"agentic-diary","version":1}
//   vault/keycheck     encrypted blob used to detect a wrong key early
//   vault/m/<id>       encrypted metadata, one per file or folder (path, type, dates, ...)
//   vault/d/<id>       encrypted file contents
//
// Ids are random and unrelated to paths. Metadata blobs are padded to one
// fixed size, so names, types and file-vs-folder are not visible. Every write
// creates a new metadata blob AND a new content blob with fresh random ids and
// deletes the old ones in the same commit, so git merges between devices are
// conflict-free. Commits therefore link the old and new blobs of an edited
// file, and a rename or move rewrites only metadata blobs (one per item in a
// moved folder), so renames, edits and folder sizes can be told apart. What
// remains visible: the number of blobs, approximate content sizes, and which
// blobs a commit added/removed.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  encryptBlob, decryptBlob, parseKey, generateKey, randomId, looksLikeBlob, DecryptError,
} from './crypto.js';
import { normalizePath, dirname, basename, isWithin, ancestors, PathError } from './paths.js';
import { mimeFor, isText } from './mime.js';
import { DEFAULT_TRANSCRIPT_PATH } from './transcript.js';

export const FORMAT = { format: 'agentic-diary', version: 1 };
export const SETTINGS_DIR = '.diary';
export const CONFIG_PATH = '.diary/config.json';
export const INSTRUCTIONS_PATH = '.diary/instructions.md';
const ID_RE = /^[0-9a-f]{32}$/;
const META_PAD = 2048; // every metadata blob has exactly this padded size
export const DATA_PAD = 4096; // minimum padded size of data blobs; a Padmé size, so looksLikeBlob() holds
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?Z$/;

/** Reject decrypted metadata that does not have the expected shape. */
export function validateMeta(m) {
  if (!m || typeof m !== 'object' || Array.isArray(m)) throw new Error('metadata is not an object');
  if (m.kind !== 'file' && m.kind !== 'folder') throw new Error('bad kind');
  if (typeof m.path !== 'string' || normalizePath(m.path) !== m.path) throw new Error('bad path');
  for (const k of ['created', 'updated']) {
    if (typeof m[k] !== 'string' || !ISO_RE.test(m[k])) throw new Error(`bad ${k}`);
  }
  if (m.kind === 'file') {
    if (typeof m.blob !== 'string' || !ID_RE.test(m.blob)) throw new Error('bad blob id');
    if (typeof m.rev !== 'string' || !ID_RE.test(m.rev)) throw new Error('bad rev');
    if (!Number.isSafeInteger(m.size) || m.size < 0) throw new Error('bad size');
    if (typeof m.mime !== 'string' || m.mime.length > 100) throw new Error('bad mime');
  }
  return m;
}
// Only encrypted blobs and the format marker may ever be committed from the vault.
export const VAULT_GITIGNORE = `*
!.gitignore
!vault.json
!keycheck
!m/
!d/
!m/[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]
!d/[0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f][0-9a-f]
!m/.gitkeep
!d/.gitkeep
.tmp-*
`;

export class VaultError extends Error {
  constructor(message, code = 'error') {
    super(message);
    this.code = code;
  }
}

export function projectRoot() {
  return path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
}

export function defaultVaultDir() {
  return process.env.DIARY_VAULT ? path.resolve(process.env.DIARY_VAULT) : path.join(projectRoot(), 'vault');
}

function nowIso() {
  return new Date().toISOString();
}

/** Write a file atomically (temp file in the same dir + rename). */
function atomicWrite(dir, file, data) {
  const tmp = path.join(dir, `.tmp-${crypto.randomBytes(8).toString('hex')}`);
  const fd = fs.openSync(tmp, 'wx', 0o644);
  try {
    fs.writeSync(fd, data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
}

function defaultConfig() {
  let timezone = 'UTC';
  try {
    timezone = Intl.DateTimeFormat().resolvedOptions().timeZone || 'UTC';
  } catch { /* ignore */ }
  return {
    dailyPath: 'journal/{YYYY}/{MM}/{YYYY}-{MM}-{DD}.md',
    timezone,
    locale: 'en-GB',
    recentDays: 7,
    transcripts: { enabled: false, path: DEFAULT_TRANSCRIPT_PATH },
  };
}

export const DEFAULT_INSTRUCTIONS = `# Personal instructions for the diary agent

This file is encrypted like the rest of the diary. The agent reads it with
\`diary context\` before writing anything. Edit it to taste.

## About me
- (Who you are, people who often appear in entries, anything the agent should know.)

## How to write entries
- Write in the first person, in my voice. Keep my wording; fix only obvious typos.
- Do not invent facts. If something is unclear, ask me.
- Add the time (HH:MM) as a small heading before each new note in a daily entry.

## Organisation
- Daily notes go to the daily entry (see \`.diary/config.json\` → dailyPath).
- Photos go next to the entry that mentions them.

## Language
- Write in the language I use when talking to you.
`;

export class Vault {
  /**
   * @param {string} dir vault directory
   * @param {Buffer} key 32-byte master key
   */
  constructor(dir, key) {
    this.dir = dir;
    this.key = key;
    this.cache = new Map(); // meta id -> { mtimeMs, size, meta }
  }

  // ---------------------------------------------------------------- lifecycle

  static exists(dir = defaultVaultDir()) {
    return fs.existsSync(path.join(dir, 'vault.json'));
  }

  /** Create a new vault. Returns the new key string (show it to the user once). */
  static init(dir = defaultVaultDir(), keyString = generateKey()) {
    if (Vault.exists(dir)) throw new VaultError(`A vault already exists at ${dir}.`, 'exists');
    const key = parseKey(keyString);
    fs.mkdirSync(path.join(dir, 'm'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'd'), { recursive: true });
    for (const sub of ['m', 'd']) fs.writeFileSync(path.join(dir, sub, '.gitkeep'), '');
    fs.writeFileSync(path.join(dir, 'vault.json'), JSON.stringify(FORMAT, null, 2) + '\n');
    fs.writeFileSync(path.join(dir, '.gitignore'), VAULT_GITIGNORE);
    const v = new Vault(dir, key);
    v._writeKeycheck();
    v.writeFile(CONFIG_PATH, Buffer.from(JSON.stringify(defaultConfig(), null, 2) + '\n'));
    v.writeFile(INSTRUCTIONS_PATH, Buffer.from(DEFAULT_INSTRUCTIONS));
    return keyString;
  }

  /** Open an existing vault and verify the key. */
  static open(dir = defaultVaultDir(), keyString = process.env.DIARY_KEY) {
    if (!Vault.exists(dir)) {
      throw new VaultError(`No vault found at ${dir}. Run "diary init" first.`, 'novault');
    }
    let format;
    try {
      format = JSON.parse(fs.readFileSync(path.join(dir, 'vault.json'), 'utf8'));
    } catch {
      throw new VaultError('vault/vault.json is unreadable.', 'format');
    }
    if (format.format !== FORMAT.format || format.version !== FORMAT.version) {
      throw new VaultError(`Unsupported vault format ${JSON.stringify(format)}.`, 'format');
    }
    if (!keyString) {
      throw new VaultError('No diary key: set DIARY_KEY to your key (adk1-…), or DIARY_KEY_FILE to the path of a file containing it.', 'nokey');
    }
    const key = parseKey(keyString);
    const v = new Vault(dir, key);
    try {
      decryptBlob(key, 'keycheck', 'vault', fs.readFileSync(path.join(dir, 'keycheck')));
    } catch (e) {
      if (e instanceof DecryptError) throw new VaultError('Wrong diary key for this vault.', 'badkey');
      throw e;
    }
    return v;
  }

  _writeKeycheck(dir = this.dir) {
    const payload = Buffer.from(JSON.stringify({ ...FORMAT, check: 'ok' }));
    atomicWrite(dir, path.join(dir, 'keycheck'), encryptBlob(this.key, 'keycheck', 'vault', payload));
  }

  /** Best-effort wipe of the key from memory. */
  close() {
    this.key.fill(0);
    this.cache.clear();
  }

  // ---------------------------------------------------------------- low level

  _metaFile(id) {
    return path.join(this.dir, 'm', id);
  }

  _dataFile(id) {
    return path.join(this.dir, 'd', id);
  }

  _writeMeta(id, meta) {
    validateMeta(meta);
    const blob = encryptBlob(this.key, 'meta', id, Buffer.from(JSON.stringify(meta)), { minPadded: META_PAD });
    atomicWrite(path.join(this.dir, 'm'), this._metaFile(id), blob);
    const st = fs.statSync(this._metaFile(id));
    this.cache.set(id, { mtimeMs: st.mtimeMs, size: st.size, meta: { ...meta, id } });
  }

  /** Store `meta` under a fresh id and delete the old metadata blob. */
  _replaceMeta(oldId, meta) {
    const id = randomId();
    this._writeMeta(id, meta);
    if (oldId) this._deleteMeta(oldId);
    return id;
  }

  _deleteMeta(id) {
    fs.rmSync(this._metaFile(id), { force: true });
    this.cache.delete(id);
  }

  _writeData(data) {
    const id = randomId();
    atomicWrite(path.join(this.dir, 'd'), this._dataFile(id), encryptBlob(this.key, 'data', id, data, { minPadded: DATA_PAD }));
    return id;
  }

  _readData(id) {
    let blob;
    try {
      blob = fs.readFileSync(this._dataFile(id));
    } catch {
      throw new VaultError('File contents are missing from the vault (not synced yet?).', 'missing');
    }
    return decryptBlob(this.key, 'data', id, blob);
  }

  /**
   * Delete the contents of removed or replaced files, unless a remaining file
   * still uses them: after a git merge two files can share one data blob (the
   * same file moved to different names on two devices).
   */
  _dropData(blobs) {
    const used = new Set(this._loadMetas().map((m) => m.blob));
    for (const b of blobs) if (!used.has(b)) fs.rmSync(this._dataFile(b), { force: true });
  }

  /** Load all metadata, decrypting only what changed since last call. */
  _loadMetas() {
    const mdir = path.join(this.dir, 'm');
    const seen = new Set();
    for (const name of fs.readdirSync(mdir)) {
      if (!ID_RE.test(name)) continue;
      seen.add(name);
      const file = path.join(mdir, name);
      let st;
      try {
        st = fs.statSync(file);
      } catch {
        continue;
      }
      const c = this.cache.get(name);
      if (c && c.mtimeMs === st.mtimeMs && c.size === st.size) continue;
      try {
        const meta = validateMeta(JSON.parse(decryptBlob(this.key, 'meta', name, fs.readFileSync(file)).toString('utf8')));
        this.cache.set(name, { mtimeMs: st.mtimeMs, size: st.size, meta: { ...meta, id: name } });
      } catch (e) {
        // A corrupt or foreign meta blob must not break the whole diary.
        this.cache.set(name, { mtimeMs: st.mtimeMs, size: st.size, meta: null, error: e.message });
      }
    }
    for (const id of this.cache.keys()) if (!seen.has(id)) this.cache.delete(id);
    return [...this.cache.values()].filter((c) => c.meta).map((c) => c.meta);
  }

  /**
   * Repair inconsistencies that can appear when two devices edit concurrently
   * and git merges both sides: duplicate paths, or a file where a folder is.
   */
  _resolveConflicts(metas) {
    const byPath = new Map();
    let changed = false;
    // Newest first wins.
    const sorted = [...metas].sort((a, b) => (b.updated || '').localeCompare(a.updated || '') || a.id.localeCompare(b.id));
    const folderPaths = new Set();
    for (const m of sorted) {
      if (m.kind === 'folder') folderPaths.add(m.path);
      else for (const a of ancestors(m.path)) folderPaths.add(a);
    }
    for (const m of sorted) {
      const clash = byPath.get(m.path);
      if (m.kind === 'folder') {
        if (clash && clash.kind === 'folder') {
          this._deleteMeta(m.id);
          changed = true;
          continue;
        }
        if (!clash) byPath.set(m.path, m);
        continue;
      }
      if (clash && clash.blob === m.blob) {
        // Both devices gave the same file this path (the same move, or both
        // named the same conflict copy): one file, not a new conflict.
        try {
          this._deleteMeta(m.id);
        } catch { /* read-only checkout: list() shows one of them */ }
        changed = true;
        continue;
      }
      if (clash || folderPaths.has(m.path)) {
        const ext = /\.[^./]+$/.exec(m.path)?.[0] || '';
        const base = ext ? m.path.slice(0, -ext.length) : m.path;
        let p;
        for (let n = 1; ; n++) {
          p = `${base} (conflict ${m.id.slice(0, 6)}${n > 1 ? ' ' + n : ''})${ext}`;
          if (!byPath.has(p) && !folderPaths.has(p)) break;
        }
        const meta = { ...m, path: p };
        delete meta.id;
        try {
          this._replaceMeta(m.id, meta);
        } catch { /* read-only checkout: just show the renamed path */ }
        byPath.set(p, { ...m, path: p });
        changed = true;
      } else byPath.set(m.path, m);
    }
    return changed ? this._loadMetas() : metas;
  }

  // ---------------------------------------------------------------- queries

  /**
   * All entries (files and folders), sorted by path. Folders implied by file
   * paths are included even without their own metadata.
   */
  list() {
    const metas = this._resolveConflicts(this._loadMetas());
    const out = new Map();
    for (const m of metas) out.set(m.path, m);
    for (const m of metas) {
      for (const a of ancestors(m.path)) {
        if (!out.has(a)) out.set(a, { kind: 'folder', path: a, implicit: true });
      }
    }
    return [...out.values()].sort((a, b) => a.path.localeCompare(b.path));
  }

  /** Every readable metadata entry as stored, with its blob id (for history). */
  metas() {
    return this._loadMetas();
  }

  /** Metadata blobs that could not be decrypted (for `diary verify`). */
  brokenMetas() {
    this._loadMetas();
    return [...this.cache.entries()].filter(([, c]) => !c.meta).map(([id, c]) => ({ id, error: c.error }));
  }

  stat(p) {
    const np = normalizePath(p, { allowRoot: true });
    if (np === '') return { kind: 'folder', path: '' };
    return this.list().find((e) => e.path === np) || null;
  }

  _fileMeta(p) {
    const np = normalizePath(p);
    const metas = this._loadMetas();
    return metas.find((m) => m.path === np && m.kind === 'file') || null;
  }

  readFile(p) {
    const meta = this._fileMeta(p);
    if (!meta) {
      const st = this.stat(p);
      if (st && st.kind === 'folder') throw new VaultError(`"${st.path}" is a folder.`, 'isfolder');
      throw new VaultError(`No such file: ${normalizePath(p)}`, 'notfound');
    }
    return { meta, data: this._readData(meta.blob) };
  }

  readText(p) {
    return this.readFile(p).data.toString('utf8');
  }

  // ---------------------------------------------------------------- mutations

  _assertCanPlaceFile(np) {
    const entries = this.list();
    const existing = entries.find((e) => e.path === np);
    if (existing && existing.kind === 'folder') throw new VaultError(`"${np}" is a folder.`, 'isfolder');
    for (const a of ancestors(np)) {
      const e = entries.find((x) => x.path === a);
      if (e && e.kind === 'file') throw new VaultError(`"${a}" is a file, not a folder.`, 'notfolder');
    }
  }

  _ensureFolders(np) {
    const metas = this._loadMetas();
    const have = new Set(metas.filter((m) => m.kind === 'folder').map((m) => m.path));
    for (const a of ancestors(np)) {
      if (!have.has(a)) {
        const t = nowIso();
        this._writeMeta(randomId(), { v: 1, kind: 'folder', path: a, created: t, updated: t });
      }
    }
  }

  /**
   * Create or replace a file.
   * @param {object} [opts]
   * @param {string} [opts.baseRev] fail with code "conflict" if the file changed since this rev
   * @param {boolean} [opts.createOnly] fail with code "exists" if the file exists
   */
  writeFile(p, data, opts = {}) {
    const np = normalizePath(p);
    if (!Buffer.isBuffer(data)) data = Buffer.from(data);
    this._assertCanPlaceFile(np);
    const existing = this._fileMeta(np);
    if (existing && opts.createOnly) throw new VaultError(`File already exists: ${np}`, 'exists');
    if (opts.baseRev && (!existing || existing.rev !== opts.baseRev)) {
      throw new VaultError(`"${np}" was changed elsewhere since you opened it.`, 'conflict');
    }
    this._ensureFolders(np);
    const blob = this._writeData(data);
    const t = nowIso();
    const meta = {
      v: 1,
      kind: 'file',
      path: np,
      mime: mimeFor(np),
      size: data.length,
      blob,
      rev: randomId(),
      created: existing?.created || t,
      updated: t,
    };
    const id = this._replaceMeta(existing?.id, meta);
    if (existing) this._dropData([existing.blob]);
    return { ...meta, id };
  }

  /** Append text to a file (creating it if needed). */
  appendText(p, text, { separator = '\n\n' } = {}) {
    const np = normalizePath(p);
    const existing = this._fileMeta(np);
    let body = text;
    if (existing) {
      const old = this._readData(existing.blob).toString('utf8');
      body = old.length ? old.replace(/\s*$/, '') + separator + text : text;
    }
    if (!body.endsWith('\n')) body += '\n';
    return this.writeFile(np, Buffer.from(body, 'utf8'));
  }

  mkdir(p) {
    const np = normalizePath(p);
    const st = this.stat(np);
    if (st && st.kind === 'file') throw new VaultError(`"${np}" is a file.`, 'exists');
    this._assertCanPlaceFile(np + '/x'); // ancestors must not be files
    this._ensureFolders(np + '/x');
    return this.stat(np);
  }

  /** Move/rename a file or folder. */
  move(from, to, { overwrite = false } = {}) {
    const src = normalizePath(from);
    let dst = normalizePath(to);
    const entries = this.list();
    const srcEntry = entries.find((e) => e.path === src);
    if (!srcEntry) throw new VaultError(`No such file or folder: ${src}`, 'notfound');
    const dstEntry = entries.find((e) => e.path === dst);
    // Moving into an existing folder keeps the name: mv a.md folder  ->  folder/a.md
    if (dstEntry && dstEntry.kind === 'folder' && srcEntry.kind === 'file') {
      dst = dst + '/' + basename(src);
    } else if (dstEntry && dstEntry.kind === 'folder' && srcEntry.kind === 'folder' && dst !== src) {
      dst = dst + '/' + basename(src);
    }
    if (dst === src) return;
    if (srcEntry.kind === 'folder' && isWithin(dst, src)) {
      throw new VaultError('Cannot move a folder into itself.', 'invalid');
    }
    const metas = this._loadMetas();
    if (srcEntry.kind === 'file') {
      const clash = metas.find((m) => m.path === dst);
      if (clash && !(clash.kind === 'file' && overwrite)) {
        throw new VaultError(`Destination exists: ${dst}`, 'exists');
      }
      this._assertCanPlaceFile(dst);
      this._ensureFolders(dst);
      const m = metas.find((x) => x.path === src && x.kind === 'file');
      if (clash) this.remove(dst);
      this._rewritePath(m, dst);
      return;
    }
    // Folder: every descendant moves. Destination must not already exist.
    if (entries.some((e) => isWithin(e.path, dst))) throw new VaultError(`Destination exists: ${dst}`, 'exists');
    this._assertCanPlaceFile(dst + '/x');
    const srcHasFolderMeta = metas.some((m) => m.path === src && m.kind === 'folder');
    // Ancestors of dst only: dst itself comes from the moved folder entry.
    if (srcHasFolderMeta) this._ensureFolders(dst);
    else this._ensureFolders(dst + '/x');
    for (const m of metas) {
      if (isWithin(m.path, src)) this._rewritePath(m, dst + m.path.slice(src.length));
    }
  }

  _rewritePath(m, newPath) {
    const meta = { ...m, path: newPath, updated: nowIso() };
    if (meta.kind === 'file') {
      meta.mime = mimeFor(newPath);
      meta.rev = randomId();
    }
    delete meta.id;
    delete meta.implicit;
    this._replaceMeta(m.id, meta);
  }

  /** Delete a file, or a folder (recursive: true required if not empty). */
  remove(p, { recursive = false } = {}) {
    const np = normalizePath(p);
    const entries = this.list();
    const e = entries.find((x) => x.path === np);
    if (!e) throw new VaultError(`No such file or folder: ${np}`, 'notfound');
    const metas = this._loadMetas();
    if (e.kind === 'file') {
      const m = metas.find((x) => x.path === np && x.kind === 'file');
      this._deleteMeta(m.id);
      this._dropData([m.blob]);
      return;
    }
    const inside = metas.filter((m) => isWithin(m.path, np));
    if (!recursive && inside.some((m) => m.path !== np)) {
      throw new VaultError(`Folder is not empty: ${np} (use recursive delete)`, 'notempty');
    }
    for (const m of inside) this._deleteMeta(m.id);
    this._dropData(inside.filter((m) => m.kind === 'file').map((m) => m.blob));
  }

  /**
   * Case-insensitive full-text search over text files. A file matches when it
   * contains every word of the query (in any order); the lines containing any
   * of the words are returned. With regex: true the query is one pattern.
   */
  search(query, { folder = '', limit = 200, regex = false } = {}) {
    if (!query || !query.trim()) return [];
    const re = regex ? new RegExp(query, 'i') : null;
    const words = regex ? [] : [...new Set(query.toLowerCase().split(/\s+/).filter(Boolean))];
    const results = [];
    for (const e of this.list()) {
      if (e.kind !== 'file' || !isText(e.mime) || !isWithin(e.path, folder)) continue;
      let text;
      try {
        text = this._readData(e.blob).toString('utf8');
      } catch {
        continue;
      }
      const lower = text.toLowerCase();
      const pathLower = e.path.toLowerCase();
      if (!re) {
        if (!words.every((w) => lower.includes(w) || pathLower.includes(w))) continue;
        if (words.some((w) => pathLower.includes(w))) results.push({ path: e.path, line: 0, snippet: e.path });
      }
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        const l = lines[i].toLowerCase();
        if (re ? re.test(lines[i]) : words.some((w) => l.includes(w))) {
          results.push({ path: e.path, line: i + 1, snippet: lines[i].trim().slice(0, 300) });
          if (results.length >= limit) return results;
        }
      }
    }
    return results;
  }

  // ---------------------------------------------------------------- settings

  config() {
    const def = defaultConfig();
    try {
      return { ...def, ...JSON.parse(this.readText(CONFIG_PATH)) };
    } catch {
      return def;
    }
  }

  instructions() {
    try {
      return this.readText(INSTRUCTIONS_PATH);
    } catch {
      return '';
    }
  }

  // ---------------------------------------------------------------- maintenance

  /**
   * Check every blob decrypts and every metadata entry points at existing
   * content. With fix: true, delete orphaned content blobs and temp files.
   */
  verify({ fix = false } = {}) {
    const problems = [];
    const broken = this.brokenMetas();
    for (const b of broken) problems.push(`metadata m/${b.id}: ${b.error}`);
    const metas = this._loadMetas();
    const referenced = new Set();
    for (const m of metas) {
      if (m.kind !== 'file') continue;
      referenced.add(m.blob);
      try {
        const data = this._readData(m.blob);
        if (data.length !== m.size) problems.push(`${m.path}: size mismatch`);
      } catch (e) {
        problems.push(`${m.path}: ${e.message}`);
      }
    }
    const orphans = [];
    for (const name of fs.readdirSync(path.join(this.dir, 'd'))) {
      if (ID_RE.test(name) && !referenced.has(name)) orphans.push(name);
    }
    const temps = [];
    for (const sub of ['', 'm', 'd']) {
      for (const name of fs.readdirSync(path.join(this.dir, sub))) {
        if (name.startsWith('.tmp-')) temps.push(path.join(this.dir, sub, name));
      }
    }
    // Content referenced by metadata we cannot decrypt (e.g. written under
    // another key) would look orphaned: never delete in that situation.
    const safeToDeleteOrphans = broken.length === 0;
    if (fix) {
      if (safeToDeleteOrphans) for (const o of orphans) fs.rmSync(this._dataFile(o), { force: true });
      for (const t of temps) fs.rmSync(t, { force: true });
    }
    return { files: metas.filter((m) => m.kind === 'file').length, problems, orphans, temps, orphansKept: fix && !safeToDeleteOrphans };
  }

  /**
   * Re-encrypt everything under a new key. Builds a complete new vault next to
   * the old one and swaps directories at the end, so a crash never leaves a
   * vault encrypted with two keys.
   */
  rotateKey(newKeyString = generateKey(), { log = () => {}, skipBroken = false } = {}) {
    const newKey = parseKey(newKeyString);
    const broken = this.brokenMetas();
    if (broken.length && skipBroken) {
      log(`warning: dropping ${broken.length} metadata blob(s) that cannot be decrypted with the current key.`);
    } else if (broken.length) {
      throw new VaultError(
        `${broken.length} metadata blob(s) cannot be decrypted with this key (written under another key?). ` +
        'Run "diary recover --old-key-file <file>" first, or "diary rotate-key --skip-broken" to drop them.', 'broken');
    }
    const parent = path.dirname(this.dir);
    const tmpDir = path.join(parent, `.vault-rotate-${crypto.randomBytes(6).toString('hex')}`);
    const skipped = [];
    try {
      fs.mkdirSync(path.join(tmpDir, 'm'), { recursive: true });
      fs.mkdirSync(path.join(tmpDir, 'd'), { recursive: true });
      for (const sub of ['m', 'd']) fs.writeFileSync(path.join(tmpDir, sub, '.gitkeep'), '');
      fs.writeFileSync(path.join(tmpDir, 'vault.json'), JSON.stringify(FORMAT, null, 2) + '\n');
      fs.writeFileSync(path.join(tmpDir, '.gitignore'), VAULT_GITIGNORE);
      const target = new Vault(tmpDir, newKey);
      target._writeKeycheck();
      for (const m of this._loadMetas()) {
        const meta = { ...m };
        delete meta.id;
        if (m.kind === 'file') {
          let data;
          try {
            data = this._readData(m.blob);
          } catch (e) {
            // Do not let one missing/corrupt blob block an emergency rotation.
            skipped.push(m.path);
            log(`warning: skipped ${m.path}: ${e.message}`);
            continue;
          }
          meta.blob = target._writeData(data);
          data.fill(0);
        }
        target._writeMeta(randomId(), meta);
      }
    } catch (e) {
      fs.rmSync(tmpDir, { recursive: true, force: true });
      throw e;
    }
    const old = path.join(parent, `.vault-old-${crypto.randomBytes(6).toString('hex')}`);
    fs.renameSync(this.dir, old);
    fs.renameSync(tmpDir, this.dir);
    fs.rmSync(old, { recursive: true, force: true });
    this.key.fill(0);
    this.key = newKey;
    this.cache.clear();
    return { key: newKeyString, skipped };
  }

  /**
   * Re-encrypt blobs that were written under an older key (e.g. by a device
   * that had not yet received a rotated key) so they become readable again.
   */
  recoverForeign(oldKeyString) {
    const oldKey = parseKey(oldKeyString);
    const recovered = [];
    const duplicates = [];
    const current = new Map(this._loadMetas().map((m) => [m.path, m]));
    const dropForeign = (id, meta) => {
      fs.rmSync(this._metaFile(id), { force: true });
      if (meta.kind === 'file') fs.rmSync(this._dataFile(meta.blob), { force: true });
    };
    try {
      for (const { id } of this.brokenMetas()) {
        let meta;
        try {
          meta = validateMeta(JSON.parse(decryptBlob(oldKey, 'meta', id, fs.readFileSync(this._metaFile(id))).toString('utf8')));
        } catch {
          continue; // not from that key either
        }
        let data = null;
        if (meta.kind === 'file') {
          try {
            data = decryptBlob(oldKey, 'data', meta.blob, fs.readFileSync(this._dataFile(meta.blob)));
          } catch {
            continue;
          }
        }
        const cur = current.get(meta.path);
        if (cur) {
          // Same item already present (e.g. a stale copy from before the
          // rotation): identical content is simply dropped.
          const same = cur.kind === meta.kind && (meta.kind === 'folder' || this._readData(cur.blob).equals(data));
          if (same) {
            dropForeign(id, meta);
            duplicates.push(meta.path);
            continue;
          }
        }
        const copy = { ...meta };
        // Never let a recovered item replace a current one or become the
        // agent's active settings: keep it next to it under a new name.
        if (cur || isWithin(meta.path, SETTINGS_DIR)) {
          const ext = /\.[^./]+$/.exec(meta.path)?.[0] || '';
          const base = ext ? meta.path.slice(0, -ext.length) : meta.path;
          let n = 1;
          do copy.path = `${base} (recovered ${id.slice(0, 6)}${n > 1 ? ' ' + n : ''})${ext}`;
          while (current.has(copy.path) && ++n);
        }
        if (data) {
          copy.blob = this._writeData(data);
          data.fill(0);
        }
        this._replaceMeta(id, copy);
        if (meta.kind === 'file') fs.rmSync(this._dataFile(meta.blob), { force: true });
        current.set(copy.path, copy);
        recovered.push(copy.path);
      }
    } finally {
      oldKey.fill(0);
    }
    this.cache.clear();
    return { recovered, duplicates };
  }
}

/** Structural check of a vault directory without the key (pre-commit, CI). */
export function checkVaultFormat(dir = defaultVaultDir()) {
  const problems = [];
  if (!fs.existsSync(dir)) return { problems, files: 0 };
  let files = 0;
  const fixed = {
    'vault.json': JSON.stringify(FORMAT, null, 2) + '\n',
    '.gitignore': VAULT_GITIGNORE,
  };
  for (const [name, expected] of Object.entries(fixed)) {
    const full = path.join(dir, name);
    if (!fs.existsSync(full)) problems.push(`vault/${name} is missing`);
    else if (fs.readFileSync(full, 'utf8') !== expected) problems.push(`vault/${name} has unexpected content`);
  }
  for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
    const name = ent.name;
    const full = path.join(dir, name);
    if (name in fixed || name.startsWith('.tmp-')) continue;
    if (name === 'keycheck' && ent.isFile()) {
      if (!looksLikeBlob(fs.readFileSync(full))) problems.push('keycheck is not an encrypted blob');
      continue;
    }
    if ((name === 'm' || name === 'd') && ent.isDirectory()) {
      for (const f of fs.readdirSync(full, { withFileTypes: true })) {
        const rel = `vault/${name}/${f.name}`;
        if (f.name.startsWith('.tmp-')) continue;
        if (!f.isFile()) {
          problems.push(`${rel} is not a regular file`);
          continue;
        }
        if (f.name === '.gitkeep') {
          if (fs.statSync(path.join(full, f.name)).size !== 0) problems.push(`${rel} must be empty`);
          continue;
        }
        files++;
        if (!ID_RE.test(f.name)) problems.push(`unexpected file ${rel}`);
        else if (!looksLikeBlob(fs.readFileSync(path.join(full, f.name)))) problems.push(`${rel} is not an encrypted blob`);
      }
      continue;
    }
    problems.push(`unexpected ${ent.isDirectory() ? 'folder' : 'file'} vault/${name}`);
  }
  return { problems, files };
}

export { PathError, normalizePath, dirname, basename };
