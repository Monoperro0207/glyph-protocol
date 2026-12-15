---
"@glyphp/client": minor
"@glyphp/cli": patch
---

Security fix: `FilePinStore` and `FilePendingAuditQueue` no longer serve or write stale state when several processes share the files, and the `glyph` CLI no longer prints card-controlled terminal escapes.

**A human decision made in another process is seen and kept.** Both stores loaded their file once, answered every later read from that in-memory copy, and wrote the whole copy back on each change. A running agent therefore never saw `glyph revoke` or `glyph approve`: it kept calling a revoked tool, and its next write (for example an audit promotion) put back the pin and the parked update the human had just removed, erasing the revocation. Now every `get`/`list` re-reads the file, and every write is a read-modify-write of the current file that changes only its own key, under an exclusive lock file next to the store (`<file>.lock`, with stale-lock recovery and a bounded wait), committed atomically (fsynced temp file in the same directory + rename). Two writers, in one process or several, no longer lose each other's update.

**Corrupt files fail closed.** A store file that is empty, not valid JSON or of the wrong shape now raises a `StoreFileError` that names the file, on reads and writes alike; it is never treated as empty or overwritten.

**New, optional.** Both stores take an optional second constructor argument `{ lockTimeoutMs, staleLockMs }` (defaults 10 s and 30 s) and expose `path`. `FilePinStore.update(toolName, fn)` and `FilePendingAuditQueue.update(toolName, fn)` are a compare-and-set on one key: `fn` gets the current on-disk value under the write lock and returns the new value, `undefined` to leave it, or (queue only) `null` to remove it.

**CLI.** Every string that comes from a card, a server, a manifest, a key registry or a store file is printed with control characters (C0, C1, ESC, DEL), line separators, bidi controls and invisible format characters shown as visible `\u{…}` escapes, so a signed card can no longer redraw `glyph audit list` to hide a BREAKING verdict. `glyph approve` and `glyph revoke` take `--queue <path>` to name the pending-audit file (`glyph audit list` accepts `--queue` too; `--file` stays as an alias there). Both read the queue file before writing the pin: a corrupt queue now fails the command with no change. If the queue cannot be cleaned after the pin was written, the command says so and exits 1.
