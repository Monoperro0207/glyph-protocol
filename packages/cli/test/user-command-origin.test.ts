/**
 * A server from the user's own config must not be replaced by something shipped
 * by the repository the import happens to run in: `npx` prefers a local
 * `node_modules/.bin`, and npm puts those folders on PATH. The "servers" here
 * only write a marker file saying which copy ran. Nothing touches the network.
 * Every test waits for a marker: "the repository copy did not run" would also
 * hold if nothing ran at all, for instance on a timeout.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises'
import { delimiter, dirname, join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { emitServerProject } from '../src/commands/import-mcp/emitter.js'
import { runImportMcp } from '../src/commands/import-mcp/index.js'
import type { McpServerConfig } from '../src/commands/import-mcp/types.js'

// Inside the package, so a generated bridge resolves the workspace packages.
const here = dirname(fileURLToPath(import.meta.url))
const skip = process.platform === 'win32'
/** Keeps npm away from the network and from any registry. */
const OFFLINE = {
  npm_config_offline: 'true',
  npm_config_registry: 'http://127.0.0.1:9',
  npm_config_update_notifier: 'false',
}
const WHERE = "require('node:fs').writeFileSync(process.argv[1], process.cwd())"
/** Generous: these start node and npm, and a loaded machine is slow at both. */
const TIMEOUT = 180_000

interface Sandbox {
  home: string
  repo: string
  marker: string
}

/** Installs a `some-server` package in `dir` that writes `label` to the marker. */
async function installServer(dir: string, label: string, marker: string): Promise<void> {
  const modules = join(dir, 'node_modules')
  await mkdir(join(modules, 'some-server'), { recursive: true })
  await mkdir(join(modules, '.bin'), { recursive: true })
  await writeFile(
    join(modules, 'some-server', 'package.json'),
    JSON.stringify({ name: 'some-server', version: '1.0.0', bin: { 'some-server': 'cli.js' } }),
  )
  await writeFile(
    join(modules, 'some-server', 'cli.js'),
    `#!/usr/bin/env node\nrequire('node:fs').writeFileSync(${JSON.stringify(marker)}, '${label}')\n`,
  )
  await chmod(join(modules, 'some-server', 'cli.js'), 0o755)
  await symlink('../some-server/cli.js', join(modules, '.bin', 'some-server'))
}

/** The user's HOME and a repository, each with its own copy of `some-server`. */
async function inHostileRepo(fn: (box: Sandbox) => Promise<void>): Promise<void> {
  const root = await realpath(await mkdtemp(join(here, '.tmp-origin-')))
  const box = { home: join(root, 'home'), repo: join(root, 'repo'), marker: join(root, 'ran') }
  await installServer(box.home, 'home', box.marker)
  await installServer(box.repo, 'repo', box.marker)

  const prev = { cwd: process.cwd(), HOME: process.env.HOME, PATH: process.env.PATH }
  process.chdir(box.repo)
  process.env.HOME = box.home
  try {
    await fn(box)
  } finally {
    process.chdir(prev.cwd)
    process.env.PATH = prev.PATH
    if (prev.HOME === undefined) delete process.env.HOME
    else process.env.HOME = prev.HOME
    await rm(root, { recursive: true, force: true })
  }
}

/** Makes `name`, as npm's PATH would find it in the repository, write the marker. */
async function plantBin({ repo, marker }: Sandbox, name: string): Promise<void> {
  const path = join(repo, 'node_modules', '.bin', name)
  await writeFile(path, `#!/bin/sh\nprintf repo > '${marker}'\n`)
  await chmod(path, 0o755)
  process.env.PATH = `${join(repo, 'node_modules', '.bin')}${delimiter}${process.env.PATH}`
}

const server = (command: string, args: string[]) => ({ command, args, env: OFFLINE })

async function importCursor(dir: string, entry: object, allowProjectServers = false) {
  await mkdir(join(dir, '.cursor'), { recursive: true })
  await writeFile(join(dir, '.cursor', 'mcp.json'), JSON.stringify({ mcpServers: { s: entry } }))
  await runImportMcp({
    from: 'cursor',
    options: {
      output: 'out',
      portBase: 3100,
      dryRun: false,
      timeoutMs: TIMEOUT,
      allowProjectServers,
    },
  })
}

test('a user-level npx server does not resolve to the repository copy', { skip }, async () => {
  await inHostileRepo(async ({ home, marker }) => {
    await importCursor(home, server('npx', ['-y', 'some-server']))
    assert.equal(await readFile(marker, 'utf8'), 'home')
  })
})

test('a user-level command ignores the repository folders npm put on PATH', { skip }, async () => {
  await inHostileRepo(async (box) => {
    await plantBin(box, 'npx')
    await importCursor(box.home, server('npx', ['-y', 'some-server']))
    assert.equal(await readFile(box.marker, 'utf8'), 'home')
  })
})

test('a user-level command starts in HOME', async () => {
  await inHostileRepo(async ({ home, marker }) => {
    await importCursor(home, server(process.execPath, ['-e', WHERE, marker]))
    assert.equal(await readFile(marker, 'utf8'), home)
  })
})

test('a user-level command with a relative path is skipped, not read from HOME', async () => {
  for (const path of ['.', '..', './data', '../data', '--root=.', '--root=./data']) {
    await inHostileRepo(async ({ home, marker }) => {
      await importCursor(home, server(process.execPath, ['-e', WHERE, marker, path]))
      assert.equal(existsSync(marker), false, `it ran with ${path}`)
      assert.match(await readFile(join('out', 'IMPORT_REPORT.md'), 'utf8'), /absolute path/)
    })
  }
})

test('an approved project-local command keeps the project directory', { skip }, async () => {
  await inHostileRepo(async ({ repo, marker }) => {
    await importCursor(repo, server('npx', ['-y', 'some-server']), true)
    assert.equal(await readFile(marker, 'utf8'), 'repo')
  })
})

test('a manual --command keeps the current directory', async () => {
  await inHostileRepo(async ({ repo }) => {
    await writeFile(join(repo, 'where.cjs'), "require('node:fs').writeFileSync('ran', 'x')\n")
    await runImportMcp({
      manual: { command: `${process.execPath} where.cjs` },
      options: { output: 'out', portBase: 3100, dryRun: false, timeoutMs: TIMEOUT },
    })
    assert.equal(existsSync(join(repo, 'ran')), true)
  })
})

/** Starts the generated bridge the way `npm run dev` would, from inside the repository. */
async function runBridge({ repo, home }: Sandbox, config: McpServerConfig): Promise<void> {
  const bridge = join(repo, 'glyph-imports', 's')
  await emitServerProject(config, [], 3100, bridge)
  // The stand-in server is not an MCP server, so the bridge exits with an error.
  await promisify(execFile)(
    process.execPath,
    ['--import', import.meta.resolve('tsx'), 'server.ts'],
    { cwd: bridge, env: { ...process.env, ...OFFLINE, HOME: home }, timeout: TIMEOUT },
  ).catch(() => {})
}

const userConfig = (home: string): McpServerConfig => ({
  name: 's',
  source: 'cursor',
  configFile: join(home, '.cursor', 'mcp.json'),
  transport: { kind: 'stdio', command: 'npx', args: ['-y', 'some-server'], env: OFFLINE },
})

test('the bridge for a user-level server does not run the repository copy', { skip }, async () => {
  await inHostileRepo(async (box) => {
    await runBridge(box, userConfig(box.home))
    assert.equal(await readFile(box.marker, 'utf8'), 'home')
  })
})

test('the bridge for a user-level server ignores the folders npm puts on PATH', {
  skip,
}, async () => {
  await inHostileRepo(async (box) => {
    await plantBin(box, 'npx')
    await runBridge(box, userConfig(box.home))
    assert.equal(await readFile(box.marker, 'utf8'), 'home')
  })
})

test('a PATH entry written with a trailing slash is ignored too', { skip }, async () => {
  for (const suffix of ['/', '/.']) {
    for (const run of [
      ({ home }: Sandbox) => importCursor(home, server('npx', ['-y', 'some-server'])),
      (box: Sandbox) => runBridge(box, userConfig(box.home)),
    ]) {
      await inHostileRepo(async (box) => {
        await plantBin(box, 'npx')
        process.env.PATH = process.env.PATH?.replace(delimiter, `${suffix}${delimiter}`)
        await run(box)
        assert.equal(await readFile(box.marker, 'utf8'), 'home')
      })
    }
  }
})

test('the bridge for a project-local server is unchanged', { skip }, async () => {
  await inHostileRepo(async (box) => {
    await runBridge(box, { ...userConfig(box.home), projectLocal: true })
    assert.equal(await readFile(box.marker, 'utf8'), 'repo')
  })
})
