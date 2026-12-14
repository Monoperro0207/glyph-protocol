import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { FilePendingAuditQueue, type PendingAuditEntry } from '../src/index.js'

/** Entries are stored as given; the queue does not inspect the card. */
function entry(toolName: string, cardId = `id-${toolName}`): PendingAuditEntry {
  return {
    toolName,
    newCard: { id: cardId },
    diff: { changes: [] },
    detectedAt: '2026-12-01T00:00:00.000Z',
  } as unknown as PendingAuditEntry
}

async function withTmpDir<T>(fn: (dir: string) => Promise<T>): Promise<T> {
  const dir = await mkdtemp(join(tmpdir(), 'glyph-queue-race-'))
  try {
    return await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const namesOnDisk = async (path: string) =>
  Object.keys(JSON.parse(await readFile(path, 'utf8')).entries).sort()

test('FilePendingAuditQueue: an entry removed by another instance is gone on the next get/list', async () => {
  await withTmpDir(async (dir) => {
    const path = join(dir, 'pending-audits.json')
    const agent = new FilePendingAuditQueue(path)
    const cli = new FilePendingAuditQueue(path)
    await agent.enqueue(entry('t'))
    assert.equal((await agent.list()).length, 1)

    await cli.remove('t')

    assert.equal(await agent.get('t'), undefined)
    assert.deepEqual(await agent.list(), [])
  })
})

test('FilePendingAuditQueue: a write does not resurrect an entry another instance removed', async () => {
  await withTmpDir(async (dir) => {
    const path = join(dir, 'pending-audits.json')
    const agent = new FilePendingAuditQueue(path)
    const cli = new FilePendingAuditQueue(path)
    await agent.enqueue(entry('t'))
    await agent.list()

    await cli.remove('t')
    await agent.enqueue(entry('u'))
    assert.deepEqual(await namesOnDisk(path), ['u'])

    // And a removal by the agent does not drop what the CLI parked meanwhile.
    await cli.enqueue(entry('v'))
    await agent.remove('u')
    assert.deepEqual(await namesOnDisk(path), ['v'])
  })
})

test('FilePendingAuditQueue: concurrent enqueues from many instances lose nothing', async () => {
  await withTmpDir(async (dir) => {
    const path = join(dir, 'pending-audits.json')
    const names = Array.from({ length: 40 }, (_, i) => `tool-${i}`)
    await Promise.all(names.map((n) => new FilePendingAuditQueue(path).enqueue(entry(n))))
    assert.deepEqual(await namesOnDisk(path), [...names].sort())
    await Promise.all(names.slice(0, 20).map((n) => new FilePendingAuditQueue(path).remove(n)))
    assert.deepEqual(await namesOnDisk(path), names.slice(20).sort())
    assert.deepEqual(await readdir(dir), ['pending-audits.json'])
  })
})

test('FilePendingAuditQueue.update removes only if the entry still holds the expected card', async () => {
  await withTmpDir(async (dir) => {
    const path = join(dir, 'pending-audits.json')
    const agent = new FilePendingAuditQueue(path)
    await agent.enqueue(entry('t', 'id-audited'))
    // Another process parks a newer card for the same tool.
    await new FilePendingAuditQueue(path).enqueue(entry('t', 'id-newer'))

    const kept = await agent.update('t', (cur) =>
      cur?.newCard.id === 'id-audited' ? null : undefined,
    )
    assert.equal(kept?.newCard.id, 'id-newer')
    assert.deepEqual(await namesOnDisk(path), ['t'])

    assert.equal(
      await agent.update('t', (cur) => (cur?.newCard.id === 'id-newer' ? null : undefined)),
      undefined,
    )
    assert.deepEqual(await namesOnDisk(path), [])
  })
})

test('FilePendingAuditQueue.remove of an absent entry does not create the file', async () => {
  await withTmpDir(async (dir) => {
    const path = join(dir, 'sub', 'pending-audits.json')
    await new FilePendingAuditQueue(path).remove('t')
    assert.deepEqual(await readdir(dir), [])
  })
})

for (const [label, content] of [
  ['truncated JSON', '{"version":1,"entries":{"t":'],
  ['an empty file', '  \n'],
  ['wrong version', '{"version":2,"entries":{}}'],
] as const) {
  test(`FilePendingAuditQueue fails closed on ${label}`, async () => {
    await withTmpDir(async (dir) => {
      const path = join(dir, 'pending-audits.json')
      await writeFile(path, content)
      const q = new FilePendingAuditQueue(path)
      const err = /corrupt or half-written|not a v1 Glyph pending-audit file/
      await assert.rejects(q.list(), err)
      await assert.rejects(q.get('t'), err)
      await assert.rejects(q.enqueue(entry('u')), err)
      await assert.rejects(q.remove('t'), err)
      assert.equal(await readFile(path, 'utf8'), content)
    })
  })
}
