import assert from 'node:assert/strict'
import { chmod, mkdir, mkdtemp, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { Pin } from '@glyphp/types'
import { FilePendingAuditQueue, FilePinStore, type PendingAuditEntry } from '../src/index.js'

// Windows has no POSIX permission bits.
const skip = process.platform === 'win32'

const pin = { toolName: 'a', approvedAt: '2026-01-01T00:00:00.000Z', card: {} } as unknown as Pin
const parked = { toolName: 'a', newCard: {}, diff: {} } as unknown as PendingAuditEntry
const mode = async (path: string) => ((await stat(path)).mode & 0o777).toString(8)

async function withTmpDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'glyph-modes-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('store files are 0600 and the directories created for them 0700', { skip }, async () => {
  await withTmpDir(async (dir) => {
    const pins = join(dir, 'x', 'y', 'pins.json')
    let lock = ''
    await new FilePinStore(pins).update('a', async () => {
      lock = await mode(`${pins}.lock`)
      return pin
    })
    const queue = join(dir, 'z', 'queue.json')
    await new FilePendingAuditQueue(queue).enqueue(parked)

    assert.equal(lock, '600')
    assert.equal(await mode(pins), '600')
    assert.equal(await mode(queue), '600')
    for (const created of ['x', 'x/y', 'z']) {
      assert.equal(await mode(join(dir, created)), '700', created)
    }
  })
})

test('a write narrows an existing file, not an existing directory', { skip }, async () => {
  await withTmpDir(async (dir) => {
    const shared = join(dir, 'shared')
    await mkdir(shared)
    await chmod(shared, 0o755)
    const path = join(shared, 'pins.json')
    await writeFile(path, JSON.stringify({ version: 1, pins: {} }))
    await chmod(path, 0o666)

    await new FilePinStore(path).set(pin)

    assert.equal(await mode(path), '600')
    assert.equal(await mode(shared), '755')
  })
})
