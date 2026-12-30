import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  buildKeyEntry,
  buildKeyRegistry,
  generateKeyPair,
  type KeyRegistrySource,
  StaticKeyRegistry,
} from '@glyphp/core'
import { defineGlyph, GlyphServer } from '@glyphp/server'
import type { KeyRegistry } from '@glyphp/types'
import { z } from 'zod'
import { GlyphClient, GlyphKeyRevokedError, MemoryPinStore } from '../src/index.js'

type ClientOptions = ConstructorParameters<typeof GlyphClient>[0]

const signing = generateKeyPair()
const successor = generateKeyPair()
const FROM = '2026-01-01T00:00:00.000Z'

/** A registry signed by `successor`, which rotated from the tool's signing key if that is listed. */
function registry(key: 'active' | 'revoked' | 'unlisted', ttlSeconds?: number): KeyRegistry {
  const genesis = {
    ...buildKeyEntry(signing.publicKey, FROM),
    ...(key === 'revoked' ? { revokedAt: FROM, revocationReason: 'leaked' } : {}),
  }
  const entries =
    key === 'unlisted'
      ? [buildKeyEntry(successor.publicKey, FROM)]
      : [
          genesis,
          buildKeyEntry(successor.publicKey, FROM, {
            fingerprint: genesis.fingerprint,
            privateKey: signing.privateKey,
          }),
        ]
  return buildKeyRegistry({
    serverId: 's',
    entries,
    activePrivateKey: successor.privateKey,
    ttlSeconds,
  })
}

/** A server whose GET /keys answer is set by the test. */
function setup(keys: () => Response | Promise<Response>, authToken?: string) {
  const ran = { count: 0 }
  const keyRequests: Request[] = []
  const server = new GlyphServer({
    keyPair: signing,
    logger: { info() {}, warn() {}, error() {} },
    ...(authToken ? { auth: { tokens: [authToken] } } : {}),
  }).register(
    defineGlyph({
      name: 'refund',
      intent: 'Refund',
      cost: {
        latency: 'fast',
        sideEffects: true,
        reversible: false,
        riskTier: 'caution',
        requiresConfirmation: false,
      },
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      provider: 'test',
      handler: async () => {
        ran.count++
        return { ok: true }
      },
    }),
  )
  const fetchImpl = (async (request: Request) => {
    if (!request.url.endsWith('/keys')) return server.fetch(request)
    keyRequests.push(request)
    return keys()
  }) as typeof fetch
  const production = async (options: Partial<ClientOptions> = {}) => {
    const client = GlyphClient.production({
      baseUrl: 'http://glyph',
      fetch: fetchImpl,
      pins: new MemoryPinStore(),
      authToken,
      ...options,
    })
    await client.approveCard(await client.getCard('refund'))
    return client
  }
  return { ran, keyRequests, fetch: fetchImpl, production }
}

const notFound = () => Response.json({ error: { code: 'NOT_FOUND' } }, { status: 404 })

test('production(): a tool signed by a key the server revoked is not sent', async () => {
  const s = setup(() => Response.json(registry('revoked')))
  const client = await s.production()
  await assert.rejects(
    () => client.call('refund', {}),
    (e: unknown) =>
      e instanceof GlyphKeyRevokedError &&
      e.name === 'GlyphKeyRevokedError' &&
      e.toolName === 'refund' &&
      e.publicKey === signing.publicKey &&
      e.reason === 'leaked',
  )
  assert.equal(s.ran.count, 0)
})

test('an active or unlisted key proceeds', async () => {
  for (const key of ['active', 'unlisted'] as const) {
    const s = setup(() => Response.json(registry(key)))
    await (await s.production()).call('refund', {})
    assert.equal(s.ran.count, 1)
  }
})

test('the constructor default and keyRegistry: false never ask for /keys', async () => {
  const s = setup(() => Response.json(registry('revoked')))
  await new GlyphClient({ baseUrl: 'http://glyph', fetch: s.fetch }).call('refund', {})
  await (await s.production({ keyRegistry: false })).call('refund', {})
  assert.equal(s.ran.count, 2)
  assert.equal(s.keyRequests.length, 0)
})

test("keyRegistry: 'server' works without a PinStore, on the served card", async () => {
  const s = setup(() => Response.json(registry('revoked')))
  const client = new GlyphClient({
    baseUrl: 'http://glyph',
    fetch: s.fetch,
    keyRegistry: 'server',
  })
  await assert.rejects(() => client.call('refund', {}), GlyphKeyRevokedError)
  assert.equal(s.ran.count, 0)
})

test('an independent source overrides what the server says about itself', async () => {
  const s = setup(() => Response.json(registry('active')))
  const client = await s.production({ keyRegistry: new StaticKeyRegistry(registry('revoked')) })
  await assert.rejects(() => client.call('refund', {}), GlyphKeyRevokedError)
  assert.equal(s.keyRequests.length, 0)
  assert.equal(s.ran.count, 0)
})

test('GET /keys carries the client credentials', async () => {
  const s = setup(() => Response.json(registry('active')), 'test-token')
  await (await s.production({ headers: { 'x-tenant': 'a' } })).call('refund', {})
  assert.equal(s.keyRequests[0].headers.get('authorization'), 'Bearer test-token')
  assert.equal(s.keyRequests[0].headers.get('x-tenant'), 'a')
})

test('no registry (404) proceeds and is remembered for a short time only', async (t) => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  let answer = notFound
  const s = setup(() => answer())
  const client = await s.production()
  await client.call('refund', {})
  answer = () => Response.json(registry('revoked'))
  await client.call('refund', {})
  assert.equal(s.ran.count, 2)
  assert.equal(s.keyRequests.length, 1)
  t.mock.timers.tick(60_001)
  await assert.rejects(() => client.call('refund', {}), GlyphKeyRevokedError)
  assert.equal(s.ran.count, 2)
})

test('a registry is cached for its ttl', async () => {
  const s = setup(() => Response.json(registry('active')))
  const client = await s.production()
  await client.call('refund', {})
  await client.call('refund', {})
  assert.equal(s.keyRequests.length, 1)
})

test('a revocation is seen once the cached registry expires', async () => {
  let key: 'active' | 'revoked' = 'active'
  const s = setup(() => Response.json(registry(key, 0)))
  const client = await s.production()
  await client.call('refund', {})
  key = 'revoked'
  await assert.rejects(() => client.call('refund', {}), GlyphKeyRevokedError)
  assert.equal(s.ran.count, 1)
})

test('a registry that disappears after it was seen fails closed', async () => {
  let answer = () => Response.json(registry('active', 0))
  const s = setup(() => answer())
  const client = await s.production()
  await client.call('refund', {})
  answer = notFound
  await assert.rejects(() => client.call('refund', {}), /revoked.*404/)
  assert.equal(s.ran.count, 1)
})

for (const [label, keys] of [
  ['a server error', () => new Response('oops', { status: 500 })],
  [
    'a network failure',
    () => {
      throw new TypeError('fetch failed')
    },
  ],
  ['a bad signature', () => Response.json({ ...registry('active'), serverId: 'forged' })],
  ['a body that is not a registry', () => Response.json(null)],
] as Array<[string, () => Response]>) {
  test(`${label} on /keys fails closed with a clear error`, async () => {
    const s = setup(keys)
    const client = await s.production()
    await assert.rejects(
      () => client.call('refund', {}),
      /Cannot check whether the key that signed "refund" was revoked/,
    )
    assert.equal(s.ran.count, 0)
  })
}

test('a custom source that throws fails closed too', async () => {
  const s = setup(notFound)
  const failing: KeyRegistrySource = {
    registry: () => Promise.reject(new Error('offline')),
    resolve: () => Promise.reject(new Error('offline')),
  }
  const client = await s.production({ keyRegistry: failing })
  await assert.rejects(() => client.call('refund', {}), /offline/)
  assert.equal(s.ran.count, 0)
})
