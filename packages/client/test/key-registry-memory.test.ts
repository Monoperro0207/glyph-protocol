import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  buildKeyEntry,
  buildKeyRegistry,
  computeGlyphId,
  generateKeyPair,
  signGlyph,
} from '@glyphp/core'
import type { GlyphCard, KeyEntry, KeyRegistry } from '@glyphp/types'
import {
  FileKeyRegistryStore,
  GlyphClient,
  GlyphKeyRegistryError,
  GlyphKeyRevokedError,
  type KeyRegistryStore,
} from '../src/index.js'

const T0 = '2026-01-01T00:00:00.000Z'
const T1 = '2026-06-01T00:00:00.000Z'

const first = generateKeyPair()
const second = generateKeyPair()
const third = generateKeyPair()

const genesis = buildKeyEntry(first.publicKey, T0)
const signedByFirst = (publicKey: string) =>
  buildKeyEntry(publicKey, T1, {
    fingerprint: genesis.fingerprint,
    privateKey: first.privateKey,
  })
const retired: KeyEntry = { ...genesis, validUntil: T1 }

const build = (entries: KeyEntry[], activePrivateKey: string, ttlSeconds: number): KeyRegistry =>
  buildKeyRegistry({ serverId: 's', entries, activePrivateKey, ttlSeconds })

/** What an honest server publishes over time, and what an attacker would rather show. */
const initial = (ttl = 0) => build([genesis], first.privateKey, ttl)
const rotated = (ttl = 0) =>
  build([retired, signedByFirst(second.publicKey)], second.privateKey, ttl)
const revoked = (ttl = 0) =>
  build([{ ...retired, revokedAt: T1 }, signedByFirst(second.publicKey)], second.privateKey, ttl)
const fork = (ttl = 0) => build([retired, signedByFirst(third.publicKey)], third.privateKey, ttl)

/** A tool signed by `signer`, on a server whose GET /keys answer the test sets. */
function setup(signer = second) {
  const fields = {
    version: '1.0.0',
    name: 'refund',
    intent: 'Refund',
    tags: [],
    cost: {
      latency: 'fast' as const,
      sideEffects: true,
      reversible: false,
      riskTier: 'caution' as const,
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
    createdAt: T0,
    publicKey: signer.publicKey,
  }
  card.signature = signGlyph(card, signer.privateKey)

  const state = {
    keys: undefined as KeyRegistry | undefined,
    /** Answers for the next requests of GET /keys, before `keys`. */
    queue: [] as Array<{ keys: KeyRegistry; after?: Promise<void> }>,
    calls: 0,
  }
  const fetchImpl = (async (request: Request) => {
    if (request.url.endsWith('/keys')) {
      const queued = state.queue.shift()
      if (queued) {
        await queued.after
        return Response.json(queued.keys)
      }
      return state.keys ? Response.json(state.keys) : new Response('', { status: 404 })
    }
    if (!request.url.endsWith('/call')) return Response.json(card)
    state.calls++
    return Response.json({ type: 'data', glyphId: card.id, callId: 'c', payload: {} })
  }) as typeof fetch
  /** A new client, as after a restart. */
  const client = (keyRegistryStore?: KeyRegistryStore, baseUrl = 'http://glyph') =>
    new GlyphClient({ baseUrl, fetch: fetchImpl, keyRegistry: 'server', keyRegistryStore })
  return { state, client }
}

const refusedAs = (reason: GlyphKeyRegistryError['reason']) => (e: unknown) =>
  e instanceof GlyphKeyRegistryError &&
  e.name === 'GlyphKeyRegistryError' &&
  e.toolName === 'refund' &&
  e.reason === reason

async function withFile(fn: (path: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'glyph-keys-'))
  try {
    await fn(join(dir, 'keys-seen.json'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('a rotation and a revocation published over time are followed', async () => {
  const s = setup()
  const client = s.client()
  for (const next of [initial(), rotated(), revoked(), revoked()]) {
    s.state.keys = next
    await client.call('refund', {})
  }
  assert.equal(s.state.calls, 4)
})

test('a registry that forgets a revocation or forks is refused, and is not kept', async () => {
  for (const hiding of [initial, rotated, fork]) {
    const s = setup(first)
    const client = s.client()
    s.state.keys = revoked()
    await assert.rejects(() => client.call('refund', {}), GlyphKeyRevokedError)
    // A long ttl: the refused registry must not be served from the cache later.
    s.state.keys = hiding(3600)
    await assert.rejects(() => client.call('refund', {}), refusedAs('rolled_back'))
    await assert.rejects(() => client.call('refund', {}), refusedAs('rolled_back'))
    s.state.keys = revoked()
    await assert.rejects(() => client.call('refund', {}), GlyphKeyRevokedError)
    assert.equal(s.state.calls, 0)
  }
})

test('a tool under a good key works again once the server stops serving an old registry', async () => {
  const s = setup()
  const client = s.client()
  s.state.keys = revoked()
  await client.call('refund', {})
  s.state.keys = rotated(3600)
  await assert.rejects(() => client.call('refund', {}), refusedAs('rolled_back'))
  s.state.keys = revoked()
  await client.call('refund', {})
  assert.equal(s.state.calls, 2)
})

test('a server that dates its genesis anew at every start keeps working', async () => {
  await withFile(async (path) => {
    const s = setup(first)
    const running = s.client(new FileKeyRegistryStore(path))
    for (const validFrom of [T0, T1]) {
      s.state.keys = build([buildKeyEntry(first.publicKey, validFrom)], first.privateKey, 0)
      await running.call('refund', {})
      await s.client(new FileKeyRegistryStore(path)).call('refund', {})
    }
    assert.equal(s.state.calls, 4)
  })
})

test('a new genesis is refused, and the error says how to recover', async () => {
  await withFile(async (path) => {
    const s = setup(third)
    const inMemory = s.client()
    const persistent = s.client(new FileKeyRegistryStore(path))
    s.state.keys = rotated()
    await inMemory.call('refund', {})
    await persistent.call('refund', {})

    const startedOver = build([buildKeyEntry(third.publicKey, T0)], third.privateKey, 0)
    for (const keys of [startedOver, undefined]) {
      s.state.keys = keys
      await assert.rejects(
        () => inMemory.call('refund', {}),
        (e: Error) => /restart this client/.test(e.message) && !/delete/.test(e.message),
      )
      await assert.rejects(
        () => persistent.call('refund', {}),
        /delete the entry "http:\/\/glyph\/keys" from the keyRegistryStore and restart this client/,
      )
    }

    // Following the advice works.
    s.state.keys = startedOver
    await s.client().call('refund', {})
    const stored = JSON.parse(await readFile(path, 'utf8'))
    delete stored.registries['http://glyph/keys']
    await writeFile(path, JSON.stringify(stored))
    await s.client(new FileKeyRegistryStore(path)).call('refund', {})
    assert.equal(s.state.calls, 4)
  })
})

test('a late answer from before a rotation is not taken for a rollback', async () => {
  const { state, client } = setup()
  let release = () => {}
  const after = new Promise<void>((resolve) => {
    release = resolve
  })
  state.keys = rotated()
  state.queue = [{ keys: initial(), after }]
  const c = client()
  const slow = c.call('refund', {})
  const fast = c.call('refund', {})
  setTimeout(release, 50)
  await Promise.all([slow, fast])
  assert.equal(state.calls, 2)
})

test('one replica that lags behind a rotation is asked again before refusing', async () => {
  const { state, client } = setup()
  state.keys = rotated()
  const c = client()
  await c.call('refund', {})
  state.queue = [{ keys: initial() }]
  await c.call('refund', {})
  assert.equal(state.calls, 2)
})

test('a registry that disappears is refused with its own reason', async () => {
  const s = setup()
  const client = s.client()
  s.state.keys = rotated()
  await client.call('refund', {})
  s.state.keys = undefined
  await assert.rejects(() => client.call('refund', {}), refusedAs('disappeared'))
  assert.equal(s.state.calls, 1)
})

test('with FileKeyRegistryStore a restart does not forget', async () => {
  await withFile(async (path) => {
    const s = setup(first)
    s.state.keys = revoked()
    await assert.rejects(
      () => s.client(new FileKeyRegistryStore(path)).call('refund', {}),
      GlyphKeyRevokedError,
    )
    for (const [hiding, reason] of [
      [rotated(3600), 'rolled_back'],
      [fork(3600), 'rolled_back'],
      [undefined, 'disappeared'],
    ] as const) {
      s.state.keys = hiding
      // The same server, spelled differently.
      const client = s.client(new FileKeyRegistryStore(path), 'http://GLYPH:80/')
      await assert.rejects(() => client.call('refund', {}), refusedAs(reason))
    }
    s.state.keys = revoked()
    await assert.rejects(
      () => s.client(new FileKeyRegistryStore(path)).call('refund', {}),
      GlyphKeyRevokedError,
    )
    assert.equal(s.state.calls, 0)
  })
})

test('without a store a new client starts from what the server shows it', async () => {
  const s = setup(first)
  s.state.keys = revoked()
  await assert.rejects(() => s.client().call('refund', {}), GlyphKeyRevokedError)
  s.state.keys = rotated()
  await s.client().call('refund', {})
  assert.equal(s.state.calls, 1)
})

test('the store keeps servers apart and leaves one without a registry alone', async () => {
  await withFile(async (path) => {
    const store = new FileKeyRegistryStore(path)
    const s = setup()
    s.state.keys = rotated()
    await s.client(store, 'http://one').call('refund', {})
    s.state.keys = undefined
    await s.client(store, 'http://two').call('refund', {})
    const other = setup(third)
    other.state.keys = build([buildKeyEntry(third.publicKey, T0)], third.privateKey, 0)
    await other.client(store, 'http://three').call('refund', {})
    const { registries } = JSON.parse(await readFile(path, 'utf8'))
    assert.deepEqual(Object.keys(registries), ['http://one/keys', 'http://three/keys'])
  })
})

test('a store that cannot be read or was altered stops the call', async () => {
  await withFile(async (path) => {
    const s = setup()
    s.state.keys = rotated()
    await writeFile(path, '{ half')
    await assert.rejects(
      () => s.client(new FileKeyRegistryStore(path)).call('refund', {}),
      refusedAs('lookup_failed'),
    )
    const altered = { ...revoked(), serverId: 'x' }
    await writeFile(
      path,
      JSON.stringify({ version: 1, registries: { 'http://glyph/keys': altered } }),
    )
    await assert.rejects(
      () => s.client(new FileKeyRegistryStore(path)).call('refund', {}),
      refusedAs('rolled_back'),
    )
    assert.equal(s.state.calls, 0)
  })
})

test("keyRegistryStore needs keyRegistry: 'server'", () => {
  const keyRegistryStore = new FileKeyRegistryStore('/nonexistent/keys-seen.json')
  for (const keyRegistry of [undefined, false] as const) {
    assert.throws(
      () => new GlyphClient({ baseUrl: 'http://glyph', keyRegistry, keyRegistryStore }),
      /keyRegistryStore requires keyRegistry: 'server'/,
    )
  }
})
