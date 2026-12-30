import { randomUUID } from 'node:crypto'
import { link, mkdir, open, readFile, rename, stat, unlink } from 'node:fs/promises'
import { hostname } from 'node:os'
import { dirname, resolve } from 'node:path'
import type { Pin } from '@glyphp/types'
import type { PinStore } from './pins.js'

/** Tuning for the cross-process lock that serializes writes to a store file. */
export interface FileStoreOptions {
  /**
   * How long a write waits for another writer's lock before failing with an
   * error. Default 10 000 ms.
   */
  lockTimeoutMs?: number
  /**
   * A lock older than this is considered abandoned and is broken, even when
   * its owner cannot be shown to be dead (another host, an unreadable lock).
   * A lock held by a dead process on this host is broken immediately.
   * Default 30 000 ms. A write normally holds the lock for milliseconds.
   */
  staleLockMs?: number
}

/**
 * Thrown when a store file exists but cannot be parsed or has the wrong
 * shape. The store fails closed: it neither treats the file as empty nor
 * overwrites it, so a human decision recorded in it is never silently lost.
 */
export class StoreFileError extends Error {
  constructor(
    readonly path: string,
    message: string,
  ) {
    super(message)
    this.name = 'StoreFileError'
  }
}

/** Store files say which tools and keys the user trusts: owner access only. */
const FILE_MODE = 0o600
const DIR_MODE = 0o700

const DEFAULT_LOCK_TIMEOUT_MS = 10_000
const DEFAULT_STALE_LOCK_MS = 30_000

/**
 * In-process serialization per absolute file path, shared by every store
 * instance in this process. The file lock below does the same across
 * processes; this only saves polling between instances of one process.
 */
const inProcessTails = new Map<string, Promise<unknown>>()

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms))

/**
 * A JSON file holding `{ version: 1, [key]: { [name]: value } }`, read fresh
 * on every access and written only through {@link update}: a read-modify-write
 * of the current file content under an exclusive lock, committed with an
 * atomic temp-file + rename. Shared by {@link FilePinStore},
 * `FilePendingAuditQueue` and `FileKeyRegistryStore`; not exported from the
 * package root.
 *
 * The file, its temp files and its lock are created with mode 0600, so a file
 * with wider permissions is narrowed by the next write. Directories created
 * for it get 0700; one that already exists is left as it is.
 *
 * Reads take no lock: a rename replaces the file atomically, so a reader sees
 * either the old or the new complete file. Every read re-parses the file —
 * there is no cache — so a change written by another process (for example
 * `glyph revoke` while an agent is running) is visible on the next read.
 */
export class LockedJsonMapFile<V> {
  readonly path: string
  private readonly lockPath: string
  private readonly lockTimeoutMs: number
  private readonly staleLockMs: number

  constructor(
    path: string,
    private readonly key: 'pins' | 'entries' | 'registries',
    private readonly kind: string,
    options?: FileStoreOptions,
  ) {
    this.path = resolve(path)
    this.lockPath = `${this.path}.lock`
    this.lockTimeoutMs = options?.lockTimeoutMs ?? DEFAULT_LOCK_TIMEOUT_MS
    this.staleLockMs = options?.staleLockMs ?? DEFAULT_STALE_LOCK_MS
  }

  /** The current file content. A missing file is empty; a corrupt one throws. */
  async read(): Promise<Map<string, V>> {
    let raw: string
    try {
      raw = await readFile(this.path, 'utf8')
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return new Map()
      throw err
    }
    return this.parse(raw)
  }

  /**
   * Runs `fn` on the current file content while holding the write lock, and
   * writes the map back if `fn` changed it. `fn` must apply only its own
   * operation's change; everything else in the map is what is on disk now.
   */
  async update<T>(fn: (map: Map<string, V>) => T | Promise<T>): Promise<T> {
    return this.serializeInProcess(async () => {
      await mkdir(dirname(this.path), { recursive: true, mode: DIR_MODE })
      const token = await this.acquireLock()
      try {
        const map = await this.read()
        const before = this.serialize(map)
        const result = await fn(map)
        const after = this.serialize(map)
        if (after !== before) await this.commit(after, token)
        return result
      } finally {
        await this.releaseLock(token)
      }
    })
  }

  private parse(raw: string): Map<string, V> {
    const corrupt = (why: string) =>
      new StoreFileError(
        this.path,
        `${this.path} is corrupt or half-written (${why}). Refusing to read or overwrite it: ` +
          'restore it from a backup, or move it aside deliberately to start an empty store.',
      )
    if (raw.trim() === '') throw corrupt('the file is empty')
    let parsed: unknown
    try {
      parsed = JSON.parse(raw)
    } catch (err) {
      throw corrupt(`not valid JSON: ${(err as Error).message}`)
    }
    if (!isPlainObject(parsed) || parsed.version !== 1 || !isPlainObject(parsed[this.key])) {
      throw new StoreFileError(this.path, `${this.path} is not a v1 Glyph ${this.kind} file`)
    }
    const entries = Object.entries(parsed[this.key] as Record<string, unknown>)
    for (const [name, value] of entries) {
      if (!isPlainObject(value)) throw corrupt(`entry "${name}" is not an object`)
    }
    return new Map(entries as [string, V][])
  }

  private serialize(map: Map<string, V>): string {
    return `${JSON.stringify({ version: 1, [this.key]: Object.fromEntries(map) }, null, 2)}\n`
  }

  private async serializeInProcess<T>(fn: () => Promise<T>): Promise<T> {
    const previous = inProcessTails.get(this.path) ?? Promise.resolve()
    const run = previous.then(fn, fn)
    const tail = run.catch(() => undefined)
    inProcessTails.set(this.path, tail)
    try {
      return await run
    } finally {
      if (inProcessTails.get(this.path) === tail) inProcessTails.delete(this.path)
    }
  }

  /** Writes a temp file in the same directory, fsyncs it and renames it over the store. */
  private async commit(content: string, token: string): Promise<void> {
    const tmp = `${this.path}.${process.pid}.${randomUUID()}.tmp`
    try {
      const fh = await open(tmp, 'wx', FILE_MODE)
      try {
        await fh.writeFile(content, 'utf8')
        await fh.sync()
      } finally {
        await fh.close()
      }
      // A lock broken as stale while this process was suspended must not be
      // followed by a write over whatever the new holder committed.
      if (!(await this.holdsLock(token))) {
        throw new Error(
          `lost the write lock on ${this.path} (it was broken as stale); the write was not applied`,
        )
      }
      await renameWithRetry(tmp, this.path)
    } catch (err) {
      await unlink(tmp).catch(() => undefined)
      throw err
    }
    await syncDir(dirname(this.path))
  }

  private async acquireLock(): Promise<string> {
    const token = randomUUID()
    const body = JSON.stringify({
      pid: process.pid,
      host: hostname(),
      token,
      createdAt: Date.now(),
    })
    const deadline = Date.now() + this.lockTimeoutMs
    let delay = 5
    for (;;) {
      try {
        const fh = await open(this.lockPath, 'wx', FILE_MODE)
        try {
          await fh.writeFile(body, 'utf8')
        } finally {
          await fh.close()
        }
        return token
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err
      }
      if (await this.breakIfStale()) continue
      if (Date.now() >= deadline) {
        const holder = await readFile(this.lockPath, 'utf8').catch(() => '')
        throw new Error(
          `timed out after ${this.lockTimeoutMs} ms waiting for the lock ${this.lockPath}` +
            (holder ? ` (held by ${holder})` : '') +
            '. If no Glyph process is using this store, delete the lock file.',
        )
      }
      await sleep(delay + Math.random() * delay)
      delay = Math.min(delay * 2, 100)
    }
  }

  /**
   * Breaks the current lock if its owner is a dead process on this host, or it
   * is older than `staleLockMs`. The lock is first renamed aside and compared
   * with what was judged stale, so a lock taken by someone else in between is
   * put back rather than deleted. Returns true when the caller should retry.
   */
  private async breakIfStale(): Promise<boolean> {
    let raw: string
    let mtimeMs: number
    try {
      ;[raw, mtimeMs] = await Promise.all([
        readFile(this.lockPath, 'utf8'),
        stat(this.lockPath).then((s) => s.mtimeMs),
      ])
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true
      throw err
    }
    let info: { pid?: unknown; host?: unknown; createdAt?: unknown } = {}
    try {
      const parsed = JSON.parse(raw)
      if (isPlainObject(parsed)) info = parsed
    } catch {
      // Being written right now, or garbage: only age can make it stale.
    }
    const createdAt = typeof info.createdAt === 'number' ? info.createdAt : mtimeMs
    const deadOwner =
      info.host === hostname() && typeof info.pid === 'number' && !processAlive(info.pid)
    if (!deadOwner && Date.now() - createdAt < this.staleLockMs) return false

    const aside = `${this.lockPath}.stale-${randomUUID()}`
    try {
      await rename(this.lockPath, aside)
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return true
      throw err
    }
    const moved = await readFile(aside, 'utf8').catch(() => raw)
    if (moved !== raw) {
      // Someone took a fresh lock between our read and the rename: put it back.
      await link(aside, this.lockPath).catch(() => undefined)
    }
    await unlink(aside).catch(() => undefined)
    return true
  }

  private async holdsLock(token: string): Promise<boolean> {
    try {
      const parsed = JSON.parse(await readFile(this.lockPath, 'utf8'))
      return isPlainObject(parsed) && parsed.token === token
    } catch {
      return false
    }
  }

  private async releaseLock(token: string): Promise<void> {
    if (await this.holdsLock(token)) await unlink(this.lockPath).catch(() => undefined)
  }
}

function processAlive(pid: number): boolean {
  try {
    process.kill(pid, 0)
    return true
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM'
  }
}

/** rename(), retried briefly on the transient errors Windows raises while a reader has the file open. */
async function renameWithRetry(from: string, to: string): Promise<void> {
  for (let attempt = 0; ; attempt++) {
    try {
      await rename(from, to)
      return
    } catch (err) {
      const code = (err as NodeJS.ErrnoException).code
      if ((code !== 'EPERM' && code !== 'EBUSY' && code !== 'EACCES') || attempt >= 10) throw err
      await sleep(10 * (attempt + 1))
    }
  }
}

/** Best effort: makes the rename durable. Not supported on every platform. */
async function syncDir(dir: string): Promise<void> {
  try {
    const fh = await open(dir, 'r')
    try {
      await fh.sync()
    } finally {
      await fh.close()
    }
  } catch {
    // Windows and some filesystems cannot fsync a directory.
  }
}

/**
 * A {@link PinStore} that persists approvals to a single JSON file shared by
 * any number of processes (an agent and the `glyph` CLI, several agents).
 * On-disk format: `{ "version": 1, "pins": { [toolName]: Pin } }`; `version`
 * lets a future migration change the shape, and keying by tool name keeps a
 * manual edit human-readable.
 *
 * - Every read re-reads the file, so a decision written by another process —
 *   `glyph revoke`, `glyph approve` — is seen on the next `get`/`list`.
 * - Every write is a read-modify-write of the current file that changes only
 *   the one pin it is about, under an exclusive lock file (`<path>.lock`), and
 *   is committed atomically (temp file in the same directory + rename). Two
 *   writers cannot lose each other's update, and no writer puts back state it
 *   read earlier.
 * - A file that cannot be parsed fails closed with a {@link StoreFileError}; it
 *   is never treated as empty or overwritten.
 *
 * {@link update} is a compare-and-set on one pin for callers that must decide
 * on the current pin and write in one step.
 */
export class FilePinStore implements PinStore {
  private readonly file: LockedJsonMapFile<Pin>

  constructor(path: string, options?: FileStoreOptions) {
    if (!path) throw new Error('FilePinStore requires a file path')
    this.file = new LockedJsonMapFile<Pin>(path, 'pins', 'pin', options)
  }

  /** Absolute path of the pin file. */
  get path(): string {
    return this.file.path
  }

  async get(toolName: string): Promise<Pin | undefined> {
    return (await this.file.read()).get(toolName)
  }

  async set(pin: Pin): Promise<void> {
    await this.file.update((pins) => {
      pins.set(pin.toolName, pin)
    })
  }

  /** Returns every pin currently stored, in file order. */
  async list(): Promise<Pin[]> {
    return Array.from((await this.file.read()).values())
  }

  /**
   * Atomic read-decide-write on one pin: `fn` receives the pin as it is on disk
   * now, under the write lock, and returns the pin to store, or `undefined` to
   * leave it unchanged. No other writer can change the pin between the read
   * and the write. Returns the pin as stored afterwards.
   *
   * Use it to make a write conditional, e.g. promote only if the pin is still
   * the audited base and not revoked:
   * `store.update(name, (cur) => cur && !cur.revokedAt && cur.card.id === base.card.id ? next : undefined)`.
   */
  async update(
    toolName: string,
    fn: (current: Pin | undefined) => Pin | undefined | Promise<Pin | undefined>,
  ): Promise<Pin | undefined> {
    return this.file.update(async (pins) => {
      const next = await fn(pins.get(toolName))
      if (next === undefined) return pins.get(toolName)
      if (next.toolName !== toolName) {
        throw new Error(`update("${toolName}") returned a pin for "${next.toolName}"`)
      }
      pins.set(toolName, next)
      return next
    })
  }
}
