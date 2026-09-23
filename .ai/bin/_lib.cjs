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
// The comparison rests on one fact that holds under ANY glob dialect: every
// path a glob can match begins with the literal text before its first wildcard.
// Call that the glob's HEAD. If two heads diverge at some character, then no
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
function normGlob(g) {
  return String(g).replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
}

/**
 * { head, exact } -- the literal prefix, and whether the pattern is a plain
 * path with no wildcard at all. The distinction matters: a literal path claims
 * that file and, if it is a directory, its subtree, so another pattern must
 * continue at a '/' to be inside it. 'app/foo' does not cover 'app/foobar.ts'.
 */
function literalHead(glob) {
  const g = normGlob(glob);
  const i = g.search(/[*?[]/);
  return i === -1 ? { head: g, exact: true } : { head: g.slice(0, i), exact: false };
}

function headsOverlap(a, b) {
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
function legacyStaticPrefix(glob) {
  const g = normGlob(glob);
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

function pathsOverlap(globsA, globsB) {
  for (const a of globsA || []) {
    for (const b of globsB || []) {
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
    fs.writeSync(fd, JSON.stringify(obj, null, 2) + '\n');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  fs.renameSync(tmp, file);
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
      atomicWriteJson(path.join(dir, 'owner.json'), {
        sessionId, pid: process.pid, host: os.hostname(), acquiredAt: new Date().toISOString(),
      });
      return { held: true, dir, recovered };
    } catch (e) {
      if (e.code !== 'EEXIST') throw e;
    }
    if (Date.now() >= deadline) {
      const r = tryRecoverMutex(dir);
      if (r.recovered) { recovered = r; continue; }
      return { held: false, reason: r.reason, owner: r.owner || null };
    }
    sleepSync(1 + Math.floor(Math.random() * 5)); // jitter, so contenders do not lockstep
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

// request: { sessionId, agent, role, workOrder, task, notes, pid, claims: [...] }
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
    const paths = (c.paths && c.paths.length ? c.paths : ['**']).map(String);
    if (paths.some((x) => !x.trim())) return { result: 'INVALID', exitCode: 2, error: 'empty path pattern in claim for ' + c.repo };
    resolved.push({
      sessionId: request.sessionId, lockId: c.lockId || null, workOrder: request.workOrder || null,
      repo: c.repo, repoPath: known.path, gitCommonDir: known.gitCommonDir || null,
      paths, mode: c.mode, stableTree: !!c.stableTree, scope: c.scope || null,
      env: c.env || null, exclusive: c.exclusive || [], reason: c.reason || request.task || '',
    });
  }
  for (const r of resolved) if (!r.lockId) r.lockId = lockIdFor(r);

  // --- critical section ---------------------------------------------------
  const mutex = acquireMutex(request.sessionId);
  if (!mutex.held) {
    return { result: 'MUTEX_BUSY', exitCode: 12, error: mutex.reason, mutexOwner: mutex.owner };
  }
  try {
    const state = loadState();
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
      atomicWriteJson(path.join(AI_DIR, 'locks', r.sessionId + '-' + r.lockId + '.json'), lock);
      acquired.push({ ...lock, state: already ? 'ALREADY_OWNED' : 'ACQUIRED' });
    }

    const sessionFile = path.join(AI_DIR, 'sessions', request.sessionId + '.json');
    let session = null;
    try { session = JSON.parse(fs.readFileSync(sessionFile, 'utf8')); } catch { /* new session */ }
    const claimedPaths = [...new Set([
      ...(session ? session.claimedPaths || [] : []),
      ...acquired.map((l) => l.repo + ':' + l.paths.join(',')),
    ])];
    const merged = {
      sessionId: request.sessionId,
      agent: request.agent || (session && session.agent) || 'unknown agent',
      role: request.role || (session && session.role) || 'engineer',
      pid: request.pid != null ? request.pid : (session && session.pid != null ? session.pid : process.pid),
      workOrder: request.workOrder || (session && session.workOrder) || null,
      task: request.task || (session && session.task) || '',
      status: request.status || 'ACTIVE',
      startedAt: (session && session.startedAt) || ts,
      heartbeatAt: ts,
      workspaceRoot: ROOT,
      repos: [...new Set([...(session ? session.repos || [] : []), ...acquired.map((l) => l.repo)])],
      branch: { ...(session ? session.branch || {} : {}) },
      startingHead: { ...(session ? session.startingHead || {} : {}) },
      claimedPaths,
      waitingOn: null,
      notes: request.notes != null ? request.notes : (session && session.notes) || '',
      endedAt: null,
    };
    for (const l of acquired) {
      const info = repos.get(l.repo);
      if (info && info.branch && merged.branch[l.repo] === undefined) merged.branch[l.repo] = info.branch;
      if (info && info.head && merged.startingHead[l.repo] === undefined) merged.startingHead[l.repo] = info.head;
    }
    atomicWriteJson(sessionFile, merged);

    return {
      result: acquired.every((l) => l.state === 'ALREADY_OWNED') ? 'ALREADY_OWNED' : 'ACQUIRED',
      exitCode: 0, sessionId: request.sessionId, workOrder: merged.workOrder, txId,
      locks: acquired, mutexRecovered: mutex.recovered || null,
    };
  } catch (err) {
    return { result: 'INTERNAL_ERROR', exitCode: 3, error: String((err && err.stack) || err) };
  } finally {
    releaseMutex(mutex);
  }
}

function releaseClaim(sessionId, lockIds) {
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
  const h = normGlob(held);
  const r = normGlob(req);
  if (h === '**' || h === '') return true;
  const hi = h.search(/[*?[]/);
  if (hi === -1) {
    // exact path: itself, or anything below it
    return r === h || r.startsWith(h + '/');
  }
  if (!h.endsWith('/**') || h.slice(0, -3).search(/[*?[]/) !== -1) return false;
  const prefix = h.slice(0, -3); // 'company/**' -> 'company'
  return r === prefix || r.startsWith(prefix + '/');
}

// Every path in `reqPaths` is inside at least one path of `heldPaths`.
function claimCovers(heldPaths, reqPaths) {
  if (!heldPaths || !heldPaths.length || !reqPaths || !reqPaths.length) return false;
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
  acquireClaim, releaseClaim, lockIdFor, sameClaim,
  readJsonDir, loadState, ageMinutes, liveness,
  normGlob, literalHead, headsOverlap, overlaps, pathsOverlap, modeConflict, conflictBetween, evaluateClaim, scopeOf,
  portOf, exclusiveOverlap, globCovers, claimCovers,
  HANDOFF_DIR, handoffIdentity, updateWorkOrder,
  discoverRepos, claudePids, git,
};
