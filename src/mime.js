// Minimal extension -> MIME type table. Kept small on purpose.

const TYPES = {
  md: 'text/markdown; charset=utf-8',
  markdown: 'text/markdown; charset=utf-8',
  txt: 'text/plain; charset=utf-8',
  json: 'application/json; charset=utf-8',
  csv: 'text/csv; charset=utf-8',
  yaml: 'text/yaml; charset=utf-8',
  yml: 'text/yaml; charset=utf-8',
  html: 'text/html; charset=utf-8',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  gif: 'image/gif',
  webp: 'image/webp',
  avif: 'image/avif',
  heic: 'image/heic',
  heif: 'image/heif',
  svg: 'image/svg+xml',
  bmp: 'image/bmp',
  pdf: 'application/pdf',
  mp3: 'audio/mpeg',
  m4a: 'audio/mp4',
  ogg: 'audio/ogg',
  wav: 'audio/wav',
  aac: 'audio/aac',
  oga: 'audio/ogg',
  opus: 'audio/ogg',
  flac: 'audio/flac',
  weba: 'audio/webm',
  mp4: 'video/mp4',
  mov: 'video/quicktime',
  webm: 'video/webm',
};

export function mimeFor(path) {
  const m = /\.([A-Za-z0-9]+)$/.exec(path);
  return (m && TYPES[m[1].toLowerCase()]) || 'application/octet-stream';
}

export function isText(mime) {
  return /^text\//.test(mime) || /^application\/json/.test(mime);
}

/** Image types a browser can render safely inside <img> (no SVG: it can script). */
export function isSafeInlineImage(mime) {
  return /^image\/(jpeg|png|gif|webp|avif|bmp)$/.test(mime);
}

/** Types we let the browser render inline (in a sandboxed response). */
export function isInlineViewable(mime) {
  return isSafeInlineImage(mime) || /^(audio|video)\//.test(mime) || mime === 'application/pdf';
}
