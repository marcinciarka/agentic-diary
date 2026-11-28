import { test, describe } from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import {
  generateKey, parseKey, encryptBlob, decryptBlob, looksLikeBlob, padmeLength, randomId, randomToken, safeEqual,
  DiaryKeyError, DecryptError, KEY_PREFIX, HEADER_LEN, MIN_BLOB_LEN, MAGIC,
} from '../src/crypto.js';

const master = () => crypto.randomBytes(32);

describe('keys', () => {
  test('generateKey has prefix, canonical length and is random', () => {
    const k = generateKey();
    assert.ok(k.startsWith(KEY_PREFIX));
    assert.equal(k.length, KEY_PREFIX.length + 43);
    assert.notEqual(generateKey(), k);
    assert.equal(parseKey(k).length, 32);
  });

  test('parseKey roundtrips and trims whitespace', () => {
    const k = generateKey();
    const buf = parseKey(k);
    assert.equal(KEY_PREFIX + buf.toString('base64url'), k);
    assert.deepEqual(parseKey(`  ${k}\n`), buf);
    assert.deepEqual(parseKey(`\t${k}\r\n`), buf);
  });

  test('parseKey rejects non-strings and missing prefix', () => {
    for (const bad of [undefined, null, 5, {}, Buffer.alloc(32)]) {
      assert.throws(() => parseKey(bad), DiaryKeyError);
    }
    const body = generateKey().slice(KEY_PREFIX.length);
    assert.throws(() => parseKey(body), DiaryKeyError);
    assert.throws(() => parseKey('ADK1-' + body), DiaryKeyError);
    assert.throws(() => parseKey(''), DiaryKeyError);
  });

  test('parseKey rejects wrong length', () => {
    const body = generateKey().slice(KEY_PREFIX.length);
    assert.throws(() => parseKey(KEY_PREFIX + body.slice(1)), DiaryKeyError);
    assert.throws(() => parseKey(KEY_PREFIX + body + 'A'), DiaryKeyError);
    assert.throws(() => parseKey(KEY_PREFIX), DiaryKeyError);
  });

  test('parseKey rejects bad characters', () => {
    const body = generateKey().slice(KEY_PREFIX.length);
    for (const c of ['+', '/', '=', ' ', '!', 'é']) {
      assert.throws(() => parseKey(KEY_PREFIX + body.slice(0, 42) + c), DiaryKeyError, `char ${c}`);
    }
    // inner whitespace is not tolerated
    assert.throws(() => parseKey(KEY_PREFIX + body.slice(0, 20) + ' ' + body.slice(21)), DiaryKeyError);
  });

  test('parseKey rejects non-canonical base64url (non-zero trailing bits)', () => {
    const canonical = KEY_PREFIX + 'A'.repeat(43);
    assert.deepEqual(parseKey(canonical), Buffer.alloc(32));
    assert.throws(() => parseKey(KEY_PREFIX + 'A'.repeat(42) + 'B'), DiaryKeyError);
  });
});

describe('encrypt/decrypt', () => {
  test('roundtrip for empty, small and large payloads', () => {
    const key = master();
    const big = crypto.randomBytes(5 * 1024 * 1024);
    for (const pt of [Buffer.alloc(0), Buffer.from('a'), Buffer.from('héllo wörld ✓'), crypto.randomBytes(1000), big]) {
      const id = randomId();
      const blob = encryptBlob(key, 'data', id, pt);
      assert.ok(blob.length >= pt.length);
      assert.ok(decryptBlob(key, 'data', id, blob).equals(pt));
    }
  });

  test('accepts strings as plaintext', () => {
    const key = master();
    const blob = encryptBlob(key, 'meta', 'abc', 'text');
    assert.equal(decryptBlob(key, 'meta', 'abc', blob).toString(), 'text');
  });

  test('wrong key fails with DecryptError', () => {
    const blob = encryptBlob(master(), 'data', 'id1', Buffer.from('secret'));
    assert.throws(() => decryptBlob(master(), 'data', 'id1', blob), DecryptError);
  });

  test('two encryptions of the same plaintext differ (random salt+nonce)', () => {
    const key = master();
    const a = encryptBlob(key, 'data', 'id1', Buffer.from('same'));
    const b = encryptBlob(key, 'data', 'id1', Buffer.from('same'));
    assert.ok(!a.equals(b));
    assert.equal(a.length, b.length);
    assert.ok(!a.subarray(4, 36).equals(b.subarray(4, 36)), 'salt differs');
  });

  test('blob starts with magic and has expected minimal length', () => {
    const blob = encryptBlob(master(), 'data', 'x', Buffer.alloc(0));
    assert.ok(blob.subarray(0, 4).equals(MAGIC));
    assert.equal(blob.length, HEADER_LEN + 256 + 16);
    assert.ok(blob.length >= MIN_BLOB_LEN);
  });

  test('tampering any single byte (header, ciphertext, tag) fails', () => {
    const key = master();
    const blob = encryptBlob(key, 'data', 'id1', Buffer.from('tamper me please'));
    assert.equal(decryptBlob(key, 'data', 'id1', blob).toString(), 'tamper me please');
    for (let i = 0; i < blob.length; i++) {
      const bad = Buffer.from(blob);
      bad[i] ^= 0x01;
      assert.throws(() => decryptBlob(key, 'data', 'id1', bad), DecryptError, `byte ${i}`);
    }
  });

  test('swapping id or kind fails (AAD binding)', () => {
    const key = master();
    const blob = encryptBlob(key, 'data', 'id1', Buffer.from('bound'));
    assert.throws(() => decryptBlob(key, 'data', 'id2', blob), DecryptError);
    assert.throws(() => decryptBlob(key, 'meta', 'id1', blob), DecryptError);
    assert.throws(() => decryptBlob(key, 'keycheck', 'id1', blob), DecryptError);
  });

  test('truncation and extension fail', () => {
    const key = master();
    const blob = encryptBlob(key, 'data', 'id1', Buffer.from('truncate'));
    for (const n of [0, 3, 4, 47, 48, MIN_BLOB_LEN - 1, MIN_BLOB_LEN, blob.length - 1, blob.length - 16]) {
      assert.throws(() => decryptBlob(key, 'data', 'id1', blob.subarray(0, n)), DecryptError, `len ${n}`);
    }
    assert.throws(() => decryptBlob(key, 'data', 'id1', Buffer.concat([blob, Buffer.from([0])])), DecryptError);
    assert.throws(() => decryptBlob(key, 'data', 'id1', 'not a buffer'), DecryptError);
  });

  test('rejects invalid kind / id', () => {
    const key = master();
    assert.throws(() => encryptBlob(key, 'Data', 'id', Buffer.alloc(1)));
    assert.throws(() => encryptBlob(key, 'da/ta', 'id', Buffer.alloc(1)));
    assert.throws(() => encryptBlob(key, 'data', '../x', Buffer.alloc(1)));
    assert.throws(() => encryptBlob(key, 'data', '', Buffer.alloc(1)));
    assert.throws(() => encryptBlob(key, 'data', 'a'.repeat(65), Buffer.alloc(1)));
    assert.throws(() => decryptBlob(key, 'data', 'BAD', Buffer.alloc(100)));
  });

  test('plaintext does not appear in the blob', () => {
    const key = master();
    const marker = 'DISTINCTIVE-MARKER-0123456789';
    const blob = encryptBlob(key, 'data', 'id1', Buffer.from(marker));
    assert.ok(!blob.includes(marker));
  });
});

describe('padme', () => {
  test('minimum is 256 and sizes never shrink', () => {
    assert.equal(padmeLength(0), 256);
    assert.equal(padmeLength(1), 256);
    assert.equal(padmeLength(256), 256);
    assert.ok(padmeLength(257) >= 257);
  });

  test('monotonic non-decreasing, >= input, idempotent', () => {
    let prev = 0;
    for (let n = 0; n < 20000; n++) {
      const p = padmeLength(n);
      assert.ok(p >= n, `p(${n})=${p}`);
      assert.ok(p >= prev, `monotonic at ${n}`);
      assert.equal(padmeLength(p), p, `idempotent at ${n}`);
      prev = p;
    }
    for (const n of [1e5, 1e6 + 1, 5e6, 5e7 + 3, 2 ** 31, 2 ** 32 - 5]) {
      assert.ok(padmeLength(n) >= n);
      assert.equal(padmeLength(padmeLength(n)), padmeLength(n));
    }
  });

  test('overhead is at most ~12% for big sizes', () => {
    for (const n of [1000, 4096, 10_000, 65_537, 100_000, 1_000_003, 5 * 1024 * 1024, 50_000_001, 2 ** 31 + 1]) {
      const p = padmeLength(n);
      assert.ok(p / n <= 1.125, `n=${n} p=${p} ratio=${p / n}`);
    }
    for (let n = 300; n < 5000; n += 7) assert.ok(padmeLength(n) / n <= 1.125);
  });

  test('blob payload is at least input + 4 (length prefix) and ciphertext is a padme size', () => {
    const key = master();
    for (const n of [0, 1, 251, 252, 253, 255, 256, 1000, 4093, 4096, 100_000]) {
      const blob = encryptBlob(key, 'data', 'id', crypto.randomBytes(n));
      const ctLen = blob.length - HEADER_LEN - 16;
      assert.ok(ctLen >= n + 4, `n=${n}`);
      assert.equal(ctLen, padmeLength(n + 4));
    }
  });

  test('same-size bucket hides exact length', () => {
    const key = master();
    const a = encryptBlob(key, 'data', 'id', Buffer.alloc(10));
    const b = encryptBlob(key, 'data', 'id', Buffer.alloc(200));
    assert.equal(a.length, b.length);
  });
});

describe('looksLikeBlob', () => {
  test('true for real blobs of all sizes', () => {
    const key = master();
    for (const n of [0, 5, 252, 253, 1000, 70_000, 1_000_000]) {
      assert.equal(looksLikeBlob(encryptBlob(key, 'data', 'id', crypto.randomBytes(n))), true, `n=${n}`);
    }
  });

  test('false for non-buffers, short, wrong magic, plaintext', () => {
    assert.equal(looksLikeBlob('ADB1'), false);
    assert.equal(looksLikeBlob(null), false);
    assert.equal(looksLikeBlob(Buffer.alloc(0)), false);
    assert.equal(looksLikeBlob(Buffer.from('ADB1')), false);
    assert.equal(looksLikeBlob(Buffer.from('hello world, this is plaintext '.repeat(30))), false);
    assert.equal(looksLikeBlob(crypto.randomBytes(1000)), false);
    // JPEG-like header
    assert.equal(looksLikeBlob(Buffer.concat([Buffer.from([0xff, 0xd8, 0xff, 0xe0]), Buffer.alloc(5000)])), false);
  });

  test('false when magic is right but the size is not a valid padme size', () => {
    const key = master();
    const blob = encryptBlob(key, 'data', 'id', Buffer.from('x'));
    assert.equal(looksLikeBlob(blob.subarray(0, blob.length - 1)), false);
    assert.equal(looksLikeBlob(Buffer.concat([blob, Buffer.from([1])])), false);
    // magic + junk of arbitrary length
    assert.equal(looksLikeBlob(Buffer.concat([MAGIC, Buffer.from('plaintext'.repeat(100))])), false);
    // wrong magic with right size
    const bad = Buffer.from(blob);
    bad[0] ^= 1;
    assert.equal(looksLikeBlob(bad), false);
  });
});

describe('misc helpers', () => {
  test('randomId is 32 lowercase hex and unique', () => {
    const a = randomId();
    assert.match(a, /^[0-9a-f]{32}$/);
    assert.notEqual(a, randomId());
  });
  test('randomToken is url-safe', () => {
    assert.match(randomToken(), /^[A-Za-z0-9_-]{43}$/);
    assert.notEqual(randomToken(), randomToken());
  });
  test('safeEqual', () => {
    assert.equal(safeEqual('abc', 'abc'), true);
    assert.equal(safeEqual('abc', 'abd'), false);
    assert.equal(safeEqual('abc', 'abcd'), false);
    assert.equal(safeEqual('', ''), true);
    assert.equal(safeEqual(1, '1'), true);
  });
});
