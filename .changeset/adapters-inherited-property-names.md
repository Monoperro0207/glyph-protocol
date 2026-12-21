---
'@glyphp/adapter-openapi': patch
'@glyphp/adapter-mcp': patch
---

Fix: a declared input property named after an `Object.prototype` member (`constructor`, `toString`, `valueOf`, ...) is no longer read from the prototype when the input does not have it. The input validators took the inherited function as the value, so an optional property that was left out made a valid input fail with `VALIDATION_FAILED`, or, when its schema had no type, passed the function to the handler; a required property with no type was satisfied without being sent. Such properties are now validated only as own members: a missing optional one is accepted, and a missing required one is rejected with `VALIDATION_FAILED`.
