import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { hostname, tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import type { Pin } from '@glyphp/types'
import { FilePendingAuditQueue, FilePinStore } from '../src/index.js'

/** Pins are stored as given; the store does not inspect the card. */
function pin(toolName: string, extra: Partial<Pin> = {}): Pin {
  return {
    toolName,
    approvedAt: '2026-12-01T00:00:00.000Z',
    card: { id: `id-${toolName}` },
    ...extra,
  } as unknown as Pin
}

async function withTmpDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'glyph-pin-race-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const onDisk = async (path: string) => JSON.parse(await readFile(path, 'utf8')).pins

test('FilePinStore: a revoke written by another instance is seen on the next get/list', async () => {
  await withTmpDir(async (dir) => {
    const path = join(dir, 'pins.json')
    const agent = new FilePinStore(path)
    const human = new FilePinStore(path)
    await agent.set(pin('t'))
    assert.equal((await agent.get('t'))?.revokedAt, undefined) // agent has read the file

    const current = await human.get('t')
    await human.set({ ...current!, revokedAt: '2026-12-02T00:00:00.000Z', revokeReason: 'rug' })

    assert.equal((await agent.get('t'))?.revokedAt, '2026-12-02T00:00:00.000Z')
    assert.equal((await agent.list())[0]?.revokeReason, 'rug')
  })
})

test('FilePinStore: a write never puts back state read before another instance wrote', async () => {
  await withTmpDir(async (dir) => {
    const path = join(dir, 'pins.json')
    const agent = new FilePinStore(path)
    const human = new FilePinStore(path)
    await agent.set(pin('t'))
    await agent.list()

    await human.set(pin('t', { revokedAt: '2026-12-02T00:00:00.000Z' }))
    await agent.set(pin('other')) // must not rewrite "t" from anything the agent read

    const pins = await onDisk(path)
    assert.equal(pins.t.revokedAt, '2026-12-02T00:00:00.000Z')
    assert.deepEqual(Object.keys(pins).sort(), ['other', 't'])
  })
})

test('FilePinStore: concurrent writes from many instances lose nothing', async () => {
  await withTmpDir(async (dir) => {
    const path = join(dir, 'pins.json')
    const names = Array.from({ length: 40 }, (_, i) => `tool-${i}`)
    await Promise.all(names.map((n) => new FilePinStore(path).set(pin(n))))
    assert.deepEqual(Object.keys(await onDisk(path)).sort(), [...names].sort())
    // No temp file or lock is left behind.
    assert.deepEqual(await readdir(dir), ['pins.json'])
  })
})

test('FilePinStore.update is a compare-and-set on the current pin', async () => {
  await withTmpDir(async (dir) => {
    const path = join(dir, 'pins.json')
    const agent = new FilePinStore(path)
    const human = new FilePinStore(path)
    await agent.set(pin('t'))
    const base = await agent.get('t')

    await human.set(pin('t', { revokedAt: '2026-12-02T00:00:00.000Z' }))

    // The agent promotes only if the pin is still the base it audited.
    const promoted = pin('t', { card: { id: 'id-new' } } as Partial<Pin>)
    const result = await agent.update('t', (cur) =>
      cur && !cur.revokedAt && cur.card.id === base?.card.id ? promoted : undefined,
    )
    assert.equal(result?.revokedAt, '2026-12-02T00:00:00.000Z')
    assert.equal((await onDisk(path)).t.revokedAt, '2026-12-02T00:00:00.000Z')

    await assert.rejects(
      agent.update('t', () => pin('other')),
      /returned a pin for "other"/,
    )
  })
})

for (const [label, content] of [
  ['truncated JSON', '{"version":1,"pins":{"t":{"toolName":"t"'],
  ['an empty file', ''],
  ['a pins array', '{"version":1,"pins":[]}'],
  ['a non-object entry', '{"version":1,"pins":{"t":"x"}}'],
] as const) {
  test(`FilePinStore fails closed on ${label}: reads throw, writes leave the file untouched`, async () => {
    await withTmpDir(async (dir) => {
      const path = join(dir, 'pins.json')
      await writeFile(path, content)
      const store = new FilePinStore(path)
      await assert.rejects(store.get('t'), /corrupt or half-written|not a v1 Glyph pin file/)
      await assert.rejects(store.list(), /corrupt or half-written|not a v1 Glyph pin file/)
      await assert.rejects(store.set(pin('u')), /corrupt or half-written|not a v1 Glyph pin file/)
      await assert.rejects(store.update('u', () => pin('u')))
      assert.equal(await readFile(path, 'utf8'), content)
    })
  })
}

test('FilePinStore breaks a lock left by a dead process on this host', async () => {
  await withTmpDir(async (dir) => {
    const path = join(dir, 'pins.json')
    const dead = spawn(process.execPath, ['-e', ''])
    const deadPid = dead.pid
    await new Promise((r) => dead.on('exit', r))
    await writeFile(
      `${path}.lock`,
      JSON.stringify({ pid: deadPid, host: hostname(), token: 'x', createdAt: Date.now() }),
    )
    await new FilePinStore(path, { lockTimeoutMs: 2000 }).set(pin('t'))
    assert.ok((await onDisk(path)).t)
    assert.deepEqual(await readdir(dir), ['pins.json'])
  })
})

test('FilePinStore waits for a live lock, times out with a clear error, then breaks it once stale', async () => {
  await withTmpDir(async (dir) => {
    const path = join(dir, 'pins.json')
    const lock = { pid: process.pid, host: hostname(), token: 'held', createdAt: Date.now() }
    await writeFile(`${path}.lock`, JSON.stringify(lock))
    await assert.rejects(
      new FilePinStore(path, { lockTimeoutMs: 150 }).set(pin('t')),
      /timed out after 150 ms waiting for the lock/,
    )
    await assert.rejects(readFile(path, 'utf8'), { code: 'ENOENT' })

    // The same lock, old enough to be considered abandoned.
    await writeFile(`${path}.lock`, JSON.stringify({ ...lock, createdAt: Date.now() - 60_000 }))
    await new FilePinStore(path, { lockTimeoutMs: 2000, staleLockMs: 30_000 }).set(pin('t'))
    assert.ok((await onDisk(path)).t)
  })
})

test('FilePinStore + FilePendingAuditQueue: concurrent writer processes lose no update', async () => {
  await withTmpDir(async (dir) => {
    const pinsPath = join(dir, 'pins.json')
    const queuePath = join(dir, 'pending-audits.json')
    const child = fileURLToPath(new URL('./file-pin-store.child.ts', import.meta.url))
    const workers = 4
    const count = 15
    const startAt = Date.now() + 2500
    const runs = Array.from({ length: workers }, (_, w) => {
      const proc = spawn(
        process.execPath,
        ['--import', 'tsx', child, pinsPath, queuePath, String(w), String(count), String(startAt)],
        { stdio: ['ignore', 'ignore', 'pipe'] },
      )
      let stderr = ''
      proc.stderr.on('data', (d) => {
        stderr += d
      })
      return new Promise<void>((resolve, reject) =>
        proc.on('exit', (code) =>
          code === 0 ? resolve() : reject(new Error(`worker ${w} exited ${code}: ${stderr}`)),
        ),
      )
    })
    await Promise.all(runs)

    const expected = Array.from({ length: workers }, (_, w) =>
      Array.from({ length: count }, (_, i) => `w${w}-${i}`),
    ).flat()
    const pins = await onDisk(pinsPath)
    assert.deepEqual(
      Object.keys(pins)
        .filter((k) => k !== 'counter')
        .sort(),
      [...expected].sort(),
    )
    // Every read-modify-write of the shared key landed.
    assert.equal(pins.counter.card.id, `id-${workers * count}`)
    const entries = await new FilePendingAuditQueue(queuePath).list()
    assert.deepEqual(entries.map((e) => e.toolName).sort(), [...expected].sort())
    assert.deepEqual((await readdir(dir)).sort(), ['pending-audits.json', 'pins.json'])
  })
})
