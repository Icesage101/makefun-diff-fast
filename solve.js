// Fast drop-in for makefun-diff 1.0.0.
//
// run(input) returns make.fun's own patch of input { old, new }, two texts,
// as one JSON string, exactly as makefun-diff 1.0.0 returns it.
//
// Patch shape: a header line
//   makefun-diff/1 old=N new=M hunks=H deleted=D inserted=I
// then one hunk per group of change runs, each hunk headed by
//   @ os ol ns nl
// and one line per line it covers, prefixed = (kept), - (deleted) or
// + (inserted). A hunk shows up to 3 kept lines before and after each
// change run, and runs at most 6 kept lines apart share a hunk. A line
// that ends its text with no newline is written with one and followed
// by a line %. Identical texts give the header alone.
//
// Edit script (the rule the header of the reference states): the common
// prefix of lines is kept, then the common suffix of the lines left;
// between them Myers's greedy search from the first lines keeps, on
// each diagonal, the path reaching furthest into the old text, takes
// the deletion when deletion and insertion reach the same point, never
// moves past either text's end, prunes no edge diagonal, and follows
// every run of equal lines as far as it goes. The first path to reach
// both ends is the script.
//
// Speed comes from doing that same search on integers, not strings:
// every distinct line is interned once, the Myers V rows live in
// Int32Arrays, and the search keeps no per-step objects at all (the
// backtrack re-derives each step from the stored V rows).

const KEEP = 0;
const DEL = 1;
const INS = 2;
const CONTEXT = 3;
const SENT = -2147483648; // Int32 slot meaning "no path reaches here"

/** Cut a text into lines after every "\n"; a last line with no "\n" is a line too. */
function splitLines(text) {
  const lines = [];
  let start = 0;
  for (;;) {
    const idx = text.indexOf('\n', start);
    if (idx === -1) {
      if (start < text.length) lines.push(text.slice(start));
      return lines;
    }
    lines.push(text.slice(start, idx + 1));
    start = idx + 1;
  }
}

/** How many lines a text has, without building the array. */
function countLines(text) {
  if (text === '') return 0;
  let n = 0;
  let at = -1;
  for (;;) {
    at = text.indexOf('\n', at + 1);
    if (at === -1) break;
    n++;
  }
  return text.endsWith('\n') ? n : n + 1;
}

/**
 * Myers's greedy search over the interned middle sections ai[a0 .. a0+n),
 * bi[b0 .. b0+m). Returns merged runs of [kind, count] for that section,
 * kind KEEP/DEL/INS, following the reference rule exactly.
 */
function myersRuns(ai, bi, a0, b0, n, m) {
  if (n === 0) return m === 0 ? [] : [[INS, m]];
  if (m === 0) return [[DEL, n]];

  // vs[d] is the V row after d edits: vs[d][k + d] is the furthest old
  // index reached on diagonal k (x, last old line consumed, -1 for none),
  // or SENT when no d-edit path reaches that diagonal.
  const vs = [];
  let prev = new Int32Array(1);
  let x = -1;
  let y = -1;
  while (x + 1 < n && y + 1 < m && ai[a0 + x + 1] === bi[b0 + y + 1]) {
    x++;
    y++;
  }
  prev[0] = x;
  vs.push(prev);
  if (x + 1 >= n && y + 1 >= m) return x + 1 > 0 ? [[KEEP, x + 1]] : [];

  const maxD = n + m;
  let D = -1;
  let kFinal = 0;
  outer: for (let d = 1; d <= maxD; d++) {
    const cur = new Int32Array(2 * d + 1);
    for (let j = 0; j <= 2 * d; j++) {
      const k = j - d;
      // Deletion: one old line past the (d-1)-path on diagonal k-1,
      // allowed only while it stays inside the old text.
      let xDel = SENT;
      if (j >= 2) {
        const v = prev[j - 2];
        if (v !== SENT && v + 1 < n) xDel = v + 1;
      }
      // Insertion: one new line past the (d-1)-path on diagonal k+1,
      // allowed only while it stays inside the new text.
      let xIns = SENT;
      if (j <= 2 * d - 2) {
        const v = prev[j];
        if (v !== SENT && v - k < m) xIns = v;
      }
      if (xDel === SENT && xIns === SENT) {
        cur[j] = SENT;
        continue;
      }
      // Further into the old text wins; a tie is the deletion's.
      let xx = xDel >= xIns ? xDel : xIns;
      let yy = xx - k;
      while (xx + 1 < n && yy + 1 < m && ai[a0 + xx + 1] === bi[b0 + yy + 1]) {
        xx++;
        yy++;
      }
      cur[j] = xx;
      if (xx + 1 >= n && yy + 1 >= m) {
        D = d;
        kFinal = k;
        vs.push(cur);
        break outer;
      }
    }
    vs.push(cur);
    prev = cur;
  }
  if (D === -1) throw new Error('makefun-diff: the search ended without reaching both ends');

  // Walk back from (D, kFinal), re-deriving each step's choice from the
  // stored rows with the same rule, collecting segments in reverse.
  const segs = [];
  let k = kFinal;
  for (let d = D; d >= 1; d--) {
    const row = vs[d];
    const prow = vs[d - 1];
    const j = k + d;
    let xDel = SENT;
    if (j >= 2) {
      const v = prow[j - 2];
      if (v !== SENT && v + 1 < n) xDel = v + 1;
    }
    let xIns = SENT;
    if (j <= 2 * d - 2) {
      const v = prow[j];
      if (v !== SENT && v - k < m) xIns = v;
    }
    const fromDel = xDel >= xIns;
    const xPre = fromDel ? xDel : xIns;
    const snake = row[j] - xPre;
    if (snake > 0) segs.push([KEEP, snake]);
    segs.push([fromDel ? DEL : INS, 1]);
    k = fromDel ? k - 1 : k + 1;
  }
  const first = vs[0][0] + 1;
  if (first > 0) segs.push([KEEP, first]);
  segs.reverse();

  const runs = [];
  for (let i = 0; i < segs.length; i++) {
    const s = segs[i];
    const last = runs[runs.length - 1];
    if (last !== undefined && last[0] === s[0]) last[1] += s[1];
    else runs.push([s[0], s[1]]);
  }
  return runs;
}

/** makefun-diff 1.0.0's answer for one case's input. */
export function run(input) {
  const oldText = input.old;
  const newText = input.new;
  const n0 = countLines(oldText);
  const m0 = countLines(newText);
  if (oldText === newText) {
    return `makefun-diff/1 old=${n0} new=${m0} hunks=0 deleted=0 inserted=0\n`;
  }

  const a = splitLines(oldText);
  const b = splitLines(newText);
  const n = a.length;
  const m = b.length;

  // Intern every distinct line once, so the search compares integers.
  const ids = new Map();
  const ai = new Int32Array(n);
  for (let i = 0; i < n; i++) {
    const s = a[i];
    let id = ids.get(s);
    if (id === undefined) {
      id = ids.size;
      ids.set(s, id);
    }
    ai[i] = id;
  }
  const bi = new Int32Array(m);
  for (let i = 0; i < m; i++) {
    const s = b[i];
    let id = ids.get(s);
    if (id === undefined) {
      id = ids.size;
      ids.set(s, id);
    }
    bi[i] = id;
  }

  // The common prefix, then the common suffix of what is left.
  let prefix = 0;
  while (prefix < n && prefix < m && ai[prefix] === bi[prefix]) prefix++;
  let suffix = 0;
  while (suffix < n - prefix && suffix < m - prefix && ai[n - 1 - suffix] === bi[m - 1 - suffix]) suffix++;

  const runs = [];
  if (prefix > 0) runs.push([KEEP, prefix]);
  const mid = myersRuns(ai, bi, prefix, prefix, n - prefix - suffix, m - prefix - suffix);
  for (let i = 0; i < mid.length; i++) runs.push(mid[i]);
  if (suffix > 0) runs.push([KEEP, suffix]);

  // The change runs: each a stretch of deletions and insertions between
  // two kept lines, at old line o and new line p.
  const changes = [];
  let o = 0;
  let p = 0;
  let deleted = 0;
  let inserted = 0;
  for (let i = 0; i < runs.length; i++) {
    const kind = runs[i][0];
    const count = runs[i][1];
    if (kind === KEEP) {
      o += count;
      p += count;
      continue;
    }
    let c = changes[changes.length - 1];
    if (c === undefined || c.o + c.dels !== o || c.p + c.ins !== p) {
      c = { o, p, dels: 0, ins: 0 };
      changes.push(c);
    }
    if (kind === DEL) {
      c.dels += count;
      o += count;
      deleted += count;
    } else {
      c.ins += count;
      p += count;
      inserted += count;
    }
  }

  // The hunks: change runs at most 2 * CONTEXT kept lines apart share one.
  const hunks = [];
  for (let i = 0; i < changes.length; i++) {
    const c = changes[i];
    const h = hunks[hunks.length - 1];
    const prev = h !== undefined ? h[h.length - 1] : undefined;
    if (prev !== undefined && c.o - (prev.o + prev.dels) <= 2 * CONTEXT) h.push(c);
    else hunks.push([c]);
  }

  const out = [`makefun-diff/1 old=${n} new=${m} hunks=${hunks.length} deleted=${deleted} inserted=${inserted}\n`];
  for (let hi = 0; hi < hunks.length; hi++) {
    const h = hunks[hi];
    const first = h[0];
    const last = h[h.length - 1];
    const oldStart = Math.max(0, first.o - CONTEXT);
    const newStart = first.p - (first.o - oldStart);
    const after = Math.min(CONTEXT, n - (last.o + last.dels));
    const oldEnd = last.o + last.dels + after;
    const newEnd = last.p + last.ins + after;
    out.push(`@ ${oldStart + 1} ${oldEnd - oldStart} ${newStart + 1} ${newEnd - newStart}\n`);
    let at = oldStart;
    for (let ci = 0; ci < h.length; ci++) {
      const c = h[ci];
      for (; at < c.o; at++) {
        const line = a[at];
        out.push(line.endsWith('\n') ? `=${line}` : `=${line}\n%\n`);
      }
      for (let i = 0; i < c.dels; i++) {
        const line = a[c.o + i];
        out.push(line.endsWith('\n') ? `-${line}` : `-${line}\n%\n`);
      }
      for (let i = 0; i < c.ins; i++) {
        const line = b[c.p + i];
        out.push(line.endsWith('\n') ? `+${line}` : `+${line}\n%\n`);
      }
      at = c.o + c.dels;
    }
    for (; at < oldEnd; at++) {
      const line = a[at];
      out.push(line.endsWith('\n') ? `=${line}` : `=${line}\n%\n`);
    }
  }
  return out.join('');
}
