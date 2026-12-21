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
