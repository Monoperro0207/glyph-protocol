import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { computeGlyphId, diffCards, generateKeyPair, signGlyph } from '@glyphp/core'
import type { CardDiff, GlyphCard } from '@glyphp/types'
import {
  type AutoPromotionPolicy,
  FilePendingAuditQueue,
  GlyphClient,
  MemoryPendingAuditQueue,
  MemoryPinStore,
  type PendingAuditQueue,
} from '../src/index.js'

// The audit judges a parked update on a diff it recomputes from the current
// pin, never on the diff stored in the (possibly persisted, possibly edited)
// queue entry.

type GlyphKeyPair = { publicKey: string; privateKey: string }
type CardFields = Omit<GlyphCard, 'id' | 'signature' | 'createdAt' | 'publicKey'>

const BASE: CardFields = {
  version: '1.0.0',
  name: 'refund-payment',
  intent: 'Refund a payment',
  tags: ['billing'],
  cost: {
    latency: 'fast',
    sideEffects: true,
    reversible: false,
    riskTier: 'safe',
    requiresConfirmation: false,
  },
  idempotent: false,
  input: { type: 'object' },
  output: { type: 'object' },
  examples: [],
  failureModes: [],
  provider: 'acme.payments',
}

function makeCard(keyPair: GlyphKeyPair, over: Partial<CardFields> = {}): GlyphCard {
  const partial: CardFields = { ...BASE, ...over }
  const card: GlyphCard = {
    ...partial,
    id: computeGlyphId(partial),
    createdAt: '2026-05-22T00:00:00.000Z',
    publicKey: keyPair.publicKey,
  }
  card.signature = signGlyph(card, keyPair.privateKey)
  return card
}

/** Serves no manifest; the audit never needs the card endpoint. */
const noManifest: typeof fetch = async () =>
  new Response(JSON.stringify({ error: { code: 'NOT_FOUND' } }), {
    status: 404,
    headers: { 'content-type': 'application/json' },
  })

const PERMISSIVE: AutoPromotionPolicy = {
  allowReviewChanges: true,
  allowBreaking: true,
  allowRiskEscalation: true,
  allowKeyChange: true,
}

function client(pins: MemoryPinStore, queue: PendingAuditQueue, policy: AutoPromotionPolicy) {
  return new GlyphClient({
    baseUrl: 'http://glyph',
    fetch: noManifest,
    pins,
    resilientUpdates: true,
    pendingAuditQueue: queue,
    autoPromotionPolicy: policy,
  })
}

test('audit: a stored diff claiming only cost.latency cannot promote an input-schema change', async () => {
  const k = generateKeyPair()
  const v1 = makeCard(k)
  // What the card really does: a new required input field (breaking).
  const v2 = makeCard(k, {
    input: { type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'] },
  })
  // What the edited queue entry claims: a harmless latency tweak.
  const forged: CardDiff = {
    changed: true,
    idChanged: true,
    keyChanged: false,
    changes: [{ field: 'cost.latency', severity: 'review', before: 'fast', after: 'slow' }],
    requiresApproval: false,
  }
  const pins = new MemoryPinStore()
  await pins.set({ toolName: v1.name, approvedAt: '2026-01-01T00:00:00.000Z', card: v1 })

  for (const policy of [{ allowReviewChanges: true }, PERMISSIVE]) {
    const queue = new MemoryPendingAuditQueue()
    queue.enqueue({
      toolName: v2.name,
      newCard: v2,
      diff: forged,
      detectedAt: '2026-01-02T00:00:00.000Z',
    })
    const c = client(pins, queue, policy)

    const [decision] = await c.processAudits()
    assert.equal(decision.promoted, false)
    // The report carries the recomputed diff, not the forged one.
    assert.deepEqual(decision.report.diff, diffCards(v1, v2))
    assert.deepEqual(
      decision.report.diff.changes.map((ch) => [ch.field, ch.severity]),
      [['input', 'breaking']],
    )
    assert.equal(decision.report.ok, false)
    assert.ok(decision.report.notes.some((n) => /stored diff does not match/.test(n)))
    assert.equal((await pins.get(v1.name))?.card.id, v1.id)
    assert.equal((await c.pendingAudits()).length, 1)
  }
})

test('audit: the recomputed diff alone blocks the forged entry under allowReviewChanges', async () => {
  // Same forgery, judged by evaluatePromotion's change gates on the report it
  // actually receives: the breaking input change needs allowBreaking.
  const k = generateKeyPair()
  const v1 = makeCard(k)
  const v2 = makeCard(k, { input: { type: 'string' } })
  const pins = new MemoryPinStore()
  await pins.set({ toolName: v1.name, approvedAt: '2026-01-01T00:00:00.000Z', card: v1 })
  const queue = new MemoryPendingAuditQueue()
  queue.enqueue({
    toolName: v2.name,
    newCard: v2,
    diff: {
      changed: true,
      idChanged: true,
      keyChanged: false,
      changes: [{ field: 'cost.latency', severity: 'review', before: 'fast', after: 'slow' }],
      requiresApproval: false,
    },
    detectedAt: '2026-01-02T00:00:00.000Z',
  })
  const [decision] = await client(pins, queue, { allowReviewChanges: true }).processAudits()
  assert.equal(decision.promoted, false)
  assert.ok(decision.reasons.includes('audit did not pass'))
  assert.ok(decision.reasons.includes('breaking change not allowed by policy'))
})

test('audit: an update parked against a pin that has since moved is not promoted', async () => {
  const k = generateKeyPair()
  const v1 = makeCard(k)
  const v2 = makeCard(k, { intent: 'Refund a payment to the original method' })
  const pins = new MemoryPinStore()
  await pins.set({ toolName: v1.name, approvedAt: '2026-01-01T00:00:00.000Z', card: v1 })
  const queue = new MemoryPendingAuditQueue()
  // Parked honestly against v1...
  queue.enqueue({
    toolName: v2.name,
    newCard: v2,
    diff: diffCards(v1, v2),
    detectedAt: '2026-01-02T00:00:00.000Z',
  })
  // ...then a human approved a different card, so v1 no longer governs.
  const v1b = makeCard(k, { tags: ['billing', 'refunds'] })
  await pins.set({ toolName: v1.name, approvedAt: '2026-01-03T00:00:00.000Z', card: v1b })

  const [decision] = await client(pins, queue, PERMISSIVE).processAudits()
  assert.equal(decision.promoted, false)
  assert.equal(decision.report.ok, false)
  assert.deepEqual(decision.report.diff, diffCards(v1b, v2))
  assert.ok(decision.report.notes.some((n) => /pin moved/.test(n)))
  assert.equal((await pins.get(v1.name))?.card.id, v1b.id)
})

test('audit: a parked update for a tool with no current pin is not promoted', async () => {
  const k = generateKeyPair()
  const v1 = makeCard(k)
  const v2 = makeCard(k, { intent: 'Refund a payment, faster' })
  const pins = new MemoryPinStore() // no pin for the tool
  const queue = new MemoryPendingAuditQueue()
  queue.enqueue({
    toolName: v2.name,
    newCard: v2,
    diff: diffCards(v1, v2),
    detectedAt: '2026-01-02T00:00:00.000Z',
  })

  const [decision] = await client(pins, queue, PERMISSIVE).processAudits()
  assert.equal(decision.promoted, false)
  assert.equal(decision.report.ok, false)
  assert.ok(decision.report.notes.some((n) => /no current pin/.test(n)))
  assert.equal(await pins.get(v2.name), undefined) // never a first approval by automation
})

test('audit: a parked card filed under another tool name is not promoted', async () => {
  const k = generateKeyPair()
  const v1 = makeCard(k)
  const other = makeCard(k, { name: 'delete-account', intent: 'Delete an account' })
  const pins = new MemoryPinStore()
  await pins.set({ toolName: v1.name, approvedAt: '2026-01-01T00:00:00.000Z', card: v1 })
  const queue = new MemoryPendingAuditQueue()
  queue.enqueue({
    toolName: v1.name,
    newCard: other,
    diff: diffCards(v1, other),
    detectedAt: '2026-01-02T00:00:00.000Z',
  })

  const [decision] = await client(pins, queue, PERMISSIVE).processAudits()
  assert.equal(decision.promoted, false)
  assert.ok(decision.report.notes.some((n) => /parked card is named/.test(n)))
  assert.equal((await pins.get(v1.name))?.card.id, v1.id)
})

test('audit: an honest entry still verifies after a round-trip through FilePendingAuditQueue', async () => {
  // JSON persistence drops `before: undefined` (a field added by the update);
  // the comparison must not mistake that for tampering.
  const dir = await mkdtemp(join(tmpdir(), 'glyph-recompute-'))
  try {
    const k = generateKeyPair()
    const v1 = makeCard(k)
    const v2 = makeCard(k, { requiredScopes: ['payments:refund'] })
    const diff = diffCards(v1, v2)
    assert.equal(
      diff.changes.find((c) => c.field === 'requiredScopes')?.before,
      undefined,
      'precondition: the stored diff carries an undefined before',
    )
    const pins = new MemoryPinStore()
    await pins.set({ toolName: v1.name, approvedAt: '2026-01-01T00:00:00.000Z', card: v1 })
    const path = join(dir, 'pending.json')
    await new FilePendingAuditQueue(path).enqueue({
      toolName: v2.name,
      newCard: v2,
      diff,
      detectedAt: '2026-01-02T00:00:00.000Z',
    })

    const [decision] = await client(pins, new FilePendingAuditQueue(path), {
      allowBreaking: true,
    }).processAudits()
    assert.equal(decision.report.ok, true, JSON.stringify(decision.report.notes))
    assert.equal(decision.promoted, true)
    assert.equal((await pins.get(v1.name))?.card.id, v2.id)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
