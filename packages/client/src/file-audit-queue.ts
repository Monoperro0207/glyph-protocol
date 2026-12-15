import type { PendingAuditEntry, PendingAuditQueue } from './audit-queue.js'
import { type FileStoreOptions, LockedJsonMapFile } from './file-pin-store.js'

/**
 * A {@link PendingAuditQueue} that persists parked updates to a single JSON
 * file (`{ version: 1, entries: { [toolName]: entry } }`), so a separate
 * process (e.g. the `glyph audit` CLI) can inspect what an agent has queued
 * and `glyph approve` / `glyph revoke` can drop an entry.
 *
 * Same guarantees as `FilePinStore`: every read re-reads the file, so an entry
 * removed by another process is gone on the next `get`/`list`; every write
 * changes only its own entry, on the current file content, under an exclusive
 * lock file (`<path>.lock`), committed atomically (temp file + rename); a file
 * that cannot be parsed fails closed with a `StoreFileError`.
 */
export class FilePendingAuditQueue implements PendingAuditQueue {
  private readonly file: LockedJsonMapFile<PendingAuditEntry>

  constructor(path: string, options?: FileStoreOptions) {
    if (!path) throw new Error('FilePendingAuditQueue requires a file path')
    this.file = new LockedJsonMapFile<PendingAuditEntry>(path, 'entries', 'pending-audit', options)
  }

  /** Absolute path of the queue file. */
  get path(): string {
    return this.file.path
  }

  async enqueue(entry: PendingAuditEntry): Promise<void> {
    await this.file.update((entries) => {
      entries.set(entry.toolName, entry)
    })
  }

  async get(toolName: string): Promise<PendingAuditEntry | undefined> {
    return (await this.file.read()).get(toolName)
  }

  async list(): Promise<PendingAuditEntry[]> {
    return Array.from((await this.file.read()).values())
  }

  async remove(toolName: string): Promise<void> {
    // Nothing to remove right now: skip the lock (and creating the directory).
    if (!(await this.file.read()).has(toolName)) return
    await this.file.update((entries) => {
      entries.delete(toolName)
    })
  }

  /**
   * Atomic read-decide-write on one entry: `fn` receives the entry as it is on
   * disk now, under the write lock, and returns the entry to store, `null` to
   * remove it, or `undefined` to leave it unchanged. Returns the entry as
   * stored afterwards. Use it for a conditional removal, e.g. drop the entry
   * only if it still holds the card that was promoted.
   */
  async update(
    toolName: string,
    fn: (
      current: PendingAuditEntry | undefined,
    ) => PendingAuditEntry | null | undefined | Promise<PendingAuditEntry | null | undefined>,
  ): Promise<PendingAuditEntry | undefined> {
    return this.file.update(async (entries) => {
      const next = await fn(entries.get(toolName))
      if (next === undefined) return entries.get(toolName)
      if (next === null) {
        entries.delete(toolName)
        return undefined
      }
      if (next.toolName !== toolName) {
        throw new Error(`update("${toolName}") returned an entry for "${next.toolName}"`)
      }
      entries.set(toolName, next)
      return next
    })
  }
}
