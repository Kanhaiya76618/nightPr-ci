/**
 * A small glob matcher for repo paths: `*` and `?` inside one segment, `**` for any number of segments.
 * It never uses a regular expression, and both levels run in O(pattern x path) time, so a hostile
 * pattern or path can't make it backtrack.
 */
export function matchGlob(pattern: string, filePath: string): boolean {
  const pat = pattern.split("/");
  const segs = filePath.split("/");
  // reach[i][j]: pattern segments from i match path segments from j. Filled from the end.
  const reach: boolean[][] = Array.from({ length: pat.length + 1 }, () => new Array<boolean>(segs.length + 1).fill(false));
  setCell(reach, pat.length, segs.length, true);
  for (let i = pat.length - 1; i >= 0; i--) {
    for (let j = segs.length; j >= 0; j--) {
      setCell(reach, i, j, cellFor(pat, segs, reach, i, j));
    }
  }
  return reach[0]?.[0] === true;
}

function cellFor(pat: readonly string[], segs: readonly string[], reach: boolean[][], i: number, j: number): boolean {
  const p = pat[i] ?? "";
  if (p === "**") {
    // Match zero segments, or one segment and stay on `**`.
    return reach[i + 1]?.[j] === true || (j < segs.length && reach[i]?.[j + 1] === true);
  }
  return j < segs.length && matchSegment(p, segs[j] ?? "") && reach[i + 1]?.[j + 1] === true;
}

function setCell(reach: boolean[][], i: number, j: number, value: boolean): void {
  const row = reach[i];
  if (row !== undefined) {
    row[j] = value;
  }
}

/** Wildcard match of one segment: two pointers, remembering only the last `*` (linear backtracking). */
export function matchSegment(pattern: string, text: string): boolean {
  let p = 0;
  let t = 0;
  let star = -1;
  let mark = 0;
  while (t < text.length) {
    if (p < pattern.length && (pattern[p] === "?" || pattern[p] === text[t])) {
      p += 1;
      t += 1;
    } else if (p < pattern.length && pattern[p] === "*") {
      star = p;
      mark = t;
      p += 1;
    } else if (star >= 0) {
      p = star + 1;
      mark += 1;
      t = mark;
    } else {
      return false;
    }
  }
  while (p < pattern.length && pattern[p] === "*") {
    p += 1;
  }
  return p === pattern.length;
}

export function matchesAny(patterns: readonly string[], filePath: string): string | undefined {
  return patterns.find((p) => matchGlob(p, filePath));
}
