'use strict';
// Shared, dependency-free helpers for the .ai coordination tools.
// Everything here is READ-ONLY with respect to application repositories.

const fs = require('fs');
const path = require('path');
const { execFileSync } = require('child_process');

const AI_DIR = process.env.AI_DIR
  ? path.resolve(process.env.AI_DIR)
  : path.resolve(__dirname, '..');
const ROOT = process.env.AI_WORKSPACE_ROOT
  ? path.resolve(process.env.AI_WORKSPACE_ROOT)
  : path.dirname(AI_DIR);
const STALE_MINUTES = Number(process.env.AI_STALE_MINUTES || 20);

const TERMINAL_SESSION_STATUS = new Set(['COMPLETE', 'ABANDONED']);
const MUTATING = new Set(['WRITE', 'MIGRATION', 'DEPLOY']);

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
// Deliberately CONSERVATIVE: compares the static prefix before the first
// wildcard, at directory boundaries. It can report an overlap that a full
// glob match would not (e.g. 'src/*.ts' vs 'src/booking/**'). It must never
// miss a real overlap. Over-blocking is a delay; under-blocking is data loss.
function normGlob(g) {
  return String(g).replace(/^\.\//, '').replace(/^\/+/, '').replace(/\/+$/, '');
}

function staticPrefix(glob) {
  const g = normGlob(glob);
  const i = g.search(/[*?[]/);
  if (i === -1) return g;
  const head = g.slice(0, i);
  const j = head.lastIndexOf('/');
  return j === -1 ? '' : head.slice(0, j);
}

function prefixOverlap(a, b) {
  if (a === '' || b === '') return true;
  if (a === b) return true;
  return a.startsWith(b + '/') || b.startsWith(a + '/');
}

function pathsOverlap(globsA, globsB) {
  for (const a of globsA || []) {
    for (const b of globsB || []) {
      if (prefixOverlap(staticPrefix(a), staticPrefix(b))) return { a, b };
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

function conflictBetween(ex, req) {
  const shared = (ex.exclusive || []).filter((r) => (req.exclusive || []).includes(r));
  if (shared.length) {
    return { kind: 'EXCLUSIVE_RESOURCE', detail: 'single-holder resource: ' + shared.join(', ') };
  }
  if (ex.mode === 'DEPLOY' && req.mode === 'DEPLOY' && ex.env && req.env && ex.env === req.env) {
    return { kind: 'DEPLOY_ENV', detail: 'a deployment to environment "' + ex.env + '" is already in progress' };
  }
  const sameRepo = ex.repo === req.repo;
  const linkedWorktree = !sameRepo && ex.gitCommonDir && req.gitCommonDir && ex.gitCommonDir === req.gitCommonDir;
  if (sameRepo) {
    const why = modeConflict(ex, req);
    if (!why) return null;
    const hit = pathsOverlap(ex.paths, req.paths);
    if (!hit) return null;
    return { kind: 'PATH', detail: why, overlap: hit.a + ' <-> ' + hit.b };
  }
  if (linkedWorktree && (ex.mode === 'MIGRATION' || req.mode === 'MIGRATION')) {
    return {
      kind: 'LINKED_WORKTREE',
      detail: 'repos "' + ex.repo + '" and "' + req.repo + '" are linked git worktrees sharing refs and the object store; a MIGRATION in one affects the other',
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

function discoverRepos() {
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

module.exports = {
  AI_DIR, ROOT, STALE_MINUTES, MUTATING, TERMINAL_SESSION_STATUS,
  readJsonDir, loadState, ageMinutes, liveness,
  staticPrefix, prefixOverlap, pathsOverlap, modeConflict, conflictBetween, evaluateClaim,
  discoverRepos, claudePids, git,
};
