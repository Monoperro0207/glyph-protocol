# @glyphp/adapter-mcp

Converts the tools of an MCP (Model Context Protocol) server into glyphs you
can register on a `GlyphServer`. Zero dependencies — the MCP client is yours
to bring.

## With an MCP SDK client

```typescript
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
import { glyphsFromMcpClient } from '@glyphp/adapter-mcp'
import { GlyphServer } from '@glyphp/server'

const client = new Client({ name: 'glyph', version: '0.1.0' })
await client.connect(new StdioClientTransport({ command: 'my-mcp-server' }))

const glyphs = await glyphsFromMcpClient(client)

const server = new GlyphServer({ port: 3100, hostname: '127.0.0.1' })
for (const glyph of glyphs) server.register(glyph)
await server.start()
```

`glyphsFromMcpClient` accepts anything matching the SDK `Client` shape, so the
adapter never imports the SDK itself.

## With tools and a call function

```typescript
import { glyphsFromMcpTools } from '@glyphp/adapter-mcp'

const glyphs = glyphsFromMcpTools(tools, (name, args) => callTool(name, args))
```

## What it does

MCP tools carry no cost or risk metadata — exactly the gap Glyph fills. The
adapter maps MCP tool **annotations** onto the glyph cost model:

| MCP annotation | Glyph card |
|---|---|
| `readOnlyHint: true` | `riskTier: safe`, no side effects |
| `destructiveHint: true` | `riskTier: danger`, requires confirmation |
| `idempotentHint: true` | `idempotent: true` |
| (none) | `riskTier: caution` — unknown, so assume side effects |

The tool `description` becomes the glyph `intent`, the `inputSchema` becomes
the card `input`, and the handler proxies the call through `callTool`.

**Annotations are advisory, not authority.** A malicious MCP server can claim
`readOnlyHint: true` on a destructive tool. The adapter therefore also inspects
the tool **name**: if it contains a dangerous word (`delete`, `write`,
`destroy`, `drop`, `execute`, `send`, `transfer`, …) the glyph is forced to
`riskTier: danger` and `requiresConfirmation`, overriding a benign annotation.
An ambiguous word (`run`, `create`, `set`, …) keeps `readOnlyHint` from making it
`safe`. This is a word list, not an analysis: review the result.

## Input validation

Every input is validated against the card's `input` schema, the one consumers
approve. A tool whose schema cannot be compiled, or is above the complexity limit
of `@glyphp/core`, rejects every call and logs a warning.

`inputValidation: 'basic'` turns that check off and keeps only the type
conversion (types, enums, required members, a few string formats). It ignores
`pattern`, bounds, `additionalProperties` and more, so use it only for a trusted
upstream. It applies to every imported tool.

`pattern` comes from the MCP server. A validation that runs longer than 500 ms is
stopped and the input is rejected, which bounds a backtracking expression but
does not make it free.

## Blocking tools that change after approval

Signing whatever the MCP server returns would give a poisoned description a valid
signature. Record what a person reviewed, and serve only that:

```typescript
import { checkToolLock, createToolLock, describeWithheldTool } from '@glyphp/adapter-mcp'

// Once, after review; store it as JSON.
const lock = createToolLock(glyphs)

// On every start.
const { approved, withheld } = checkToolLock(glyphs, lock)
for (const tool of withheld) console.warn(describeWithheldTool(tool))
for (const glyph of approved) server.register(glyph)
```

`glyph import mcp` generates this for you. The lock covers definitions, not the
server's code.

## Hardening an untrusted server

All four limits below are **opt-in** and default to the existing behavior:

| Option | Effect |
|---|---|
| `maxTools` | Throws if the server advertises more than N tools, bounding the agent's tool surface instead of importing thousands. |
| `redactDescriptions` | Keeps attacker-controlled descriptions out of `card.intent` (uses the tool name), so a server can't smuggle instructions or secrets into a card a human reviews. |
| `sanitizeErrors` | Surfaces a generic failure message instead of echoing upstream error text that may carry secrets or injected content. |
| `listToolsTimeoutMs` | Bounds the `listTools()` call so a hung or slow server can't stall import. |

```ts
const glyphs = await glyphsFromMcpClient(client, {
  maxTools: 128,
  redactDescriptions: true,
  sanitizeErrors: true,
  listToolsTimeoutMs: 5000,
})
```
