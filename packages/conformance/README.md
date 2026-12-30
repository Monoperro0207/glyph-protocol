# @glyphp/conformance

An executable conformance suite for the [Glyph Protocol](../../spec/protocol.md).
Point it at any Glyph server and it reports whether the server matches the spec.

## CLI

```bash
glyph-conformance http://localhost:3100 --level production \
  --auth-token "$TOKEN" \
  --fixture-echo conformance-echo \
  --fixture-requires-confirmation conformance-requires-confirmation \
  --fixture-slow conformance-slow \
  --fixture-invalid-output conformance-invalid-output
```

Exit code `0` if every level passes, `1` otherwise.

## Profiles

| Selection | Levels | A skipped check |
| --- | --- | --- |
| `minimal` | discovery, execution | is allowed and reported |
| `secure` (default) | + security | fails its level |
| `production` | + governance | fails its level |
| `all`, or a list of level names | as given | is allowed and reported |

`secure` and `production` certify controls, so every check in them is
mandatory: you need the four fixture glyphs (`registerFixtures(server)`), bearer
auth, a rate limit, and for `production` a key registry at `GET /keys`. The one
optional check is the update manifest, which the protocol lets a server omit;
a published one must be signed by the key that signed the card.

The rate-limit check sends up to 200 calls while waiting for a `429`. If your
limit per window is higher, raise it with `--rate-limit-burst`.

## Library

```typescript
import { runConformance, formatReport } from '@glyphp/conformance'

const report = await runConformance('http://localhost:3100')
console.log(formatReport(report))
console.log(report.passed) // boolean
```

Pass an in-process handler instead of hitting the network — useful in tests:

```typescript
import { GlyphServer } from '@glyphp/server'

const server = new GlyphServer()
const report = await runConformance('http://glyph', { fetch: server.fetch })
```

## What it checks

Without fixtures the suite only exercises discovery and error handling. With
them it also calls those glyphs, and only those. (With `--auth-token` it also
sends an unreadable, unauthenticated body to `/prepare` and `/call` of one
glyph, which no tool can run on.)

- `/health` reports a protocol version
- the handshake accepts the supported protocol version and returns a valid
  `HandshakeResponse`
- the handshake rejects a version mismatch with `426`
- `/lexicon` returns valid `LexiconEntry` objects
- a glyph card validates against the schema
- a glyph card's signature and content hash verify
- an unknown glyph returns `404 NOT_FOUND` in the `GlyphError` envelope
- the bundled `Sanitization` schema validates representative samples

Response shapes are validated against the JSON Schemas bundled from
[`spec/schemas/`](../../spec/schemas).

With the fixtures, a token and `--level production` it also checks that:

- every receipt is signed by the card's key, for that card, over the payload and
  inspection report that were delivered, and carries the `callId` that was sent
- zero-width, bidi-override and Unicode-tag characters sent to the echo fixture
  do not reach the payload, and a server that reports removals reports all three
- every endpoint except `/health` rejects a request without a token
- the published manifests of the first 25 glyphs are signed by the card key
- the key registry, when published, lists the keys that sign the first 25 cards,
  none of them revoked or expired

### What it does not check

- A server may clean the input before the tool runs. The sanitization check then
  sees a clean payload and cannot tell whether output is sanitized;
  [`04-inert-data`](../../examples/04-inert-data) demonstrates that.
- A receipt's `inputHash`: the protocol does not say whether it covers the input
  as sent or as validated.
- Glyphs after the first 25 in `/lexicon`, for manifests and key registry.
