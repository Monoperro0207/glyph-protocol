import { randomBytes } from 'node:crypto'
import {
  chmodSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  statSync,
  writeFileSync,
} from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import type { ApprovedTools, PendingItem } from './tools.js'

/** What Guard replaced in a client's config, and what it wrote instead. */
export interface CommandLine {
  command: string
  args?: string[]
}

export interface FrozenPackage {
  ecosystem: 'npm' | 'pypi'
  name: string
  version: string
  /** What the config asked for, reused by `guard update`. */
  request: string
  /** Extra packages (`uvx --with`) and the Python the config asked for. */
  extras?: string[]
  python?: string
  /** Name of the executable inside the package. */
  bin: string
  /** Installed copy, relative to the server's folder. */
  folder: string
  /** Executable to run, relative to `folder`, and whether Node runs it. */
  entry: string
  node: boolean
  frozenAt: string
  packageCount: number
}

export interface ServerRecord {
  version: 1
  id: string
  name: string
  client: string
  configFile: string
  /** Path of the entry inside the config file. */
  configPath: string[]
  original: CommandLine
  written: CommandLine
  /** Present when the code is frozen. Absent: only the tools are protected. */
  package?: FrozenPackage
  /** Why the code could not be frozen. */
  notFrozen?: string
}

export const guardHome = (): string => join(homedir(), '.glyph', 'guard')
export const runtimePath = (home: string): string => join(home, 'guard.mjs')
export const serversDir = (home: string): string => join(home, 'servers')
export const serverDir = (home: string, id: string): string => join(serversDir(home), id)

/** Fingerprints of one installed copy, kept beside its folder. */
export const filesPath = (dir: string, folder: string): string => join(dir, `${folder}.json`)

export function readJson<T>(path: string): T | undefined {
  let raw: string
  try {
    raw = readFileSync(path, 'utf8')
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined
    throw err
  }
  try {
    return JSON.parse(raw) as T
  } catch {
    // A damaged file must not read as "nothing recorded".
    throw new Error(`${path} is damaged`)
  }
}

/** Writes to a sibling file and renames it, so a reader never sees half a file. */
export function writeFileAtomic(path: string, content: string, mode = 0o600): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 })
  const temporary = join(dirname(path), `.${basename(path)}.${randomBytes(4).toString('hex')}`)
  writeFileSync(temporary, content, { mode })
  chmodSync(temporary, mode)
  renameSync(temporary, path)
}

/** Replaces a file someone else owns: follows links and keeps its permissions. */
export function replaceFile(path: string, content: string): void {
  const target = realpathSync(path)
  writeFileAtomic(target, content, statSync(target).mode & 0o777)
}

const writeJson = (path: string, value: unknown) =>
  writeFileAtomic(path, `${JSON.stringify(value, null, 2)}\n`)

export const readServer = (dir: string) => readJson<ServerRecord>(join(dir, 'server.json'))
export const writeServer = (dir: string, value: ServerRecord) =>
  writeJson(join(dir, 'server.json'), value)
export const readApproved = (dir: string) => readJson<ApprovedTools>(join(dir, 'approved.json'))
export const writeApproved = (dir: string, value: ApprovedTools) =>
  writeJson(join(dir, 'approved.json'), value)
export const readPending = (dir: string) => readJson<PendingItem[]>(join(dir, 'pending.json')) ?? []
export const writePending = (dir: string, value: PendingItem[]) =>
  writeJson(join(dir, 'pending.json'), value)
