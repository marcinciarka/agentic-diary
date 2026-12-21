import { test } from 'node:test';
import assert from 'node:assert/strict';
import { safeAudioType, safeImageType, fileKind } from '../web/paths.js';
import { renderMarkdown } from '../web/markdown.js';
import { mimeFor } from '../src/mime.js';

test('safeAudioType: extension and stored type must agree', () => {
  assert.equal(safeAudioType('a/song.mp3'), 'audio/mpeg');
  assert.equal(safeAudioType('a/song.MP3', 'audio/mpeg'), 'audio/mpeg');
  assert.equal(safeAudioType('memo.m4a', 'audio/mp4'), 'audio/mp4');
  assert.equal(safeAudioType('memo.aac', 'audio/aac'), 'audio/aac');
  assert.equal(safeAudioType('x.wav', 'audio/wav'), 'audio/wav');
  assert.equal(safeAudioType('x.wav', 'audio/x-wav'), 'audio/wav');
  assert.equal(safeAudioType('x.ogg', 'audio/ogg'), 'audio/ogg');
  assert.equal(safeAudioType('x.oga'), 'audio/ogg');
  assert.equal(safeAudioType('x.opus'), 'audio/ogg');
  assert.equal(safeAudioType('x.flac', 'audio/flac'), 'audio/flac');
  // Mismatch either way: not played.
  assert.equal(safeAudioType('song.mp3', 'text/html'), null);
  assert.equal(safeAudioType('song.mp3', 'application/octet-stream'), null);
  assert.equal(safeAudioType('song.html', 'audio/mpeg'), null);
  assert.equal(safeAudioType('song.mp4', 'audio/mp4'), null);
  assert.equal(safeAudioType('song.mp3', 'video/mp4'), null);
  assert.equal(safeAudioType('notes.md'), null);
  assert.equal(safeAudioType('mp3'), null);
  // Audio is not an image and the other way round.
  assert.equal(safeImageType('song.mp3', 'audio/mpeg'), null);
  assert.equal(safeAudioType('pic.png', 'image/png'), null);
});

test('every audio type the web app plays is stored with a matching type by the server', () => {
  for (const ext of ['mp3', 'm4a', 'aac', 'wav', 'ogg', 'oga', 'opus', 'flac', 'weba']) {
    const p = 'rec/x.' + ext;
    assert.ok(safeAudioType(p, mimeFor(p)), ext);
    assert.equal(fileKind(p, mimeFor(p)), 'audio', ext);
  }
});

test('fileKind: only allow-listed audio is "audio"', () => {
  assert.equal(fileKind('song.mp3', 'audio/mpeg'), 'audio');
  assert.equal(fileKind('song.mp3'), 'audio');
  assert.equal(fileKind('memo.m4a', 'audio/mp4'), 'audio');
  assert.notEqual(fileKind('song.mp3', 'text/html'), 'audio');
  assert.equal(fileKind('song.flac', 'application/octet-stream'), 'other');
  assert.equal(fileKind('clip.mp4', 'video/mp4'), 'other');
  assert.equal(fileKind('pic.png', 'image/png'), 'image');
});

// Resolvers like the app's: allow-listed files in the diary only.
const meta = { 'a/song.mp3': 'audio/mpeg', 'a/fake.mp3': 'text/html', 'a/doc.pdf': 'application/pdf', 'a/pic.png': 'image/png' };
const resolve = (check) => (u) => {
  const p = 'a/' + u;
  return p in meta && check(p, meta[p]) ? '/api/file?path=' + encodeURIComponent(p) : null;
};
const opts = {
  resolveLink: (u) => ({ href: '#/a/' + u, external: false }),
  resolveImage: resolve(safeImageType),
  resolveAudio: resolve(safeAudioType),
};
const md = (s, o = opts) => renderMarkdown(s, o).trim();

test('image syntax on an audio file renders a player with a caption', () => {
  assert.equal(md('![Morning walk](song.mp3)'),
    '<p><span class="md-audio"><audio controls preload="none" src="/api/file?path=a%2Fsong.mp3" aria-label="Morning walk"></audio>' +
    '<span class="md-audio-caption">Morning walk</span></span></p>');
  const out = md('![](song.mp3 "t")');
  assert.ok(out.includes('<audio controls preload="none" src="/api/file?path=a%2Fsong.mp3" title="t"></audio>'), out);
  assert.ok(!out.includes('md-audio-caption'), out);
  assert.ok(!/autoplay/.test(md('![x](song.mp3)')));
});

test('caption text is escaped', () => {
  const out = md('![<b onclick="x">"q"</b>](song.mp3)');
  assert.ok(!out.includes('<b'), out);
  assert.ok(out.includes('aria-label="&lt;b onclick=&quot;x&quot;&gt;&quot;q&quot;&lt;/b&gt;"'), out);
});

test('a plain link to an audio file stays a link', () => {
  assert.equal(md('[listen](song.mp3)'), '<p><a href="#/a/song.mp3">listen</a></p>');
});

test('image syntax on a non-audio, non-image file is blocked', () => {
  assert.equal(md('![x](doc.pdf)'), '<p><span class="md-blocked-image">[image: x]</span></p>');
  assert.equal(md('![x](fake.mp3)'), '<p><span class="md-blocked-image">[image: x]</span></p>');
  assert.equal(md('![x](missing.mp3)'), '<p><span class="md-blocked-image">[image: x]</span></p>');
  assert.ok(md('![x](pic.png)').includes('<img src="/api/file?path=a%2Fpic.png"'));
});

test('audio resolver output is re-validated', () => {
  for (const bad of ['javascript:alert(1)', '//evil.example/a.mp3', 'https://evil.example/a.mp3', '', null, 42]) {
    const out = md('![x](song.mp3)', { resolveAudio: () => bad, resolveImage: () => null });
    assert.equal(out, '<p><span class="md-blocked-image">[image: x]</span></p>', String(bad));
  }
  // Remote audio is never loaded, like remote images.
  assert.ok(!md('![x](https://example.com/a.mp3)').includes('<audio'));
});
