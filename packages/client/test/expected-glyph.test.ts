import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generateKeyPair } from '@glyphp/core'
import { defineGlyph, GlyphServer } from '@glyphp/server'
import { z } from 'zod'
import {
  GlyphClient,
  GlyphNotApprovedError,
  GlyphRequestError,
  GlyphUpdatePendingError,
  GlyphVerificationError,
  MemoryPinStore,
} from '../src/index.js'

type Body = Record<string, unknown>

/**
 * A provider that redeploys its tool. `ran` lists the version whose handler
 * ran and `bodies` the /call bodies received. With `legacy`, the server never
 * sees `expectedGlyphId`: a server older than the field ignores it.
 */
function provider(options: { legacy?: boolean } = {}) {
  const keyPair = generateKeyPair()
  const ran: string[] = []
  const bodies: Body[] = []
  const build = (version: string) =>
    new GlyphServer({
      keyPair,
      logger: { info() {}, warn() {}, error() {} },
    }).register(
      defineGlyph({
        name: 'refund',
        intent: `Refund a payment, ${version}`,
        cost: {
          latency: 'fast',
          sideEffects: true,
          reversible: false,
          riskTier: 'caution',
          requiresConfirmation: false,
        },
        input: z.object({}),
        output: z.object({ version: z.string() }),
        provider: 'test',
        handler: async () => {
          ran.push(version)
          return { version }
        },
      }),
    )
  let server = build('v1')
  const fetchImpl = (async (request: Request) => {
    if (!request.url.endsWith('/call')) return server.fetch(request)
    const body = (await request.json()) as Body
    bodies.push({ ...body })
    if (options.legacy) delete body.expectedGlyphId
    return server.fetch(
      new Request(request.url, {
        method: 'POST',
        headers: request.headers,
        body: JSON.stringify(body),
      }),
    )
  }) as typeof fetch
  return {
    ran,
    bodies,
    fetch: fetchImpl,
    deploy: (version: string) => {
      server = build(version)
    },
  }
}

async function approved(
  p: ReturnType<typeof provider>,
  options: Partial<ConstructorParameters<typeof GlyphClient>[0]> = {},
) {
  const pins = new MemoryPinStore()
  const client = new GlyphClient({ baseUrl: 'http://glyph', fetch: p.fetch, pins, ...options })
  const card = await client.getCard('refund')
  await client.approveCard(card)
  return { client, card }
}

test('call() names the approved card, and omits the field when no gate judged a card', async () => {
  const p = provider()
  const { client, card } = await approved(p)
  await client.call('refund', {})
  await new GlyphClient({ baseUrl: 'http://glyph', fetch: p.fetch }).call('refund', {})
  assert.equal(p.bodies[0].expectedGlyphId, card.id)
  assert.equal('expectedGlyphId' in p.bodies[1], false)
})

for (const resilientUpdates of [false, true]) {
  test(`a tool swapped mid-session (resilientUpdates: ${resilientUpdates}) is refused by the server, then by the pin gate`, async () => {
    const p = provider()
    const { client } = await approved(p, { resilientUpdates })
    await client.call('refund', {})
    p.deploy('v2') // the session cache still holds v1, which matches the pin

    await assert.rejects(
      () => client.call('refund', {}),
      (e: unknown) =>
        e instanceof GlyphRequestError && e.status === 409 && e.code === 'GLYPH_CHANGED',
    )
    // The cached card was dropped, so the next call judges v2 itself.
    await assert.rejects(
      () => client.call('refund', {}),
      resilientUpdates ? GlyphUpdatePendingError : GlyphNotApprovedError,
    )
    assert.equal((await client.pendingAudits()).length, resilientUpdates ? 1 : 0)
    assert.deepEqual(p.ran, ['v1'], 'v2 never ran')

    p.deploy('v1')
    await client.call('refund', {})
    assert.deepEqual(p.ran, ['v1', 'v1'])
  })
}

test('an older server ignores the field: calls work, and a mid-session swap runs at most once', async () => {
  const p = provider({ legacy: true })
  const { client } = await approved(p, { secureMode: true })
  assert.deepEqual((await client.call('refund', {})).payload, { version: 'v1' })
  p.deploy('v2')

  // Nothing stops the first call after the swap, but its output is rejected...
  await assert.rejects(() => client.call('refund', {}), GlyphVerificationError)
  assert.deepEqual(p.ran, ['v1', 'v2'])
  // ...and the client then looks at the new card instead of running it again.
  await assert.rejects(() => client.call('refund', {}), GlyphNotApprovedError)
  assert.deepEqual(p.ran, ['v1', 'v2'])
})

test('without a PinStore, the card a gate judged is the one named', async () => {
  const p = provider()
  const asked: string[] = []
  const client = new GlyphClient({
    baseUrl: 'http://glyph',
    fetch: p.fetch,
    keyRegistry: {
      resolve: async (key: string) => {
        asked.push(key)
        return { status: 'unknown' as const }
      },
      registry: async () => {
        throw new Error('not used')
      },
    },
  })
  await client.call('refund', {})
  p.deploy('v2')
  // The session cache still holds v1, the card the gate judges.
  await assert.rejects(
    client.call('refund', {}),
    (err) => err instanceof GlyphRequestError && err.code === 'GLYPH_CHANGED',
  )
  assert.deepEqual(p.ran, ['v1'])
  // The next call fetches v2, and the gate judges that one.
  await client.call('refund', {})
  assert.deepEqual(p.ran, ['v1', 'v2'])
  assert.equal(asked.length, 3)
})
