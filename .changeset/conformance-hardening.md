---
'@glyphp/conformance': major
---

Security: the `secure` and `production` profiles no longer pass a server whose controls were never checked, and the update manifest's signature is now verified.

A server with no auth, no rate limit and no fixtures passed `production`: the security level reported 0 passed, 6 skipped, `pass`. Several checks also accepted a server that lied: `governance.manifest` only checked the JSON shape (a forged signature passed), `execution.call.receipt` did not tie the receipt to the card or to the response, `execution.call.sanitization` sent clean text, `security.auth.required` probed only `/lexicon`, and `governance.keyRegistry` accepted a registry without the card key.

Behavior changes:

- In `secure` (the default when you pass neither `profile` nor `levels`) and `production`, a skipped mandatory check fails its level, and so does a level where nothing passed. Every check is mandatory except `governance.manifest`. Supply the four fixtures, `authToken` (`--auth-token`), a rate-limited server and, for `production`, a key registry at `GET /keys`. The report says what each skipped check needs.
- `--level secure` and `--level production` now select the profile, with these rules, instead of only its levels. `--level all`, level lists, `minimal` and `levels` without a `profile` allow skips as before.
- Published update manifests must have a valid signature from the key that signed the card, and must name that glyph and the current card id. The first 25 glyphs are checked, not only the first one.
- `execution.call.receipt` also requires the card's key, the card's id and name, `outputHash` and `inspectionHash` over what was delivered, and the `callId` that was sent. `inputHash` is not checked.
- `execution.call.sanitization` sends zero-width, bidi-override and Unicode-tag characters to the echo fixture. They must not reach the payload, and a server that reports removals must report all three.
- `security.auth.required` requires `401` or `403` without a token, and with a wrong one, on `/handshake`, `/lexicon`, `/keys`, a card, its manifest, `/prepare` and `/call`. `/keys` and the manifest may answer `404` when the server does not have them.
- New checks: a confirmation token must not work twice (`security.confirmation.singleUse`) or for another input (`security.confirmation.inputBound`).
- A `429` with `Retry-After` is waited out and retried, up to 5 minutes in a run, so a low rate limit no longer fails other checks.
- A published key registry must list the keys that sign the cards (first 25 glyphs), and none of them may be revoked, expired or not yet valid. This fails the check in every selection that runs governance.
- A server with more than 200 calls per rate-limit window needs the new `rateLimitBurst` option (`--rate-limit-burst`).
- `profile` now takes precedence over `levels`, as documented.
- The security level runs last, so its rate-limit burst no longer makes the governance checks fail with `429`.
- The CLI exits with `2` on an unknown level name instead of dropping it, and a run with no levels no longer passes.
- Text and markdown reports say when checks were skipped. Skipped mandatory checks carry `required: true` in the JSON report.
