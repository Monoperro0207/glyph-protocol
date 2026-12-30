import { homedir } from 'node:os'
import { delimiter, isAbsolute, join, relative, resolve } from 'node:path'
import { glyphsFromMcpClient } from '@glyphp/adapter-mcp'
import type { GlyphDefinition } from '@glyphp/server'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import {
  getDefaultEnvironment,
  StdioClientTransport,
} from '@modelcontextprotocol/sdk/client/stdio.js'
import type { McpServerConfig } from './types.js'

/** A server from a config file of the user's own, not from the current directory. */
export const isUserConfig = (config: McpServerConfig): boolean =>
  config.configFile !== undefined && !config.projectLocal

const isInside = (dir: string, parent: string): boolean => {
  const path = relative(parent, dir)
  return !path.startsWith('..') && !isAbsolute(path)
}

/**
 * PATH without relative entries and without the `node_modules/.bin` folders of
 * the current directory and its parents, which npm adds. Those that also hold
 * HOME are the user's own and stay.
 */
function pathWithoutLocalBins(): string {
  return (process.env.PATH ?? '')
    .split(delimiter)
    .filter((path) => {
      if (!isAbsolute(path)) return false
      const entry = resolve(path) // without a trailing slash
      if (!entry.endsWith(join('node_modules', '.bin'))) return true
      const owner = join(entry, '..', '..')
      return isInside(homedir(), owner) || !isInside(process.cwd(), owner)
    })
    .join(delimiter)
}

/**
 * A relative path in a user-level config would now be read from HOME, so
 * `server-filesystem .` would expose the whole home directory.
 */
function refuseRelativePaths(command: string, args: string[] = []): void {
  const relativePath = [command, ...args].find((word) => /(^|=)\.{1,2}([\\/]|$)/.test(word))
  if (relativePath !== undefined) {
    throw new Error(
      `${JSON.stringify(relativePath)} is a relative path, and commands from your own config ` +
        'run in your home directory. Use an absolute path in the client config.',
    )
  }
}

/**
 * Connects to one MCP server, lists its tools, and converts them to Glyph
 * definitions using the existing `@glyphp/adapter-mcp`. Bounded by
 * `timeoutMs` so a hung server cannot stall the whole import run.
 *
 * Returns the glyph definitions (we never run the handlers here — those
 * land in the generated `server.ts`). The caller is responsible for
 * closing the transport, which we do in `finally`.
 */
export async function importOneServer(
  config: McpServerConfig,
  timeoutMs: number,
): Promise<GlyphDefinition<any, any>[]> {
  if (config.transport.kind === 'http') {
    // HTTP/SSE transport isn't fully covered by the v1 of this importer —
    // the MCP SDK ships a separate transport for it, but the moving parts
    // (StreamableHTTP vs SSE) shift faster than we want to bake in. Surface
    // a clear error so the user can switch to stdio for now.
    throw new Error(
      'HTTP/SSE transport not yet wired in import-mcp v1 — use --command for stdio or stay tuned for v2.',
    )
  }
  // The repository the import runs in must not supply the command of a server
  // from the user's own config: `npx` prefers a local node_modules/.bin and
  // reads .npmrc, and npm puts those folders on PATH.
  const userConfig = isUserConfig(config)
  if (userConfig) refuseRelativePaths(config.transport.command, config.transport.args)
  const transport = new StdioClientTransport({
    command: config.transport.command,
    args: config.transport.args,
    // Only the basics (PATH, HOME, ...) plus what the client config declares.
    // The server being imported is not trusted yet: it must not receive every
    // secret that happens to be in this shell.
    env: {
      ...getDefaultEnvironment(),
      ...(userConfig && { PATH: pathWithoutLocalBins() }),
      ...(config.transport.env ?? {}),
    },
    cwd: userConfig ? homedir() : undefined,
  })
  const client = new Client({ name: 'glyph-import-mcp', version: '0.1.0' })
  try {
    await withTimeout(client.connect(transport), timeoutMs, 'connect')
    const glyphs = await withTimeout(
      glyphsFromMcpClient(client, { provider: `mcp:${config.name}` }),
      timeoutMs,
      'listTools',
    )
    return glyphs
  } finally {
    try {
      await client.close()
    } catch {
      /* ignore close failures — connect or listTools already reported */
    }
  }
}

async function withTimeout<T>(p: Promise<T>, ms: number, stage: string): Promise<T> {
  let to: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    to = setTimeout(() => reject(new Error(`${stage} timed out after ${ms}ms`)), ms)
  })
  try {
    return await Promise.race([p, timeout])
  } finally {
    if (to) clearTimeout(to)
  }
}
