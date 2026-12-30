---
'@glyphp/client': major
'@glyphp/core': minor
---

Security: the client no longer lets a domain certify itself, checks every full card it fetches, and remembers the key revocations it has seen.

**HTTP trust discovery needs an allowlist.** With `httpDiscovery: true`, the provider name of an untrusted card was put into a URL as it came, with any port or path, and whatever that host answered was trusted, even an entry about another provider. `ProviderTrustResolver` now asks only a lower-case DNS name that you list in the new `allowedDomains` option or pin in `genesis`. The entry must name that same provider, redirects are not followed, and the request is limited to 5 seconds and 64 KiB. To adapt: add `allowedDomains: ['tools.example']`; without it or a pin, HTTP discovery resolves nothing. If you restore genesis pins saved by an earlier version that used `httpDiscovery`, review them first, because a pin allows its domain.

**`getCard()` checks unsigned cards too.** A full card (`rich`, the default depth) whose `id` is not the hash of its content now throws `GlyphVerificationError`, signed or not, and so does a card for another tool at any depth. A `signature` that is present must verify at every depth: an empty string or `null` used to count as "not signed". Leave the field out of an unsigned card. Cards without the field and with a correct `id` are still returned. `minimal` and `standard` cards leave out part of the content, so only their name, and a signature if there is one, is checked. In the same way, `call()` without `secureMode` now rejects a `receipt` that is present but empty or `null`; a missing one is still accepted.

**A server cannot take back a key registry.** With `keyRegistry: 'server'`, the default in `GlyphClient.production()`, the client accepted an old registry, or a fork, that no longer listed a revocation it had already seen. It now refuses a registry that does not extend the last one it accepted. `call()` throws the new `GlyphKeyRegistryError`, whose `reason` is `rolled_back`, `disappeared` (a 404 where there was a registry) or `lookup_failed` (any other failed lookup, which used to throw a plain `Error` with the same message). This memory lasts as long as the client; pass the new `keyRegistryStore: new FileKeyRegistryStore(path)` to keep it across restarts. A client that has never seen a server still cannot tell that the first registry it gets is out of date.

To adapt, if you run a server: keep the entries of your registry across restarts and rotations, for example with `FileKeyRegistry` and `glyph keys`. A server that rebuilds a one-key registry at startup keeps working, even though the first key gets a new `validFrom` each time. But if it starts with another key, instead of a registry in which the old key signs the new one, clients that saw the previous registry refuse its tools. The error says how to recover: restart the client, after deleting the server's entry from its `keyRegistryStore` if it has one.

**Tool names that change the request path are refused.** The names `""`, `"."` and `".."` are not changed by URL encoding, so `call('..', input)` was sent to `/call` instead of `/glyphs/../call`. `getCard()`, `getManifest()`, `prepare()`, `call()` and `invoke()` now throw before sending anything.

**Private store files.** `FilePinStore` and `FilePendingAuditQueue` create their files, temporary files and locks with mode `0600`, and new directories with `0700`. An existing file is narrowed by the next write, so another user account that reads it will lose access. Existing directories are left as they are.

**Keyless attestations cover the card id.** `KeylessVerifier.verify()` in `@glyphp/core` left the integrity of `card.id` to `verifyGlyph()`, which a card without a signature never passes through, so used on its own it accepted a forged `id`. It now returns `valid: false` when the `id` is not the hash of the card's content. `keylessSubjectDigest()` is unchanged.

`@glyphp/core` adds `verifyKeyRegistryUpdate(previous, next)`, the check used above: both registries verify and share a genesis, no known entry is missing or has a different `fingerprint`, `validFrom` or `signedBy` (the first key, which no other key signs, may change its `validFrom`), and no revocation is gone.
