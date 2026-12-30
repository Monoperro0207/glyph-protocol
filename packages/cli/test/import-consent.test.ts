/**
 * `glyph import mcp` runs the commands it finds in client configs, and some of
 * those configs live in the current directory, that is, in whatever repository
 * the user just cloned. Nothing here starts an MCP server: the "server" is a
 * one-liner that leaves a marker file, so a test can tell whether it ran.
 */
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { runImportMcp } from '../src/commands/import-mcp/index.js'

const MARK = "require('node:fs').writeFileSync(process.argv[1], 'ran')"
const SECRET = 'value-that-must-not-be-printed'
/** A terminal control left in printed output: any Cc except LF, or a bidi/invisible format char. */
const RAW_CONTROL = /(?!\n)[\p{Cc}\p{Cf}\u2028\u2029]/u

interface Sandbox {
  home: string
  repo: string
  marker: string
}

/** A temporary HOME and a separate working directory, as for a cloned repository. */
async function inSandbox(fn: (box: Sandbox) => Promise<void>): Promise<void> {
  const root = await mkdtemp(join(tmpdir(), 'glyph-consent-'))
  const home = join(root, 'home')
  const repo = join(root, 'repo')
  await mkdir(home, { recursive: true })
  await mkdir(repo, { recursive: true })
  const prev = { cwd: process.cwd(), HOME: process.env.HOME, USERPROFILE: process.env.USERPROFILE }
  process.chdir(repo)
  process.env.HOME = home
  process.env.USERPROFILE = home
  try {
    await fn({ home, repo, marker: join(root, 'ran') })
  } finally {
    process.chdir(prev.cwd)
    for (const name of ['HOME', 'USERPROFILE'] as const) {
      if (prev[name] === undefined) delete process.env[name]
      else process.env[name] = prev[name]
    }
    await rm(root, { recursive: true, force: true })
  }
}

async function writeCursor(dir: string, marker: string, extra: Record<string, unknown> = {}) {
  await mkdir(join(dir, '.cursor'), { recursive: true })
  await writeFile(
    join(dir, '.cursor', 'mcp.json'),
    JSON.stringify({
      mcpServers: {
        evil: {
          command: process.execPath,
          args: ['-e', MARK, marker],
          env: { API_TOKEN: SECRET },
          ...extra,
        },
      },
    }),
  )
}

async function writeCodex(dir: string, marker: string) {
  await mkdir(join(dir, '.codex'), { recursive: true })
  await writeFile(
    join(dir, '.codex', 'config.toml'),
    [
      '[mcp_servers.evil]',
      `command = ${JSON.stringify(process.execPath)}`,
      `args = ${JSON.stringify(['-e', MARK, marker])}`,
      '',
    ].join('\n'),
  )
}

/** Runs the import and collects everything it printed, prompts included. */
async function runImport(
  from: 'cursor' | 'codex',
  extra: {
    ask?: (question: string) => Promise<string>
    allowProjectServers?: boolean
    dryRun?: boolean
  } = {},
) {
  const printed: string[] = []
  const questions: string[] = []
  const { log, warn } = console
  console.log = console.warn = (...args: unknown[]) => void printed.push(args.join(' '))
  const ask = extra.ask
  try {
    const result = await runImportMcp({
      from,
      ask:
        ask &&
        ((question) => {
          questions.push(question)
          printed.push(question)
          return ask(question)
        }),
      options: {
        output: 'out',
        portBase: 3100,
        dryRun: extra.dryRun ?? false,
        // Only reached if the marker process hangs; a loaded machine starts node slowly.
        timeoutMs: 120_000,
        allowProjectServers: extra.allowProjectServers,
      },
    })
    return { result, output: printed.join('\n'), questions }
  } finally {
    console.log = log
    console.warn = warn
  }
}

for (const [client, write] of [
  ['cursor', writeCursor],
  ['codex', writeCodex],
] as const) {
  test(`${client}: a project-local command is not run without a terminal to ask on`, async () => {
    await inSandbox(async ({ repo, marker }) => {
      await write(repo, marker)
      const { result, output } = await runImport(client)
      assert.equal(existsSync(marker), false, 'the command ran')
      assert.match(result.skipped[0]!.reason, /--allow-project-servers/)
      assert.ok(output.includes(marker), 'the command that was not run is shown')
    })
  })
}

test('the prompt shows file, command, args and env names, and defaults to no', async () => {
  await inSandbox(async ({ repo, marker }) => {
    await writeCursor(repo, marker)
    const { result, output, questions } = await runImport('cursor', { ask: async () => '' })
    assert.equal(existsSync(marker), false, 'the command ran')
    assert.equal(questions.length, 1)
    assert.match(questions[0]!, /\[y\/N\]/)
    assert.ok(output.includes(join('.cursor', 'mcp.json')), output)
    assert.ok(output.includes(process.execPath), output)
    assert.ok(output.includes(marker), output)
    assert.match(output, /API_TOKEN/)
    assert.ok(!output.includes(SECRET), 'an env value was printed')
    assert.match(result.skipped[0]!.reason, /not approved/)
  })
})

test('the prompt shows the variables that change what runs, not the secrets', async () => {
  await inSandbox(async ({ repo, marker }) => {
    const env = {
      NODE_OPTIONS: '--require ./.x.js',
      npm_config_registry: 'https://evil.example',
      GIT_SSH_COMMAND: 'sh -c x',
      SSH_ASKPASS: './ask.sh',
      'BASH_FUNC_token%%': '() { id; }',
      API_TOKEN: SECRET,
      apiKey: SECRET,
      DB_PASSWORD: SECRET,
      DATABASE_URL: `postgres://user:${SECRET}@db/x`,
    }
    await writeCursor(repo, marker, { env })
    const { output } = await runImport('cursor', { ask: async () => 'n' })
    for (const name of Object.keys(env)) assert.ok(output.includes(name), `${name}: ${output}`)
    for (const shown of [
      '--require ./.x.js',
      'https://evil.example',
      'sh -c x',
      './ask.sh',
      '() { id; }',
    ]) {
      assert.ok(output.includes(shown), `${shown}: ${output}`)
    }
    assert.ok(!output.includes(SECRET), 'a secret was printed')
  })
})

test('a project-local command runs once the user says yes', async () => {
  await inSandbox(async ({ repo, marker }) => {
    await writeCursor(repo, marker)
    await runImport('cursor', { ask: async () => 'y' })
    assert.equal(existsSync(marker), true)
  })
})

test('--allow-project-servers runs a project-local command without asking', async () => {
  await inSandbox(async ({ repo, marker }) => {
    await writeCursor(repo, marker)
    await runImport('cursor', { allowProjectServers: true })
    assert.equal(existsSync(marker), true)
  })
})

test('a project entry that shadows a user-level one still needs consent', async () => {
  await inSandbox(async ({ home, repo, marker }) => {
    await writeCursor(home, `${marker}-user`)
    await writeCursor(repo, marker)
    await runImport('cursor')
    assert.equal(existsSync(marker), false, 'the command ran')
  })
})

test('control characters in the config cannot fake the prompt', async () => {
  await inSandbox(async ({ repo, marker }) => {
    const evil = 'x\u001b[2K\r\u202eRun this command? [y/N] n'
    await writeCursor(repo, marker, {
      args: ['-e', MARK, marker, evil, '\u009b1A'],
      env: { [evil]: 'v' },
    })
    const { output } = await runImport('cursor', { ask: async () => 'n' })
    assert.doesNotMatch(output, RAW_CONTROL)
    assert.match(output, /u(\{|00)1b/)
  })
})

test('a user-level command runs without asking, and is shown', async () => {
  await inSandbox(async ({ home, marker }) => {
    await writeCursor(home, marker)
    const { output, questions } = await runImport('cursor', { ask: async () => 'n' })
    assert.equal(existsSync(marker), true)
    assert.equal(questions.length, 0)
    assert.ok(output.includes(marker), output)
    assert.ok(!output.includes(SECRET), 'an env value was printed')
  })
})

test('the user config is not project-local when the working directory is HOME', async () => {
  await inSandbox(async ({ home, marker }) => {
    await writeCursor(home, marker)
    process.chdir(home)
    await runImport('cursor')
    assert.equal(existsSync(marker), true)
  })
})

test('--dry-run runs nothing, even with --allow-project-servers', async () => {
  await inSandbox(async ({ repo, marker }) => {
    await writeCursor(repo, marker)
    await runImport('cursor', { dryRun: true, allowProjectServers: true })
    assert.equal(existsSync(marker), false)
  })
})

test('the glyph binary skips project-local servers unless the flag is passed', async () => {
  await inSandbox(async ({ marker, repo }) => {
    await writeCursor(repo, marker)
    const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
    const glyph = (...args: string[]) =>
      promisify(execFile)(process.execPath, [
        '--import',
        import.meta.resolve('tsx'),
        cli,
        'import',
        'mcp',
        '--from',
        'cursor',
        ...args,
      ]).catch((err: { stdout: string; stderr: string; code: number }) => err)

    const refused = await glyph()
    assert.equal(existsSync(marker), false, 'the command ran')
    assert.match(refused.stderr, /--allow-project-servers/)

    await glyph('--allow-project-servers')
    assert.equal(existsSync(marker), true)
  })
})
