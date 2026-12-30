import { randomBytes } from 'node:crypto'
import { chmod, lstat, mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  checkToolLock,
  createToolLock,
  describeWithheldTool,
  type McpToolLock,
} from '@glyphp/adapter-mcp'
import { generateKeyPair } from '@glyphp/core'
import type { GlyphDefinition } from '@glyphp/server'
import { safeText } from '../../terminal-safe.js'
import { isUserConfig } from './importer.js'
import type { ImportedServer, McpServerConfig } from './types.js'

const LOCK_FILE = 'glyph.lock.json'
const SECRETS_FILE = 'glyph.secrets.json'

/**
 * Refuses to replace the approved tools of an existing bridge with different
 * ones. Without this, re-running the import would approve whatever the server
 * offers today, which is exactly the change the lock is there to catch.
 */
export async function checkExistingLock(
  outDir: string,
  glyphs: GlyphDefinition<any, any>[],
): Promise<void> {
  const raw = await readIfExists(join(outDir, LOCK_FILE))
  if (raw === undefined) return
  const { withheld, missing } = checkToolLock(glyphs, JSON.parse(raw) as McpToolLock)
  if (withheld.length === 0 && missing.length === 0) return
  const differences = [
    ...withheld.map(describeWithheldTool),
    ...missing.map((name) => `${JSON.stringify(name)}: no longer offered`),
  ]
  throw new Error(
    `tools differ from the ones you approved: ${differences.join(' | ')}. ` +
      'Review them, then re-run with --approve-changes to accept.',
  )
}

async function readIfExists(path: string): Promise<string | undefined> {
  try {
    return await readFile(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
}

/**
 * Writes the per-MCP project directory: `server.ts`, `package.json`,
 * `.env.example`, a README, the approved tools (`glyph.lock.json`) and the
 * bridge's own signing key and access token (`glyph.secrets.json`, git-ignored
 * and kept on re-import so existing approvals stay valid). The generated
 * server.ts embeds the original stdio command so the consumer doesn't have
 * to remember it.
 */
export async function emitServerProject(
  config: McpServerConfig,
  glyphs: GlyphDefinition<any, any>[],
  port: number,
  outDir: string,
): Promise<ImportedServer> {
  await mkdir(outDir, { recursive: true })

  const cards = glyphs.map((g) => ({
    name: g.card.name,
    intent: g.card.intent,
    riskTier: g.card.cost.riskTier,
    requiresConfirmation: g.card.cost.requiresConfirmation,
  }))

  const secretsPath = join(outDir, SECRETS_FILE)
  if ((await readIfExists(secretsPath)) === undefined) {
    const secrets = { ...generateKeyPair(), authToken: randomBytes(32).toString('hex') }
    await writeFile(secretsPath, `${JSON.stringify(secrets, null, 2)}\n`, { mode: 0o600 })
  } else {
    // A repository can ship this file, with a key and token its author knows.
    console.warn(
      `[glyph] reusing the signing key and access token in ${safeText(secretsPath)}. ` +
        'If an earlier import of yours did not create it, delete it and import again.',
    )
  }
  // A kept file may have been copied with wider access. A symlink is left alone.
  if (!(await lstat(secretsPath)).isSymbolicLink()) await chmod(secretsPath, 0o600)
  await writeFile(
    join(outDir, LOCK_FILE),
    `${JSON.stringify(createToolLock(glyphs), null, 2)}\n`,
    'utf8',
  )
  await writeFile(join(outDir, '.gitignore'), `node_modules\n.env\n${SECRETS_FILE}\n`, 'utf8')
  await writeFile(join(outDir, 'server.ts'), renderServerTs(config, port), 'utf8')
  await writeFile(join(outDir, 'package.json'), renderPackageJson(config), 'utf8')
  await writeFile(join(outDir, '.env.example'), renderEnvExample(config), 'utf8')
  await writeFile(join(outDir, 'README.md'), renderReadme(config, port, cards), 'utf8')

  return {
    config,
    port,
    toolCount: glyphs.length,
    cards,
    outputDir: outDir,
  }
}

function renderServerTs(config: McpServerConfig, port: number): string {
  if (config.transport.kind !== 'stdio') {
    // The importer rejects http already; defensive guard if the shape changes.
    throw new Error('emitter currently only supports stdio transports')
  }
  const command = JSON.stringify(config.transport.command)
  const args = JSON.stringify(config.transport.args ?? [])
  const envKeys = Object.keys(config.transport.env ?? {})
  const envLines = envKeys
    .map((k) => `    ${JSON.stringify(k)}: requiredEnv(${JSON.stringify(k)}),\n`)
    .join('')
  const requiredEnv = envKeys.length
    ? `function requiredEnv(name: string): string {
  const value = process.env[name]
  if (value === undefined) throw new Error(\`\${name} is not set: copy .env.example to .env and fill it in\`)
  return value
}

`
    : ''
  const label = JSON.stringify(config.name)
  // As at import time: whatever surrounds the bridge must not supply the
  // command of a server from the user's own config.
  const userConfig = isUserConfig(config)
  const userImports = userConfig
    ? `import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, relative, resolve } from 'node:path'
`
    : ''
  const userPath = userConfig
    ? `// The command comes from your own client config. npm puts the node_modules/.bin
// of this folder and its parents on PATH: a repository around the bridge must
// not supply that command.
const isInside = (dir: string, parent: string) => {
  const path = relative(parent, dir)
  return !path.startsWith('..') && !isAbsolute(path)
}
const PATH = (process.env.PATH ?? '')
  .split(delimiter)
  .filter((path) => {
    if (!isAbsolute(path)) return false
    const entry = resolve(path) // without a trailing slash
    if (!entry.endsWith(join('node_modules', '.bin'))) return true
    const owner = join(entry, '..', '..')
    return isInside(homedir(), owner) || !isInside(process.cwd(), owner)
  })
  .join(delimiter)

`
    : ''
  const userCwd = userConfig
    ? `  // Not this folder: \`npx\` and the like would run what it or a parent ships.
  cwd: homedir(),
`
    : ''
  return `// Generated by \`glyph import mcp\` on ${new Date().toISOString()}
// Source: ${config.source}
//
// ⚠ Cost and risk tiers on each card were inferred by the MCP adapter from
// tool names and MCP annotations. Audit them before treating this server as
// production. See packages/adapters/mcp/src/index.ts for the heuristic.
import { readFile } from 'node:fs/promises'
${userImports}import { checkToolLock, describeWithheldTool, glyphsFromMcpClient } from '@glyphp/adapter-mcp'
import { GlyphServer } from '@glyphp/server'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { getDefaultEnvironment, StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'

const readJson = async (name: string) =>
  JSON.parse(await readFile(new URL(name, import.meta.url), 'utf8'))

${userPath}${requiredEnv}const { publicKey, privateKey, authToken } = await readJson('./${SECRETS_FILE}')
const lock = await readJson('./${LOCK_FILE}')

const transport = new StdioClientTransport({
  command: ${command},
  args: ${args},
  // The MCP server gets PATH, HOME and the like plus the variables below, not
  // everything in this shell. Add any other variable it needs here.
${userCwd}  env: {
    ...getDefaultEnvironment(),
${userConfig ? '    PATH,\n' : ''}${envLines}  },
})

const mcp = new Client({ name: 'glyph-bridge', version: '0.1.0' })
await mcp.connect(transport)

// Only tools identical to the approved ones in ${LOCK_FILE} are signed and
// served. To accept a change, review it and re-run the import with
// --approve-changes.
const offered = await glyphsFromMcpClient(mcp, { provider: ${JSON.stringify(`mcp:${config.name}`)} })
const { approved, withheld, missing } = checkToolLock(offered, lock)
for (const tool of withheld) console.warn('[glyph] BLOCKED', describeWithheldTool(tool))
for (const name of missing) console.warn('[glyph] approved tool no longer offered:', JSON.stringify(name))
if (approved.length === 0) throw new Error('no approved tool left to serve')

const server = new GlyphServer({
  port: ${port},
  hostname: '127.0.0.1',
  keyPair: { publicKey, privateKey },
  auth: { tokens: [authToken] },
})
for (const g of approved) server.register(g)
await server.start()

console.log('[glyph]', ${label}, 'bridge live on http://127.0.0.1:${port} with', approved.length, 'tools')
`
}

function renderPackageJson(config: McpServerConfig): string {
  const hasEnv =
    config.transport.kind === 'stdio' && Object.keys(config.transport.env ?? {}).length > 0
  return `${JSON.stringify(
    {
      name: `glyph-bridge-${config.name.replace(/[^a-z0-9-]+/gi, '-').toLowerCase()}`,
      version: '0.0.1',
      private: true,
      type: 'module',
      scripts: {
        // Without declared variables there is no .env to load.
        dev: hasEnv ? 'tsx --env-file=.env server.ts' : 'tsx server.ts',
      },
      dependencies: {
        // Not a range written here, which goes stale and misses fixes.
        '@glyphp/adapter-mcp': 'latest',
        '@glyphp/server': 'latest',
        '@modelcontextprotocol/sdk': '^1.0.0',
      },
      devDependencies: {
        tsx: '^4.11.0',
        typescript: '^5.4.0',
      },
    },
    null,
    2,
  )}\n`
}

function renderEnvExample(config: McpServerConfig): string {
  if (config.transport.kind !== 'stdio') return ''
  const keys = Object.keys(config.transport.env ?? {})
  if (keys.length === 0) {
    return `# No environment variables were declared in the source client config.\n`
  }
  return [
    '# Environment variables declared in the source client config.',
    // Name and keys are untrusted: a line break would add a variable of its own.
    `# Source: ${config.source}/${safeText(config.name)}`,
    '# Values were intentionally NOT copied — copy this file to `.env` and fill them in there.',
    '',
    ...keys.map((k) => `${safeText(k)}=`),
    '',
  ].join('\n')
}

function renderReadme(
  config: McpServerConfig,
  port: number,
  cards: ImportedServer['cards'],
): string {
  const dangerCount = cards.filter((c) => c.riskTier === 'danger').length
  const cautionCount = cards.filter((c) => c.riskTier === 'caution').length
  const safeCount = cards.filter((c) => c.riskTier === 'safe').length
  return [
    `# \`${config.name}\` — Glyph bridge for an MCP server`,
    '',
    `Generated by \`glyph import mcp\` from **${config.source}**.`,
    '',
    '## Run',
    '',
    '```bash',
    'npm install',
    ...(config.transport.kind === 'stdio' && Object.keys(config.transport.env ?? {}).length > 0
      ? ['cp .env.example .env   # then fill in the values']
      : []),
    `npm run dev   # serves http://127.0.0.1:${port}, this machine only`,
    '```',
    '',
    `Callers must send the \`authToken\` from \`${SECRETS_FILE}\` as a bearer token. That file also`,
    'holds the signing key: keep it private.',
    '',
    '## What this protects, and what it does not',
    '',
    `- Tools are served only while they match the approved definitions in \`${LOCK_FILE}\`. A tool`,
    '  that is new, or whose description, schema or risk changed, is blocked and logged. To accept',
    '  a change, review it and re-run the import with `--approve-changes`.',
    '- It does not detect changes to the server code behind an unchanged definition, and a',
    '  definition that was already malicious at import is approved as it was.',
    '- Your MCP client keeps talking to the original server until you point it at this bridge.',
    '',
    '## Tools',
    '',
    `${cards.length} tools (${safeCount} safe, ${cautionCount} caution, ${dangerCount} danger):`,
    '',
    ...cards.map(
      (c) =>
        `- \`${c.name}\` — risk: **${c.riskTier}**${c.requiresConfirmation ? ' • requires confirmation' : ''}`,
    ),
    '',
    '## ⚠ Review before production',
    '',
    'The MCP adapter inferred cost/risk from tool names and MCP annotations. ',
    'Verify each card whose risk is `danger` or `caution` matches your actual ',
    'security posture before connecting agents.',
    '',
  ].join('\n')
}

export async function emitTopLevelIndex(outDir: string, imported: ImportedServer[]): Promise<void> {
  const lines = [
    `# Glyph imports`,
    '',
    `Generated by \`glyph import mcp\` on ${new Date().toISOString()}.`,
    '',
    `${imported.length} MCP server(s) bridged. See \`IMPORT_REPORT.md\` for ` +
      'the full import log including any sources that were skipped.',
    '',
    '## Bridges',
    '',
    '| Name | Source | Port | Tools | Path |',
    '|---|---|--:|--:|---|',
    ...imported.map(
      (s) =>
        `| \`${s.config.name}\` | ${s.config.source} | ${s.port} | ${s.toolCount} | \`${s.outputDir}/\` |`,
    ),
    '',
  ]
  await writeFile(join(outDir, 'README.md'), lines.join('\n'), 'utf8')
}
