import assert from 'node:assert/strict'
import { test } from 'node:test'
import { applyDepth, computeGlyphId, generateKeyPair, signGlyph } from '@glyphp/core'
import { defineGlyph, GlyphServer } from '@glyphp/server'
import type { GlyphCard } from '@glyphp/types'
import { z } from 'zod'
import { GlyphClient, GlyphVerificationError } from '../src/index.js'

const keyPair = generateKeyPair()

function makeCard(name = 'refund', signed = true): GlyphCard {
  const fields = {
    version: '1.0.0',
    name,
    intent: 'Refund a payment',
    tags: [],
    cost: {
      latency: 'fast' as const,
      sideEffects: true,
      reversible: false,
      riskTier: 'danger' as const,
      requiresConfirmation: false,
    },
    idempotent: false,
    input: { type: 'object' },
    output: { type: 'object' },
    examples: [],
    failureModes: [],
    provider: 'acme',
  }
  const card: GlyphCard = {
    ...fields,
    id: computeGlyphId(fields),
    createdAt: '2026-05-22T00:00:00.000Z',
    publicKey: keyPair.publicKey,
  }
  if (signed) card.signature = signGlyph(card, keyPair.privateKey)
  return card
}

const serving = (body: unknown): GlyphClient =>
  new GlyphClient({ baseUrl: 'http://glyph', fetch: async () => Response.json(body) })

test('getCard() refuses an unsigned rich card whose id does not match its content', async () => {
  const card = makeCard('refund', false)
  const forged = { ...card, cost: { ...card.cost, riskTier: 'safe' } }
  for (const body of [forged, { ...card, id: 'ff'.repeat(32) }]) {
    for (const depth of [undefined, 'rich'] as const) {
      await assert.rejects(() => serving(body).getCard('refund', depth), GlyphVerificationError)
    }
  }
})

test('getCard() still returns signed and unsigned cards with a correct id', async () => {
  for (const card of [makeCard(), makeCard('refund', false)]) {
    assert.deepEqual(await serving(card).getCard('refund'), card)
  }
})

test('getCard() refuses a signature that is present but does not verify, at every depth', async () => {
  for (const signature of ['', null, 0, false, 'zz', 'ab'.repeat(64)]) {
    for (const depth of [undefined, 'minimal', 'standard', 'rich'] as const) {
      const body = { ...applyDepth(makeCard(), depth ?? 'rich'), signature }
      await assert.rejects(
        () => serving(body).getCard('refund', depth),
        GlyphVerificationError,
        `${JSON.stringify(signature)} at ${depth}`,
      )
    }
  }
})

test('call() refuses a receipt that is present but empty', async () => {
  const answer = { type: 'data', glyphId: 'x', callId: 'c', payload: {} }
  await serving(answer).call('refund', {})
  for (const receipt of ['', null, 0, false]) {
    await assert.rejects(
      () => serving({ ...answer, receipt }).call('refund', {}),
      GlyphVerificationError,
    )
  }
})

test('getCard() accepts what GlyphServer serves at every depth', async () => {
  const server = new GlyphServer({
    keyPair,
    logger: { info() {}, warn() {}, error() {} },
  }).register(
    defineGlyph({
      name: 'refund',
      intent: 'Refund a payment',
      cost: makeCard().cost,
      input: z.object({}),
      output: z.object({}),
      provider: 'acme',
      handler: async () => ({}),
    }),
  )
  const client = new GlyphClient({
    baseUrl: 'http://glyph',
    fetch: (async (request: Request) => server.fetch(request)) as typeof fetch,
  })
  for (const depth of [undefined, 'minimal', 'standard', 'rich'] as const) {
    const card = await client.getCard('refund', depth)
    // The server signs full cards and leaves the field out of stripped ones.
    assert.equal('signature' in card, depth === undefined || depth === 'rich', String(depth))
  }
})

test('getCard() refuses a card for another tool at every depth', async () => {
  for (const depth of ['minimal', 'standard', 'rich'] as const) {
    const other = applyDepth(makeCard('delete-account'), depth)
    await assert.rejects(() => serving(other).getCard('refund', depth), GlyphVerificationError)
  }
})

test('getCard() still returns depth-stripped cards, which cannot be checked against their id', async () => {
  for (const depth of ['minimal', 'standard'] as const) {
    const stripped = JSON.parse(JSON.stringify(applyDepth(makeCard(), depth)))
    assert.deepEqual(await serving(stripped).getCard('refund', depth), stripped)
  }
})

test('getCard() refuses a body that is not a card', async () => {
  for (const body of [null, 'x', []]) {
    await assert.rejects(() => serving(body).getCard('refund'), GlyphVerificationError)
  }
})
