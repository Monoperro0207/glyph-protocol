# @glyphp/client

A client for the Glyph Protocol — discover and call glyphs on any Glyph server.

```typescript
import { GlyphClient } from '@glyphp/client'

const client = new GlyphClient({ baseUrl: 'http://localhost:3100' })

// Handshake — negotiates the protocol version and returns the lexicon
const { lexicon } = await client.connect()

// Fetch a glyph card
const card = await client.getCard('greet')

// Call a glyph; `invoke` returns just the payload
const result = await client.invoke('greet', { name: 'Ada' })
```

For a glyph whose card declares `cost.requiresConfirmation`, call `prepare()`
first to obtain a single-use confirmation token, then pass it to `call()`.

## Production posture

`GlyphClient.production(options)` builds a client with the recommended hardened
defaults so the safe configuration is the easy path — `secureMode`,
`verifyReceipts`, no auto-approval of card changes, no trust-on-first-use, and a
check for revoked signing keys. A `PinStore` is **required** (it throws if
missing); every default stays overridable.

```typescript
import { GlyphClient, FilePinStore } from '@glyphp/client'

const client = GlyphClient.production({
  baseUrl: 'https://glyph.example',
  pins: new FilePinStore('./pins.json'),
})
```

## When an approved tool changes

With a `PinStore`, `call()` refuses a tool whose card changed since you approved
it, before sending anything (`GlyphNotApprovedError`, with the `diff`).
`resilientUpdates: true` also parks the new card for audit and throws
`GlyphUpdatePendingError`, so `autoPromotionPolicy` can bring the tool back
without a human. The old version does not keep running: a server has one version
of a tool per name. See
[`examples/07-resilient-update`](https://github.com/Monoperro0207/glyph-protocol/tree/main/examples/07-resilient-update).

An approved card is cached in memory for the life of the client. If the server
is redeployed after that, the call carries the approved id (`expectedGlyphId`)
and the server refuses it with `409 GLYPH_CHANGED` (a `GlyphRequestError`); the
next call fetches the card again and goes through the gate above. Servers older
than that field ignore it and run the new version once. `secureMode` then
rejects the output, but cannot undo its side effects.

## Provider policies

With `trust: { enabled: true }`, the `policies` in a provider's trust entry are
enforced on every call: `allowedRiskTiers`, `requireAttestation` and
`requireReceiptVerification`. They can only tighten the client's own settings.

`new ProviderTrustResolver({ httpDiscovery: true, allowedDomains: ['tools.example'] })`
also looks a provider up at `https://tools.example/.well-known/glyph-trust`. A
domain vouches for itself there, so only domains you list, or whose key you pin
in `genesis`, are asked. Any other provider stays unknown.

## Revoked signing keys

`keyRegistry` makes `call()` refuse a tool signed by a revoked key
(`GlyphKeyRevokedError`) before sending anything:

- `'server'`, the default in `GlyphClient.production()`, reads the server's own
  `GET /keys`. Servers without that endpoint keep working. Any other failure
  stops the call.
- a `KeyRegistrySource` from `@glyphp/core`, such as `HttpKeyRegistry` or
  `FileKeyRegistry`, reads a registry from somewhere else.
- `false`, the default of `new GlyphClient()`, does not check.

With `'server'`, the client remembers the last registry it accepted and refuses
one that does not extend it: an old registry, a fork without a revocation, or a
404 where there was a registry. `call()` then throws `GlyphKeyRegistryError`
with `reason` `'rolled_back'` or `'disappeared'`; other failed lookups have
`'lookup_failed'`. A first key with a new `validFrom`, as in a server that builds
its registry at startup, is accepted; a different first key is not. If the
provider confirms that it started over, the error message says how to make the
client forget the old registry. To keep that memory across restarts, add a file:

```typescript
import { FileKeyRegistryStore, FilePinStore, GlyphClient } from '@glyphp/client'

const client = GlyphClient.production({
  baseUrl: 'https://glyph.example',
  pins: new FilePinStore('./pins.json'),
  keyRegistryStore: new FileKeyRegistryStore('./keys-seen.json'),
})
```

A client that has never seen the server cannot tell that the first registry it
gets is old or forged. A registry served by the tool server therefore helps when
the provider revokes its own key, but does not protect a new client from someone
who controls that server. For that, use an independent source.

## Rendering tool output for an LLM

`renderEnvelope` turns a `SealedEnvelope` into the exact text block to hand a
model. The payload is wrapped in a per-render, cryptographically-random
boundary nonce that untrusted content cannot predict — so a tool result
cannot forge the closing marker and "break out" of the data channel. Emit
`dataPreamble()` once as a trusted system message to explain the convention.

```typescript
import { GlyphClient, renderEnvelope, dataPreamble } from '@glyphp/client'

const envelope = await client.call('search', { q: 'glyph protocol' })

// systemMessage: dataPreamble().content
// toolResult:    the delimited, inert data block
const block = renderEnvelope(envelope, { verify: (e) => Boolean(e.receipt) })
```

This raises the floor against prompt injection; it does not eliminate it. See
`spec/trust.md`.
