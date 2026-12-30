---
'@glyphp/server': minor
'@glyphp/conformance': patch
---

`POST /glyphs/:name/call` accepts an optional `expectedGlyphId`: the id of the card the caller approved. If the server now has a different card under that name, it answers `409` with the new code `GLYPH_CHANGED` and does not run the tool, replay a recorded response or use up the confirmation token. Before, a client that had approved one version could not avoid running a newer one deployed since. Calls without the field work as before; a value that is not a string is rejected with `400 VALIDATION_FAILED`.

If you switch on error codes, add `GLYPH_CHANGED`. The published error schema also now lists `CONFIRMATION_BACKLOG_FULL`, `INSUFFICIENT_SCOPE` and `PAYLOAD_TOO_LARGE`, which the server already returned.
