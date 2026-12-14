---
"@glyphp/client": minor
---

Autonomous promotion now fails closed for descriptive card changes. `evaluatePromotion()` used to promote any audited update whose diff had no breaking change, under every policy including the empty `{}`, so an update that only rewrote `intent`, `examples`, `failureModes`, `tags` or `name` (text the model reads, and the vehicle for tool description poisoning) was re-pinned by `processAudits()` with no human. Every `review`-severity change now needs the new explicit `allowReviewChanges` opt-in in `AutoPromotionPolicy`, and the withheld decision names the changed fields. An update whose diff records no classified change is never promoted, and a change marked `breaking` needs `allowBreaking` even if the diff's `requiresApproval` disagrees. An empty policy `{}` now promotes nothing, as documented. Policies that relied on descriptive updates being promoted must add `allowReviewChanges: true`.
