# 07 · Resilient tool updates

What happens when a tool your agent already depends on ships a **new card** —
including a malicious one — while the agent is running?

This example runs the whole lifecycle end to end. The same function backs both
the runnable demo and the test, so **what you see narrated is exactly what the
test asserts.**

```bash
pnpm --filter 07-resilient-update demo   # narrated walkthrough
pnpm --filter 07-resilient-update test   # the assertions behind it
```

## The lifecycle

```
 v1 approved & pinned ──> provider ships breaking v2
        │                          │
        │                          ▼
        │                 ┌──────────────────┐
   call() ───────────────>│ fail closed: the  │   the server only has v2 now,
        │                 │ call is not sent  │   so sending it would run code
        │                 │                   │   nobody approved
        │                 └──────────────────┘
        │                          │
        │                          ▼
        │                 ┌──────────────────┐
        │                 │ quarantine: v2    │   the unaudited card is never
        │                 │ parked in the     │   executed and never pinned
        │                 │ audit queue       │   on arrival
        │                 └──────────────────┘
        │                          │
        ▼                          ▼
  autonomous audit  ───>  AutoPromotionPolicy decides
  (signature, diff)              │
                ┌────────────────┼─────────────────┐
                ▼                ▼                  ▼
        default policy:    operator policy:    tampered card:
        promote nothing    promote audited     never promoted,
        (await human)      update, calls       even fully permissive
                           work again
```

## The guarantees it demonstrates

1. **fail closed** — a call that meets the update throws
   `GlyphUpdatePendingError` before anything is sent. A Glyph server has one
   version of a tool per name, so the approved `v1` is not there to be called
   any more. Until the update is promoted or approved, or the provider goes back
   to `v1`, the tool is unavailable: treat the error as a temporary outage of
   that tool.
2. **quarantine** — the new card is parked in a pending-audit queue. It is never
   executed and never pinned on arrival; the pin stays on `v1`.
3. **autonomous audit** — the queued card is re-verified (signature + diff
   classification) on its own. In this demo we `await client.processAudits()`
   for determinism; in production `client.startAuditRunner()` runs the same pass
   in the background each time an update is parked.
4. **policy-gated promotion** — promotion happens only if the audited card
   satisfies the operator's `AutoPromotionPolicy`; the next call then runs with
   no human involved. The **default promotes nothing** — every update waits
   for an explicit `approveCard()`. Here the operator opts in to audited
   breaking changes (`{ allowBreaking: true }`).
   That flag covers breaking changes only: an update that rewrites descriptive
   text the model reads (`intent`, `examples`, `failureModes`, `tags`, `name`)
   also needs `allowReviewChanges`, so a poisoned tool description is never
   re-pinned just because the schema did not move.
5. **tamper rejection** — a forged/altered card fails signature verification and
   is **never promoted, no matter how permissive the policy is.** The gate holds.

## Deeper layer: an update in the middle of a session

The client keeps an approved card in memory, so the provider can also swap the
tool after the client last looked. Two checks cover that window:

- The client names the approved card in every call (`expectedGlyphId`). A server
  that now has another card answers `409 GLYPH_CHANGED` without running the
  handler, and the next `call()` sees the new card and parks it.
- A server older than that field ignores it, and the new handler runs once. In
  `secureMode` its output is rejected, because the signed `CallReceipt` names a
  card other than the pinned one, but its side effects have happened. The next
  `call()` looks at the card again and stops.

See `packages/client/test/expected-glyph.test.ts`.
