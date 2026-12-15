---
'@glyphp/adapter-openapi': patch
---

Fix: a JSON member named `__proto__` in an OpenAPI document is kept as a member of the generated card. `glyphsFromOpenApi()` copied schemas and built the input `properties` with `obj[key] = value`, which for a `__proto__` key (created as an own member by `JSON.parse`) sets the copy's prototype instead of adding a member. The member was missing from the card's `input`/`output` and from its id, the copy inherited the member's keywords (a schema with `"__proto__": {"type": "integer"}` validated as an integer), and a response schema with a property named `__proto__` failed with `SCHEMA_COMPILATION_FAILED`. Copies now create every key as an own data property and keep `Object.prototype`. Card ids change for documents that contain such a member.

Also: a parameter named `__proto__` is sent upstream only when the caller supplies it (it was sent as `[object Object]` on every call), and a `$ref` resolves own members only, so a pointer such as `#/components/schemas/constructor` no longer resolves to an inherited value.
