// Tiny glob matcher for diary paths ("/"-separated, no leading slash).
//   *   any characters except "/"
//   **  any characters including "/" (as a whole segment: "a/**/b", "**/x", "data/**")
//   ?   one character except "/"
// Everything else matches literally. No braces, no character classes.

const cache = new Map();

export function globToRegExp(pattern) {
  if (typeof pattern !== 'string' || !pattern.trim()) throw new TypeError('Glob pattern must be a non-empty string.');
  if (cache.has(pattern)) return cache.get(pattern);
  const p = pattern.trim().replace(/^\/+/, '');
  let re = '';
  for (let i = 0; i < p.length; i++) {
    const c = p[i];
    if (c === '*' && p[i + 1] === '*') {
      const atStart = i === 0 || p[i - 1] === '/';
      const atEnd = i + 2 === p.length || p[i + 2] === '/';
      if (atStart && p[i + 2] === '/') {
        re += '(?:.*/)?'; // "**/" matches zero or more whole folders
        i += 2;
      } else if (atStart && atEnd) {
        re += '.*';
        i += 1;
      } else {
        re += '[^/]*'; // "a**b" is just a "*"
        i += 1;
      }
    } else if (c === '*') re += '[^/]*';
    else if (c === '?') re += '[^/]';
    else re += c.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  const rx = new RegExp(`^${re}$`, 'u');
  cache.set(pattern, rx);
  return rx;
}

export function matchGlob(pattern, p) {
  return globToRegExp(pattern).test(p);
}

export function matchAny(patterns, p) {
  return patterns.some((g) => matchGlob(g, p));
}
