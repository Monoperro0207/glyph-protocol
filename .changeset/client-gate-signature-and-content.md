---
'@glyphp/client': major
---

Security fix: five gaps in the client's pin and update gates are closed.

**No automatic path pins an unsigned card.** `getCard()` lets a card without a signature through (a depth-stripped card carries none), and the `autoApproveReviewChanges` branch of `call()` then re-pinned a review-only change without checking a signature. An attacker without the private key could rewrite `intent`, recompute the id, drop the signature and keep the pinned `publicKey`, and the client pinned the rewritten text. `autoApproveReviewChanges` now re-pins only a card whose signature verifies; an unsigned change is refused with `GlyphNotApprovedError`, or parked for audit under `resilientUpdates`, where the audit fails it. Autonomous promotion also re-verifies the signature right before it writes the pin. Trust-on-first-use (`tofu`) and `approveCard()` already required a valid signature and are unchanged.

**A card must hash to its id.** An unsigned card that claimed the pinned id over other content (for example a lower `cost.riskTier`) passed the pin gate as unchanged, so a man-in-the-middle could skip `requireAttestation: 'danger'`. `call()` now recomputes the content id of every fetched card, signed or not, and rejects a mismatch with `GlyphVerificationError`; `inspectCard()` reports such a card as `changed` rather than `unchanged`. A signed card served without its signature but with the pinned content still runs.

**Trust and attestation gates judge the pinned card.** With a `PinStore`, `requireAttestation` and provider trust (`trust.enabled`) now judge the pinned card, which is what `call()` runs and verifies receipts against, instead of the fetched card. Behavior change: under `resilientUpdates`, while an update is parked, the gates used to judge the unaudited new card; they now judge the stable pin. A parked update that lowers `riskTier` no longer lifts the attestation requirement from the pinned version, and a parked key swap no longer blocks the pinned version with `GlyphTrustError`.

**Unknown risk tiers are the highest risk.** `evaluatePromotion()` let a `cost.riskTier` change from `safe` to a value it did not know (`'Danger'`, `'critical'`, a missing tier) through with only `allowBreaking`. A move to any tier other than `safe`, `caution` or `danger` now counts as an escalation and also needs `allowRiskEscalation`. Under `requireAttestation: 'danger'`, a card whose tier is not `safe` or `caution` now needs a valid attestation. Behavior change: such cards used to run without one.

**Promotion re-checks the whole pin.** `processAudits()` compared only the pinned `id` and `publicKey` before promoting, so a revoke-then-reinstate of the same card by another client during the pass did not stop the promotion, although a fresh pass refuses it. The pin record is now compared in full (including `approvedAt` and `revokedAt`).

**`diffExplainsContent()` no longer walks prototypes.** A crafted diff with a field such as `__proto__.polluted` could write to `Object.prototype`. Paths are now read and written over own properties only, and a field with a `__proto__`, `constructor` or `prototype` segment makes the function return `false`.
