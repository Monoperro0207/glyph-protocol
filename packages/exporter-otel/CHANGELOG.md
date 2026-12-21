# @glyphp/exporter-otel

## 0.2.5

### Patch Changes

- 87be8bc: Security: update `zod` to 4.6.7, which fixes memory exhaustion when validating oversized constrained collections ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), fixed in 4.6.6). Several packages pinned the vulnerable 4.6.5 exactly, so consumers could not get the fix by refreshing their lockfile. Also raises the minimum versions of `@noble/ed25519`, `@hono/node-server`, `@modelcontextprotocol/sdk`, `@sigstore/bundle` and `@sigstore/verify` where they are used.
- Updated dependencies [87be8bc]
  - @glyphp/types@1.5.1

## 0.2.4

### Patch Changes

- Updated dependencies [34dcfd4]
  - @glyphp/types@1.5.0

## 0.2.3

### Patch Changes

- Updated dependencies [6062ac1]
  - @glyphp/types@1.4.0

## 0.2.2

### Patch Changes

- Updated dependencies [85584c8]
  - @glyphp/types@1.3.0

## 0.2.1

### Patch Changes

- Updated dependencies [44caa8c]
  - @glyphp/types@1.2.0

## 0.2.0

### Minor Changes

- 94c1b17: Initial release of `@glyphp/exporter-otel`.

  Turns Glyph signed receipts into:

  - one OpenTelemetry span per call (`otelReceiptCallback`), with canonical
    span attributes mirroring the receipt fields;
  - a JSON-Lines audit stream for SIEM ingestion (`jsonlReceiptCallback`);
  - both combined via `composeReceiptCallbacks(...)`.

  Wire into `new GlyphServer({ onCall: composeReceiptCallbacks(...) })`. The
  package is zero-runtime-dep — the OTel API is accepted as a duck-typed
  tracer so callers control the OTel version.

### Patch Changes

- Updated dependencies [94c1b17]
  - @glyphp/types@1.1.0
