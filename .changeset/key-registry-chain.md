---
'@glyphp/core': minor
---

Security fix for the key registry (RFC-0001): the chain of trust is now enforced back to a single genesis key, and key resolution fails closed.

`verifyKeyRegistry()` skipped every entry without `signedBy`, so a registry that added an unrelated key with no `signedBy`, made it `active` and signed the registry with it was accepted. Nothing required a path from the active key to the genesis, and duplicate fingerprints were allowed. `resolveKey()` returned `active` or `retired` for a revoked key when the evaluation time was before `revokedAt` or `revokedAt` could not be parsed, and unparsable `validFrom` or `validUntil` values were ignored.

`verifyKeyRegistry()` now requires exactly one entry without `signedBy`, unique fingerprints, and every other entry signed by its `signedBy` entry with a path back to the genesis (self-signed entries and cycles are rejected). The genesis does not have to be listed first, and a successor of a key that was later revoked still verifies. It returns `false` instead of throwing on malformed input. A new optional `genesisFingerprint` pins the genesis key: `verifyKeyRegistry(registry, { genesisFingerprint })` and `new HttpKeyRegistry(url, { genesisFingerprint })`.

Behavior changes:

- Registries with several entries without `signedBy`, duplicate or unreachable entries, non-hex keys or signatures, or missing required fields are now rejected, so `FileKeyRegistry` and `HttpKeyRegistry` throw for them. Registries written by `glyph keys` are not affected, and signatures are computed as before.
- Public keys in a registry must be lower-case hex (what the SDKs generate), and `resolveKey()` ignores the case of the key it is given.
- `resolveKey()` reports `revoked` for any entry with `revokedAt`, whatever the evaluation time.
- `validFrom` and `validUntil` must be RFC 3339 timestamps with `T` and a `Z` or numeric offset. Otherwise the status is `not-yet-valid` or `expired`. An invalid `at` date never yields `active` or `retired`.

The Python SDK (`glyph-protocol`, versioned separately) got the same changes: `verify_key_registry()` takes a `genesis_fingerprint` keyword argument, and `resolve_key()` takes an optional `at` datetime and now also returns `expired` and `not-yet-valid`.
