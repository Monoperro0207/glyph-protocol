---
'@glyphp/core': minor
'@glyphp/cli': patch
---

Security fix: `diffCards()` now compares every field the card id hashes, so two cards with different ids always produce a non-empty diff that accounts for the whole difference. Before, it compared a hand-kept field list and only five `cost` subfields, so a new key such as `cost.note` changed the id while the diff recorded nothing. The compared fields are now derived from the canonical field list (exported as `CANONICAL_FIELDS`, with the `CanonicalField` type), `cost` is compared over the union of both cards' keys and reported as `cost.<key>`, and `cost` is reported as a whole when either side is not an object or holds a key that cannot be a dotted path (contains `.`, or names an `Object.prototype` member such as `constructor`). A changed field with no severity entry (an unknown `cost` key, `cost` as a whole, a future canonical field) is now `breaking` rather than `review`, so an update that adds, removes or changes an unknown `cost` key requires approval. Existing `field` strings and their order are unchanged.

`glyph audit list` takes `--pins <pin-store-path>` to recompute diffs against a pin store other than `~/.glyph/pins.json`. `glyph approve` and `glyph revoke` now also drop the tool's parked update from the pending-audit queue file (`~/.glyph/pending-audits.json`), so a stale entry no longer lingers after a human decision.
