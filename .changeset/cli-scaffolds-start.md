---
'@glyphp/cli': minor
---

Fix `glyph init` profiles that crashed on start (`mcp-bridge`, `openapi-wrapper`, `python-client`) and print how to create the keys the server profiles need. `npx @glyphp/cli` works. New: `glyph --version`, `glyph inspect --token`, and `glyph diff-card --strict`, which also fails on rewritten descriptions.
