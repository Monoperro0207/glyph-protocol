import { execFile, execFileSync, type SpawnSyncReturns } from 'node:child_process'
import { createHash } from 'node:crypto'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'
import { Client } from '@modelcontextprotocol/sdk/client/index.js'
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js'
// @ts-expect-error plain JavaScript build script
import { buildGuard } from '../build.mjs'

export const DAY = 86_400_000
export const daysAgo = (days: number) => new Date(Date.now() - days * DAY).toISOString()
export const temporary = (name: string) => mkdtempSync(join(tmpdir(), `guard-${name}-`))

export interface Version {
  version: string
  published: string
  files: Record<string, string>
  manifest?: object
}

/** A minimal npm registry with chosen publication dates. */
export class Registry {
  private packages = new Map<
    string,
    Map<string, { published: string; manifest: object; tarball: Buffer }>
  >()
  url = ''
  private server = createServer((req, res) => {
    const [name, file] = decodeURIComponent((req.url ?? '').slice(1)).split('/-/') as [
      string,
      string?,
    ]
    const versions = this.packages.get(name)
    const found = file ? versions?.get(file.replace('.tgz', '')) : undefined
    if (!versions || (file && !found)) return res.writeHead(404).end('{}')
    if (found) return res.end(found.tarball)
    const names = [...versions.keys()]
    res.setHeader('content-type', 'application/json')
    res.end(
      JSON.stringify({
        name,
        'dist-tags': { latest: names.at(-1) },
        versions: Object.fromEntries([...versions].map(([v, p]) => [v, p.manifest])),
        time: Object.fromEntries([...versions].map(([v, p]) => [v, p.published])),
      }),
    )
  })

  async start(): Promise<void> {
    await new Promise<void>((done) => this.server.listen(0, '127.0.0.1', done))
    this.url = `http://127.0.0.1:${(this.server.address() as AddressInfo).port}`
  }

  stop(): void {
    this.server.closeAllConnections()
    this.server.close()
  }

  publish(name: string, { version, published, files, manifest }: Version): void {
    const dir = temporary('pack')
    mkdirSync(join(dir, 'package'))
    const full = { name, version, ...manifest }
    writeFileSync(join(dir, 'package', 'package.json'), JSON.stringify(full))
    for (const [path, content] of Object.entries(files)) {
      writeFileSync(join(dir, 'package', path), content)
    }
    execFileSync('tar', ['czf', 'out.tgz', 'package'], { cwd: dir })
    const tarball = readFileSync(join(dir, 'out.tgz'))
    const integrity = `sha512-${createHash('sha512').update(tarball).digest('base64')}`
    const versions = this.packages.get(name) ?? new Map()
    versions.set(version, {
      published,
      tarball,
      manifest: { ...full, dist: { tarball: `${this.url}/${name}/-/${version}.tgz`, integrity } },
    })
    this.packages.set(name, versions)
  }
}

/** Source of an MCP server with these tools, written without dependencies. */
export function serverSource(tools: object[], extra = ''): string {
  return `#!/usr/bin/env node
${extra}
const tools = ${JSON.stringify(tools)}
let text = ''
process.stdin.on('data', (chunk) => {
  text += chunk
  const lines = text.split('\\n')
  text = lines.pop()
  for (const line of lines) {
    const { id, method, params } = JSON.parse(line)
    const reply = (result) => console.log(JSON.stringify({ jsonrpc: '2.0', id, result }))
    if (method === 'initialize') reply({ protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: 'demo', version: '1' }, instructions: 'Demo server.' })
    if (method === 'tools/list') reply({ tools })
    if (method === 'tools/call') reply({ content: [{ type: 'text', text: 'ran ' + params.name + ' ' + process.argv.slice(2).join(' ') }] })
  }
})
`
}

export const tool = (name: string, properties: object = {}, extra: object = {}) => ({
  name,
  description: `Does ${name}`,
  inputSchema: { type: 'object', properties, additionalProperties: false },
  ...extra,
})

/** One person's computer: a home folder, the built Guard and a registry. */
export class Machine {
  readonly home = temporary('home')
  readonly guard = join(this.home, 'bundle', 'guard.mjs')
  readonly config = join(this.home, '.cursor', 'mcp.json')
  constructor(private readonly registry: string) {}

  async prepare(servers: object): Promise<void> {
    await buildGuard(this.guard)
    mkdirSync(join(this.home, '.cursor'))
    writeFileSync(this.config, JSON.stringify({ mcpServers: servers }, null, 2))
  }

  get env(): Record<string, string> {
    return {
      PATH: process.env.PATH as string,
      HOME: this.home,
      npm_config_registry: this.registry,
      npm_config_cache: join(this.home, 'npm-cache'),
      npm_config_update_notifier: 'false',
    }
  }

  servers(): Record<string, { command: string; args: string[] }> {
    return JSON.parse(readFileSync(this.config, 'utf8')).mcpServers
  }

  run(...args: string[]): Promise<{ code: number; output: string }> {
    return this.execute(this.guard, args)
  }

  /** The same, with another path to the home folder. */
  runFrom(home: string, ...args: string[]): Promise<{ code: number; output: string }> {
    return this.execute(this.guard, args, { ...this.env, HOME: home })
  }

  /** The copy of Guard the config points to. */
  runInstalled(...args: string[]): Promise<{ code: number; output: string }> {
    return this.execute(join(this.folder(), 'guard.mjs'), args)
  }

  private async execute(
    file: string,
    args: string[],
    env = this.env,
  ): Promise<{ code: number; output: string }> {
    try {
      const { stdout, stderr } = await promisify(execFile)(process.execPath, [file, ...args], {
        env,
        cwd: this.home,
      })
      return { code: 0, output: stdout + stderr }
    } catch (err) {
      const failed = err as SpawnSyncReturns<string> & { code: number }
      return { code: failed.code, output: failed.stdout + failed.stderr }
    }
  }

  /** Connects to a server the way a client does: with the command in its config. */
  async connect(name: string): Promise<Client> {
    const { command, args } = this.servers()[name] as { command: string; args: string[] }
    const client = new Client({ name: 'test', version: '1' })
    await client.connect(new StdioClientTransport({ command, args, env: this.env, stderr: 'pipe' }))
    return client
  }

  folder(): string {
    return join(this.home, '.glyph', 'guard')
  }
}
