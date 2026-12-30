# glyph-protocol — Python SDK

Verify Glyph Protocol cards, receipts and key registries from Python, and
call Glyph servers from agent code outside the Node.js ecosystem.

## Install

```bash
pip install glyph-protocol
```

## Verify a card

```python
import httpx
from glyph_protocol import verify_glyph

card = httpx.get("https://example.com/glyphs/refund-payment").json()
assert verify_glyph(card)
```

## Call a glyph

```python
from glyph_protocol import Client

client = Client("https://example.com")
envelope = client.call("greet", {"name": "World"})
print(envelope["payload"])
```

The client raises `GlyphVerificationError` when a card has another name than the
one requested, its signature does not verify or, at depth `rich`, its `id` does
not match its content. It also does so when a response carries a receipt that
does not match its payload or the call. That proves consistency, not who
answered: a missing receipt is accepted, and any key may have signed one.

## Run only approved tools

`Client.production()` holds every call to a card you approved:

```python
from glyph_protocol import Client, FilePinStore

client = Client.production("https://example.com", pin_store=FilePinStore("pins.json"))

card = client.get_card("greet")  # review it, then approve it once:
client.approve_card(card)

envelope = client.call("greet", {"name": "World"})
```

| Raised by `call()` | When | Tool ran? |
|---|---|---|
| `GlyphNotApprovedError` | The tool has no pin (`status` is `new`), or its id or public key differs from the pin (`changed`) | No |
| `GlyphRevokedError` | Its pin has a `revoked_at` | No |
| `GlyphKeyRevokedError` | The server lists the signing key as revoked at `GET /keys` | No |
| `GlyphKeyRegistryError` | That registry cannot be checked, or went back on what it said before (see `reason`) | No |
| `GlyphVerificationError` | The card is unsigned or does not verify | No |
| `GlyphVerificationError` | The receipt is missing, or does not match the pinned key and card, the payload or the call | Yes, so do not retry it blindly |

HTTP errors are still `httpx.HTTPStatusError`. A 409 with the code
`GLYPH_CHANGED` means the tool changed after the client last looked, and did not
run. The receipt's `inputHash` is not checked, because servers apply defaults to
the input before hashing it.

`production()` is `Client(...)` with `secure_mode=True` and
`key_registry="server"`. With `pin_store` alone, unapproved tools are refused,
but receipts are only checked for consistency.

## Remember key revocations

`get_key_registry()` verifies the registry and, for the life of the client,
raises `GlyphKeyRegistryError` for one that does not extend the last one it
accepted, or for a later 404. To remember across restarts, store the registry
and compare it yourself:

```python
from glyph_protocol import verify_key_registry_update

registry = client.get_key_registry()
if registry is None or not verify_key_registry_update(saved_registry, registry):
    raise SystemExit("the key registry was rolled back or replaced")
```

A registry extends another when it has the same genesis key and keeps every
earlier entry and revocation, and no new entry is signed by a key already
revoked. Only the genesis entry may change its `validFrom`,
which some servers set again on every start.

## Compatibility and feature parity

This SDK targets **Glyph Protocol 1.0** and is tested against the canonical
test vectors under `spec/canonical/` in the main repo — so a value canonicalized
or signed in Python verifies bit-identical to its TypeScript and Go counterparts.

Receipts use `receiptVersion` 0.3: servers generate the authoritative `callId`,
and callers may pass an optional client correlation id.

Python currently covers protocol verification and client calls, with pins,
receipts and key revocation. Not covered, TypeScript only:

- diffs between an approved card and a changed one, and automatic approval
  (`autoApproveReviewChanges`, `tofu`);
- signed update manifests, update audits and `resilientUpdates`;
- Provider Trust Resolver enforcement and provider policies;
- attestation verifier plugins and policy gates;
- key registries from a source other than the server being called;
- `GlyphServer`.

See `spec/protocol.md` and `spec/rfcs/RFC-0001-key-registry.md` for the
normative protocol.
