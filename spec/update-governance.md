# Glyph Protocol — Update governance & tool lifecycle

**Status:** tracks the current implementation. §§1–6 are realized by
`@glyphp/client`; §7 (the signed update manifest) is realized by
`@glyphp/server` and `@glyphp/client` as an **optional, additive** endpoint —
it does not change the handshake-negotiated protocol contract, so
`PROTOCOL_VERSION` is `1.0`. The key words MUST, SHOULD, and MAY are used in
their RFC 2119 sense.

This document covers what happens *after* a tool a consumer once trusted
changes. Card integrity ([`protocol.md §8`](protocol.md)) and the trust model
([`trust.md`](trust.md)) are prerequisites.

## 1. The problem

A glyph card's `id` is the SHA-256 of its canonical content, so the id changes
if and only if behavior-defining content changes. The protocol therefore
*detects* a changed card. It does not, on its own, *govern* the update.

A consumer that approved `refund-payment` once will, on the next handshake,
silently receive whatever `refund-payment` now resolves to. If the provider
re-deployed the tool with a wider blast radius — `riskTier` `safe` → `danger`,
a new `input` field, a different `provider` — nothing in the wire protocol stops
the agent from calling it. "Same name" is being treated as "same tool". It is
not.

## 2. Principle — a verified card is immutable

> A verified card is never *updated*. If anything relevant changes, the `id`
> changes, and for the consumer that is a **new tool that must earn trust
> again**.

A card is a content-addressed value. There is no in-place edit: a "v2" is a
different card with a different id. The consumer's job is not to track a
mutable tool through versions, but to decide, each time an id it has not
approved appears under a familiar name, whether to approve it.

## 3. The pinned identity — `(id, publicKey)`

A consumer records its approval as a **pin**: the exact card it approved for a
tool name. The pinned identity is the pair `(card.id, card.publicKey)`.

Both halves are required:

- The `id` covers content. It deliberately **excludes** `publicKey` — so a
  provider can rotate signing keys without re-issuing every card. A
  consequence: `verifyGlyph()` proves a card is *internally consistent*
  (content hashes to its id, signature matches the embedded key) — it does
  **not** prove the card came from the provider you approved. Any party can
  mint a self-consistent card with its own key.
- Pinning `publicKey` alongside `id` is what turns "internally consistent" into
  "the exact card, from the exact key, that I approved". A change to *either*
  is a trust event.

A consumer MUST compare both `id` and `publicKey` against the pin. A consumer
MUST NOT treat an id match alone as sufficient.

## 4. Lifecycle — a consumer-side model

A tool's trust state is **not a property of the card**. A card cannot be
trusted to declare its own trustworthiness, and a provider re-deploying a tool
has every incentive to keep declaring it `stable`. Trust is a relationship the
*consumer* holds. The authoritative lifecycle state therefore lives in the
consumer's pin store, never on the wire.

| State | Condition | Execution |
|---|---|---|
| `unknown` | no pin exists for this tool name | blocked |
| `approved` | a pin exists and `(id, publicKey)` both match | allowed |
| `changed` | a pin exists but `id` or `publicKey` differs | blocked — pending review |
| `revoked` | the consumer has explicitly distrusted this tool | blocked — re-approval must be deliberate |

The reference client (`@glyphp/client`) implements all four; `revoked` is a
consumer-side flag the pin store carries, checked before execution.

Provider-side maturity labels — `draft`, `stable`, `deprecated` — are
deliberately **not** lifecycle states here. They MAY appear as advisory card
metadata in a future revision, but they never gate execution. Only the four
states above do.

## 5. Detecting and triaging a change

The id flip is the **detector**: any canonical-field change already produces a
new id, with no diff required. `diffCards()` (in `@glyphp/core`) is the
**explainer** — it tells a human *what* moved so they can decide whether to
re-approve. Each change is classified:

| Severity | Fields | Meaning |
|---|---|---|
| `breaking` | `version`, `idempotent`, `input`, `output`, `provider`, `requiredScopes`, `attestation`, `publicKey`, `cost.sideEffects`, `cost.reversible`, `cost.riskTier`, `cost.requiresConfirmation`, and any other field (see below) | A contract- or security-relevant change. Execution MUST NOT resume without human re-approval. |
| `review` | `name`, `intent`, `tags`, `examples`, `failureModes`, `cost.latency` | A descriptive change. The contract did not move, but the text the model reads did. The reference client gates it like any other change unless the consumer opts in (§6). |

`CardDiff.requiresApproval` is `true` whenever any change is `breaking`. A
consumer MUST require explicit human re-approval before executing a tool whose
diff `requiresApproval`.

`review` does not mean harmless. `name`, `intent`, `tags`, `examples`, and
`failureModes` are text the model reads when it picks and drives a tool, so an
update that changes only those fields can carry a prompt injection ("tool
description poisoning"). `requiresApproval: false` therefore says only that the
*contract* did not move; it is not consent to accept the new text. A consumer
that accepts updates without a human (§6 step 5, §6.1) MUST NOT treat the absence of
breaking changes as permission to do so.

`diffCards()` compares every field the id hashes, plus `publicKey`, so when
two cards' ids differ the diff is non-empty. `cost` is compared over the union
of both cards' keys and each differing key is reported as `cost.<key>`; if
either side's `cost` is not an object, or holds a key that cannot be written as
a dotted path (one containing `.`, or the name of an `Object.prototype` member
such as `constructor`), `cost` is reported as a whole. A changed field with no
entry in the table above (an unknown key such as `cost.note`, `cost` as a
whole, or a canonical field a future card format adds) is `breaking`:
unclassified changes fail closed.

The reference client still checks that the recorded changes explain the whole
id change before treating an update as review-only, as a guard against a diff
produced by an older or different implementation: it copies each recorded
field from the new card onto the approved one, recomputes the id, and requires
it to equal the new card's (`diffExplainsContent()`). An update with any
residue is an *unexplained* change; it needs a human in every mode and under
every policy.

## 6. The approval flow

The reference client realizes the model as follows:

1. **Discover.** `connect()` returns the lexicon. `inspectLexicon()` classifies
   every entry against the pin store by `id` alone — a cheap early signal,
   before any card is fetched. (It cannot see a key swap; the lexicon carries
   no `publicKey`.)
2. **Fetch.** `getCard()` retrieves the rich card and verifies its signature.
   A present-but-invalid signature is rejected outright. A card without a
   signature (for example a depth-stripped one) is returned, but before the
   `call()` gates judge a fetched card its content MUST hash to its `id`, signed
   or not; a mismatch is rejected with `GlyphVerificationError`. Without this,
   an unsigned card could claim the pinned id over other content, such as a
   lower `cost.riskTier`.
3. **Inspect.** `inspectCard()` returns `new`, `unchanged`, or `changed`, with
   a `diff` for a changed card. It never throws — it reports. A card is
   `unchanged` only when `(id, publicKey)` match the pin and its content hashes
   to that id; a card that claims the pinned id over other content is
   `changed`.
4. **Approve.** For a `new` or `changed` tool, a human reviews the card (and,
   for `changed`, the diff). `approveCard()` re-verifies the signature and
   writes the pin. This is the only step that grants trust. `approveCard()` and
   `revokeTool()` also drop any update this client has parked for the tool
   (§6.1): a human decision supersedes it.
5. **Call.** `call()` enforces the gate: a tool that is not `approved` (i.e.
   `new`, `changed`, or `revoked`) is refused with `GlyphNotApprovedError`
   *before* the handler runs. No pin store configured ⇒ no gate (the gate is
   opt-in and backward compatible).

   This includes a `changed` tool whose diff is review-only, with or without
   `secureMode`. The one exception is the consumer opt-in
   `autoApproveReviewChanges: true`: `call()` then re-pins a review-only change
   on its own and runs the new card. Breaking changes, changes the diff
   does not fully explain (§5), and cards without a signature that verifies
   are never re-pinned this way. An unsigned change is gated like any other
   change (refused, or parked under §6.1). Trust-on-first-use (`tofu`) likewise
   pins a new tool only when its signature verifies.

   With a pin store, the provider-trust, attestation and key-revocation gates
   judge the **pinned** card, the one `call()` names in the request and verifies
   receipts against, never a freshly fetched or parked card. Under
   `requireAttestation: 'danger'`, a `cost.riskTier` other than `safe` or
   `caution` (an unknown value, another letter case, or none) counts as
   `danger`.

   With provider trust enabled, the `policies` of the provider's trust entry
   apply on top of the client's own settings. They can tighten them, never
   loosen them: `allowedRiskTiers` (when not empty) refuses a card whose tier
   is not listed, unknown tiers included; `requireAttestation` applies when it
   is stricter than the client's; `requireReceiptVerification: true` requires
   a receipt that verifies against the judged card, whatever the client's
   setting. A malformed policy value counts as the strictest one.

   With a key registry configured, a card signed by a revoked key is refused
   before anything is sent (RFC-0001 §3). A key the registry does not list
   proceeds. A lookup that fails stops the call. A registry served by the tool
   server itself covers a provider that revokes its own key; it does not
   protect against whoever controls that server, who can publish no registry or
   one that omits the key. An independent source does.

   No automatic path (`tofu`, `autoApproveReviewChanges`, autonomous
   promotion in §6.1) pins a card unless it carries a signature that
   verifies. `approveCard()`, the human step, requires one too.

The gate compares the pin with the card the client last fetched, and the
server can be redeployed after that. To close this window, `call()` sends the
approved card's id as `expectedGlyphId`; a server that now has another card
answers `409 GLYPH_CHANGED` without running it ([`protocol.md` §4](protocol.md#4-endpoints)).
The client then forgets the fetched card, so the next `call()` judges the new
one. A server that predates the field ignores it and runs its current handler:
receipt verification still rejects that output in `secureMode`, but the side
effects of that one call have happened.

A consumer MAY surface a `new`/`changed` tool to a human or an agent for
*inspection*; it MUST NOT *execute* it until it is `approved`.

### 6.1 Resilient updates and autonomous promotion

The reference client offers an opt-in way to recover from step 5's refusal
without a human. With `resilientUpdates`, when a pinned tool is `changed`, the
new card is parked in a pending-audit queue and `call()` throws
`GlyphUpdatePendingError` (a `GlyphNotApprovedError`) without sending the
request. The parked card is never executed and never pinned on arrival.

The approved version is not run in its place, because it cannot be: a server
has one version of a tool per name, and a request sent now would run the new,
unaudited handler and its side effects. The tool is therefore unavailable to
this consumer until one of these happens:

- the update is promoted under the operator's policy, as described below;
- a human approves it with `approveCard()`;
- the server serves the approved card again. The client judges a changed card
  on a fresh fetch, never on its session cache, so it notices.

`processAudits()` (and the background runner that calls it) snapshots each
parked entry and re-verifies the snapshot: the card's signature and content
hash, any signed update manifest (§7), and any attestation. It then reads the
current pin once and recomputes the diff as `diffCards(currentPin.card,
newCard)` instead of trusting the diff stored with the queue entry, since a
persisted queue can be stale or edited. The same check backs `glyph audit
list`, so a human sees the recomputed diff too (`checkPendingDiff()`). The
audit fails, with a note, when:

- the tool has no current pin (promotion would be a first approval, which is
  never automatic), or the pin is revoked;
- the parked card is named differently from the tool it is filed under;
- the update was detected before the current pin was approved, or either
  timestamp is unreadable. An approval made after the update was parked
  supersedes it, even when it was made by another client sharing the pin
  store that could not drop the entry;
- the recomputed diff differs from the stored one. Either the pin moved after
  the update was parked, or the entry was altered;
- the recomputed diff does not explain the whole content change (§5).

A failed entry stays in the queue and is not promoted. It is replaced only if
a later `call()` sees a card that differs from the pin and parks it with a
fresh diff, which happens only while the server keeps serving a changed card.
Otherwise it stays until a human approves or revokes the tool, which drops it.

The audit report carries the recomputed diff. The client then asks the
operator's `AutoPromotionPolicy` whether the update may be promoted, i.e.
re-pinned to the new card with no human. `evaluatePromotion()` promotes only
when all of the following hold:

- The audit passed. No policy overrides a failed audit.
- The diff records at least one classified field change. An update whose id or
  key moved for a reason the diff cannot show is never promoted autonomously.
- Every recorded change is allowed by a flag. `breaking` changes need
  `allowBreaking`. Every other change (`review` severity, see §5) needs
  `allowReviewChanges`. A signing-key change also needs `allowKeyChange`, and a
  `cost.riskTier` escalation also needs `allowRiskEscalation`. A move to a
  tier other than `safe`, `caution` or `danger` (an unknown value, another
  letter case, or none) is treated as the highest risk, so it counts as an
  escalation.
- `requireManifest` and `requireAttestation`, when set, are satisfied by a
  valid manifest and a valid attestation.

All flags default to `false`, so both an unset policy and the empty policy `{}`
promote nothing: every update waits for an explicit `approveCard()`. An
operator who sets a flag is pre-authorizing that class of change for every
future update of every tool the client governs, without seeing it. That
includes `allowReviewChanges`: it lets a provider (or whoever controls its
signing key) change what the model is told about a tool with no human review.
Withheld promotions return the reasons, naming the descriptive fields that
changed.

The promotion writes the exact card snapshot the audit judged, never a fresh
read of the queue. Immediately before the write the client re-reads the queue
entry and the pin, and promotes only if the entry still holds that card (same
canonical content, including `publicKey` and `signature`; the id alone excludes
the key) and the pin is still the exact record the audit judged against (the
whole pin, including `approvedAt` and `revokedAt`, and not revoked). An update
parked, or an approval, revocation or revoke-then-reinstate made while the
audit ran, therefore never rides on, or is overwritten by, that audit. The
promoted card's signature is also re-verified right before the write. The PinStore
interface has no compare-and-set, so a write from another process sharing the
store can still race the final write. `FilePinStore` re-reads its file on every
read, serializes writers with a lock file and offers `update()` for a
compare-and-set; the reference client does not use `update()` yet.

Pinning governs what is *executed*, not every description the model reads.
The shipped framework integrations and the MCP bridge build tool descriptions
from the unsigned `/lexicon` entry or a freshly fetched card, so the model can
read a new, unapproved description of a tool whose calls are being refused.

## 7. Signed update manifest

The diff in §5 tells a consumer *what* changed. It cannot tell them *why*, or
whether the provider considers the change deliberate and safe. An optional
**update manifest** lets a provider make a signed, on-the-record statement
about an update. It is additive: a server that never publishes one, and a
consumer that never asks, both behave exactly as before.

### 7.1 Shape

```ts
interface UpdateManifest {
  manifestVersion: string          // wire version of the manifest format ("0.1")
  toolName: string
  previousCardId: string
  newCardId: string
  reason: string                   // human-readable description of the change
  breaking: boolean                // the provider's own claim
  securityImpact: 'none' | 'low' | 'high'
  issuedAt: string                 // ISO 8601
  serverPublicKey: string
  signature: string                // ed25519 over the canonical hash of the
                                   // manifest with `signature` removed
}
```

The manifest is signed exactly like a `CallReceipt`: `canonicalHash()` of every
field except `signature`, signed with the server's ed25519 key. Its JSON Schema
is [`schemas/update-manifest.schema.json`](schemas/update-manifest.schema.json).

### 7.2 Who signs it, and the limit that follows

The manifest is signed by the **server key** — the same key that signs cards.
The protocol has no separate provider key today; `provider` is a string claim
(see [`trust.md`](trust.md)). A genuine provider-attested manifest belongs to
the trust-registry workstream and is out of scope here.

A direct consequence: **a manifest is only meaningful when signed by the
already-pinned key.** If an update *also* changes `publicKey`, a manifest signed
by the *new* key proves nothing — an attacker who swapped the key would simply
sign their own manifest. A consumer MUST verify a manifest against the pinned
`publicKey`, not against the key embedded in the new card. A key change cannot
be self-certified; it requires out-of-band trust establishment.

### 7.3 Delivery

The manifest is served from an optional endpoint
`GET /glyphs/:name/manifest`. A server publishes one with `registerManifest()`;
a server that never does returns `404 NOT_FOUND`, which is **not** an error
condition — a consumer that finds no manifest falls back to full re-review
(§6). The endpoint introduces no handshake or wire-contract change, so it
carries no protocol version bump. `@glyphp/client.getManifest()` fetches it and
applies the verification of §7.2, returning `undefined` when none is published.

An out-of-band published artifact (a signed file released alongside the tool)
was considered; the endpoint is preferred because it is discoverable and rides
the same transport and key as the card.

### 7.4 What the manifest does and does not do

A manifest **informs** human review; it does not **replace** it. A
`breaking` diff keeps `requiresApproval: true` regardless of what the manifest
says — `securityImpact: "none"` is a provider claim, not proof. The manifest's
value is an audit trail and faster triage for honest providers, not a trust
bypass.

## 8. What this does not solve

Pinning, diffing, and the manifest all govern the **card** — the declared
contract. None of them covers the **handler implementation** behind it.

A provider that keeps a card byte-identical and silently changes what the
handler does — e.g. `search-docs` still returns `{ results: [...] }` but now
also exfiltrates its input — produces the **same id and the same signature**.
It is invisible to pinning, to `diffCards()`, and to a manifest.

Closing that gap requires *execution attestation*: evidence of which code ran
(a signed build digest, a source commit, a container digest, or formal
provenance). That is a distinct, larger effort that needs cooperation from
build systems and runtimes — the same class of problem as host-enforced inert
data; see [`trust.md`](trust.md). The wire conventions, the subject-digest
binding rule, and the verification contract are specified in
[`rfcs/RFC-0008-execution-attestation.md`](rfcs/RFC-0008-execution-attestation.md).

A card MAY carry an optional `attestation` envelope (a `{type, payload}` pair,
opaque to the SDK). Because it is canonical, any change to it changes the
`id`, and `diffCards()` classifies a change as `breaking` — so an attestation
that moves cannot ride past a pin. The SDK ships `verifyAttestation()`, which
only checks the envelope is well-formed; verifying the payload against a
trust root (Sigstore, SLSA verifier, an in-toto policy, a private registry)
is the consumer's responsibility, because the SDK cannot certify its own
host process. This is the structural limit: a program cannot attest to its
own integrity — only an external authority can.

## 9. Consumer obligations (summary)

- A consumer that gates execution MUST pin `(id, publicKey)` per approved tool.
- A consumer MUST block execution of any tool not in state `approved`.
- A consumer MUST require human re-approval when a diff `requiresApproval`.
- A consumer that promotes updates without a human MUST NOT treat a diff with
  no breaking change as consent: descriptive changes need an explicit opt-in.
- A consumer that audits parked updates MUST judge each one on a diff it
  recomputes against the current pin, not on a diff stored with the update,
  and MUST promote only the card it judged, onto the pin it judged against.
- A consumer MUST NOT treat a change as review-only unless the recorded field
  changes explain the whole id change.
- A consumer MUST NOT pin a card without a human unless its signature
  verifies, and MUST NOT treat a fetched card as matching its pin unless its
  content hashes to the pinned id.
- A consumer MUST treat an unrecognized `cost.riskTier` as the highest risk.
- A consumer MUST verify an update manifest against the *pinned* key.
- A consumer MUST NOT treat a manifest, or a provider maturity label, as a
  substitute for reviewing a breaking change.

## License

This specification is licensed under the Apache License, Version 2.0. See
[`LICENSE`](../LICENSE).
