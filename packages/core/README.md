# @glyphp/core

The cryptographic and content-addressing core of the Glyph Protocol —
hashing, ed25519 signing, validation, and signed call receipts.

```typescript
import { generateKeyPair, verifyGlyph, verifyReceipt } from '@glyphp/core'

// A stable server identity — reuse it across restarts
const keyPair = generateKeyPair()

// Verify a card's content hash and provenance signature
if (!verifyGlyph(card)) throw new Error('untrusted glyph card')

// Verify a call receipt against its embedded public key
if (!verifyReceipt(receipt)) throw new Error('forged receipt')
```

Also exports `computeGlyphId`, `canonicalHash`, `canonicalize`, `signGlyph`,
`signReceipt`, `toLexiconEntry`, `applyDepth`, and `sealResult`.

`sanitize(value)` is the inert-data step a Glyph server applies to every tool
result: it removes every Unicode default-ignorable code point (tag block,
zero-width and format characters, variation selectors, Hangul fillers, bidi
controls), the interlinear annotation controls and C0/C1 controls (keeping
tab, newline and return) from every string value, applies NFKC, and returns
the cleaned value with a deterministic report of what it removed. The exact
code-point table is normative in
[`spec/protocol.md` §8.3](../../spec/protocol.md#83-inert-data-sanitization).
Emoji lose U+FE0F and U+200D, so they arrive in text presentation.
