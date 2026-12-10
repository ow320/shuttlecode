'use strict';
// Shared, dependency-free helpers for the .ai coordination tools.
// Everything here is READ-ONLY with respect to application repositories.

const fs = require('fs');
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { execFileSync } = require('child_process');

let AI_DIR = process.env.AI_DIR
  ? path.resolve(process.env.AI_DIR)
  : path.resolve(__dirname, '..');

// Point the library at a different coordination root. Used by the test
// harnesses so they can run many isolated fixtures inside one process without
// paying for module reloads (and re-running git discovery) each time.
function setAiDir(dir) { AI_DIR = path.resolve(dir); }
const ROOT = process.env.AI_WORKSPACE_ROOT
  ? path.resolve(process.env.AI_WORKSPACE_ROOT)
  : path.dirname(AI_DIR);
const STALE_MINUTES = Number(process.env.AI_STALE_MINUTES || 20);

const TERMINAL_SESSION_STATUS = new Set(['COMPLETE', 'ABANDONED']);
const MUTATING = new Set(['WRITE', 'MIGRATION', 'DEPLOY']);
const MODES = ['READ', 'WRITE', 'TEST', 'MIGRATION', 'DEPLOY'];

function readJsonDir(sub) {
  const dir = path.join(AI_DIR, sub);
  if (!fs.existsSync(dir)) return [];
  return fs.readdirSync(dir)
    .filter((f) => f.endsWith('.json'))
    .map((f) => {
      const file = path.join(dir, f);
      try {
        return { _file: file, _name: f, ...JSON.parse(fs.readFileSync(file, 'utf8')) };
      } catch (err) {
        return { _file: file, _name: f, _parseError: String(err.message) };
      }
    });
}

function loadState() {
  const sessions = readJsonDir('sessions');
  const locks = readJsonDir('locks');
  const workOrders = readJsonDir('work-orders');
  const byId = new Map(sessions.map((s) => [s.sessionId, s]));
  for (const lock of locks) lock._session = byId.get(lock.sessionId) || null;
  return { sessions, locks, workOrders, sessionById: byId };
}

function ageMinutes(iso) {
  if (!iso) return Infinity;
  const t = Date.parse(iso);
  if (Number.isNaN(t)) return Infinity;
  return (Date.now() - t) / 60000;
}

// Liveness is deliberately three-valued. "Stale" is never "abandoned":
// absence of a heartbeat is absence of evidence, not evidence of absence.
function liveness(session) {
  if (!session) return 'NO_SESSION_RECORD';
  if (TERMINAL_SESSION_STATUS.has(session.status)) return 'TERMINAL';
  return ageMinutes(session.heartbeatAt) > STALE_MINUTES ? 'STALE_UNVERIFIED' : 'LIVE';
}

// ---- path overlap -------------------------------------------------------
// Deliberately CONSERVATIVE. It may report an overlap that a full glob match
// would not (e.g. 'src/*.ts' vs 'src/booking/**'); it must never miss a real
// one. Over-blocking is a delay; under-blocking is data loss.
//
// The comparison rests on one fact about the glob dialects in use here (see
// WILDCARD below for exactly which characters count): every path a glob can
// match begins with the literal text before its first wildcard, once the
// pattern is normalised. Call that the glob's HEAD. If two heads diverge at some character, then no
// string begins with both, so no path can be matched by both globs -- they are
// disjoint, and that is a proof rather than a guess about matching rules.
//
// This used to truncate the head back to the last directory separator, so
// 'a/b/WO-0010-*' was compared as 'a/b'. That discarded the filename fragment
// and made every glob in one directory conflict with every other -- one session
// filing .ai/handoffs/WO-0010-*.md blocked an unrelated session filing
// .ai/handoffs/WO-0011-*.md. Keeping the whole head removes that false
// conflict without weakening any true one: heads only ever grow, so a pair the
// old rule called disjoint stays disjoint.
//
// SPELLING. A head is only a proof if two spellings of one file produce the
// same head. They did not: `company//lib/x`, `docs/../company/lib/x` and
// `Company/lib/x` all name company/lib/x on this volume, and all three were
// ACQUIRED while `company/lib/**` was held. So every pattern is normalised
// before its head is taken -- `//` collapsed, `.` dropped, `..` resolved
// against the literal segment before it -- and heads are compared
// case-insensitively, because the workspace volume (APFS, default options) is
// case-insensitive: two spellings differing only in case are one file. (On a
// case-sensitive volume that over-blocks, which is the safe direction.) Unicode
// is compared in NFC for the same reason: APFS does not distinguish NFC/NFD.
//
// A `..` that climbs out of the repository, or that follows a wildcard segment
// (where how far it climbs depends on what the wildcard matched), cannot be
// normalised to a head; `claim` rejects such a pattern as INVALID. A record
// already on disk that contains one is compared as if it were `**`.
//
// WILDCARDS. The head ends at the first character that can make a pattern
// match more than its literal text in any common dialect: `* ? [`, brace
// alternation `{a,b}`, a leading or embedded `!` (negation), and extglob
// `+(` / `@(` (`*(`, `?(` and `!(` are already caught). Brace patterns are
// NOT expanded -- `{` simply ends the head, which is conservative: it can only
// widen what a pattern is taken to reach. A bare `(` is left literal on
// purpose, so a Next.js route group like `app/(marketing)/**` keeps its full
// head. This is a statement about THESE dialects, not about every conceivable
// one.
const WILDCARD = /[*?[{!]|[+@]\(/;

/** { path, error }: the lexically normalised pattern, or why it has none. */
function normalizePattern(g) {
  const s = String(g).normalize('NFC');
  // Absolute: relative to what? `claim` rewrites an absolute spelling of a file
  // inside the claimed repository to its repo-relative form before this is
  // reached, and refuses any other. Here it can only be a record on disk.
  if (s.startsWith('/')) return { path: null, error: '"' + s + '" is an absolute path; patterns are relative to the repository' };
  const out = [];
  let wild = false;
  for (const seg of s.split('/')) {
    if (seg === '' || seg === '.') continue;
    if (WILDCARD.test(seg)) wild = true;
    if (wild && seg === '..') {
      // From the first wildcard on, a written-out '..' climbs by an amount that
      // depends on what matched, so no literal head can be stated for it. (A
      // '..' hidden inside a brace, class or escape is hiddenDotDot's job; a
      // '..' inside a name, like `[...slug]`, is just part of the name.)
      return { path: null, error: '".." at or after a wildcard/brace segment in "' + s + '" cannot be resolved to a literal head' };
    }
    if (seg === '..') {
      if (!out.length) return { path: null, error: '"' + s + '" climbs out of the repository with ".."' };
      out.pop();
      continue;
    }
    out.push(seg);
  }
  const path_ = out.join('/');
  const wi = path_.search(WILDCARD);
  const hidden = hiddenDotDot(s, wi === -1 ? path_ : path_.slice(0, wi));
  if (hidden) return { path: null, error: hidden };
  return { path: path_, error: null };
}

// ---- '..' that only appears after expansion ------------------------------
// A '..' written out is resolved above (or refused, after a wildcard). One that
// is ASSEMBLED -- by brace expansion (`.{.,x}`, `{.}{.}`, `a/{b,..}`, `{a/.,.}.`),
// a character class (`[.][.]`), an extglob (`@(.)@(.)`) or an escape (`.\\.`) --
// cannot be seen in the raw text, and climbs out from under the head. So:
//
//   1. expand braces, nested, single-item braces included (bash leaves `{x}`
//      literal; treating it as an alternative can only find MORE '..'), with
//      at most BRACE_CAP alternatives -- more is refused rather than guessed;
//   2. in every alternative, a segment that is exactly '..' and got any of its
//      characters from inside a brace is refused;
//   3. any other segment is refused if, as a glob, it could match exactly
//      '..': every literal character is a '.', and classes, extglobs and
//      escapes can supply dots to make exactly two.
//
// `*` and `?` are taken never to match the `.`/`..` directory entries, as in
// git pathspecs, zsh, minimatch and bash with globskipdots -- so `*.md`, `**`,
// `src/.*` stay usable. Ordinary brace lists (`*.{ts,tsx}`, `package{,-lock}.json`),
// classes (`*.[jt]s`, `[id].tsx`, `[...slug]`) and extglobs (`logo@(2x|3x).png`)
// never produce a segment that is exactly '..', and are accepted.
const BRACE_CAP = 64;

function braceClose(str, i) {
  let d = 0;
  for (let j = i; j < str.length; j++) {
    const c = str[j];
    if (c === '\\') { j++; continue; }
    if (c === '{') d++;
    else if (c === '}' && --d === 0) return j;
  }
  return -1;
}
function braceParts(str, a, b) {
  const parts = [];
  let d = 0;
  let start = a;
  for (let j = a; j < b; j++) {
    const c = str[j];
    if (c === '\\') { j++; continue; }
    if (c === '{') d++;
    else if (c === '}') d--;
    else if (c === ',' && d === 0) { parts.push([start, j]); start = j + 1; }
  }
  parts.push([start, b]);
  return parts;
}
/** [{ str, mask }] -- mask[i] is true where str[i] came from inside a brace. Throws past BRACE_CAP. */
function expandBraces(str, a = 0, b = str.length, inBrace = false) {
  let out = [{ str: '', mask: [] }];
  const push = (text) => { for (const o of out) { o.str += text; for (let k = 0; k < text.length; k++) o.mask.push(inBrace); } };
  for (let j = a; j < b;) {
    const c = str[j];
    if (c === '\\' && j + 1 < b) { push(str.slice(j, j + 2)); j += 2; continue; }
    if (c === '{') {
      const k = braceClose(str, j);
      if (k !== -1 && k < b) {
        const alts = [];
        for (const [x, y] of braceParts(str, j + 1, k)) {
          alts.push(...expandBraces(str, x, y, true));
          if (alts.length > BRACE_CAP) throw new Error('BRACE_CAP');
        }
        if (out.length * alts.length > BRACE_CAP) throw new Error('BRACE_CAP');
        const next = [];
        for (const o of out) for (const al of alts) next.push({ str: o.str + al.str, mask: o.mask.concat(al.mask) });
        out = next;
        j = k + 1;
        continue;
      }
    }
    push(c);
    j++;
  }
  return out;
}

/** Index of the ']' closing the bracket class opened at str[i], or -1. POSIX-class aware; never crosses '/'. */
function classClose(str, i) {
  // Next.js optional segments -- `[[id]]`, `[[...slug]]` -- are directory
  // NAMES, not a class holding a collating symbol. Taken as one bracket token,
  // the way `[...slug]` already is: the head still ends at its '[' and the
  // dots inside are judged as a class body, one character.
  const next = /^\[\[(?:\.\.\.)?[A-Za-z0-9_$-]+\]\]/.exec(str.slice(i));
  if (next) return i + next[0].length - 1;
  let j = i + 1;
  if (str[j] === '!' || str[j] === '^') j++;
  if (str[j] === ']') j++; // a leading ']' is a member
  while (j < str.length) {
    const c = str[j];
    if (c === '[' && ':.='.includes(str[j + 1])) {
      const end = str.indexOf(str[j + 1] + ']', j + 2);
      if (end === -1) return -1;
      j = end + 2;
      continue;
    }
    if (c === '\\') { j += 2; continue; }
    if (c === ']') return j;
    if (c === '/') return -1;
    j++;
  }
  return -1;
}

/**
 * Structural check for claim time: every '{' closes, every '[' closes, no stray
 * '}' or ']'. Returns null or the problem, plus the text with bracket-class
 * bodies blanked out (for the '..' substring rule).
 */
function patternStructure(str) {
  let d = 0;
  let blanked = '';
  for (let j = 0; j < str.length;) {
    const c = str[j];
    if (c === '\\') { blanked += str.slice(j, j + 2); j += 2; continue; }
    if (c === '[') {
      const k = classClose(str, j);
      if (k === -1) return { error: 'unbalanced "[" in "' + str + '"' };
      blanked += '[' + '_'.repeat(k - j - 1) + ']';
      j = k + 1;
      continue;
    }
    if (c === ']') return { error: 'stray "]" in "' + str + '"' };
    if (c === '{') d++;
    else if (c === '}' && --d < 0) return { error: 'stray "}" in "' + str + '"' };
    blanked += c;
    j++;
  }
  if (d !== 0) return { error: 'unbalanced "{" in "' + str + '"' };
  return { error: null, blanked };
}

/** Could this brace-free glob segment match exactly '..'? */
function segmentCouldBeDotDot(seg) {
  let sums = new Set([0]);
  const add = (counts) => {
    const next = new Set();
    for (const x of sums) for (const c of counts) if (x + c <= 3) next.add(x + c);
    sums = next;
  };
  const ANY = [0, 1, 2, 3];
  for (let i = 0; i < seg.length;) {
    const c = seg[i];
    if (c === '\\') {
      if (seg[i + 1] !== '.') return false; // an escaped non-dot, or a trailing backslash: a literal non-dot
      add([1]); i += 2; continue;
    }
    if (c === '[') {
      const close = classClose(seg, i);
      if (close === -1) return false; // unterminated: a literal '[' (and refused at claim time anyway)
      const body = seg.slice(i + 1, close);
      // Dot-capable, conservatively: a negated class, any POSIX/collating
      // class ([:punct:], [:graph:], [.x.], [=x=] ...), a listed '.', or a
      // range spanning it. Deciding which of those really exclude '.' is
      // dialect-modelling this deliberately does not do.
      const negated = body[0] === '!' || body[0] === '^';
      let dotty = negated || body.includes('.') || /\[[:.=]/.test(body);
      for (let r = 0; r + 2 < body.length; r++) {
        if (body[r + 1] === '-' && body[r] <= '.' && body[r + 2] >= '.') dotty = true;
      }
      if (!dotty) return false; // this position cannot be a dot
      add([1]); i = close + 1; continue;
    }
    if ('?*+@!'.includes(c) && seg[i + 1] === '(') {
      let d = 0;
      let close = -1;
      for (let j = i + 1; j < seg.length; j++) {
        if (seg[j] === '\\') { j++; continue; }
        if (seg[j] === '(') d++;
        else if (seg[j] === ')' && --d === 0) { close = j; break; }
      }
      if (close === -1) return false; // unterminated: literal characters, the first not a dot
      const body = seg.slice(i + 2, close);
      if (c === '!' || /[.\\[]/.test(body)) add(ANY); // negation, or a body that can yield dots
      else if (c === '?' || c === '*') add([0]);     // can vanish, can never be a dot
      else return false;                             // @( / +( of non-dots
      i = close + 1; continue;
    }
    if (c === '*' || c === '?') return false; // never the '.'/'..' entries (see above)
    if (c !== '.') return false;              // a literal non-dot character
    add([1]); i++;
  }
  return sums.has(2);
}

/**
 * null, or why some brace expansion of `pattern` escapes from under `head`
 * (the literal head of the pattern as normalizePattern resolved it). Each
 * alternative is resolved like normalizePattern -- '.' dropped, '..' popped --
 * and must still begin with `head`. A '..' after a wildcard segment, or a
 * segment that could match '..' through a class, extglob or escape, cannot be
 * resolved at all and is refused.
 */
function hiddenDotDot(pattern, head) {
  let alts;
  try { alts = expandBraces(pattern); }
  catch { return '"' + pattern + '" expands to more than ' + BRACE_CAP + ' alternatives; split it into several claims'; }
  const lhead = String(head || '').toLowerCase();
  const why = (alt) => '"' + pattern + '" can expand to ' + JSON.stringify(alt) + ', which climbs out from under its literal head "' + head + '"; claim its directory instead';
  for (const alt of alts) {
    const out = [];
    let wild = false;
    for (const seg of alt.str.split('/')) {
      if (seg === '' || seg === '.') continue;
      if (seg === '..') {
        if (wild || !out.length) return why(alt.str);
        out.pop();
        continue;
      }
      if (segmentCouldBeDotDot(seg)) return why(alt.str);
      if (WILDCARD.test(seg)) wild = true;
      out.push(seg);
    }
    const resolved = out.join('/').toLowerCase();
    if (!(resolved.startsWith(lhead) || (resolved + '/').startsWith(lhead))) return why(alt.str);
  }
  return null;
}

/** Split a comma-separated path list at TOP-LEVEL commas only: `*.{json,md},src/**` is two patterns, not three. */
function splitPathList(str) {
  const s = String(str == null ? '' : str);
  return braceParts(s, 0, s.length).map(([a, b]) => s.slice(a, b).trim()).filter(Boolean);
}

/**
 * Validate and canonicalise the paths of one claim exactly as `claim` does, so
 * that `claim-preview` refuses what `claim` refuses. Returns { paths } or
 * { error }. `repoPath` may be null (unknown repo): absolute paths then fail.
 */
function resolveClaimPaths(rawPaths, repoPath, repoKey) {
  // Every entry is itself a list: `--path 'apps/**,packages/**'` is two patterns,
  // and is stored as two (an unbalanced brace keeps it whole, and is refused below).
  // `**` is the default only when no paths were given at all. Paths that were
  // given and split to nothing (`','`, `' , '`) are a mistake, not "everything".
  const given = !!(rawPaths && rawPaths.length);
  const paths = (given ? rawPaths : ['**']).map(String)
    .flatMap((x) => (x.includes(',') ? splitPathList(x) : [x]));
  if (!paths.length) return { error: 'path list for ' + repoKey + ' ' + JSON.stringify(rawPaths) + ' names no pattern; omit it to mean the whole repository' };
  if (paths.some((x) => !x.trim())) return { error: 'empty path pattern in claim for ' + repoKey };
  for (let i = 0; i < paths.length; i++) {
    // An absolute spelling of a file inside this repository is that file.
    // Anything else absolute is outside it, or a different repository.
    const rel = repoPath ? repoRelative(paths[i], repoPath) : (String(paths[i]).startsWith('/') ? null : paths[i]);
    if (rel === null) {
      return { error: 'path pattern for ' + repoKey + ': "' + paths[i] + '" is absolute and not inside ' + (repoPath || 'a known repository') + '; patterns are relative to the repository' };
    }
    paths[i] = rel;
    // Structure first: an unbalanced brace or bracket is a typo or a split
    // list gone wrong (`a{,company/lib/**`), never something to guess at.
    const st = patternStructure(rel);
    if (st.error) return { error: 'path pattern for ' + repoKey + ': ' + st.error };
    // No '..' anywhere in the text, outside a bracket class -- written out,
    // half-written (`z{/,}../x`), or part of a name (`v1..2`, `..?*`). Simple
    // beats clever here: every cleverer rule so far had a bypass. Dots inside a
    // class (`[...slug]`) are single characters, and the expansion check
    // below judges whether a class can be one.
    if (st.blanked.includes('..')) {
      return { error: 'path pattern for ' + repoKey + ': "' + rel + '" contains ".."; name the path without it, or claim the directory instead' };
    }
    const n = normalizePattern(paths[i]);
    if (n.error) return { error: 'path pattern for ' + repoKey + ': ' + n.error };
  }
  return { paths };
}

/**
 * COORDINATION OVERREACH (WO-0067). The parent repository `.` holds this
 * layer's own state, and two kinds of it must never be swept up by a claim:
 *
 *   - TOOL-MANAGED state -- sessions, locks, the mutex, certifications, the
 *     status snapshot. Only `claim`, `heartbeat` and `guarded` write these,
 *     inside the coordination mutex. A claim reaching INSIDE one is refused
 *     outright: it would be the first step of hand-creating ownership.
 *   - SHARED RECORDS -- handoffs and work orders. Many sessions write different
 *     files there at once; `handoff write` claims its one exact file and
 *     `workorder` writes under the mutex. An exact file is fine. A pattern that
 *     covers the directory (`.ai/**`, `.ai/handoffs/WO-0010-*`, `**` on `.`)
 *     reserves every other session's records with it.
 *
 * A pattern that covers either kind WITHOUT reaching inside a tool-managed one
 * is BROAD: refused unless the claim states why (`--broad-reason`, or
 * `broadReason` in a request), and the reason is stored on the lock and shown
 * by `status`. READ never blocks anyone and is never judged. Locks already on
 * disk are not re-judged: this is a claim-time rule, like the spelling rules.
 *
 * Returns null, or { kind: 'FORBIDDEN'|'BROAD', pattern, covers, why }.
 */
const TOOL_MANAGED = ['.ai/sessions', '.ai/locks', '.ai/runtime', '.ai/certifications', '.ai/status'];
const SHARED_RECORDS = ['.ai/handoffs', '.ai/work-orders'];
// The only patterns that may cover tool-managed state at all, and then only with a stated reason: the whole layer, or
// the whole repository. Anything narrower that can still match inside it is aimed at it (QA-WO67-10).
// `.ai` and `*` claim the whole layer too: a literal path claims its subtree, and the conflict engine reads a lone `*` as
// reaching anywhere (QA-WO67-15).
const WHOLE_LAYER = ['**', '.ai/**', '.ai', '*'];

// Can this glob match `dir` itself or a path inside it? Segment by segment, case-insensitively: `**` reaches anywhere,
// `*` and `?` stay inside one segment, a class is a class. Extglob and anything this cannot read is taken to match —
// over-refusing costs a reworded claim, under-refusing costs a hand-made lock.
function globCanEnter(glob, dir) {
  const gs = String(glob).toLowerCase().split('/').filter(Boolean);
  const ds = dir.toLowerCase().split('/');
  const seg = (g, name) => {
    if (/[@!+]\(/.test(g)) return true;
    let re = '';
    for (let i = 0; i < g.length; i++) {
      const c = g[i];
      if (c === '\\' && i + 1 < g.length) { re += g[i + 1].replace(/[.*+?^${}()|[\]\\]/g, '\\$&'); i++; }
      else if (c === '*') re += '[^/]*';
      else if (c === '?') re += '[^/]';
      else if (c === '[') { const k = g.indexOf(']', i + 2); if (k === -1) return true; re += '[' + g.slice(i + 1, k).replace(/^!/, '^') + ']'; i = k; }
      else re += c.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    }
    try { return new RegExp('^' + re + '$').test(name); } catch { return true; }
  };
  for (let i = 0; i < ds.length; i++) {
    // The pattern ran out on a prefix of dir: a path claims its subtree, so it covers dir (QA-WO67-15: `.ai`, `*`
    // and `{.ai,x}` were judged unable to enter and silently reserved every session's handoffs).
    if (i >= gs.length) return true;
    if (gs[i] === '**') return true;
    if (!seg(gs[i], ds[i])) return false;
  }
  return true;
}

function coordinationOverreach(repoKey, paths, mode) {
  if (repoKey !== '.' || String(mode).toUpperCase() === 'READ') return null;
  for (const p of paths || []) {
    // Every brace alternative is judged: `{.ai/locks/x.json,foo}` is a claim on .ai/locks/x.json.
    let alts;
    try { alts = expandBraces(String(p)).map((o) => o.str); } catch { alts = [String(p)]; }
    // QA-WO67-18: judge the spelling the conflict engine judges. `./.ai`, `.ai/.` and `.ai/./handoffs` are `.ai` and
    // `.ai/handoffs` to the engine, and were judged here as written.
    alts = alts.map((a) => { const n = normalizePattern(a); return n.error || n.path == null ? a : n.path; });
    for (const alt of alts) {
      const lh = literalHead(alt);
      const h = lh.head.toLowerCase();
      const tool = TOOL_MANAGED.find((d) => h === d || h.startsWith(d + '/') || globCanEnter(alt, d));
      if (tool && !WHOLE_LAYER.includes(alt.toLowerCase().replace(/\/+$/, ''))) {
        return { kind: 'FORBIDDEN', pattern: p, covers: tool, why: '"' + p + '" can reach inside ' + tool + '/, which only the coordination tools write, under the mutex. Ownership is never acquired by claiming or writing these files; a claim on the whole layer (.ai/**) states its reason with --broad-reason' };
      }
      if (tool) return { kind: 'BROAD', pattern: p, covers: tool, why: '"' + p + '" covers the whole coordination layer, which other sessions write concurrently. Claim the exact file you will write, or say why the whole layer is needed with --broad-reason' };
      const shared = SHARED_RECORDS.find((d) => globCanEnter(alt, d));
      if (!shared) continue;
      if (lh.exact && h.startsWith(shared + '/')) continue;
      return { kind: 'BROAD', pattern: p, covers: shared, why: '"' + p + '" covers ' + shared + '/, which other sessions write concurrently. Claim the exact file you will write (`handoff write` does this for a handoff), or say why the whole directory is needed with --broad-reason' };
    }
  }
  return null;
}

/**
 * A claimed pattern relative to its repository. A relative pattern is returned
 * unchanged. An absolute one that spells a path inside `repoPath` (compared the
 * way the volume compares: case- and NFC-insensitively, through realpath too)
 * is rewritten relative to it; any other absolute pattern returns null.
 */
function repoRelative(pattern, repoPath) {
  const p = String(pattern).normalize('NFC');
  if (!p.startsWith('/')) return pattern;
  const roots = new Set([path.resolve(repoPath)]);
  try { roots.add(fs.realpathSync(repoPath)); } catch { /* missing: resolve() only */ }
  const lp = p.toLowerCase().replace(/\/+/g, '/');
  for (const r of roots) {
    const lr = r.normalize('NFC').toLowerCase().replace(/\/+$/, '');
    if (lp === lr || lp === lr + '/') return '**';
    if (lp.startsWith(lr + '/')) return p.replace(/\/+/g, '/').slice(lr.length + 1);
  }
  return null;
}

function normGlob(g) {
  const n = normalizePattern(g);
  return n.error ? '**' : n.path; // unresolvable -> treat as reaching anywhere
}

/**
 * { head, exact } -- the literal prefix, and whether the pattern is a plain
 * path with no wildcard at all. The distinction matters: a literal path claims
 * that file and, if it is a directory, its subtree, so another pattern must
 * continue at a '/' to be inside it. 'app/foo' does not cover 'app/foobar.ts'.
 */
function literalHead(glob) {
  const g = normGlob(glob);
  const i = g.search(WILDCARD);
  return i === -1 ? { head: g, exact: true } : { head: g.slice(0, i), exact: false };
}

function headsOverlap(a0, b0) {
  // Case-insensitive: the workspace volume is (see SPELLING above).
  const a = { head: a0.head.toLowerCase(), exact: a0.exact };
  const b = { head: b0.head.toLowerCase(), exact: b0.exact };
  // A pattern whose first character is a wildcard can reach anywhere.
  if (a.head === '' || b.head === '') return true;
  const short = a.head.length <= b.head.length ? a : b;
  const long = short === a ? b : a;
  if (!long.head.startsWith(short.head)) return false; // diverge -> disjoint
  if (short.exact && long.head.length > short.head.length) {
    // The shorter side is a literal path: the longer one is only inside it if
    // it continues at a directory boundary.
    return long.head.startsWith(short.head + '/');
  }
  return true;
}

// The rule this replaced, kept verbatim and reachable only through
// AI_PATH_OVERLAP=legacy. It is a FALSIFICATION AFFORDANCE: a test that claims
// to detect the handoff over-block has to be shown failing against the
// behaviour it fixes, and re-implementing the old rule inside the test would
// only prove the test agrees with itself. Nothing in normal operation sets it.
function legacyNormGlob(g) {
  return String(g).replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
}
function legacyStaticPrefix(glob) {
  const g = legacyNormGlob(glob);
  const i = g.search(/[*?[]/);
  if (i === -1) return g;
  const head = g.slice(0, i);
  const j = head.lastIndexOf('/');
  return j === -1 ? '' : head.slice(0, j);
}
function legacyPrefixOverlap(a, b) {
  if (a === '' || b === '') return true;
  if (a === b) return true;
  return a.startsWith(b + '/') || b.startsWith(a + '/');
}

function overlaps(a, b) {
  return process.env.AI_PATH_OVERLAP === 'legacy'
    ? legacyPrefixOverlap(legacyStaticPrefix(a), legacyStaticPrefix(b))
    : headsOverlap(literalHead(a), literalHead(b));
}

// A comma separates patterns, everywhere. Locks written before claim split
// `--path 'apps/**,packages/**'` hold that as ONE string, and judging it as one
// pattern enforced only its first entry (head 'apps/'); a live lock on disk has
// exactly that shape. So stored and requested paths are both read as lists:
// split at top-level commas when the braces balance, at every comma when they
// do not (more entries only ever block more). Lock files are interpreted, never
// rewritten. A file whose NAME contains a comma cannot be claimed precisely;
// claim its directory.
function braceBalanced(s) {
  let d = 0;
  for (let j = 0; j < s.length; j++) {
    const c = s[j];
    if (c === '\\') { j++; continue; }
    if (c === '{') d++;
    else if (c === '}' && --d < 0) return false;
  }
  return d === 0;
}
function patternList(p) {
  const s = String(p);
  if (!s.includes(',')) return [s];
  const out = braceBalanced(s) ? splitPathList(s) : s.split(',').map((x) => x.trim()).filter(Boolean);
  return out.length ? out : [s];
}
const flatPatterns = (globs) => (globs || []).flatMap(patternList);

function pathsOverlap(globsA, globsB) {
  for (const a of flatPatterns(globsA)) {
    for (const b of flatPatterns(globsB)) {
      if (overlaps(a, b)) return { a, b };
    }
  }
  return null;
}

// ---- conflict matrix ----------------------------------------------------
function modeConflict(ex, req) {
  if (ex.mode === 'READ' || req.mode === 'READ') return null;
  if (ex.mode === 'MIGRATION' && req.mode === 'TEST') return 'a MIGRATION is in progress in this repo';
  if (req.mode === 'MIGRATION' && ex.mode === 'TEST') return 'a TEST is running; a MIGRATION would change data under it';
  if (ex.mode === 'TEST' && MUTATING.has(req.mode)) {
    return ex.stableTree ? 'a stable-tree TEST is running; the working tree must not change' : null;
  }
  if (req.mode === 'TEST' && MUTATING.has(ex.mode)) {
    return req.stableTree ? 'a stable-tree TEST cannot start while a writer holds these paths' : null;
  }
  if (ex.mode === 'TEST' && req.mode === 'TEST') return null;
  if (MUTATING.has(ex.mode) && MUTATING.has(req.mode)) return 'conflicting mutation claims on overlapping paths';
  return null;
}

// A claim is 'worktree' scoped by default: it covers files in one working tree.
// A 'repository' scoped claim covers state shared by every linked worktree of
// the same repository -- refs, branches, the object database, config, history.
// MIGRATION is repository scoped unless it says otherwise.
function scopeOf(lock) {
  return lock.scope || (lock.mode === 'MIGRATION' ? 'repository' : 'worktree');
}

// A port number is a machine-wide singleton, so two claims naming the same port
// contend for the same thing however they spell the resource: one session's
// `firestore-emulator:8080` and another's `firebase-emulator:8080` are one
// emulator. Matching only on identical strings made that collision invisible,
// which is the most expensive place for a false negative -- it is how a running
// suite gets its evidence pulled out from under it.
function portOf(resource) {
  const m = /:(\d{1,5})$/.exec(String(resource));
  if (!m) return null;
  const n = Number(m[1]);
  return n >= 1 && n <= 65535 ? n : null;
}
function exclusiveOverlap(a = [], b = []) {
  const hits = [];
  for (const x of a) {
    for (const y of b) {
      if (x === y) { hits.push(String(x)); continue; }
      const px = portOf(x);
      if (px !== null && px === portOf(y)) hits.push(x + ' <-> ' + y + ' (same port ' + px + ')');
    }
  }
  return [...new Set(hits)];
}

function conflictBetween(ex, req) {
  const shared = exclusiveOverlap(ex.exclusive, req.exclusive);
  if (shared.length) {
    return { kind: 'EXCLUSIVE_RESOURCE', detail: 'single-holder resource: ' + shared.join(', ') };
  }
  if (ex.mode === 'DEPLOY' && req.mode === 'DEPLOY' && ex.env && req.env && ex.env === req.env) {
    return { kind: 'DEPLOY_ENV', detail: 'a deployment to environment "' + ex.env + '" is already in progress' };
  }
  const sameRepo = ex.repo === req.repo;
  const linkedWorktree = !sameRepo && ex.gitCommonDir && req.gitCommonDir && ex.gitCommonDir === req.gitCommonDir;
  const repoScoped = scopeOf(ex) === 'repository' || scopeOf(req) === 'repository';
  if (sameRepo) {
    const why = modeConflict(ex, req);
    if (!why) return null;
    // Repository-scoped claims are not about paths: refs and history have none.
    if (repoScoped) {
      return { kind: 'REPO_SCOPE', detail: why + ' (a repository-scoped claim covers refs, branches and history, not just paths)' };
    }
    const hit = pathsOverlap(ex.paths, req.paths);
    if (!hit) return null;
    return { kind: 'PATH', detail: why, overlap: hit.a + ' <-> ' + hit.b };
  }
  if (linkedWorktree && repoScoped && ex.mode !== 'READ' && req.mode !== 'READ') {
    return {
      kind: 'LINKED_WORKTREE',
      detail: 'repos "' + ex.repo + '" and "' + req.repo + '" are linked git worktrees of one repository. Working trees, indexes and build output are per-worktree, but refs, branches, the object database and history are shared, and a repository-scoped claim covers those',
    };
  }
  return null;
}

// request: { repo, repoPath, gitCommonDir, paths, mode, stableTree, env, exclusive, sessionId }
function evaluateClaim(request, state) {
  const conflicts = [];
  for (const lock of state.locks) {
    if (lock._parseError) {
      conflicts.push({ lock: lock._name, live: 'UNPARSEABLE', kind: 'UNPARSEABLE',
        detail: 'lock file could not be parsed: ' + lock._parseError });
      continue;
    }
    if (request.sessionId && lock.sessionId === request.sessionId) continue;
    const live = liveness(lock._session);
    if (live === 'TERMINAL') continue; // owner declared itself finished: positive evidence
    const c = conflictBetween(lock, request);
    if (!c) continue;
    conflicts.push({
      lock: lock._name,
      sessionId: lock.sessionId,
      workOrder: lock.workOrder || null,
      mode: lock.mode,
      repo: lock.repo,
      paths: lock.paths,
      live,
      heartbeatAgeMin: Math.round(ageMinutes(lock.heartbeatAt)),
      ...c,
    });
  }
  let decision = 'ALLOW';
  if (conflicts.length) {
    decision = conflicts.every((c) => c.live === 'LIVE') ? 'BLOCKED' : 'BLOCKED_STALE_UNVERIFIED';
  }
  return { decision, conflicts };
}

// ---- read-only repository discovery -------------------------------------
function git(cwd, args) {
  try {
    return execFileSync('git', ['--no-optional-locks', ...args], {
      cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch {
    return null;
  }
}

// Memoised per process: repository topology does not change inside one CLI
// invocation, and acquireClaim would otherwise spawn ~10 git processes every
// call. Pass true to force a fresh scan in a long-lived process.
let _reposCache = null;
function discoverRepos(force) {
  if (_reposCache && !force) return _reposCache;
  const out = [];
  // Top-level entries tracked by the parent repo are that repo's own content,
  // not separate projects. They belong to repo '.' and are not listed twice.
  const parentTracked = new Set((git(ROOT, ['ls-tree', '--name-only', 'HEAD']) || '').split('\n').filter(Boolean));
  const entries = ['.', ...fs.readdirSync(ROOT, { withFileTypes: true })
    .filter((d) => d.isDirectory() && !d.name.startsWith('.') && d.name !== 'node_modules')
    .filter((d) => !parentTracked.has(d.name))
    .map((d) => d.name)];
  for (const key of entries) {
    const p = path.join(ROOT, key === '.' ? '' : key);
    const dotgit = path.join(p, '.git');
    let kind = 'plain';
    if (fs.existsSync(dotgit)) kind = fs.statSync(dotgit).isDirectory() ? 'repo' : 'worktree';
    if (kind === 'plain') { out.push({ repo: key, path: p, kind }); continue; }
    const dirty = git(p, ['status', '--porcelain']);
    out.push({
      repo: key,
      path: p,
      kind,
      branch: git(p, ['branch', '--show-current']) || '(detached)',
      head: git(p, ['rev-parse', '--short', 'HEAD']),
      gitCommonDir: path.resolve(p, git(p, ['rev-parse', '--git-common-dir']) || '.git'),
      dirtyCount: dirty === null ? null : (dirty === '' ? 0 : dirty.split('\n').length),
    });
  }
  _reposCache = out;
  return out;
}

function claudePids() {
  try {
    const raw = execFileSync('ps', ['-eo', 'pid=,etime=,command='], { encoding: 'utf8' });
    return raw.split('\n')
      .filter((l) => /claude\.app\/Contents\/MacOS\/claude/.test(l) && !/disclaimer/.test(l))
      .map((l) => {
        const m = l.trim().match(/^(\d+)\s+(\S+)/);
        return m ? { pid: Number(m[1]), etime: m[2] } : null;
      })
      .filter(Boolean);
  } catch {
    return [];
  }
}

// =========================================================================
// Atomic claim acquisition (WO-0002)
// =========================================================================
//
// The primitive is mkdir(2). POSIX requires directory creation to be atomic
// and to fail with EEXIST if the name already exists, so of any number of
// simultaneous contenders exactly one mkdir returns success. Node surfaces
// that directly as fs.mkdirSync throwing EEXIST. This workspace lives on a
// local APFS volume, where that guarantee holds; it is NOT safe over NFSv2 or
// some SMB mounts, which is why the mechanism is documented rather than
// assumed.
//
// A single global mutex serialises the whole evaluate-then-commit transition,
// because conflict detection is RELATIONAL -- overlapping globs, shared
// environments, exclusive resources, linked worktrees -- and cannot be reduced
// to one canonical filename that contenders could race on individually.
//
// The critical section does filesystem reads of .ai/ and a few atomic renames,
// nothing else. Repository discovery (which spawns git) happens BEFORE the
// mutex is taken. Nothing slow is ever done while holding it.

const MUTEX_TIMEOUT_MS = Number(process.env.AI_MUTEX_TIMEOUT_MS || 5000);
const MUTEX_STALE_SECONDS = Number(process.env.AI_MUTEX_STALE_SECONDS || 120);
const _sleepBuf = new Int32Array(new SharedArrayBuffer(4));

function sleepSync(ms) { Atomics.wait(_sleepBuf, 0, 0, ms); }

function processAlive(pid) {
  if (!pid) return false;
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}

// Write JSON through a temp file and rename(2). rename is atomic, so a reader
// sees either the old file or the complete new one, never a half-written one.
// Temp names end in .tmp-<n> so the '.json' reader filter skips them even if a
// crash leaves one behind.
function atomicWriteJson(file, obj) {
  const tmp = file + '.tmp-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
  const fd = fs.openSync(tmp, 'wx');
  try {
    try {
      fs.writeSync(fd, JSON.stringify(obj, null, 2) + '\n');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    fs.renameSync(tmp, file);
  } catch (e) {
    // Whatever failed -- the write, the fsync, the rename -- the temp file is
    // ours and nobody else will ever clean it up.
    try { fs.unlinkSync(tmp); } catch { /* best effort: a remnant is invisible to readers anyway */ }
    throw e;
  }
}

// ---- process identity (session ownership) -------------------------------
// One `ps` call gives every process's parent and elapsed time. Used only on the
// rare path where a claim names an existing session whose recorded pid is alive
// and is not the caller's --pid; never on the hot path of an ordinary claim.
function parseEtime(s) {
  // [[dd-]hh:]mm:ss
  const m = /^(?:(?:(\d+)-)?(\d+):)?(\d+):(\d+)$/.exec(String(s).trim());
  if (!m) return null;
  return ((Number(m[1] || 0) * 24 + Number(m[2] || 0)) * 60 + Number(m[3])) * 60 + Number(m[4]);
}
function processTable() {
  const table = new Map();
  try {
    // comm= last: on macOS it is the executable's full path, which may contain spaces.
    const raw = execFileSync('ps', ['-eo', 'pid=,ppid=,etime=,comm='], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
    for (const line of raw.split('\n')) {
      const m = line.trim().match(/^(\d+)\s+(\d+)\s+(\S+)(?:\s+(.*))?$/);
      if (m) table.set(Number(m[1]), { ppid: Number(m[2]), etimeSec: parseEtime(m[3]), command: m[4] || '' });
    }
  } catch { /* no ps: ancestry unknown, which only ever makes the check stricter */ }
  return table;
}
/** This process and every ancestor of it, as a Set of pids. */
function ancestryOf(pid, table) {
  const out = new Set();
  let cur = pid;
  for (let i = 0; i < 256 && cur && !out.has(cur); i++) {
    out.add(cur);
    const row = table.get(cur);
    if (!row) break;
    cur = row.ppid;
  }
  return out;
}

// ---- session anchor (WO-0775) --------------------------------------------
// Claude Code runs every Bash tool call in a fresh, short-lived shell, so the
// pid `claim` records is gone a moment later and only the one-time owner token
// could prove ownership afterwards. The ANCHOR is the long-lived agent runtime
// above the caller: the nearest ancestor that is a Claude Code process. One
// Claude Code session = one such process; every shell, tool call and subagent
// of that session descends from it, and a different Claude Code session has a
// different one. Matched conservatively (an executable named exactly `claude`
// in a claude-code install, or the `claude` CLI); the desktop app (`Claude`)
// is never an anchor. AI_SESSION_ANCHOR=off records none (tests, opt-out).
function isAgentRuntime(command) {
  const cmd = String(command || '');
  if (cmd.split('/').pop() === 'claude') return /\/claude-code[^/]*\//.test(cmd) || /\/bin\/claude$/.test(cmd);
  return /\/\.local\/share\/claude\/versions\/[^/]+$/.test(cmd);
}
const anchorFingerprint = (command) => crypto.createHash('sha256').update(String(command)).digest('hex').slice(0, 16);
/** The nearest Claude Code ancestor of `pid`, as an anchor record, or null. */
function findAnchor(pid, table, nowMs = Date.now()) {
  if (String(process.env.AI_SESSION_ANCHOR || '').toLowerCase() === 'off') return null;
  // Record only the caller's NEAREST boundary, and only if it is recordable. A
  // nested runtime seen as bare `claude`/`claude.exe` is a boundary but not
  // recordable: then record nothing (token fallback) -- never the OUTER runtime,
  // which would let the outer session act as this one and lock this one out.
  const b = nearestBoundary(pid, table);
  const r = nearestRuntime(pid, table, nowMs);
  return r && r.pid === b ? r : null;
}
// The barrier, deliberately LOOSER than isAgentRuntime (which decides what may be
// RECORDED as an anchor). macOS `ps comm=` is argv[0], so a nested runtime started
// via PATH shows as bare `claude` or `claude.exe` (npm native binary). Any such
// process between the caller and the anchor is another session: fail closed.
function isRuntimeBoundary(command) {
  const cmd = String(command || '');
  return /^claude(\.exe)?$/i.test(cmd.split('/').pop()) || cmd.includes('/claude-code') || cmd.includes('/.local/share/claude/versions/');
}
/** The nearest ancestor of `pid` that is a runtime boundary (loose predicate), or null. */
function nearestBoundary(pid, table) {
  const seen = new Set();
  let cur = table.has(pid) ? table.get(pid).ppid : null;
  for (let i = 0; i < 256 && cur && cur > 1 && !seen.has(cur); i++) {
    seen.add(cur);
    const row = table.get(cur);
    if (!row) return null;
    if (isRuntimeBoundary(row.command)) return cur;
    cur = row.ppid;
  }
  return null;
}
/** Env-independent: the nearest ancestor of `pid` that is a recordable agent runtime (strict). */
function nearestRuntime(pid, table, nowMs = Date.now()) {
  const seen = new Set();
  let cur = table.has(pid) ? table.get(pid).ppid : null;
  for (let i = 0; i < 256 && cur && cur > 1 && !seen.has(cur); i++) {
    seen.add(cur);
    const row = table.get(cur);
    if (!row) return null;
    if (isAgentRuntime(row.command) && row.etimeSec != null) {
      return { pid: cur, startedAt: new Date(nowMs - row.etimeSec * 1000).toISOString(), fingerprint: anchorFingerprint(row.command), runtime: 'claude-code' };
    }
    cur = row.ppid;
  }
  return null;
}
/**
 * State of a recorded anchor for a caller: 'ok' (alive, same process, and the
 * caller's NEAREST runtime ancestor), 'foreign' (alive, same process, but not
 * the caller's nearest runtime -- an unrelated caller, or one under a nested or
 * spoofed runtime in between, e.g. `claude -p` dispatched from a Bash call:
 * that is another Claude Code session), 'dead', or 'recycled' (the pid now
 * belongs to another process).
 */
function anchorStatus(anchor, callerPid, table, nowMs = Date.now()) {
  const apid = Number(anchor && anchor.pid) || 0;
  if (apid <= 1) return 'dead';
  const row = table.get(apid);
  // Not in the table: if it still answers kill(0) the table is incomplete, so
  // treat it as alive but unproven (never as proof).
  if (!row) return processAlive(apid) ? 'foreign' : 'dead';
  const recordedStart = Date.parse(anchor.startedAt || '');
  if (row.etimeSec == null || !Number.isFinite(recordedStart)) return 'recycled';
  if (Math.abs(nowMs - row.etimeSec * 1000 - recordedStart) > PID_RECYCLE_SLACK_MS) return 'recycled';
  if (anchor.fingerprint && row.command != null && anchorFingerprint(row.command) !== anchor.fingerprint) return 'recycled';
  // ok only if the anchor is the caller's nearest runtime boundary (loose), and
  // is itself still a recordable runtime with the recorded fingerprint.
  return nearestBoundary(callerPid, table) === apid && isAgentRuntime(row.command) ? 'ok' : 'foreign';
}

function mutexDir() { return path.join(AI_DIR, 'runtime', 'claim-mutex'); }

// Recovery is deliberately narrow. A mutex is NEVER removed because time
// passed. It is removed only when the owner record is readable, names this
// host, names a pid that is provably gone, and the mutex is older than
// MUTEX_STALE_SECONDS. The removal itself races safely: the recovering
// contender renames the directory to a tombstone, and rename fails for
// everyone who loses, so only one contender ever clears it.
function tryRecoverMutex(dir) {
  let owner = null;
  try { owner = JSON.parse(fs.readFileSync(path.join(dir, 'owner.json'), 'utf8')); } catch { /* unreadable */ }
  if (!owner) {
    return { recovered: false, reason: 'the mutex has no readable owner record; refusing to clear it automatically -- inspect it by hand' };
  }
  if (owner.host !== os.hostname()) {
    return { recovered: false, reason: 'the mutex is held from host "' + owner.host + '", not this one', owner };
  }
  if (processAlive(owner.pid)) {
    return { recovered: false, reason: 'the mutex owner (pid ' + owner.pid + ', session ' + owner.sessionId + ') is still running', owner };
  }
  const ageSec = (Date.now() - Date.parse(owner.acquiredAt || 0)) / 1000;
  if (!(ageSec >= MUTEX_STALE_SECONDS)) {
    return { recovered: false, reason: 'owner pid ' + owner.pid + ' is gone but the mutex is only ' + Math.round(ageSec) + 's old (threshold ' + MUTEX_STALE_SECONDS + 's); waiting rather than assuming', owner };
  }
  const tomb = dir + '.dead-' + process.pid + '-' + Date.now();
  try { fs.renameSync(dir, tomb); } catch { return { recovered: false, reason: 'another contender is already recovering this mutex', owner }; }
  fs.rmSync(tomb, { recursive: true, force: true });
  return { recovered: true, owner, ageSec: Math.round(ageSec) };
}

function acquireMutex(sessionId, timeoutMs = MUTEX_TIMEOUT_MS) {
  const dir = mutexDir();
  fs.mkdirSync(path.dirname(dir), { recursive: true });
  const deadline = Date.now() + timeoutMs;
  let recovered = null;
  for (;;) {
    try {
      fs.mkdirSync(dir); // <-- the atomic primitive. Exactly one contender wins.
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
      if (Date.now() < deadline) { sleepSync(1 + Math.floor(Math.random() * 5)); continue; } // jitter, so contenders do not lockstep
      const r = tryRecoverMutex(dir);
      if (r.recovered) { recovered = r; continue; }
      return { held: false, reason: r.reason, owner: r.owner || null };
    }
    try {
      atomicWriteJson(path.join(dir, 'owner.json'), {
        sessionId, pid: process.pid, host: os.hostname(), acquiredAt: new Date().toISOString(),
      });
      return { held: true, dir, recovered };
    } catch (e) {
      // We won the mkdir but could not say so. A mutex with no owner record is
      // one nobody may ever clear automatically, so give it straight back.
      fs.rmSync(dir, { recursive: true, force: true });
      throw e;
    }
  }
}

function releaseMutex(handle) {
  if (!handle || !handle.held) return;
  fs.rmSync(handle.dir, { recursive: true, force: true });
}

// ---- the claim transaction ---------------------------------------------
function lockIdFor(claim) {
  const key = [claim.repo, claim.mode, claim.env || '', claim.stableTree ? 'stable' : '',
    claim.scope || '', (claim.exclusive || []).slice().sort().join('|'),
    (claim.paths || []).slice().sort().join('|')].join('|~|');
  const h = crypto.createHash('sha1').update(key).digest('hex').slice(0, 8);
  const slug = String(claim.repo === '.' ? 'root' : claim.repo).replace(/[^a-z0-9]+/gi, '-').toLowerCase().slice(0, 18);
  return slug + '-' + h;
}

function sameClaim(a, b) {
  const norm = (x) => JSON.stringify({
    repo: x.repo, mode: x.mode, env: x.env || null, stableTree: !!x.stableTree,
    scope: scopeOf(x), exclusive: (x.exclusive || []).slice().sort(),
    paths: (x.paths || []).slice().sort(),
  });
  return norm(a) === norm(b);
}

// ---- session ownership --------------------------------------------------
// A session id is a name, not a credential, and a second process that named an
// existing session used to be treated as that session: its claims were never
// blocked by the session's own locks, and it overwrote the recorded pid. Now an
// act under an EXISTING session -- a claim, a release, a heartbeat that ends it
// -- must come from its owner. The owner is recognised by:
//
//   1. the recorded pid is not alive (or was recycled: the live process with
//      that number started after the pid was recorded) -- nothing to protect.
//      A session registered WITHOUT --pid records the short-lived `claim`
//      process, so it is always in this case and has no protection at all;
//   2. the recorded pid is this process, or this process's DIRECT parent (a
//      dispatcher that spawns `claim` itself);
//   3. the caller presents the session's owner token (--owner-token, or env
//      AI_SESSION_TOKEN), minted once when the session is created.
//
// Sessions created before `ownershipRule: 2` existed (tokened or not)
// additionally accept, as before: --pid equal to the recorded pid, and the
// recorded pid being ANY ancestor of this process. Ancestry is weak evidence --
// every subagent and every shell of one Claude CLI process descends from it, so
// it cannot tell one agent from another -- which is why a session created under
// rule 2 does not accept it beyond the direct parent, and never accepts a bare
// --pid, which any caller can type. The rule is stamped on the session at
// creation, so live sessions are never moved to a stricter rule mid-work.
//
// Rule 3 (WO-0775) adds the ANCHOR (see findAnchor): a session created under
// it -- or a rule-2 session whose owner proved itself with its token, self or
// parent -- records the Claude Code process it runs under. Afterwards:
//
//   4. the recorded anchor is alive, is the same process (start time within
//      PID_RECYCLE_SLACK_MS and command fingerprint), and is an ancestor of
//      this process: proof 'anchor'. Every shell, tool call and subagent of
//      that Claude Code session is its delegate and passes; another Claude
//      Code session has another anchor and does not.
//   5. while the anchor is alive, rule 1 no longer applies: a dead recorded
//      pid does not open the session to a caller outside the anchor.
//
// A dead or recycled anchor proves nothing (the token still does). Only an
// ownership-proven call (token, self, parent) may add or replace an anchor,
// and never one that is still alive: a session that lost its token and its
// anchor is not adopted -- start a new session.
//
// Anything else is refused with SESSION_NOT_OWNED (exit 13). This is a guard
// against accidental reuse -- a copied command, a stale env var -- not a
// security boundary: the token's hash sits in a world-readable file and any
// local process could forge a record.
const SESSION_STATUSES_WAITING = new Set(['WAITING', 'BLOCKED']);
// 2 = the strict rule below: caller or direct parent, or the token. Sessions
// without it (created before it existed, token or not) keep ancestry.
// 3 = rule 2 plus the anchor (identical to 2 while no anchor is recorded).
const OWNERSHIP_RULE = 3;
const ANCHOR_RULE = 3;
// Proofs strong enough to record or replace an anchor. Never 'recorded-pid-gone'.
const ANCHOR_UPGRADE_PROOFS = new Set(['new-session', 'token', 'self', 'parent']);
const PID_RECYCLE_SLACK_MS = 5000;
const tokenHash = (t) => crypto.createHash('sha256').update(String(t)).digest('hex');

function newOwnerToken() { return crypto.randomBytes(18).toString('base64url'); }

/**
 * The anchor to record on `session` after an ownership check `own` succeeded,
 * or null to leave it as it is. A new session gets the caller's anchor; an
 * existing rule >= 2 session gets one only on a strong proof and only when it
 * has none or its anchor is dead/recycled. Legacy (< 2) sessions are never touched.
 * A session that names its owner process (`--pid`, a dispatcher) or whose
 * recorded pid is still alive keeps pid-based ownership: it gets no anchor,
 * which would open it to every process under the caller's runtime.
 */
function anchorToRecord(session, own, table, callerPid = process.pid, opts = {}) {
  if (!own || !own.ok || !ANCHOR_UPGRADE_PROOFS.has(own.proof)) return null;
  if (opts.explicitPid || own.recordedLive) return null;
  if (session) {
    if (!(Number(session.ownershipRule) >= 2) || TERMINAL_SESSION_STATUS.has(session.status)) return null;
    if (session.anchor && Number(session.ownershipRule) >= ANCHOR_RULE) {
      const st = anchorStatus(session.anchor, callerPid, table());
      if (st === 'ok' || st === 'foreign') return null;
    }
  }
  return findAnchor(callerPid, table());
}

/**
 * Decide whether `request` ({ pid, ownerToken }) may act as `session`.
 * `ctx.table()` lazily returns the process table. `opts.allowTerminal` lets a
 * finished session's owner still release its leftover locks. Returns
 * { ok, proof, recordedLive } or { ok:false, result, exitCode, error }.
 */
function sessionOwnership(session, request, ctx, opts) {
  if (!session) return { ok: true, proof: 'new-session', recordedLive: false };
  if (TERMINAL_SESSION_STATUS.has(session.status) && !(opts && opts.allowTerminal)) {
    return {
      ok: false, result: 'SESSION_TERMINAL', exitCode: 14,
      error: 'session ' + session.sessionId + ' is ' + session.status + '; a finished session is not resumed by claiming under it. Start a new session (omit --session, or use a new id).',
    };
  }
  const recorded = Number(session.pid) || null;
  if (recorded && recorded === process.pid) return { ok: true, proof: 'self', recordedLive: true };
  // Which rule a session lives under is recorded ON the session, when it is
  // created. Changing the rule underneath a live session would lock it out of
  // its own record mid-work, so only sessions created under rule 2 get it.
  const strict = Number(session.ownershipRule) >= 2;
  const callerPid = (ctx && ctx.callerPid) || process.pid;
  const callerPpid = (ctx && ctx.callerPpid) || process.ppid;
  let recordedLive = false;
  if (recorded && recorded > 1 && processAlive(recorded)) {
    recordedLive = true;
    const row = ctx.table().get(recorded);
    const recordedAt = Date.parse(session.pidRecordedAt || session.startedAt || '');
    if (row && row.etimeSec != null && Number.isFinite(recordedAt)) {
      const startedMs = Date.now() - row.etimeSec * 1000;
      if (startedMs > recordedAt + PID_RECYCLE_SLACK_MS) recordedLive = false; // pid was recycled
    }
  } else if (recorded === 1) {
    recordedLive = true; // launchd: always alive, ancestor of everything -- only the token proves anything
  }
  // The environment token counts as proof for an existing session only.
  const token = request.ownerToken || process.env.AI_SESSION_TOKEN || null;
  const tokenOk = !!(token && session.ownerTokenHash && tokenHash(token) === session.ownerTokenHash);
  const anchor = Number(session.ownershipRule) >= ANCHOR_RULE && session.anchor
    ? anchorStatus(session.anchor, callerPid, ctx.table()) : null;
  const anchorLive = anchor === 'ok' || anchor === 'foreign';
  if (tokenOk) return { ok: true, proof: 'token', recordedLive, anchor };
  // parent before anchor: a stronger proof is never reported as the weaker one.
  if (recordedLive && recorded > 1 && recorded === callerPpid) return { ok: true, proof: 'parent', recordedLive, anchor };
  if (anchor === 'ok') return { ok: true, proof: 'anchor', recordedLive, anchor };
  if (!recordedLive && !anchorLive) return { ok: true, proof: 'recorded-pid-gone', recordedLive, anchor };
  const legacy = !strict;
  if (legacy && recordedLive && recorded > 1) {
    if (request.pid != null && Number(request.pid) === recorded) return { ok: true, proof: 'pid', recordedLive };
    if (ancestryOf(callerPid, ctx.table()).has(recorded)) return { ok: true, proof: 'ancestry', recordedLive };
  }
  if (!recordedLive) {
    return {
      ok: false, result: 'SESSION_NOT_OWNED', exitCode: 13,
      error: 'session ' + session.sessionId + ' belongs to the live Claude Code process ' + session.anchor.pid +
        ', which is not an ancestor of this process' +
        (token ? ', and the owner token presented does not match' : ', and no owner token was presented') +
        '. Use your own session (omit --session to mint one), or pass --owner-token / AI_SESSION_TOKEN if this really is that session.',
    };
  }
  return {
    ok: false, result: 'SESSION_NOT_OWNED', exitCode: 13,
    error: 'session ' + session.sessionId + ' belongs to live pid ' + recorded +
      (legacy ? ', which is neither this process, one of its ancestors, nor the --pid given'
        : ', which is neither this process nor its direct parent') +
      (token ? ', and the owner token presented does not match' : ', and no owner token was presented') +
      '. Use your own session (omit --session to mint one), or pass --owner-token / AI_SESSION_TOKEN if this really is that session.',
  };
}

// request: { sessionId, agent, role, workOrder, task, notes, pid, ownerToken, claims: [...] }
// Returns { result, exitCode, ... }. Never throws for ordinary outcomes.
function acquireClaim(request) {
  const now = () => new Date().toISOString();

  // --- validation and repo resolution, all OUTSIDE the critical section ---
  if (!request.sessionId) return { result: 'INVALID', exitCode: 2, error: 'sessionId is required' };
  if (!Array.isArray(request.claims) || !request.claims.length) {
    return { result: 'INVALID', exitCode: 2, error: 'at least one claim is required' };
  }
  if (request.workOrder) {
    if (!/^WO-\d{4}$/.test(request.workOrder)) {
      return { result: 'INVALID', exitCode: 2, error: 'work order must look like WO-0001, got "' + request.workOrder + '"' };
    }
    if (!fs.existsSync(path.join(AI_DIR, 'work-orders', request.workOrder + '.json'))) {
      return { result: 'INVALID', exitCode: 2, error: 'unknown work order ' + request.workOrder + ' (no record in .ai/work-orders/)' };
    }
  }
  const repos = new Map(discoverRepos().map((r) => [r.repo, r]));
  const resolved = [];
  for (const c of request.claims) {
    if (!c.repo) return { result: 'INVALID', exitCode: 2, error: 'each claim needs a repo' };
    if (!MODES.includes(c.mode)) return { result: 'INVALID', exitCode: 2, error: 'bad mode "' + c.mode + '" (expected ' + MODES.join(', ') + ')' };
    if (c.mode === 'DEPLOY' && !c.env) return { result: 'INVALID', exitCode: 2, error: 'DEPLOY claims require an environment' };
    if (c.scope && !['worktree', 'repository'].includes(c.scope)) {
      return { result: 'INVALID', exitCode: 2, error: 'scope must be worktree or repository' };
    }
    const known = repos.get(c.repo);
    if (!known) return { result: 'INVALID', exitCode: 2, error: 'unknown repo "' + c.repo + '" under ' + ROOT };
    const rp = resolveClaimPaths(c.paths, known.path, c.repo);
    if (rp.error) return { result: 'INVALID', exitCode: 2, error: rp.error };
    const paths = rp.paths;
    const over = coordinationOverreach(c.repo, paths, c.mode);
    const broadReason = c.broadReason != null && String(c.broadReason).trim() ? String(c.broadReason).trim() : null;
    if (over && (over.kind === 'FORBIDDEN' || !broadReason)) {
      return { result: 'INVALID', exitCode: 2, error: over.why, overreach: over };
    }
    resolved.push({
      sessionId: request.sessionId, lockId: c.lockId || null, workOrder: request.workOrder || null,
      repo: c.repo, repoPath: known.path, gitCommonDir: known.gitCommonDir || null,
      paths, mode: c.mode, stableTree: !!c.stableTree, scope: c.scope || null,
      env: c.env || null, exclusive: c.exclusive || [], reason: c.reason || request.task || '',
      ...(over ? { broadReason } : {}),
    });
  }
  for (const r of resolved) if (!r.lockId) r.lockId = lockIdFor(r);
  if (request.pid != null && (!Number.isInteger(Number(request.pid)) || Number(request.pid) <= 1)) {
    return { result: 'INVALID', exitCode: 2, error: 'pid must be an integer greater than 1 (pid 1 is an ancestor of every process), got "' + request.pid + '"' };
  }

  // The process table is needed only when the session already exists under a
  // live pid that is not the caller's --pid. Look before the mutex so that the
  // `ps` call is not made while holding it; re-checked inside regardless.
  const sessionFile = path.join(AI_DIR, 'sessions', request.sessionId + '.json');
  let _table = null;
  const table = () => _table || (_table = processTable());
  let pre = null;
  try { pre = JSON.parse(fs.readFileSync(sessionFile, 'utf8')); } catch { /* no record yet */ }
  // Also needed to find (or check) the session's anchor (WO-0775).
  if (!pre || pre.anchor || Number(pre.ownershipRule) >= 2 ||
    (pre.pid && pre.pid !== process.pid && pre.pid !== process.ppid && processAlive(pre.pid))) table();

  // --- critical section ---------------------------------------------------
  let mutex;
  try { mutex = acquireMutex(request.sessionId); }
  catch (err) {
    return { result: 'INTERNAL_ERROR', exitCode: 3, error: String((err && err.stack) || err), rolledBack: true, rollbackErrors: [] };
  }
  if (!mutex.held) {
    return { result: 'MUTEX_BUSY', exitCode: 12, error: mutex.reason, mutexOwner: mutex.owner };
  }
  // Every file this transaction writes, with what was there before. If
  // anything fails part-way, all of it is put back BEFORE the mutex is
  // released, so no reader ever sees half a transaction.
  const written = [];
  const commit = (file, obj) => {
    let prior = null;
    try { prior = fs.readFileSync(file, 'utf8'); } catch { /* new file */ }
    atomicWriteJson(file, obj); // throws with the file untouched: temp + rename
    written.push({ file, prior });
  };
  try {
    const state = loadState();

    let session = null;
    try { session = JSON.parse(fs.readFileSync(sessionFile, 'utf8')); } catch { /* new session */ }
    const own = sessionOwnership(session, request, { table });
    if (!own.ok) {
      return { result: own.result, exitCode: own.exitCode, error: own.error, sessionId: request.sessionId, acquired: [] };
    }

    const existingBySession = new Map(
      state.locks.filter((k) => k.sessionId === request.sessionId).map((k) => [k.lockId, k])
    );

    const conflicts = [];
    for (const r of resolved) {
      const res = evaluateClaim(r, state);
      if (res.decision !== 'ALLOW') conflicts.push({ claim: r.repo + ':' + r.paths.join(','), decision: res.decision, conflicts: res.conflicts });
    }
    if (conflicts.length) {
      // All-or-nothing: nothing is written, so no partial ownership can linger.
      const anyStale = conflicts.some((c) => c.decision === 'BLOCKED_STALE_UNVERIFIED');
      return {
        result: anyStale ? 'BLOCKED_STALE_UNVERIFIED' : 'BLOCKED',
        exitCode: anyStale ? 11 : 10,
        acquired: [], blocked: conflicts,
      };
    }

    const ts = now();
    const txId = 'tx-' + crypto.randomBytes(5).toString('hex');
    const acquired = [];
    for (const r of resolved) {
      const prior = existingBySession.get(r.lockId);
      const already = prior && sameClaim(prior, r);
      const lock = {
        sessionId: r.sessionId, lockId: r.lockId, workOrder: r.workOrder, repo: r.repo,
        repoPath: r.repoPath, gitCommonDir: r.gitCommonDir, paths: r.paths, mode: r.mode,
        stableTree: r.stableTree, scope: scopeOf(r), env: r.env, exclusive: r.exclusive,
        reason: r.reason, txId: already ? prior.txId || txId : txId,
        createdAt: already ? prior.createdAt : ts, heartbeatAt: ts, expiresHint: null,
      };
      if (r.broadReason) lock.broadReason = r.broadReason;
      commit(path.join(AI_DIR, 'locks', r.sessionId + '-' + r.lockId + '.json'), lock);
      acquired.push({ ...lock, state: already ? 'ALREADY_OWNED' : 'ACQUIRED' });
    }

    const claimedPaths = [...new Set([
      ...(session ? session.claimedPaths || [] : []),
      ...acquired.map((l) => l.repo + ':' + l.paths.join(',')),
    ])];
    // A live recorded pid is never replaced: that is the process that owns the
    // session. A dead or absent one is replaced by --pid when given.
    const keepPid = session && own.recordedLive;
    const pid = keepPid ? session.pid
      : (request.pid != null ? request.pid : (session && session.pid != null ? session.pid : process.pid));
    const pidChanged = !session || pid !== session.pid;
    // Status: a WAITING/BLOCKED session that just acquired is working again;
    // any other non-terminal status is the session's own statement and is kept.
    //
    // WO-0067: unless its waitingOn names the exact claim it is waiting for
    // (`heartbeat --waiting-claim`) and what it just acquired does not cover
    // that claim. Then it picked up UNRELATED work while still waiting, which
    // the protocol allows -- and the wait, and what would end it, stay on record
    // instead of being erased by the first unrelated acquisition. A waitingOn
    // without `claim` (every record before this) resumes on any acquisition,
    // exactly as before.
    const wc = session && SESSION_STATUSES_WAITING.has(session.status) && session.waitingOn && session.waitingOn.claim;
    const resumes = !wc || acquired.some((l) => l.repo === wc.repo && l.mode === wc.mode && claimCovers(l.paths, wc.paths));
    const status = request.status ||
      (session && session.status && (!SESSION_STATUSES_WAITING.has(session.status) || !resumes) ? session.status : 'ACTIVE');
    let ownerToken = null;
    let ownerTokenHash = session ? session.ownerTokenHash || null : null;
    if (!session) {
      ownerToken = request.ownerToken || newOwnerToken();
      ownerTokenHash = tokenHash(ownerToken);
    }
    const merged = {
      sessionId: request.sessionId,
      agent: request.agent || (session && session.agent) || 'unknown agent',
      role: request.role || (session && session.role) || 'engineer',
      pid,
      workOrder: request.workOrder || (session && session.workOrder) || null,
      task: request.task || (session && session.task) || '',
      status,
      startedAt: (session && session.startedAt) || ts,
      heartbeatAt: ts,
      workspaceRoot: ROOT,
      repos: [...new Set([...(session ? session.repos || [] : []), ...acquired.map((l) => l.repo)])],
      branch: { ...(session ? session.branch || {} : {}) },
      startingHead: { ...(session ? session.startingHead || {} : {}) },
      claimedPaths,
      waitingOn: SESSION_STATUSES_WAITING.has(status) ? (session && session.waitingOn) || null : null,
      notes: request.notes != null ? request.notes : (session && session.notes) || '',
      endedAt: null,
    };
    if (ownerTokenHash) merged.ownerTokenHash = ownerTokenHash;
    // The ownership rule is fixed at creation and never upgraded underneath a
    // live session (see sessionOwnership).
    let ownershipRule = session ? session.ownershipRule : OWNERSHIP_RULE;
    // WO-0775: the one sanctioned upgrade -- the proven owner records its anchor.
    const anchor = anchorToRecord(session, own, table, process.pid, { explicitPid: request.pid != null });
    if (anchor) {
      merged.anchor = anchor;
      ownershipRule = Math.max(Number(ownershipRule) || 0, ANCHOR_RULE);
    } else if (session && session.anchor) merged.anchor = session.anchor;
    if (ownershipRule != null) merged.ownershipRule = ownershipRule;
    const pidRecordedAt = pidChanged ? ts : (session && session.pidRecordedAt) || null;
    if (pidRecordedAt) merged.pidRecordedAt = pidRecordedAt;
    for (const l of acquired) {
      const info = repos.get(l.repo);
      if (info && info.branch && merged.branch[l.repo] === undefined) merged.branch[l.repo] = info.branch;
      if (info && info.head && merged.startingHead[l.repo] === undefined) merged.startingHead[l.repo] = info.head;
    }
    commit(sessionFile, merged);

    return {
      result: acquired.every((l) => l.state === 'ALREADY_OWNED') ? 'ALREADY_OWNED' : 'ACQUIRED',
      exitCode: 0, sessionId: request.sessionId, workOrder: merged.workOrder, txId,
      locks: acquired, mutexRecovered: mutex.recovered || null,
      ownership: own.proof,
      ...(merged.anchor ? { anchor: merged.anchor } : {}),
      ...(ownerToken ? { ownerToken } : {}),
    };
  } catch (err) {
    const rb = rollback(written);
    return {
      result: 'INTERNAL_ERROR', exitCode: 3, error: String((err && err.stack) || err),
      rolledBack: rb.ok, rollbackErrors: rb.errors,
    };
  } finally {
    releaseMutex(mutex);
  }
}

// Undo a failed transaction's writes, newest first, while the mutex is still
// held: a file the transaction created is removed, a file it replaced gets its
// previous bytes back. `ok` is false if any of that could not be done -- the
// caller then knows the on-disk state needs a human, rather than assuming.
function rollback(written) {
  const errors = [];
  for (const w of written.slice().reverse()) {
    try {
      if (w.prior === null) {
        try { fs.unlinkSync(w.file); } catch (e) { if (e.code !== 'ENOENT') throw e; }
      } else {
        const tmp = w.file + '.tmp-rb-' + process.pid + '-' + Math.random().toString(36).slice(2, 8);
        try {
          fs.writeFileSync(tmp, w.prior);
          fs.renameSync(tmp, w.file);
        } catch (e) {
          try { fs.unlinkSync(tmp); } catch { /* */ }
          // Last resort, still under the mutex so no reader races it: put the
          // old bytes back in place. Non-atomic, but better than leaving the
          // transaction's version standing.
          fs.writeFileSync(w.file, w.prior);
        }
      }
    } catch (e) {
      errors.push(path.basename(w.file) + ': ' + (e && e.message));
    }
  }
  return { ok: errors.length === 0, errors };
}

// Release is a coordination-state transition like any other, so it happens
// under the mutex: otherwise a heartbeat that had just read a lock could write
// it back after this removed it, and a released claim would reappear. Throws an
// Error with code 'MUTEX_BUSY' if the mutex cannot be had.
//
// Releasing is an act of the session, so it needs the same ownership as
// claiming (`who` = { pid, ownerToken }), except that a finished session's
// owner may still release what it left behind. Throws code
// 'SESSION_NOT_OWNED' (exitCode 13) otherwise.
function releaseClaim(sessionId, lockIds, who) {
  const mutex = acquireMutex('release-' + sessionId);
  if (!mutex.held) {
    const e = new Error('coordination mutex unavailable: ' + mutex.reason);
    e.code = 'MUTEX_BUSY';
    throw e;
  }
  try {
    let session = null;
    try { session = JSON.parse(fs.readFileSync(path.join(AI_DIR, 'sessions', sessionId + '.json'), 'utf8')); } catch { /* no record */ }
    let _t = null;
    const own = sessionOwnership(session, who || {}, { table: () => _t || (_t = processTable()) }, { allowTerminal: true });
    if (!own.ok) {
      const e = new Error(own.error);
      e.code = own.result;
      e.exitCode = own.exitCode;
      throw e;
    }
    const dir = path.join(AI_DIR, 'locks');
    const removed = [];
    for (const f of fs.existsSync(dir) ? fs.readdirSync(dir) : []) {
      if (!f.endsWith('.json')) continue;
      let k;
      try { k = JSON.parse(fs.readFileSync(path.join(dir, f), 'utf8')); } catch { continue; }
      if (k.sessionId !== sessionId) continue;
      if (lockIds && lockIds.length && !lockIds.includes(k.lockId)) continue;
      fs.unlinkSync(path.join(dir, f));
      removed.push(k.lockId);
    }
    return removed;
  } finally {
    releaseMutex(mutex);
  }
}

// ---- handoff identity ---------------------------------------------------
// ---- coverage: does a claim I already hold protect this path? -----------
// DISTINCT FROM `overlaps`, and deliberately so. `overlaps` answers "could two
// patterns ever touch the same file?" and is symmetric; it is the conflict
// question and nothing here changes it. This answers "is every file `req` can
// match already inside `held`?" -- containment, which is directional and much
// stricter. A guarded suite uses it for one purpose only: to avoid taking a
// second, narrower lock when its caller already owns a wide enough one.
//
// It is deliberately INCOMPLETE and errs to `false`. Answering `false` for a
// pair that is in fact covered costs one redundant lock under the same session,
// which never self-blocks (see the sessionId skip in evaluateClaim). Answering
// `true` for a pair that is NOT covered would run a suite over paths nobody
// owns, which is the whole defect this exists to prevent. So only two shapes
// are recognised, both provable by the literal head:
//
//   held has no wildcard   -> a path: it covers itself and its subtree.
//   held ends in `/**`     -> an open prefix: it covers everything beneath it.
//
// Anything else (`src/*.ts`, `a/**/b.js`, a head with an interior `?`) is
// answered `false` rather than reasoned about.
function globCovers(held, req) {
  const hn = normalizePattern(held);
  const rn = normalizePattern(req);
  if (hn.error || rn.error) return false; // unresolvable spelling: never claim containment
  const h = hn.path;
  const r = rn.path;
  if (h === '**' || h === '') return true;
  const hi = h.search(WILDCARD);
  if (hi === -1) {
    // exact path: itself, or anything below it
    return r === h || r.startsWith(h + '/');
  }
  if (!h.endsWith('/**') || h.slice(0, -3).search(WILDCARD) !== -1) return false;
  const prefix = h.slice(0, -3); // 'company/**' -> 'company'
  return r === prefix || r.startsWith(prefix + '/');
}

// Every path in `reqPaths` is inside at least one path of `heldPaths`.
function claimCovers(heldPaths0, reqPaths0) {
  const heldPaths = flatPatterns(heldPaths0);
  const reqPaths = flatPatterns(reqPaths0);
  if (!heldPaths.length || !reqPaths.length) return false;
  return reqPaths.every((r) => heldPaths.some((h) => globCovers(h, r)));
}

// A handoff is a distinct resource, not a share of a directory. Its filename is
// derived from the work order and the session that produced it, both of which
// are known long before the work finishes -- so the writer can claim the exact
// file it will create instead of reserving a pattern and hoping.
//
// The old shape, `.ai/handoffs/WO-0010-*`, reserved a pattern, and under the
// previous path-overlap rule that pattern was compared as the whole directory:
// one session filing its handoff blocked every other session filing theirs.
const HANDOFF_DIR = '.ai/handoffs';
const HANDOFF_TOKEN = /^[A-Za-z0-9][A-Za-z0-9._-]*$/;

/**
 * The deterministic identity of one handoff. Throws on anything that would
 * escape the directory or collide by normalisation -- a handoff path is a
 * resource name, and a resource name that can be spelled two ways is not one.
 */
function handoffIdentity({ workOrder, sessionId, attempt = null }) {
  for (const [what, v] of [['work order', workOrder], ['session id', sessionId]]) {
    if (!v || !HANDOFF_TOKEN.test(String(v))) {
      throw new Error('handoff ' + what + ' must match ' + HANDOFF_TOKEN + ', got "' + v + '"');
    }
  }
  if (attempt !== null && attempt !== undefined && !/^[0-9]+$/.test(String(attempt))) {
    throw new Error('handoff attempt must be a non-negative integer, got "' + attempt + '"');
  }
  const name = workOrder + '-' + sessionId + (attempt === null || attempt === undefined ? '' : '-' + attempt) + '.md';
  return {
    workOrder, sessionId,
    attempt: attempt === null || attempt === undefined ? null : Number(attempt),
    name,
    repo: '.',
    path: HANDOFF_DIR + '/' + name,
    // The claim path is the name the conflict engine reasons about, relative to
    // the workspace repo. The file itself lives under AI_DIR, which a test
    // fixture relocates.
    absolute: path.join(AI_DIR, 'handoffs', name),
  };
}

/**
 * Read-modify-write one work-order record inside the coordination mutex, so two
 * sessions recording their own results cannot lose each other's update. The
 * critical section is one file read and one atomic rename -- milliseconds --
 * which is why the register uses the mutex rather than a claim: a claim on a
 * record would be held for the length of a session, and every other session
 * wanting to touch a different field of it would wait that long.
 *
 * `mutate` receives the record and returns it (or a replacement). It must not
 * exit the process: that would skip the release below and strand the mutex.
 */
function updateWorkOrder(id, mutate, ownerTag) {
  const file = path.join(AI_DIR, 'work-orders', id + '.json');
  const mutex = acquireMutex(ownerTag || ('workorder-' + process.pid));
  if (!mutex.held) return { ok: false, code: 12, result: 'MUTEX_BUSY', message: 'coordination mutex unavailable: ' + mutex.reason };
  try {
    let record;
    try { record = JSON.parse(fs.readFileSync(file, 'utf8')); }
    catch { return { ok: false, code: 4, result: 'NOT_FOUND', message: 'no work order ' + id }; }
    let next;
    try { next = mutate(record) || record; }
    catch (e) { return { ok: false, code: 2, result: 'INVALID', message: e.message }; }
    next.updatedAt = new Date().toISOString();
    atomicWriteJson(file, next);
    return { ok: true, record: next };
  } catch (e) {
    return { ok: false, code: 3, result: 'INTERNAL_ERROR', message: String((e && e.stack) || e) };
  } finally {
    releaseMutex(mutex);
  }
}

module.exports = {
  get AI_DIR() { return AI_DIR; }, setAiDir, ROOT, STALE_MINUTES, MUTATING, MODES, TERMINAL_SESSION_STATUS,
  MUTEX_TIMEOUT_MS, MUTEX_STALE_SECONDS,
  atomicWriteJson, acquireMutex, releaseMutex, tryRecoverMutex, mutexDir, processAlive, sleepSync,
  OWNERSHIP_RULE, ANCHOR_RULE, findAnchor, nearestRuntime, nearestBoundary, isRuntimeBoundary, anchorStatus, anchorToRecord, isAgentRuntime, anchorFingerprint, acquireClaim, releaseClaim, lockIdFor, sameClaim, rollback, sessionOwnership, tokenHash,
  processTable, ancestryOf, parseEtime,
  readJsonDir, loadState, ageMinutes, liveness,
  coordinationOverreach, TOOL_MANAGED, SHARED_RECORDS,
  normGlob, normalizePattern, repoRelative, resolveClaimPaths, splitPathList, patternList, braceBalanced, expandBraces, segmentCouldBeDotDot, hiddenDotDot, classClose, patternStructure, BRACE_CAP, WILDCARD, literalHead, headsOverlap, overlaps, pathsOverlap, modeConflict, conflictBetween, evaluateClaim, scopeOf,
  portOf, exclusiveOverlap, globCovers, claimCovers,
  HANDOFF_DIR, handoffIdentity, updateWorkOrder,
  discoverRepos, claudePids, git,
};
