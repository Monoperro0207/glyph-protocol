# @glyphp/core

## 2.3.0

### Minor Changes

- 58bd346: Security: adapted tools now enforce the input schema their card signs, `compileJsonSchema()` can no longer be switched off by the schema it compiles and stops after 500 ms, and the framework integrations no longer show a model a tool whose card is unsigned or could not be verified.
  
  **Adapters (breaking).** Inputs were checked only against a partial conversion of the schema, which ignored `pattern`, `maxLength`, `maximum`, `additionalProperties: false`, `minItems`, `oneOf` and other keywords. Every input must now also validate against `card.input`. Cards and their ids do not change. In OpenAPI request bodies, `readOnly` members listed in `required` may be left out, as the specification says.
  
  - Inputs that break the signed schema are rejected with `VALIDATION_FAILED`. This includes `format` values that were not checked before, such as `int32`, `time` and `date`.
  - A tool whose input schema cannot be compiled rejects every call, and logs a warning on the first one. This happens with an unknown `type`, an unresolved `$ref`, a pattern that JavaScript cannot compile, or a schema above the complexity limit of `@glyphp/core` (1000 nodes, depth 32).
  - To keep the previous checks for a trusted upstream, pass the new option `inputValidation: 'basic'`. It is weaker: fix the schema upstream when you can.
  
  **Core.** `compileJsonSchema()` is used for adapted inputs and outputs.
  
  - A schema with `$async: true` accepted every value and left an unhandled rejection behind. The keyword is now ignored.
  - Only own members of a value count: `required: ['constructor']` is no longer met by the inherited one, an absent optional `toString` is no longer validated, and a `__proto__` property is validated instead of skipped.
  - Draft-04 and draft-06 schemas, tuples written as an array of `items`, OpenAPI 3.0 `nullable` and boolean exclusive bounds, repeated `required` entries and escaped punctuation in a `pattern` (`\_`) now compile. An unknown `$schema` is read as 2020-12; draft-03 is still refused.
  - A validation that takes longer than 500 ms is stopped and the value is invalid. A backtracking `pattern`, `uniqueItems` over many objects or a chain of `$ref`s could block the process for seconds or for good. A very large value (several MB) can hit the limit too. Only the first problem found is reported (up to 50 for `anyOf`), since a full list could reach hundreds of MB. This needs `node:vm`.
  
  **Integrations (breaking).** Tools of a server that does not sign its cards are no longer exposed. When `getCard()` failed, `glyphsAs*Tools()` logged a warning and still exposed the tool with the unsigned lexicon text and an empty schema, even for a tampered card. The tool is now left out, also when the card is not signed, whatever the failure, because whoever can alter a card can also answer with an error. Build the tools again to pick it up after a temporary failure. The tool description is now the card's `intent`, not the lexicon's. `fromLexicon()` still fetches no card and verifies nothing.
  
  In the Vercel AI integration a tool named `__proto__` replaced the prototype of the returned object. It is now left out with a warning.
- 58bd346: Security: the client no longer lets a domain certify itself, checks every full card it fetches, and remembers the key revocations it has seen.
  
  **HTTP trust discovery needs an allowlist.** With `httpDiscovery: true`, the provider name of an untrusted card was put into a URL as it came, with any port or path, and whatever that host answered was trusted, even an entry about another provider. `ProviderTrustResolver` now asks only a lower-case DNS name that you list in the new `allowedDomains` option or pin in `genesis`. The entry must name that same provider, redirects are not followed, and the request is limited to 5 seconds and 64 KiB. To adapt: add `allowedDomains: ['tools.example']`; without it or a pin, HTTP discovery resolves nothing. If you restore genesis pins saved by an earlier version that used `httpDiscovery`, review them first, because a pin allows its domain.
  
  **`getCard()` checks unsigned cards too.** A full card (`rich`, the default depth) whose `id` is not the hash of its content now throws `GlyphVerificationError`, signed or not, and so does a card for another tool at any depth. A `signature` that is present must verify at every depth: an empty string or `null` used to count as "not signed". Leave the field out of an unsigned card. Cards without the field and with a correct `id` are still returned. `minimal` and `standard` cards leave out part of the content, so only their name, and a signature if there is one, is checked. In the same way, `call()` without `secureMode` now rejects a `receipt` that is present but empty or `null`; a missing one is still accepted.
  
  **A server cannot take back a key registry.** With `keyRegistry: 'server'`, the default in `GlyphClient.production()`, the client accepted an old registry, or a fork, that no longer listed a revocation it had already seen. It now refuses a registry that does not extend the last one it accepted, or that adds a key signed by one already revoked. A server is asked twice before that, because one replica may lag behind a rotation. `call()` throws the new `GlyphKeyRegistryError`, whose `reason` is `rolled_back`, `disappeared` (a 404 where there was a registry) or `lookup_failed` (any other failed lookup, which used to throw a plain `Error` with the same message). This memory lasts as long as the client; pass the new `keyRegistryStore: new FileKeyRegistryStore(path)` to keep it across restarts. A client that has never seen a server still cannot tell that the first registry it gets is out of date.
  
  To adapt, if you run a server: keep the entries of your registry across restarts and rotations, for example with `FileKeyRegistry` and `glyph keys`. A server that rebuilds a one-key registry at startup keeps working, even though the first key gets a new `validFrom` each time. But if it starts with another key, instead of a registry in which the old key signs the new one, clients that saw the previous registry refuse its tools. The error says how to recover: restart the client, after deleting the server's entry from its `keyRegistryStore` if it has one.
  
  **Tool names that change the request path are refused.** The names `""`, `"."` and `".."` are not changed by URL encoding, so `call('..', input)` was sent to `/call` instead of `/glyphs/../call`. `getCard()`, `getManifest()`, `prepare()`, `call()` and `invoke()` now throw before sending anything.
  
  **Private store files.** `FilePinStore` and `FilePendingAuditQueue` create their files, temporary files and locks with mode `0600`, and new directories with `0700`. An existing file is narrowed by the next write, so another user account that reads it will lose access. Existing directories are left as they are.
  
  **Keyless attestations cover the card id.** `KeylessVerifier.verify()` in `@glyphp/core` left the integrity of `card.id` to `verifyGlyph()`, which a card without a signature never passes through, so used on its own it accepted a forged `id`. It now returns `valid: false` when the `id` is not the hash of the card's content. `keylessSubjectDigest()` is unchanged.
  
  `@glyphp/core` adds `verifyKeyRegistryUpdate(previous, next)`, the check used above: both registries verify and share a genesis, no known entry is missing or has a different `fingerprint`, `validFrom` or `signedBy` (the first key, which no other key signs, may change its `validFrom`), and no revocation is gone.
- 58bd346: Security: what one caller leaves on the server can no longer be used by another, hostile request bodies are refused early, and cards are signed only under their own id.
  
  **Recorded responses belong to one caller.** With `dedupeByClientCallId`, two callers that sent the same glyph, `callId` and input got the same recorded response, so one tenant could receive another tenant's result. The key now includes the caller: the `tenant` and `id` your `policy` returns or, without an `id`, the `tenant` and a hash of the bearer token. Return a stable `id` if tokens are refreshed, or a retry with a new token runs the tool again. A `policy` that returns no `id` for a caller without a bearer token cannot tell callers apart: their calls are no longer deduplicated, and the server logs a warning. **Without a `policy`, callers that send no bearer token still count as one caller**, and the server now says so at startup: if a proxy, a cookie or an API key tells yours apart, return an `id` from a `policy`. Names and `callId`s that contain `:` no longer collide.
  
  **Confirmation tokens belong to one caller.** `POST /glyphs/:name/call` answers `403 INVALID_CONFIRMATION` when the token was prepared by someone else. A bearer token refreshed between `prepare` and `call` counts as someone else too, unless your `policy` returns a stable `id`. Custom `ConfirmationStore`s need no change.
  
  **Both are bound to the input as it was sent.** They were bound only to the input after your schema parsed it, where every `Date`, `Set` or `Map` hashes the same. With an input such as `z.coerce.date()`, a confirmation for one date could run the tool with another, and a repeated `callId` with a new date replayed the old result. The receipt's `inputHash` is computed as before, so it still does not tell such values apart.
  
  **`ctx.tenant` exists.** Handlers receive the tenant resolved by `policy`, as the documentation already said. It is `undefined` when there is none, so a handler that separates data by tenant must refuse that case.
  
  **Request bodies.** A body without `Content-Length` was loaded whole before the size limit applied; it is now read in chunks and cut at the limit. `GET /keys` no longer sends the registry's internal error message to the client; it is only logged. Messages of errors thrown by handlers are still delivered, as before.
  
  **Signing.** `signGlyph()`, `Ed25519Signer`, `register()` and `registerAsync()` recompute the card id and throw when it does not match. Before, a card whose `id` was the hash of a forged receipt got a signature that made that receipt valid. Such cards never passed `verifyGlyph()`. If you edit a card after `defineGlyph()`, set its `id` with `computeGlyphId()`.
  
  Behavior changes:
  
  - `400 VALIDATION_FAILED` for a JSON body that is not an object (`null` returned 500), a `callId` that is not a string, is longer than 256 characters or holds control or invisible characters (line breaks, tabs, zero-width and bidi characters, and the joiners inside some emoji; visible non-ASCII text is fine), a `confirmationToken` that is not a string, an unknown `preferredCardDepth` in the handshake, and a missing `input` even if the schema accepts `undefined` (it returned 500, on `/call` after running the tool). `null` counts as "not a string" for `callId` and `confirmationToken`: omit the field instead.
  - `400 VALIDATION_FAILED` for a body nested more than 512 levels deep, or with a number JSON cannot hold (`1e999`), which was hashed as `null`. A `callId` must also be valid Unicode.
  - A validation error lists at most 50 problems, and its message gives the total.
  - A confirmation needs the same input in `prepare` and `call`, as sent. Writing out a default that `prepare` left out, or calling with `ticket.input` when parsing changed the input, is a different input and gets `403 INVALID_CONFIRMATION`. Key order does not matter. The same applies to retries with a `callId`.
  - An input whose parsed form cannot be hashed (for example a `BigInt`) still returns 500, but now before the tool runs instead of after.
  - An approval flow where one identity prepares the confirmation and another one uses it stops working. Both requests must come from the same caller.
  - Keys passed to `DedupeStore` and `RateLimitStore` changed, and the rate limit key holds a hash instead of the bearer token. During a rolling update, old and new replicas do not share recorded responses, pending confirmations or token rate limits.

## 2.2.0

### Minor Changes

- 1886ce6: Security fix for the key registry (RFC-0001): the chain of trust is now enforced back to a single genesis key, and key resolution fails closed.
  
  `verifyKeyRegistry()` skipped every entry without `signedBy`, so a registry that added an unrelated key with no `signedBy`, made it `active` and signed the registry with it was accepted. Nothing required a path from the active key to the genesis, and duplicate fingerprints were allowed. `resolveKey()` returned `active` or `retired` for a revoked key when the evaluation time was before `revokedAt` or `revokedAt` could not be parsed, and unparsable `validFrom` or `validUntil` values were ignored.
  
  `verifyKeyRegistry()` now requires exactly one entry without `signedBy`, unique fingerprints, and every other entry signed by its `signedBy` entry with a path back to the genesis (self-signed entries and cycles are rejected). The genesis does not have to be listed first, and a successor of a key that was later revoked still verifies. It returns `false` instead of throwing on malformed input. A new optional `genesisFingerprint` pins the genesis key: `verifyKeyRegistry(registry, { genesisFingerprint })` and `new HttpKeyRegistry(url, { genesisFingerprint })`.
  
  Behavior changes:
  
  - Registries with several entries without `signedBy`, duplicate or unreachable entries, non-hex keys or signatures, or missing required fields are now rejected, so `FileKeyRegistry` and `HttpKeyRegistry` throw for them. Registries written by `glyph keys` are not affected, and signatures are computed as before.
  - Public keys in a registry must be lower-case hex (what the SDKs generate), and `resolveKey()` ignores the case of the key it is given.
  - `resolveKey()` reports `revoked` for any entry with `revokedAt`, whatever the evaluation time.
  - `validFrom` and `validUntil` must be RFC 3339 timestamps with `T` and a `Z` or numeric offset. Otherwise the status is `not-yet-valid` or `expired`. An invalid `at` date never yields `active` or `retired`.
  
  The Python SDK (`glyph-protocol`, versioned separately) got the same changes: `verify_key_registry()` takes a `genesis_fingerprint` keyword argument, and `resolve_key()` takes an optional `at` datetime and now also returns `expired` and `not-yet-valid`.

## 2.1.2

### Patch Changes

- 4a99563: `compileJsonSchema` accepts schemas that declare JSON Schema draft-07. One such output schema made `glyph import mcp` skip the whole MCP server.

## 2.1.1

### Patch Changes

- 87be8bc: Security: update `zod` to 4.6.7, which fixes memory exhaustion when validating oversized constrained collections ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), fixed in 4.6.6). Several packages pinned the vulnerable 4.6.5 exactly, so consumers could not get the fix by refreshing their lockfile. Also raises the minimum versions of `@noble/ed25519`, `@hono/node-server`, `@modelcontextprotocol/sdk`, `@sigstore/bundle` and `@sigstore/verify` where they are used.
- Updated dependencies [87be8bc]
  - @glyphp/types@1.5.1

## 2.1.0

### Minor Changes

- ce2b306: Security fix: a JSON member named `__proto__` is now hashed and sanitized like any other member. `canonicalize()` and `sanitize()` copied objects with `obj[key] = value`, which for a `__proto__` key (created as an own member by `JSON.parse`) sets the copy's prototype instead of adding a member. `canonicalHash()`, `computeGlyphId()`, `verifyGlyph()`, `verifyReceipt()` and `diffCards()` therefore ignored such a member: a party able to modify a response could add `"__proto__": {...}` inside a signed card (for example in `input.properties.path`) or a receipt payload, and the TypeScript SDKs still accepted it while the Go and Python SDKs rejected it. `sanitize()` dropped the member from its output, reported findings for it anyway, and returned an object that inherited from the attacker's object. Both now create every key as an own data property; returned objects keep `Object.prototype` as their prototype, exactly like `JSON.parse` output, so deep equality, `JSON.stringify` and `structuredClone` behave as before.
  
  Interoperability fix: canonical hashes now sort integer-like keys as strings, as JCS (RFC 8785) and the Go and Python SDKs do (`"10"` before `"2"`). `JSON.stringify` of a key-sorted object cannot do this, because JavaScript lists integer-like keys first in numeric order, so `canonicalHash()` and `computeGlyphId()` now use the new `canonicalJson()`, which writes the canonical text directly. Ids, signatures and receipt hashes change for values containing two or more integer-like keys, or one next to a key that sorts before digits (for example `" "` or `"-1"`); such values previously failed verification in the Go and Python SDKs. `canonicalize()` is kept; `JSON.stringify(canonicalize(x))` is canonical only when `x` has no such keys. Both packages export `canonicalJson()` and stay byte-identical.
- ce2b306: Security fix: `diffCards()` now compares every field the card id hashes, so two cards with different ids always produce a non-empty diff that accounts for the whole difference. Before, it compared a hand-kept field list and only five `cost` subfields, so a new key such as `cost.note` changed the id while the diff recorded nothing. The compared fields are now derived from the canonical field list (exported as `CANONICAL_FIELDS`, with the `CanonicalField` type), `cost` is compared over the union of both cards' keys and reported as `cost.<key>`, and `cost` is reported as a whole when either side is not an object or holds a key that cannot be a dotted path (contains `.`, or names an `Object.prototype` member such as `constructor`). A changed field with no severity entry (an unknown `cost` key, `cost` as a whole, a future canonical field) is now `breaking` rather than `review`, so an update that adds, removes or changes an unknown `cost` key requires approval. Existing `field` strings and their order are unchanged.
  
  `glyph audit list` takes `--pins <pin-store-path>` to recompute diffs against a pin store other than `~/.glyph/pins.json`. `glyph approve` and `glyph revoke` now also drop the tool's parked update from the pending-audit queue file (`~/.glyph/pending-audits.json`), so a stale entry no longer lingers after a human decision.
- ce2b306: Security fix: `sanitize()` now removes every Unicode `Default_Ignorable_Code_Point` plus the interlinear annotation controls U+FFF9–FFFB, from a fixed code-point table that is now normative in `spec/protocol.md` §8.3. Before, variation selectors (U+FE00–FE0F, U+E0100–E01EF, the usual way to hide bytes after an emoji), U+2060–2064, the soft hyphen, U+200E/200F, U+061C, U+180E, U+FFF9–FFFB, U+206A–206F and the Hangul fillers reached the model untouched, and NFKC turned U+3164 and U+FFA0 into U+1160, another invisible filler. New removals use the existing finding kinds (`bidi-override` for U+061C and U+200E–200F, `zero-width` for the rest), so no schema or wire change. `GlyphServer` envelopes and their signed `inspection` reports reflect the wider table. Emoji lose U+FE0F (U+200D was already stripped), so they arrive in text presentation. Receipts from older servers still verify; re-running `sanitize()` on a payload from an older server may report further removals.
  
  Second security fix: unpaired surrogates in a string (possible in JavaScript strings and from JSON `\udXXX` escapes) are now replaced with U+FFFD before anything is removed, in strings and in object keys (if two keys become equal, the later one wins). Before, removing a character between a high and a low half joined them into a tag character or variation selector after the pass that should have removed it, so the server signed and delivered it and a second `sanitize()` reported it. The replacement is not a finding, because Go's JSON decoder does it before the Go SDK's `Sanitize` can count it; the TypeScript, Go and Python SDKs now agree on output and report for the same JSON text. Findings are now sorted by path in code point order rather than UTF-16 code-unit order, which changes the report order (and `inspectionHash`) only for paths mixing characters above U+FFFF with U+E000–FFFF. The Go and Python SDKs' `nfkc-normalized` count, previously always 1, is now the number of changed code points, as in the TypeScript reference. `spec/protocol.md` §8.3 now states which parts of the report are identical across SDKs (strip table, surrogate repair) and which follow the runtime's Unicode version (NFKC).

## 2.0.0

### Major Changes

- 346973e: **Breaking:** `DigestVerifier` now enforces the RFC-0008 §3.2 subject-digest
  binding, and no longer opens the `requireAttestation` gate without one.

  Previously the verifier checked the digest's _format_ only and returned
  `valid: true` with no `trusted` field. Because `GlyphClient.ensureAttested()`
  opens the gate on `valid && trusted !== false`, any well-formed `sha256:…`
  string in a `container-digest` attestation was enough to release a `danger`
  tool — a provider self-claim backed by no external evidence and tied to no
  consumer pin.

  - New `DigestVerifier({ expectedDigest })` option. When the attested digest does
    not equal the pin, verification fails closed with an explicit error.
  - Without `expectedDigest`, the verifier reports `valid: true, trusted: false`
    and can no longer satisfy `requireAttestation`.
  - `details` now carries `subjectBound`.

  **Migration:** if you construct `new DigestVerifier()` and rely on it to pass
  `requireAttestation`, pass the digest of the artifact that serves the card:
  `new DigestVerifier({ expectedDigest: 'sha256:…' })`. If you need the previous
  permissive behavior, you were not getting a security guarantee from it.

## 1.6.0

### Minor Changes

- 4418e47: Fix RFC-0007 §3.1.1: bind the keyless `subjectDigest` to the card's
  **attestation-exclusive** canonical id (new exported `keylessSubjectDigest()`)
  instead of `sha256(card.id)`. The bundle rides inside `card.attestation`,
  which itself enters `card.id`, so the original binding was an unsatisfiable
  fixed point — no keyless-attested card could pass both `verifyGlyph()` and
  keyless verification at once. `KeylessVerifier.verify` now recomputes the
  digest from the received card's content, never from `card.id` (whose own
  integrity stays `verifyGlyph`'s §3.2 check). For a card without an
  attestation the digest still equals `sha256(card.id)`.

## 1.5.0

### Minor Changes

- 755ebf6: Remove the experimental FROST signer; add `GlyphServer.registerAsync` for async signers.

  An external audit (confirmed by testing) found the `FrostSigner` route was
  broken end-to-end: it signed `canonicalHash(card)` while the protocol verifies
  signatures over `card.id`, exposed the FROST public-key package instead of a
  32-byte ed25519 verifying key, and — decisively — the underlying
  `@myecoria/frost-ed25519-blake2b-wasm` uses a BLAKE2b challenge hash, so its
  group signatures can never verify under RFC 8032 ed25519 (`verifyGlyph`).
  No published consumer is affected: `@glyphp/core`'s export map never exposed
  the module. RFC-0006 is updated to Withdrawn with the requirements a future
  implementation must meet.

  `GlyphServer.registerAsync(glyph)` is the new, additive registration path for
  signers that only support asynchronous signing (KMS/HSM-backed, threshold):
  `register()` stays synchronous for the default `Ed25519Signer`.

### Patch Changes

- 25173f4: Security fix: `KeylessVerifier` identity/issuer allow-lists no longer match
  bare prefixes. `repo:acme/tools` used to authorize `repo:acme/tools-evil` via
  `startsWith`; an allow-list entry now matches exactly or as a prefix ending at
  a segment boundary (`:` or `/`). Namespace entries like `repo:acme/` keep
  working. RFC-0007 §4.2 updated to make the boundary rule normative.

## 1.4.0

### Minor Changes

- 0e8846b: Add `KeylessVerifier` (RFC-0007) — an `AttestationVerifier` for the
  `glyph-keyless-v1` attestation type. It performs the dependency-free half of
  keyless verification: parsing the provenance bundle, enforcing the
  subject-digest binding (a bundle cannot be replayed onto another card), and
  matching an optional `KeylessIdentityPolicy` (issuer/identity allow-lists). The
  cryptographic certificate-chain + transparency-log check is **delegated** to an
  injected `KeylessBackend`; without one, a bundle is `valid` (well-formed and
  bound) but `trusted: false` — structural recognition without false confidence.
  New exports: `KeylessVerifier`, `KeylessBundle`, `KeylessIdentityPolicy`,
  `KeylessBackend`. The Sigstore-style backend dependency is intentionally left
  out (RFC-0007 §8) so core stays dependency-light.
- 34dcfd4: Implement RFC-0003 public providers registry discovery. Adds the
  `PublicProvidersRegistry` / `RegistryProvider` types, `signProvidersRegistry()`
  - `verifyProvidersRegistry()` in core, and `GlyphClient.discoverProviders(url, {
trustRoot })`. The client fetches a signed provider directory from any URL and
    returns it only when its signature verifies against the `trustRoot` the
    consumer pinned out of band. The registry is a directory, not a name authority:
    `discoverProviders()` never approves a glyph — approval still requires the pin
    store and the normal `diffCards` flow on first `getCard()` per provider.

### Patch Changes

- Updated dependencies [34dcfd4]
  - @glyphp/types@1.5.0

## 1.3.1

### Patch Changes

- 3900f5b: Harden protocol verification edge cases: required scope diffs now require approval, structural attestation helpers no longer satisfy enforcement, key registry resolution is validity-window aware, and conformance verifies key registries cryptographically.
- Updated dependencies [6062ac1]
  - @glyphp/types@1.4.0

## 1.3.0

### Minor Changes

- f34252f: Add AttestationVerifier interface, AttestationVerifierRegistry, and DigestVerifier. The DigestVerifier validates container image sha256 digests embedded in GlyphCard attestation payloads.
- d868938: `compileJsonSchema()` now throws `SchemaCompilationError` when a JSON Schema cannot be compiled by AJV, rather than silently degrading to `z.unknown()`. Add `outputValidation: 'none'` option as explicit opt-out for passthrough behavior. Export `SchemaCompilationError` and `CompileJsonSchemaOptions` types.

### Patch Changes

- Updated dependencies [85584c8]
  - @glyphp/types@1.3.0

## 1.2.0

### Minor Changes

- 44caa8c: Add `validateSchemaComplexity()` — a recursive pre-compile guard that rejects JSON Schemas with more than 1000 nodes or deeper than 32 levels before they reach AJV. Schemas exceeding the limit throw `SchemaComplexityError` with `code: 'SCHEMA_TOO_COMPLEX'`. Valid schemas pass through without change. This protects against adversarial schemas imported via the OpenAPI or MCP adapters.
- 1df7009: Add GlyphSigner abstraction and FROST threshold signatures

  - `GlyphSigner` interface abstracts card/manifest/receipt signing
  - `Ed25519Signer` preserves current single-key behavior (default)
  - `FrostSigner` enables M-of-N threshold signing via FROST (RFC 9591)
  - `@myecoria/frost-ed25519-blake2b-wasm` for Zcash Foundation reference impl
  - `GlyphServer` accepts optional `signer: GlyphSigner`, backward compatible

### Patch Changes

- Updated dependencies [44caa8c]
  - @glyphp/types@1.2.0

## 1.1.0

### Minor Changes

- 94c1b17: Add an optional scope-based policy layer (RFC-0002).

  - `GlyphCard.requiredScopes?: string[]` is now part of the canonical card
    content, so a change to it produces a new card id and forces consumer
    re-approval.
  - `defineGlyph({ requiredScopes })` declares the scopes the caller must
    carry. An empty/omitted list keeps the previous open-to-any-caller
    behaviour.
  - `new GlyphServer({ policy })` accepts a `PolicyResolver` that maps each
    request to a `CallerPrincipal` carrying scopes and an optional tenant.
  - A scoped glyph called without the required scopes (or without a
    configured resolver) returns `403 INSUFFICIENT_SCOPE` with the missing
    scopes echoed under `details.missing`.

  Backwards compatible: glyphs that don't declare `requiredScopes` keep their
  previous id and behaviour. See `spec/rfcs/RFC-0002-policy-layer.md`.

### Patch Changes

- Updated dependencies [94c1b17]
  - @glyphp/types@1.1.0

## 1.0.0

### Major Changes

- a703d69: Bump every package to **1.0.0** alongside the **Glyph Protocol 1.0** wire
  release. See [`CHANGELOG-PROTOCOL.md`](../CHANGELOG-PROTOCOL.md) for the
  full wire changeset; the package-level highlights are:

  - **Adapters now validate output by default.** `@glyphp/adapter-mcp` and
    `@glyphp/adapter-openapi` honour the declared `outputSchema` via AJV
    (JSON Schema 2020-12). Pass `outputValidation: 'none'` to opt out.
  - **OpenAPI adapter — header / cookie / security / `servers[]`.** Bearer,
    basic and apiKey (header / query / cookie) security schemes; document
    servers[] fallback; per-style query serialisation; non-JSON response
    passthrough.
  - **`@glyphp/server` returns distinct `CONFIRMATION_REQUIRED` vs
    `INVALID_CONFIRMATION`** for missing-token vs unknown / expired /
    mismatched-token. `depth=bogus` rejects with `400 VALIDATION_FAILED`.
  - **`@glyphp/core` — `KeyRegistry` (RFC-0001).** New
    `FileKeyRegistry` / `HttpKeyRegistry` / `StaticKeyRegistry`, plus
    `buildKeyEntry`, `buildKeyRegistry`, `verifyKeyRegistry`,
    `resolveKey`, `fingerprintKey`. `GlyphServer` exposes `GET /keys`
    when configured with a `keyRegistry`.
  - **`@glyphp/cli` — `glyph keys init|rotate|revoke|list`** and
    `glyph init --profile <local-dev|production-server|consumer-agent>`.
  - **`@glyphp/conformance` — four levels** (`discovery`, `execution`,
    `security`, `governance`) with badge-shaped JSON + Markdown reports
    and standard fixture glyphs (`registerFixtures`).
  - **New framework integration packages** under `@glyphp/integration-*`:
    Vercel AI, LangChain, LlamaIndex, OpenAI Agents.
  - **Schema additions.** New `MALFORMED_JSON`, `INTERNAL_ERROR`,
    `KEY_REVOKED` error codes; new `key-registry.schema.json`.
  - **Cross-language SDKs.** `glyph-protocol` (PyPI) and the Go module
    at `github.com/Monoperro0207/glyph-protocol/sdks/go/glyphprotocol`
    ship at the same 1.0 cycle, sharing canonical test vectors with the
    TypeScript reference.

### Minor Changes

- 704a89f: Optional execution-attestation slot on `GlyphCard`.

  A card may now carry an optional `attestation: { type, payload, reference? }`
  envelope — opaque external evidence (Sigstore bundle, SLSA provenance, in-toto
  statement, or vendor-specific format) of what code is running behind the
  declared contract. The field enters canonical content, so a change to it
  moves the card `id`; `diffCards()` flags any change as `breaking`.

  `verifyAttestation()` checks the envelope is well-formed and reports whether
  the `type` is one the SDK has a known schema for. Verifying the payload
  against a trust root (Sigstore registry, OIDC, SLSA verifier, etc.) is the
  consumer's responsibility — the SDK cannot certify its own host process.

  Backwards compatible: a card without an attestation hashes identically to a
  0.2-era card.

### Patch Changes

- Updated dependencies [704a89f]
- Updated dependencies [a703d69]
  - @glyphp/types@1.0.0

## 0.2.0

### Minor Changes

- 9236a66: Inert-data hardening — Glyph protocol `0.2`.

  The server now sanitizes every call result before delivery: it strips
  invisible Unicode (the tag block, zero-width characters, bidirectional
  overrides) and C0/C1 control characters, then applies NFKC normalization. The
  `SealedEnvelope` carries an `inspection` report of what was removed, and the
  signed `CallReceipt` commits to it via a new `inspectionHash` field.
  `@glyphp/core` exports a new pure `sanitize()`. `@glyphp/client` exports a
  spotlighting render layer (`renderEnvelope`, `dataPreamble`) that wraps tool
  output in an unforgeable nonce-delimited data block.

  This is a breaking wire change: `PROTOCOL_VERSION` is now `0.2`, and `0.1`
  peers are rejected at handshake with `426 PROTOCOL_VERSION_UNSUPPORTED`.

- fcf5721: Tool update governance.

  A verified card is content-addressed, so a real change to a tool changes its
  id — but the protocol did not yet _govern_ what a consumer does when an
  approved tool changes underneath it. This adds that layer. It is entirely
  additive: no wire-breaking change, `PROTOCOL_VERSION` stays `0.2`.

  `@glyphp/client` — `GlyphClient` accepts a `PinStore`. It verifies every card
  signature, pins an approved `(id, publicKey)` pair per tool, and refuses in
  `call()` any tool that is new, changed, or revoked. New surface: `inspectCard`,
  `approveCard`, `revokeTool`, `inspectLexicon`, `getManifest`, `MemoryPinStore`,
  and the `GlyphVerificationError` / `GlyphNotApprovedError` / `GlyphRevokedError`
  error types.

  `@glyphp/core` — `diffCards()` classifies how two cards differ (breaking vs
  review changes); `signManifest()` / `verifyManifest()` sign and verify update
  manifests.

  `@glyphp/server` — `registerManifest()` publishes a signed `UpdateManifest`,
  served from the new optional `GET /glyphs/:name/manifest` endpoint.

  `@glyphp/cli` — `glyph diff-card <old> <new>` classifies how two cards differ
  and exits non-zero on a breaking change.

  `@glyphp/types` — new `Pin`, `CardDiff`, `CardFieldChange` and `UpdateManifest`
  types, and the `MANIFEST_VERSION` constant.

  The lifecycle, pinning model and update manifest are specified in
  `spec/update-governance.md`.

### Patch Changes

- Updated dependencies [9236a66]
- Updated dependencies [fcf5721]
  - @glyphp/types@0.2.0
