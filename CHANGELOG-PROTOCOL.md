# Wire Protocol — Changelog

This file tracks **wire-protocol** changes, separate from the per-package
CHANGELOGs in each `packages/*/CHANGELOG.md`. The wire version is the
`PROTOCOL_VERSION` constant in `@glyphp/types` — clients and servers must
agree on it at the handshake.

## 1.0 — 2026-12-30 update: confirmations belong to one caller; clients remember key registries

Wire protocol stays `1.0`. Card ids, hashes and signatures are unchanged.

- **Confirmation tokens are bound to the caller and to the input as sent** ([`spec/protocol.md` §6](spec/protocol.md#6-the-confirmation-flow)). A token gets `403 INVALID_CONFIRMATION` from another caller, or with an input that is not the same JSON value as the one prepared. Key order does not matter; writing out a default that `prepare` omitted does.
- **Recorded responses are bound the same way.** A server that deduplicates on `callId` must not replay a response to another caller or for a different input as sent.
- **Request bodies must be JSON objects.** Anything else is `400 VALIDATION_FAILED`, as is a `confirmationToken` that is not a string, or a `callId` that is not a string or holds control or invisible characters. The reference server limits `callId` to 256 characters and the body to 512 levels of nesting.
- **Signers and keyless verifiers check the card id** ([§8.2](spec/protocol.md#82-signatures-and-receipts), [RFC-0007 §4.2](spec/rfcs/RFC-0007-keyless-signing.md)). A card whose `id` is not the hash of its content is neither signed nor accepted as attested.
- **Consumers remember key registries** ([RFC-0001 §3.1](spec/rfcs/RFC-0001-key-registry.md#31-successive-registries)). A registry that does not extend the last one accepted from the same server, or a 404 where there was one, is refused. So is one that adds a key signed by a key already revoked. A new `validFrom` on the genesis alone is tolerated. `verifyKeyRegistryUpdate()` (Python `verify_key_registry_update()`, Go `VerifyKeyRegistryUpdate()`) makes the check. It cannot tell that the first registry a client sees is out of date.
- **Adapted tools enforce the signed input schema** (`inputValidation: 'basic'` opts out). Schema validation is time-limited and cannot be disabled by `$async`. The framework integrations no longer expose a tool whose card is unsigned or cannot be verified.
- **Python client.** `get_card()` checks the name, id and signature. `call()` checks the receipt when there is one. `get_key_registry()` verifies the registry and refuses one that goes back on the last it accepted. `Client.production()` also requires an approved pin and a receipt signed by the pinned key, and refuses tools signed by a revoked key. A response that is not JSON raises `GlyphVerificationError`, and `FilePinStore` no longer loses pins or revocations written by two processes at once, also while `approve_card()` runs.
- **Glyph names in paths.** The TypeScript, Python and Go clients encode a name as one path segment and reject an empty name, `.` and `..`, which servers resolve to another endpoint.
- **Conformance suite.** The `secure` and `production` profiles fail on skipped checks, and the receipt, sanitization, auth, manifest and key registry checks are stricter. No wire change.
- **`ttlSeconds` must be a number.** Python accepted `true`; TypeScript and Go already rejected it.
- **SDK releases.** Python `1.5.0` and Go `v1.3.0` are the first releases with these changes.

## 1.0 — 2026-12-29 update: a call can name the card it expects; one genesis per key registry

Wire protocol stays `1.0`. Card ids, hashes and signatures are unchanged.

- **`expectedGlyphId` and `GLYPH_CHANGED`** ([`spec/protocol.md` §4](spec/protocol.md#4-endpoints)). `POST /glyphs/:name/call` accepts the id of the card the caller approved. A server whose current card has another id answers `409 GLYPH_CHANGED` and runs nothing. Servers that predate the field ignore it, so clients still check the receipt.
- **Changed tools are not called** ([`spec/update-governance.md` §6.1](spec/update-governance.md#61-resilient-updates-and-autonomous-promotion)). `resilientUpdates` parks the new card and refuses the call. It used to send it, which ran the unapproved version.
- **Key registries have exactly one genesis** ([RFC-0001 §3](spec/rfcs/RFC-0001-key-registry.md#3-verification)). Every entry must chain back to it, fingerprints are unique, and a revocation applies whatever the evaluation time. A registry that already followed RFC-0001 is unaffected.
- **Error schema.** `glyph-error.schema.json` adds `GLYPH_CHANGED` and three codes servers already returned: `CONFIRMATION_BACKLOG_FULL`, `INSUFFICIENT_SCOPE` and `PAYLOAD_TOO_LARGE`.
- **SDK releases.** Python `1.4.0` is the first Python release with the key registry rules above. `verify_key_registry()` takes an optional `genesis_fingerprint`, and `resolve_key()` takes an optional `at` and can now also return `expired` and `not-yet-valid`. A key past its `validUntil`, reported as `retired` until 1.3.0, is now `expired`. Go `v1.2.0` is the first Go release with the same rules: it adds `VerifyKeyRegistryWithGenesis()` and `ResolveKeyAt()`, and `ResolveKey()` can return the same new statuses.

## 1.0 — 2026-12-21 update: the Go SDK hashes U+2028 and U+2029 as JCS requires

Wire protocol stays `1.0`. The canonical form in [`spec/protocol.md` §8.1](spec/protocol.md#81-canonical-form-jcs-rfc-8785) is unchanged; this brings the Go SDK into line with it.

- **Line separators are written raw.** Go's `encoding/json` always escapes U+2028 and U+2029, so the Go SDK's hash of any value containing one differed from the TypeScript and Python SDKs, and `VerifyGlyph` / `VerifyReceipt` rejected validly signed data. Invalid UTF-8 in a value built in Go is now hashed as a raw U+FFFD for the same reason.
- **SDK releases.** Go `v1.1.0` is the first Go release with the JCS canonical form, `requiredScopes` in the card id and the 2026-12-14 sanitizer; it needs Go 1.26. Python `1.3.0` is the first Python release with that sanitizer; its hashes are the same as in 1.2.0.
- **Vectors.** `spec/canonical/` adds `jcs-line-separators`, `jcs-escaped-backslash` and `jcs-string-escapes`; existing cases are unchanged.

## 1.0 — 2026-12-14 update: every member is hashed; integer-like keys sort as strings; NFKC without the stream-safe limit

Wire protocol stays `1.0`. The canonical form in [`spec/protocol.md` §8.1](spec/protocol.md#81-canonical-form-jcs-rfc-8785) is unchanged (JCS); these fixes bring the TypeScript and Go SDKs into line with it.

- **Members named `__proto__` are hashed.** The TypeScript SDKs (`@glyphp/core`, `@glyphp/verify-browser`) copied objects with `obj[key] = value`, which for a JSON member named `__proto__` sets the prototype and drops the member. A party able to modify a response could add such a member to a signed card or a receipt payload without failing TypeScript verification; Go and Python rejected it. The member is now hashed, diffed and sanitized like any other, and `sanitize()` output no longer inherits from it.
- **Integer-like keys sort as strings.** TypeScript hashes now order `"10"` before `"2"`, as JCS and the Go and Python SDKs do. Ids, signatures and receipt hashes produced by TypeScript change for values holding two or more integer-like keys, or one next to a key that sorts before digits; those values previously failed verification in the other SDKs. `@glyphp/core` and `@glyphp/verify-browser` export `canonicalJson()`.
- **NFKC has no 30-mark limit** ([§8.3](spec/protocol.md#83-inert-data-sanitization)). The Go SDK's normalizer inserted U+034F after 30 consecutive combining marks, which changed the output, made `sanitize()` non-idempotent and made `outputHash` differ from the TypeScript and Python SDKs. Go now produces full NFKC.
- **Vectors.** `spec/canonical/` adds `__proto__`, `Object.prototype`-name, integer-like key and long-combining-run cases; existing cases are unchanged.

## 1.0 — 2026-12-14 update: client gates require a verifying signature and a matching content id

Wire protocol stays `1.0`. Card ids, signatures and message shapes are
unchanged; this tightens consumer-side behavior
([`spec/update-governance.md` §6](spec/update-governance.md#6-the-approval-flow)).

- **No automatic pin without a signature.** `autoApproveReviewChanges`,
  trust-on-first-use and autonomous promotion pin a card only when its
  signature verifies. An unsigned change is refused or parked like any other.
- **A fetched card must hash to its id.** Before the `call()` gates judge a
  fetched card, its content id is recomputed, signed or not; a card that claims
  the pinned id over other content is rejected and is never `unchanged`.
- **Policy gates judge the pin.** With a pin store, the attestation and
  provider-trust gates judge the pinned card, not a fetched or parked one.
- **Unknown risk tiers are the highest risk.** A `cost.riskTier` other than
  `safe`, `caution` or `danger` counts as above `danger`: moving to it is an
  escalation, and `requireAttestation: 'danger'` applies to it.
- **Promotion re-checks the whole pin record** (including `approvedAt` and
  `revokedAt`), so a revoke-then-reinstate during an audit pass blocks the
  promotion.

## 1.0 — 2026-12-14 update: reference file stores are safe to share between processes

Wire protocol stays `1.0`. No card, signature, handshake or `CardDiff` change. The reference `FilePinStore` and `FilePendingAuditQueue` now re-read their file on every read and write only through a locked, atomic read-modify-write of the current file, so a revocation or approval recorded by another process (such as the `glyph` CLI) is seen by a running consumer and is never overwritten from a stale copy. A store file that cannot be parsed fails closed instead of being treated as empty. Consumers with their own `PinStore` should give the same guarantees: a pin store shared between processes must not answer reads from a cache that another writer can invalidate, and must not write back state it read before another writer's change.

## 1.0 — 2026-12-14 update: `diffCards()` reports every hashed field and fails closed

Wire protocol stays `1.0`. Card ids, signatures and the `CardDiff` shape are
unchanged; this changes what a consumer-side diff reports
([`spec/update-governance.md` §5](spec/update-governance.md#5-detecting-and-triaging-a-change)).

- **Every hashed field is compared.** `diffCards()` now derives its field list
  from the fields the id hashes (newly exported as `CANONICAL_FIELDS`), plus
  `publicKey`. When two cards' ids differ, the diff is non-empty and the
  recorded changes explain the whole difference.
- **`cost.<key>` for any key.** `cost` is compared over the union of both
  cards' keys. A key outside the five known subfields (for example
  `cost.note`) used to change the id while the diff recorded nothing; it is
  now reported as `cost.<key>`. If either `cost` is not an object, or holds a
  key that cannot be a dotted path (contains `.`, or names an
  `Object.prototype` member such as `constructor`), the change is reported as
  `cost`.
- **Unclassified changes are `breaking`.** A changed field with no severity
  entry (an unknown `cost` key, `cost` as a whole, a future canonical field)
  is `breaking`. Before, the fallback was `review`, which the reference client
  can be configured to accept without a human.
- **Consumers.** An update that adds, removes or changes an unknown `cost`
  key now has `requiresApproval: true`. Existing `field` strings and their
  order are unchanged.

## 1.0 — 2026-12-14 update: sanitizer covers all default-ignorable code points and unpaired surrogates

Wire protocol stays `1.0`. This is an additive, server-side behavior change:
no new finding kinds, no schema change, no new error codes.

- **What changed.** `sanitize()` now removes every Unicode
  `Default_Ignorable_Code_Point` plus the interlinear annotation controls
  U+FFF9–FFFB, from a fixed code-point table that is now normative in
  [`spec/protocol.md` §8.3](spec/protocol.md#83-inert-data-sanitization).
  Previously it removed only the tag block, U+200B–200D, U+FEFF, the bidi
  embeddings/overrides/isolates and C0/C1 controls, so variation selectors
  (U+FE00–FE0F, U+E0100–E01EF — the usual carrier for bytes hidden after an
  emoji), U+2060–2064, the soft hyphen, U+200E/200F, U+061C, U+180E,
  U+FFF9–FFFB, U+206A–206F and the Hangul fillers passed through. U+3164 and
  U+FFA0 used to be folded by NFKC into U+1160, which is still an invisible
  filler; they are now removed before NFKC.
- **Kinds.** New removals are reported under the existing kinds:
  `bidi-override` for U+061C and U+200E–200F, `zero-width` for the rest.
- **Accepted side effect.** Removing U+FE0F (U+200D was already removed)
  turns emoji presentation and ZWJ sequences into their components in text
  presentation. Directional marks and glyph-variant selectors are lost; no
  visible character changes.
- **Receipts.** Old receipts still verify: `inspectionHash` commits to the
  report the server actually sent, and `outputHash` to the payload it actually
  sent, whichever version of the table produced them.
- **Consumers.** A consumer that re-runs `sanitize()` on a payload received
  from an older server may now see further removals (and a non-empty report)
  where the older server reported none. That reflects the wider table, not
  tampering; compare against the envelope's own `inspection` to check the
  receipt.
- **Cross-SDK note.** Before this change the Go and Python SDKs already
  removed U+2060 WORD JOINER (as `zero-width`) while the TypeScript reference
  did not, so the SDKs disagreed on payloads containing U+2060 (no shared
  vector covered it). All SDKs now
  implement the same table, checked by new cases in
  `spec/canonical/sanitize-vectors.json` (existing case names and order are
  unchanged; new cases are appended).
- **`nfkc-normalized` count (Go, Python).** The Go and Python SDKs used to
  report `nfkc-normalized` with `count: 1` whatever changed; they now count
  the code points whose individual NFKC form differs (at least 1), as the
  TypeScript reference and §8.3 always did. A report from these SDKs for a
  string with more than one such code point now carries a larger `count`,
  and therefore a different `inspectionHash`.
- **Unpaired surrogates (security fix).** An ECMAScript string or Python
  `str` can hold unpaired surrogates, and the strip passes compared whole
  code points, so removing a character between a high and a low half (for
  example `\udb40`, U+200B, `\udc49`) joined them into a tag character or a
  variation selector after the pass that should have removed it. The server
  then delivered and signed that character, the report did not mention it, and
  a second `sanitize()` found it. §8.3 now has a step 0: every unpaired
  surrogate becomes U+FFFD before any removal, in strings and in object member
  names (if two names become equal, the later member wins). The replacement
  is not reported as a finding, because Go's JSON decoder already performs it
  before `Sanitize` runs and cannot count it; for the same JSON text all three
  SDKs now produce the same output and report. Previously TypeScript
  delivered the joined character, Python kept the halves (which `json.dumps`
  writes as an escaped pair that parsers read as the joined character), and Go
  produced U+FFFD.
- **Finding order.** Findings are sorted by `path` in code point order, then
  `kind`. The TypeScript reference compared paths by UTF-16 code units, so a
  report with paths containing both a character above U+FFFF and one in
  U+E000–FFFF (for example U+1F600 and U+FF76) was ordered differently from the
  Go and Python SDKs, and hashed differently. Only TypeScript output changes.
- **Guarantees corrected.** §8.3 no longer claims reports are identical across
  SDKs unconditionally: the strip table, step 0 and the removal findings are
  identical whatever the Unicode version, while NFKC follows each runtime's
  Unicode version (for example Node.js 22 folds U+A7F1 and U+1CCD6–1CCF9;
  Python 3.13 and Go's `x/text` do not), so the output and the
  `nfkc-normalized` finding can differ for such code points. Receipts are
  unaffected: they commit to what the server sent. The idempotence claim now
  states its conditions (same implementation).

## 1.0 — 2026-05-24 (updated 2026-05-25)

First stable wire-protocol line. Released with the v1.0 stable SDK line
(tag `v1.0.0`, commit `5da0f87`).

**2026-05-25 update:** `RECEIPT_VERSION` bumped from 0.2 to 0.3.
`callId` is now always server-generated (UUID v4). An optional
`clientCallId` field is added to `CallReceipt` for client-side
correlation. See [RFC-0005](spec/rfcs/RFC-0005-receipt-callid.md).

Additive on top of 0.2 (all existing 0.2 endpoints remain), plus:

- **New `MALFORMED_JSON`, `INTERNAL_ERROR`, `KEY_REVOKED` error codes.**
  See `spec/schemas/glyph-error.schema.json`.
- **Strict `depth` enum.** `GET /glyphs/:name?depth=<x>` returns
  `400 VALIDATION_FAILED` when `<x>` is not `minimal | standard | rich`.
- **`CONFIRMATION_REQUIRED` vs `INVALID_CONFIRMATION`** are now strictly
  distinguished by code. A missing token returns `CONFIRMATION_REQUIRED`;
  a token that is unknown, expired or bound to a different input returns
  `INVALID_CONFIRMATION`.
- **`GET /keys` Key Registry endpoint** ([RFC-0001](spec/rfcs/RFC-0001-key-registry.md)).
  Optional. Servers that publish a registry advertise their currently
  active key plus any retired or revoked keys, with a verifiable chain of
  trust. Clients gain key rotation and revocation without breaking 0.2
  verification.
- **Adapter output validation.** Glyphs produced by
  `@glyphp/adapter-mcp` and `@glyphp/adapter-openapi` validate handler
  output against the schema declared on the card by default (opt-in
  `outputValidation: 'none'` for the laxer behaviour).
- **OpenAPI adapter — header, cookie, security schemes, servers[].**
  See `packages/adapters/openapi/src/index.ts`.
- **Conformance suite v1.0** — four levels (`discovery`, `execution`,
  `security`, `governance`) with a signed-shape JSON report and a
  badge-compatible markdown render.
- **Canonical test vectors** — `spec/canonical/` documents the exact
  bytes for canonicalize / hashing / signature / sanitize across SDKs.
- **Python and Go SDKs** — `sdks/python/glyph_protocol` and
  `sdks/go/glyphprotocol`. Verify cards, receipts, manifests and key
  registries; consume Glyph servers from non-Node hosts. Pass the same
  canonical vectors as the TS reference implementation.

### Migration from 0.2

A 0.2 server can be upgraded to 1.0 without touching its cards: the new
error codes are additive, `depth` validation rejects only invalid inputs
that were previously misinterpreted, `INVALID_CONFIRMATION` was already
documented as a distinct code, and `GET /keys` is optional. Clients that
predate 1.0 keep working — they simply do not benefit from key rotation
or revocation.

## 0.2 — released

- **Inert-data hardening.** Server-side sanitization of every string in
  an output payload, a signed inspection report on every envelope, and
  the `@glyphp/client` spotlighting render layer.
- **Update governance.** Card pinning, tool lifecycle (approve / review
  on change / revoke), `diffCards`, signed `UpdateManifest`.
- **Hardening.** Optional bearer-token auth and fixed-window rate
  limiting on `GlyphServer`.
- **Adapters.** OpenAPI and MCP adapters become first-class glyph
  producers.

## 0.1 — released

- Initial public spec. Cards, signed by ed25519, served over HTTP.
  Handshake, lexicon, card depth, prepare/call flow, sealed envelope
  with a `CallReceipt`.
