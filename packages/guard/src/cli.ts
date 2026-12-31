import { dirname } from 'node:path'
import { createInterface } from 'node:readline/promises'
import { fileURLToPath } from 'node:url'
import { parseArgs } from 'node:util'
import { review, status, type Terminal, turnOff, turnOn, update } from './commands.js'
import { runServer } from './run.js'
import { guardHome } from './store.js'

declare const GUARD_VERSION: string

const HELP = `Glyph Guard ${GUARD_VERSION}: what you approved is what runs.

  npx @glyphp/guard on [server]       protect the MCP servers you already use
  npx @glyphp/guard status            what is protected and what is not
  npx @glyphp/guard review [server]   decide on new and paused tools
  npx @glyphp/guard update [server]   move to newer versions, at least 3 days old
  npx @glyphp/guard off [server]      put everything back

  on --yes                 do not ask for confirmation
  update --allow-recent    accept versions published less than 3 days ago

Works with Claude Code, Claude Desktop, Cursor and Codex, on macOS and Linux.`

const ownFile = fileURLToPath(import.meta.url)

async function main(argv: string[]): Promise<number | undefined> {
  if (argv[0] === 'run') {
    // Started by a client. The data sits next to this copy of Guard.
    const [, id, separator, ...args] = argv
    if (!id || separator !== '--' || !/^[a-z0-9-]+$/.test(id)) throw new Error('bad "run" command')
    runServer(dirname(ownFile), id, args)
    return undefined
  }
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    options: {
      yes: { type: 'boolean', short: 'y' },
      'allow-recent': { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  })
  const [command, only, ...rest] = positionals
  if (values.version) {
    console.log(GUARD_VERSION)
    return 0
  }
  if (values.help || command === undefined) {
    console.log(HELP)
    return 0
  }
  if (rest.length > 0) throw new Error(`unexpected "${rest[0]}"`)
  if (process.platform === 'win32') throw new Error('Windows is not supported yet')

  const home = guardHome()
  const interactive = process.stdin.isTTY && process.stdout.isTTY
  const terminal: Terminal = {
    print: (line) => console.log(line),
    ...(interactive ? { confirm } : {}),
  }
  switch (command) {
    case 'on':
      return turnOn(home, ownFile, terminal, {
        ...(values.yes ? { yes: true } : {}),
        ...(only === undefined ? {} : { only }),
      })
    case 'off':
      return turnOff(home, terminal, only)
    case 'status':
      return status(home, terminal)
    case 'review':
      return review(home, terminal, only)
    case 'update':
      return update(home, terminal, {
        ...(values['allow-recent'] ? { allowRecent: true } : {}),
        ...(only === undefined ? {} : { only }),
      })
    default:
      throw new Error(`unknown command "${command}". Run "npx @glyphp/guard --help"`)
  }
}

async function confirm(question: string): Promise<boolean> {
  const prompt = createInterface({ input: process.stdin, output: process.stdout })
  try {
    return /^y(es)?$/i.test((await prompt.question(`${question} [y/N] `)).trim())
  } finally {
    prompt.close()
  }
}

try {
  const code = await main(process.argv.slice(2))
  if (code !== undefined) process.exitCode = code
} catch (err) {
  console.error(`[glyph-guard] ${err instanceof Error ? err.message : String(err)}`)
  process.exitCode = 1
}
