---
'@glyphp/core': minor
'@glyphp/server': patch
---

Security fix: `sanitize()` now removes every Unicode `Default_Ignorable_Code_Point` plus the interlinear annotation controls U+FFF9–FFFB, from a fixed code-point table that is now normative in `spec/protocol.md` §8.3. Before, variation selectors (U+FE00–FE0F, U+E0100–E01EF, the usual way to hide bytes after an emoji), U+2060–2064, the soft hyphen, U+200E/200F, U+061C, U+180E, U+FFF9–FFFB, U+206A–206F and the Hangul fillers reached the model untouched, and NFKC turned U+3164 and U+FFA0 into U+1160, another invisible filler. New removals use the existing finding kinds (`bidi-override` for U+061C and U+200E–200F, `zero-width` for the rest), so no schema or wire change. `GlyphServer` envelopes and their signed `inspection` reports reflect the wider table. Emoji lose U+FE0F (U+200D was already stripped), so they arrive in text presentation. Receipts from older servers still verify; re-running `sanitize()` on a payload from an older server may report further removals.
