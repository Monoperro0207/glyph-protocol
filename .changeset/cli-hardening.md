---
'@glyphp/cli': major
---

Harden `glyph import mcp` and private key handling.

`glyph import mcp` ran the commands in `./.cursor/mcp.json` and
`./.codex/config.toml`, files that belong to whoever wrote the repository you are
in. Each of those commands is now shown and runs only with your consent (default
no). The prompt shows the environment variables too, with secrets hidden.
**Scripts that import project-local servers without a terminal must add
`--allow-project-servers`**; otherwise those servers are skipped. Configs in your
home directory need no consent.

**Those user-level commands now start in your home directory**, without the
`node_modules/.bin` folders of the current directory and its parents on `PATH`,
both during the import and in the generated bridge. Before, a repository could
supply them: `npx some-server` ran the copy in its `node_modules`. A server
whose command or arguments hold a relative path (`.`, `./data`, `--root=../x`)
is now skipped, since it would point into your home directory: use an absolute
path. Bridges generated earlier are not changed by upgrading: re-run the import. New
ones ask npm for the `latest` server and adapter instead of a fixed `^1` range.

**`glyph keys init` no longer replaces an existing registry** and its key
history unless you pass `--force`.

The `production-server` project from `glyph init` now serves the `keys.json`
created by `glyph keys init`, and does not start without it or with another
active key. It used to build a new registry at every start, which clients that
remember the registry refuse after a rotation, and which never published a
revocation. Projects scaffolded earlier are not changed: load the file with
`new FileKeyRegistry(...)` instead.

`glyph keys` accepts private keys from a file or stdin
(`--previous-private-key-file`, `--active-private-key-file`, `-` for stdin), and
`keys init` / `keys rotate` can store the new key in a `0600` file instead of
printing it (`--private-key-out`). Passing a key as an argument still works but
is deprecated, and printing one now warns on stderr. `keys` commands now reject
options they do not know, which were silently ignored before, and report a wrong
private key without touching the registry.

Also: names and variable names from a client config can no longer add lines to a
generated `.env.example`, two servers can no longer be written into the same
directory, an existing `glyph.secrets.json` is reported when reused and
restricted to `0600`, and `glyph init` projects ignore `.env` and `*.key` in git.
