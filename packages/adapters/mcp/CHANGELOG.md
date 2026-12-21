# @glyphp/adapter-mcp

## 1.1.6

### Patch Changes

- 87be8bc: Security: update `zod` to 4.6.7, which fixes memory exhaustion when validating oversized constrained collections ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), fixed in 4.6.6). Several packages pinned the vulnerable 4.6.5 exactly, so consumers could not get the fix by refreshing their lockfile. Also raises the minimum versions of `@noble/ed25519`, `@hono/node-server`, `@modelcontextprotocol/sdk`, `@sigstore/bundle` and `@sigstore/verify` where they are used.
- Updated dependencies [87be8bc]
  - @glyphp/types@1.5.1
  - @glyphp/core@2.1.1
  - @glyphp/server@1.4.5

## 1.1.5

### Patch Changes

- 3d7f16b: Fix: a declared input property named after an `Object.prototype` member (`constructor`, `toString`, `valueOf`, ...) is no longer read from the prototype when the input does not have it. The input validators took the inherited function as the value, so an optional property that was left out made a valid input fail with `VALIDATION_FAILED`, or, when its schema had no type, passed the function to the handler; a required property with no type was satisfied without being sent. Such properties are now validated only as own members: a missing optional one is accepted, and a missing required one is rejected with `VALIDATION_FAILED`.
- ce56cc6: Fix: a property named `__proto__` declared in a tool's input schema is now validated. The input validators are built on `z.object()`, which ignores a shape key named `__proto__` and drops that member from what it parses, so such a property was never checked against its schema, a required one was never enforced, and its value never reached the handler. When a schema declares it (at any depth, and for OpenAPI also as a parameter name), the member is now validated against its schema when the input has it as an own member, reported at path `__proto__` when required and missing, and kept on the validated input as an own member. Inputs that were accepted with a wrong or missing `__proto__` value are now rejected with `VALIDATION_FAILED`. Schemas that declare no such property validate exactly as before.
- Updated dependencies [ce2b306]
- Updated dependencies [ce2b306]
- Updated dependencies [ce2b306]
  - @glyphp/core@2.1.0
  - @glyphp/server@1.4.4

## 1.1.4

### Patch Changes

- Updated dependencies [1824506]
  - @glyphp/server@1.4.3

## 1.1.3

### Patch Changes

- Updated dependencies [346973e]
  - @glyphp/core@2.0.0
  - @glyphp/server@1.4.2

## 1.1.2

### Patch Changes

- Updated dependencies [4418e47]
  - @glyphp/core@1.6.0
  - @glyphp/server@1.4.1

## 1.1.1

### Patch Changes

- Updated dependencies [25173f4]
- Updated dependencies [0d3149a]
- Updated dependencies [755ebf6]
- Updated dependencies [f702300]
  - @glyphp/core@1.5.0
  - @glyphp/server@1.4.0

## 1.1.0

### Minor Changes

- fbf08d2: Add opt-in hardening limits for importing tools from an untrusted MCP server:

  - `maxTools` — cap the number of imported tools; throws (rather than silently
    truncating) when a server advertises more, bounding the agent's tool surface.
  - `redactDescriptions` — keep attacker-controlled tool descriptions out of
    `card.intent`, so a server cannot smuggle instructions or secrets into a card
    a human reviews.
  - `sanitizeErrors` — surface a generic tool-failure message instead of echoing
    upstream error text that may carry secrets or injected content.
  - `listToolsTimeoutMs` — bound the `listTools()` call in `glyphsFromMcpClient`
    so a hung or slow server cannot stall import.

  All four are opt-in and default to the previous behavior, so existing callers
  are unaffected.

## 1.0.5

### Patch Changes

- Updated dependencies [0e8846b]
- Updated dependencies [34dcfd4]
  - @glyphp/core@1.4.0
  - @glyphp/types@1.5.0
  - @glyphp/server@1.3.2

## 1.0.4

### Patch Changes

- Updated dependencies [6062ac1]
- Updated dependencies [3900f5b]
  - @glyphp/types@1.4.0
  - @glyphp/core@1.3.1
  - @glyphp/server@1.3.1

## 1.0.3

### Patch Changes

- Updated dependencies [f34252f]
- Updated dependencies [8ec3e34]
- Updated dependencies [d868938]
- Updated dependencies [85584c8]
  - @glyphp/core@1.3.0
  - @glyphp/server@1.3.0
  - @glyphp/types@1.3.0

## 1.0.2

### Patch Changes

- Updated dependencies [44caa8c]
- Updated dependencies [1df7009]
- Updated dependencies [44caa8c]
- Updated dependencies [44caa8c]
  - @glyphp/core@1.2.0
  - @glyphp/server@1.2.0
  - @glyphp/types@1.2.0

## 1.0.1

### Patch Changes

- Updated dependencies [94c1b17]
  - @glyphp/types@1.1.0
  - @glyphp/core@1.1.0
  - @glyphp/server@1.1.0

## 1.0.0

### Major Changes

- a703d69: Bump every package to **1.0.0** alongside the **Glyph Protocol 1.0** wire
  release. See [`CHANGELOG-PROTOCOL.md`](../CHANGELOG-PROTOCOL.md) for the
  full wire changeset; the package-level highlights are:

  - **Adapters now validate output by default.** `@glyphp/adapter-mcp` and
    `@glyphp/adapter-openapi` honour the declared `outputSchema` via AJV
    (JSON Schema 2020-12). Pass `outputValidation: 'none'` to opt out.
  - **OpenAPI adapter — header / cookie / security / `servers[]`.** Bearer,
    basic and apiKey (header / query / cookie) security schemes; document
    servers[] fallback; per-style query serialisation; non-JSON response
    passthrough.
  - **`@glyphp/server` returns distinct `CONFIRMATION_REQUIRED` vs
    `INVALID_CONFIRMATION`** for missing-token vs unknown / expired /
    mismatched-token. `depth=bogus` rejects with `400 VALIDATION_FAILED`.
  - **`@glyphp/core` — `KeyRegistry` (RFC-0001).** New
    `FileKeyRegistry` / `HttpKeyRegistry` / `StaticKeyRegistry`, plus
    `buildKeyEntry`, `buildKeyRegistry`, `verifyKeyRegistry`,
    `resolveKey`, `fingerprintKey`. `GlyphServer` exposes `GET /keys`
    when configured with a `keyRegistry`.
  - **`@glyphp/cli` — `glyph keys init|rotate|revoke|list`** and
    `glyph init --profile <local-dev|production-server|consumer-agent>`.
  - **`@glyphp/conformance` — four levels** (`discovery`, `execution`,
    `security`, `governance`) with badge-shaped JSON + Markdown reports
    and standard fixture glyphs (`registerFixtures`).
  - **New framework integration packages** under `@glyphp/integration-*`:
    Vercel AI, LangChain, LlamaIndex, OpenAI Agents.
  - **Schema additions.** New `MALFORMED_JSON`, `INTERNAL_ERROR`,
    `KEY_REVOKED` error codes; new `key-registry.schema.json`.
  - **Cross-language SDKs.** `glyph-protocol` (PyPI) and the Go module
    at `github.com/Monoperro0207/glyph-protocol/sdks/go/glyphprotocol`
    ship at the same 1.0 cycle, sharing canonical test vectors with the
    TypeScript reference.

### Patch Changes

- Updated dependencies [704a89f]
- Updated dependencies [a703d69]
  - @glyphp/types@1.0.0
  - @glyphp/core@1.0.0
  - @glyphp/server@1.0.0

## 0.2.0

### Minor Changes

- 2c64c2d: P1 hardening from the external audit.

  `@glyphp/server` — a glyph handler now receives a `GlyphHandlerContext` with an
  `AbortSignal` that fires when the call exceeds its timeout, so a cooperating
  handler can stop doing real work instead of running on in the background after
  the `504`.

  `@glyphp/adapter-openapi` / `@glyphp/adapter-mcp` — the JSON Schema → Zod
  conversion is now recursive: enums, typed arrays, nested objects and common
  string formats are enforced, instead of only a value's top-level type.

  `@glyphp/cli` — `glyph init` scaffolds `@glyphp/server` at `latest` rather than
  a pinned version that goes stale.

### Patch Changes

- Updated dependencies [9236a66]
- Updated dependencies [6d6ec5a]
- Updated dependencies [2c64c2d]
- Updated dependencies [fcf5721]
  - @glyphp/types@0.2.0
  - @glyphp/core@0.2.0
  - @glyphp/server@0.2.0
