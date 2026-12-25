---
'@glyphp/server': minor
---

`GlyphServer` accepts `hostname`; pass `'127.0.0.1'` for a server only this machine should reach. It warns when it listens beyond this machine without `auth`. Browser POST requests that are not `application/json` are refused, because a web page can send those without a CORS preflight.
