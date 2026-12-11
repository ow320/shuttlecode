'use strict';
// Owner approval tokens (WO-0737, WO-0774). An Owner approval that a protected action accepts is a token signed with
// a key only the Owner can use. Verifiers need only the pinned public keys. An owner-decision event an agent writes
// without a valid token is a record, never authorization. Limits: forged/docs/engineering-engine/
// owner-approval-authenticity.md (§8 for WO-0774).
//
// Two envelopes, each with its own pinned key:
//   foa1.<b64url(payload JSON)>.<b64url(ed25519 signature)>      key: passphrase-encrypted ed25519 (`owner-approve setup`)
//        signed bytes "forged-owner-approval/v1." + body; payload v: 1;  pin: owner-approve.pub
//   foa2.<b64url(payload JSON)>.<b64url(ECDSA P-256 SHA-256, raw r||s)>  key: Secure Enclave, Touch ID per signature
//        signed bytes "forged-owner-approval/v2." + body; payload v: 2;  pin: owner-approve-p256.pub (`setup-touch`)
// Payload: { v, kind, workOrder, sha?, baseSha?, project?, environment?, scope?, conditions?, maxReleases?, quote?,
//            issuedAt, expiresAt, nonce, keyId }
// keyId (both key types): first 16 hex of sha256(SPKI DER of the public key).
//
// Kinds: APPROVE_PRODUCTION (exact sha), APPROVE_PRODUCTION_CONDITIONAL (WO-0774: descendants of baseSha within a
// scope, each release only after staging + independent QA for that exact sha; conditionalProblems below),
// AUTHORIZE_CERTIFICATION_RECOVERY, and DELEGATE_PRODUCTION_RELEASES (WO-0774 revision, Owner 2026-12-10: a standing
// delegation of production releases, signed once with the passphrase key (foa1 only) for at most 90 days:
// { v: 1, kind, projects: [...], environment: 'production', scopeSha256, issuedAt, expiresAt, nonce, keyId } — no
// workOrder; every release under it is checked by the lifecycle (checkDelegation) and the deploy gates. WO-0804 (Owner
// 2026-12-11): it covers every release of the listed projects, money and security changes included, each still needing
// independent QA + staging for the exact commit and the Owner's chat approval; no path list refuses).
//
// Pure functions except pinStatus()/trustedKeyText()/scopeConfigStatus(). forged/scripts/deploy/owner-approval.mjs
// verifies the same formats independently (the forged repository does not load workspace code); keep them in step.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PREFIX = 'foa1';
const CONTEXT = 'forged-owner-approval/v1.';
const PREFIX2 = 'foa2';
const CONTEXT2 = 'forged-owner-approval/v2.';
const MAX_LIFETIME_MS = 7 * 24 * 3600 * 1000;
// WO-0774 revision: a standing release delegation lives at most 90 days (refused at issue and at verification).
const DELEGATE = 'DELEGATE_PRODUCTION_RELEASES';
const MAX_DELEGATION_DAYS = 90;
const MAX_DELEGATION_MS = MAX_DELEGATION_DAYS * 24 * 3600 * 1000;
const lifetimeOf = (kind) => (kind === DELEGATE ? MAX_DELEGATION_MS : MAX_LIFETIME_MS);
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const KINDS = {
  APPROVE_PRODUCTION: ['sha', 'project', 'environment'],
  APPROVE_PRODUCTION_CONDITIONAL: ['baseSha', 'project', 'environment'],
  AUTHORIZE_CERTIFICATION_RECOVERY: [],
  DELEGATE_PRODUCTION_RELEASES: [],
};
// WO-0774: a conditional approval always denies every class; it cannot be narrowed (a change in one of these needs a
// renewed, exact-sha approval). The globs of each class are data: owner-approve-scope.json (+ the floor below).
const DENY_CLASSES = ['security', 'financial', 'rules', 'migrations', 'deploy-tooling'];
const CONDITIONS = ['staging-certified', 'independent-qa-pass'];
const MAX_RELEASES = 10;
// The verifier's own files are denied even if the committed scope config were edited to drop them.
const DENY_FLOOR = { 'deploy-tooling': ['.ai/**', '**/.ai/**', '**/.ai-protected.json', '.github/**', '**/scripts/deploy/**', '**/firebase*.json', '**/.firebaserc', '**/CLAUDE.md', '**/AGENTS.md'] };
const PINNED_KEY_FILE = path.join(__dirname, 'owner-approve.pub');
const PINNED_P256_KEY_FILE = path.join(__dirname, 'owner-approve-p256.pub');
const SCOPE_FILE = path.join(__dirname, 'owner-approve-scope.json');

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const unb64u = (s) => Buffer.from(String(s), 'base64url');
// QA774-F7: ECDSA signatures are malleable (s and n-s both verify); only the low-S form is accepted.
const P256_N = BigInt('0xffffffff00000000ffffffffffffffffbce6faada7179e84f3b9cac2fc632551');
const toBig = (buf) => BigInt('0x' + (Buffer.from(buf).toString('hex') || '0'));
const isLowS = (sig) => sig.length === 64 && toBig(sig.subarray(32)) <= P256_N / 2n;
/** Normalize a raw r||s P-256 signature to low-S. */
function lowS(sig) {
  const s = toBig(sig.subarray(32));
  if (s <= P256_N / 2n) return Buffer.from(sig);
  return Buffer.concat([sig.subarray(0, 32), Buffer.from((P256_N - s).toString(16).padStart(64, '0'), 'hex')]);
}
// QA774-F4: an allowPath made only of wildcards and separators would allow everything.
const MATCH_ALL = /^[*?/]+$/;

function anyKeyOf(text) {
  try { return crypto.createPublicKey(String(text)); } catch { return null; }
}
function publicKeyOf(text) { const k = anyKeyOf(text); return k && k.asymmetricKeyType === 'ed25519' ? k : null; }
function p256KeyOf(text) {
  const k = anyKeyOf(text);
  return k && k.asymmetricKeyType === 'ec' && k.asymmetricKeyDetails && k.asymmetricKeyDetails.namedCurve === 'prime256v1' ? k : null;
}
/** First 16 hex of sha256(SPKI DER): printed by setup, approve, check and every verifier (ed25519 or P-256). */
function keyIdOf(key) {
  const k = typeof key === 'string' ? (publicKeyOf(key) || p256KeyOf(key)) : key;
  return k ? crypto.createHash('sha256').update(k.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16) : null;
}

function buildPayload({ kind, workOrder, sha, baseSha, project, environment, quote, hours = 24, now = new Date(), nonce, keyId, v = 1, allowPaths, maxReleases, projects, days, scopeSha256 }) {
  if (!KINDS[kind]) throw new Error('kind must be one of ' + Object.keys(KINDS).join(', '));
  if (kind === DELEGATE) return buildDelegation({ projects, days, scopeSha256, environment, now, nonce, keyId, v });
  if (!/^WO-\d{4,}$/.test(workOrder || '')) throw new Error('--work-order must look like WO-NNNN');
  const h = Number(hours);
  if (!(h > 0) || h * 3600 * 1000 > MAX_LIFETIME_MS) throw new Error('--hours must be > 0 and at most ' + MAX_LIFETIME_MS / 3600000);
  if (v !== 1 && v !== 2) throw new Error('payload version must be 1 or 2');
  const p = { v, kind, workOrder };
  const proj = /^[a-z0-9][a-z0-9-]{0,62}$/;
  if (kind === 'APPROVE_PRODUCTION' || kind === 'APPROVE_PRODUCTION_CONDITIONAL') {
    if (!project || !environment) throw new Error('production approvals name a project and an environment');
    if (!proj.test(project) || !proj.test(environment)) throw new Error('--project and --environment are lower-case names');
  }
  if (kind === 'APPROVE_PRODUCTION') {
    if (!/^[0-9a-f]{40}$/.test(sha || '')) throw new Error('--sha must be the full 40-hex commit');
    Object.assign(p, { sha, project, environment });
  }
  if (kind === 'APPROVE_PRODUCTION_CONDITIONAL') {
    if (!/^[0-9a-f]{40}$/.test(baseSha || '')) throw new Error('--base-sha must be the full 40-hex commit of the reviewed candidate');
    const n = maxReleases === undefined || maxReleases === null ? 1 : Number(maxReleases);
    if (!Number.isInteger(n) || n < 1 || n > MAX_RELEASES) throw new Error('--max-releases must be 1..' + MAX_RELEASES);
    const scope = {};
    if (allowPaths && allowPaths.length) {
      if (allowPaths.length > 20 || !allowPaths.every((g) => /^[A-Za-z0-9._*?/[\]-]{1,120}$/.test(g))) throw new Error('--allow-path takes 1..20 plain globs');
      if (allowPaths.some((g) => MATCH_ALL.test(g))) throw new Error('--allow-path must name something: a glob of only wildcards would allow every path');
      scope.allowPaths = [...allowPaths];
    }
    scope.denyClasses = [...DENY_CLASSES];
    Object.assign(p, { baseSha, project, environment, scope, conditions: [...CONDITIONS], maxReleases: n });
  }
  if (quote) {
    // QA774-F1: the one-touch signer accepts only the canonical form with no escapes, so v2 quotes stay plain text.
    if (v === 2 && /["\\\u0000-\u001f\u007f-\uffff]/.test(String(quote))) throw new Error('--quote for a one-touch approval is plain ASCII without quotes or backslashes');
    p.quote = String(quote);
  }
  p.issuedAt = now.toISOString();
  p.expiresAt = new Date(now.getTime() + h * 3600 * 1000).toISOString();
  p.nonce = nonce || crypto.randomBytes(16).toString('hex');
  if (keyId) p.keyId = keyId;
  return p;
}

/**
 * WO-0774 revision: the standing release delegation payload. Projects are an explicit list (the CLI expands
 * 'forged-all' from the scope config); scopeSha256 is the sha256 of the committed scope config it was signed against.
 */
function buildDelegation({ projects, days, scopeSha256, environment = 'production', now = new Date(), nonce, keyId, v = 1 }) {
  if (v !== 1) throw new Error('a release delegation is signed with the passphrase key (foa1, payload v 1) only');
  const d = Number(days);
  if (!(d > 0) || d > MAX_DELEGATION_DAYS) throw new Error('--days must be > 0 and at most ' + MAX_DELEGATION_DAYS + ' (a delegation is renewed, never extended)');
  if (!Array.isArray(projects) || !projects.length || projects.length > 20 || !projects.every((p) => /^[a-z0-9][a-z0-9-]{0,62}$/.test(p)) || new Set(projects).size !== projects.length) throw new Error('--projects is a comma-separated list of distinct lower-case project names');
  if (environment !== 'production') throw new Error('a release delegation is for environment production');
  if (!/^[0-9a-f]{64}$/.test(scopeSha256 || '')) throw new Error('a release delegation names the sha256 of the committed scope config');
  const p = { v: 1, kind: DELEGATE, projects: [...projects], environment, scopeSha256, issuedAt: now.toISOString(), expiresAt: new Date(now.getTime() + d * 24 * 3600 * 1000).toISOString(),
    nonce: nonce || crypto.randomBytes(16).toString('hex') };
  if (keyId) p.keyId = keyId;
  return p;
}
/** WO-0774 revision: structural rules of a delegation payload (signed or not, a malformed one never authorizes). */
function delegationShapeProblems(p, version) {
  const out = [];
  if (version !== 1 || p.v !== 1) out.push('a release delegation must be signed with the Owner passphrase key (foa1); a ' + (version === 2 ? 'touch-key (foa2)' : 'v' + p.v) + ' delegation is refused');
  if (p.workOrder !== undefined) out.push('a release delegation names no work order');
  if (!Array.isArray(p.projects) || !p.projects.length || !p.projects.every((x) => typeof x === 'string' && /^[a-z0-9][a-z0-9-]{0,62}$/.test(x))) out.push('the delegation has no valid projects list');
  if (p.environment !== 'production') out.push('the delegation is not for environment production');
  if (!/^[0-9a-f]{64}$/.test(p.scopeSha256 || '')) out.push('the delegation names no scope config sha256');
  return out;
}

/** foa1: sign with an ed25519 private KeyObject (the Owner's, decrypted for this one call; or a test key). */
function signToken(payload, privateKey) {
  const body = b64u(JSON.stringify(payload));
  const sig = crypto.sign(null, Buffer.from(CONTEXT + body), privateKey);
  return PREFIX + '.' + body + '.' + b64u(sig);
}
/** foa2 envelope pieces: the body the signer signs, and the token from its raw r||s signature. */
const foa2Body = (payload) => b64u(JSON.stringify(payload));
const foa2Token = (body, sigB64u) => PREFIX2 + '.' + body + '.' + sigB64u;
/** foa2 with a SOFTWARE P-256 key: tests only (the Owner's key lives in the Secure Enclave and signs via owner-confirm). */
function signToken2(payload, privateKey) {
  const body = foa2Body(payload);
  return foa2Token(body, b64u(lowS(crypto.sign('sha256', Buffer.from(CONTEXT2 + body), { key: privateKey, dsaEncoding: 'ieee-p1363' }))));
}

function decodeToken(token) {
  const parts = String(token || '').trim().split('.');
  if (parts.length !== 3 || (parts[0] !== PREFIX && parts[0] !== PREFIX2)) return { error: 'not an Owner approval token (expected foa1.<payload>.<signature> or foa2.<payload>.<signature>)' };
  let payload;
  try { payload = JSON.parse(unb64u(parts[1]).toString('utf8')); } catch { return { error: 'the token payload is unreadable' }; }
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) return { error: 'the token payload is unreadable' };
  // QA774-F1: only the canonical serialization is accepted. JSON with a duplicate key (or any other non-canonical form)
  // can be read differently by the signer that showed it and by a verifier; it never authorizes.
  if (b64u(JSON.stringify(payload)) !== parts[1]) return { error: 'the token payload is not in canonical form (duplicate keys, whitespace or escapes); refused' };
  return { version: parts[0] === PREFIX2 ? 2 : 1, payload, body: parts[1], sig: unb64u(parts[2]) };
}

/** WO-0774: structural rules of a conditional payload (signed or not, a malformed scope never authorizes). */
function conditionalShapeProblems(p) {
  const out = [];
  if (!/^[0-9a-f]{40}$/.test(p.baseSha || '')) out.push('the conditional approval names no reviewed baseSha');
  const s = p.scope;
  if (!s || typeof s !== 'object' || Array.isArray(s)) out.push('the conditional approval has no scope');
  else {
    if (!Array.isArray(s.denyClasses) || !DENY_CLASSES.every((c) => s.denyClasses.includes(c))) out.push('the conditional approval does not deny every class (' + DENY_CLASSES.join(', ') + ')');
    if (s.allowPaths !== undefined && !(Array.isArray(s.allowPaths) && s.allowPaths.length && s.allowPaths.every((g) => typeof g === 'string'))) out.push('the conditional approval has a malformed allowPaths');
    else if (s.allowPaths && s.allowPaths.some((g) => MATCH_ALL.test(g))) out.push('the conditional approval has an allowPath that matches every path');
  }
  if (!Array.isArray(p.conditions) || !CONDITIONS.every((c) => p.conditions.includes(c))) out.push('the conditional approval does not require ' + CONDITIONS.join(' and '));
  if (!Number.isInteger(p.maxReleases) || p.maxReleases < 1 || p.maxReleases > MAX_RELEASES) out.push('the conditional approval has no valid maxReleases');
  return out;
}

/**
 * Verify a token and bind it to the exact action.
 * expect: { kind, workOrder, sha?, baseSha?, project?, environment? }
 * trustedKeyText: PEM of the pinned ed25519 key (foa1); trustedP256KeyText: PEM of the pinned P-256 key (foa2)
 * @returns {{ ok: boolean, problems: string[], payload: object|null, keyId?: string|null, version?: number }}
 */
function verifyToken(token, { trustedKeyText, trustedP256KeyText, expect = {}, now = new Date() }) {
  const problems = [];
  const d = decodeToken(token);
  if (d.error) {
    // A recognizable token that fails on its form reports that (QA774 note 4); only an unrecognizable string with no pin
    // reports the missing pin, as before.
    if (!/^foa[12]\./.test(String(token || '').trim()) && !publicKeyOf(trustedKeyText)) return { ok: false, problems: ['no trusted Owner approval key is pinned (' + (trustedKeyText ? 'the pinned key is not an ed25519 public key' : 'missing') + ')'], payload: null };
    return { ok: false, problems: [d.error], payload: null };
  }
  let key; let good = false;
  if (d.version === 1) {
    key = publicKeyOf(trustedKeyText);
    if (!key) return { ok: false, problems: ['no trusted Owner approval key is pinned (' + (trustedKeyText ? 'the pinned key is not an ed25519 public key' : 'missing') + ')'], payload: null };
    try { good = crypto.verify(null, Buffer.from(CONTEXT + d.body), key, d.sig); } catch { good = false; }
  } else {
    key = p256KeyOf(trustedP256KeyText);
    if (!key) return { ok: false, problems: ['no trusted Owner touch key is pinned for foa2 approvals (' + (trustedP256KeyText ? 'the pinned key is not a P-256 public key' : 'missing') + '; one-time: owner-approve setup-touch, then the pin ships through a work order)'], payload: null };
    try { good = isLowS(d.sig) && crypto.verify('sha256', Buffer.from(CONTEXT2 + d.body), { key, dsaEncoding: 'ieee-p1363' }, d.sig); } catch { good = false; }
  }
  if (!good) return { ok: false, problems: ['the approval signature does not verify under the pinned Owner ' + (d.version === 2 ? 'touch ' : '') + 'key ' + keyIdOf(key) + ' (forged, altered, or signed by another key)'], payload: d.payload };
  const p = d.payload;
  if (p.v !== d.version) problems.push('unknown token version ' + p.v);
  if (!KINDS[p.kind]) problems.push('unknown approval kind ' + p.kind);
  if (expect.kind && p.kind !== expect.kind) problems.push('the approval is for ' + p.kind + ', not ' + expect.kind);
  // A delegation names no work order (it is checked against each release instead); every other kind is bound to one.
  if (expect.workOrder && p.kind !== DELEGATE && p.workOrder !== expect.workOrder) problems.push('the approval is for ' + p.workOrder + ', not ' + expect.workOrder);
  for (const f of KINDS[expect.kind || p.kind] || []) if (expect[f] !== undefined && p[f] !== expect[f]) problems.push('the approval is for ' + f + ' ' + (p[f] || '(none)') + ', not ' + expect[f]);
  if (p.kind === 'APPROVE_PRODUCTION_CONDITIONAL') problems.push(...conditionalShapeProblems(p));
  if (p.kind === DELEGATE) {
    problems.push(...delegationShapeProblems(p, d.version));
    if (expect.project !== undefined && !(Array.isArray(p.projects) && p.projects.includes(expect.project))) problems.push('the delegation does not list project ' + expect.project + ' (it lists ' + (Array.isArray(p.projects) ? p.projects.join(', ') : 'none') + ')');
    if (expect.environment !== undefined && p.environment !== expect.environment) problems.push('the delegation is for environment ' + p.environment + ', not ' + expect.environment);
  }
  const iss = Date.parse(p.issuedAt); const exp = Date.parse(p.expiresAt);
  if (Number.isNaN(iss) || Number.isNaN(exp)) problems.push('the approval has no readable issuedAt/expiresAt');
  else {
    if (iss > now.getTime() + CLOCK_SKEW_MS) problems.push('the approval is issued in the future (' + p.issuedAt + ')');
    if (exp - iss > lifetimeOf(p.kind)) problems.push(p.kind === DELEGATE ? 'the delegation lifetime exceeds ' + MAX_DELEGATION_DAYS + ' days' : 'the approval lifetime exceeds ' + MAX_LIFETIME_MS / 3600000 + ' hours');
    if (exp <= now.getTime()) problems.push('the approval expired at ' + p.expiresAt);
  }
  if (!/^[0-9a-f]{32}$/.test(p.nonce || '')) problems.push('the approval has no nonce');
  return { ok: problems.length === 0, problems, payload: p, keyId: keyIdOf(key), version: d.version };
}

/**
 * A pinned file next to this file, AS COMMITTED at the HEAD of the repository that holds it (QA737-F2): an uncommitted
 * pin, or a working-tree pin that differs from the committed one, is not trusted. A key passed in from the environment
 * is never trusted.
 * @returns {{ text: string|null, problem: string|null }}
 */
function committedStatus(file, what) {
  const { execFileSync } = require('child_process');
  const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  let wt = null;
  try { wt = fs.readFileSync(file, 'utf8'); } catch { wt = null; }
  let top;
  try { top = fs.realpathSync(git(['rev-parse', '--show-toplevel'], __dirname).trim()); } catch { return { text: null, problem: 'no ' + what + ' is pinned (' + file + ' is not in a git repository; the pin must be committed)' }; }
  const rel = path.relative(top, path.join(fs.realpathSync(__dirname), path.basename(file))).split(path.sep).join('/');
  let committed = null;
  try { committed = git(['show', 'HEAD:' + rel], top); } catch { committed = null; }
  if (!committed) return { text: null, problem: 'no ' + what + ' is pinned (' + rel + (wt ? ' exists but is not committed; an uncommitted pin is not trusted — the CTO commits it through a work order' : ' is missing') + ')' };
  if (wt !== committed) return { text: null, problem: 'the ' + what + ' pin ' + rel + ' in the working tree differs from the committed one; an uncommitted pin change is not trusted' };
  return { text: committed, problem: null };
}
function pinStatus() {
  const s = committedStatus(PINNED_KEY_FILE, 'trusted Owner approval key');
  if (s.problem && /^the trusted Owner approval key pin/.test(s.problem)) s.problem = s.problem.replace('the trusted Owner approval key pin', 'the Owner key pin');
  return s;
}
function p256PinStatus() { return committedStatus(PINNED_P256_KEY_FILE, 'trusted Owner touch key'); }
function trustedKeyText() { return pinStatus().text; }
function trustedP256KeyText() { return p256PinStatus().text; }

/** WO-0774: the committed scope config (deny lists for conditional approvals; WO-0804: delegation targets). Missing or unreadable: delegations and conditional approvals are refused. */
function scopeConfigStatus() {
  const s = committedStatus(SCOPE_FILE, 'owner approval scope config');
  if (s.problem) return { config: null, problem: s.problem };
  try { return { config: JSON.parse(s.text), text: s.text, sha256: scopeSha256Of(s.text), problem: null }; } catch { return { config: null, problem: path.basename(SCOPE_FILE) + ' is not valid JSON' }; }
}
/** WO-0774 revision: the scope reference a delegation signs: sha256 (hex) of the exact committed scope config bytes. */
const scopeSha256Of = (text) => crypto.createHash('sha256').update(String(text)).digest('hex');

// ---- WO-0774 revision: the standing release delegation's machine-local records ----
// <AI_DIR>/owner-delegation/delegations/<nonce>.token   the signed delegations (`owner-approve delegate` installs them)
// <AI_DIR>/owner-delegation/revocations.jsonl           append-only; one JSON object per line:
//                                                       { at, nonce } (one delegation) or { at, all: true } (every
//                                                       delegation issued before at), plus reason and by.
// Revocations are accepted unsigned (they only remove authority). An unreadable or malformed log fails CLOSED: no
// delegation authorizes anything until it is repaired.
const delegationDir = (aiDir) => path.join(aiDir, 'owner-delegation');
const revocationsFile = (aiDir) => path.join(delegationDir(aiDir), 'revocations.jsonl');
/**
 * The revocation log as committed at HEAD of the repository holding aiDir ('' when the log is not in HEAD, or aiDir is
 * not in a git repository), or null when git cannot answer.
 */
function committedRevocations(aiDir) {
  const { spawnSync } = require('child_process');
  const file = revocationsFile(aiDir);
  const dir = fs.existsSync(path.dirname(file)) ? path.dirname(file) : aiDir;
  const top = spawnSync('git', ['rev-parse', '--show-toplevel'], { cwd: dir, encoding: 'utf8' });
  if (top.error || top.status !== 0) return '';
  let rel;
  try { rel = path.relative(fs.realpathSync(top.stdout.trim()), path.join(fs.realpathSync(dir), path.basename(file))).split(path.sep).join('/'); } catch { return null; }
  if (rel.startsWith('..')) return '';
  const show = spawnSync('git', ['show', 'HEAD:' + rel], { cwd: top.stdout.trim(), encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 });
  if (show.error) return null;
  return show.status === 0 ? show.stdout : '';
}
/**
 * QA follow-up FU1: the working log must EXTEND the committed one (append-only, as committed pins): a deleted or
 * truncated log would resurrect revoked delegations, so it fails closed.
 * @returns {{ revocations: object[]|null, problem: string|null }}
 */
function readDelegationRevocations(aiDir) {
  let text;
  try { text = fs.readFileSync(revocationsFile(aiDir), 'utf8'); } catch (e) { if (e.code !== 'ENOENT') return { revocations: null, problem: 'the delegation revocation log ' + revocationsFile(aiDir) + ' is unreadable (' + e.code + '); refusing every delegation' }; text = ''; }
  const committed = committedRevocations(aiDir);
  if (committed === null) return { revocations: null, problem: 'cannot read the committed delegation revocation log; refusing every delegation' };
  if (!text.startsWith(committed)) return { revocations: null, problem: 'the delegation revocation log ' + revocationsFile(aiDir) + ' does not extend the committed one (deleted or rewritten: revocations are append-only); refusing every delegation until it is restored' };
  return parseDelegationRevocations(text);
}
function parseDelegationRevocations(text) {
  const out = [];
  const lines = String(text).split('\n');
  for (let i = 0; i < lines.length; i++) {
    if (!lines[i].trim()) continue;
    let r; try { r = JSON.parse(lines[i]); } catch { r = null; }
    // QA N1: `at` is an ISO-8601 UTC string in a plausible range; exactly one of all:true or a 32-hex nonce.
    const atOk = r && typeof r.at === 'string' && /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d{1,3})?Z$/.test(r.at) && Date.parse(r.at) >= Date.parse('2026-01-01T00:00:00Z') && Date.parse(r.at) <= Date.now() + 24 * 3600 * 1000;
    const target = r && ((r.all === true && r.nonce === undefined) || (r.all === undefined && /^[0-9a-f]{32}$/.test(r.nonce || '')));
    if (!r || typeof r !== 'object' || Array.isArray(r) || !atOk || !target) return { revocations: null, problem: 'line ' + (i + 1) + ' of the delegation revocation log is malformed; refusing every delegation until it is repaired' };
    out.push(r);
  }
  return { revocations: out, problem: null };
}
/** The revocation that revokes this delegation payload, or null. */
function delegationRevocationOf(revocations, payload) {
  if (!payload) return null;
  for (const r of revocations || []) {
    if (r.nonce && r.nonce === payload.nonce) return r;
    // As QA774-F8: a delegation issued up to CLOCK_SKEW_MS ahead of the revoking clock is covered by --all too.
    if (r.all === true && Date.parse(payload.issuedAt) < Date.parse(r.at) + CLOCK_SKEW_MS) return r;
  }
  return null;
}

/** Glob → RegExp, the same rules as _lifecycle.cjs globRe (** crosses directories; case-insensitive). */
function globRe(g) {
  let re = '';
  for (let i = 0; i < g.length; i++) {
    const ch = g[i];
    if (ch === '*' && g[i + 1] === '*') { if (g[i + 2] === '/') { re += '(?:.*/)?'; i += 2; } else { re += '.*'; i += 1; } }
    else if (ch === '*') re += '[^/]*';
    else if (ch === '?') re += '[^/]';
    else re += ch.replace(/[.+^${}()|[\]\\]/g, '\\$&');
  }
  return new RegExp('^' + re + '$', 'is');
}
/**
 * WO-0777 (QA F2): a deny entry is a glob string, or { glob, except: [globs], why? }: the glob minus its own exceptions
 * (an exception never reaches past its entry: the floor, the '*' entry and every other entry still apply to the path).
 * Any other shape is malformed and matches EVERY path (fail closed).
 */
function denyEntryMatches(entry, f) {
  if (typeof entry === 'string') return globRe(entry).test(f);
  if (!entry || typeof entry !== 'object' || Array.isArray(entry) || typeof entry.glob !== 'string' || !Array.isArray(entry.except || []) ||
    !(entry.except || []).every((e) => typeof e === 'string')) return true;
  return globRe(entry.glob).test(f) && !(entry.except || []).some((e) => globRe(e).test(f));
}
const denyEntryLabel = (entry) => (entry && typeof entry === 'object' && typeof entry.why === 'string' ? ' (' + entry.why + ')' : '');
/** The deny entries of each class for a project: the floor, the config's "*" entry and the project's entry (union only). */
function denyGlobs(configs, project) {
  const out = {};
  for (const c of DENY_CLASSES) {
    const set = new Map((DENY_FLOOR[c] || []).map((g) => [JSON.stringify(g), g]));
    for (const cfg of configs) {
      const projects = (cfg && cfg.projects) || {};
      for (const key of ['*', project]) for (const g of ((projects[key] || {})[c] || [])) if (g !== null && g !== undefined) set.set(JSON.stringify(g), g);
    }
    out[c] = [...set.values()];
  }
  return out;
}
/**
 * WO-0804 QA F2: data migrations and backfills are destructive-capable, so the standing delegation never covers them.
 * The "migrations" class of the scope config (the "*" entry and the project's) plus this floor, which an edited config
 * cannot drop. Each hit: "<path> is in the destructive class migrations (data migration/backfill)".
 */
const DESTRUCTIVE_FLOOR = ['**/migrations/**', '**/*migrat*', '**/*migrat*/**', '**/*backfill*', '**/*backfill*/**'];
function destructiveProblems(changed, configs, project) {
  const set = new Map(DESTRUCTIVE_FLOOR.map((g) => [JSON.stringify(g), g]));
  for (const g of denyGlobs(configs || [], project).migrations || []) set.set(JSON.stringify(g), g);
  const globs = [...set.values()];
  const out = [];
  for (const f of changed) {
    const hit = globs.find((g) => denyEntryMatches(g, f));
    if (hit !== undefined) out.push(f + ' is in the destructive class migrations (data migration/backfill)' + denyEntryLabel(hit));
  }
  return out;
}
/**
 * WO-0804: does a scope config carry the shared ("*") deny lists a conditional approval is bounded by? They now serve
 * CONDITIONAL approvals only (the standing delegation no longer reads them); without them a conditional approval is
 * refused, never widened to the floor.
 */
function hasDenyLists(configs) {
  return (configs || []).some((cfg) => {
    const all = cfg && cfg.projects && cfg.projects['*'];
    return !!all && typeof all === 'object' && DENY_CLASSES.some((c) => Array.isArray(all[c]) && all[c].length > 0);
  });
}
/**
 * WO-0774: the path rules of a conditional approval for the paths changed baseSha..release.
 * @returns {string[]} problems (each names the path, the rule and that a renewed approval is needed)
 */
function scopeProblems(payload, changed, globsByClass) {
  const out = [];
  const allow = payload.scope && payload.scope.allowPaths ? payload.scope.allowPaths.map(globRe) : null;
  for (const f of changed) {
    if (allow && !allow.some((r) => r.test(f))) out.push(f + ' is outside the approved allowPaths');
    for (const c of DENY_CLASSES) {
      const hit = (globsByClass[c] || []).find((g) => denyEntryMatches(g, f));
      if (hit !== undefined) { out.push(f + ' is in the denied class ' + c + denyEntryLabel(hit)); break; }
    }
  }
  return out;
}

/** WO-0774: the owner-revocation event that revokes this approval payload, or null. */
function revocationOf(events, payload) {
  if (!payload) return null;
  for (const e of events || []) {
    if (!e || e.type !== 'owner-revocation') continue;
    const d = e.data || {};
    if (d.nonce && d.nonce === payload.nonce) return e;
    // QA774-F8: a token may be issued up to CLOCK_SKEW_MS ahead of the verifier's clock; a work-order revocation covers it too.
    if (!d.nonce && d.workOrder === payload.workOrder && Date.parse(payload.issuedAt) < Date.parse(e.at) + CLOCK_SKEW_MS) return e;
  }
  return null;
}

function howTo(kind, wo, sha) {
  if (kind === DELEGATE) return 'The Owner signs a standing release delegation once, in their own terminal at the workspace root: `.ai/bin/owner-approve delegate --projects forged-all --days 90` (one passphrase prompt); ' +
    'the session records it: `.ai/bin/workorder event ' + (wo || 'WO-NNNN') + ' --type owner-decision --approval-token .ai/owner-delegation/delegations/<nonce>.token --session <id>`';
  const approve = kind === 'AUTHORIZE_CERTIFICATION_RECOVERY'
    ? '.ai/bin/owner-approve recovery --work-order ' + (wo || 'WO-NNNN')
    : '.ai/bin/owner-approve production --work-order ' + (wo || 'WO-NNNN') + ' --sha ' + (sha || '<40-hex sha>');
  return 'The Owner runs, in their own terminal at the workspace root: `' + approve + '` (one passphrase prompt; first time only: `.ai/bin/owner-approve setup`)' +
    ' — or, once the touch key is pinned, the session runs `.ai/bin/owner-approve request ' + (kind === 'AUTHORIZE_CERTIFICATION_RECOVERY' ? 'recovery --work-order ' + (wo || 'WO-NNNN') : 'production --work-order ' + (wo || 'WO-NNNN') + ' --sha ' + (sha || '<40-hex sha>')) + '` and the Owner touches the sensor; ' +
    'the session then records it: `.ai/bin/workorder event ' + (wo || 'WO-NNNN') + ' --type owner-decision --approval-token <token or token file> --session <id>`';
}

/**
 * The authorization test every protected consumer runs on an owner-decision event.
 * @returns {{ why: string|null, payload: object|null, keyId: string|null }}
 */
function ownerAuthorizationDetail(event, expect, opts = {}) {
  const now = opts.now || new Date();
  const tok = event && event.data && event.data.approvalToken;
  let keyText = opts.trustedKeyText;
  let p256Text = opts.trustedP256KeyText;
  const fail = (why) => ({ why, payload: null, keyId: null });
  if (keyText === undefined) {
    const pin = pinStatus();
    if (pin.problem && tok) return fail('owner-decision ' + event.seq + ' cannot be verified: ' + pin.problem + '. ' + howTo(expect.kind, expect.workOrder, expect.sha));
    keyText = pin.text;
  }
  if (p256Text === undefined && tok && decodeToken(tok).version === 2) {
    const pin = p256PinStatus();
    if (pin.problem) return fail('owner-decision ' + event.seq + ' cannot be verified: ' + pin.problem + '. ' + howTo(expect.kind, expect.workOrder, expect.sha));
    p256Text = pin.text;
  }
  if (!tok) return fail('owner-decision ' + (event && event.seq) + ' carries no Owner approval signature: an owner-decision written by a session is a record, not authorization. ' + howTo(expect.kind, expect.workOrder, expect.sha));
  const v = verifyToken(tok, { trustedKeyText: keyText, trustedP256KeyText: p256Text, expect, now });
  if (!v.ok) return fail('owner-decision ' + event.seq + ' does not authorize this: ' + v.problems.join('; ') + '. ' + howTo(expect.kind, expect.workOrder, expect.sha));
  // The readable fields of the event must say what the signature says.
  for (const f of ['sha', 'baseSha', 'project', 'environment']) if (v.payload[f] !== undefined && event.data[f] !== v.payload[f]) return fail('owner-decision ' + event.seq + ' records ' + f + ' ' + event.data[f] + ' but its signed approval says ' + v.payload[f]);
  if (event.data.decision !== v.payload.kind) return fail('owner-decision ' + event.seq + ' records ' + event.data.decision + ' but its signed approval is ' + v.payload.kind);
  return { why: null, payload: v.payload, keyId: v.keyId };
}
function ownerAuthorization(event, expect, opts = {}) { return ownerAuthorizationDetail(event, expect, opts).why; }
const nonceOf = (event) => { const d = decodeToken(event && event.data && event.data.approvalToken); return d.error ? null : d.payload.nonce || null; };

// ---- private key at rest: scrypt + AES-256-GCM under the Owner's passphrase ----
const SCRYPT = { N: 1 << 17, r: 8, p: 1, maxmem: 512 * 1024 * 1024 };
function encryptPrivateKey(privateKey, passphrase) {
  const salt = crypto.randomBytes(16); const iv = crypto.randomBytes(12);
  const k = crypto.scryptSync(String(passphrase), salt, 32, SCRYPT);
  const c = crypto.createCipheriv('aes-256-gcm', k, iv);
  const der = privateKey.export({ type: 'pkcs8', format: 'der' });
  const ct = Buffer.concat([c.update(der), c.final()]);
  return JSON.stringify({ v: 1, kdf: 'scrypt', N: SCRYPT.N, r: SCRYPT.r, p: SCRYPT.p, salt: b64u(salt), iv: b64u(iv), tag: b64u(c.getAuthTag()), ct: b64u(ct) }) + '\n';
}
function decryptPrivateKey(text, passphrase) {
  const j = JSON.parse(text);
  const k = crypto.scryptSync(String(passphrase), unb64u(j.salt), 32, { N: j.N, r: j.r, p: j.p, maxmem: SCRYPT.maxmem });
  const d = crypto.createDecipheriv('aes-256-gcm', k, unb64u(j.iv));
  d.setAuthTag(unb64u(j.tag));
  let der;
  try { der = Buffer.concat([d.update(unb64u(j.ct)), d.final()]); } catch { throw new Error('wrong passphrase (or the key file is damaged)'); }
  return crypto.createPrivateKey({ key: der, format: 'der', type: 'pkcs8' });
}

module.exports = { DELEGATE, MAX_DELEGATION_DAYS, MAX_DELEGATION_MS, buildDelegation, delegationShapeProblems, scopeSha256Of, delegationDir, revocationsFile,
  readDelegationRevocations, parseDelegationRevocations, delegationRevocationOf, CLOCK_SKEW_MS, lowS, isLowS, PREFIX, CONTEXT, PREFIX2, CONTEXT2, KINDS, DENY_CLASSES, CONDITIONS, MAX_RELEASES, DENY_FLOOR, MAX_LIFETIME_MS,
  PINNED_KEY_FILE, PINNED_P256_KEY_FILE, SCOPE_FILE, publicKeyOf, p256KeyOf, keyIdOf, buildPayload, signToken, signToken2, foa2Body,
  foa2Token, decodeToken, verifyToken, trustedKeyText, trustedP256KeyText, pinStatus, p256PinStatus, scopeConfigStatus, globRe,
  denyGlobs, denyEntryMatches, hasDenyLists, DESTRUCTIVE_FLOOR, destructiveProblems, scopeProblems, revocationOf, ownerAuthorization, ownerAuthorizationDetail, nonceOf, howTo, encryptPrivateKey,
  decryptPrivateKey };
