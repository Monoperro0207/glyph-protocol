import { spawn } from 'node:child_process'
import { join } from 'node:path'
import { GuardFilter } from './filter.js'
import { type Fingerprints, findTampering } from './freeze.js'
import { sameJson } from './growth.js'
import { readLines } from './lines.js'
import {
  filesPath,
  readApproved,
  readJson,
  readPending,
  readServer,
  type ServerRecord,
  serverDir,
  writePending,
} from './store.js'
import type { ApprovedTools } from './tools.js'

/** The program a protected server runs, given the arguments from the client's config. */
export function launchOf(
  dir: string,
  record: ServerRecord,
  args: string[],
): { command: string; args: string[] } {
  if (!record.package) {
    const [command, ...rest] = args
    if (command === undefined) throw new Error('no command to run')
    return { command, args: rest }
  }
  const entry = join(dir, record.package.folder, record.package.entry)
  return record.package.node
    ? { command: process.execPath, args: [entry, ...args] }
    : { command: entry, args }
}

function approvedTools(dir: string): ApprovedTools {
  const approved = readApproved(dir)
  if (approved?.version !== 1 || !Array.isArray(approved.tools)) {
    throw new Error('its approved tools are missing')
  }
  return approved
}

/** What the client starts instead of the server: `guard.mjs run <id> -- <args>`. */
export function runServer(home: string, id: string, args: string[]): void {
  const dir = serverDir(home, id)
  const record = readServer(dir)
  if (!record) throw new Error(`no protected server "${id}"`)
  approvedTools(dir)
  if (record.package) {
    const files = readJson<Fingerprints>(filesPath(dir, record.package.folder))
    if (!files) throw new Error('its file list is missing')
    const changed = findTampering(join(dir, record.package.folder), files)
    if (changed !== undefined) {
      throw new Error(
        `its installed code changed after you approved it (${JSON.stringify(changed)}). ` +
          'Run "npx @glyphp/guard off" and then "on" to install it again.',
      )
    }
  }

  const launch = launchOf(dir, record, args)
  const child = spawn(launch.command, launch.args, { stdio: ['pipe', 'pipe', 'inherit'] })
  const filter = new GuardFilter({
    approved: () => approvedTools(dir),
    onPending: (items) => {
      if (!sameJson(items, readPending(dir))) writePending(dir, items)
    },
    toServer: (line) => child.stdin.write(`${line}\n`),
    toClient: (line) => process.stdout.write(`${line}\n`),
  })
  readLines(process.stdin, (line) => filter.fromClient(line))
  readLines(child.stdout, (line) => filter.fromServer(line))
  process.stdin.on('end', () => child.stdin.end())
  child.stdin.on('error', () => {})
  process.stdout.on('error', () => child.kill())
  for (const signal of ['SIGINT', 'SIGTERM', 'SIGHUP'] as const) {
    process.on(signal, () => child.kill(signal))
  }
  child.on('error', (err) => {
    console.error(`[glyph-guard] could not start ${JSON.stringify(record.name)}: ${err.message}`)
    process.exitCode = 1
    process.stdin.destroy()
  })
  child.on('close', (code) => {
    process.exitCode = code ?? 1
    process.stdin.destroy()
  })
}
