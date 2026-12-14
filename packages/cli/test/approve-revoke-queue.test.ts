import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { FilePendingAuditQueue } from '@glyphp/client'
import { computeGlyphId, diffCards, generateKeyPair, signGlyph } from '@glyphp/core'
import type { GlyphCard } from '@glyphp/types'
import { runPinsApprove, runPinsRevoke } from '../src/commands/pins.js'

const keyPair = generateKeyPair()

function makeCard(intent = 'x'): GlyphCard {
  const partial = {
    version: '1.0.0',
    name: 't',
    intent,
    tags: [],
    cost: {
      latency: 'fast',
      sideEffects: false,
      reversible: true,
      riskTier: 'safe',
      requiresConfirmation: false,
    },
    idempotent: true,
    input: { type: 'object' },
    output: { type: 'object' },
    examples: [],
    failureModes: [],
    provider: 'p',
  } satisfies Omit<GlyphCard, 'id' | 'signature' | 'createdAt' | 'publicKey'>
  const card: GlyphCard = {
    ...partial,
    id: computeGlyphId(partial),
    createdAt: '2026-01-01T00:00:00.000Z',
    publicKey: keyPair.publicKey,
  }
  card.signature = signGlyph(card, keyPair.privateKey)
  return card
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'glyph-cli-queue-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

async function setup(dir: string) {
  const card = makeCard()
  const cardFile = join(dir, 'card.json')
  await writeFile(cardFile, JSON.stringify(card))
  return {
    card,
    cardFile,
    pinsFile: join(dir, 'pins.json'),
    queueFile: join(dir, 'queue.json'),
  }
}

async function park(queueFile: string, card: GlyphCard): Promise<void> {
  const next = makeCard('y')
  await new FilePendingAuditQueue(queueFile).enqueue({
    toolName: card.name,
    newCard: next,
    diff: diffCards(card, next),
    detectedAt: '2026-02-01T00:00:00.000Z',
  })
}

const CORRUPT = '{"version":1,"entries":{"t":'

test('approve with a corrupt queue file fails before the pin is written', async () => {
  await withTempDir(async (dir) => {
    const { cardFile, pinsFile, queueFile } = await setup(dir)
    await writeFile(queueFile, CORRUPT)
    await assert.rejects(
      runPinsApprove(cardFile, { file: pinsFile, queueFile }),
      /corrupt or half-written/,
    )
    await assert.rejects(readFile(pinsFile, 'utf8'), { code: 'ENOENT' })
    assert.equal(await readFile(queueFile, 'utf8'), CORRUPT)
  })
})

test('revoke with a corrupt queue file fails before the pin is revoked', async () => {
  await withTempDir(async (dir) => {
    const { cardFile, pinsFile, queueFile } = await setup(dir)
    await runPinsApprove(cardFile, { file: pinsFile, queueFile })
    const before = await readFile(pinsFile, 'utf8')
    await writeFile(queueFile, CORRUPT)
    await assert.rejects(
      runPinsRevoke('t', { file: pinsFile, queueFile }),
      /corrupt or half-written/,
    )
    assert.equal(await readFile(pinsFile, 'utf8'), before)
  })
})

test('a queue that cannot be cleaned after the pin is written is reported, with ok false', async () => {
  await withTempDir(async (dir) => {
    const { card, cardFile, pinsFile, queueFile } = await setup(dir)
    await park(queueFile, card)
    // The queue reads fine, but its lock path is unusable, so the removal fails.
    await mkdir(`${queueFile}.lock`)
    const approved = await runPinsApprove(cardFile, { file: pinsFile, queueFile })
    assert.equal(approved.ok, false)
    assert.match(approved.report, /Approved "t"/)
    assert.match(
      approved.report,
      /ERROR: the pin was written, but the parked update for "t" could not be/,
    )
    assert.ok(JSON.parse(await readFile(pinsFile, 'utf8')).pins.t)

    const revoked = await runPinsRevoke('t', { file: pinsFile, queueFile })
    assert.equal(revoked.ok, false)
    assert.match(revoked.report, /ERROR: the pin was written/)
    assert.ok(JSON.parse(await readFile(pinsFile, 'utf8')).pins.t.revokedAt)
  })
})

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
const run = (args: string[]) =>
  promisify(execFile)(process.execPath, ['--import', import.meta.resolve('tsx'), CLI, ...args])

test('glyph approve / revoke --queue clean the named queue file', async () => {
  await withTempDir(async (dir) => {
    const { card, cardFile, pinsFile, queueFile } = await setup(dir)
    const parked = async () => (await new FilePendingAuditQueue(queueFile).list()).length

    await park(queueFile, card)
    await run(['approve', cardFile, '--file', pinsFile, '--queue', queueFile])
    assert.equal(await parked(), 0)

    await park(queueFile, card)
    await run(['revoke', 't', '--file', pinsFile, '--queue', queueFile, '--reason', 'r'])
    assert.equal(await parked(), 0)
  })
})

test('glyph approve exits 1 with a clear message on a corrupt --queue file', async () => {
  await withTempDir(async (dir) => {
    const { cardFile, pinsFile, queueFile } = await setup(dir)
    await writeFile(queueFile, CORRUPT)
    const err = await run(['approve', cardFile, '--file', pinsFile, '--queue', queueFile]).then(
      () => assert.fail('expected a non-zero exit'),
      (e: { code: number; stderr: string }) => e,
    )
    assert.equal(err.code, 1)
    assert.match(err.stderr, /corrupt or half-written/)
    await assert.rejects(readFile(pinsFile, 'utf8'), { code: 'ENOENT' })
  })
})

test('glyph help documents --queue for approve, revoke and audit list', async () => {
  const { stdout } = await run(['--help'])
  assert.equal(stdout.match(/--queue <pending-audit-store-path>/g)?.length, 3)
})
