// Cryptographic primitives for agentic-diary.
//
// Design (see docs/FORMAT.md for the full specification):
//   * One 256-bit master key (DIARY_KEY), encoded as "adk1-" + base64url(32 bytes).
//   * Every blob gets a fresh 256-bit random salt. A per-blob key is derived with
//     HKDF-SHA256(master, salt, info = "agentic-diary/v1/<kind>").
//   * Payload is length-prefixed and zero-padded (Padmé) before encryption so the
//     ciphertext size leaks very little about the content size.
//   * AEAD: AES-256-GCM with a random 96-bit nonce. The header, the blob kind and
//     the blob id are bound as associated data, so blobs cannot be swapped,
//     renamed or have their header altered without detection.
//
// Only node:crypto is used: no third-party dependencies.

import crypto from 'node:crypto';

export const KEY_PREFIX = 'adk1-';
export const MAGIC = Buffer.from('ADB1', 'ascii');
const SALT_LEN = 32;
const NONCE_LEN = 12;
const TAG_LEN = 16;
export const HEADER_LEN = MAGIC.length + SALT_LEN + NONCE_LEN; // 48
export const MIN_BLOB_LEN = HEADER_LEN + 4 + TAG_LEN;
const MIN_PADDED = 256;

export class DiaryKeyError extends Error {}
export class DecryptError extends Error {}

/** Generate a new random master key string. */
export function generateKey() {
  return KEY_PREFIX + crypto.randomBytes(32).toString('base64url');
}

/**
 * Parse a key string into a 32-byte Buffer.
 * Whitespace around the key is tolerated (copy/paste), anything else is strict.
 */
export function parseKey(str) {
  if (typeof str !== 'string') throw new DiaryKeyError('No diary key provided.');
  const s = str.trim();
  if (!s.startsWith(KEY_PREFIX)) {
    throw new DiaryKeyError(`Invalid diary key: it must start with "${KEY_PREFIX}".`);
  }
  const body = s.slice(KEY_PREFIX.length);
  if (!/^[A-Za-z0-9_-]{43}$/.test(body)) {
    throw new DiaryKeyError('Invalid diary key: wrong length or characters (is it truncated, or does it contain extra characters?).');
  }
  const key = Buffer.from(body, 'base64url');
  if (key.length !== 32 || key.toString('base64url') !== body) {
    throw new DiaryKeyError('Invalid diary key: malformed encoding.');
  }
  return key;
}

/**
 * Padmé padding (Nikitin et al., "Reducing Metadata Leakage from Encrypted
 * Files and Communication with PURBs"): leaks O(log log n) bits of the length
 * with little overhead (at most 6.25% above 256 bytes, shrinking for larger sizes).
 */
export function padmeLength(len) {
  if (len <= MIN_PADDED) return MIN_PADDED;
  const e = Math.floor(Math.log2(len));
  const s = Math.floor(Math.log2(e)) + 1;
  const lastBits = e - s;
  const mask = 2 ** lastBits;
  return Math.ceil(len / mask) * mask;
}

function deriveBlobKey(master, salt, kind) {
  return Buffer.from(
    crypto.hkdfSync('sha256', master, salt, Buffer.from(`agentic-diary/v1/${kind}`, 'utf8'), 32),
  );
}

function aad(header, kind, id) {
  return Buffer.concat([header, Buffer.from(`agentic-diary/v1/${kind}/${id}`, 'utf8')]);
}

function checkKindId(kind, id) {
  if (!/^[a-z]+$/.test(kind)) throw new Error('invalid blob kind');
  if (!/^[a-z0-9-]{1,64}$/.test(id)) throw new Error('invalid blob id');
}

/**
 * Encrypt `plaintext` (Buffer) as a blob of the given kind and id.
 * @returns {Buffer}
 */
export function encryptBlob(master, kind, id, plaintext, { minPadded = MIN_PADDED } = {}) {
  checkKindId(kind, id);
  if (!Buffer.isBuffer(plaintext)) plaintext = Buffer.from(plaintext);
  if (plaintext.length > 0xffffffff - 4) throw new Error('file too large');
  const salt = crypto.randomBytes(SALT_LEN);
  const nonce = crypto.randomBytes(NONCE_LEN);
  const header = Buffer.concat([MAGIC, salt, nonce]);
  // minPadded must itself be a Padmé size so looksLikeBlob() stays valid.
  const size = Math.max(padmeLength(plaintext.length + 4), padmeLength(minPadded));
  const padded = Buffer.alloc(size); // zero-filled
  padded.writeUInt32BE(plaintext.length, 0);
  plaintext.copy(padded, 4);
  const blobKey = deriveBlobKey(master, salt, kind);
  try {
    const cipher = crypto.createCipheriv('aes-256-gcm', blobKey, nonce, { authTagLength: TAG_LEN });
    cipher.setAAD(aad(header, kind, id));
    const ct = Buffer.concat([cipher.update(padded), cipher.final()]);
    return Buffer.concat([header, ct, cipher.getAuthTag()]);
  } finally {
    blobKey.fill(0);
    padded.fill(0);
  }
}

/** Cheap structural check that does not need the key (used by hooks / CI). */
export function looksLikeBlob(buf) {
  return (
    Buffer.isBuffer(buf) &&
    buf.length >= MIN_BLOB_LEN &&
    buf.subarray(0, MAGIC.length).equals(MAGIC) &&
    // Ciphertext length must be a valid Padmé size.
    padmeLength(buf.length - HEADER_LEN - TAG_LEN) === buf.length - HEADER_LEN - TAG_LEN
  );
}

/**
 * Decrypt a blob. Throws DecryptError if the key is wrong or the data was
 * tampered with, renamed or truncated.
 * @returns {Buffer}
 */
export function decryptBlob(master, kind, id, blob) {
  checkKindId(kind, id);
  if (!Buffer.isBuffer(blob) || blob.length < MIN_BLOB_LEN || !blob.subarray(0, 4).equals(MAGIC)) {
    throw new DecryptError('Not an agentic-diary blob (bad header).');
  }
  const header = blob.subarray(0, HEADER_LEN);
  const salt = blob.subarray(MAGIC.length, MAGIC.length + SALT_LEN);
  const nonce = blob.subarray(MAGIC.length + SALT_LEN, HEADER_LEN);
  const ct = blob.subarray(HEADER_LEN, blob.length - TAG_LEN);
  const tag = blob.subarray(blob.length - TAG_LEN);
  const blobKey = deriveBlobKey(master, salt, kind);
  let padded;
  try {
    const decipher = crypto.createDecipheriv('aes-256-gcm', blobKey, nonce, { authTagLength: TAG_LEN });
    decipher.setAAD(aad(header, kind, id));
    decipher.setAuthTag(tag);
    padded = Buffer.concat([decipher.update(ct), decipher.final()]);
  } catch {
    throw new DecryptError('Decryption failed: wrong key or corrupted/tampered data.');
  } finally {
    blobKey.fill(0);
  }
  const len = padded.readUInt32BE(0);
  if (len > padded.length - 4) throw new DecryptError('Corrupted blob (bad length).');
  // Copy out so the padded buffer can be wiped.
  const out = Buffer.from(padded.subarray(4, 4 + len));
  padded.fill(0);
  return out;
}

/** Random object id: 128 bits, lowercase hex. */
export function randomId() {
  return crypto.randomBytes(16).toString('hex');
}

/** Random opaque token for sessions etc. */
export function randomToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('base64url');
}

/** Constant-time string comparison. */
export function safeEqual(a, b) {
  const ab = Buffer.from(String(a));
  const bb = Buffer.from(String(b));
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}
