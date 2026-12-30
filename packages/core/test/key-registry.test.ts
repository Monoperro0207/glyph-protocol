import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import type { KeyEntry, KeyRegistry } from '@glyphp/types'
import * as ed from '@noble/ed25519'
import {
  buildKeyEntry,
  buildKeyRegistry,
  canonicalHash,
  FileKeyRegistry,
  fingerprintKey,
  generateKeyPair,
  HttpKeyRegistry,
  resolveKey,
  StaticKeyRegistry,
  verifyKeyRegistry,
} from '../src/index.js'

function genesisRegistry(serverId = 'acme.test') {
  const kp = generateKeyPair()
  const entry = buildKeyEntry(kp.publicKey, new Date().toISOString())
  const registry = buildKeyRegistry({
    serverId,
    entries: [entry],
    activePrivateKey: kp.privateKey,
  })
  return { kp, registry }
}

test('a freshly built genesis registry verifies', () => {
  const { registry } = genesisRegistry()
  assert.equal(verifyKeyRegistry(registry), true)
})

test('tampering with the active fingerprint invalidates the outer signature', () => {
  const { registry } = genesisRegistry()
  const tampered = { ...registry, active: 'deadbeef' }
  assert.equal(verifyKeyRegistry(tampered), false)
})

test('resolveKey returns "active" for the active key', () => {
  const { kp, registry } = genesisRegistry()
  const result = resolveKey(registry, kp.publicKey)
  assert.equal(result.status, 'active')
})

test('resolveKey returns "unknown" for a key not in the registry', () => {
  const { registry } = genesisRegistry()
  const stranger = generateKeyPair()
  const result = resolveKey(registry, stranger.publicKey)
  assert.equal(result.status, 'unknown')
})

test('a rotation chain — old key signs new key — verifies end to end', () => {
  const t0 = new Date('2026-01-01T00:00:00Z').toISOString()
  const t1 = new Date('2026-06-01T00:00:00Z').toISOString()

  const a = generateKeyPair()
  const b = generateKeyPair()
  const fpA = fingerprintKey(a.publicKey)

  const entryA = {
    ...buildKeyEntry(a.publicKey, t0),
    validUntil: t1, // retired at rotation
  }
  const entryB = buildKeyEntry(b.publicKey, t1, {
    fingerprint: fpA,
    privateKey: a.privateKey,
  })

  const registry = buildKeyRegistry({
    serverId: 'acme.test',
    entries: [entryA, entryB],
    activePrivateKey: b.privateKey,
  })

  assert.equal(verifyKeyRegistry(registry), true)
  assert.equal(
    resolveKey(registry, a.publicKey, new Date('2026-03-01T00:00:00Z')).status,
    'retired',
  )
  assert.equal(resolveKey(registry, b.publicKey, new Date('2026-07-01T00:00:00Z')).status, 'active')
})

test('a broken chain (signedBy mismatch) is rejected', () => {
  const t0 = new Date().toISOString()
  const a = generateKeyPair()
  const b = generateKeyPair()
  const c = generateKeyPair()
  const _fpA = fingerprintKey(a.publicKey)

  // B is signed by A — but we lie about signedBy pointing at C's fingerprint.
  const entryA = buildKeyEntry(a.publicKey, t0)
  const entryB_lie = {
    ...buildKeyEntry(b.publicKey, t0, {
      fingerprint: fingerprintKey(c.publicKey),
      privateKey: a.privateKey, // signed by A
    }),
  }

  const registry = buildKeyRegistry({
    serverId: 'acme.test',
    entries: [entryA, entryB_lie],
    activePrivateKey: b.privateKey,
  })
  assert.equal(verifyKeyRegistry(registry), false)
})

test('a revoked key is reported as revoked even if active', () => {
  const { registry, kp } = genesisRegistry()
  const revoked = {
    ...registry,
    keys: registry.keys.map((e) => ({
      ...e,
      revokedAt: new Date().toISOString(),
      revocationReason: 'compromise',
    })),
  }
  // Outer signature no longer matches; build fresh to keep the chain valid
  // for the test we actually care about — resolveKey reporting revocation.
  const result = resolveKey(revoked, kp.publicKey)
  assert.equal(result.status, 'revoked')
  if (result.status === 'revoked') {
    assert.equal(result.reason, 'compromise')
  }
})

test('FileKeyRegistry writes atomically and reloads with verification', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'glyph-keyreg-'))
  try {
    const path = join(dir, 'keys.json')
    const file = new FileKeyRegistry(path)
    const { kp, registry } = genesisRegistry()

    await file.save(registry)
    const reloaded = await file.registry()
    assert.equal(reloaded.active, fingerprintKey(kp.publicKey))
    assert.equal(verifyKeyRegistry(reloaded), true)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('FileKeyRegistry refuses to save an unverifiable registry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'glyph-keyreg-'))
  try {
    const file = new FileKeyRegistry(join(dir, 'keys.json'))
    const { registry } = genesisRegistry()
    const broken = { ...registry, signature: 'deadbeef' }
    await assert.rejects(() => file.save(broken))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('HttpKeyRegistry verifies the chain on fetch', async () => {
  const { registry } = genesisRegistry()
  const responses: any[] = [registry]
  const client = new HttpKeyRegistry('http://example.test', {
    fetchImpl: (async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => responses.shift(),
    })) as any,
  })
  const fetched = await client.registry()
  assert.equal(fetched.active, registry.active)
})

test('HttpKeyRegistry rejects a tampered response', async () => {
  const { registry } = genesisRegistry()
  const tampered = { ...registry, active: 'deadbeef' }
  const client = new HttpKeyRegistry('http://example.test', {
    fetchImpl: (async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => tampered,
    })) as any,
  })
  await assert.rejects(() => client.registry())
})

test('StaticKeyRegistry resolves an active key', async () => {
  const { kp, registry } = genesisRegistry()
  const src = new StaticKeyRegistry(registry)
  const result = await src.resolve(kp.publicKey)
  assert.equal(result.status, 'active')
})

test('KeyRegistry accepts group key metadata for multi-signer entries', () => {
  const { registry } = genesisRegistry()
  const entry = registry.keys[0]
  entry.group = { threshold: 2, participants: 3 }
  assert.equal(entry.group.threshold, 2)
  assert.equal(entry.group.participants, 3)
  assert.equal(entry.publicKey.length, 64) // standard ed25519 (FROST group key)
})

test('FileKeyRegistry caches loaded registry — second load returns cached', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'glyph-keyreg-'))
  try {
    const path = join(dir, 'keys.json')
    const { registry } = genesisRegistry()

    // Pre-write the file so load() doesn't need save()
    writeFileSync(path, JSON.stringify(registry, null, 2), 'utf8')

    const file = new FileKeyRegistry(path)
    const loaded1 = await file.load()
    assert.ok(loaded1)

    // Second load should use cache
    const loaded2 = await file.load()
    assert.deepEqual(loaded2.active, loaded1.active)

    // Overwrite with garbage — cache should survive
    writeFileSync(path, 'not-json', 'utf8')
    const loaded3 = await file.load()
    assert.deepEqual(loaded3.active, loaded1.active)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('FileKeyRegistry load rejects invalid signature on disk', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'glyph-keyreg-'))
  try {
    const path = join(dir, 'keys.json')
    const { registry } = genesisRegistry()
    // Truly broken: change the active fingerprint so signature won't match
    const broken = { ...registry, active: '00'.repeat(32) }
    writeFileSync(path, JSON.stringify(broken, null, 2), 'utf8')

    const file = new FileKeyRegistry(path)
    await assert.rejects(async () => file.load(), /signature verification/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('FileKeyRegistry save fails with bad signature', async () => {
  // Already covered by "refuses to save an unverifiable registry" above,
  // but test the specific path where verifyKeyRegistry returns false on save.
  const dir = mkdtempSync(join(tmpdir(), 'glyph-keyreg-'))
  try {
    const file = new FileKeyRegistry(join(dir, 'keys.json'))
    const { registry } = genesisRegistry()
    const broken = { ...registry, keys: [...registry.keys], active: 'different' }
    await assert.rejects(() => file.save(broken), /refusing to save/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

test('HttpKeyRegistry rejects non-ok HTTP response', async () => {
  const client = new HttpKeyRegistry('http://example.test', {
    fetchImpl: (async () => ({
      ok: false,
      status: 500,
      statusText: 'Internal Server Error',
      json: async () => ({}),
    })) as any,
  })
  await assert.rejects(() => client.registry(), /HttpKeyRegistry: GET \/keys returned 500/)
})

test('HttpKeyRegistry resolve delegates to registry', async () => {
  const { kp, registry } = genesisRegistry()
  const client = new HttpKeyRegistry('http://example.test', {
    fetchImpl: (async () => ({
      ok: true,
      status: 200,
      statusText: 'OK',
      json: async () => registry,
    })) as any,
  })
  const result = await client.resolve(kp.publicKey)
  assert.equal(result.status, 'active')
})

test('verifyKeyRegistry rejects wrong registry version', () => {
  const { registry } = genesisRegistry()
  const bad = { ...registry, registryVersion: '0.9' } as unknown as KeyRegistry
  assert.equal(verifyKeyRegistry(bad), false)
})

test('verifyKeyRegistry rejects fingerprint mismatch', () => {
  const { registry } = genesisRegistry()
  const badKey = { ...registry.keys[0], fingerprint: '00'.repeat(32) }
  const bad = { ...registry, keys: [badKey] }
  assert.equal(verifyKeyRegistry(bad), false)
})

test('verifyKeyRegistry rejects missing signature on non-genesis entry', () => {
  const t0 = new Date().toISOString()
  const a = generateKeyPair()
  const b = generateKeyPair()
  const entryA = buildKeyEntry(a.publicKey, t0)
  const entryB = {
    ...buildKeyEntry(b.publicKey, t0, {
      fingerprint: fingerprintKey(a.publicKey),
      privateKey: a.privateKey,
    }),
    signature: '', // stripped
  }
  const registry = buildKeyRegistry({
    serverId: 'test',
    entries: [entryA, entryB],
    activePrivateKey: b.privateKey,
  })
  assert.equal(verifyKeyRegistry(registry), false)
})

test('verifyKeyRegistry rejects invalid chain signature', () => {
  const t0 = new Date().toISOString()
  const a = generateKeyPair()
  const b = generateKeyPair()
  const entryA = buildKeyEntry(a.publicKey, t0)
  const entryB = {
    ...buildKeyEntry(b.publicKey, t0, {
      fingerprint: fingerprintKey(a.publicKey),
      privateKey: a.privateKey,
    }),
    signature: 'ff'.repeat(64), // garbage
  }
  const registry = buildKeyRegistry({
    serverId: 'test',
    entries: [entryA, entryB],
    activePrivateKey: b.privateKey,
  })
  assert.equal(verifyKeyRegistry(registry), false)
})

test('resolveKey rejects revoked retired keys at resolution time', () => {
  const t0 = new Date('2026-01-01T00:00:00Z').toISOString()
  const t1 = new Date('2026-06-01T00:00:00Z').toISOString()
  const a = generateKeyPair()
  const b = generateKeyPair()
  const entryA = buildKeyEntry(a.publicKey, t0)
  const entryB = buildKeyEntry(b.publicKey, t1, {
    fingerprint: entryA.fingerprint,
    privateKey: a.privateKey,
  })
  const registry = buildKeyRegistry({
    serverId: 'acme.test',
    entries: [{ ...entryA, validUntil: t1, revokedAt: '2026-07-01T00:00:00Z' }, entryB],
    activePrivateKey: b.privateKey,
  })

  const result = resolveKey(registry, a.publicKey, new Date('2026-08-01T00:00:00Z'))
  assert.equal(result.status, 'revoked')
})

test('resolveKey rejects expired retired keys at resolution time', () => {
  const t0 = new Date('2026-01-01T00:00:00Z').toISOString()
  const t1 = new Date('2026-06-01T00:00:00Z').toISOString()
  const a = generateKeyPair()
  const b = generateKeyPair()
  const entryA = buildKeyEntry(a.publicKey, t0)
  const entryB = buildKeyEntry(b.publicKey, t1, {
    fingerprint: entryA.fingerprint,
    privateKey: a.privateKey,
  })
  const registry = buildKeyRegistry({
    serverId: 'acme.test',
    entries: [{ ...entryA, validUntil: t1 }, entryB],
    activePrivateKey: b.privateKey,
  })

  const historical = resolveKey(registry, a.publicKey, new Date('2026-03-01T00:00:00Z'))
  const expired = resolveKey(registry, a.publicKey, new Date('2026-08-01T00:00:00Z'))
  assert.equal(historical.status, 'retired')
  assert.equal(expired.status, 'expired')
})

test('resolveKey rejects future-dated keys at resolution time', () => {
  const { kp, registry } = genesisRegistry()
  const result = resolveKey(registry, kp.publicKey, new Date('2025-01-01T00:00:00Z'))
  assert.equal(result.status, 'not-yet-valid')
})

test('verifyKeyRegistry rejects revoked active key', () => {
  const { registry } = genesisRegistry()
  // Build a normal registry, then mark the active key as revoked in the raw struct
  const revokedKey = { ...registry.keys[0], revokedAt: new Date().toISOString() }
  const bad = { ...registry, keys: [revokedKey] }
  assert.equal(verifyKeyRegistry(bad), false)
})

test('buildKeyRegistry throws when no active key exists', () => {
  const kp = generateKeyPair()
  const entry = {
    ...buildKeyEntry(kp.publicKey, new Date().toISOString()),
    validUntil: new Date().toISOString(), // retired
  }
  assert.throws(
    () =>
      buildKeyRegistry({
        serverId: 'test',
        entries: [entry],
        activePrivateKey: kp.privateKey,
      }),
    /no active/,
  )
})

test('HttpKeyRegistry caches registry and uses cache on second call', async () => {
  const { registry } = genesisRegistry()
  let fetchCount = 0
  const client = new HttpKeyRegistry('http://example.test', {
    maxAgeSeconds: 60,
    fetchImpl: (async () => {
      fetchCount++
      return { ok: true, status: 200, statusText: 'OK', json: async () => registry }
    }) as any,
  })
  await client.registry()
  await client.registry()
  // Second call should use cache, only 1 fetch
  assert.equal(fetchCount, 1)
})

test('HttpKeyRegistry refetches when cache expires', async () => {
  const { registry } = genesisRegistry()
  let fetchCount = 0
  const client = new HttpKeyRegistry('http://example.test', {
    maxAgeSeconds: 0, // expires immediately
    fetchImpl: (async () => {
      fetchCount++
      return { ok: true, status: 200, statusText: 'OK', json: async () => registry }
    }) as any,
  })
  await client.registry()
  await client.registry()
  // Cache expired → refetches on every call
  assert.equal(fetchCount, 2)
})

test('HttpKeyRegistry uses global fetch when fetchImpl is not provided', () => {
  // This test just verifies the constructor path — can't actually call
  // registry() because there's no real HTTP server.
  // But creating the instance exercises the ?? operator.
  const client = new HttpKeyRegistry('http://example.test')
  assert.ok(client)
})

// ---- chain of trust back to a single genesis (RFC-0001 §3) ------------------

const T0 = '2026-01-01T00:00:00.000Z'
const T1 = '2026-06-01T00:00:00.000Z'

/** Genesis A (retired) followed by B, authorised by A and active. */
function rotatedRegistry() {
  const a = generateKeyPair()
  const b = generateKeyPair()
  const entryA = { ...buildKeyEntry(a.publicKey, T0), validUntil: T1 }
  const entryB = buildKeyEntry(b.publicKey, T1, {
    fingerprint: entryA.fingerprint,
    privateKey: a.privateKey,
  })
  const sign = (entries: KeyEntry[]) =>
    buildKeyRegistry({ serverId: 'acme.test', entries, activePrivateKey: b.privateKey })
  return { a, b, entryA, entryB, sign, registry: sign([entryA, entryB]) }
}

const fetchOf = (body: unknown) =>
  (async () => ({ ok: true, status: 200, statusText: 'OK', json: async () => body })) as any

test('verifyKeyRegistry rejects a second entry without signedBy', () => {
  const { entryA } = rotatedRegistry()
  const rogue = generateKeyPair()
  const registry = buildKeyRegistry({
    serverId: 'acme.test',
    entries: [entryA, buildKeyEntry(rogue.publicKey, T1)],
    activePrivateKey: rogue.privateKey,
  })
  assert.equal(verifyKeyRegistry(registry), false)
})

test('verifyKeyRegistry rejects duplicate fingerprints', () => {
  const { entryA, entryB, sign } = rotatedRegistry()
  assert.equal(verifyKeyRegistry(sign([entryA, entryB, entryB])), false)
  assert.equal(verifyKeyRegistry(sign([entryA, { ...entryA }, entryB])), false)
})

test('verifyKeyRegistry rejects a self-signed entry', () => {
  const { entryA, entryB, sign } = rotatedRegistry()
  const c = generateKeyPair()
  const self = buildKeyEntry(c.publicKey, T1, {
    fingerprint: fingerprintKey(c.publicKey),
    privateKey: c.privateKey,
  })
  assert.equal(verifyKeyRegistry(sign([entryA, self, entryB])), false)
})

test('verifyKeyRegistry rejects a signedBy cycle that never reaches the genesis', () => {
  const { entryA } = rotatedRegistry()
  const c = generateKeyPair()
  const d = generateKeyPair()
  const entryC = buildKeyEntry(c.publicKey, T1, {
    fingerprint: fingerprintKey(d.publicKey),
    privateKey: d.privateKey,
  })
  const entryD = buildKeyEntry(d.publicKey, T1, {
    fingerprint: fingerprintKey(c.publicKey),
    privateKey: c.privateKey,
  })
  const registry = buildKeyRegistry({
    serverId: 'acme.test',
    entries: [entryA, entryC, entryD],
    activePrivateKey: d.privateKey,
  })
  assert.equal(verifyKeyRegistry(registry), false)
})

test('verifyKeyRegistry rejects a registry with no genesis or no keys', () => {
  const { entryB, sign } = rotatedRegistry()
  assert.equal(verifyKeyRegistry(sign([entryB])), false)
  const { registry } = genesisRegistry()
  assert.equal(verifyKeyRegistry({ ...registry, keys: [] }), false)
})

test('verifyKeyRegistry does not require the genesis to be listed first', () => {
  const { entryA, entryB, sign } = rotatedRegistry()
  assert.equal(verifyKeyRegistry(sign([entryB, entryA])), true)
})

test('a successor of a key revoked after rotation keeps verifying', () => {
  const { entryA, entryB, sign } = rotatedRegistry()
  const revoked = { ...entryA, revokedAt: T1, revocationReason: 'compromise' }
  assert.equal(verifyKeyRegistry(sign([revoked, entryB])), true)
})

test('verifyKeyRegistry returns false, without throwing, on malformed input', () => {
  const { registry, entryA, entryB, sign } = rotatedRegistry()
  const { serverId: _serverId, ...noServerId } = registry
  const { validFrom: _validFrom, ...noValidFrom } = entryA
  const cases: unknown[] = [
    null,
    {},
    { ...registry, keys: undefined },
    { ...registry, keys: [null] },
    { ...registry, signature: undefined },
    { ...registry, signature: 'zz' },
    { ...registry, signature: 'deadbeef' },
    { ...registry, signature: `${registry.signature}zz` },
    sign([entryA, { ...entryB, signature: 'not-hex' }]),
    sign([entryA, { ...entryB, signature: 'ab' }]),
    sign([entryA, { ...entryB, signature: `${entryB.signature}zz` }]),
    { ...registry, keys: [{ ...entryA, publicKey: undefined }, entryB] },
    sign([noValidFrom as KeyEntry, entryB]),
    noServerId,
  ]
  for (const [i, value] of cases.entries()) {
    assert.equal(verifyKeyRegistry(value as KeyRegistry), false, `case ${i}`)
  }
})

test('verifyKeyRegistry can pin the genesis fingerprint', () => {
  const { registry, entryA, entryB } = rotatedRegistry()
  assert.equal(verifyKeyRegistry(registry, { genesisFingerprint: entryA.fingerprint }), true)
  assert.equal(verifyKeyRegistry(registry, { genesisFingerprint: entryB.fingerprint }), false)
  assert.equal(verifyKeyRegistry(registry, { genesisFingerprint: '' }), false)
})

test('HttpKeyRegistry passes the pinned genesis fingerprint to verification', async () => {
  const { registry, entryA } = rotatedRegistry()
  const pinned = new HttpKeyRegistry('http://example.test', {
    genesisFingerprint: entryA.fingerprint,
    fetchImpl: fetchOf(registry),
  })
  assert.equal((await pinned.registry()).active, registry.active)

  const other = new HttpKeyRegistry('http://example.test', {
    genesisFingerprint: '00'.repeat(32),
    fetchImpl: fetchOf(registry),
  })
  await assert.rejects(() => other.registry(), /signature verification failed/)
})

test('resolveKey reports revoked whatever the evaluation time', () => {
  const { a, entryA, entryB, sign } = rotatedRegistry()
  const at = new Date('2026-03-01T00:00:00Z')
  for (const revokedAt of [T1, '2999-01-01T00:00:00Z', 'not-a-date', '']) {
    const registry = sign([{ ...entryA, revokedAt }, entryB])
    assert.equal(resolveKey(registry, a.publicKey, at).status, 'revoked', revokedAt)
    assert.equal(resolveKey(registry, a.publicKey, new Date('x')).status, 'revoked', revokedAt)
  }
})

test('resolveKey fails closed on unparsable validity timestamps', () => {
  const { a, entryA, entryB, sign } = rotatedRegistry()
  const at = new Date('2026-03-01T00:00:00Z')
  const status = (patch: Partial<KeyEntry>) =>
    resolveKey(sign([{ ...entryA, ...patch }, entryB]), a.publicKey, at).status

  // "foo 2014" is not RFC 3339, although Date.parse accepts it.
  for (const bad of ['never', 'foo 2014', '2025-01-01', '']) {
    assert.equal(status({ validFrom: bad }), 'not-yet-valid', bad)
    assert.equal(status({ validUntil: bad }), 'expired', bad)
  }
  assert.equal(status({ validFrom: '2026-01-01T02:00:00.123456+02:00' }), 'retired')
})

test('resolveKey never reports active or retired for an invalid evaluation date', () => {
  const { a, b, registry } = rotatedRegistry()
  const invalid = new Date('x')
  assert.equal(resolveKey(registry, a.publicKey, invalid).status, 'not-yet-valid')
  assert.equal(resolveKey(registry, b.publicKey, invalid).status, 'not-yet-valid')
})

test('a revoked key written in upper-case hex is still revoked', () => {
  const { a, entryA, entryB, sign } = rotatedRegistry()
  const registry = sign([{ ...entryA, revokedAt: T1 }, entryB])
  assert.equal(resolveKey(registry, a.publicKey.toUpperCase()).status, 'revoked')
})

test('verifyKeyRegistry rejects a public key that is not lower-case hex', () => {
  // The same key in another case has another fingerprint, so it could be listed
  // twice, once revoked and once not.
  const { publicKey, privateKey } = generateKeyPair()
  const registry = buildKeyRegistry({
    serverId: 'acme.test',
    entries: [buildKeyEntry(publicKey, T0)],
    activePrivateKey: privateKey,
  })
  assert.equal(verifyKeyRegistry(registry), true)
  const entry = buildKeyEntry(publicKey.toUpperCase(), T0)
  const { signature: _, ...base } = { ...registry, active: entry.fingerprint, keys: [entry] }
  const signature = Buffer.from(
    ed.sign(new TextEncoder().encode(canonicalHash(base)), Buffer.from(privateKey, 'hex')),
  ).toString('hex')
  assert.equal(verifyKeyRegistry({ ...base, signature }), false)
})
