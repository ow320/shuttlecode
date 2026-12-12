'use strict';
// Work-order lifecycle and append-only event log (WO-0716, WO-0711 E2).
//
// A work order's lifecycle lives in .ai/work-orders/WO-NNNN.events.jsonl, one
// JSON event per line, hash-chained (each line carries the sha256 of the line
// before it) and appended only under the coordination mutex. The state is
// REPLAYED from the log; the `lifecycle` block in WO-NNNN.json is a cache.
//
// Transitions are checked against a fixed table and need EVIDENCE that this
// module can verify: evidence events are produced by running the command here
// (exit code, output digest, skip/not-run detection, head), never by an agent
// typing "tests pass". See .ai/README.md, "Work-order lifecycle".

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawnSync, execFileSync } = require('child_process');

// Bump whenever certification rules change, so every certificate says which rules it met.
// @1 WO-0716; @2 WO-0717 (planner assignment, anchors) + WO-0721 (protected paths).
const POLICY_VERSION = 'engine-lifecycle@2';
const RISKS = ['routine', 'standard', 'critical'];
const STATES = ['REQUESTED', 'PLANNED', 'EXECUTING', 'VERIFYING', 'REPAIR_REQUIRED', 'CERTIFIED',
  'AWAITING_PRODUCTION_APPROVAL', 'DEPLOYING', 'DEPLOYED', 'PRODUCTION_VERIFIED', 'CLOSED',
  'BLOCKED', 'PAUSED', 'FAILED', 'ROLLED_BACK', 'CANCELLED'];
const TERMINAL = new Set(['CLOSED', 'CANCELLED']);
const HOLD = new Set(['BLOCKED', 'PAUSED']);
// Anchors exist from this instant (workspace commit 22eea30). A record without
// one is accepted only if its whole log predates it.
const ANCHOR_EPOCH = Date.parse('2026-12-04T00:28:22Z');
// WO-0732 (L-001): from this instant the planner of a standard/critical work order cannot move it to
// EXECUTING. A planner=author EXECUTING recorded earlier (WO-0727, WO-0728) stays in the log and is reported, not failed.
const PLANNER_RULE_EPOCH = Date.parse('2026-12-04T15:40:00Z');
// WO-0737: from this instant an owner-decision authorizes a protected action (DEPLOYING, recovery re-plan) only if
// it carries a valid Owner approval token (.ai/bin/owner-approve). Uses recorded earlier stay in the log and are
// reported as historical on replay, not failed.
const OWNER_AUTH_EPOCH = Date.parse('2026-12-04T19:30:00Z');
const OA = require('./owner-approve-lib.cjs');
const ASSIGN_ROLES = ['QA', 'REVIEWER', 'ENGINEER'];
const EVENT_TYPES = ['imported', 'created', 'planned', 'assigned', 'transition', 'evidence', 'certificate', 'finding',
  'disposition', 'checkpoint', 'usage', 'owner-decision', 'deployed', 'verified', 'note', 'owner-revocation', 'owner-chat-approval'];

// Forward edges. BLOCKED/PAUSED (from any non-terminal state, back to the state
// held before), FAILED and CANCELLED (from any non-terminal state) are handled
// separately in allowedNext().
const EDGES = {
  REQUESTED: ['PLANNED'],
  PLANNED: ['EXECUTING'],
  EXECUTING: ['VERIFYING'],
  VERIFYING: ['REPAIR_REQUIRED', 'CERTIFIED'],
  REPAIR_REQUIRED: ['EXECUTING'],
  CERTIFIED: ['EXECUTING', 'AWAITING_PRODUCTION_APPROVAL', 'CLOSED'],
  AWAITING_PRODUCTION_APPROVAL: ['DEPLOYING', 'EXECUTING'],
  DEPLOYING: ['DEPLOYED', 'ROLLED_BACK'],
  DEPLOYED: ['PRODUCTION_VERIFIED', 'ROLLED_BACK'],
  PRODUCTION_VERIFIED: ['CLOSED', 'ROLLED_BACK'],
  FAILED: ['PLANNED', 'EXECUTING'],
  ROLLED_BACK: ['EXECUTING', 'CLOSED'],
};

// The legacy `status` enum (still read by status/list and older tools) is
// derived from the lifecycle so the two can never disagree.
const LEGACY = {
  REQUESTED: 'PROPOSED', PLANNED: 'PROPOSED', EXECUTING: 'ACTIVE', VERIFYING: 'ACTIVE', REPAIR_REQUIRED: 'ACTIVE',
  CERTIFIED: 'ACTIVE', AWAITING_PRODUCTION_APPROVAL: 'ACTIVE', DEPLOYING: 'ACTIVE', DEPLOYED: 'ACTIVE',
  PRODUCTION_VERIFIED: 'ACTIVE', CLOSED: 'COMPLETE', CANCELLED: 'CANCELLED', BLOCKED: 'BLOCKED', PAUSED: 'BLOCKED',
  FAILED: 'BLOCKED', ROLLED_BACK: 'BLOCKED',
};
// A legacy record entering the lifecycle starts here, and the start is marked unverified.
const FROM_LEGACY = { PROPOSED: 'REQUESTED', ACTIVE: 'EXECUTING', BLOCKED: 'BLOCKED', READY_FOR_HANDOFF: 'VERIFYING',
  COMPLETE: 'CLOSED', CANCELLED: 'CANCELLED', UNKNOWN: 'BLOCKED' };

const sha256 = (s) => crypto.createHash('sha256').update(s).digest('hex');
const eventsFile = (aiDir, id) => path.join(aiDir, 'work-orders', id + '.events.jsonl');

class ChainError extends Error {}

/** Read and verify the whole chain. Throws ChainError on any break. */
function readEvents(aiDir, id) {
  const file = eventsFile(aiDir, id);
  if (!fs.existsSync(file)) return [];
  const text = fs.readFileSync(file, 'utf8');
  if (text && !text.endsWith('\n')) throw new ChainError(id + ': event log ends mid-line (torn write)');
  const lines = text.split('\n').filter((l) => l.length);
  const out = [];
  let prev = null;
  lines.forEach((line, i) => {
    let e;
    try { e = JSON.parse(line); } catch { throw new ChainError(id + ': event ' + (i + 1) + ' is not JSON'); }
    if (e.seq !== i + 1) throw new ChainError(id + ': event ' + (i + 1) + ' has seq ' + e.seq);
    if (e.wo !== id) throw new ChainError(id + ': event ' + e.seq + ' belongs to ' + e.wo);
    if (e.prev !== prev) throw new ChainError(id + ': event ' + e.seq + ' does not chain to the line before it');
    if (!EVENT_TYPES.includes(e.type)) throw new ChainError(id + ': event ' + e.seq + ' has unknown type ' + e.type);
    prev = sha256(line);
    out.push(e);
  });
  return out;
}

// The anchor is the (seq, hash) of the last line, written into the work-order
// record under the mutex after every append. A chain alone cannot see its own
// tail being edited or cut off; the anchor can. Both files must then be forged
// together -- this raises the bar, it is not a cryptographic guarantee against
// a session with write access to .ai/ (README states this).
function anchorOf(aiDir, id) {
  const file = eventsFile(aiDir, id);
  if (!fs.existsSync(file)) return null;
  const lines = fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.length);
  return lines.length ? { seq: lines.length, hash: sha256(lines[lines.length - 1]) } : null;
}
function checkAnchor(aiDir, id, events, record) {
  const a = record && record.lifecycle && record.lifecycle.anchor;
  if (!a) {
    // Only a log written entirely before anchors existed may lack one (WO-0717 #37):
    // deleting the anchor from a newer record must not switch the check off.
    const last = events.length ? Date.parse(events[events.length - 1].at) : null;
    if (last !== null && !(last < ANCHOR_EPOCH)) throw new ChainError(id + ': the record has no anchor but its log continues past the anchor epoch (anchor removed?)');
    return;
  }
  if (events.length < a.seq) throw new ChainError(id + ': event log has ' + events.length + ' events, the anchor says ' + a.seq + ' (truncated)');
  const lines = fs.readFileSync(eventsFile(aiDir, id), 'utf8').split('\n').filter((l) => l.length);
  if (sha256(lines[a.seq - 1]) !== a.hash) throw new ChainError(id + ': event ' + a.seq + ' no longer matches its anchor (edited)');
  if (events.length > a.seq) throw new ChainError(id + ': ' + (events.length - a.seq) + ' event(s) beyond the anchor were not written by workorder');
}

/** Append one event. Caller holds the coordination mutex. Returns the event. */
function appendEvent(aiDir, id, events, type, session, data, idempotencyKey, meta) {
  if (idempotencyKey) {
    const dup = events.find((e) => e.key === idempotencyKey);
    if (dup && dup.type !== type) throw new Error('--key ' + idempotencyKey + ' was already used by event ' + dup.seq + ' (' + dup.type + ')');
    if (dup) return { event: dup, existing: true };
  }
  const file = eventsFile(aiDir, id);
  const last = events.length ? sha256(fs.readFileSync(file, 'utf8').split('\n').filter((l) => l.length).pop()) : null;
  const e = { seq: events.length + 1, at: new Date().toISOString(), wo: id, type, session, data: data || {}, prev: last,
    ...(idempotencyKey ? { key: idempotencyKey } : {}),
    // WO-0775: how the writer proved it was `session` (token/self/parent/pid/ancestry/anchor). Additive; the chain hashes the line.
    ...(meta && meta.proof ? { proof: meta.proof } : {}) };
  const fd = fs.openSync(file, 'a');
  try { fs.writeSync(fd, JSON.stringify(e) + '\n'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  events.push(e);
  return { event: e, existing: false };
}

/** Replay the log into a state summary. */
function replay(events) {
  const st = { state: null, unverifiedStart: false, risk: null, ac: null, acHash: null, head: null, authors: new Set(),
    beforeHold: null, certificate: null, approval: null, deployed: null, verified: null, openFindings: new Map(), seq: 0 };
  for (const e of events) {
    st.seq = e.seq;
    const d = e.data || {};
    switch (e.type) {
      case 'imported': st.state = d.state; st.unverifiedStart = true; break;
      case 'created': st.state = 'REQUESTED'; break;
      case 'planned': st.planner = e.session; st.ac = d.ac; st.acHash = d.acHash; st.risk = d.risk; if (d.repo) st.repo = d.repo; break;
      case 'finding': st.openFindings.set(e.seq, d); break;
      case 'disposition': if (d.finding && ['RESOLVED', 'NOT_APPLICABLE', 'FOLLOW_UP_WO'].includes(d.disposition)) st.openFindings.delete(d.finding); break;
      case 'transition':
        if (HOLD.has(d.to) && !HOLD.has(d.from)) st.beforeHold = d.from;
        if (d.resumedFrom) { st.state = d.to; break; } // a resume restores state; it binds nothing new
        if (d.to === 'EXECUTING') { st.authors.add(e.session); st.certificate = null; if (d.base && !st.base) st.base = d.base; }
        if (d.to === 'VERIFYING') st.head = d.head;
        if (d.to === 'CERTIFIED') st.certificate = d.certificateSeq;
        if (d.to === 'DEPLOYING') st.approval = d.approvalSeq;
        st.state = d.to;
        break;
      default: break;
    }
  }
  return st;
}

function allowedNext(st) {
  if (!st.state || TERMINAL.has(st.state)) return [];
  if (HOLD.has(st.state)) return [st.beforeHold, 'FAILED', 'CANCELLED'].filter(Boolean);
  return [...(EDGES[st.state] || []), 'BLOCKED', 'PAUSED', 'FAILED', 'CANCELLED'];
}

function gitHead(cwd) {
  try { return execFileSync('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim(); }
  catch { return null; }
}

// Skip / not-run detection over a command's output. Any positive count makes
// the evidence a non-pass, whatever the exit code says.
// Formats covered: TAP/node:test ("# skipped 2", "ℹ skipped 2", "ℹ todo 1"),
// vitest/jest ("2 skipped", "1 todo", "3 pending"), "skipped: 2" / "skipped=2".
const SKIP_PATTERNS = [/#\s*skip(?:ped)?\s+(\d+)/gi, /(\d+)\s+skipped\b/gi, /\bskipped[:=]\s*(\d+)/gi,
  /(?:^|[^\w#])skipped\s+(\d+)/gim, /#\s*todo\s+(\d+)/gi, /(?:^|[^\w#])todo\s+(\d+)/gim, /(\d+)\s+(?:todo|pending)\b/gi];
// TAP directives ("ok 3 - x # SKIP", "not ok 4 - y # TODO") and a bare
// upper-case SKIPPED marker count one each.
// A TAP/node:test directive "# SKIP" / "# TODO" anywhere on a line counts, so a
// runner that prints no summary is still caught (WO-0717 #39).
// TAP directives are case-insensitive (`# skip`, `#Skip: why`).
// A directive, not a summary: "# todo 0" / "# skip 3" lines are counts, read by SKIP_PATTERNS above.
const SKIP_LINE_PATTERNS = [/#\s*(?:SKIP|TODO)\b(?![ \t]+\d+[ \t]*$)/gim, /\bSKIPPED\b/g];
function countSkips(text) {
  let n = 0;
  for (const re of SKIP_PATTERNS) for (const m of text.matchAll(re)) n += Number(m[1]) || 0;
  for (const re of SKIP_LINE_PATTERNS) n += (text.match(re) || []).length;
  return n;
}
// A run that exercised nothing proves nothing: no output, or a zero test count.
const NO_TESTS_PATTERNS = [/(?:^|[^\w])tests?\s*[:=]?\s+0\b(?!\s*(?:fail|skip|todo))/im, /\b0\s+(?:tests?|passing)\b/i, /no tests? (?:found|ran|to run)/i];
function noTests(text) { return !text.trim() || NO_TESTS_PATTERNS.some((re) => re.test(text)); }

/** Run a check and describe it as evidence. Never throws for a failing command. */
function runEvidence(aiDir, id, seqHint, name, cmd, cwd) {
  const started = Date.now();
  const r = spawnSync(cmd[0], cmd.slice(1), { cwd, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024 });
  const output = (r.stdout || '') + (r.stderr || '');
  const exit = r.error ? null : r.status;
  const skipped = countSkips(output);
  // Exit 21 is the guarded-command contract for NOT RUN (.ai/README.md).
  const outcome = r.error ? 'NOT_RUN' : exit === 21 ? 'NOT_RUN' : exit !== 0 ? 'FAIL' : skipped > 0 ? 'SKIPPED'
    : noTests(output) ? 'NO_TESTS' : 'PASS';
  // Tracked modifications mean the check did not run against the recorded head.
  let dirty = null;
  try { dirty = execFileSync('git', ['status', '--porcelain', '--untracked-files=no'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] }).trim().length > 0; } catch { dirty = null; }
  // Untracked files are recorded, not refused: shared checkouts always carry
  // untracked records (handoffs, evidence logs), so refusing would block every check.
  let untracked = null;
  try { untracked = execFileSync('git', ['ls-files', '--others', '--exclude-standard'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'], maxBuffer: 64 * 1024 * 1024 }).split('\n').filter(Boolean).length; } catch { untracked = null; }
  const logDir = path.join(aiDir, 'work-orders', 'evidence');
  fs.mkdirSync(logDir, { recursive: true });
  const logFile = path.join(logDir, id + '-' + seqHint + '-' + name.replace(/[^A-Za-z0-9._-]/g, '_') + '.log');
  fs.writeFileSync(logFile, output);
  return { name, cmd, cwd, exit, signal: r.signal || null, error: r.error ? String(r.error.message) : null, outcome, skipped,
    outputSha256: sha256(output), log: path.relative(path.dirname(aiDir), logFile), head: gitHead(cwd), dirty, untracked,
    durationMs: Date.now() - started, tail: output.split('\n').slice(-15).join('\n') };
}

/**
 * Check one transition against the replayed state. Returns { ok, reason, data }
 * where data is what the transition event must record.
 */
function checkTransition(st, events, to, req) {
  const allowed = allowedNext(st);
  if (!allowed.includes(to)) return { ok: false, reason: (st.state || '(no lifecycle)') + ' -> ' + to + ' is not allowed; allowed: ' + (allowed.join(', ') || 'none') };
  const data = { from: st.state, to };
  const bySeq = new Map(events.map((e) => [e.seq, e]));
  const needReason = () => { if (!req.reason) return 'a --reason is required'; data.reason = req.reason; return null; };
  let err = null;
  // Resuming a hold returns to the exact state held before; that state's entry
  // evidence was already checked when it was first reached.
  if (HOLD.has(st.state) && to === st.beforeHold) { data.resumedFrom = st.state; return { ok: true, data }; }
  // WO-0732 (L-001): the session that planned the work does not execute it, and neither does a session
  // the planner assigned to verify it. Standard/critical refuse; routine records a warning.
  if (to === 'EXECUTING' && req.session !== undefined) {
    let why = null;
    if (st.planner && req.session === st.planner) why = 'the session that recorded the plan (' + st.planner + ') cannot start executing it';
    else if (events.some((e) => e.type === 'assigned' && e.data.session === req.session && ['QA', 'REVIEWER'].includes(e.data.role))) why = req.session + ' was assigned QA/REVIEWER on this work order and cannot author it';
    if (why) {
      const historical = req.at !== undefined && Date.parse(req.at) < PLANNER_RULE_EPOCH;
      if (st.risk === 'routine' || historical) data.warning = 'L-001: ' + why + (historical ? ' (historical, recorded before the safeguard)' : ' (routine work: allowed)');
      else err = 'L-001: ' + why + '; a different session must execute it, or the plan must be re-recorded by another session before execution';
    }
  }
  if (err) { /* planner rule */ } else if (['BLOCKED', 'PAUSED', 'FAILED', 'CANCELLED', 'ROLLED_BACK'].includes(to)) err = needReason();
  else if (to === 'PLANNED' && st.state === 'REQUESTED') {
    if (!st.acHash || !st.risk) err = 'record the plan first: workorder plan <id> --ac-file <file> --risk <tier>';
  } else if (to === 'EXECUTING' && req.base) {
    data.base = req.base;
  } else if (to === 'VERIFYING') {
    if (!req.head || !/^[0-9a-f]{40}$/.test(req.head)) err = '--head <full 40-hex sha> is required';
    else data.head = req.head;
  } else if (to === 'REPAIR_REQUIRED') {
    if (!st.openFindings.size) err = 'record the finding first (workorder event <id> --type finding)';
  } else if (to === 'CERTIFIED') {
    err = checkCertificate(st, bySeq, req, data);
  } else if (to === 'AWAITING_PRODUCTION_APPROVAL') {
    const cert = bySeq.get(st.certificate);
    if (req.stagingEvidence) {
      const ev = bySeq.get(Number(req.stagingEvidence));
      if (!ev || ev.type !== 'evidence' || ev.data.kind !== 'staging') err = '--staging-evidence must name a staging evidence event';
      else if (ev.data.sha !== cert.data.head) err = 'staging evidence is for ' + ev.data.sha + ', certified head is ' + cert.data.head;
      else data.stagingEvidence = ev.seq;
    } else if (st.risk === 'critical') err = 'critical work needs --staging-evidence';
    else if (!req.reason) err = 'without staging evidence a --reason (why no staging) is required';
    else data.noStagingReason = req.reason;
  } else if (to === 'CLOSED' && st.state === 'CERTIFIED') {
    if (!req.reason) err = 'closing without a deployment needs --reason (e.g. tooling/docs, nothing deployed)';
    else data.noDeployReason = req.reason;
  } else if (to === 'DEPLOYING') {
    err = checkApproval(st, events, bySeq, req, data);
  } else if (to === 'DEPLOYED') {
    const ev = bySeq.get(Number(req.deployedEvent));
    const since = lastSeq(bySeq, (e) => e.type === 'transition' && e.data.to === 'DEPLOYING');
    // WO-0774: a conditional approval names no sha; the DEPLOYING transition recorded the exact release it allowed.
    const auth = since && bySeq.get(since).data.authorization;
    const appr = auth && auth.releaseSha ? { data: { sha: auth.releaseSha, project: auth.project, environment: auth.environment } } : bySeq.get(st.approval);
    if (!ev || ev.type !== 'deployed') err = '--deployed-event must name a deployed event';
    else if (ev.data.partial) err = 'deployed event ' + ev.seq + ' records a partial release (stage ' + ev.data.stage + '); re-run the release or record FAILED/ROLLED_BACK';
    else if (ev.seq < since) err = 'the deployed event predates this deployment';
    else if (ev.data.sha !== appr.data.sha) err = 'deployed ' + ev.data.sha + ' but approval was for ' + appr.data.sha;
    else if (ev.data.project !== appr.data.project || ev.data.environment !== appr.data.environment) err = 'deployed to ' + ev.data.project + '/' + ev.data.environment + ' but approval was for ' + appr.data.project + '/' + appr.data.environment;
    else data.deployedEvent = ev.seq;
  } else if (to === 'PRODUCTION_VERIFIED') {
    const ev = bySeq.get(Number(req.verifiedEvent));
    const dep = [...events].reverse().find((e) => e.type === 'transition' && e.data.to === 'DEPLOYED');
    const depSha = dep && bySeq.get(dep.data.deployedEvent).data.sha;
    const depEv = dep && bySeq.get(dep.data.deployedEvent);
    if (!ev || ev.type !== 'verified') err = '--verified-event must name a verified event';
    else if (ev.seq < dep.seq) err = 'the verified event predates the deployment';
    else if (ev.data.sha !== depSha) err = 'verification is for ' + ev.data.sha + ', deployed sha is ' + depSha;
    else if (ev.data.project !== depEv.data.project || ev.data.environment !== depEv.data.environment) err = 'verification is for ' + ev.data.project + '/' + ev.data.environment + ', not where it was deployed';
    else if (ev.data.outcome !== 'PASS') err = 'production verification outcome is ' + ev.data.outcome;
    else data.verifiedEvent = ev.seq;
  }
  return err ? { ok: false, reason: err } : { ok: true, data };
}

/**
 * WO-0732: validate an `assigned` event when it is written (replayed state, inside the mutex).
 * Returns { error } (refuse), { warning } (routine work) or {}.
 */
function checkAssignment(st, session, data) {
  let why = null;
  if (!ASSIGN_ROLES.includes(data.role)) why = 'unknown role ' + data.role;
  else if (!st.acHash || !st.planner) why = 'no plan is recorded; the planner assigns after planning';
  else if (session !== st.planner) why = 'only the planner (' + st.planner + ') may assign, not ' + session;
  else if (st.authors.has(session)) why = 'the writer ' + session + ' authored this work and cannot assign';
  else if (data.session === st.planner) why = 'the planner cannot be assigned';
  else if (data.role !== 'ENGINEER' && st.authors.has(data.session)) why = data.session + ' authored this work and cannot be assigned ' + data.role;
  if (!why) return {};
  if (st.risk === 'routine' && st.planner && ASSIGN_ROLES.includes(data.role)) return { warning: 'assignment (routine work: allowed): ' + why };
  return { error: 'assignment refused: ' + why };
}

function checkCertificate(st, bySeq, req, data) {
  const cert = bySeq.get(Number(req.certificate));
  if (!cert || cert.type !== 'certificate') return '--certificate must name a certificate event';
  const c = cert.data;
  if (c.verdict !== 'PASS') return 'certificate verdict is ' + c.verdict;
  if (!st.acHash || c.acHash !== st.acHash) return 'certificate is bound to acceptance criteria ' + c.acHash + ', current plan is ' + st.acHash;
  if (c.head !== st.head) return 'certificate is for head ' + c.head + ', the work under verification is ' + st.head;
  if (c.policyVersion !== POLICY_VERSION) return 'certificate policy ' + c.policyVersion + ' is not ' + POLICY_VERSION;
  if (cert.seq < lastSeq(bySeq, (e) => e.type === 'transition' && e.data.to === 'VERIFYING')) return 'certificate predates the current verification';
  const checks = c.evidence || [];
  if (!checks.length) return 'a certificate needs at least one evidence event';
  for (const s of checks) {
    const ev = bySeq.get(Number(s));
    if (!ev || ev.type !== 'evidence' || ev.data.kind !== 'check') return 'evidence ' + s + ' is not a check evidence event';
    if (ev.data.outcome !== 'PASS') return 'evidence ' + s + ' (' + ev.data.name + ') is ' + ev.data.outcome;
    if (ev.data.head !== st.head) return 'evidence ' + s + ' ran at ' + ev.data.head + ', not ' + st.head;
    if (ev.data.dirty !== false) return 'evidence ' + s + ' ran on a tree with uncommitted tracked changes (or git status failed)';
  }
  if (st.risk !== 'routine') {
    if (st.authors.has(cert.session)) return 'the certifying session ' + cert.session + ' authored this work (author != verifier)';
    const reviews = c.reviews || [];
    if (!reviews.length) return st.risk + ' work needs at least one recorded review';
    for (const r of reviews) if (st.authors.has(r.session)) return 'reviewer ' + r.session + ' authored this work';
    // A reviewer is real only if it wrote to this log itself (every write is authenticated).
    const writers = new Set([...bySeq.values()].map((e) => e.session));
    for (const r of reviews) if (!writers.has(r.session)) return 'reviewer ' + r.session + ' has written nothing to this work order';
    // Independence is ASSIGNED, not self-declared (WO-0717 #38, #19): the certifier
    // and every reviewer must be named in an `assigned` event written before the
    // certificate by THE PLANNER (the session that recorded the current plan --
    // the CTO), and the planner must be neither the assignee nor an author.
    const planEv = [...bySeq.values()].filter((e) => e.type === 'planned').pop();
    const planner = planEv && planEv.session;
    const assignedOk = (sid) => [...bySeq.values()].some((e) => e.type === 'assigned' && e.seq < cert.seq &&
      e.data.session === sid && ['QA', 'REVIEWER'].includes(e.data.role) && e.session === planner && e.session !== sid && !st.authors.has(e.session));
    for (const sid of new Set([cert.session, ...reviews.map((r) => r.session)])) {
      if (!assignedOk(sid)) return sid + ' was not assigned as QA/REVIEWER (before the certificate) by the planner, who must be neither it nor an author';
    }
    if (st.risk === 'critical' && !reviews.some((r) => r.role === 'QA' && r.verdict === 'PASS')) return 'critical work needs a QA PASS review';
  }
  if (st.openFindings.size) return 'open findings must be disposed first: ' + [...st.openFindings.keys()].join(', ');
  // Protected paths (WO-0721, E9): test discovery, CI, deploy, protection manifests,
  // coordination tooling and instructions decide what "passing" means. A change to
  // one is allowed only when the certificate names it as reviewed by a non-author.
  if (st.repo && st.base) {
    if (!Array.isArray(req.changed)) return 'cannot list the files changed in ' + st.repo + ' ' + st.base.slice(0, 7) + '..' + String(st.head).slice(0, 7) + ' (refusing rather than guessing)';
    const touched = protectedTouched(req.changed, req.protectedPatterns || []);
    if (touched.length) {
      const ack = new Set(c.protectedPathsReviewed || []);
      const missing = touched.filter((p) => !ack.has(p));
      if (missing.length) return 'protected paths changed without review: ' + missing.join(', ') + ' (list them in certificate.protectedPathsReviewed)';
      const reviews = (c.reviews || []).filter((r) => r.verdict === 'PASS' && !st.authors.has(r.session));
      if (!reviews.length || st.authors.has(cert.session)) return 'protected paths changed: a non-author must certify and review (' + touched.join(', ') + ')';
    }
    data.protectedTouched = touched;
  }
  data.certificateSeq = cert.seq;
  return null;
}

function checkApproval(st, events, bySeq, req, data) {
  const appr = bySeq.get(Number(req.approval));
  const cert = bySeq.get(st.certificate);
  if (!appr || appr.type !== 'owner-decision') return '--approval must name an owner-decision event';
  const a = appr.data;
  if (a.decision === 'APPROVE_PRODUCTION_CONDITIONAL') return checkConditional(st, events, bySeq, req, data, appr, cert);
  if (a.decision === OA.DELEGATE) return checkDelegation(st, events, bySeq, req, data, appr, cert);
  if (a.decision !== 'APPROVE_PRODUCTION') return 'owner decision is ' + a.decision;
  if (!cert || a.sha !== cert.data.head) return 'approval is for ' + a.sha + ', certified head is ' + (cert && cert.data.head);
  if (!a.project || !a.environment) return 'approval must name its project and environment';
  if (!req.project || !req.environment) return 'DEPLOYING names --project and --environment, and they must match the approval';
  if (req.project !== a.project) return 'approval is for project ' + a.project;
  if (req.environment !== a.environment) return 'approval is for environment ' + a.environment;
  if (a.expiresAt && Date.parse(a.expiresAt) < Date.now()) return 'approval expired at ' + a.expiresAt;
  if (appr.seq < st.certificate) return 'approval predates the current certificate';
  if (events.some((e) => e.type === 'transition' && e.data.approvalSeq === appr.seq)) return 'approval ' + appr.seq + ' was already used';
  // WO-0737: the approval must be the Owner's, not a session's assertion of it.
  const auth = ownerAuthCheck(appr, { kind: 'APPROVE_PRODUCTION', workOrder: appr.wo, sha: cert.data.head, project: req.project, environment: req.environment }, req);
  if (auth.error) return auth.error;
  if (auth.warning) data.warning = auth.warning;
  const nonce = OA.nonceOf(appr);
  if (nonce && events.some((e) => e.type === 'transition' && e.data.approvalSeq && OA.nonceOf(bySeq.get(e.data.approvalSeq)) === nonce)) return 'the signed approval in event ' + appr.seq + ' (nonce ' + nonce.slice(0, 8) + ') was already used by an earlier deployment';
  const revoked = OA.revocationOf(events, auth.payload);
  if (revoked) return revokedMessage(appr, revoked);
  data.approvalSeq = appr.seq;
  if (auth.payload) data.authorization = { kind: auth.payload.kind, keyId: auth.keyId, nonce: auth.payload.nonce, releaseSha: cert.data.head, project: req.project, environment: req.environment };
  return null;
}

const revokedMessage = (appr, rev) => 'the Owner approval in event ' + appr.seq + ' was revoked by event ' + rev.seq + (rev.data.nonce ? ' (nonce ' + rev.data.nonce.slice(0, 8) + ')' : ' (every approval of ' + rev.data.workOrder + ' issued before ' + rev.at + ')') +
  '; a new Owner approval is needed';

/**
 * WO-0774: the two release conditions shared by conditional approvals and the standing delegation, for the current
 * certificate's exact commit S. independent-qa-pass: the certificate is for S, by a non-author, with a non-author QA
 * PASS review, and (QA774-F3) the certifier and the QA reviewer were each ASSIGNED QA/REVIEWER by the planner (neither
 * them nor an author) before the certificate. staging-certified: the move to AWAITING_PRODUCTION_APPROVAL after that
 * certificate cites staging evidence (`workorder evidence --kind staging --sha S --ref <tag>`) for exactly S.
 * @returns {{ why: string } | { why: null, qa: object, stg: object }}
 */
function qaAndStaging(st, events, bySeq, cert) {
  const S = cert.data.head;
  const reviews = cert.data.reviews || [];
  const qa = reviews.find((r) => r.role === 'QA' && r.verdict === 'PASS' && !st.authors.has(r.session));
  if (st.authors.has(cert.session)) return { why: 'independent-qa-pass not met: certificate ' + cert.seq + ' for ' + S.slice(0, 7) + ' was written by ' + cert.session + ', an author of this work' };
  if (!qa) return { why: 'independent-qa-pass not met: certificate ' + cert.seq + ' for ' + S.slice(0, 7) + ' records no QA PASS review by a non-author' };
  // QA F1: a PASS that was later overturned does not count: open findings, or any FAIL certificate / FAIL QA review for S.
  if (st.openFindings.size) return { why: 'independent-qa-pass not met: open finding(s) ' + [...st.openFindings.keys()].join(', ') + ' on this work order (QA is not settled; dispose them first)' };
  const overturn = events.find((e) => e.type === 'certificate' && e.seq >= cert.seq && (e.data || {}).head === S && ((e.seq > cert.seq && e.data.verdict !== 'PASS') || (e.data.reviews || []).some((r) => r && r.verdict === 'FAIL')));
  if (overturn) return { why: 'independent-qa-pass not met: certificate event ' + overturn.seq + ' records a FAIL for ' + S.slice(0, 7) + ' (QA overturned)' };
  const planEv = events.filter((e) => e.type === 'planned').pop();
  const planner = planEv && planEv.session;
  const assignedOk = (sid) => events.some((e) => e.type === 'assigned' && e.seq < cert.seq && e.data.session === sid && ['QA', 'REVIEWER'].includes(e.data.role) && e.session === planner && e.session !== sid);
  // Independence is either ASSIGNED (by a planner who is not an author: QA774-F3) or, since WO-0777, TOKEN-PROVED: the
  // certificate was written with OWNER-TOKEN proof (not anchor, pid or process ancestry, which every agent of one
  // Claude Code process shares), by a session that is neither an author nor the planner and that wrote nothing on this
  // work order with anchor proof; the QA reviewer is that session or one that wrote here with token proof before the
  // certificate. Both are PROCEDURAL, not cryptographic (WO-0777 QA F5): any process can mint a token session with
  // `claim`, so the anchor-proved CTO process can mint a second session and write a token-proved certificate from it.
  // The token rule is a hygiene barrier (a session must hold its own credential and keep its writes apart); it does not
  // prove that a different agent did the QA. The authority is the Owner's signature plus the release tools' re-checks.
  const tokenWrote = (sid) => events.some((e) => e.session === sid && e.proof === 'token' && e.seq <= cert.seq);
  const anchorWrote = (sid) => events.some((e) => e.session === sid && e.proof === 'anchor');
  const proven = cert.proof === 'token' && cert.session !== planner && !anchorWrote(cert.session) &&
    (qa.session === cert.session || (qa.session !== planner && !st.authors.has(qa.session) && !anchorWrote(qa.session) && tokenWrote(qa.session)));
  let independence = 'token';
  if (!proven) {
    if (!planner || st.authors.has(planner)) return { why: 'independent-qa-pass not met: certificate ' + cert.seq + ' was not written with the QA session\'s own owner token (proof ' + (cert.proof || 'unrecorded') + '), and the planner ' + (planner || '(none)') + ' is an author of this work, so nobody independent assigned QA' };
    for (const sid of new Set([cert.session, qa.session])) if (!assignedOk(sid)) return { why: 'independent-qa-pass not met: ' + sid + ' was not assigned QA/REVIEWER by the planner (' + planner + ') before certificate ' + cert.seq + ', and the certificate is not proven by the QA session\'s own owner token' };
    independence = 'assigned';
  }
  const aw = [...events].reverse().find((e) => e.type === 'transition' && e.data.to === 'AWAITING_PRODUCTION_APPROVAL');
  const stg = aw && aw.seq > cert.seq && aw.data.stagingEvidence ? bySeq.get(aw.data.stagingEvidence) : null;
  if (!stg || stg.type !== 'evidence' || stg.data.kind !== 'staging' || stg.data.sha !== S) return { why: 'staging-certified not met: no staging evidence for exactly ' + S.slice(0, 7) + ' is cited by the move to AWAITING_PRODUCTION_APPROVAL' };
  return { why: null, qa, stg, independence };
}

/**
 * WO-0774 revision (Owner 2026-12-10), widened by WO-0804 (Owner 2026-12-11, "Approved for all, sign every 90 days"): a
 * production release under the Owner's standing release delegation (DELEGATE_PRODUCTION_RELEASES, signed once with the
 * passphrase key, at most 90 days). It covers EVERY release of the listed projects, money and security changes included.
 * Authorized iff ALL hold: the signature verifies under the pinned key; not expired; not revoked (the global revocation
 * log, or a work-order revocation naming its nonce); the project is listed in the delegation and is a delegation target
 * of the scope config; the scope config's sha256 is the one the Owner signed; independent QA PASS and staging evidence
 * for exactly the certified commit S (qaAndStaging); the newest release tag of the project (annotated, on the canonical
 * origin) is an ancestor of S (no rollback); and an owner-chat-approval for this work order naming exactly S is recorded
 * and not revoked. The QA certificate's financialImpact / securityImpact are RECORDED in the
 * authorization (the audit), not used to refuse, and no path list refuses (WO-0804). Anything else: fall back to a
 * per-release APPROVE_PRODUCTION token. req.aiDir: the coordination root (revocation log); req.scopeConfigs /
 * req.scopeText / req.delegationRevocations: injected by tests only.
 */
function checkDelegation(st, events, bySeq, req, data, appr, cert) {
  const fallback = (why) => why + ' — the standing delegation does not authorize this release; it needs a per-release Owner approval: `.ai/bin/owner-approve production --work-order ' + appr.wo + ' --sha ' + (cert ? cert.data.head : '<sha>') + ' --project ' + (req.project || '<project>') + ' --environment production`';
  if (!cert) return 'no certificate is current';
  const S = cert.data.head;
  if (!req.project || !req.environment) return 'DEPLOYING names --project and --environment';
  const auth = ownerAuthCheck(appr, { kind: OA.DELEGATE, workOrder: appr.wo, project: req.project, environment: req.environment }, req);
  if (auth.error) return fallback(auth.error);
  const p = auth.payload;
  if (!p) return fallback('owner-decision ' + appr.seq + ' has no verifiable release delegation');
  let revs = req.delegationRevocations;
  if (revs === undefined) {
    const r = OA.readDelegationRevocations(req.aiDir || path.resolve(__dirname, '..'));
    if (r.problem) return r.problem;
    revs = r.revocations;
  }
  const rev = OA.delegationRevocationOf(revs, p);
  if (rev) return fallback('the release delegation ' + p.nonce.slice(0, 8) + ' was revoked at ' + rev.at + (rev.all ? ' (every delegation)' : '') + (rev.reason ? ': ' + rev.reason : '') + '; re-enabling needs a new signed delegation');
  // The scope config the Owner signed against, as committed.
  let configs = req.scopeConfigs; let text = req.scopeText;
  if (configs === undefined) {
    const sc = OA.scopeConfigStatus();
    if (sc.problem) return 'a delegated release needs the committed scope config: ' + sc.problem;
    configs = [sc.config]; text = sc.text;
  }
  if (OA.scopeSha256Of(text) !== p.scopeSha256) return fallback('the scope config changed since the delegation was signed (signed ' + p.scopeSha256.slice(0, 12) + ', committed ' + OA.scopeSha256Of(text).slice(0, 12) + '); the Owner re-signs the delegation');
  const pc = ((((configs[0] || {}).delegation || {}).projects) || {})[req.project];
  if (!pc || typeof pc.releaseTagPattern !== 'string' || typeof pc.originPattern !== 'string') return fallback('project ' + req.project + ' is not a delegable project in the scope config');
  // QA F2: a work-order owner-revocation naming the delegation's nonce revokes it too.
  const woRev = OA.revocationOf(events, p);
  if (woRev) return fallback('the release delegation ' + p.nonce.slice(0, 8) + ' was revoked by event ' + woRev.seq + (woRev.data.reason ? ': ' + woRev.data.reason : ''));
  const qs = qaAndStaging(st, events, bySeq, cert);
  if (qs.why) return fallback(qs.why);
  // WO-0804: the impacts the independent QA attested are recorded, not used to refuse. 'present' on ANY certificate for S
  // at or after the current one wins (a later QA note that a change moves money is never hidden by an earlier 'none').
  const impact = (k) => {
    const vals = events.filter((e) => e.type === 'certificate' && e.seq >= cert.seq && (e.data || {}).head === S).map((e) => e.data[k]);
    return vals.includes('present') ? 'present' : vals.includes('none') ? 'none' : 'unattested';
  };
  const financialImpact = impact('financialImpact'); const securityImpact = impact('securityImpact');
  if (!st.repo) return 'a delegated release needs a work order planned with --repo (to prove it contains the newest release)';
  const g = releaseBase(st.repo, pc, S);
  if (g.why) return fallback(g.why);
  // WO-0804 QA F2: data migrations and backfills are destructive-capable: never under the delegation.
  // WO-0809: counted over the paths this project deploys or runs (another product's tree in the forged monorepo,
  // docs markdown, QA reports and test files never run in this project's deploy); everything else still counts.
  const dscope = destructiveScope(g.changed, req.project);
  const destructive = OA.destructiveProblems(dscope.counted, configs, req.project);
  const destructiveNotCounted = dscope.notCounted.filter((f) => OA.destructiveProblems([f], configs, req.project).length);
  if (destructive.length) return fallback('a destructive change since ' + g.tag + ' needs a per-release Owner approval: ' + destructive.join('; '));
  // WO-0804 QA F1: a Firestore TTL policy bulk-deletes production data. Checked HERE (the release does not ship this
  // code, so it cannot drop the check together with the change), between the release base and S, over every indexes
  // file any firebase*.json names plus every tracked firestore*.indexes*.json.
  // WO-0804 QA B1: the project deploys Firestore indexes only from its pinned config and file(s) (the forged design).
  const pin = pinnedFirestoreProblems(st.repo, S, req.project);
  if (pin.length) return fallback('the Firestore deploy config is not the pinned one, so the deployed indexes (and any TTL policy) cannot be bounded: ' + pin.join('; '));
  const ttl = ttlChangesBetween(st.repo, g.commit, S, g.changed, req.project);
  if (ttl.why) return fallback(ttl.why);
  let ttlApproval = null;
  if (ttl.changes.length) {
    ttlApproval = signedTtlDecision(events, appr.wo, S, req);
    if (!ttlApproval) return fallback('a Firestore TTL policy changes since ' + g.tag + ' (' + ttl.changes.join(', ') + '): a TTL policy bulk-deletes production documents, a destructive data operation the delegation never covers; it needs an Owner-signed APPROVE_PRODUCTION for exactly ' + S + ' whose signed words name TTL (`.ai/bin/owner-approve production --work-order ' + appr.wo + ' --sha ' + S + ' --project ' + req.project + ' --environment ' + req.environment + ' --quote "TTL: <what is deleted and why>"`), recorded on ' + appr.wo);
  }
  // The Owner's chat approval (evidence, not authority) must be on record for this work order.
  const chat = chatApprovalFor(events, S);
  if (!chat) return fallback('no owner-chat-approval covering ' + S.slice(0, 7) + ' is recorded for ' + appr.wo + ' (WO-0804: it must name exactly ' + S + '; a record without a sha or for an ancestor does not count; record the Owner\'s words: `.ai/bin/owner-approve record-chat --work-order ' + appr.wo + ' --sha ' + S + ' --quote "<exact words>" --session <id>`)');
  data.approvalSeq = appr.seq;
  data.authorization = { kind: p.kind, keyId: auth.keyId, nonce: p.nonce, releaseSha: S, project: req.project, environment: req.environment, projects: p.projects,
    expiresAt: p.expiresAt, scopeSha256: p.scopeSha256, releaseTag: g.tag, changed: g.changed.length,
    ...(destructiveNotCounted.length ? { destructiveNotCounted } : {}),
    ttl: { indexFiles: ttl.files, changes: ttl.changes, ...(ttlApproval ? { approval: ttlApproval } : {}), ...(ttl.unresolved.length ? { unresolved: ttl.unresolved } : {}) },
    conditions: { 'independent-qa-pass': { certificate: cert.seq, certifiedBy: cert.session, qa: qs.qa.session, independence: qs.independence, financialImpact, securityImpact }, 'staging-certified': { evidence: qs.stg.seq, ref: qs.stg.data.ref },
      'owner-chat-approval': { event: chat.seq, quote: chat.data.quote, ...(chat.data.sha ? { sha: chat.data.sha } : {}), ...(chat.data.condition ? { condition: chat.data.condition } : {}) } } };
  return null;
}

/**
 * WO-0804 QA T1: exact port of cjson 0.3.3 `decomment` (index.js), the reader firebase-tools 15.33.0 uses for firebase.json
 * and every Firestore indexes file (lib/loadCJSON.js -> cjson.load: strip every U+FEFF, decomment, JSON.parse via
 * json-parse-helpfulerror, which is JSON.parse). cjson is MIT licensed, Copyright (c) 2015 Oleg Slobodskoi. Ported
 * statement for statement, quirks included: a `"` preceded by a backslash never toggles the string state, so a string
 * ending in an escaped backslash makes it strip "comments" inside real strings. Do not "fix" it: it must match.
 */
function cjsonDecommentExact(str) {
  var i, curChar, nextChar, inString = false, inComment = false, newStr = '';
  for (i = 0; i < str.length; ++i) {
    curChar = str.charAt(i);
    nextChar = str.charAt(i + 1);
    if (!inComment && curChar === '"' && str.charAt(i - 1) !== '\\') {
      inString = !inString;
    }
    if (!inString) {
      if (!inComment && curChar + nextChar === '//') {
        ++i;
        inComment = 1;
      } else if (inComment === 1 && curChar === '\n') {
        inComment = false;
      } else if (!inComment && curChar + nextChar === '/*') {
        ++i;
        inComment = 2;
        curChar = '';
      } else if (inComment === 2 && curChar + nextChar === '*/') {
        ++i;
        inComment = false;
        curChar = '';
      }
      if (inComment) {
        curChar = '';
      }
    }
    newStr += curChar;
  }
  return newStr;
}
/** WO-0804 QA R1/R2: a string-aware reader (escapes honoured): strip comments outside strings. Throws on an unterminated block comment. */
function stringAwareDecomment(text) {
  let out = ''; let i = 0; let inStr = false;
  while (i < text.length) {
    const c = text[i];
    if (inStr) { out += c; if (c === '\\') { out += text[i + 1] || ''; i += 2; continue; } if (c === '"') inStr = false; i++; continue; }
    if (c === '"') { inStr = true; out += c; i++; continue; }
    if (c === '/' && text[i + 1] === '/') { while (i < text.length && text[i] !== '\n') i++; continue; }
    if (c === '/' && text[i + 1] === '*') { const e = text.indexOf('*/', i + 2); if (e < 0) throw new Error('unterminated comment'); i = e + 2; continue; }
    out += c; i++;
  }
  return out;
}
function jsonDeepEqual(a, b) {
  if (a === b) return true;
  if (typeof a !== typeof b || a === null || b === null || typeof a !== 'object') return Number.isNaN(a) && Number.isNaN(b);
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const ka = Object.keys(a); const kb = Object.keys(b);
  if (ka.length !== kb.length) return false;
  return ka.every((k) => Object.prototype.hasOwnProperty.call(b, k) && jsonDeepEqual(a[k], b[k]));
}
/**
 * WO-0804 QA T1: read a config or indexes text as firebase-tools does (cjson 0.3.3 exact) AND with the string-aware
 * reader; both must parse and agree (deep-equal), else it throws (refuse rather than guess which reading deploys).
 * Returns the cjson-exact result: that is what firebase-tools deploys.
 */
function cjsonParse(text) {
  const t = String(text).replace(/﻿/g, '');
  let exact; let ours;
  try { exact = JSON.parse(cjsonDecommentExact(t)); } catch (e) { throw new Error('firebase-tools (cjson 0.3.3) cannot parse it'); }
  try { ours = JSON.parse(stringAwareDecomment(t)); } catch (e) { throw new Error('a string-aware reading cannot parse it (firebase-tools can: the two readings disagree)'); }
  if (!jsonDeepEqual(exact, ours)) throw new Error('firebase-tools (cjson 0.3.3) and a string-aware reading disagree on its content');
  return exact;
}
/**
 * A text that could hold a Firestore TTL policy: a TTL policy exists only inside fieldOverrides, so one of these readings
 * of the text, with its JSON \uXXXX escapes decoded (the only JSON escape that can spell a letter), contains
 * `fieldOverrides` (any case): the raw text; the text with every `/*…*\/` and `//…EOL` removed regardless of quotes;
 * the cjson 0.3.3 exact decomment; the string-aware decomment. A comment can therefore not split the key out of scope.
 * A bare `ttl:` in code or docs, or an unrelated \u escape (an em dash), is not in scope.
 */
const MENTIONS_TTL = {
  test: (t) => {
    const s = String(t).replace(/﻿/g, '');
    const dec = (x) => x.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
    const hit = (x) => /fieldoverrides/i.test(dec(x));
    if (hit(s)) return true;
    if (hit(s.replace(/\/\*[\s\S]*?(?:\*\/|$)/g, '').replace(/\/\/[^\n]*/g, ''))) return true;
    if (hit(s.replace(/\/\/[^\n]*/g, '').replace(/\/\*[\s\S]*?(?:\*\/|$)/g, ''))) return true;
    if (hit(cjsonDecommentExact(s))) return true;
    try { return hit(stringAwareDecomment(s)); } catch { return false; }
  },
};
/** The TTL policies of a parsed indexes document: "<collectionGroup>.<fieldPath>\u0001<ttl JSON>"; bad: not a list. */
function ttlPolicyKeys(doc) {
  const fo = doc && typeof doc === 'object' ? doc.fieldOverrides : undefined;
  if (fo === undefined) return { keys: [] };
  if (!Array.isArray(fo)) return { bad: 'has a fieldOverrides that is not a list' };
  return { keys: fo.filter((o) => o && typeof o === 'object' && Object.prototype.hasOwnProperty.call(o, 'ttl')).map((o) => String(o.collectionGroup) + '.' + String(o.fieldPath) + '\u0001' + JSON.stringify(o.ttl)) };
}

/**
 * WO-0804 QA B1: per delegable project, the Firebase config its release deploys Firestore with and the indexes file(s)
 * that config may name (paths from each repository root; mirrors forged's RELEASE_TARGETS and ICON's gate).
 */
const FIRESTORE_PINS = Object.freeze({
  'icon-badminton': Object.freeze({ config: 'firebase.json', indexes: Object.freeze(['firestore.indexes.json']) }),
  'forged-sports': Object.freeze({ config: 'firebase.json', indexes: Object.freeze(['infra/firestore.indexes.json']) }),
  'forged-league-production': Object.freeze({ config: 'infra/league/firebase.json', indexes: Object.freeze(['infra/league/firestore.indexes.json']) }),
  'oscar-web-studio': Object.freeze({ config: 'infra/growth/firebase.deploy.json', indexes: Object.freeze(['infra/growth/firestore.indexes.json']) }),
});

/**
 * WO-0809: the destructive class (data migrations/backfills, by file NAME) is counted over the paths a project deploys
 * or runs. The forged monorepo holds several products; each product's tree is listed here, and a delegable forged
 * project does not count the trees of the products it does not deploy (forged-sports deploys apps/web, functions,
 * sites and the shared packages; League builds packages/domain, league, league-server, rankings; Growth builds
 * packages/growth, growth-server; none imports another product's tree; checked 2026-12-11). Every project also skips
 * docs markdown, QA reports and test files (*.test.*, *.spec.*): none runs in a deploy. Everything else still counts
 * (an unknown project gets only the common skip). Globs are case-SENSITIVE (a path in any other case still counts).
 * Mirrored by forged scripts/deploy/release-approval.mjs (DESTRUCTIVE_PRODUCT_TREES / destructiveScope).
 */
const DESTRUCTIVE_PRODUCT_TREES = Object.freeze({
  'property-management': Object.freeze(['apps/property-management/**', 'packages/property-management*/**', 'scripts/property-management/**', 'infra/property-management/**']),
  growth: Object.freeze(['apps/growth*/**', 'packages/growth*/**', 'scripts/growth/**', 'infra/growth/**']),
  league: Object.freeze(['apps/league*/**', 'packages/league*/**', 'scripts/league/**', 'infra/league/**']),
});
const DESTRUCTIVE_EXCLUDED_PRODUCTS = Object.freeze({
  'forged-sports': Object.freeze(['property-management', 'growth', 'league']),
  'forged-league-production': Object.freeze(['property-management', 'growth']),
  // WO-0809 QA F2: Property Management deploys INTO oscar-web-studio (infra/property-management/Dockerfile), so its tree
  // is counted there; PM is never a delegated release (pm-release calls no gate).
  'oscar-web-studio': Object.freeze(['league']),
});
/** WO-0809 QA F3: paths a project runs against production although test-named (ICON ship runs qa/browser production-smoke specs). */
const DESTRUCTIVE_ALWAYS_COUNTED = Object.freeze({
  'icon-badminton': Object.freeze(['qa/browser/**']),
});
const DESTRUCTIVE_NOT_DEPLOYED = Object.freeze(['docs/**/*.md', 'qa/reports/**']);
const TEST_FILE = /\.(?:test|spec)\.[^/]+$/;
const exactGlobRe = (g) => new RegExp(globRe(g).source, 's');
/** @returns {{ counted: string[], notCounted: string[] }} */
function destructiveScope(changed, project) {
  const globs = [...DESTRUCTIVE_NOT_DEPLOYED, ...(DESTRUCTIVE_EXCLUDED_PRODUCTS[project] || []).flatMap((k) => DESTRUCTIVE_PRODUCT_TREES[k])].map(exactGlobRe);
  // WO-0827 QA F1: always-counted paths match in ANY case (QA/browser lands in qa/browser on a case-insensitive disk).
  const always = (DESTRUCTIVE_ALWAYS_COUNTED[project] || []).map(globRe);
  const counted = []; const notCounted = [];
  for (const f of changed) (!always.some((r) => r.test(f)) && (TEST_FILE.test(f) || globs.some((r) => r.test(f))) ? notCounted : counted).push(f);
  return { counted, notCounted };
}
/**
 * WO-0809 (QA F1 fix): the TTL content rule still reads EVERY changed file that mentions fieldOverrides. A source or
 * markdown file (this extension list) that is not the pinned config/indexes nor named by a parsed config is only
 * excused when firebase-tools' own reading (cjson 0.3.3 exact) cannot parse it as a JSON document (it is code or prose, not an indexes document); if it parses, its
 * TTL policies count exactly like any indexes file (a .ts/.md holding indexes JSON can be copied over the pinned file
 * or named by an unchanged non-firebase config). Every other file refuses on a parse failure, as before.
 */
const TTL_SOURCE_EXT = /\.(?:js|mjs|cjs|jsx|ts|mts|cts|tsx|sh|md)$/i;
/**
 * WO-0804 QA B1: the pinned config at S, read as firebase-tools reads it, must have a firestore entry (object or list,
 * never the string pointer form) whose every entry names a pinned indexes file. @returns {string[]} problems
 */
function pinnedFirestoreProblems(repo, S, project) {
  const pin = FIRESTORE_PINS[project];
  if (!pin) return [project + ' has no pinned Firestore deploy config in the lifecycle (known: ' + Object.keys(FIRESTORE_PINS).join(', ') + ')'];
  // WO-0819 QA F2: the pinned config and indexes file(s) must be tracked regular files at S (not symlinks, not under a
  // symlinked directory, which git does not list), or what is deployed is not what is read here.
  const regular = (f) => { const r = gitOk(repo, ['ls-tree', '-z', S, '--', f]); return r.status === 0 && /^100(?:644|755) blob [0-9a-f]+\t/.test(r.stdout); };
  const irregularMsg = (f) => f + ' (pinned Firestore deploy file) is not a tracked regular file at ' + S.slice(0, 7) + ' (missing, a symlink, or under a symlinked directory)';
  if (!regular(pin.config)) return [irregularMsg(pin.config)];
  const text = gitShow(repo, S, pin.config);
  if (text === null) return [pin.config + ' is not a tracked file at ' + S.slice(0, 7)];
  let cfg; try { cfg = cjsonParse(text); } catch (e) { return [pin.config + ' cannot be read the way firebase-tools reads it (' + e.message + ')']; }
  if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) return [pin.config + ' is not a JSON object'];
  const fsCfg = cfg.firestore;
  if (fsCfg === undefined) return [pin.config + ' has no firestore entry; the pinned ' + pin.indexes.join(', ') + ' would not be what is deployed'];
  if (typeof fsCfg === 'string') return [pin.config + ' uses the pointer form ("firestore": ' + JSON.stringify(fsCfg) + '), which firebase-tools follows to another file; refused under the delegation'];
  const entries = Array.isArray(fsCfg) ? fsCfg : [fsCfg];
  if (!entries.length) return [pin.config + ' has an empty firestore list'];
  const out = [];
  for (const e of entries) {
    if (!e || typeof e !== 'object' || Array.isArray(e)) { out.push(pin.config + ' has a firestore entry that is not an object'); continue; }
    const db = e.database !== undefined ? ' (database ' + JSON.stringify(e.database) + ')' : '';
    if (typeof e.indexes !== 'string' || !e.indexes) { out.push(pin.config + ' has a firestore entry' + db + ' with no indexes path, not the pinned ' + pin.indexes.join(', ')); continue; }
    // QA N1: path.posix.join would strip a leading "/", but firebase-tools reads an absolute path from the filesystem root.
    if (path.posix.isAbsolute(e.indexes)) { out.push(pin.config + ' deploys Firestore indexes' + db + ' from the absolute path ' + e.indexes + ', not the pinned ' + pin.indexes.join(', ')); continue; }
    const p = path.posix.normalize(path.posix.join(path.posix.dirname(pin.config), e.indexes));
    if (!pin.indexes.includes(p)) out.push(pin.config + ' deploys Firestore indexes' + db + ' from ' + p + ', not the pinned ' + pin.indexes.join(', '));
  }
  for (const f of pin.indexes) if (!regular(f)) out.push(irregularMsg(f));
  return out;
}
/**
 * WO-0804 QA F1/R2: the files of a commit and the Firestore indexes paths that its deploy configs name: every
 * firebase*.json, plus every `extra` file (the files changed since the base, any name) that parses as a config with a
 * firestore entry (single or per-database array; paths resolved against that config's directory).
 * problems: [{ file, also?, why }] (a firebase*.json that cannot be parsed; a named path outside the repository or not tracked).
 */
function firestoreConfigsAt(repo, commit, extra) {
  const ls = gitOk(repo, ['-c', 'core.quotepath=off', 'ls-tree', '-r', '--name-only', '-z', commit]);
  if (ls.status !== 0) return { error: 'cannot list the files of ' + commit.slice(0, 7) };
  const files = new Set(ls.stdout.split('\0').filter(Boolean));
  const problems = []; const named = new Set(); const pointers = new Set();
  const isFirebase = (x) => /^firebase[^/]*\.json$/i.test(path.posix.basename(x));
  const configs = new Set([...[...files].filter(isFirebase), ...extra.filter((x) => files.has(x))]);
  for (const f of configs) {
    const text = gitShow(repo, commit, f);
    // WO-0819 (QA FU-BIG): a tracked config that cannot be read (oversized) is a problem, never a skip.
    if (text === null) { problems.push({ file: f, why: f + ' is tracked at ' + commit.slice(0, 7) + ' but cannot be read' }); continue; } // WO-0804 QA B1: no binary/NUL skip
    let cfg; try { cfg = cjsonParse(text); } catch (e) {
      // WO-0809: firebase-tools can be given any file as its config (-c); one that firebase-tools reads as a config with
      // a firestore entry but the string-aware reader cannot confirm is a problem (the TTL content rule no longer reads
      // source files, so the indexes file such a config names must be found here).
      let exact = null; try { exact = JSON.parse(cjsonDecommentExact(String(text).replace(/\uFEFF/g, ''))); } catch { /* not a config firebase-tools can read */ }
      if (isFirebase(f) || (exact && typeof exact === 'object' && !Array.isArray(exact) && exact.firestore !== undefined)) problems.push({ file: f, why: f + ' cannot be parsed (' + e.message + ')' });
      continue;
    }
    let fsCfg = cfg && typeof cfg === 'object' ? cfg.firestore : undefined;
    // WO-0804 QA B1 (V1): firebase-tools Config.materialize loads a string `firestore` as a .json file (resolved against the
    // config's directory) and unwraps a single { firestore: ... } key.
    if (typeof fsCfg === 'string') {
      const ptr = path.posix.normalize(path.posix.join(path.posix.dirname(f), fsCfg));
      const pt = ptr.startsWith('../') || ptr === '..' || path.posix.isAbsolute(ptr) || !files.has(ptr) ? null : gitShow(repo, commit, ptr);
      if (pt === null) { problems.push({ file: f, also: ptr, why: f + ' points firestore at ' + fsCfg + ', which is not a tracked file of the repository' }); continue; }
      try { fsCfg = cjsonParse(pt); } catch (e) { problems.push({ file: f, also: ptr, why: f + ' points firestore at ' + ptr + ', which cannot be parsed (' + e.message + ')' }); continue; }
      if (fsCfg && typeof fsCfg === 'object' && !Array.isArray(fsCfg) && Object.keys(fsCfg).length === 1 && fsCfg.firestore) fsCfg = fsCfg.firestore;
      pointers.add(ptr);
    }
    for (const e of Array.isArray(fsCfg) ? fsCfg : fsCfg && typeof fsCfg === 'object' ? [fsCfg] : []) {
      if (!e || e.indexes === undefined) continue;
      if (typeof e.indexes !== 'string') { problems.push({ file: f, why: f + ' names a non-string firestore indexes path' }); continue; }
      const p = path.posix.normalize(path.posix.join(path.posix.dirname(f), e.indexes));
      if (p.startsWith('../') || p === '..' || path.posix.isAbsolute(p) || !files.has(p)) { problems.push({ file: f, also: p, why: f + ' names firestore indexes ' + e.indexes + ', which is not a tracked file of the repository' }); continue; }
      named.add(p);
    }
  }
  return { files, named, problems, pointers };
}
function gitShow(repo, commit, f) { const r = gitOk(repo, ['show', commit + ':' + f]); return r.status === 0 ? r.stdout : null; }
/**
 * WO-0819: mode and size of every tracked path of a commit (`ls-tree -r -l -z`), so a TTL read can tell a missing file
 * (no policies) from one that exists but cannot be read (oversized: refuse) and spot symlinks (firebase-tools and deploy
 * steps follow them to content git does not hold: refuse). null when the tree cannot be listed.
 * @returns {Map<string, { mode: string, size: number }> | null}
 */
function treeEntries(repo, commit) {
  const r = gitOk(repo, ['-c', 'core.quotepath=off', 'ls-tree', '-r', '-l', '-z', commit]);
  if (r.status !== 0) return null;
  const out = new Map();
  for (const rec of r.stdout.split('\0')) {
    const tab = rec.indexOf('\t'); if (tab < 0) continue;
    const [mode, , , size] = rec.slice(0, tab).trim().split(/\s+/);
    out.set(rec.slice(tab + 1), { mode, size: Number(size) });
  }
  return out;
}

/**
 * WO-0804 QA F1, FU-1, R1/R2: may a Firestore TTL policy change reach production between the release base and S?
 * Two rules, neither trusting file names or which config is deployed:
 *  (1) content: EVERY file changed since the base (any extension; binary skipped) whose text at either side could hold a
 *      TTL policy (MENTIONS_TTL) is parsed at both sides as cjson; one that does not parse refuses; its TTL policies
 *      must be identical at both sides (a new file holding any, or a removed one that held any, is a change);
 *  (2) deployed sets: the union of the TTL policies in the indexes files the deploy configs name (every firebase*.json
 *      and every changed file that is a config with a firestore entry, any name) plus every tracked
 *      firestore*.indexes*.json, at the base vs at S (catches a config re-pointed at an unchanged file that holds TTL).
 * Also refused: a config changed since the base (or whose named path changed) that cannot be parsed or names an
 * untracked path; a changed indexes file that cannot be parsed. Older such problems are recorded only.
 * @returns {{ why: string } | { why: null, files: string[], changes: string[], unresolved: string[] }}
 */
function ttlChangesBetween(repo, base, S, changed, project) {
  const A = firestoreConfigsAt(repo, base, changed); const B = firestoreConfigsAt(repo, S, changed);
  const TA = treeEntries(repo, base); const TB = treeEntries(repo, S);
  if (!TA || !TB) return { why: 'cannot list the files of the release base or ' + S.slice(0, 7) + '; a TTL policy change cannot be ruled out (refusing rather than guessing)' };
  if (A.error || B.error) return { why: 'cannot read the Firestore indexes (' + (A.error || B.error) + '); a TTL policy change cannot be ruled out (refusing rather than guessing)' };
  const moved = new Set(changed);
  const hard = B.problems.filter((x) => moved.has(x.file) || (x.also && moved.has(x.also))).map((x) => x.why);
  const unresolved = B.problems.filter((x) => !(moved.has(x.file) || (x.also && moved.has(x.also)))).map((x) => x.why);
  // WO-0819 (QA FU-SYM, FU-BIG): read a file at one side; a symlink or a blob that exists but cannot be read refuses.
  const sideOf = (commit) => (commit === base ? { T: TA, label: 'the release base' } : { T: TB, label: S.slice(0, 7) });
  const read = (commit, f) => {
    const { T, label } = sideOf(commit); const e = T.get(f);
    if (!e) return null;
    if (e.mode === '120000') { hard.push(f + ' is a symlink at ' + label + ' (firebase-tools and deploy steps follow it to content outside the release; a TTL policy cannot be ruled out)'); return null; }
    const text = gitShow(repo, commit, f);
    if (text === null) hard.push(f + ' exists at ' + label + ' but cannot be read' + (Number.isFinite(e.size) ? ' (' + e.size + ' bytes)' : '') + '; a TTL policy cannot be ruled out');
    return text;
  };
  for (const f of changed) if ((TB.get(f) || {}).mode === '120000') read(S, f);
  const diff = new Set();
  const addDiff = (ka, kb) => { const sa = new Set(ka); const sb = new Set(kb); for (const k of [...sa, ...sb]) if (sa.has(k) !== sb.has(k)) diff.add(k.split('\u0001')[0]); };
  // (1) content rule.
  const scanned = [];
  // WO-0809: a source/markdown file not known to be loadable is excused only when it does not parse (QA F1).
  const pin = FIRESTORE_PINS[project];
  const loadable = new Set([...(pin ? [pin.config, ...pin.indexes] : []), ...(A.error ? [] : [...A.named, ...A.pointers]), ...[...B.named, ...B.pointers]]);
  // WO-0809 QA B1: excused only when firebase-tools' own reading (cjson 0.3.3 exact) cannot parse it either; a text the
  // two readers disagree on (the "x\\" quirk) is something firebase-tools would deploy, so it refuses as before.
  // cjson.load strips every U+FEFF before decomment (QA B2), as cjsonParse does.
  const firebaseToolsReads = (text) => { try { JSON.parse(cjsonDecommentExact(String(text).replace(/\uFEFF/g, ''))); return true; } catch { return false; } };
  for (const f of changed) {
    const lenient = TTL_SOURCE_EXT.test(f) && !loadable.has(f);
    const tb = read(base, f); const ts = read(S, f);
    if (tb === null && ts === null) continue; // WO-0804 QA B1: every changed text is read (no binary/NUL skip)
    if (!MENTIONS_TTL.test(tb || '') && !MENTIONS_TTL.test(ts || '')) continue;
    const keysOf = (text, side) => {
      if (text === null) return [];
      let doc; try { doc = cjsonParse(text); } catch (e) { if (lenient && !firebaseToolsReads(text)) return []; hard.push(f + ' could hold a Firestore TTL policy (it mentions fieldOverrides) but cannot be parsed at ' + side + ' (' + e.message + ')'); return []; }
      const k = ttlPolicyKeys(doc);
      if (k.bad) { hard.push(f + ' ' + k.bad + ' at ' + side); return []; }
      return k.keys;
    };
    const kb = keysOf(tb, 'the release base'); const ks = keysOf(ts, S.slice(0, 7));
    if (!lenient || kb.length || ks.length || hard.length) scanned.push(f);
    addDiff(kb, ks);
  }
  // (2) deployed sets.
  const isIdx = (f) => /^firestore[^/]*\.indexes[^/]*\.json$/i.test(path.posix.basename(f));
  const deployedAt = (commit, C) => {
    const out = [];
    for (const f of new Set([...C.named, ...[...C.files].filter(isIdx)])) {
      const text = read(commit, f);
      if (text === null) continue;
      let doc; try { doc = cjsonParse(text); } catch (e) { (commit === S && moved.has(f) ? hard : unresolved).push(f + ' (an indexes file) cannot be parsed (' + e.message + ')'); continue; }
      const k = ttlPolicyKeys(doc);
      if (k.bad) { (commit === S && moved.has(f) ? hard : unresolved).push(f + ' ' + k.bad); continue; }
      out.push(...k.keys);
    }
    return out;
  };
  const dA = deployedAt(base, A); const dB = deployedAt(S, B);
  if (hard.length) return { why: 'a TTL policy change cannot be ruled out: ' + [...new Set(hard)].join('; ') };
  addDiff(dA, dB);
  const files = [...new Set([...A.named, ...B.named, ...[...A.files, ...B.files].filter(isIdx), ...scanned])].sort();
  return { why: null, files, changes: [...diff].sort(), unresolved: [...new Set(unresolved)] };
}

/** WO-0804 QA F1: an Owner-signed APPROVE_PRODUCTION for exactly S and this project whose signed words name TTL, unrevoked. */
function signedTtlDecision(events, wo, S, req) {
  for (const e of [...events].reverse()) {
    if (e.type !== 'owner-decision' || !e.data || !e.data.approvalToken) continue;
    const auth = ownerAuthCheck(e, { kind: 'APPROVE_PRODUCTION', workOrder: wo, sha: S, project: req.project, environment: req.environment }, { ...req, at: undefined });
    const q = auth.payload;
    if (auth.error || !q || !/\bTTL\b/i.test(String(q.quote || '')) || OA.revocationOf(events, q)) continue;
    return { event: e.seq, nonce: q.nonce, quote: q.quote };
  }
  return null;
}

/**
 * WO-0804 (forged QA R2): under "Approved for all" the Owner's chat approval IS the per-release approval, so it must
 * name exactly the release S: a record with no sha, or one for an ancestor of S, never covers S. The newest such record
 * wins. A work-order revocation (owner-revocation without a nonce) voids every chat record before it.
 */
function chatApprovalFor(events, S) {
  const lastWoRevocation = events.filter((e) => e.type === 'owner-revocation' && !(e.data || {}).nonce).reduce((m, e) => Math.max(m, e.seq), 0);
  const chats = events.filter((e) => e.type === 'owner-chat-approval' && e.seq > lastWoRevocation && typeof (e.data || {}).quote === 'string').reverse();
  return chats.find((e) => e.data.sha === S) || null;
}

/**
 * QA B1/FU3: the base a delegated release is diffed against, in the work order's repository. The repository must be
 * the project's (raw remote.origin.url matches pc.originPattern). The base is the newest tag that matches the strict
 * pc.releaseTagPattern (group 1 sorts chronologically), is ANNOTATED and is CONFIRMED ON ORIGIN (`git ls-remote`;
 * its peeled commit must exist locally). rc/candidate, lightweight and local-only tags never qualify. The base must be
 * an ancestor of S and not S itself. Anything unclear: refused.
 * @returns {{ why: string } | { why: null, tag: string, commit: string, changed: string[] }}
 */
function releaseBase(repo, pc, S) {
  let originRe; let tagRe;
  try { originRe = new RegExp(pc.originPattern); tagRe = new RegExp(pc.releaseTagPattern); } catch { return { why: 'the scope config has an invalid originPattern/releaseTagPattern' }; }
  if (typeof pc.originUrl !== 'string' || !originRe.test(pc.originUrl)) return { why: 'the scope config names no canonical originUrl matching its originPattern' };
  // QA R2-F1: no url.*.insteadOf / pushInsteadOf rule (any config scope) may rewrite the origin or the canonical URL.
  const raw = gitOk(repo, ['config', '--get', 'remote.origin.url']);
  const rawUrl = raw.status === 0 ? raw.stdout.trim() : '';
  const rules = gitOk(repo, ['config', '--get-regexp', '^url\\..*\\.(insteadof|pushinsteadof)$']);
  if (rules.status !== 0 && rules.status !== 1) return { why: 'cannot read the git url rewrite rules of ' + repo + ' (refusing rather than guessing)' };
  const rewrites = rules.status === 0 ? rules.stdout.split('\n').map((l) => l.trim()).filter(Boolean).map((l) => ({ key: l.split(' ')[0], prefix: l.slice(l.indexOf(' ') + 1) })) : [];
  const hit = rewrites.find((r) => r.prefix && (pc.originUrl.startsWith(r.prefix) || (rawUrl && rawUrl.startsWith(r.prefix))));
  if (hit) return { why: 'a git url rewrite rule (' + hit.key + ' ' + hit.prefix + ') would redirect the origin of ' + repo + '; remove it (a release base is read only from the canonical origin)' };
  // The effective origin (after any rewrite) must be this project's repository.
  const eff = gitOk(repo, ['ls-remote', '--get-url', 'origin']);
  const origin = eff.status === 0 ? eff.stdout.trim() : '';
  if (!originRe.test(origin) || !originRe.test(rawUrl)) return { why: 'the work order repository ' + repo + ' (origin ' + (origin || 'none') + ') is not the repository of this project (' + pc.originPattern + ')' };
  // Tags are read from the pinned canonical URL, never through the remote name. There is no override of any kind
  // (QA R3-F1): nothing in a session's environment or config changes which repository this reads.
  const ls = gitOk(repo, ['ls-remote', '--tags', pc.originUrl], 60 * 1000);
  if (ls.status !== 0) return { why: 'origin could not be reached to confirm the release tags (a local tag is not trusted); retry when it is' };
  const peeled = new Map();
  for (const line of ls.stdout.split('\n')) {
    const m = /^([0-9a-f]{40})\s+refs\/tags\/(.+)\^\{\}$/.exec(line.trim());
    if (m) peeled.set(m[2], m[1]);
  }
  const cands = [...peeled.keys()].map((t) => ({ t, m: tagRe.exec(t) })).filter((x) => x.m).sort((a, b) => ((b.m[1] || '') + b.t).localeCompare((a.m[1] || '') + a.t));
  if (!cands.length) return { why: 'no annotated release tag matching ' + pc.releaseTagPattern + ' is on origin, so the change since the last release cannot be bounded' };
  const tag = cands[0].t; const commit = peeled.get(tag);
  if (gitOk(repo, ['cat-file', '-e', commit + '^{commit}']).status !== 0) return { why: 'the newest release ' + tag + ' (' + commit.slice(0, 7) + ', on origin) is not in ' + repo + '; git fetch origin --tags and retry' };
  if (commit === S) return { why: S.slice(0, 7) + ' is itself the newest release ' + tag + '; nothing to bound the change against' };
  const anc = gitOk(repo, ['merge-base', '--is-ancestor', commit, S]);
  if (anc.status !== 0) return { why: anc.status === 1 ? S.slice(0, 7) + ' does not contain the newest release ' + tag : 'cannot tell whether ' + S.slice(0, 7) + ' contains the newest release ' + tag };
  const diff = gitOk(repo, ['-c', 'core.quotepath=off', 'diff', '--name-only', '--no-renames', '-z', commit, S]);
  if (diff.status !== 0) return { why: 'cannot list the paths changed ' + tag + '..' + S.slice(0, 7) + ' (refusing rather than guessing)' };
  return { why: null, tag, commit, changed: diff.stdout.split('\0').filter(Boolean) };
}

function gitOk(repo, args, timeout) {
  // QA R2 (QBP3): a network call has a timeout; a timed-out call has status null, which every caller treats as refused.
  const r = spawnSync('git', args, { cwd: repo, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' }, ...(timeout ? { timeout, killSignal: 'SIGKILL' } : {}) });
  return r.error || r.signal ? { status: null, stdout: '' } : { status: r.status, stdout: r.stdout || '' };
}

/**
 * WO-0774: APPROVE_PRODUCTION_CONDITIONAL. The Owner approved, ahead of time, releases of commits that descend from
 * the reviewed candidate baseSha, within a scope, each only once staging and an independent QA PASS are recorded for
 * that exact commit. Every condition is checked here, against this work order's own events; anything outside the
 * scope needs a renewed (exact-sha) Owner approval. req.conditionalGit / req.scopeConfigs: injected by tests only.
 */
function checkConditional(st, events, bySeq, req, data, appr, cert) {
  const a = appr.data;
  const renew = (why) => why + ' — renewed Owner authorization needed: an exact-sha approval of ' + (cert ? cert.data.head : '<sha>') +
    ' (`.ai/bin/owner-approve request production --work-order ' + appr.wo + ' --sha ' + (cert ? cert.data.head : '<sha>') + '`) or a new conditional approval';
  if (!cert) return 'no certificate is current';
  const S = cert.data.head;
  if (!req.project || !req.environment) return 'DEPLOYING names --project and --environment, and they must match the approval';
  if (req.project !== a.project) return 'approval is for project ' + a.project;
  if (req.environment !== a.environment) return 'approval is for environment ' + a.environment;
  const auth = ownerAuthCheck(appr, { kind: 'APPROVE_PRODUCTION_CONDITIONAL', workOrder: appr.wo, project: req.project, environment: req.environment }, req);
  if (auth.error) return auth.error;
  const p = auth.payload;
  if (!p) return 'owner-decision ' + appr.seq + ' has no verifiable conditional approval';
  const revoked = OA.revocationOf(events, p);
  if (revoked) return revokedMessage(appr, revoked);
  // Release count: every DEPLOYING that used an approval carrying this nonce.
  const used = events.filter((e) => e.type === 'transition' && e.data.to === 'DEPLOYING' && e.data.approvalSeq && OA.nonceOf(bySeq.get(e.data.approvalSeq)) === p.nonce).length;
  if (used >= p.maxReleases) return renew('the conditional approval in event ' + appr.seq + ' allowed ' + p.maxReleases + ' release(s) and ' + used + ' already used it');
  const qs = qaAndStaging(st, events, bySeq, cert);
  if (qs.why) return renew(qs.why);
  const { qa, stg } = qs;
  // Descent and paths, in the work order's repository.
  if (!st.repo) return 'a conditional approval needs a work order planned with --repo (to prove descent from the reviewed commit and list the changed paths)';
  const g = req.conditionalGit || {
    isAncestor: (() => { const r = gitOk(st.repo, ['merge-base', '--is-ancestor', p.baseSha, S]); return r.status === 0 ? true : r.status === 1 ? false : null; })(),
    changed: (() => { const r = gitOk(st.repo, ['-c', 'core.quotepath=off', 'diff', '--name-only', '--no-renames', '-z', p.baseSha, S]); return r.status === 0 ? r.stdout.split('\0').filter(Boolean) : null; })(),
  };
  if (g.isAncestor === null) return 'cannot tell whether ' + S.slice(0, 7) + ' descends from the reviewed commit ' + p.baseSha.slice(0, 7) + ' in ' + st.repo + ' (refusing rather than guessing)';
  if (!g.isAncestor) return renew(S.slice(0, 7) + ' does not descend from the reviewed commit ' + p.baseSha.slice(0, 7));
  if (!Array.isArray(g.changed)) return 'cannot list the paths changed ' + p.baseSha.slice(0, 7) + '..' + S.slice(0, 7) + ' (refusing rather than guessing)';
  let configs = req.scopeConfigs;
  if (configs === undefined) {
    const sc = OA.scopeConfigStatus();
    if (sc.problem) return 'a conditional approval needs the committed scope config: ' + sc.problem;
    configs = [sc.config];
  }
  // WO-0804: the scope config's deny lists now bound CONDITIONAL approvals only (the standing delegation no longer reads
  // them). A conditional approval is only as narrow as those lists, so without them it is refused, never widened to the floor.
  if (!OA.hasDenyLists(configs)) return renew('a conditional approval requires the deny lists of the committed scope config (projects["*"]), and it has none, so the approval cannot be bounded');
  const outOfScope = OA.scopeProblems(p, g.changed, OA.denyGlobs(configs, a.project));
  if (outOfScope.length) return renew('outside the conditional scope: ' + outOfScope.join('; '));
  data.approvalSeq = appr.seq;
  data.authorization = { kind: p.kind, keyId: auth.keyId, nonce: p.nonce, baseSha: p.baseSha, releaseSha: S, project: a.project, environment: a.environment,
    scope: p.scope, release: used + 1, maxReleases: p.maxReleases, changed: g.changed.length,
    conditions: { 'independent-qa-pass': { certificate: cert.seq, certifiedBy: cert.session, qa: qa.session }, 'staging-certified': { evidence: stg.seq, ref: stg.data.ref } } };
  return null;
}

/**
 * WO-0737: does this owner-decision event authorize the action? req.at (replay of a recorded transition) before
 * OWNER_AUTH_EPOCH: historical, reported as a warning. req.trustedKeyText / req.now: injected by tests only through
 * the module API; the CLI always uses the key pinned next to this file and the real clock.
 * @returns {{ error?: string, warning?: string }}
 */
function ownerAuthCheck(event, expect, req = {}) {
  if (req.at !== undefined && Date.parse(req.at) < OWNER_AUTH_EPOCH) {
    return event.data && event.data.approvalToken ? {} : { warning: 'WO-0737: owner-decision ' + event.seq + ' has no Owner signature (historical, recorded before the safeguard)' };
  }
  const opts = {};
  if (req.trustedKeyText !== undefined) opts.trustedKeyText = req.trustedKeyText;
  if (req.trustedP256KeyText !== undefined) opts.trustedP256KeyText = req.trustedP256KeyText;
  if (req.now !== undefined) opts.now = req.now;
  const r = OA.ownerAuthorizationDetail(event, expect, opts);
  return r.why ? { error: r.why } : { payload: r.payload, keyId: r.keyId };
}

const DEFAULT_PROTECTED = ['.ai-protected.json', '**/.ai-protected.json', '**/vitest.config.*', '**/vitest.workspace.*',
  '**/jest.config.*', '**/playwright.config.*', '.github/workflows/**', 'scripts/deploy/**', 'firebase.json', '**/package.json',
  '.ai/bin/**', '.ai/schemas/**', 'CLAUDE.md', '**/CLAUDE.md'];
function globRe(g) {
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const ch = g[i];
    if (ch === '*' && g[i + 1] === '*') { if (g[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; } }
    else if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  // i: the workspace volume is case-insensitive (APFS). s: a path may contain a newline (QA WO-0721 #22).
  return new RegExp('^' + re + '$', 'is');
}
function protectedTouched(changed, extra) {
  const res = [...DEFAULT_PROTECTED, ...extra].map(globRe);
  return [...new Set(changed.filter((p) => res.some((r) => r.test(p))))].sort();
}

function lastSeq(bySeq, pred) {
  let n = 0;
  for (const e of bySeq.values()) if (pred(e) && e.seq > n) n = e.seq;
  return n;
}

module.exports = { OWNER_AUTH_EPOCH, ownerAuthCheck, PLANNER_RULE_EPOCH,checkAssignment, DEFAULT_PROTECTED, protectedTouched, globRe, ANCHOR_EPOCH, anchorOf, checkAnchor, noTests, POLICY_VERSION, RISKS, STATES, TERMINAL, EVENT_TYPES, LEGACY, FROM_LEGACY, ChainError,
  sha256, eventsFile, readEvents, appendEvent, replay, allowedNext, checkTransition, runEvidence, countSkips, gitHead,
  cjsonDecommentExact, cjsonParse, MENTIONS_TTL, FIRESTORE_PINS, pinnedFirestoreProblems, DESTRUCTIVE_PRODUCT_TREES, DESTRUCTIVE_EXCLUDED_PRODUCTS, DESTRUCTIVE_NOT_DEPLOYED, DESTRUCTIVE_ALWAYS_COUNTED, destructiveScope, TTL_SOURCE_EXT };
