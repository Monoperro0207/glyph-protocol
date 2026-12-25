import { createHash } from 'node:crypto'
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { basename, dirname, isAbsolute, join } from 'node:path'
// The CLI's escaping for untrusted text; the bundle includes only this file.
import { safeText } from '../../cli/src/terminal-safe.js'
import { basicEnvironment, type Offered, readOfferedTools } from './capture.js'
import {
  type ConfiguredServer,
  currentCommand,
  discover,
  expand,
  replaceCommand,
} from './clients.js'
import { copyData, findNpxData, writtenByServer } from './data.js'
import { type Fingerprints, freeze, waitLimit } from './freeze.js'
import { sameJson } from './growth.js'
import { type PackageRequest, parseRequest, withoutVersion } from './request.js'
import { launchOf } from './run.js'
import {
  type CommandLine,
  type FrozenPackage,
  filesPath,
  readApproved,
  readJson,
  readPending,
  readServer,
  runtimePath,
  type ServerRecord,
  serverDir,
  serversDir,
  writeApproved,
  writeFileAtomic,
  writePending,
  writeServer,
} from './store.js'
import { approveTools, type PendingItem, reviewTools } from './tools.js'

export interface Terminal {
  print: (line: string) => void
  /** Asks a yes/no question. `undefined` when nobody is there to answer. */
  confirm?: (question: string) => Promise<boolean>
}

const message = (err: unknown) => (err instanceof Error ? err.message : String(err))
const plural = (n: number, word: string) => `${n} ${word}${n === 1 ? '' : 's'}`
const label = (r: { name: string; client: string }) => `${safeText(r.name)} (${r.client})`

function records(home: string): { dir: string; record: ServerRecord }[] {
  if (!existsSync(serversDir(home))) return []
  return readdirSync(serversDir(home))
    .sort()
    .flatMap((id) => {
      const dir = serverDir(home, id)
      const record = readServer(dir)
      return record ? [{ dir, record }] : []
    })
}

const matching = (home: string, name: string | undefined) =>
  records(home).filter(({ record }) => name === undefined || record.name === name)

const isProtected = (home: string, line: CommandLine) =>
  line.args?.[0] === runtimePath(home) && line.args[1] === 'run'

function idOf(server: ConfiguredServer): string {
  const place = JSON.stringify([server.configFile, ...server.configPath])
  const slug = server.name
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .slice(0, 40)
  return `${slug}-${createHash('sha256').update(place).digest('hex').slice(0, 8)}`
}

/**
 * The Node the config will start Guard with. A bare `npx` means the client
 * finds Node on its PATH, and that keeps working after Node is upgraded.
 */
function nodeFor(command: string): string {
  if (command === 'npx') return 'node'
  const sibling = join(dirname(command), 'node')
  return isAbsolute(command) && basename(command) === 'npx' && existsSync(sibling)
    ? sibling
    : process.execPath
}

const backupOf = (home: string, file: string): string => {
  const place = createHash('sha256').update(file).digest('hex').slice(0, 8)
  return join(home, 'backups', `${place}-${basename(file)}`)
}

/** Config files often hold keys: their copies go once Guard no longer changes the original. */
function dropBackups(home: string): void {
  const folder = join(home, 'backups')
  if (!existsSync(folder)) return
  const needed = new Set(records(home).map(({ record }) => backupOf(home, record.configFile)))
  for (const name of readdirSync(folder)) {
    if (!needed.has(join(folder, name))) rmSync(join(folder, name))
  }
}

async function capture(
  dir: string,
  record: ServerRecord,
  args: string[],
  server: ConfiguredServer,
): Promise<Offered> {
  const launch = launchOf(dir, record, args)
  // Stands in for the open project: whichever one it is, the tools are the same.
  const workspace = mkdtempSync(join(tmpdir(), 'guard-workspace-'))
  const fill = (text: string) => expand(text, workspace)
  try {
    const env = Object.entries(server.env).map(([k, v]) => [k, fill(v)])
    return await readOfferedTools({
      command: fill(launch.command),
      args: launch.args.map(fill),
      env: { ...basicEnvironment(), ...Object.fromEntries(env) },
      ...(server.cwd === undefined ? {} : { cwd: fill(server.cwd) }),
    })
  } finally {
    rmSync(workspace, { recursive: true, force: true })
  }
}

function saveFrozen(dir: string, frozen: FrozenPackage, files: Fingerprints): void {
  writeFileAtomic(filesPath(dir, frozen.folder), JSON.stringify(files))
}

async function protect(home: string, server: ConfiguredServer): Promise<string> {
  const id = idOf(server)
  const dir = serverDir(home, id)
  const original: CommandLine = {
    command: server.command,
    ...(server.args ? { args: server.args } : {}),
  }
  const base = {
    version: 1 as const,
    id,
    name: server.name,
    client: server.client,
    configFile: server.configFile,
    configPath: server.configPath,
    original,
  }
  const written = (args: string[]): CommandLine => ({
    command: nodeFor(server.command),
    args: [runtimePath(home), 'run', id, '--', ...args],
  })
  // Left over from an attempt that stopped halfway: the config never used it.
  rmSync(dir, { recursive: true, force: true })
  mkdirSync(dir, { recursive: true, mode: 0o700 })
  try {
    let record: ServerRecord | undefined
    let offered: Offered | undefined
    let copied = ''
    let notFrozen = 'Guard only knows how to freeze npx and uvx servers'
    const request = parseRequest(original)
    if (request) {
      try {
        const { frozen, files } = await freeze(request, dir, 'code-1', { before: waitLimit() })
        if (frozen.ecosystem === 'npm') {
          const installed = join(dir, frozen.folder, 'node_modules', frozen.name)
          const data = findNpxData(frozen.name, installed)
          if (data) {
            copyData(data.folder, installed, data.paths)
            copied = `. It keeps data next to its code, copied from ${data.folder}: ${data.paths.join(', ')}`
          }
        }
        record = { ...base, written: written(request.args), package: frozen }
        offered = await capture(dir, record, request.args, server)
        saveFrozen(dir, frozen, files)
      } catch (err) {
        notFrozen = message(err)
        offered = undefined
        rmSync(join(dir, 'code-1'), { recursive: true, force: true })
      }
    }
    if (!record || !offered) {
      const args = [server.command, ...(server.args ?? [])]
      record = { ...base, written: written(args), notFrozen }
      offered = await capture(dir, record, args, server)
    }
    writeApproved(dir, { version: 1, approvedAt: new Date().toISOString(), ...offered })
    writeServer(dir, record)
    if (!replaceCommand(server.configFile, server.configPath, original, record.written)) {
      throw new Error('its config changed meanwhile; run this again')
    }
    const tools = plural(offered.tools.length, 'tool')
    return record.package
      ? `protected: ${record.package.name} ${record.package.version} and its dependencies frozen (${plural(record.package.packageCount, 'package')}), ${tools} approved${safeText(copied)}`
      : `partly protected: ${tools} approved, but its code can still change (${safeText(notFrozen)})`
  } catch (err) {
    rmSync(dir, { recursive: true, force: true })
    throw err
  }
}

/** Protects every server the person's clients have configured. */
export async function turnOn(
  home: string,
  ownFile: string,
  terminal: Terminal,
  options: { yes?: boolean; only?: string } = {},
): Promise<number> {
  const { servers, skipped } = discover()
  const wanted = servers.filter((s) => options.only === undefined || s.name === options.only)
  const already = wanted.filter((s) => isProtected(home, s))
  const targets = wanted.filter((s) => !isProtected(home, s))
  if (already.length > 0) terminal.print(`Already protected: ${already.map(label).join(', ')}`)
  for (const { what, why } of skipped) terminal.print(`Not touched: ${safeText(what)}: ${why}`)
  if (targets.length === 0) {
    terminal.print('Nothing new to protect.')
    return already.length > 0 ? 0 : 1
  }

  terminal.print('')
  terminal.print(
    'Guard will start each of these once to read its tools, and approve them as they are now:',
  )
  for (const s of targets) {
    terminal.print(
      `  ${label(s)}: ${safeText([s.command, ...(s.args ?? [])].map(hideSecret).join(' '))}`,
    )
  }
  terminal.print(
    'It saves a copy of each config file first. "npx @glyphp/guard off" undoes everything.',
  )
  if (!options.yes) {
    if (!terminal.confirm) {
      terminal.print('Run this in a terminal to confirm, or add --yes.')
      return 1
    }
    if (!(await terminal.confirm('Continue?'))) return 1
  }

  mkdirSync(home, { recursive: true, mode: 0o700 })
  if (ownFile !== runtimePath(home)) {
    writeFileAtomic(runtimePath(home), readFileSync(ownFile, 'utf8'), 0o700)
  }
  const inUse = new Set(records(home).map(({ record }) => record.configFile))
  for (const file of new Set(targets.map((s) => s.configFile))) {
    // A file Guard already changed keeps its copy from before Guard.
    if (!inUse.has(file)) writeFileAtomic(backupOf(home, file), readFileSync(file, 'utf8'))
  }
  terminal.print(`Copies saved in ${join(home, 'backups')}`)
  terminal.print('')
  let failed = 0
  for (const server of targets) {
    try {
      terminal.print(`${label(server)}: ${await protect(home, server)}`)
    } catch (err) {
      failed++
      terminal.print(`${label(server)}: NOT protected: ${safeText(message(err))}`)
    }
  }
  dropBackups(home)
  if (failed < targets.length) {
    terminal.print('')
    terminal.print('Restart your apps so they start using Guard.')
  }
  return failed > 0 ? 1 : 0
}

/** Arguments often carry tokens; the terminal does not need them. */
function hideSecret(arg: string, index: number): string {
  if (index === 0) return arg
  return arg
    .replace(/^(--?[\w-]*(?:key|token|secret|password)[\w-]*=).+$/i, '$1…')
    .replace(/(?<![\w./-])(?=[A-Za-z0-9_-]*\d)[A-Za-z0-9_-]{24,}(?![\w./-])/g, '…')
}

/** Saves what a server wrote inside its frozen copy before that copy is deleted. */
function keepData(home: string, dir: string, record: ServerRecord): string | undefined {
  if (!record.package) return undefined
  const from = join(dir, record.package.folder)
  const paths = writtenByServer(from, installedFiles(dir, record.package))
  if (paths.length === 0) return undefined
  const target = join(home, 'kept', `${record.id}-${Date.now()}`)
  copyData(from, target, paths)
  return target
}

const installedFiles = (dir: string, frozen: FrozenPackage): Fingerprints =>
  readJson<Fingerprints>(filesPath(dir, frozen.folder)) ?? {}

/** Puts the original commands back. */
export function turnOff(home: string, terminal: Terminal, only?: string): number {
  const targets = matching(home, only)
  if (targets.length === 0) terminal.print('Guard is not protecting anything here.')
  let left = 0
  for (const { dir, record } of targets) {
    try {
      const now = currentCommand(record.configFile, record.configPath)
      if (
        now &&
        !replaceCommand(record.configFile, record.configPath, record.written, record.original)
      ) {
        if (isProtected(home, now)) throw new Error('its config was edited by hand')
        // Someone already pointed it elsewhere: nothing to restore.
      }
      const kept = keepData(home, dir, record)
      rmSync(dir, { recursive: true, force: true })
      terminal.print(`${label(record)}: back to how it was`)
      if (kept) terminal.print(`  the data it saved next to its code is now in ${kept}`)
    } catch (err) {
      left++
      terminal.print(`${label(record)}: not restored: ${safeText(message(err))}`)
      terminal.print(`  its original command: ${safeText(JSON.stringify(record.original))}`)
    }
  }
  dropBackups(home)
  if (targets.length > left) terminal.print('Restart your apps to finish.')
  return left > 0 ? 1 : 0
}

export function status(home: string, terminal: Terminal): number {
  const all = records(home)
  for (const { dir, record } of all) {
    const { package: frozen } = record
    const code = frozen
      ? `code frozen at ${frozen.name} ${frozen.version} (${frozen.frozenAt.slice(0, 10)})`
      : `code can still change: ${safeText(record.notFrozen ?? '')}`
    const pending = readPending(dir)
    const count = (kind: PendingItem['kind']) => pending.filter((p) => p.kind === kind).length
    const tools = readApproved(dir)?.tools.length ?? 0
    const now = currentCommand(record.configFile, record.configPath)
    terminal.print(label(record))
    if (!now || !isProtected(home, now)) {
      terminal.print('  NOT IN USE: its config no longer goes through Guard')
    }
    terminal.print(`  ${code}`)
    terminal.print(
      `  ${plural(tools, 'tool')} approved, ${count('grew')} paused, ${count('new')} new and switched off, ${count('text')} with other changes`,
    )
  }
  const { servers, skipped } = discover()
  const open = servers.filter((s) => !isProtected(home, s))
  for (const s of open) terminal.print(`${label(s)}: NOT protected. Run "npx @glyphp/guard on"`)
  for (const { what, why } of skipped) terminal.print(`${safeText(what)}: not protected, ${why}`)
  if (all.length + open.length + skipped.length === 0) terminal.print('No MCP servers found.')
  return 0
}

const HEADINGS = {
  grew: 'PAUSED, asks for more than you approved',
  new: 'NEW, switched off',
  text: 'CHANGED without gaining power, still using what you approved',
} as const

/** Shows what is waiting and records the person's answer to each item. */
export async function review(home: string, terminal: Terminal, only?: string): Promise<number> {
  let shown = 0
  let approvedCount = 0
  for (const { dir, record } of matching(home, only)) {
    const pending = readPending(dir)
    for (const kind of ['grew', 'new', 'text'] as const) {
      for (const item of pending.filter((p) => p.kind === kind)) {
        shown++
        terminal.print('')
        terminal.print(`${label(record)}: ${safeText(item.name)}: ${HEADINGS[kind]}`)
        for (const change of item.changes) terminal.print(`  - ${safeText(change)}`)
        const before = readApproved(dir)?.tools.find((t) => t.name === item.name)
        if (before && before.description !== item.tool.description) {
          terminal.print(`  text you approved: ${safeText(before.description ?? '(none)')}`)
        }
        terminal.print(`  text now: ${safeText(item.tool.description ?? '(none)')}`)
        if (!terminal.confirm) continue
        if (!(await terminal.confirm(kind === 'new' ? 'Switch it on?' : 'Approve the change?'))) {
          continue
        }
        const approved = readApproved(dir)
        if (!approved) throw new Error(`${record.name}: its approved tools are missing`)
        writeApproved(dir, approveTools(approved, [item.tool]))
        // The proxy may have written a newer version while the person read this one.
        writePending(
          dir,
          readPending(dir).filter((p) => p.name !== item.name || !sameJson(p.tool, item.tool)),
        )
        approvedCount++
      }
    }
  }
  if (shown === 0) terminal.print('Nothing to review.')
  else if (!terminal.confirm) terminal.print('\nTo decide, run this yourself in a terminal.')
  if (approvedCount > 0)
    terminal.print('\nSaved. Restart your apps to see the tools you switched on.')
  return 0
}

/** Moves frozen servers to the newest version that has been public long enough. */
export async function update(
  home: string,
  terminal: Terminal,
  options: { only?: string; allowRecent?: boolean } = {},
): Promise<number> {
  let failed = 0
  const targets = matching(home, options.only).filter(({ record }) => record.package)
  if (targets.length === 0) terminal.print('No frozen servers to update.')
  const { servers } = discover()
  for (const { dir, record } of targets) {
    const current = record.package as FrozenPackage
    const folder = `code-${Date.now()}`
    const discard = () => rmSync(join(dir, folder), { recursive: true, force: true })
    try {
      const configured = servers.find((s) => idOf(s) === record.id)
      const args = configured?.args
      if (!configured || !args || !isProtected(home, configured)) {
        throw new Error('its config no longer goes through Guard')
      }
      const request: PackageRequest = {
        ecosystem: current.ecosystem,
        name: current.name,
        request: withoutVersion(current.ecosystem, current.request),
        ...(current.extras ? { extras: current.extras } : {}),
        ...(current.python ? { python: current.python } : {}),
        bin: current.bin,
        args: [],
      }
      const { frozen, files } = await freeze(
        request,
        dir,
        folder,
        options.allowRecent ? {} : { before: waitLimit() },
      )
      const old = join(dir, current.folder)
      if (sameLock(old, join(dir, folder)) || olderVersion(frozen.version, current.version)) {
        discard()
        terminal.print(`${label(record)}: already up to date (${current.version})`)
        continue
      }
      const next: ServerRecord = { ...record, package: { ...frozen, request: current.request } }
      // Before the first start, or the server would begin with empty data.
      copyData(old, join(dir, folder), writtenByServer(old, installedFiles(dir, current)))
      const offered = await capture(dir, next, args.slice(args.indexOf('--') + 1), configured)
      const approved = readApproved(dir)
      if (!approved) throw new Error('its approved tools are missing')
      const pending = reviewTools(offered.tools, approved)
      saveFrozen(dir, frozen, files)
      writePending(dir, pending)
      writeServer(dir, next)
      // Sessions that are open keep running the version before this one.
      for (const name of readdirSync(dir)) {
        const keep = [folder, current.folder].some((f) => name === f || name === `${f}.json`)
        if (name.startsWith('code-') && !keep) {
          rmSync(join(dir, name), { recursive: true, force: true })
        }
      }
      const paused = pending.filter((p) => p.kind === 'grew').length
      const added = pending.filter((p) => p.kind === 'new').length
      terminal.print(
        `${label(record)}: ${current.version === frozen.version ? `${frozen.version} with newer dependencies` : `${current.version} -> ${frozen.version}`}. ` +
          (paused + added > 0
            ? `${paused} paused, ${added} new and switched off. Run "npx @glyphp/guard review"`
            : 'No tool gained power'),
      )
    } catch (err) {
      failed++
      discard()
      terminal.print(`${label(record)}: stays at ${current.version}: ${safeText(message(err))}`)
    }
  }
  return failed > 0 ? 1 : 0
}

function sameLock(a: string, b: string): boolean {
  return ['package-lock.json', 'uv.lock'].every((name) => {
    const [x, y] = [a, b].map((dir) => join(dir, name))
    if (!existsSync(x as string) || !existsSync(y as string)) return !existsSync(y as string)
    const read = (path: string) => readFileSync(path, 'utf8').replace(/^exclude-newer = .*$/m, '')
    return read(x as string) === read(y as string)
  })
}

/** True when `a` is an earlier release than `b`, comparing the numbers only. */
export function olderVersion(a: string, b: string): boolean {
  const parts = (v: string) =>
    (v.split(/[-+]/)[0] as string).split('.').map((n) => Number.parseInt(n, 10) || 0)
  const [x, y] = [parts(a), parts(b)]
  for (let i = 0; i < Math.max(x.length, y.length); i++) {
    const difference = (x[i] ?? 0) - (y[i] ?? 0)
    if (difference !== 0) return difference < 0
  }
  return false
}
