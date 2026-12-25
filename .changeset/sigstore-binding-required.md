---
'@glyphp/attestation-sigstore': major
---

`SigstoreBundleVerifier` returns `trusted: false` unless `expectedSubjectDigest` is set, as RFC-0008 §3.2 requires. Before, a genuine bundle for an unrelated artifact opened the `requireAttestation` gate. **Breaking:** set `expectedSubjectDigest` to the digest of the artifact that serves the tool.
