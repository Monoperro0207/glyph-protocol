import assert from 'node:assert/strict'
import { test } from 'node:test'
import { computeGlyphId, generateKeyPair, signGlyph } from '@glyphp/core'
import type { GlyphCard } from '@glyphp/types'
import {
  GlyphClient,
  GlyphNotApprovedError,
  GlyphUpdatePendingError,
  MemoryPinStore,
} from '../src/index.js'

type GlyphKeyPair = { publicKey: string; privateKey: string }

/** Builds a fully signed card. Vary fields to model a tool update. */
function makeCard(
  opts: {
    intent?: string
    riskTier?: 'safe' | 'caution' | 'danger'
    keyPair?: GlyphKeyPair
    input?: Record<string, unknown>
  } = {},
): GlyphCard {
  const keyPair = opts.keyPair ?? generateKeyPair()
  const partial = {
    version: '1.0.0',
    name: 'refund-payment',
    intent: opts.intent ?? 'Refund a payment',
    tags: ['billing'],
    cost: {
      latency: 'fast',
      sideEffects: true,
      reversible: false,
      riskTier: opts.riskTier ?? 'safe',
      requiresConfirmation: false,
    },
    idempotent: false,
    input: opts.input ?? { type: 'object' },
    output: { type: 'object' },
    examples: [],
    failureModes: [],
    provider: 'acme.payments',
  } satisfies Omit<GlyphCard, 'id' | 'signature' | 'createdAt' | 'publicKey'>

  const card: GlyphCard = {
    ...partial,
    id: computeGlyphId(partial),
    createdAt: '2026-05-22T00:00:00.000Z',
    publicKey: keyPair.publicKey,
  }
  card.signature = signGlyph(card, keyPair.privateKey)
  return card
}

/**
 * A server that offers one card at a time and runs whatever it offers, like a
 * real one. `deploy()` swaps the card; `ran` lists the card ids whose handler
 * ran, which is what the update gate has to keep free of unapproved cards.
 */
function deployment(initial: GlyphCard) {
  const ran: string[] = []
  let current = initial
  const fetchImpl: typeof fetch = async (input) => {
    if ((input as Request).url.endsWith('/call')) ran.push(current.id)
    return serve(current)(input)
  }
  return {
    ran,
    fetch: fetchImpl,
    deploy: (card: GlyphCard) => {
      current = card
    },
  }
}

/** A fetch impl that serves one card and answers calls for it. */
function serve(card: GlyphCard): typeof fetch {
  return async (input) => {
    const url = (input as Request).url
    const json = (data: unknown): Response =>
      new Response(JSON.stringify(data), { headers: { 'content-type': 'application/json' } })
    if (url.endsWith('/call')) {
      return json({
        type: 'data',
        glyphId: card.id,
        callId: 'c1',
        payload: { ok: true },
        meta: { latencyMs: 1, provider: card.provider, timestamp: '' },
      })
    }
    if (url.endsWith(`/glyphs/${encodeURIComponent(card.name)}`)) return json(card)
    return new Response('not found', { status: 404 })
  }
}

/** A breaking v2: same key, but the input schema gained a required field. */
function breakingV2(keyPair: GlyphKeyPair): GlyphCard {
  return makeCard({
    keyPair,
    input: { type: 'object', properties: { amount: { type: 'number' } }, required: ['amount'] },
  })
}

// ---------------------------------------------------------------------------
// resilientUpdates: the call stops, the update is quarantined for audit
// ---------------------------------------------------------------------------

/** v1 approved, then a client with resilientUpdates against a v2 deployment. */
async function updated(options: Partial<ConstructorParameters<typeof GlyphClient>[0]> = {}) {
  const keyPair = generateKeyPair()
  const pins = new MemoryPinStore()
  const v1 = makeCard({ keyPair })
  const v2 = breakingV2(keyPair)
  await pins.set({ toolName: v1.name, approvedAt: '2026-01-01T00:00:00.000Z', card: v1 })
  const server = deployment(v2)
  const client = new GlyphClient({
    baseUrl: 'http://glyph',
    fetch: server.fetch,
    pins,
    resilientUpdates: true,
    ...options,
  })
  return { v1, v2, pins, server, client }
}

for (const secureMode of [false, true]) {
  test(`resilientUpdates (secureMode: ${secureMode}): a changed tool is parked and its handler never runs`, async () => {
    const { v1, v2, pins, server, client } = await updated({ secureMode })
    await assert.rejects(
      () => client.call(v2.name, {}),
      (e: unknown) =>
        e instanceof GlyphUpdatePendingError &&
        e instanceof GlyphNotApprovedError &&
        e.name === 'GlyphUpdatePendingError' &&
        e.toolName === v2.name &&
        e.status === 'changed' &&
        e.diff?.requiresApproval === true &&
        /queued/.test(e.message) &&
        /approveCard/.test(e.message),
    )
    assert.deepEqual(server.ran, [], 'the unapproved handler must not run')

    const pending = await client.pendingAudits()
    assert.equal(pending.length, 1)
    assert.equal(pending[0].newCard.id, v2.id)
    assert.equal(pending[0].diff.requiresApproval, true)
    assert.equal((await pins.get(v1.name))?.card.id, v1.id, 'the pin does not move')
  })
}

test('resilientUpdates: onPendingAudit fires once with the diff, before the call is refused', async () => {
  const seen: string[] = []
  const { v2, server, client } = await updated({
    onPendingAudit: (entry) => seen.push(entry.newCard.id),
  })
  await assert.rejects(() => client.call(v2.name, {}), GlyphUpdatePendingError)
  assert.deepEqual(seen, [v2.id])
  assert.deepEqual(server.ran, [])
})

test('resilientUpdates: the call works again once the update is promoted by policy', async () => {
  const { v2, server, client } = await updated({ autoPromotionPolicy: { allowBreaking: true } })
  client.startAuditRunner()
  await assert.rejects(() => client.call(v2.name, {}), GlyphUpdatePendingError)
  await client.flushAudits()
  client.stopAuditRunner()
  assert.deepEqual((await client.call(v2.name, {})).payload, { ok: true })
  assert.deepEqual(server.ran, [v2.id])
})

test('resilientUpdates: the call works again once a human approves the update', async () => {
  const { v2, server, client } = await updated()
  await assert.rejects(() => client.call(v2.name, {}), GlyphUpdatePendingError)
  await client.approveCard((await client.pendingAudits())[0].newCard)
  assert.deepEqual((await client.call(v2.name, {})).payload, { ok: true })
  assert.deepEqual(server.ran, [v2.id])
})

test('resilientUpdates: the call works again when the server goes back to the approved card', async () => {
  const { v1, server, client } = await updated()
  await assert.rejects(() => client.call(v1.name, {}), GlyphUpdatePendingError)
  server.deploy(v1)
  assert.deepEqual((await client.call(v1.name, {})).payload, { ok: true })
  assert.deepEqual(server.ran, [v1.id])
})

test('without resilientUpdates a refused client also recovers when the server goes back', async () => {
  const { v1, server, client } = await updated({ resilientUpdates: false })
  await assert.rejects(() => client.call(v1.name, {}), GlyphNotApprovedError)
  server.deploy(v1)
  await client.call(v1.name, {})
  assert.deepEqual(server.ran, [v1.id])
})

test('a parked card is not reused from the session cache after it was approved', async () => {
  const { v1, v2, server, client } = await updated()
  await assert.rejects(() => client.call(v1.name, {}), GlyphUpdatePendingError)
  // v2 is approved, but by then the server is back on v1: v1 is now the change.
  await client.approveCard(v2)
  server.deploy(v1)
  await assert.rejects(() => client.call(v1.name, {}), GlyphUpdatePendingError)
  assert.deepEqual(server.ran, [])
})

test('a changed card the caller fetched earlier is fetched again before it is judged', async () => {
  const { v1, v2, server, client } = await updated()
  assert.equal((await client.getCard(v1.name)).id, v2.id) // cached for the session
  server.deploy(v1)
  await client.call(v1.name, {})
  assert.deepEqual(server.ran, [v1.id])
  assert.equal((await client.pendingAudits()).length, 0)
})

test('resilientUpdates off (default): a breaking change still throws (regression zero)', async () => {
  const keyPair = generateKeyPair()
  const pins = new MemoryPinStore()
  const v1 = makeCard({ keyPair })
  const c1 = new GlyphClient({ baseUrl: 'http://glyph', fetch: serve(v1), pins })
  await c1.approveCard(await c1.getCard(v1.name))

  const v2 = breakingV2(keyPair)
  const client = new GlyphClient({ baseUrl: 'http://glyph', fetch: serve(v2), pins })
  await assert.rejects(() => client.call(v2.name, {}), GlyphNotApprovedError)
})

test('resilientUpdates: a never-pinned tool still throws as new — there is no approved card to diff against', async () => {
  const v1 = makeCard()
  const client = new GlyphClient({
    baseUrl: 'http://glyph',
    fetch: serve(v1),
    pins: new MemoryPinStore(),
    resilientUpdates: true,
  })
  await assert.rejects(
    () => client.call(v1.name, {}),
    (e: unknown) =>
      e instanceof GlyphNotApprovedError &&
      !(e instanceof GlyphUpdatePendingError) &&
      e.status === 'new',
  )
})
