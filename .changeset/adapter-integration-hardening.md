---
'@glyphp/adapter-mcp': major
'@glyphp/adapter-openapi': major
'@glyphp/core': minor
'@glyphp/integration-vercel-ai': major
'@glyphp/integration-langchain': major
'@glyphp/integration-llamaindex': major
'@glyphp/integration-openai-agents': major
---

Security: adapted tools now enforce the input schema their card signs, `compileJsonSchema()` can no longer be switched off by the schema it compiles and stops after 500 ms, and the framework integrations no longer show a model a tool whose card is unsigned or could not be verified.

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
