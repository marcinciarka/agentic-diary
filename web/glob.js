// Tiny glob matcher for diary paths ("/"-separated, no leading slash).
//   *   any characters except "/"
//   **  any number of whole folders, including none (as a whole segment: "a/**/b", "**/x", "data/**")
//   ?   one character except "/"
// Everything else matches literally. No braces, no character classes.
// "a**b" inside a segment is just a "*". Matching is linear-time (no regex), so a
// hand-edited pattern cannot cause catastrophic backtracking.

function check(pattern) {
  if (typeof pattern !== 'string' || !pattern.trim()) throw new TypeError('Glob pattern must be a non-empty string.');
}

export function validateGlob(pattern) {
  check(pattern);
}

// Two-pointer wildcard match; on mismatch it backs up only to the last "*" (O(p*s)).
// `eq(p, s)` compares pattern item p with subject item s ("?" handled by the caller via eq).
function wild(pat, str, isStar, eq) {
  let p = 0, s = 0, star = -1, mark = 0;
  while (s < str.length) {
    if (p < pat.length && isStar(pat[p])) { star = p++; mark = s; }
    else if (p < pat.length && eq(pat[p], str[s])) { p++; s++; }
    else if (star >= 0) { p = star + 1; s = ++mark; }
    else return false;
  }
  while (p < pat.length && isStar(pat[p])) p++;
  return p === pat.length;
}

function matchSegment(pat, seg) {
  return wild([...pat], [...seg], (c) => c === '*', (c, ch) => c === '?' || c === ch);
}

export function matchGlob(pattern, p) {
  check(pattern);
  const pat = pattern.trim().replace(/^\/+/, '').split('/');
  return wild(pat, p.split('/'), (seg) => seg === '**', matchSegment);
}

export function matchAny(patterns, p) {
  return patterns.some((g) => matchGlob(g, p));
}
