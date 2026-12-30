import assert from 'node:assert/strict'
import { test } from 'node:test'
import { z } from 'zod'
import { defineGlyph, GlyphServer } from '../src/index.js'
import { MemoryDedupeStore } from '../src/stores.js'

/** A server with one tool; `ran` counts the times its handler ran. */
function setup(
  options: ConstructorParameters<typeof GlyphServer>[0] = {},
  tool: { requiresConfirmation?: boolean; requiredScopes?: string[]; intent?: string } = {},
) {
  const ran = { count: 0 }
  const glyph = defineGlyph({
    name: 'refund',
    intent: tool.intent ?? 'Refund a payment',
    cost: {
      latency: 'fast',
      sideEffects: true,
      reversible: false,
      riskTier: 'caution',
      requiresConfirmation: tool.requiresConfirmation ?? false,
    },
    input: z.object({ amount: z.number() }),
    output: z.object({ ok: z.boolean() }),
    provider: 'test',
    requiredScopes: tool.requiredScopes,
    handler: async () => {
      ran.count++
      return { ok: true }
    },
  })
  const server = new GlyphServer(options).register(glyph)
  const post = async (path: string, body: unknown) => {
    const res = await server.fetch(
      new Request(`http://glyph/glyphs/refund/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    )
    return { status: res.status, body: (await res.json()) as any }
  }
  return { id: glyph.card.id, ran, server, post }
}

const input = { amount: 1 }

test('expectedGlyphId: a call for the served card runs', async () => {
  const { id, ran, post } = setup()
  assert.equal((await post('call', { input, expectedGlyphId: id })).status, 200)
  assert.equal(ran.count, 1)
})

test('expectedGlyphId: absent, the call runs as before', async () => {
  const { ran, post } = setup()
  assert.equal((await post('call', { input })).status, 200)
  assert.equal(ran.count, 1)
})

test('expectedGlyphId: a call for another card is refused before the handler', async () => {
  const { id, ran, post } = setup()
  const res = await post('call', { input, expectedGlyphId: 'approved-card' })
  assert.equal(res.status, 409)
  assert.equal(res.body.error.code, 'GLYPH_CHANGED')
  assert.deepEqual(res.body.error.details, {
    glyph: 'refund',
    expected: 'approved-card',
    current: id,
  })
  assert.equal(ran.count, 0)
})

test('expectedGlyphId: an input written for the old schema still gets GLYPH_CHANGED', async () => {
  const { ran, post } = setup()
  const res = await post('call', { input: { cents: 100 }, expectedGlyphId: 'approved-card' })
  assert.equal(res.body.error.code, 'GLYPH_CHANGED')
  assert.equal(ran.count, 0)
})

for (const value of [1, null, {}, ['x']]) {
  test(`expectedGlyphId: ${JSON.stringify(value)} is not a string and is rejected`, async () => {
    const { ran, post } = setup()
    const res = await post('call', { input, expectedGlyphId: value })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'VALIDATION_FAILED')
    assert.equal(ran.count, 0)
  })
}

test('expectedGlyphId: a recorded response of another card is not replayed', async () => {
  // Two deployments of the tool share one dedupe store across the update.
  const dedupeByClientCallId = { store: new MemoryDedupeStore() }
  const before = setup({ dedupeByClientCallId })
  const after = setup({ dedupeByClientCallId }, { intent: 'Refund a payment, reworded' })
  const body = { input, callId: 'retry-1', expectedGlyphId: before.id }
  assert.equal((await before.post('call', body)).status, 200)
  const retry = await after.post('call', body)
  assert.equal(retry.status, 409)
  assert.equal(retry.body.error.code, 'GLYPH_CHANGED')
  assert.equal(after.ran.count, 0)
})

test('expectedGlyphId: a refused call does not consume the confirmation token', async () => {
  const { id, ran, post } = setup({}, { requiresConfirmation: true })
  const { confirmationToken } = (await post('prepare', { input })).body
  const refused = await post('call', { input, confirmationToken, expectedGlyphId: 'approved-card' })
  assert.equal(refused.body.error.code, 'GLYPH_CHANGED')
  const ok = await post('call', { input, confirmationToken, expectedGlyphId: id })
  assert.equal(ok.status, 200)
  assert.equal(ran.count, 1)
})

test('expectedGlyphId: the refusal tells a caller without scopes nothing the lexicon does not', async () => {
  const { id, server, post } = setup({}, { requiredScopes: ['billing'] })
  const refused = await post('call', { input, expectedGlyphId: 'approved-card' })
  assert.equal(refused.body.error.code, 'GLYPH_CHANGED')
  const lexicon = (await (await server.fetch(new Request('http://glyph/lexicon'))).json()) as any
  assert.equal(lexicon[0].id, id)
  // With the right id the scope gate still applies.
  const scoped = await post('call', { input, expectedGlyphId: id })
  assert.equal(scoped.body.error.code, 'INSUFFICIENT_SCOPE')
})
