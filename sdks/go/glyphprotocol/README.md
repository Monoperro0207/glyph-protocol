# glyphprotocol — Go SDK

Verify Glyph Protocol cards, receipts and key registries from Go.
Implements Glyph Protocol 1.0 with the Go standard library plus
`golang.org/x/text` (Unicode normalization). Requires Go 1.26 or later.

## Install

```bash
go get github.com/Monoperro0207/glyph-protocol/sdks/go/glyphprotocol
```

## Verify a card

```go
import (
    "context"

    "github.com/Monoperro0207/glyph-protocol/sdks/go/glyphprotocol"
)

client := glyphprotocol.NewClient("https://example.com")
card, err := client.GetCard(context.Background(), "refund-payment", "")
if err != nil {
    panic(err)
}
if ok, _ := glyphprotocol.VerifyGlyph(card); !ok {
    panic("card did not verify")
}
```

## Verify a key registry

A server can publish its signing keys at `GET /keys`. Verify the registry
against a pinned genesis fingerprint, then look up the key that signed the card:

```go
registry, err := client.GetKeyRegistry(context.Background())
if err != nil {
    panic(err)
}
if registry == nil {
    panic("server publishes no key registry")
}
if ok, _ := glyphprotocol.VerifyKeyRegistryWithGenesis(registry, genesisFingerprint); !ok {
    panic("key registry did not verify")
}
publicKey, _ := card["publicKey"].(string)
if result := glyphprotocol.ResolveKey(registry, publicKey); result.Status != "active" {
    panic("key is " + result.Status)
}
```

`genesisFingerprint` must come from an independent source, such as your own
configuration or a channel the server does not control. A registry served by
the same server does not protect you against someone who controls that server.
`VerifyKeyRegistry` checks the chain without a pin.

The client does not remember registries. Keep the last one you accepted and
refuse one that does not extend it, which could hide a revocation:

```go
if ok, _ := glyphprotocol.VerifyKeyRegistryUpdate(savedRegistry, registry); !ok {
    panic("key registry was rolled back or replaced")
}
```

A registry extends another when it has the same genesis key and keeps every
earlier entry and revocation, and no new entry is signed by a key already
revoked. Only the genesis entry may change its
`validFrom`, which some servers set again on every start.

`ResolveKey` evaluates the current time and does not verify the registry. Use
`ResolveKeyAt` to evaluate another moment, such as a receipt timestamp, where
`retired` means the key was still within its validity window.

## Compatibility and feature parity

The Go SDK is tested against the canonical test vectors in
`spec/canonical/*-vectors.json` — so a value canonicalized or signed in Go
verifies bit-identical to its TypeScript and Python counterparts.

Receipts use `receiptVersion` 0.3: servers generate the authoritative `callId`,
and callers may pass an optional client correlation id.

Go currently covers protocol verification and client calls. TypeScript-only
features include Provider Trust Resolver enforcement, attestation verifier
plugins/policy gates, and `GlyphServer`.

Run `go test ./...` from this directory to verify.
