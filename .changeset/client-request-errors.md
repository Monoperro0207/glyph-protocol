---
'@glyphp/client': minor
'@glyphp/integration-vercel-ai': patch
'@glyphp/integration-langchain': patch
'@glyphp/integration-llamaindex': patch
'@glyphp/integration-openai-agents': patch
---

Failed requests throw `GlyphRequestError` with the protocol `code` and `status`; the message is unchanged. The framework integrations rely on that code, so their `onConfirmation` hook now runs: before, a tool that needs confirmation could never be approved through it.

Without pins, `call()` now rejects a response whose receipt does not match its payload or call (`verifyReceipts: false` opts out). It still accepts a missing receipt and does not authenticate the server; use `GlyphClient.production()` for that. New `verifyEnvelope(envelope, approvedCard)`: the README example used `verifyReceipt()`, which does not compare the receipt with the payload or the approved key.
