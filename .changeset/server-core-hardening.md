---
'@glyphp/server': major
'@glyphp/core': minor
---

Security: what one caller leaves on the server can no longer be used by another, hostile request bodies are refused early, and cards are signed only under their own id.

**Recorded responses belong to one caller.** With `dedupeByClientCallId`, two callers that sent the same glyph, `callId` and input got the same recorded response, so one tenant could receive another tenant's result. The key now includes the caller: the `tenant` and `id` your `policy` returns or, without an `id`, the `tenant` and a hash of the bearer token. Return a stable `id` if tokens are refreshed, or a retry with a new token runs the tool again. A `policy` that returns no `id` for a caller without a bearer token cannot tell callers apart: their calls are no longer deduplicated, and the server logs a warning. **Without a `policy`, callers that send no bearer token still count as one caller**, and the server now says so at startup: if a proxy, a cookie or an API key tells yours apart, return an `id` from a `policy`. Names and `callId`s that contain `:` no longer collide.

**Confirmation tokens belong to one caller.** `POST /glyphs/:name/call` answers `403 INVALID_CONFIRMATION` when the token was prepared by someone else. A bearer token refreshed between `prepare` and `call` counts as someone else too, unless your `policy` returns a stable `id`. Custom `ConfirmationStore`s need no change.

**Both are bound to the input as it was sent.** They were bound only to the input after your schema parsed it, where every `Date`, `Set` or `Map` hashes the same. With an input such as `z.coerce.date()`, a confirmation for one date could run the tool with another, and a repeated `callId` with a new date replayed the old result. The receipt's `inputHash` is computed as before, so it still does not tell such values apart.

**`ctx.tenant` exists.** Handlers receive the tenant resolved by `policy`, as the documentation already said. It is `undefined` when there is none, so a handler that separates data by tenant must refuse that case.

**Request bodies.** A body without `Content-Length` was loaded whole before the size limit applied; it is now read in chunks and cut at the limit. `GET /keys` no longer sends the registry's internal error message to the client; it is only logged. Messages of errors thrown by handlers are still delivered, as before.

**Signing.** `signGlyph()`, `Ed25519Signer`, `register()` and `registerAsync()` recompute the card id and throw when it does not match. Before, a card whose `id` was the hash of a forged receipt got a signature that made that receipt valid. Such cards never passed `verifyGlyph()`. If you edit a card after `defineGlyph()`, set its `id` with `computeGlyphId()`.

Behavior changes:

- `400 VALIDATION_FAILED` for a JSON body that is not an object (`null` returned 500), a `callId` that is not a string, is longer than 256 characters or holds control or invisible characters (line breaks, tabs, zero-width and bidi characters, and the joiners inside some emoji; visible non-ASCII text is fine), a `confirmationToken` that is not a string, an unknown `preferredCardDepth` in the handshake, and a missing `input` even if the schema accepts `undefined` (it returned 500, on `/call` after running the tool). `null` counts as "not a string" for `callId` and `confirmationToken`: omit the field instead.
- `400 VALIDATION_FAILED` for a body nested more than 512 levels deep, or with a number JSON cannot hold (`1e999`), which was hashed as `null`. A `callId` must also be valid Unicode.
- A validation error lists at most 50 problems, and its message gives the total.
- A confirmation needs the same input in `prepare` and `call`, as sent. Writing out a default that `prepare` left out, or calling with `ticket.input` when parsing changed the input, is a different input and gets `403 INVALID_CONFIRMATION`. Key order does not matter. The same applies to retries with a `callId`.
- An input whose parsed form cannot be hashed (for example a `BigInt`) still returns 500, but now before the tool runs instead of after.
- An approval flow where one identity prepares the confirmation and another one uses it stops working. Both requests must come from the same caller.
- Keys passed to `DedupeStore` and `RateLimitStore` changed, and the rate limit key holds a hash instead of the bearer token. During a rolling update, old and new replicas do not share recorded responses, pending confirmations or token rate limits.
