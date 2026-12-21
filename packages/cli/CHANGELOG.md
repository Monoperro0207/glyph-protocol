# @glyphp/cli

## 1.3.8

### Patch Changes

- 87be8bc: Security: update `zod` to 4.6.7, which fixes memory exhaustion when validating oversized constrained collections ([GHSA-mrhx-c7xc-m3w5](https://github.com/advisories/GHSA-mrhx-c7xc-m3w5), fixed in 4.6.6). Several packages pinned the vulnerable 4.6.5 exactly, so consumers could not get the fix by refreshing their lockfile. Also raises the minimum versions of `@noble/ed25519`, `@hono/node-server`, `@modelcontextprotocol/sdk`, `@sigstore/bundle` and `@sigstore/verify` where they are used.
- Updated dependencies [87be8bc]
  - @glyphp/types@1.5.1
  - @glyphp/core@2.1.1
  - @glyphp/client@2.0.1
  - @glyphp/adapter-mcp@1.1.6

## 1.3.7

### Patch Changes

- ce2b306: Descriptive card changes no longer re-pin a tool without a human. `intent`, `examples`, `failureModes`, `tags` and `name` are text the model reads, so an update that rewrites only those fields (diff severity `review`) can carry a prompt injection ("tool description poisoning"). Several paths accepted such an update on their own; they now fail closed. This narrows the attack but is not a complete defense: pinning governs what is executed, and the shipped integrations and the MCP bridge build tool descriptions from the unsigned `/lexicon` entry or a freshly fetched card, so the model can still read a new description while calls run the pinned card.
  
  **Behavior change for clients with a `PinStore` but without `secureMode`.** `call()` used to silently re-pin a changed tool whose diff was review-only and run the new card, whatever `autoApproveReviewChanges` said: the option was only honored in `secureMode`. It now governs in every mode, and its default (`false`) applies: a review-only change is refused with `GlyphNotApprovedError` like any other change, or parked for audit while the stable pin keeps running when `resilientUpdates` is on. This matches the documented gate ("`call()` refuses any tool that is new, changed, or revoked"). To keep the old behavior, pass `autoApproveReviewChanges: true`. `secureMode` clients and `GlyphClient.production()` are unaffected.
  
  **Changes the diff cannot see.** The card id hashes all of `cost`, but `diffCards()` records only five of its subfields, so a new key such as `cost.note` changed the id with nothing recorded and passed as review-only. Before treating any change as review-only, the client now checks that the recorded changes explain the whole id change (new export `diffExplainsContent()`); any residue needs a human, even with `autoApproveReviewChanges: true` and under every promotion policy.
  
  **Autonomous promotion.** `evaluatePromotion()` used to promote any audited update whose diff had no breaking change, under every policy including the empty `{}`, so `processAudits()` re-pinned review-only updates with no human. Every `review`-severity change now needs the new explicit `allowReviewChanges` opt-in in `AutoPromotionPolicy`, and the withheld decision names the changed fields. An update whose diff records no classified change is never promoted, and a change marked `breaking` needs `allowBreaking` even if the diff's `requiresApproval` disagrees. An empty policy `{}` now promotes nothing, as documented. Policies that relied on descriptive updates being promoted must add `allowReviewChanges: true`.
  
  **The audit no longer trusts the stored diff.** `auditPending()` / `processAudits()` used to judge a parked update on the diff saved in its queue entry, so a stale or edited entry (for example in a `FilePendingAuditQueue` file) claiming a harmless change could get a contract change promoted. The audit now recomputes `diffCards(currentPin.card, newCard)` and reports that diff (new export `checkPendingDiff()`). It fails, with a note, when the tool has no current pin or the pin is revoked, when the parked card is filed under another tool's name, when the update was detected before the current pin was approved (or either timestamp is unreadable), when the recomputed diff differs from the stored one, or when the diff does not explain the whole change. `glyph audit list` now shows the recomputed diff, flags entries that fail these checks, and exits non-zero for them; it reads pins from `~/.glyph/pins.json`.
  
  **Promotion pins exactly what was judged.** `processAudits()` used to re-read the queue after the audit and pin whatever card had the audited id; the id excludes `publicKey`, so a key-swapped copy parked during the audit was pinned on a report that said `keyChanged: false`, and a human approval made during the pass was overwritten. Promotion now pins the audited snapshot, and only if, right before the write, the queue still holds that exact card and the pin is still the base the audit diffed against. `approveCard()` and `revokeTool()` also drop the tool's parked update, so a stale entry cannot undo a later human decision such as a rollback.
- ce2b306: Security fix: `diffCards()` now compares every field the card id hashes, so two cards with different ids always produce a non-empty diff that accounts for the whole difference. Before, it compared a hand-kept field list and only five `cost` subfields, so a new key such as `cost.note` changed the id while the diff recorded nothing. The compared fields are now derived from the canonical field list (exported as `CANONICAL_FIELDS`, with the `CanonicalField` type), `cost` is compared over the union of both cards' keys and reported as `cost.<key>`, and `cost` is reported as a whole when either side is not an object or holds a key that cannot be a dotted path (contains `.`, or names an `Object.prototype` member such as `constructor`). A changed field with no severity entry (an unknown `cost` key, `cost` as a whole, a future canonical field) is now `breaking` rather than `review`, so an update that adds, removes or changes an unknown `cost` key requires approval. Existing `field` strings and their order are unchanged.
  
  `glyph audit list` takes `--pins <pin-store-path>` to recompute diffs against a pin store other than `~/.glyph/pins.json`. `glyph approve` and `glyph revoke` now also drop the tool's parked update from the pending-audit queue file (`~/.glyph/pending-audits.json`), so a stale entry no longer lingers after a human decision.
- ce2b306: Security fix: `FilePinStore` and `FilePendingAuditQueue` no longer serve or write stale state when several processes share the files, and the `glyph` CLI no longer prints card-controlled terminal escapes.
  
  **A human decision made in another process is seen and kept.** Both stores loaded their file once, answered every later read from that in-memory copy, and wrote the whole copy back on each change. A running agent therefore never saw `glyph revoke` or `glyph approve`: it kept calling a revoked tool, and its next write (for example an audit promotion) put back the pin and the parked update the human had just removed, erasing the revocation. Now every `get`/`list` re-reads the file, and every write is a read-modify-write of the current file that changes only its own key, under an exclusive lock file next to the store (`<file>.lock`, with stale-lock recovery and a bounded wait), committed atomically (fsynced temp file in the same directory + rename). Two writers, in one process or several, no longer lose each other's update.
  
  **Corrupt files fail closed.** A store file that is empty, not valid JSON or of the wrong shape now raises a `StoreFileError` that names the file, on reads and writes alike; it is never treated as empty or overwritten.
  
  **New, optional.** Both stores take an optional second constructor argument `{ lockTimeoutMs, staleLockMs }` (defaults 10 s and 30 s) and expose `path`. `FilePinStore.update(toolName, fn)` and `FilePendingAuditQueue.update(toolName, fn)` are a compare-and-set on one key: `fn` gets the current on-disk value under the write lock and returns the new value, `undefined` to leave it, or (queue only) `null` to remove it.
  
  **CLI.** Every string that comes from a card, a server, a manifest, a key registry or a store file is printed with control characters (C0, C1, ESC, DEL), line separators, bidi controls and invisible format characters shown as visible `\u{…}` escapes, so a signed card can no longer redraw `glyph audit list` to hide a BREAKING verdict. `glyph approve` and `glyph revoke` take `--queue <path>` to name the pending-audit file (`glyph audit list` accepts `--queue` too; `--file` stays as an alias there). Both read the queue file before writing the pin: a corrupt queue now fails the command with no change. If the queue cannot be cleaned after the pin was written, the command says so and exits 1.
- Updated dependencies [3d7f16b]
- Updated dependencies [ce56cc6]
- Updated dependencies [ce2b306]
- Updated dependencies [ce2b306]
- Updated dependencies [ce2b306]
- Updated dependencies [ce2b306]
- Updated dependencies [ce2b306]
- Updated dependencies [ce2b306]
  - @glyphp/adapter-mcp@1.1.5
  - @glyphp/core@2.1.0
  - @glyphp/client@2.0.0

## 1.3.6

### Patch Changes

- Updated dependencies [acc08a8]
- Updated dependencies [3a42fb0]
  - @glyphp/client@1.3.4

## 1.3.5

### Patch Changes

- @glyphp/adapter-mcp@1.1.4

## 1.3.4

### Patch Changes

- Updated dependencies [346973e]
- Updated dependencies [346973e]
  - @glyphp/client@1.3.3
  - @glyphp/core@2.0.0
  - @glyphp/adapter-mcp@1.1.3

## 1.3.3

### Patch Changes

- Updated dependencies [4418e47]
  - @glyphp/core@1.6.0
  - @glyphp/adapter-mcp@1.1.2
  - @glyphp/client@1.3.2

## 1.3.2

### Patch Changes

- Updated dependencies [25173f4]
- Updated dependencies [755ebf6]
  - @glyphp/core@1.5.0
  - @glyphp/adapter-mcp@1.1.1
  - @glyphp/client@1.3.1

## 1.3.1

### Patch Changes

- Updated dependencies [c51a47c]
- Updated dependencies [fbf08d2]
  - @glyphp/client@1.3.0
  - @glyphp/adapter-mcp@1.1.0

## 1.3.0

### Minor Changes

- 2fa9732: Add `FilePendingAuditQueue` (a persistent `PendingAuditQueue` that mirrors
  `FilePinStore`) and the `glyph audit list` CLI command. The command reads the
  persisted queue (default `~/.glyph/pending-audits.json`, override with `--file`)
  and renders each parked tool update with its diff and a breaking/review verdict,
  read-only. It exits non-zero when any parked update carries a breaking change
  awaiting review, so it can gate CI. Promotion stays a separate step
  (`glyph approve` or the autonomous runner).
- c552787: Add interactive write actions to the `glyphp` shell: **Approve** (pin a card
  from a file or URL) and **Revoke** (block a previously approved tool). Both run
  through a three-step `ActionFlow` — type the argument, then an explicit
  confirmation gate (`y`/`n`) that must be accepted before anything executes;
  typing or `esc` never triggers the action. Adds `ink-text-input`.
- ef85149: Polish the `glyphp` interactive shell: add `glyphp --help` (and `-h`) with
  plain, scriptable usage text, and a non-TTY fallback — when stdout is not a
  terminal (piped, redirected, CI) `glyphp` prints a short message pointing at
  the one-shot `glyph <command>` CLI instead of hanging on an interactive
  render. Both paths emit color-free text and respect `NO_COLOR`.
- 691cb3c: Add the `glyphp` interactive terminal — a new binary that boots an Ink-based
  shell with an animated glyph cursor. `glyphp` (no args) opens a navigable menu
  (↑/↓ or j/k, Enter, esc/q) with read-only panels for pins and the local key
  registry, plus a help view. The one-shot `glyph <command>` binary is unchanged
  and remains the path for scripting and CI. Adds `ink` + `react`. Write actions
  (approve/revoke/keys) and the non-TTY fallback land in follow-up PRs.

### Patch Changes

- Updated dependencies [2fa9732]
- Updated dependencies [ad538e4]
- Updated dependencies [7945823]
- Updated dependencies [0e8846b]
- Updated dependencies [34dcfd4]
- Updated dependencies [6dc6c84]
- Updated dependencies [2fb8e2b]
  - @glyphp/client@1.2.0
  - @glyphp/core@1.4.0
  - @glyphp/types@1.5.0
  - @glyphp/adapter-mcp@1.0.5

## 1.2.3

### Patch Changes

- Updated dependencies [6062ac1]
- Updated dependencies [3900f5b]
  - @glyphp/types@1.4.0
  - @glyphp/core@1.3.1
  - @glyphp/client@1.1.1
  - @glyphp/adapter-mcp@1.0.4

## 1.2.2

### Patch Changes

- Updated dependencies [60f21e0]
- Updated dependencies [f34252f]
- Updated dependencies [d868938]
- Updated dependencies [85584c8]
- Updated dependencies [85584c8]
- Updated dependencies [a8f5656]
  - @glyphp/client@1.1.0
  - @glyphp/core@1.3.0
  - @glyphp/types@1.3.0
  - @glyphp/adapter-mcp@1.0.3

## 1.2.1

### Patch Changes

- Updated dependencies [44caa8c]
- Updated dependencies [1df7009]
- Updated dependencies [44caa8c]
  - @glyphp/core@1.2.0
  - @glyphp/types@1.2.0
  - @glyphp/adapter-mcp@1.0.2
  - @glyphp/client@1.0.2

## 1.2.0

### Minor Changes

- 8d20c6d: Add `glyph import mcp`: a new top-level command that auto-maps MCP servers
  from an existing client config (Claude Desktop, Cursor, Codex) or a manual
  `--command`/`--url` target into Glyph bridges. Each imported MCP becomes a
  self-contained `server.ts` + `package.json` + `.env.example` + `README.md`
  under `glyph-imports/<name>/`. A markdown `IMPORT_REPORT.md` summarises
  what was imported, what was skipped (with reasons), and which cards the
  adapter heuristic tagged as `danger` or `caution` for review.

  Failure policy: a single MCP that fails to connect (missing env var,
  command not found, timeout) is skipped with a warning, never aborting the
  rest of the run. Interactive mode prompts the user to select which client
  to read from and which servers within that client to bridge.

  `--from openclaw` and `--from hermes-agent` are present in the surface but
  deliberately throw `not implemented yet` — see `spec/rfcs/RFC-0004-import-clients.md`
  for why we chose loud-failure over a fragile parser.

  Pulls in `@modelcontextprotocol/sdk`, `@iarna/toml`, and `@glyphp/adapter-mcp`
  as direct dependencies of the CLI.

## 1.1.0

### Minor Changes

- 94c1b17: `glyph init` now supports 5 profiles (plus `local-dev`), and prompts
  interactively when run on a TTY without `--profile`:

  - `production-server` (recommended, default) — stable key, auth, rate
    limit, pin store.
  - `agent-ts` — TypeScript consumer with `FilePinStore` and `renderEnvelope`.
  - `mcp-bridge` — Glyph server that re-exports an MCP server via
    `@glyphp/adapter-mcp`.
  - `openapi-wrapper` — Glyph server that re-exports an OpenAPI 3.x spec via
    `@glyphp/adapter-openapi`.
  - `python-client` — Python script using `glyph-protocol` on PyPI.
  - `local-dev` — ephemeral key, no auth (prototyping only).

  `--profile consumer-agent` continues to work as an alias for `agent-ts`.

### Patch Changes

- Updated dependencies [94c1b17]
  - @glyphp/types@1.1.0
  - @glyphp/core@1.1.0
  - @glyphp/client@1.0.1

## 1.0.0

### Major Changes

- a703d69: Bump every package to **1.0.0** alongside the **Glyph Protocol 1.0** wire
  release. See [`CHANGELOG-PROTOCOL.md`](../CHANGELOG-PROTOCOL.md) for the
  full wire changeset; the package-level highlights are:

  - **Adapters now validate output by default.** `@glyphp/adapter-mcp` and
    `@glyphp/adapter-openapi` honour the declared `outputSchema` via AJV
    (JSON Schema 2020-12). Pass `outputValidation: 'none'` to opt out.
  - **OpenAPI adapter — header / cookie / security / `servers[]`.** Bearer,
    basic and apiKey (header / query / cookie) security schemes; document
    servers[] fallback; per-style query serialisation; non-JSON response
    passthrough.
  - **`@glyphp/server` returns distinct `CONFIRMATION_REQUIRED` vs
    `INVALID_CONFIRMATION`** for missing-token vs unknown / expired /
    mismatched-token. `depth=bogus` rejects with `400 VALIDATION_FAILED`.
  - **`@glyphp/core` — `KeyRegistry` (RFC-0001).** New
    `FileKeyRegistry` / `HttpKeyRegistry` / `StaticKeyRegistry`, plus
    `buildKeyEntry`, `buildKeyRegistry`, `verifyKeyRegistry`,
    `resolveKey`, `fingerprintKey`. `GlyphServer` exposes `GET /keys`
    when configured with a `keyRegistry`.
  - **`@glyphp/cli` — `glyph keys init|rotate|revoke|list`** and
    `glyph init --profile <local-dev|production-server|consumer-agent>`.
  - **`@glyphp/conformance` — four levels** (`discovery`, `execution`,
    `security`, `governance`) with badge-shaped JSON + Markdown reports
    and standard fixture glyphs (`registerFixtures`).
  - **New framework integration packages** under `@glyphp/integration-*`:
    Vercel AI, LangChain, LlamaIndex, OpenAI Agents.
  - **Schema additions.** New `MALFORMED_JSON`, `INTERNAL_ERROR`,
    `KEY_REVOKED` error codes; new `key-registry.schema.json`.
  - **Cross-language SDKs.** `glyph-protocol` (PyPI) and the Go module
    at `github.com/Monoperro0207/glyph-protocol/sdks/go/glyphprotocol`
    ship at the same 1.0 cycle, sharing canonical test vectors with the
    TypeScript reference.

### Patch Changes

- Updated dependencies [704a89f]
- Updated dependencies [a703d69]
  - @glyphp/types@1.0.0
  - @glyphp/core@1.0.0
  - @glyphp/client@1.0.0

## 0.3.0

### Minor Changes

- 6cba6c8: Production-grade defaults for consumer-side update governance.

  - `FilePinStore` — a persistent `PinStore` that writes pins atomically to a
    JSON file. Survives restarts. Recommended for any deployed agent.
  - `secureMode: true` on `GlyphClient` refuses to construct without a
    `PinStore` configured, so a tool that has not been deliberately approved
    can never run.
  - New CLI commands: `glyph pins list`, `glyph approve <card>`,
    `glyph revoke <tool>`, `glyph manifest verify <src>`. Pins live at
    `~/.glyph/pins.json` by default; `--file <path>` keeps a project-local
    store.

  All additions are opt-in — existing callers that do not pass `secureMode`
  or use the new CLI commands behave exactly as before.

### Patch Changes

- Updated dependencies [6cba6c8]
  - @glyphp/client@0.3.0

## 0.2.0

### Minor Changes

- fcf5721: Tool update governance.

  A verified card is content-addressed, so a real change to a tool changes its
  id — but the protocol did not yet _govern_ what a consumer does when an
  approved tool changes underneath it. This adds that layer. It is entirely
  additive: no wire-breaking change, `PROTOCOL_VERSION` stays `0.2`.

  `@glyphp/client` — `GlyphClient` accepts a `PinStore`. It verifies every card
  signature, pins an approved `(id, publicKey)` pair per tool, and refuses in
  `call()` any tool that is new, changed, or revoked. New surface: `inspectCard`,
  `approveCard`, `revokeTool`, `inspectLexicon`, `getManifest`, `MemoryPinStore`,
  and the `GlyphVerificationError` / `GlyphNotApprovedError` / `GlyphRevokedError`
  error types.

  `@glyphp/core` — `diffCards()` classifies how two cards differ (breaking vs
  review changes); `signManifest()` / `verifyManifest()` sign and verify update
  manifests.

  `@glyphp/server` — `registerManifest()` publishes a signed `UpdateManifest`,
  served from the new optional `GET /glyphs/:name/manifest` endpoint.

  `@glyphp/cli` — `glyph diff-card <old> <new>` classifies how two cards differ
  and exits non-zero on a breaking change.

  `@glyphp/types` — new `Pin`, `CardDiff`, `CardFieldChange` and `UpdateManifest`
  types, and the `MANIFEST_VERSION` constant.

  The lifecycle, pinning model and update manifest are specified in
  `spec/update-governance.md`.

### Patch Changes

- 2c64c2d: P1 hardening from the external audit.

  `@glyphp/server` — a glyph handler now receives a `GlyphHandlerContext` with an
  `AbortSignal` that fires when the call exceeds its timeout, so a cooperating
  handler can stop doing real work instead of running on in the background after
  the `504`.

  `@glyphp/adapter-openapi` / `@glyphp/adapter-mcp` — the JSON Schema → Zod
  conversion is now recursive: enums, typed arrays, nested objects and common
  string formats are enforced, instead of only a value's top-level type.

  `@glyphp/cli` — `glyph init` scaffolds `@glyphp/server` at `latest` rather than
  a pinned version that goes stale.

- Updated dependencies [9236a66]
- Updated dependencies [6d6ec5a]
- Updated dependencies [fcf5721]
  - @glyphp/types@0.2.0
  - @glyphp/core@0.2.0
  - @glyphp/client@0.2.0
