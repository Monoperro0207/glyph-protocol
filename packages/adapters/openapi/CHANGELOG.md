# @glyphp/adapter-openapi

## 4.0.1

### Patch Changes

- Updated dependencies [b5e42c0]
  - @glyphp/server@2.0.1

## 4.0.0

### Major Changes

- 58bd346: Security: adapted tools now enforce the input schema their card signs, `compileJsonSchema()` can no longer be switched off by the schema it compiles and stops after 500 ms, and the framework integrations no longer show a model a tool whose card is unsigned or could not be verified.
  
  **Adapters (breaking).** Inputs were checked only against a partial conversion of the schema, which ignored `pattern`, `maxLength`, `maximum`, `additionalProperties: false`, `minItems`, `oneOf` and other keywords. Every input must now also validate against `card.input`. Cards and their ids do not change. In OpenAPI request bodies, `readOnly` members listed in `required` may be left out, as the specification says.
  
  - Inputs that break the signed schema are rejected with `VALIDATION_FAILED`. This includes `format` values that were not checked before, such as `int32`, `time` and `date`.
  - A tool whose input schema cannot be compiled rejects every call, and logs a warning on the first one. This happens with an unknown `type`, an unresolved `$ref`, a pattern that JavaScript cannot compile, or a schema above the complexity limit of `@glyphp/core` (1000 nodes, depth 32).
  - To keep the previous checks for a trusted upstream, pass the new option `inputValidation: 'basic'`. It is weaker: fix the schema upstream when you can.
  
  **Core.** `compileJsonSchema()` is used for adapted inputs and outputs.
  
  - A schema with `$async: true` accepted every value and left an unhandled rejection behind. The keyword is now ignored.
  - Only own members of a value count: `required: ['constructor']` is no longer met by the inherited one, an absent optional `toString` is no longer validated, and a `__proto__` property is validated instead of skipped.
  - Draft-04 and draft-06 schemas, tuples written as an array of `items`, OpenAPI 3.0 `nullable` and boolean exclusive bounds, repeated `required` entries and escaped punctuation in a `pattern` (`\_`) now compile. An unknown `$schema` is read as 2020-12; draft-03 is still refused.
  - A validation that takes longer than 500 ms is stopped and the value is invalid. A backtracking `pattern`, `uniqueItems` over many objects or a chain of `$ref`s could block the process for seconds or for good. A very large value (several MB) can hit the limit too. Only the first problem found is reported (up to 50 for `anyOf`), since a full list could reach hundreds of MB. This needs `node:vm`.
  
  **Integrations (breaking).** Tools of a server that does not sign its cards are no longer exposed. When `getCard()` failed, `glyphsAs*Tools()` logged a warning and still exposed the tool with the unsigned lexicon text and an empty schema, even for a tampered card. The tool is now left out, also when the card is not signed, whatever the failure, because whoever can alter a card can also answer with an error. Build the tools again to pick it up after a temporary failure. The tool description is now the card's `intent`, not the lexicon's. `fromLexicon()` still fetches no card and verifies nothing.
  
  In the Vercel AI integration a tool named `__proto__` replaced the prototype of the returned object. It is now left out with a warning.

### Patch Changes

- Updated dependencies [58bd346]
- Updated dependencies [58bd346]
- Updated dependencies [58bd346]
  - @glyphp/core@2.3.0
  - @glyphp/server@2.0.0

## 3.2.0

### Minor Changes

- 1886ce6: Fix: an untrusted OpenAPI document could move the operator's credentials away from where `baseUrl` and `security` put them. A path key without a leading `/` (for example `.attacker.test/x`) was appended to `baseUrl` as text and changed the host that received the request and its `Authorization` header. A header parameter named `authorization` was merged with the operator's token, and cookie parameters could precede a cookie credential. `.` and `..` path parameter values were resolved by the URL parser into other paths. Cross-origin redirects were followed, and `fetch` keeps custom apiKey headers on them.
  
  Now the operator's credential replaces any header, query, or cookie entry of the same name, ignoring case, and the final URL must be `http(s)`, on the `baseUrl` origin, and under its path. The handler also passes `ctx.signal` to `fetch`; it previously ignored it, so an aborted or timed-out call kept running.
  
  Behavior changes:
  
  - `glyphsFromOpenApi()` throws for a `paths` key that does not start with `/`. `x-` extension keys, which are not paths, are now ignored.
  - A call is rejected before any request when a path parameter is `.` or `..` or the path otherwise contains a dot segment, when the URL would leave `baseUrl`, when a path query string or fragment interferes with a query credential, or when a cookie parameter name contains whitespace, `;`, `,`, or `=`.
  - A request that carries an operator credential now uses `redirect: 'error'`: every redirect fails, same-origin ones included. Point `baseUrl` at the final URL. Requests without a credential follow redirects as before.

### Patch Changes

- Updated dependencies [1886ce6]
- Updated dependencies [1886ce6]
  - @glyphp/core@2.2.0
  - @glyphp/server@1.6.0

## 3.1.7

### Patch Changes

- Updated dependencies [4a99563]
- Updated dependencies [4a99563]
- Updated dependencies [4a99563]
  - @glyphp/core@2.1.2
  - @glyphp/server@1.5.0

## 3.1.6

### Patch Changes

- 87be8bc: Security: update `zod` to 4.6.7, which fixes memory exhaustion when validating oversized constrained collections ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), fixed in 4.6.6). Several packages pinned the vulnerable 4.6.5 exactly, so consumers could not get the fix by refreshing their lockfile. Also raises the minimum versions of `@noble/ed25519`, `@hono/node-server`, `@modelcontextprotocol/sdk`, `@sigstore/bundle` and `@sigstore/verify` where they are used.
- Updated dependencies [87be8bc]
  - @glyphp/types@1.5.1
  - @glyphp/core@2.1.1
  - @glyphp/server@1.4.5

## 3.1.5

### Patch Changes

- f01abd2: Fix: a JSON member named `__proto__` in an OpenAPI document is kept as a member of the generated card. `glyphsFromOpenApi()` copied schemas and built the input `properties` with `obj[key] = value`, which for a `__proto__` key (created as an own member by `JSON.parse`) sets the copy's prototype instead of adding a member. The member was missing from the card's `input`/`output` and from its id, the copy inherited the member's keywords (a schema with `"__proto__": {"type": "integer"}` validated as an integer), and a response schema with a property named `__proto__` failed with `SCHEMA_COMPILATION_FAILED`. Copies now create every key as an own data property and keep `Object.prototype`. Card ids change for documents that contain such a member.
  
  Also: a parameter named `__proto__` is sent upstream only when the caller supplies it (it was sent as `[object Object]` on every call), and a `$ref` resolves own members only, so a pointer such as `#/components/schemas/constructor` no longer resolves to an inherited value.
- 3d7f16b: Fix: a declared input property named after an `Object.prototype` member (`constructor`, `toString`, `valueOf`, ...) is no longer read from the prototype when the input does not have it. The input validators took the inherited function as the value, so an optional property that was left out made a valid input fail with `VALIDATION_FAILED`, or, when its schema had no type, passed the function to the handler; a required property with no type was satisfied without being sent. Such properties are now validated only as own members: a missing optional one is accepted, and a missing required one is rejected with `VALIDATION_FAILED`.
- ce56cc6: Fix: a property named `__proto__` declared in a tool's input schema is now validated. The input validators are built on `z.object()`, which ignores a shape key named `__proto__` and drops that member from what it parses, so such a property was never checked against its schema, a required one was never enforced, and its value never reached the handler. When a schema declares it (at any depth, and for OpenAPI also as a parameter name), the member is now validated against its schema when the input has it as an own member, reported at path `__proto__` when required and missing, and kept on the validated input as an own member. Inputs that were accepted with a wrong or missing `__proto__` value are now rejected with `VALIDATION_FAILED`. Schemas that declare no such property validate exactly as before.
- Updated dependencies [ce2b306]
- Updated dependencies [ce2b306]
- Updated dependencies [ce2b306]
  - @glyphp/core@2.1.0
  - @glyphp/server@1.4.4

## 3.1.4

### Patch Changes

- Updated dependencies [1824506]
  - @glyphp/server@1.4.3

## 3.1.3

### Patch Changes

- Updated dependencies [346973e]
  - @glyphp/core@2.0.0
  - @glyphp/server@1.4.2

## 3.1.2

### Patch Changes

- Updated dependencies [4418e47]
  - @glyphp/core@1.6.0
  - @glyphp/server@1.4.1

## 3.1.1

### Patch Changes

- Updated dependencies [25173f4]
- Updated dependencies [0d3149a]
- Updated dependencies [755ebf6]
- Updated dependencies [f702300]
  - @glyphp/core@1.5.0
  - @glyphp/server@1.4.0

## 3.1.0

### Minor Changes

- dfba4e5: Support the `x-glyph-risk` vendor extension on OpenAPI operations. The API
  author can override the HTTP-method risk heuristic (`safe` | `caution` |
  `danger`) when it is wrong — e.g. a genuinely safe POST search, or a GET that
  triggers an expensive, irreversible job. The override sets the risk tier (and
  `requiresConfirmation` follows it); `sideEffects`/`reversible` stay factual to
  the method, so the override never misreports whether the call mutates state. An
  unrecognised value is rejected (fail-closed). Operations without the extension
  behave exactly as before.

## 3.0.2

### Patch Changes

- Updated dependencies [0e8846b]
- Updated dependencies [34dcfd4]
  - @glyphp/core@1.4.0
  - @glyphp/types@1.5.0
  - @glyphp/server@1.3.2

## 3.0.1

### Patch Changes

- Updated dependencies [6062ac1]
- Updated dependencies [3900f5b]
  - @glyphp/types@1.4.0
  - @glyphp/core@1.3.1
  - @glyphp/server@1.3.1

## 3.0.0

### Major Changes

- 7713204: Redact API keys, tokens, and other secrets from HTTP error messages to prevent credential leaks in logs and error displays. The `redactUrl()` helper replaces sensitive query parameter values (api_key, token, secret, password, etc.) with `***` before they appear in thrown Error messages.

### Patch Changes

- Updated dependencies [f34252f]
- Updated dependencies [8ec3e34]
- Updated dependencies [d868938]
- Updated dependencies [85584c8]
  - @glyphp/core@1.3.0
  - @glyphp/server@1.3.0
  - @glyphp/types@1.3.0

## 2.0.0

### Major Changes

- 44caa8c: **Breaking change: explicit baseUrl trust required.** The adapter no longer uses `doc.servers[0].url` from the OpenAPI document by default — this was a SSRF vector when consuming untrusted specs. Two new options replace the implicit behaviour:

  - `allowDocumentServerUrl?: boolean` (default `false`) — opt in to the previous implicit-behaviour when you trust the spec.
  - `allowedHosts?: string[]` — an optional host allowlist to validate the resolved baseUrl against.

  **Migration:**

  ```ts
  // Before — implicitly trusted doc.servers[0].url
  new OpenApiAdapter({ document: spec });

  // After — must opt in OR provide explicit baseUrl
  new OpenApiAdapter({ document: spec, allowDocumentServerUrl: true });
  // or
  new OpenApiAdapter({ document: spec, baseUrl: "https://api.example.com" });
  ```

  Without either option, the adapter throws:

  > `OpenAPI: refusing to use spec-declared servers[0].url without explicit allowDocumentServerUrl: true or options.baseUrl. SSRF risk if the spec is untrusted.`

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
