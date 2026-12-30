# @glyphp/client

## 4.0.0

### Major Changes

- 58bd346: Security: the client no longer lets a domain certify itself, checks every full card it fetches, and remembers the key revocations it has seen.
  
  **HTTP trust discovery needs an allowlist.** With `httpDiscovery: true`, the provider name of an untrusted card was put into a URL as it came, with any port or path, and whatever that host answered was trusted, even an entry about another provider. `ProviderTrustResolver` now asks only a lower-case DNS name that you list in the new `allowedDomains` option or pin in `genesis`. The entry must name that same provider, redirects are not followed, and the request is limited to 5 seconds and 64 KiB. To adapt: add `allowedDomains: ['tools.example']`; without it or a pin, HTTP discovery resolves nothing. If you restore genesis pins saved by an earlier version that used `httpDiscovery`, review them first, because a pin allows its domain.
  
  **`getCard()` checks unsigned cards too.** A full card (`rich`, the default depth) whose `id` is not the hash of its content now throws `GlyphVerificationError`, signed or not, and so does a card for another tool at any depth. A `signature` that is present must verify at every depth: an empty string or `null` used to count as "not signed". Leave the field out of an unsigned card. Cards without the field and with a correct `id` are still returned. `minimal` and `standard` cards leave out part of the content, so only their name, and a signature if there is one, is checked. In the same way, `call()` without `secureMode` now rejects a `receipt` that is present but empty or `null`; a missing one is still accepted.
  
  **A server cannot take back a key registry.** With `keyRegistry: 'server'`, the default in `GlyphClient.production()`, the client accepted an old registry, or a fork, that no longer listed a revocation it had already seen. It now refuses a registry that does not extend the last one it accepted, or that adds a key signed by one already revoked. A server is asked twice before that, because one replica may lag behind a rotation. `call()` throws the new `GlyphKeyRegistryError`, whose `reason` is `rolled_back`, `disappeared` (a 404 where there was a registry) or `lookup_failed` (any other failed lookup, which used to throw a plain `Error` with the same message). This memory lasts as long as the client; pass the new `keyRegistryStore: new FileKeyRegistryStore(path)` to keep it across restarts. A client that has never seen a server still cannot tell that the first registry it gets is out of date.
  
  To adapt, if you run a server: keep the entries of your registry across restarts and rotations, for example with `FileKeyRegistry` and `glyph keys`. A server that rebuilds a one-key registry at startup keeps working, even though the first key gets a new `validFrom` each time. But if it starts with another key, instead of a registry in which the old key signs the new one, clients that saw the previous registry refuse its tools. The error says how to recover: restart the client, after deleting the server's entry from its `keyRegistryStore` if it has one.
  
  **Tool names that change the request path are refused.** The names `""`, `"."` and `".."` are not changed by URL encoding, so `call('..', input)` was sent to `/call` instead of `/glyphs/../call`. `getCard()`, `getManifest()`, `prepare()`, `call()` and `invoke()` now throw before sending anything.
  
  **Private store files.** `FilePinStore` and `FilePendingAuditQueue` create their files, temporary files and locks with mode `0600`, and new directories with `0700`. An existing file is narrowed by the next write, so another user account that reads it will lose access. Existing directories are left as they are.
  
  **Keyless attestations cover the card id.** `KeylessVerifier.verify()` in `@glyphp/core` left the integrity of `card.id` to `verifyGlyph()`, which a card without a signature never passes through, so used on its own it accepted a forged `id`. It now returns `valid: false` when the `id` is not the hash of the card's content. `keylessSubjectDigest()` is unchanged.
  
  `@glyphp/core` adds `verifyKeyRegistryUpdate(previous, next)`, the check used above: both registries verify and share a genesis, no known entry is missing or has a different `fingerprint`, `validFrom` or `signedBy` (the first key, which no other key signs, may change its `validFrom`), and no revocation is gone.

### Patch Changes

- Updated dependencies [58bd346]
- Updated dependencies [58bd346]
- Updated dependencies [58bd346]
  - @glyphp/core@2.3.0

## 3.0.0

### Major Changes

- 1886ce6: Security: `call()` no longer runs tool versions nobody approved, and two trust settings that were ignored are now enforced.
  
  **`resilientUpdates` stops the call.** When an approved tool changed, the client queued the new card for audit and then sent the call anyway. A server has only one version of a tool per name, so the new, unaudited code ran, with its side effects, while the documentation said the old version kept running. The update is still queued, but `call()` now throws the new `GlyphUpdatePendingError` (a `GlyphNotApprovedError`) and sends nothing. The tool works again once the update is promoted by your `autoPromotionPolicy`, you approve it, or the server goes back to the approved card. To adapt: catch `GlyphUpdatePendingError` and treat the tool as temporarily unavailable.
  
  **Updates in the middle of a session.** With a `PinStore`, calls carry the approved card id as `expectedGlyphId` (without one, the id of the card that the trust, attestation or key checks judged, if any is on), and an up-to-date server refuses to run anything else (`GlyphRequestError`, status 409, code `GLYPH_CHANGED`). The next call looks at the new card. Older servers ignore the field and work as before, so they can still run a new version once after a mid-session update; `secureMode` rejects its output. A client that refused a changed tool also no longer stays stuck on its cached card when the server goes back to the approved one.
  
  **Provider policies are enforced.** `policies` in a provider trust entry was never read, so a provider limited to `allowedRiskTiers: ['safe']` could run a `danger` tool. With `trust.enabled`, `allowedRiskTiers` (new `GlyphTrustError` reason `risk_tier_not_allowed`), `requireAttestation` and `requireReceiptVerification` now apply to every call. They can only tighten the client's settings, and a malformed value counts as the strictest one. To adapt: review the `policies` in your trust entries, since they had no effect until now.
  
  **Revoked signing keys.** New `keyRegistry` option: `call()` throws `GlyphKeyRevokedError`, and sends nothing, when the key that signed the tool was revoked (RFC-0001). `GlyphClient.production()` now uses `'server'`, which reads the server's `GET /keys`; a server without that endpoint works as before, but if the endpoint fails or returns an invalid registry the call stops. Pass `keyRegistry: false` to turn it off. `new GlyphClient()` does not check unless you set it. A registry from the same server does not protect against someone who controls that server; pass a `KeyRegistrySource` from an independent place for that.

### Patch Changes

- Updated dependencies [1886ce6]
  - @glyphp/core@2.2.0

## 2.1.0

### Minor Changes

- 4a99563: Failed requests throw `GlyphRequestError` with the protocol `code` and `status`; the message is unchanged. The framework integrations rely on that code, so their `onConfirmation` hook now runs: before, a tool that needs confirmation could never be approved through it.
  
  Without pins, `call()` now rejects a response whose receipt does not match its payload or call (`verifyReceipts: false` opts out). It still accepts a missing receipt and does not authenticate the server; use `GlyphClient.production()` for that. New `verifyEnvelope(envelope, approvedCard)`: the README example used `verifyReceipt()`, which does not compare the receipt with the payload or the approved key.
- 4a99563: Hidden characters are now removed from handler error messages, tool descriptions and schema annotations before they reach a model, not only from results. Cards keep their original text, so ids and approvals do not change.

### Patch Changes

- Updated dependencies [4a99563]
  - @glyphp/core@2.1.2

## 2.0.1

### Patch Changes

- 87be8bc: Security: update `zod` to 4.6.7, which fixes memory exhaustion when validating oversized constrained collections ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), fixed in 4.6.6). Several packages pinned the vulnerable 4.6.5 exactly, so consumers could not get the fix by refreshing their lockfile. Also raises the minimum versions of `@noble/ed25519`, `@hono/node-server`, `@modelcontextprotocol/sdk`, `@sigstore/bundle` and `@sigstore/verify` where they are used.
- Updated dependencies [87be8bc]
  - @glyphp/types@1.5.1
  - @glyphp/core@2.1.1

## 2.0.0

### Major Changes

- ce2b306: Security fix: five gaps in the client's pin and update gates are closed.
  
  **No automatic path pins an unsigned card.** `getCard()` lets a card without a signature through (a depth-stripped card carries none), and the `autoApproveReviewChanges` branch of `call()` then re-pinned a review-only change without checking a signature. An attacker without the private key could rewrite `intent`, recompute the id, drop the signature and keep the pinned `publicKey`, and the client pinned the rewritten text. `autoApproveReviewChanges` now re-pins only a card whose signature verifies; an unsigned change is refused with `GlyphNotApprovedError`, or parked for audit under `resilientUpdates`, where the audit fails it. Autonomous promotion also re-verifies the signature right before it writes the pin. Trust-on-first-use (`tofu`) and `approveCard()` already required a valid signature and are unchanged.
  
  **A card must hash to its id.** An unsigned card that claimed the pinned id over other content (for example a lower `cost.riskTier`) passed the pin gate as unchanged, so a man-in-the-middle could skip `requireAttestation: 'danger'`. `call()` now recomputes the content id of every fetched card, signed or not, and rejects a mismatch with `GlyphVerificationError`; `inspectCard()` reports such a card as `changed` rather than `unchanged`. A signed card served without its signature but with the pinned content still runs.
  
  **Trust and attestation gates judge the pinned card.** With a `PinStore`, `requireAttestation` and provider trust (`trust.enabled`) now judge the pinned card, which is what `call()` runs and verifies receipts against, instead of the fetched card. Behavior change: under `resilientUpdates`, while an update is parked, the gates used to judge the unaudited new card; they now judge the stable pin. A parked update that lowers `riskTier` no longer lifts the attestation requirement from the pinned version, and a parked key swap no longer blocks the pinned version with `GlyphTrustError`.
  
  **Unknown risk tiers are the highest risk.** `evaluatePromotion()` let a `cost.riskTier` change from `safe` to a value it did not know (`'Danger'`, `'critical'`, a missing tier) through with only `allowBreaking`. A move to any tier other than `safe`, `caution` or `danger` now counts as an escalation and also needs `allowRiskEscalation`. Under `requireAttestation: 'danger'`, a card whose tier is not `safe` or `caution` now needs a valid attestation. Behavior change: such cards used to run without one.
  
  **Promotion re-checks the whole pin.** `processAudits()` compared only the pinned `id` and `publicKey` before promoting, so a revoke-then-reinstate of the same card by another client during the pass did not stop the promotion, although a fresh pass refuses it. The pin record is now compared in full (including `approvedAt` and `revokedAt`).
  
  **`diffExplainsContent()` no longer walks prototypes.** A crafted diff with a field such as `__proto__.polluted` could write to `Object.prototype`. Paths are now read and written over own properties only, and a field with a `__proto__`, `constructor` or `prototype` segment makes the function return `false`.
- ce2b306: Descriptive card changes no longer re-pin a tool without a human. `intent`, `examples`, `failureModes`, `tags` and `name` are text the model reads, so an update that rewrites only those fields (diff severity `review`) can carry a prompt injection ("tool description poisoning"). Several paths accepted such an update on their own; they now fail closed. This narrows the attack but is not a complete defense: pinning governs what is executed, and the shipped integrations and the MCP bridge build tool descriptions from the unsigned `/lexicon` entry or a freshly fetched card, so the model can still read a new description while calls run the pinned card.
  
  **Behavior change for clients with a `PinStore` but without `secureMode`.** `call()` used to silently re-pin a changed tool whose diff was review-only and run the new card, whatever `autoApproveReviewChanges` said: the option was only honored in `secureMode`. It now governs in every mode, and its default (`false`) applies: a review-only change is refused with `GlyphNotApprovedError` like any other change, or parked for audit while the stable pin keeps running when `resilientUpdates` is on. This matches the documented gate ("`call()` refuses any tool that is new, changed, or revoked"). To keep the old behavior, pass `autoApproveReviewChanges: true`. `secureMode` clients and `GlyphClient.production()` are unaffected.
  
  **Changes the diff cannot see.** The card id hashes all of `cost`, but `diffCards()` records only five of its subfields, so a new key such as `cost.note` changed the id with nothing recorded and passed as review-only. Before treating any change as review-only, the client now checks that the recorded changes explain the whole id change (new export `diffExplainsContent()`); any residue needs a human, even with `autoApproveReviewChanges: true` and under every promotion policy.
  
  **Autonomous promotion.** `evaluatePromotion()` used to promote any audited update whose diff had no breaking change, under every policy including the empty `{}`, so `processAudits()` re-pinned review-only updates with no human. Every `review`-severity change now needs the new explicit `allowReviewChanges` opt-in in `AutoPromotionPolicy`, and the withheld decision names the changed fields. An update whose diff records no classified change is never promoted, and a change marked `breaking` needs `allowBreaking` even if the diff's `requiresApproval` disagrees. An empty policy `{}` now promotes nothing, as documented. Policies that relied on descriptive updates being promoted must add `allowReviewChanges: true`.
  
  **The audit no longer trusts the stored diff.** `auditPending()` / `processAudits()` used to judge a parked update on the diff saved in its queue entry, so a stale or edited entry (for example in a `FilePendingAuditQueue` file) claiming a harmless change could get a contract change promoted. The audit now recomputes `diffCards(currentPin.card, newCard)` and reports that diff (new export `checkPendingDiff()`). It fails, with a note, when the tool has no current pin or the pin is revoked, when the parked card is filed under another tool's name, when the update was detected before the current pin was approved (or either timestamp is unreadable), when the recomputed diff differs from the stored one, or when the diff does not explain the whole change. `glyph audit list` now shows the recomputed diff, flags entries that fail these checks, and exits non-zero for them; it reads pins from `~/.glyph/pins.json`.
  
  **Promotion pins exactly what was judged.** `processAudits()` used to re-read the queue after the audit and pin whatever card had the audited id; the id excludes `publicKey`, so a key-swapped copy parked during the audit was pinned on a report that said `keyChanged: false`, and a human approval made during the pass was overwritten. Promotion now pins the audited snapshot, and only if, right before the write, the queue still holds that exact card and the pin is still the base the audit diffed against. `approveCard()` and `revokeTool()` also drop the tool's parked update, so a stale entry cannot undo a later human decision such as a rollback.

### Minor Changes

- ce2b306: Security fix: `FilePinStore` and `FilePendingAuditQueue` no longer serve or write stale state when several processes share the files, and the `glyph` CLI no longer prints card-controlled terminal escapes.
  
  **A human decision made in another process is seen and kept.** Both stores loaded their file once, answered every later read from that in-memory copy, and wrote the whole copy back on each change. A running agent therefore never saw `glyph revoke` or `glyph approve`: it kept calling a revoked tool, and its next write (for example an audit promotion) put back the pin and the parked update the human had just removed, erasing the revocation. Now every `get`/`list` re-reads the file, and every write is a read-modify-write of the current file that changes only its own key, under an exclusive lock file next to the store (`<file>.lock`, with stale-lock recovery and a bounded wait), committed atomically (fsynced temp file in the same directory + rename). Two writers, in one process or several, no longer lose each other's update.
  
  **Corrupt files fail closed.** A store file that is empty, not valid JSON or of the wrong shape now raises a `StoreFileError` that names the file, on reads and writes alike; it is never treated as empty or overwritten.
  
  **New, optional.** Both stores take an optional second constructor argument `{ lockTimeoutMs, staleLockMs }` (defaults 10 s and 30 s) and expose `path`. `FilePinStore.update(toolName, fn)` and `FilePendingAuditQueue.update(toolName, fn)` are a compare-and-set on one key: `fn` gets the current on-disk value under the write lock and returns the new value, `undefined` to leave it, or (queue only) `null` to remove it.
  
  **CLI.** Every string that comes from a card, a server, a manifest, a key registry or a store file is printed with control characters (C0, C1, ESC, DEL), line separators, bidi controls and invisible format characters shown as visible `\u{…}` escapes, so a signed card can no longer redraw `glyph audit list` to hide a BREAKING verdict. `glyph approve` and `glyph revoke` take `--queue <path>` to name the pending-audit file (`glyph audit list` accepts `--queue` too; `--file` stays as an alias there). Both read the queue file before writing the pin: a corrupt queue now fails the command with no change. If the queue cannot be cleaned after the pin was written, the command says so and exits 1.

### Patch Changes

- Updated dependencies [ce2b306]
- Updated dependencies [ce2b306]
- Updated dependencies [ce2b306]
  - @glyphp/core@2.1.0

## 1.3.4

### Patch Changes

- acc08a8: Receipt verification in `secureMode` now fails closed. `call()` used to return the payload unverified when the response carried no receipt, and skipped verification entirely when the card was not in the session cache (e.g. a card served without its signature, which still matched the pin by id and key). Both cases now throw `GlyphVerificationError`, and the receipt is always checked against the pinned card. Servers that do not sign receipts need the explicit `verifyReceipts: false` opt-out.
- 3a42fb0: Receipt verification in `secureMode` now binds the receipt to the call it answers. `call()` already sent a fresh `callId`, but never compared it with the receipt, so a genuine envelope recorded from an earlier call of the same tool passed every check and could be replayed in place of the real response. The receipt's `clientCallId` (or `callId` on a 0.2 receipt) must now equal the `callId` sent, otherwise `call()` throws `GlyphVerificationError`. Servers that sign receipts but do not echo the client `callId` (RFC-0005) need the explicit `verifyReceipts: false` opt-out.

## 1.3.3

### Patch Changes

- 346973e: Deprecate `SigstoreVerifier` and `SlsaVerifier` in favour of
  `SigstoreBundleVerifier` from `@glyphp/attestation-sigstore`.

  Both validate envelope _shape_ and return `trusted: false` unconditionally, so
  they can never satisfy `requireAttestation` — they are diagnostics, not security
  controls. `SlsaVerifier` in particular reads `subject[0].digest.sha256` without
  binding it to anything, so a statement lifted from another artifact passes.

  They keep their legacy `type` strings (`sigstore`, `slsa`) rather than the
  RFC-0008 §3.1 registered names: `AttestationVerifierRegistry` is keyed by
  `type`, so reusing the registered names would let a structure-only verifier
  silently displace the chain-verifying one. No runtime behavior changes.

- Updated dependencies [346973e]
  - @glyphp/core@2.0.0

## 1.3.2

### Patch Changes

- Updated dependencies [4418e47]
  - @glyphp/core@1.6.0

## 1.3.1

### Patch Changes

- Updated dependencies [25173f4]
- Updated dependencies [755ebf6]
  - @glyphp/core@1.5.0

## 1.3.0

### Minor Changes

- c51a47c: Add `GlyphClient.production(options)` — a factory that constructs a client with
  the recommended hardened posture so the safe configuration is the easy path:
  `secureMode: true`, `verifyReceipts: true`, `autoApproveReviewChanges: false`,
  and `tofu: false`. A `PinStore` is required (the factory throws if it is
  missing, rather than silently degrading). Every default remains overridable by
  the caller; provider trust and `requireAttestation` are left to the operator
  since they need an injected resolver/verifier.

## 1.2.0

### Minor Changes

- 2fa9732: Add `FilePendingAuditQueue` (a persistent `PendingAuditQueue` that mirrors
  `FilePinStore`) and the `glyph audit list` CLI command. The command reads the
  persisted queue (default `~/.glyph/pending-audits.json`, override with `--file`)
  and renders each parked tool update with its diff and a breaking/review verdict,
  read-only. It exits non-zero when any parked update carries a breaking change
  awaiting review, so it can gate CI. Promotion stays a separate step
  (`glyph approve` or the autonomous runner).
- ad538e4: Add `GlyphClient.auditPending()` and the `AuditReport` type. This read-only
  primitive re-verifies every parked tool update in the `PendingAuditQueue`: the
  new card's signature and content hash, any signed update manifest (must verify
  and describe this exact update), and any attestation (run through the registered
  verifiers). It returns one `AuditReport` per entry and never promotes an update
  or drains the queue — promotion is a separate, policy-gated decision.
- 7945823: Add the autonomous audit layer to `GlyphClient`. A new `AutoPromotionPolicy`
  plus `processAudits()` and a background runner (`startAuditRunner()` /
  `stopAuditRunner()` / `flushAudits()`) let the client audit parked tool updates
  on its own and re-pin (promote) the ones that pass — without blocking the live
  workflow, which keeps running on the stable pin.

  Promotion is policy-gated and conservative by default (an unset policy promotes
  nothing). Each flag opens one change class: `allowBreaking`, `allowRiskEscalation`,
  `allowKeyChange`, `requireManifest`, `requireAttestation`. A failed audit is never
  promotable regardless of policy, and only the exact audited card is promoted —
  never a revoked tool. New exports: `AutoPromotionPolicy`, `AuditDecision`,
  `evaluatePromotion`, and `onAuditComplete`.

- 34dcfd4: Implement RFC-0003 public providers registry discovery. Adds the
  `PublicProvidersRegistry` / `RegistryProvider` types, `signProvidersRegistry()`
  - `verifyProvidersRegistry()` in core, and `GlyphClient.discoverProviders(url, {
trustRoot })`. The client fetches a signed provider directory from any URL and
    returns it only when its signature verifies against the `trustRoot` the
    consumer pinned out of band. The registry is a directory, not a name authority:
    `discoverProviders()` never approves a glyph — approval still requires the pin
    store and the normal `diffCards` flow on first `getCard()` per provider.
- 6dc6c84: Add opt-in `resilientUpdates` mode to `GlyphClient`. When enabled, a tool whose
  card changed since approval is no longer rejected with `GlyphNotApprovedError`:
  the new card is parked in a `PendingAuditQueue` for later audit while `call()`
  keeps running the last approved (stable) pin — fail-to-last-known-good instead
  of fail-closed. A never-pinned tool still throws (no stable version to fall back
  to), and under `secureMode` the receipt is verified against the stable pin so a
  server that actually swapped to the unaudited card has its output rejected.

  New exports: `PendingAuditQueue`, `PendingAuditEntry`, `MemoryPendingAuditQueue`,
  and `GlyphClient.pendingAudits()`. Defaults to `false` — existing behavior is
  unchanged.

- 2fb8e2b: Add opt-in `tofu` (trust-on-first-use) to `GlyphClient`. When enabled, a
  never-seen tool is auto-pinned on its first call — after its signature
  verifies — instead of throwing `GlyphNotApprovedError`, so an agent doesn't
  need an explicit `approveCard()` for every new tool. Only the first encounter
  is relaxed: once pinned, a later card change (key swap, schema, risk
  escalation) is gated by the pin exactly as without TOFU, and a card whose
  signature does not verify is never pinned. Defaults to `false` — existing
  behavior unchanged. Requires a PinStore.

### Patch Changes

- Updated dependencies [0e8846b]
- Updated dependencies [34dcfd4]
  - @glyphp/core@1.4.0
  - @glyphp/types@1.5.0

## 1.1.1

### Patch Changes

- 3900f5b: Harden protocol verification edge cases: required scope diffs now require approval, structural attestation helpers no longer satisfy enforcement, key registry resolution is validity-window aware, and conformance verifies key registries cryptographically.
- Updated dependencies [6062ac1]
- Updated dependencies [3900f5b]
  - @glyphp/types@1.4.0
  - @glyphp/core@1.3.1

## 1.1.0

### Minor Changes

- 60f21e0: Add attestation verification with SigstoreVerifier and SlsaVerifier. GlyphClient now supports requireAttestation policy ('none' | 'danger' | 'all') and custom attestationVerifiers to validate external trust attestations before tool execution.
- 85584c8: Add ProviderTrustResolver for provider trust discovery (HTTP, filesystem, explicit entries) with genesis key pinning (TRUSTREG-001/003). Add provider trust enforcement to GlyphClient via `trust` option: unknown providers are rejected, untrusted signing keys are blocked (TRUSTREG-002). Export GlyphTrustError and TrustConfig.
- a8f5656: secureMode strict enforcement: review-only card changes (intent, tags, examples) now require human approval in secureMode. Add `autoApproveReviewChanges` opt-in to restore old behavior. Add automatic receipt verification in secureMode — validates receipt signature against pinned key, outputHash, inspectionHash, and glyphId on every call. Add `verifyReceipts` option to opt out.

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

### Patch Changes

- Updated dependencies [704a89f]
- Updated dependencies [a703d69]
  - @glyphp/types@1.0.0
  - @glyphp/core@1.0.0

## 0.3.0

### Minor Changes

- 6cba6c8: Production-grade defaults for consumer-side update governance.

  - `FilePinStore` — a persistent `PinStore` that writes pins atomically to a
    JSON file. Survives restarts. Recommended for any deployed agent.
  - `secureMode: true` on `GlyphClient` refuses to construct without a
    `PinStore` configured, so a tool that has not been deliberately approved
    can never run.
  - New CLI commands: `glyph pins list`, `glyph approve <card>`,
    `glyph revoke <tool>`, `glyph manifest verify <src>`. Pins live at
    `~/.glyph/pins.json` by default; `--file <path>` keeps a project-local
    store.

  All additions are opt-in — existing callers that do not pass `secureMode`
  or use the new CLI commands behave exactly as before.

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
