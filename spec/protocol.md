# Glyph Protocol

**Protocol version:** `1.0` · **Status:** stable

Glyph is a connection protocol whose consumer is an LLM, not a deterministic
program. A tool publishes a **glyph card**: a self-describing, signed,
content-addressed description that carries not just an input/output schema but
also intent, cost, risk, and reversibility. This document is the normative
description of the wire protocol. The key words MUST, SHOULD, and MAY are used
in their RFC 2119 sense.

## 1. Concepts

- **Glyph** — one callable capability.
- **Glyph card** — the full description of a glyph. Its `id` is the SHA-256 of
  its canonical content, so the id changes if and only if the behavior-defining
  content changes. See [`schemas/glyph-card.schema.json`](schemas/glyph-card.schema.json).
- **Lexicon** — the compact list of every glyph a server offers, returned at
  handshake time and from `GET /lexicon`.
- **Session** — opened by a handshake. `sessionId` is informational in `0.1`;
  it is not required on subsequent requests.
- **Server** — hosts glyphs, signs cards, executes calls.
- **Consumer** — the client (typically an agent) that discovers and calls glyphs.

## 2. Transport

The protocol is JSON over HTTP. All request and response bodies are JSON with
`Content-Type: application/json`. A server SHOULD be deployed behind TLS; the
protocol defines no transport encryption of its own.

## 3. Protocol version negotiation

The protocol version (`1.0`) is the wire contract. It is distinct from any
server implementation or package version. From `1.0` onwards the wire
protocol follows semver: a new minor is additive (existing clients keep
working), a new major may break the contract. Prior to `1.0` the wire
moved through `0.1` and `0.2`; `1.0` is the first stable line.

A consumer MUST send `protocolVersion` in the handshake. A server MUST reject
a handshake whose `protocolVersion` does not exactly match its own, with
`426 PROTOCOL_VERSION_UNSUPPORTED`. The error `details` carry
`serverProtocolVersion` and `clientProtocolVersion`.

## 4. Endpoints

### `GET /health`

Liveness probe. Public — it is never gated by auth or rate limiting. Returns
`{ "ok": true, "version": "<serverVersion>", "protocolVersion": "<version>" }`.
Lets a consumer discover the protocol version before a handshake.

### `POST /handshake`

Opens a session. Request body:
[`HandshakeRequest`](schemas/handshake-request.schema.json). Response:
[`HandshakeResponse`](schemas/handshake-response.schema.json), which includes
the `lexicon`. Errors: `426 PROTOCOL_VERSION_UNSUPPORTED`.

### `GET /lexicon`

Returns the lexicon: an array of
[`LexiconEntry`](schemas/lexicon-entry.schema.json).

### `GET /glyphs/:name`

Returns one glyph card. The optional `?depth=` query selects the card depth
(see §5); the default for this endpoint is `rich`. Errors: `404 NOT_FOUND`.

### `GET /glyphs/:name/manifest`

Optional. Returns the [`UpdateManifest`](schemas/update-manifest.schema.json)
for a glyph: a signed statement of how it changed from a previous card. A
server that publishes no manifest returns `404 NOT_FOUND` — its absence is not
an error condition. This endpoint is additive; it changes no other contract.
See [`update-governance.md §7`](update-governance.md). Errors: `404 NOT_FOUND`.

### `POST /glyphs/:name/prepare`

Obtains a confirmation ticket for a glyph that requires confirmation (see §6).
Request body: `{ "input": <value> }`. The server validates `input` against the
card's input schema. Response:
[`ConfirmationTicket`](schemas/confirmation-ticket.schema.json). Errors:
`404 NOT_FOUND`, `400 VALIDATION_FAILED`.

### `POST /glyphs/:name/call`

Executes a glyph. Request body:
`{ "input": <value>, "callId"?: string, "confirmationToken"?: string,
"expectedGlyphId"?: string }`.

`expectedGlyphId` is the `id` of the card the consumer approved. When it is
present and differs from the `id` of the card the server has under that name,
the server MUST answer `409 GLYPH_CHANGED` without running the handler, using
up the confirmation token or replaying a recorded response. A value that is not
a string is `400 VALIDATION_FAILED`. The error `details` carry `glyph`,
`expected` and `current`; the current id is not a secret, `GET /lexicon` lists
it for the same callers. The field is an additive part of `1.0`: a server that
predates it ignores it and runs its current card, so a consumer MUST NOT rely on
it alone and SHOULD still check the receipt's `glyphId`.

`callId` is signed into the receipt as `clientCallId`. A server MUST reject one
that is not a string, or that contains line breaks, tabs or any character §8.3
strips, with `400 VALIDATION_FAILED`, and SHOULD limit its length. It MUST NOT
normalize it: the receipt carries the value as sent. A server that deduplicates
on `callId` MUST NOT replay a recorded response to another caller, or for an
`input` that is not the same JSON value. Callers that a server does not
authenticate count as one caller, and it SHOULD warn its operator about it.

The server, in order: resolves the glyph (`404`), compares `expectedGlyphId`
(`409`), validates `input` against the card's input schema (`400`), enforces the
confirmation gate if required (`403`), runs the handler under a timeout, validates the handler's output
against the card's output schema, then sanitizes that output (§8). On success
it returns a [`SealedEnvelope`](schemas/sealed-envelope.schema.json) carrying
the sanitized result and a signed receipt.

Errors: `404 NOT_FOUND`, `409 GLYPH_CHANGED`, `400 VALIDATION_FAILED`,
`403 CONFIRMATION_REQUIRED`, `403 INVALID_CONFIRMATION`, `504 HANDLER_TIMEOUT`, `502 HANDLER_ERROR`,
`502 OUTPUT_VALIDATION_FAILED`.

## 5. Card depth

A consumer trades metadata richness against context budget. Depth values:

| Depth | Fields |
|---|---|
| `minimal` | `id`, `name`, `intent`, `input`, `output` |
| `standard` | `minimal` + `cost` + the first two `examples` |
| `rich` | the full card |

`glyph-card.schema.json` describes the `rich` card. `minimal` and `standard`
responses are strict subsets of it.

## 6. The confirmation flow

A glyph whose card declares `cost.requiresConfirmation: true` MUST NOT be
executed by a bare `POST /call`. The metadata is enforced, not advisory.

1. The consumer calls `POST /glyphs/:name/prepare` with the intended input.
2. The server validates the input and returns a `ConfirmationTicket` with a
   single-use `confirmationToken` bound to that exact glyph, caller and input as
   sent, and an `expiresAt` (the reference server uses a 5-minute TTL).
3. The consumer reviews `ticket.cost` and, if it approves, calls
   `POST /glyphs/:name/call` with the `confirmationToken`. It MUST send the same
   `input` it sent to `prepare`, not `ticket.input`, which is the parsed form.

A token is consumed on use. A call to a `requiresConfirmation` glyph with no
token gets `403 CONFIRMATION_REQUIRED`; with an expired, already-used, or
mismatched token, `403 INVALID_CONFIRMATION`.

## 7. Errors

Every non-2xx response is a
[`GlyphError`](schemas/glyph-error.schema.json): `{ "error": { "code",
"message", "details"? } }`. `code` is stable and machine-readable; `message`
is human-readable and MUST NOT be matched on.

| Code | HTTP | Meaning |
|---|---|---|
| `PROTOCOL_VERSION_UNSUPPORTED` | 426 | Handshake protocol version mismatch |
| `NOT_FOUND` | 404 | No glyph with that name |
| `GLYPH_CHANGED` | 409 | The glyph is not the card named by `expectedGlyphId` |
| `VALIDATION_FAILED` | 400 | Request body or input failed validation |
| `CONFIRMATION_REQUIRED` | 403 | Glyph requires a confirmation token |
| `INVALID_CONFIRMATION` | 403 | Token expired, used, or mismatched |
| `CONFIRMATION_BACKLOG_FULL` | 503 | Too many unexpired confirmation tickets; retry after `Retry-After` |
| `HANDLER_TIMEOUT` | 504 | Handler exceeded the call timeout |
| `HANDLER_ERROR` | 502 | Handler threw |
| `OUTPUT_VALIDATION_FAILED` | 502 | Handler output failed the card's output schema |
| `MALFORMED_JSON` | 400 | Request body was not valid JSON |
| `PAYLOAD_TOO_LARGE` | 413 | Request body exceeds the server's size limit |
| `INTERNAL_ERROR` | 500 | Unexpected server error (no other code applies) |
| `KEY_REVOKED` | 401 | Card or receipt was signed by a revoked key (see §12) |
| `UNAUTHORIZED` | 401 | Missing or invalid bearer token |
| `INSUFFICIENT_SCOPE` | 403 | Caller principal lacks one or more `requiredScopes` (see RFC-0002) |
| `RATE_LIMITED` | 429 | Too many requests |

## 8. Integrity, receipts, and inert data

### 8.1 Canonical form (JCS, RFC 8785)

Every hash in the protocol — the card `id`, `canonicalHash`, `inputHash`,
`outputHash`, `inspectionHash` — is the SHA-256 of the value's **canonical JSON
form**. The canonical form MUST follow the JSON Canonicalization Scheme
([RFC 8785](https://www.rfc-editor.org/rfc/rfc8785)):

- Object keys sorted by **UTF-16 code units** (not code points or bytes — the
  two differ for keys containing characters above U+FFFF). Keys that look
  like integers sort as strings too: `"10"` before `"2"`, `"-1"` before
  both. (An ECMAScript object always lists such keys first, in numeric order,
  so `JSON.stringify` of a key-sorted object is not canonical when it has
  them; the reference implementation writes the canonical text itself.)
- **Every member is kept**, whatever its name. Names such as `__proto__`,
  `constructor` or `toString` are ordinary member names: a JSON member named
  `__proto__` is part of the hashed value like any other. An implementation
  must not copy parsed objects in a way that turns such a member into
  something else (in ECMAScript, `obj["__proto__"] = v` sets the object's
  prototype and creates no member), or the hash would not cover data the
  consumer receives.
- Numbers serialized exactly as ECMAScript `JSON.stringify`: integral values
  without a fractional part (`1`, never `1.0`), shortest round-trip digits,
  plain decimal notation in `[10⁻⁶, 10²¹)`, exponent form outside it with no
  zero-padded exponent (`1e-7`, never `1e-07`), and negative zero as `0`.
- Strings in UTF-8 with the standard JSON short escapes and no escaping beyond
  what JSON requires.
- No insignificant whitespace.

An implementation in a language whose native JSON serializer differs (Python's
`json.dumps`, for example, emits `1.0` and `1e-07`) MUST use a JCS-conformant
serializer, or its ids and signatures will not interoperate. The reference
ECMAScript implementation satisfies JCS natively (`JSON.stringify` is the
normative reference for RFC 8785 number serialization); conformance across
SDKs is locked by [`canonical/`](canonical) test vectors, which include
number-edge cases expressed as raw JSON text (`inputJson`) so each language
exercises its own parser and serializer.

Integers beyond ±(2⁵³ − 1) are not exactly representable as IEEE-754 doubles:
ECMAScript silently rounds them at parse, while languages with arbitrary-
precision integers keep them exact — the same wire bytes then canonicalize
differently. Producers SHOULD NOT emit integers outside that range; consumers
in arbitrary-precision languages MUST apply IEEE-754 double rounding before
canonicalizing (replicating ECMAScript parse semantics), as the Python SDK
does.

### 8.2 Signatures and receipts

On `register()`, a server signs the card's `id` with its ed25519 key and embeds
`publicKey` and `signature`. It MUST first recompute the `id` from the card's
content and refuse a card whose `id` differs. Every successful call also produces a signed
[`CallReceipt`](schemas/call-receipt.schema.json), returned inside the
`SealedEnvelope`.

**Receipt versioning.** `CallReceipt.receiptVersion` tracks the receipt
format. As of version **0.3**, the `callId` is always server-generated
(`randomUUID()` v4) — the server owns the audit identity. An optional
`clientCallId` field preserves the client-supplied value for correlation.
This change is documented in [RFC-0005](rfcs/RFC-0005-receipt-callid.md).
Receipts at 0.2 (where `callId` could be client-controlled) remain valid
but are no longer produced by the reference server.

`inputHash` covers the input after schema parsing. Values with no JSON form of
their own, such as a date object, are not told apart by it.

What these signatures do and do not prove — and the limits of treating tool
output as inert — is the subject of [`trust.md`](trust.md).

### 8.3 Inert data: sanitization

Tool output is **data, never instructions**. Before delivery the server
sanitizes every string in the payload (object keys only get the
well-formedness repair of step 0 below and are otherwise not altered): it
removes every code point that renders as nothing — every Unicode
`Default_Ignorable_Code_Point`, the interlinear annotation controls
U+FFF9–FFFB, and C0/C1 control characters other than tab, line feed and
carriage return — and then applies NFKC normalization. The `SealedEnvelope`
carries an `inspection` report
([`sanitization.schema.json`](schemas/sanitization.schema.json)) of exactly
what was removed, and the receipt's `inspectionHash` commits to it, so the
sanitization is tamper-evident. The receipt's `outputHash` is taken over the
sanitized payload — the bytes the consumer actually receives.

The set of removed code points is this fixed table. Implementations MUST use
the table as written and MUST NOT derive it from their runtime's Unicode
property data, so that every SDK removes exactly the same code points
whatever Unicode version it ships. The table equals
`Default_Ignorable_Code_Point` as of Unicode 17.0, plus U+FFF9–FFFB, plus the
C0/C1 controls; a later Unicode version that changes that property changes
this table only through a revision of this section.

| Finding `kind`  | Code points removed (hex, inclusive)                                                                                                                           |
| --------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `unicode-tags`  | E0000–E007F                                                                                                                                                    |
| `zero-width`    | 00AD; 034F; 115F–1160; 17B4–17B5; 180B–180F; 200B–200D; 2060–2065; 206A–206F; 3164; FE00–FE0F; FEFF; FFA0; FFF0–FFFB; 1BCA0–1BCA3; 1D173–1D17A; E0080–E0FFF |
| `bidi-override` | 061C; 200E–200F; 202A–202E; 2066–2069                                                                                                                          |
| `control-char`  | 00–08; 0B–0C; 0E–1F; 7F–9F                                                                                                                                     |

`zero-width` is the historical name of that kind; it covers every
default-ignorable code point that is neither a tag character nor a
bidirectional control: zero-width characters, the soft hyphen, the combining
grapheme joiner, Hangul fillers, Khmer inherent vowels, Mongolian free
variation selectors, invisible operators, deprecated format characters,
variation selectors 1–256, shorthand and musical format controls, and the
reserved default-ignorable ranges.

Processing, per string:

0. **Well-formedness.** Sanitization operates on Unicode scalar values.
   Every unpaired surrogate (a code unit D800–DBFF not followed by one in
   DC00–DFFF, or one in DC00–DFFF not preceded by one in D800–DBFF) is
   replaced with U+FFFD; a high surrogate followed by a low surrogate is the
   one supplementary code point the pair encodes. For JSON input the rule is
   defined on the value as decoded from the JSON text, where an escape such
   as `\uD800` that is not half of an escaped pair is an unpaired surrogate.
   Where the runtime's strings can hold surrogates (ECMAScript strings,
   Python `str`), `sanitize()` performs the replacement; where the JSON
   decoder already performs it (Go's `encoding/json`), the sanitizer receives
   the same value from the decoder. An implementation whose strings are byte
   sequences replaces every byte that does not begin a well-formed UTF-8
   sequence with U+FFFD (one per byte, as Go's `encoding/json` and a Go
   `range` loop do). Object member names get the same replacement; if two
   names in one object become equal, the member that comes later in the
   object wins and the earlier one is dropped, as in a decoder that performs
   the replacement itself.

   The replacement is **not reported**: it produces no finding and does not
   set `modified`. A decoder that replaces unpaired surrogates before the
   sanitizer runs leaves nothing to count, so counting them would make the
   report for the same JSON text differ between SDKs. A payload can
   therefore differ from the tool's output (U+FFFD in place of unpaired
   surrogates) while `modified` is `false`; `outputHash` commits to the
   payload as delivered.

   Step 0 exists because removal must not create code points: without it,
   removing a character that sits between a high and a low surrogate joins
   them into a supplementary code point (a tag character, or a variation
   selector in E0100–E01EF) after the pass that would have removed it.
1. For each kind in the order `unicode-tags`, `zero-width`, `bidi-override`,
   `control-char`: count the code points of the string that fall in that
   kind's ranges and remove them. A kind with a count of 0 produces no
   finding.
2. Apply NFKC to the result. If the string changes, emit one
   `nfkc-normalized` finding whose `count` is the number of code points of
   the pre-NFKC string whose individual NFKC form differs from themselves
   (at least 1).

   NFKC here is the full normalization form of UAX #15, with no limit on the
   length of a run of combining marks. The Stream-Safe Text Format
   (UAX #15 §13), which inserts U+034F COMBINING GRAPHEME JOINER after 30
   consecutive non-starters, MUST NOT be applied: U+034F is a table code
   point, and the inserted joiner would block canonical reordering and
   composition, so the output would differ from other SDKs and would not be
   idempotent. A normalizer that always applies it (Go's
   `golang.org/x/text/unicode/norm` does) has to be corrected; the Go SDK
   recomputes such strings with the full algorithm.

Counts are in code points (after step 0), not bytes or UTF-16 units.
Findings are sorted by `path` in Unicode code point order (equivalently, by
the UTF-8 bytes of the path), then by `kind`. This is **not** the UTF-16
code-unit order that ECMAScript's `<` and JCS (§8.1) use for object keys:
UTF-16 puts U+10000 and above before U+E000–FFFF, so an implementation in a
UTF-16 language must compare paths by code point explicitly. Removal happens
before NFKC on purpose: NFKC maps U+3164 and U+FFA0 to U+1160, which is
itself an invisible filler.

What is guaranteed:

- **Identical across SDKs, whatever their Unicode version:** step 0, the
  strip table and the step 1 findings, for any JSON text whose object member
  names are unique as written (RFC 8259 recommends this; I-JSON, RFC 7493,
  requires it). With duplicate member names, JSON parsers already disagree on
  what the object holds, and step 0 can then keep different members.
- **NFKC follows the implementation's Unicode version.** Implementations do
  not pin NFKC tables. The output, and the presence and `count` of the
  `nfkc-normalized` finding, may therefore differ between SDKs for code
  points that were assigned, or given a decomposition mapping, after the
  oldest Unicode version among the runtimes involved. For example, runtimes
  with Unicode 17.0 data (Node.js 22) fold U+A7F1 and U+1CCD6–1CCF9, while
  Python 3.13 (Unicode 15.1) and Go's `golang.org/x/text` (Unicode 15.0) leave
  them unchanged. Verification is unaffected: the receipt's `inspectionHash`
  and `outputHash` commit to the report and payload the server actually sent,
  so a consumer checks them against the envelope, not against its own re-run
  of `sanitize()`.
- **Removal cannot create a removable code point.** After step 0 a string is
  a sequence of scalar values; removing whole code points leaves a
  subsequence of them, so after step 1 no code point of the table remains.
- **NFKC does not reintroduce one** in the reference runtime: no code point
  outside the table has a compatibility decomposition that contains a table
  code point, and no table code point is a canonical composite, so NFKC of
  text without table code points has none either. This is a property of the
  Unicode data, not of the algorithm, and the reference test suite checks it
  over every code point, so that a future Unicode version adding such a
  mapping fails a test instead of reopening the hole.
- **Re-sanitizing in the same implementation** reports `modified: false`:
  the output is well-formed, holds no table code point (previous two
  points), and NFKC is idempotent. Re-sanitizing in an SDK with a different
  Unicode version can report `nfkc-normalized` for the code points described
  above.

Known effects on legitimate text, accepted because none of them changes which
visible characters reach the model: emoji presentation selectors (U+FE0F)
and joiners (U+200D) are removed, so emoji sequences arrive as their
components in text presentation; directional marks (U+200E, U+200F, U+061C)
are removed, which can change how mixed-direction text is displayed;
ideographic and Mongolian variation selectors are removed, so glyph-variant
choices are lost; NFKC folds compatibility forms (for example fullwidth
punctuation and ligatures) to their plain equivalents.

The shared vectors in
[`canonical/sanitize-vectors.json`](canonical/sanitize-vectors.json) exercise
the first and last code point of every range, step 0 (inputs carrying
unpaired surrogates as JSON `\udXXX` escapes, which each SDK reads with its
own JSON decoder), the code-point order of paths, member names that name
ECMAScript `Object.prototype` members (`__proto__`, `constructor`,
`toString`), and runs of more than 30 combining marks, including a mark that
NFKC must reorder across the whole run. They contain only code
points whose NFKC form is the same in every supported Unicode version.

## 9. Schemas

JSON Schema (draft 2020-12) for every wire message lives in
[`schemas/`](schemas). Each schema is self-contained.

## 10. Conformance

`@glyphp/conformance` is an executable suite that points at any Glyph
server and checks it against this document. The `secure` (default) and
`production` profiles fail a level when a mandatory check cannot run; the update
manifest is the one optional check. A published manifest must be signed by the
card's key, and a published key registry must list the keys that sign the cards.

## 11. Key registry (optional)

A server MAY publish a signed key registry at `GET /keys` so consumers can
verify cards and receipts across **key rotation** and **revocation** without
re-pinning every tool. The registry is a chain of trust: each new key is
signed by the previous active key. Cards signed by a key that is in the
registry and not revoked verify normally; cards signed by a `KEY_REVOKED`
key fail with `401 KEY_REVOKED` even if the signature is otherwise valid.
The full protocol — schemas, rotation rules, TTLs — is normative in
[RFC-0001 — Key Registry, Rotation and Revocation](rfcs/RFC-0001-key-registry.md).

## 12. Update governance

A card's `id` makes a changed tool *detectable*; it does not, on its own,
*govern* the update. How a consumer pins an approved card, detects and triages
a later change, and re-establishes trust — plus the proposed signed update
manifest — is described in [`update-governance.md`](update-governance.md).
