# Vault format, version 1

This document specifies the on-disk format precisely enough to write an
independent decryptor. Nothing here is secret; the security rests entirely on
the key.

## Key

A single 256-bit random master key `K`, written as

```
adk1-<base64url(K), 43 characters, no padding>
```

`adk1` names the format version. Leading/trailing whitespace is ignored; any
other deviation (wrong length, non-canonical base64url) is rejected.

## Directory layout

```
vault/
  vault.json        {"format":"agentic-diary","version":1}   (plaintext)
  .gitignore        allow-list so only blobs can be committed (plaintext)
  keycheck          blob, kind "keycheck", id "vault"
  m/<id>            blob, kind "meta", id = file name  — one per file or folder
  d/<id>            blob, kind "data", id = file name  — file contents
  m/.gitkeep, d/.gitkeep
```

`<id>` is 128 random bits as 32 lowercase hex characters. Ids are unrelated to
paths or content. Temporary files (`.tmp-*`) may exist during writes and are
never committed.

## Blob

```
offset  length  field
0       4       magic "ADB1" (0x41 0x44 0x42 0x31)
4       32      salt   (random per blob)
36      12      nonce  (random per blob)
48      n       ciphertext (AES-256-GCM)
48+n    16      GCM tag
```

* Per-blob key: `Kb = HKDF-SHA256(ikm = K, salt = salt, info = "agentic-diary/v1/" + kind, L = 32)`.
* Associated data: `AAD = bytes[0..48) || UTF-8("agentic-diary/v1/" + kind + "/" + id)`.
  Renaming a blob, moving it between `m/` and `d/`, or editing the header makes
  authentication fail.
* Plaintext before encryption: `u32be(len) || payload || zero padding`, where
  the total size is `padme(len + 4)` (minimum 256 bytes; **metadata blobs are
  always padded to at least 2048 bytes**, so with paths limited to 1024 UTF-8
  bytes every metadata blob has the same size; **data blobs are padded to at
  least 4096 bytes**, so small files look alike; older data blobs may be as
  small as 256 bytes):

  ```
  padme(L): if L <= 256 return 256
            E = floor(log2 L); S = floor(log2 E) + 1
            m = 2^(E - S); return ceil(L / m) * m
  ```

  A valid blob therefore always has `size - 64 == padme(size - 64)`, which lets
  tools check the format without the key (`diary check`).

A fresh salt per blob means every blob is encrypted under a distinct key, so
random 96-bit nonces never risk reuse.

## Metadata payload (`m/<id>`)

UTF-8 JSON:

```json
{"v":1,"kind":"file","path":"journal/2026/11/2026-11-28.md",
 "mime":"text/markdown; charset=utf-8","size":1234,
 "blob":"<id of d/ blob>","rev":"<random hex>",
 "created":"2026-11-28T08:00:00.000Z","updated":"2026-11-28T09:15:00.000Z"}
```

```json
{"v":1,"kind":"folder","path":"journal/2026","created":"…","updated":"…"}
```

* `path` — `/`-separated, NFC, at most 1024 UTF-8 bytes, no empty, `.` or `..`
  segments, no control/invisible/bidi characters, no `\ : * ? " < > |`, no
  Windows reserved names. Readers reject metadata that violates the schema.
* `rev` changes on every write; the web UI uses it for optimistic locking.
* Folders implied by file paths are valid even without a folder entry.

## Data payload (`d/<id>`)

The raw file bytes. Each content write creates a new data blob AND a new metadata
blob, both with fresh ids, then deletes the previous ones in the same commit.
A commit that removes one blob and adds another of similar size links them, so
edits are visible. A rename or move rewrites only metadata blobs (one per item
in a moved folder), so renames, edits and folder sizes are distinguishable.

## Concurrent edits

Because ids are random, edits on two devices almost never touch the same file,
so git merges cleanly. If both sides create the same path, readers keep the
newest one at that path and rename the other to `name (conflict <id>).ext`. If
both entries name the same data blob (both devices moved the file there, or both
renamed the same conflict copy), readers keep only the newest entry. Two paths
can share a data blob after a merge, so delete a blob only when no entry names
it any more.

## Reserved paths

`.diary/config.json` (settings) and `.diary/instructions.md` (personal agent
instructions) are ordinary encrypted files at reserved paths.
