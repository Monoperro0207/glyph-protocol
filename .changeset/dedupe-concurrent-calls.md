---
'@glyphp/server': patch
---

**Identical calls that arrive together run once.** With `dedupeByClientCallId`, two calls with the same glyph, `callId`, input and caller that were sent at the same time both ran the handler; only a retry sent after the first call had finished was replayed. The second call now waits for the first and replays its response. With `requiresConfirmation`, it no longer gets `403 INVALID_CONFIRMATION` for the token the first call used. If the first call fails, nothing is recorded and the waiting call goes through the normal checks and runs on its own.

This holds within one `GlyphServer` in one process. Two replicas that receive identical calls at the same time can still both run the handler, even with a shared `DedupeStore`.
