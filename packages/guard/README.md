# Glyph Guard

**What you approved is what runs.** One command protects the MCP servers you already use in Claude Code, Claude Desktop, Cursor and Codex.

```sh
npx @glyphp/guard on
```

It shows what it is going to do, asks once, saves a copy of your config files, and protects every local server it finds. `npx @glyphp/guard off` puts everything back.

## What it does

| Protection | How |
| --- | --- |
| **Frozen code** | Servers started with `npx` or `uvx` normally download whatever is newest. Guard installs one version with all its dependencies and starts that copy every time. No install scripts run. |
| **Three-day wait** | It never picks a version, of the server or of anything it depends on, published less than 3 days ago. Malicious releases are often found and removed within hours. |
| **Frozen descriptions** | Your agent keeps reading the tool texts you approved, even if the server changes them. |
| **Stops only when a tool gains power** | If an approved tool starts accepting more input, or stops saying that it only reads, Guard pauses that tool until you decide. |
| **New tools stay off** | They wait in a list. They do not interrupt you. |

## Everyday use

```sh
npx @glyphp/guard status   # what is protected, and what is not
npx @glyphp/guard review   # decide on paused and new tools
npx @glyphp/guard update   # move to newer versions, at least 3 days old
npx @glyphp/guard off      # undo everything
```

Add a server name to act on one only. Restart your apps after `on` and `off`.

Frozen servers do not get security fixes on their own: run `update` from time to time. For an urgent fix, use `update --allow-recent`.

## How often it interrupts

We ran the rule over 21,902 real changes to MCP tools from the public [HISTOR record](https://zenodo.org/records/23512760) (20 October 2026, CC BY 4.0). It paused a tool in 26.5% of them, and in 33.3% of the 2,134 changes in npm and PyPI packages. An independent search found 5,525 changes that widened what a tool accepts; the rule caught all of them. This measures the input a tool accepts, not its hints or its text. With Guard those changes only reach you when you run `update`, unless the server's code could not be frozen.

## What it does not do

- **A server that was malicious when you approved it stays malicious.** Guard freezes it; it does not judge it. Read the tools before you say yes.
- **It is not a sandbox.** A server can do anything your user can.
- **Remote servers** (with a `url`) are not covered.
- **Servers it cannot freeze**, such as `docker` or `node my-server.js`, only get their tools protected. `status` says which ones.
- **Prompts and resources** pass through unchecked, and so do the answers tools give.
- **An agent that can run any command as you** can edit Guard's files or your config.
- **Servers in shared project files** (`.mcp.json`, `.cursor/mcp.json` or `.codex/config.toml` in a project) are not touched.
- **Windows** is not supported yet.

## Where things are

Everything is in `~/.glyph/guard`: the frozen copies, the approved tools and a copy of each config file as it was before Guard, which `off` deletes. Guard sends no data anywhere. It uses your own `npm` and `uv` to download packages.

Some servers save data next to their own code. Guard copies the data it finds in the `npx` cache, carries it along on `update`, and keeps it in `~/.glyph/guard/kept` on `off`.

## License

Apache-2.0. The licences of the bundled code are in `dist/THIRD-PARTY-LICENSES.txt`.
