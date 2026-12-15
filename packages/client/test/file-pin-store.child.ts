/**
 * Worker for the multi-process test in file-pin-store-concurrency.test.ts (not
 * a test file itself). Usage: <pins> <queue> <workerId> <count> <startAtMs>.
 * Waits until startAtMs so every worker writes at the same time, then, per
 * iteration, sets its own pin, parks its own queue entry and increments the
 * shared "counter" pin through update(), a read-modify-write on one key.
 */
import type { Pin } from '@glyphp/types'
import type { PendingAuditEntry } from '../src/audit-queue.js'
import { FilePendingAuditQueue } from '../src/file-audit-queue.js'
import { FilePinStore } from '../src/file-pin-store.js'

const [pinsPath, queuePath, workerId, countArg, startAtArg] = process.argv.slice(2)
if (!pinsPath || !queuePath || !workerId || !countArg || !startAtArg) {
  throw new Error('usage: <pins> <queue> <workerId> <count> <startAtMs>')
}
const count = Number(countArg)
const pins = new FilePinStore(pinsPath, { lockTimeoutMs: 60_000 })
const queue = new FilePendingAuditQueue(queuePath, { lockTimeoutMs: 60_000 })

const fakePin = (toolName: string, n = 0): Pin =>
  ({ toolName, approvedAt: new Date().toISOString(), card: { id: `id-${n}` } }) as unknown as Pin

await new Promise((r) => setTimeout(r, Math.max(0, Number(startAtArg) - Date.now())))
for (let i = 0; i < count; i++) {
  const name = `w${workerId}-${i}`
  await pins.set(fakePin(name))
  await queue.enqueue({ toolName: name, detectedAt: String(i) } as unknown as PendingAuditEntry)
  await pins.update('counter', (cur) => {
    const n = cur ? Number(String(cur.card.id).slice(3)) : 0
    return fakePin('counter', n + 1)
  })
}
