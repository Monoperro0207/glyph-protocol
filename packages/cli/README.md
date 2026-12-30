# @glyphp/cli

The command-line tool for the [Glyph Protocol](../../spec/protocol.md).

```bash
npm install -g @glyphp/cli   # provides `glyph`
npx @glyphp/cli --help       # or run it without installing
```

## Commands

### `glyph inspect <url> [glyph]`

Connect to a Glyph server and show its lexicon. Pass a glyph name to print
that card in full, including whether its signature verifies.

```bash
glyph inspect http://localhost:3100
glyph inspect http://localhost:3100 greet
glyph inspect http://localhost:3100 --token "$GLYPH_AUTH_TOKEN"
```

### `glyph verify <file|url>`

Verify a glyph card's content hash and ed25519 signature. Accepts a local
JSON file or an `http(s)` URL. Exits `0` if the card is valid, `1` otherwise.

```bash
glyph verify ./card.json
glyph verify http://localhost:3100/glyphs/greet
```

### `glyph init [dir]`

Scaffold a new Glyph server project — a minimal `server.ts` with one example
glyph, plus `package.json`, `tsconfig.json`, and `.gitignore`. The default
(`production-server`) profile publishes the `keys.json` written by
`glyph keys init` and does not start without it, or when its active key is not
`GLYPH_PUBLIC_KEY`. Deploy that file with the server (it holds public keys only)
and restart after rotating or revoking.

```bash
glyph init my-server
```

### `glyph import mcp`

Generate a Glyph bridge for each MCP server in a client config, or for one given
with `--command`. The bridge serves only the tools recorded in its
`glyph.lock.json`; re-importing a server whose tools changed is refused until you
pass `--approve-changes`. Exits `1` when nothing was imported.

```bash
glyph import mcp --from cursor
glyph import mcp --command "npx -y @modelcontextprotocol/server-everything"
```

Importing runs each server's command. Commands from `.cursor/mcp.json` and
`.codex/config.toml` in the current directory were written by whoever wrote that
repository, so each one is shown (file, command, arguments and the names of its
environment variables) and runs only if you answer yes; the default is no.
Without a terminal they are skipped, unless you pass `--allow-project-servers`.
Configs in your home directory run without a question, after the command is
printed.

So that the repository you are in cannot supply their programs, commands from
your own configs run with your home directory as working directory, and without
the `node_modules/.bin` folders of the current directory and its parents on
`PATH`. The generated bridge does the same. A server with a relative path (`.`,
`./data`) in such a config is skipped: use an absolute path. `--command` and approved project
configs run in the current directory.

Two servers whose names map to the same output directory are not merged: the
second one is skipped. A `glyph.secrets.json` already in the output directory is
reused and reported; if no import of yours created it, delete it.

### `glyph keys <init|rotate|revoke|list>`

Manage the signed key registry (`./keys.json`, or `--file <path>`).

```bash
glyph keys init --private-key-out first.key
glyph keys rotate --previous-private-key-file first.key --private-key-out second.key
glyph keys revoke <fingerprint> --active-private-key-file second.key
glyph keys list
```

`init` refuses to replace an existing registry, because that discards its key
history; `--force` starts over.

`--private-key-out` creates the file with mode `0600`, never overwrites one, and
keeps the key off the screen; without it the key is printed. The `-file` options
take a path, or `-` to read the key from stdin:

```bash
secret-tool lookup glyph key | glyph keys rotate --previous-private-key-file -
```

`--previous-private-key <hex>` and `--active-private-key <hex>` still work but
are deprecated: arguments are visible in the process list and saved in shell
history. Keep key files out of version control.
