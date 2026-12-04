'use strict';
// Owner approval tokens (WO-0737). An Owner approval that a protected action accepts is a token signed with the
// Owner's ed25519 key. The private key exists only encrypted under a passphrase the Owner types into their own
// terminal (`.ai/bin/owner-approve`); verifiers need only the pinned public key. An owner-decision event an agent
// writes without a valid token is a record, never authorization. Limits: forged/docs/engineering-engine/
// owner-approval-authenticity.md.
//
// Token:  foa1.<base64url(payload JSON)>.<base64url(ed25519 signature)>
// Signed: the ASCII bytes "forged-owner-approval/v1." + <base64url(payload JSON)>  (no canonicalisation needed)
// Payload: { v: 1, kind, workOrder, sha?, project?, environment?, quote?, issuedAt, expiresAt, nonce, keyId }
//
// Pure functions except trustedKeyText()/readKeyFile(). forged/scripts/deploy/owner-approval.mjs verifies the same
// format independently (the forged repository does not load workspace code); keep the two in step.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');

const PREFIX = 'foa1';
const CONTEXT = 'forged-owner-approval/v1.';
const MAX_LIFETIME_MS = 7 * 24 * 3600 * 1000;
const CLOCK_SKEW_MS = 5 * 60 * 1000;
const KINDS = {
  APPROVE_PRODUCTION: ['sha', 'project', 'environment'],
  AUTHORIZE_CERTIFICATION_RECOVERY: [],
};
const PINNED_KEY_FILE = path.join(__dirname, 'owner-approve.pub');

const b64u = (buf) => Buffer.from(buf).toString('base64url');
const unb64u = (s) => Buffer.from(String(s), 'base64url');

function publicKeyOf(text) {
  try { const k = crypto.createPublicKey(String(text)); return k.asymmetricKeyType === 'ed25519' ? k : null; } catch { return null; }
}
/** First 16 hex of sha256(SPKI DER): printed by setup, approve, check and every verifier. */
function keyIdOf(key) {
  const k = typeof key === 'string' ? publicKeyOf(key) : key;
  return k ? crypto.createHash('sha256').update(k.export({ type: 'spki', format: 'der' })).digest('hex').slice(0, 16) : null;
}

function buildPayload({ kind, workOrder, sha, project, environment, quote, hours = 24, now = new Date(), nonce, keyId }) {
  if (!KINDS[kind]) throw new Error('kind must be one of ' + Object.keys(KINDS).join(', '));
  if (!/^WO-\d{4,}$/.test(workOrder || '')) throw new Error('--work-order must look like WO-NNNN');
  const h = Number(hours);
  if (!(h > 0) || h * 3600 * 1000 > MAX_LIFETIME_MS) throw new Error('--hours must be > 0 and at most ' + MAX_LIFETIME_MS / 3600000);
  const p = { v: 1, kind, workOrder };
  if (kind === 'APPROVE_PRODUCTION') {
    if (!/^[0-9a-f]{40}$/.test(sha || '')) throw new Error('--sha must be the full 40-hex commit');
    if (!project || !environment) throw new Error('production approvals name a project and an environment');
    Object.assign(p, { sha, project, environment });
  }
  if (quote) p.quote = String(quote);
  p.issuedAt = now.toISOString();
  p.expiresAt = new Date(now.getTime() + h * 3600 * 1000).toISOString();
  p.nonce = nonce || crypto.randomBytes(16).toString('hex');
  if (keyId) p.keyId = keyId;
  return p;
}

/** Sign with a private KeyObject (the Owner's, decrypted for this one call; or a test key). */
function signToken(payload, privateKey) {
  const body = b64u(JSON.stringify(payload));
  const sig = crypto.sign(null, Buffer.from(CONTEXT + body), privateKey);
  return PREFIX + '.' + body + '.' + b64u(sig);
}

function decodeToken(token) {
  const parts = String(token || '').trim().split('.');
  if (parts.length !== 3 || parts[0] !== PREFIX) return { error: 'not an Owner approval token (expected foa1.<payload>.<signature>)' };
  let payload;
  try { payload = JSON.parse(unb64u(parts[1]).toString('utf8')); } catch { return { error: 'the token payload is unreadable' }; }
  if (!payload || typeof payload !== 'object') return { error: 'the token payload is unreadable' };
  return { payload, body: parts[1], sig: unb64u(parts[2]) };
}

/**
 * Verify a token and bind it to the exact action.
 * expect: { kind, workOrder, sha?, project?, environment? }   trustedKeyText: PEM of the pinned public key
 * @returns {{ ok: boolean, problems: string[], payload: object|null }}
 */
function verifyToken(token, { trustedKeyText, expect = {}, now = new Date() }) {
  const problems = [];
  const key = publicKeyOf(trustedKeyText);
  if (!key) return { ok: false, problems: ['no trusted Owner approval key is pinned (' + (trustedKeyText ? 'the pinned key is not an ed25519 public key' : 'missing') + ')'], payload: null };
  const d = decodeToken(token);
  if (d.error) return { ok: false, problems: [d.error], payload: null };
  let good = false;
  try { good = crypto.verify(null, Buffer.from(CONTEXT + d.body), key, d.sig); } catch { good = false; }
  if (!good) return { ok: false, problems: ['the approval signature does not verify under the pinned Owner key ' + keyIdOf(key) + ' (forged, altered, or signed by another key)'], payload: d.payload };
  const p = d.payload;
  if (p.v !== 1) problems.push('unknown token version ' + p.v);
  if (expect.kind && p.kind !== expect.kind) problems.push('the approval is for ' + p.kind + ', not ' + expect.kind);
  if (expect.workOrder && p.workOrder !== expect.workOrder) problems.push('the approval is for ' + p.workOrder + ', not ' + expect.workOrder);
  for (const f of KINDS[expect.kind || p.kind] || []) if (expect[f] !== undefined && p[f] !== expect[f]) problems.push('the approval is for ' + f + ' ' + (p[f] || '(none)') + ', not ' + expect[f]);
  const iss = Date.parse(p.issuedAt); const exp = Date.parse(p.expiresAt);
  if (Number.isNaN(iss) || Number.isNaN(exp)) problems.push('the approval has no readable issuedAt/expiresAt');
  else {
    if (iss > now.getTime() + CLOCK_SKEW_MS) problems.push('the approval is issued in the future (' + p.issuedAt + ')');
    if (exp - iss > MAX_LIFETIME_MS) problems.push('the approval lifetime exceeds ' + MAX_LIFETIME_MS / 3600000 + ' hours');
    if (exp <= now.getTime()) problems.push('the approval expired at ' + p.expiresAt);
  }
  if (!/^[0-9a-f]{32}$/.test(p.nonce || '')) problems.push('the approval has no nonce');
  return { ok: problems.length === 0, problems, payload: p };
}

/**
 * The pinned public key next to this file, AS COMMITTED at the HEAD of the repository that holds it (QA737-F2):
 * an uncommitted pin, or a working-tree pin that differs from the committed one, is not trusted. A key passed in
 * from the environment is never trusted.
 * @returns {{ text: string|null, problem: string|null }}
 */
function pinStatus() {
  const { execFileSync } = require('child_process');
  const git = (args, cwd) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'ignore'] });
  let wt = null;
  try { wt = fs.readFileSync(PINNED_KEY_FILE, 'utf8'); } catch { wt = null; }
  let top;
  try { top = fs.realpathSync(git(['rev-parse', '--show-toplevel'], __dirname).trim()); } catch { return { text: null, problem: 'no trusted Owner approval key is pinned (' + PINNED_KEY_FILE + ' is not in a git repository; the pin must be committed)' }; }
  const rel = path.relative(top, path.join(fs.realpathSync(__dirname), path.basename(PINNED_KEY_FILE))).split(path.sep).join('/');
  let committed = null;
  try { committed = git(['show', 'HEAD:' + rel], top); } catch { committed = null; }
  if (!committed) return { text: null, problem: 'no trusted Owner approval key is pinned (' + rel + (wt ? ' exists but is not committed; an uncommitted pin is not trusted — the CTO commits it through a work order' : ' is missing') + ')' };
  if (wt !== committed) return { text: null, problem: 'the Owner key pin ' + rel + ' in the working tree differs from the committed one; an uncommitted pin change is not trusted' };
  return { text: committed, problem: null };
}
function trustedKeyText() { return pinStatus().text; }

function howTo(kind, wo, sha) {
  const approve = kind === 'AUTHORIZE_CERTIFICATION_RECOVERY'
    ? '.ai/bin/owner-approve recovery --work-order ' + (wo || 'WO-NNNN')
    : '.ai/bin/owner-approve production --work-order ' + (wo || 'WO-NNNN') + ' --sha ' + (sha || '<40-hex sha>');
  return 'The Owner runs, in their own terminal at the workspace root: `' + approve + '` (one passphrase prompt; first time only: `.ai/bin/owner-approve setup`); ' +
    'the session then records it: `.ai/bin/workorder event ' + (wo || 'WO-NNNN') + ' --type owner-decision --approval-token <token or token file> --session <id>`';
}

/**
 * The authorization test every protected consumer runs on an owner-decision event.
 * @returns {string|null} why it does not authorize, or null
 */
function ownerAuthorization(event, expect, opts = {}) {
  const now = opts.now || new Date();
  let keyText = opts.trustedKeyText;
  if (keyText === undefined) {
    const pin = pinStatus();
    if (pin.problem && event && event.data && event.data.approvalToken) return 'owner-decision ' + event.seq + ' cannot be verified: ' + pin.problem + '. ' + howTo(expect.kind, expect.workOrder, expect.sha);
    keyText = pin.text;
  }
  const tok = event && event.data && event.data.approvalToken;
  if (!tok) return 'owner-decision ' + (event && event.seq) + ' carries no Owner approval signature: an owner-decision written by a session is a record, not authorization. ' + howTo(expect.kind, expect.workOrder, expect.sha);
  const v = verifyToken(tok, { trustedKeyText: keyText, expect, now });
  if (!v.ok) return 'owner-decision ' + event.seq + ' does not authorize this: ' + v.problems.join('; ') + '. ' + howTo(expect.kind, expect.workOrder, expect.sha);
  // The readable fields of the event must say what the signature says.
  for (const f of ['sha', 'project', 'environment']) if (v.payload[f] !== undefined && event.data[f] !== v.payload[f]) return 'owner-decision ' + event.seq + ' records ' + f + ' ' + event.data[f] + ' but its signed approval says ' + v.payload[f];
  if (event.data.decision !== v.payload.kind) return 'owner-decision ' + event.seq + ' records ' + event.data.decision + ' but its signed approval is ' + v.payload.kind;
  return null;
}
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

module.exports = { PREFIX, CONTEXT, KINDS, MAX_LIFETIME_MS, PINNED_KEY_FILE, publicKeyOf, keyIdOf, buildPayload, signToken, decodeToken,
  verifyToken, trustedKeyText, pinStatus, ownerAuthorization, nonceOf, howTo, encryptPrivateKey, decryptPrivateKey };
