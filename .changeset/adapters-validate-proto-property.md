---
'@glyphp/adapter-openapi': patch
'@glyphp/adapter-mcp': patch
---

Fix: a property named `__proto__` declared in a tool's input schema is now validated. The input validators are built on `z.object()`, which ignores a shape key named `__proto__` and drops that member from what it parses, so such a property was never checked against its schema, a required one was never enforced, and its value never reached the handler. When a schema declares it (at any depth, and for OpenAPI also as a parameter name), the member is now validated against its schema when the input has it as an own member, reported at path `__proto__` when required and missing, and kept on the validated input as an own member. Inputs that were accepted with a wrong or missing `__proto__` value are now rejected with `VALIDATION_FAILED`. Schemas that declare no such property validate exactly as before.
