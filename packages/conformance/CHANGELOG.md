# @glyphp/conformance

## 2.0.0

### Major Changes

- 58bd346: Security: the `secure` and `production` profiles no longer pass a server whose controls were never checked, and the update manifest's signature is now verified.
  
  A server with no auth, no rate limit and no fixtures passed `production`: the security level reported 0 passed, 6 skipped, `pass`. Several checks also accepted a server that lied: `governance.manifest` only checked the JSON shape (a forged signature passed), `execution.call.receipt` did not tie the receipt to the card or to the response, `execution.call.sanitization` sent clean text, `security.auth.required` probed only `/lexicon`, and `governance.keyRegistry` accepted a registry without the card key.
  
  Behavior changes:
  
  - In `secure` (the default when you pass neither `profile` nor `levels`) and `production`, a skipped mandatory check fails its level, and so does a level where nothing passed. Every check is mandatory except `governance.manifest`. Supply the four fixtures, `authToken` (`--auth-token`), a rate-limited server and, for `production`, a key registry at `GET /keys`. The report says what each skipped check needs.
  - `--level secure` and `--level production` now select the profile, with these rules, instead of only its levels. `--level all`, level lists, `minimal` and `levels` without a `profile` allow skips as before.
  - Published update manifests must have a valid signature from the key that signed the card, and must name that glyph and the current card id. The first 25 glyphs are checked, not only the first one.
  - `execution.call.receipt` also requires the card's key, the card's id and name, `outputHash` and `inspectionHash` over what was delivered, and the `callId` that was sent. `inputHash` is not checked.
  - `execution.call.sanitization` sends zero-width, bidi-override and Unicode-tag characters to the echo fixture. They must not reach the payload, and a server that reports removals must report all three.
  - `security.auth.required` requires `401` or `403` without a token, and with a wrong one, on `/handshake`, `/lexicon`, `/keys`, a card, its manifest, `/prepare` and `/call`. `/keys` and the manifest may answer `404` when the server does not have them.
  - New checks: a confirmation token must not work twice (`security.confirmation.singleUse`) or for another input (`security.confirmation.inputBound`).
  - A `429` with `Retry-After` is waited out and retried, up to 5 minutes in a run, so a low rate limit no longer fails other checks.
  - A published key registry must list the keys that sign the cards (first 25 glyphs), and none of them may be revoked, expired or not yet valid. This fails the check in every selection that runs governance.
  - A server with more than 200 calls per rate-limit window needs the new `rateLimitBurst` option (`--rate-limit-burst`).
  - `profile` now takes precedence over `levels`, as documented.
  - The security level runs last, so its rate-limit burst no longer makes the governance checks fail with `429`.
  - The CLI exits with `2` on an unknown level name instead of dropping it, and a run with no levels no longer passes.
  - Text and markdown reports say when checks were skipped. Skipped mandatory checks carry `required: true` in the JSON report.

### Patch Changes

- Updated dependencies [58bd346]
- Updated dependencies [58bd346]
- Updated dependencies [58bd346]
  - @glyphp/core@2.3.0

## 1.0.12

### Patch Changes

- 1886ce6: `POST /glyphs/:name/call` accepts an optional `expectedGlyphId`: the id of the card the caller approved. If the server now has a different card under that name, it answers `409` with the new code `GLYPH_CHANGED` and does not run the tool, replay a recorded response or use up the confirmation token. Before, a client that had approved one version could not avoid running a newer one deployed since. Calls without the field work as before; a value that is not a string is rejected with `400 VALIDATION_FAILED`.
  
  If you switch on error codes, add `GLYPH_CHANGED`. The published error schema also now lists `CONFIRMATION_BACKLOG_FULL`, `INSUFFICIENT_SCOPE` and `PAYLOAD_TOO_LARGE`, which the server already returned.
- Updated dependencies [1886ce6]
  - @glyphp/core@2.2.0

## 1.0.11

### Patch Changes

- Updated dependencies [4a99563]
  - @glyphp/core@2.1.2

## 1.0.10

### Patch Changes

- 87be8bc: Security: update `zod` to 4.6.7, which fixes memory exhaustion when validating oversized constrained collections ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), fixed in 4.6.6). Several packages pinned the vulnerable 4.6.5 exactly, so consumers could not get the fix by refreshing their lockfile. Also raises the minimum versions of `@noble/ed25519`, `@hono/node-server`, `@modelcontextprotocol/sdk`, `@sigstore/bundle` and `@sigstore/verify` where they are used.
- Updated dependencies [87be8bc]
  - @glyphp/types@1.5.1
  - @glyphp/core@2.1.1

## 1.0.9

### Patch Changes

- Updated dependencies [ce2b306]
- Updated dependencies [ce2b306]
- Updated dependencies [ce2b306]
  - @glyphp/core@2.1.0

## 1.0.8

### Patch Changes

- Updated dependencies [346973e]
  - @glyphp/core@2.0.0

## 1.0.7

### Patch Changes

- Updated dependencies [4418e47]
  - @glyphp/core@1.6.0

## 1.0.6

### Patch Changes

- Updated dependencies [25173f4]
- Updated dependencies [755ebf6]
  - @glyphp/core@1.5.0

## 1.0.5

### Patch Changes

- Updated dependencies [0e8846b]
- Updated dependencies [34dcfd4]
  - @glyphp/core@1.4.0
  - @glyphp/types@1.5.0

## 1.0.4

### Patch Changes

- 3900f5b: Harden protocol verification edge cases: required scope diffs now require approval, structural attestation helpers no longer satisfy enforcement, key registry resolution is validity-window aware, and conformance verifies key registries cryptographically.
- Updated dependencies [6062ac1]
- Updated dependencies [3900f5b]
  - @glyphp/types@1.4.0
  - @glyphp/core@1.3.1

## 1.0.3

### Patch Changes

- Updated dependencies [f34252f]
- Updated dependencies [d868938]
- Updated dependencies [85584c8]
  - @glyphp/core@1.3.0
  - @glyphp/types@1.3.0

## 1.0.2

### Patch Changes

- Updated dependencies [44caa8c]
- Updated dependencies [1df7009]
- Updated dependencies [44caa8c]
  - @glyphp/core@1.2.0
  - @glyphp/types@1.2.0

## 1.0.1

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
