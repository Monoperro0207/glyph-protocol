# @glyphp/attestation-sigstore

## 2.0.2

### Patch Changes

- Updated dependencies [58bd346]
- Updated dependencies [58bd346]
- Updated dependencies [58bd346]
  - @glyphp/core@2.3.0

## 2.0.1

### Patch Changes

- Updated dependencies [1886ce6]
  - @glyphp/core@2.2.0

## 2.0.0

### Major Changes

- 4a99563: `SigstoreBundleVerifier` returns `trusted: false` unless `expectedSubjectDigest` is set, as RFC-0008 §3.2 requires. Before, a genuine bundle for an unrelated artifact opened the `requireAttestation` gate. **Breaking:** set `expectedSubjectDigest` to the digest of the artifact that serves the tool.

### Patch Changes

- Updated dependencies [4a99563]
  - @glyphp/core@2.1.2

## 1.0.2

### Patch Changes

- 87be8bc: Security: update `zod` to 4.6.7, which fixes memory exhaustion when validating oversized constrained collections ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), fixed in 4.6.6). Several packages pinned the vulnerable 4.6.5 exactly, so consumers could not get the fix by refreshing their lockfile. Also raises the minimum versions of `@noble/ed25519`, `@hono/node-server`, `@modelcontextprotocol/sdk`, `@sigstore/bundle` and `@sigstore/verify` where they are used.
- Updated dependencies [87be8bc]
  - @glyphp/types@1.5.1
  - @glyphp/core@2.1.1

## 1.0.1

### Patch Changes

- Updated dependencies [ce2b306]
- Updated dependencies [ce2b306]
- Updated dependencies [ce2b306]
  - @glyphp/core@2.1.0

## 1.0.0

### Major Changes

- 346973e: First public release (RFC-0008 §4.1 step 3).

  `SigstoreBundleVerifier` performs real cryptographic verification of a Sigstore
  bundle — DSSE signature plus certificate/key chain against injected trust
  material — and enforces the RFC-0008 §3.2 subject-digest binding. It is the only
  verifier that returns `trusted: true`, the verdict `GlyphClient.ensureAttested()`
  requires, so it is what makes `requireAttestation` usable: the structure-only
  `SigstoreVerifier`/`SlsaVerifier` in `@glyphp/client` hardcode `trusted: false`
  and can never open the gate.

  `@sigstore/verify` is a dependency of this package only — `@glyphp/core` and
  `@glyphp/client` take zero new runtime dependencies. Trust material is injected
  by the caller; the package never fetches it.

### Patch Changes

- Updated dependencies [346973e]
  - @glyphp/core@2.0.0

## 0.0.2

### Patch Changes

- Updated dependencies [4418e47]
  - @glyphp/core@1.6.0

## 0.0.1

### Patch Changes

- Updated dependencies [25173f4]
- Updated dependencies [755ebf6]
  - @glyphp/core@1.5.0
