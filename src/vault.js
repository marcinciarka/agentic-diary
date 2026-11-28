// The encrypted vault.
//
// On disk (all of it safe to publish):
//   vault/vault.json   plaintext marker: {"format":"agentic-diary","version":1}
//   vault/keycheck     encrypted blob used to detect a wrong key early
//   vault/m/<id>       encrypted metadata, one per file or folder (path, type, dates, ...)
//   vault/d/<id>       encrypted file contents
//
// Ids are random and unrelated to paths, so the repository reveals nothing
// about names, folders or which metadata belongs to which content blob.
// Every write creates new files with fresh random ids, which keeps git merges
// between devices conflict-free in almost all cases.

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import {
  encryptBlob, decryptBlob, parseKey, generateKey, randomId, looksLikeBlob, DecryptError,
} from './crypto.js';
import { normalizePath, dirname, basename, isWithin, ancestors, PathError } from './paths.js';
import { mimeFor, isText } from './mime.js';

export const FORMAT = { format: 'agentic-diary', version: 1 };
export const SETTINGS_DIR = '.diary';
export const CONFIG_PATH = '.diary/config.json';
export const INSTRUCTIONS_PATH = '.diary/instructions.md';
const ID_RE = /^[0-9a-f]{32}$/;
// Only encrypted blobs and the format marker may ever be committed from the vault.
const VAULT_GITIGNORE = `*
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
      throw new VaultError('DIARY_KEY is not set. Export your diary key first.', 'nokey');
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
    const blob = encryptBlob(this.key, 'meta', id, Buffer.from(JSON.stringify(meta)));
    atomicWrite(path.join(this.dir, 'm'), this._metaFile(id), blob);
    const st = fs.statSync(this._metaFile(id));
    this.cache.set(id, { mtimeMs: st.mtimeMs, size: st.size, meta: { ...meta, id } });
  }

  _deleteMeta(id) {
    fs.rmSync(this._metaFile(id), { force: true });
    this.cache.delete(id);
  }

  _writeData(data) {
    const id = randomId();
    atomicWrite(path.join(this.dir, 'd'), this._dataFile(id), encryptBlob(this.key, 'data', id, data));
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
        const meta = JSON.parse(decryptBlob(this.key, 'meta', name, fs.readFileSync(file)).toString('utf8'));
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
          this._writeMeta(m.id, meta);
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
    const id = existing?.id || randomId();
    this._writeMeta(id, meta);
    if (existing) fs.rmSync(this._dataFile(existing.blob), { force: true });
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
    this._writeMeta(m.id, meta);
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
      fs.rmSync(this._dataFile(m.blob), { force: true });
      return;
    }
    const inside = metas.filter((m) => isWithin(m.path, np));
    if (!recursive && inside.some((m) => m.path !== np)) {
      throw new VaultError(`Folder is not empty: ${np} (use recursive delete)`, 'notempty');
    }
    for (const m of inside) {
      this._deleteMeta(m.id);
      if (m.kind === 'file') fs.rmSync(this._dataFile(m.blob), { force: true });
    }
  }

  /** Case-insensitive full-text search over text files. */
  search(query, { folder = '', limit = 200, regex = false } = {}) {
    if (!query) return [];
    const re = regex ? new RegExp(query, 'i') : null;
    const q = query.toLowerCase();
    const results = [];
    for (const e of this.list()) {
      if (e.kind !== 'file' || !isText(e.mime) || !isWithin(e.path, folder)) continue;
      let text;
      try {
        text = this._readData(e.blob).toString('utf8');
      } catch {
        continue;
      }
      if (!re && e.path.toLowerCase().includes(q)) {
        results.push({ path: e.path, line: 0, snippet: e.path });
      }
      const lines = text.split('\n');
      for (let i = 0; i < lines.length; i++) {
        if (re ? re.test(lines[i]) : lines[i].toLowerCase().includes(q)) {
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
    if (fix) {
      for (const o of orphans) fs.rmSync(this._dataFile(o), { force: true });
      for (const t of temps) fs.rmSync(t, { force: true });
    }
    return { files: metas.filter((m) => m.kind === 'file').length, problems, orphans, temps };
  }

  /**
   * Re-encrypt everything under a new key. Builds a complete new vault next to
   * the old one and swaps directories at the end, so a crash never leaves a
   * vault encrypted with two keys.
   */
  rotateKey(newKeyString = generateKey()) {
    const newKey = parseKey(newKeyString);
    const parent = path.dirname(this.dir);
    const tmpDir = path.join(parent, `.vault-rotate-${crypto.randomBytes(6).toString('hex')}`);
    fs.mkdirSync(path.join(tmpDir, 'm'), { recursive: true });
    fs.mkdirSync(path.join(tmpDir, 'd'), { recursive: true });
    for (const sub of ['m', 'd']) fs.writeFileSync(path.join(tmpDir, sub, '.gitkeep'), '');
    fs.writeFileSync(path.join(tmpDir, 'vault.json'), JSON.stringify(FORMAT, null, 2) + '\n');
    fs.writeFileSync(path.join(tmpDir, '.gitignore'), VAULT_GITIGNORE);
    const broken = this.brokenMetas();
    if (broken.length) throw new VaultError('Vault has unreadable metadata; run "diary verify" first.', 'broken');
    const target = new Vault(tmpDir, newKey);
    target._writeKeycheck();
    for (const m of this._loadMetas()) {
      const meta = { ...m };
      delete meta.id;
      if (m.kind === 'file') {
        const data = this._readData(m.blob);
        meta.blob = target._writeData(data);
        data.fill(0);
      }
      target._writeMeta(randomId(), meta);
    }
    const old = path.join(parent, `.vault-old-${crypto.randomBytes(6).toString('hex')}`);
    fs.renameSync(this.dir, old);
    fs.renameSync(tmpDir, this.dir);
    fs.rmSync(old, { recursive: true, force: true });
    this.key.fill(0);
    this.key = newKey;
    this.cache.clear();
    return newKeyString;
  }
}

/** Structural check of a vault directory without the key (pre-commit, CI). */
export function checkVaultFormat(dir = defaultVaultDir()) {
  const problems = [];
  if (!fs.existsSync(dir)) return { problems, files: 0 };
  let files = 0;
  for (const name of fs.readdirSync(dir)) {
    const full = path.join(dir, name);
    if (name === 'vault.json' || name === '.gitignore' || name.startsWith('.tmp-')) continue;
    if (name === 'keycheck') {
      if (!looksLikeBlob(fs.readFileSync(full))) problems.push('keycheck is not an encrypted blob');
      continue;
    }
    if (name === 'm' || name === 'd') {
      for (const f of fs.readdirSync(full)) {
        if (f === '.gitkeep' || f.startsWith('.tmp-')) continue;
        files++;
        if (!ID_RE.test(f)) problems.push(`unexpected file vault/${name}/${f}`);
        else if (!looksLikeBlob(fs.readFileSync(path.join(full, f)))) {
          problems.push(`vault/${name}/${f} is not an encrypted blob`);
        }
      }
      continue;
    }
    problems.push(`unexpected file vault/${name}`);
  }
  return { problems, files };
}

export { PathError, normalizePath, dirname, basename };
