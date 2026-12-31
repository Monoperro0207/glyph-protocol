# @glyphp/server

## 2.0.1

### Patch Changes

- b5e42c0: **Identical calls that arrive together run once.** With `dedupeByClientCallId`, two calls with the same glyph, `callId`, input and caller that were sent at the same time both ran the handler; only a retry sent after the first call had finished was replayed. The second call now waits for the first and replays its response. With `requiresConfirmation`, it no longer gets `403 INVALID_CONFIRMATION` for the token the first call used. If the first call fails, nothing is recorded and the waiting call goes through the normal checks and runs on its own.
  
  This holds within one `GlyphServer` in one process. Two replicas that receive identical calls at the same time can still both run the handler, even with a shared `DedupeStore`.

## 2.0.0

### Major Changes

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

### Patch Changes

- Updated dependencies [58bd346]
- Updated dependencies [58bd346]
- Updated dependencies [58bd346]
  - @glyphp/core@2.3.0

## 1.6.0

### Minor Changes

- 1886ce6: `POST /glyphs/:name/call` accepts an optional `expectedGlyphId`: the id of the card the caller approved. If the server now has a different card under that name, it answers `409` with the new code `GLYPH_CHANGED` and does not run the tool, replay a recorded response or use up the confirmation token. Before, a client that had approved one version could not avoid running a newer one deployed since. Calls without the field work as before; a value that is not a string is rejected with `400 VALIDATION_FAILED`.
  
  If you switch on error codes, add `GLYPH_CHANGED`. The published error schema also now lists `CONFIRMATION_BACKLOG_FULL`, `INSUFFICIENT_SCOPE` and `PAYLOAD_TOO_LARGE`, which the server already returned.

### Patch Changes

- Updated dependencies [1886ce6]
  - @glyphp/core@2.2.0

## 1.5.0

### Minor Changes

- 4a99563: Hidden characters are now removed from handler error messages, tool descriptions and schema annotations before they reach a model, not only from results. Cards keep their original text, so ids and approvals do not change.
- 4a99563: `GlyphServer` accepts `hostname`; pass `'127.0.0.1'` for a server only this machine should reach. It warns when it listens beyond this machine without `auth`. Browser POST requests that are not `application/json` are refused, because a web page can send those without a CORS preflight.

### Patch Changes

- Updated dependencies [4a99563]
  - @glyphp/core@2.1.2

## 1.4.5

### Patch Changes

- 87be8bc: Security: update `zod` to 4.6.7, which fixes memory exhaustion when validating oversized constrained collections ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), fixed in 4.6.6). Several packages pinned the vulnerable 4.6.5 exactly, so consumers could not get the fix by refreshing their lockfile. Also raises the minimum versions of `@noble/ed25519`, `@hono/node-server`, `@modelcontextprotocol/sdk`, `@sigstore/bundle` and `@sigstore/verify` where they are used.
- Updated dependencies [87be8bc]
  - @glyphp/types@1.5.1
  - @glyphp/core@2.1.1

## 1.4.4

### Patch Changes

- ce2b306: Security fix: `sanitize()` now removes every Unicode `Default_Ignorable_Code_Point` plus the interlinear annotation controls U+FFF9–FFFB, from a fixed code-point table that is now normative in `spec/protocol.md` §8.3. Before, variation selectors (U+FE00–FE0F, U+E0100–E01EF, the usual way to hide bytes after an emoji), U+2060–2064, the soft hyphen, U+200E/200F, U+061C, U+180E, U+FFF9–FFFB, U+206A–206F and the Hangul fillers reached the model untouched, and NFKC turned U+3164 and U+FFA0 into U+1160, another invisible filler. New removals use the existing finding kinds (`bidi-override` for U+061C and U+200E–200F, `zero-width` for the rest), so no schema or wire change. `GlyphServer` envelopes and their signed `inspection` reports reflect the wider table. Emoji lose U+FE0F (U+200D was already stripped), so they arrive in text presentation. Receipts from older servers still verify; re-running `sanitize()` on a payload from an older server may report further removals.
  
  Second security fix: unpaired surrogates in a string (possible in JavaScript strings and from JSON `\udXXX` escapes) are now replaced with U+FFFD before anything is removed, in strings and in object keys (if two keys become equal, the later one wins). Before, removing a character between a high and a low half joined them into a tag character or variation selector after the pass that should have removed it, so the server signed and delivered it and a second `sanitize()` reported it. The replacement is not a finding, because Go's JSON decoder does it before the Go SDK's `Sanitize` can count it; the TypeScript, Go and Python SDKs now agree on output and report for the same JSON text. Findings are now sorted by path in code point order rather than UTF-16 code-unit order, which changes the report order (and `inspectionHash`) only for paths mixing characters above U+FFFF with U+E000–FFFF. The Go and Python SDKs' `nfkc-normalized` count, previously always 1, is now the number of changed code points, as in the TypeScript reference. `spec/protocol.md` §8.3 now states which parts of the report are identical across SDKs (strip table, surrogate repair) and which follow the runtime's Unicode version (NFKC).
- Updated dependencies [ce2b306]
- Updated dependencies [ce2b306]
- Updated dependencies [ce2b306]
  - @glyphp/core@2.1.0

## 1.4.3

### Patch Changes

- 1824506: Raise the `hono` dependency floor to `^4.13.12`, excluding versions affected by GHSA-hxh3-vqpv-xpqv (hono/jsx XSS in boundary components, fixed in 4.13.7).

## 1.4.2

### Patch Changes

- Updated dependencies [346973e]
  - @glyphp/core@2.0.0

## 1.4.1

### Patch Changes

- Updated dependencies [4418e47]
  - @glyphp/core@1.6.0

## 1.4.0

### Minor Changes

- 0d3149a: Pluggable `ConfirmationStore` and `RateLimitStore` for multi-replica
  deployments. By default both stay in-memory (existing behavior, per process).
  Injecting shared-storage implementations via the new `confirmationStore` /
  `rateLimitStore` server options makes a confirmation ticket issued by one
  replica consumable on another, and the rate limit global instead of per
  process. `MemoryConfirmationStore` / `MemoryRateLimitStore` are exported, and
  `docs/deployment.md` gains a Redis example.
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

- f702300: Production polish from the external audit's minor findings:

  - `/health` and the handshake now report the real package version (was
    hardcoded `0.1.0`).
  - Injectable `logger` option (`GlyphLogger`: info/warn/error, defaults to
    `console`) — all operational output, including the startup publicKey
    notice, goes through it.
  - Opt-in idempotency via `dedupeByClientCallId`: a retried call carrying the
    same client `callId` and identical input replays the recorded response
    instead of re-executing the handler. Keyed on
    `glyph + callId + inputHash`, default TTL 5 minutes, pluggable
    `DedupeStore` (with `MemoryDedupeStore` default) for multi-replica
    deployments.

### Patch Changes

- Updated dependencies [25173f4]
- Updated dependencies [755ebf6]
  - @glyphp/core@1.5.0

## 1.3.2

### Patch Changes

- Updated dependencies [0e8846b]
- Updated dependencies [34dcfd4]
  - @glyphp/core@1.4.0
  - @glyphp/types@1.5.0

## 1.3.1

### Patch Changes

- Updated dependencies [6062ac1]
- Updated dependencies [3900f5b]
  - @glyphp/types@1.4.0
  - @glyphp/core@1.3.1

## 1.3.0

### Minor Changes

- 8ec3e34: Add `strictProduction` option to `GlyphServerOptions`. When `NODE_ENV=production` and `strictProduction: true` (the default in production), the constructor throws if auth, rateLimit, or a stable keyPair/signer are missing. When `strictProduction: false`, only a warning is logged. Non-production environments are unaffected. Update `glyph init production-server` scaffold to include `strictProduction: true`.

### Patch Changes

- Updated dependencies [f34252f]
- Updated dependencies [d868938]
- Updated dependencies [85584c8]
  - @glyphp/core@1.3.0
  - @glyphp/types@1.3.0

## 1.2.0

### Minor Changes

- 1df7009: Add GlyphSigner abstraction and FROST threshold signatures

  - `GlyphSigner` interface abstracts card/manifest/receipt signing
  - `Ed25519Signer` preserves current single-key behavior (default)
  - `FrostSigner` enables M-of-N threshold signing via FROST (RFC 9591)
  - `@myecoria/frost-ed25519-blake2b-wasm` for Zcash Foundation reference impl
  - `GlyphServer` accepts optional `signer: GlyphSigner`, backward compatible

- 44caa8c: **Operational hardening** — three security improvements:

  - **Confirmation backlog limit.** Added `maxPendingConfirmations` option (default 10 000). When the pending confirmation map is full, the server returns `503 CONFIRMATION_BACKLOG_FULL` with a `Retry-After` header. The sweep is now unconditional rather than conditional on reaching a soft threshold.
  - **Body size limit.** Added `maxBodyBytes` option (default 1 MiB). Requests exceeding the limit are rejected with `413 PAYLOAD_TOO_LARGE`. The `readJson()` helper checks `Content-Length` upfront and falls back to a streaming counter when absent.
  - **Constant-time token comparison.** Bearer token checks now use SHA-256 hashing + `crypto.timingSafeEqual` instead of `Array.includes()`, eliminating timing-based token enumeration.

  **Receipt version 0.3.** `callId` is now always server-generated (`randomUUID()` v4). The client-supplied value, if present, is preserved in the new optional `clientCallId` field on `CallReceipt`. `RECEIPT_VERSION` is bumped from `0.2` to `0.3`. See [RFC-0005](../spec/rfcs/RFC-0005-receipt-callid.md).

### Patch Changes

- Updated dependencies [44caa8c]
- Updated dependencies [1df7009]
- Updated dependencies [44caa8c]
  - @glyphp/core@1.2.0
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
  - @glyphp/core@1.1.0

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

### Patch Changes

- Updated dependencies [704a89f]
- Updated dependencies [a703d69]
  - @glyphp/types@1.0.0
  - @glyphp/core@1.0.0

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

- 6d6ec5a: P0 hardening from the external audit.

  `@glyphp/client` — `GlyphClient` now accepts `authToken`, `headers` and a
  `fetch` override in its constructor, so it can talk to a server with bearer-token
  auth enabled (previously impossible with the official client). Glyph names are
  now percent-encoded into request paths.

  `@glyphp/server` — the rate limiter can no longer be bypassed by rotating fake
  bearer tokens: a token only earns its own bucket once it is verified, otherwise
  the request is keyed by IP. A malformed JSON request body now returns a
  `400 MALFORMED_JSON` `GlyphError` instead of an unhandled `500`. `register()`
  throws instead of silently overwriting when a glyph name is already registered.

- 2c64c2d: P1 hardening from the external audit.

  `@glyphp/server` — a glyph handler now receives a `GlyphHandlerContext` with an
  `AbortSignal` that fires when the call exceeds its timeout, so a cooperating
  handler can stop doing real work instead of running on in the background after
  the `504`.

  `@glyphp/adapter-openapi` / `@glyphp/adapter-mcp` — the JSON Schema → Zod
  conversion is now recursive: enums, typed arrays, nested objects and common
  string formats are enforced, instead of only a value's top-level type.

  `@glyphp/cli` — `glyph init` scaffolds `@glyphp/server` at `latest` rather than
  a pinned version that goes stale.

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
  - @glyphp/core@0.2.0
