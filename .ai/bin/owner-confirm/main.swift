// owner-confirm — the Owner's one-touch approval signer (WO-0774).
//
// Built on demand by `.ai/bin/owner-approve setup-touch` into the Owner's config directory (never committed as a
// binary). It holds no key itself: the key is a Secure Enclave P-256 key whose private half never leaves the Secure
// Enclave, created with access control [.privateKeyUsage, .biometryCurrentSet] — every signature needs a Touch ID
// match by a CURRENTLY enrolled finger, with no device-password fallback, and the key is invalidated if the enrolled
// fingers change. The opaque blob stored on disk (touch-key.blob) is useless on another machine.
//
// What the Owner sees is what is signed: `sign` decodes the payload it is asked to sign, refuses anything it cannot
// describe exactly, and builds the Touch ID sheet's reason text FROM THAT PAYLOAD (work order, kind, project,
// environment, commit or conditional scope, expiry). The caller cannot supply the text.
//
//   owner-confirm create  --dir <dir>               create the Secure Enclave key (no touch needed); prints the public PEM
//   owner-confirm pubkey  --dir <dir>               prints the public PEM of the stored key (no touch)
//   owner-confirm sign    --dir <dir> --body <b64>  Touch ID sheet with the reason built from the payload; prints the
//                                                   base64url raw (r||s) ECDSA P-256 SHA-256 signature
//   owner-confirm reason  --body <b64>              prints the reason text the sheet would show (no key, no touch)
//   owner-confirm --selftest                        SOFTWARE key only (no Secure Enclave, no biometrics): signs a fixed
//                                                   payload and prints {pub, token, reason} so the JS verifiers can prove
//                                                   the format matches
//
// Signed bytes: ASCII "forged-owner-approval/v2." + <base64url(payload JSON)>; token = "foa2." + body + "." + b64url(sig).
// Exit: 0 ok · 1 refused/failed/cancelled · 2 usage.

import CryptoKit
import Foundation
import LocalAuthentication
import Security

let CONTEXT = "forged-owner-approval/v2."
let BLOB = "touch-key.blob"

struct Refusal: Error { let message: String }

func b64url(_ d: Data) -> String {
  d.base64EncodedString().replacingOccurrences(of: "+", with: "-").replacingOccurrences(of: "/", with: "_").replacingOccurrences(of: "=", with: "")
}
func unb64url(_ s: String) -> Data? {
  guard s.range(of: "^[A-Za-z0-9_-]+$", options: .regularExpression) != nil else { return nil }
  var t = s.replacingOccurrences(of: "-", with: "+").replacingOccurrences(of: "_", with: "/")
  while t.count % 4 != 0 { t += "=" }
  return Data(base64Encoded: t)
}
func matches(_ s: String, _ re: String) -> Bool { s.range(of: re, options: .regularExpression) != nil }
func keyId(_ pub: P256.Signing.PublicKey) -> String {
  SHA256.hash(data: pub.derRepresentation).map { String(format: "%02x", $0) }.joined().prefix(16).description
}

let DENY_CLASSES: Set<String> = ["security", "financial", "rules", "migrations", "deploy-tooling"]

/// The reason the Touch ID sheet shows, built only from validated payload fields. Anything that could make the text
/// say something other than what is signed (free text, control characters, unknown kinds or fields) is refused.
func describe(body: String) throws -> String {
  guard let raw = unb64url(body), let obj = (try? JSONSerialization.jsonObject(with: raw)) as? [String: Any] else {
    throw Refusal(message: "the payload is not base64url JSON")
  }
  func str(_ k: String, _ re: String) throws -> String {
    guard let v = obj[k] as? String, matches(v, re) else { throw Refusal(message: "payload field \(k) is missing or malformed") }
    return v
  }
  guard (obj["v"] as? NSNumber)?.intValue == 2 else { throw Refusal(message: "payload version must be 2") }
  let kind = try str("kind", "^[A-Z_]+$")
  let wo = try str("workOrder", "^WO-[0-9]{4,}$")
  _ = try str("issuedAt", "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{3})?Z$")
  let exp = try str("expiresAt", "^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]{3})?Z$")
  _ = try str("nonce", "^[0-9a-f]{32}$")
  let until = String(exp.prefix(16)).replacingOccurrences(of: "T", with: " ") + " UTC"
  let common: Set<String> = ["v", "kind", "workOrder", "issuedAt", "expiresAt", "nonce", "keyId", "quote"]
  func onlyFields(_ extra: Set<String>) throws {
    for k in obj.keys where !common.contains(k) && !extra.contains(k) { throw Refusal(message: "unexpected payload field \(k)") }
    if obj["keyId"] != nil { _ = try str("keyId", "^[0-9a-f]{16}$") }
    // The Owner's quoted words are signed but never shown: free text could make the sheet misleading.
    if obj["quote"] != nil, !(obj["quote"] is String) { throw Refusal(message: "quote must be text") }
  }
  let proj = "^[a-z0-9][a-z0-9-]{0,62}$"
  switch kind {
  case "APPROVE_PRODUCTION":
    try onlyFields(["sha", "project", "environment"])
    let sha = try str("sha", "^[0-9a-f]{40}$")
    let p = try str("project", proj), e = try str("environment", proj)
    return "approve releasing commit \(sha.prefix(12)) of \(wo) to \(p) / \(e). Valid until \(until)."
  case "APPROVE_PRODUCTION_CONDITIONAL":
    try onlyFields(["baseSha", "project", "environment", "scope", "conditions", "maxReleases"])
    let base = try str("baseSha", "^[0-9a-f]{40}$")
    let p = try str("project", proj), e = try str("environment", proj)
    guard let n = (obj["maxReleases"] as? NSNumber)?.intValue, (1...10).contains(n) else { throw Refusal(message: "maxReleases must be 1..10") }
    guard let conds = obj["conditions"] as? [String], Set(conds) == ["staging-certified", "independent-qa-pass"] else { throw Refusal(message: "conditions must be exactly staging-certified and independent-qa-pass") }
    guard let scope = obj["scope"] as? [String: Any] else { throw Refusal(message: "scope is missing") }
    for k in scope.keys where k != "allowPaths" && k != "denyClasses" { throw Refusal(message: "unexpected scope field \(k)") }
    guard let deny = scope["denyClasses"] as? [String], DENY_CLASSES.isSubset(of: Set(deny)), Set(deny).isSubset(of: DENY_CLASSES) else {
      throw Refusal(message: "scope.denyClasses must name every class: \(DENY_CLASSES.sorted().joined(separator: ", "))")
    }
    var paths = "any path outside the denied classes"
    if scope["allowPaths"] != nil {
      guard let allow = scope["allowPaths"] as? [String], !allow.isEmpty, allow.count <= 20, allow.allSatisfy({ matches($0, "^[A-Za-z0-9._*?/\\[\\]-]{1,120}$") }) else {
        throw Refusal(message: "scope.allowPaths must be 1..20 plain globs")
      }
      paths = "only " + allow.joined(separator: ", ")
    }
    return "CONDITIONALLY approve production for \(wo) (\(p) / \(e)): up to \(n) release(s) of commits descending from \(base.prefix(12)), " +
      "each only after hosted staging AND independent QA pass for that exact commit; changes limited to \(paths); " +
      "never security, financial, rules, migrations or deploy tooling. Valid until \(until)."
  case "AUTHORIZE_CERTIFICATION_RECOVERY":
    try onlyFields([])
    return "authorize certification recovery (re-plan) of \(wo). Valid until \(until)."
  case "TOUCH_SETUP_CHECK":
    try onlyFields([])
    return "confirm your Forged Owner approval key works. This test signature authorizes nothing."
  default:
    throw Refusal(message: "unknown approval kind \(kind)")
  }
}

func arg(_ name: String) -> String? {
  let a = CommandLine.arguments
  guard let i = a.firstIndex(of: "--" + name), i + 1 < a.count else { return nil }
  return a[i + 1]
}
func need(_ name: String) throws -> String {
  guard let v = arg(name), !v.isEmpty else { throw Refusal(message: "--\(name) is required") }
  return v
}
func blobURL() throws -> URL { URL(fileURLWithPath: try need("dir")).appendingPathComponent(BLOB) }
func loadKey(_ ctx: LAContext? = nil) throws -> SecureEnclave.P256.Signing.PrivateKey {
  let data = try Data(contentsOf: try blobURL())
  return try SecureEnclave.P256.Signing.PrivateKey(dataRepresentation: data, authenticationContext: ctx)
}

func selftest() throws {
  let sk = P256.Signing.PrivateKey() // software, in memory, discarded: never the Owner's key
  let kid = keyId(sk.publicKey)
  let payload = "{\"v\":2,\"kind\":\"APPROVE_PRODUCTION\",\"workOrder\":\"WO-0774\",\"sha\":\"4ad79b8c0ffee00000000000000000000000abcd\"," +
    "\"project\":\"forged-sports\",\"environment\":\"production\",\"issuedAt\":\"2026-12-09T00:00:00.000Z\"," +
    "\"expiresAt\":\"2026-12-10T00:00:00.000Z\",\"nonce\":\"0123456789abcdef0123456789abcdef\",\"keyId\":\"\(kid)\"}"
  let body = b64url(Data(payload.utf8))
  let reason = try describe(body: body)
  let sig = try sk.signature(for: Data((CONTEXT + body).utf8))
  guard sk.publicKey.isValidSignature(sig, for: Data((CONTEXT + body).utf8)) else { throw Refusal(message: "self-verification failed") }
  // The sheet text must refuse what it cannot describe exactly.
  let bad = [
    payload.replacingOccurrences(of: "WO-0774", with: "WO-0774 or anything"),
    payload.replacingOccurrences(of: "\"v\":2", with: "\"v\":1"),
    payload.replacingOccurrences(of: "\"keyId\"", with: "\"note\":\"x\",\"keyId\""),
    payload.replacingOccurrences(of: "APPROVE_PRODUCTION", with: "DEPLOY_EVERYTHING"),
  ]
  for b in bad { if (try? describe(body: b64url(Data(b.utf8)))) != nil { throw Refusal(message: "selftest: an undescribable payload was accepted") } }
  let out: [String: String] = ["pub": sk.publicKey.pemRepresentation, "token": "foa2.\(body).\(b64url(sig.rawRepresentation))", "reason": reason, "keyId": kid]
  let json = try JSONSerialization.data(withJSONObject: out, options: [.sortedKeys])
  print(String(decoding: json, as: UTF8.self))
}

func main() -> Int32 {
  let a = CommandLine.arguments
  do {
    if a.contains("--selftest") { try selftest(); return 0 }
    guard a.count >= 2 else { throw Refusal(message: "usage: owner-confirm create|pubkey|sign|reason|--selftest") }
    switch a[1] {
    case "create":
      guard SecureEnclave.isAvailable else { throw Refusal(message: "this Mac has no Secure Enclave") }
      let url = try blobURL()
      if FileManager.default.fileExists(atPath: url.path) { throw Refusal(message: "\(url.path) already exists; refusing to replace a key") }
      var err: Unmanaged<CFError>?
      guard let access = SecAccessControlCreateWithFlags(kCFAllocatorDefault, kSecAttrAccessibleWhenUnlockedThisDeviceOnly,
        [.privateKeyUsage, .biometryCurrentSet], &err) else { throw Refusal(message: "cannot create the access control: \(String(describing: err))") }
      let key = try SecureEnclave.P256.Signing.PrivateKey(accessControl: access)
      guard FileManager.default.createFile(atPath: url.path, contents: key.dataRepresentation, attributes: [.posixPermissions: 0o600]) else {
        throw Refusal(message: "cannot write \(url.path)")
      }
      print(key.publicKey.pemRepresentation)
    case "pubkey":
      print(try loadKey().publicKey.pemRepresentation)
    case "reason":
      print(try describe(body: try need("body")))
    case "sign":
      let body = try need("body")
      let reason = try describe(body: body)
      let ctx = LAContext()
      ctx.localizedReason = reason
      ctx.localizedFallbackTitle = "" // no password button: Touch ID only
      FileHandle.standardError.write(Data(("Touch ID requested: " + reason + "\n").utf8))
      let key = try loadKey(ctx)
      let sig = try key.signature(for: Data((CONTEXT + body).utf8))
      print(b64url(sig.rawRepresentation))
    default:
      throw Refusal(message: "unknown command \(a[1])")
    }
    return 0
  } catch let r as Refusal {
    FileHandle.standardError.write(Data(("owner-confirm: " + r.message + "\n").utf8))
    return a.count < 2 ? 2 : 1
  } catch {
    FileHandle.standardError.write(Data(("owner-confirm: " + error.localizedDescription + "\n").utf8))
    return 1
  }
}
exit(main())
