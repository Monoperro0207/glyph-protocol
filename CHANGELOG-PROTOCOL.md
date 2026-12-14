# Wire Protocol — Changelog

This file tracks **wire-protocol** changes, separate from the per-package
CHANGELOGs in each `packages/*/CHANGELOG.md`. The wire version is the
`PROTOCOL_VERSION` constant in `@glyphp/types` — clients and servers must
agree on it at the handshake.

## 1.0 — 2026-12-14 update: sanitizer covers all default-ignorable code points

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
