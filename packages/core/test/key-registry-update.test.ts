import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { KeyEntry, KeyRegistry } from '@glyphp/types'
import {
  buildKeyEntry,
  buildKeyRegistry,
  generateKeyPair,
  verifyKeyRegistry,
  verifyKeyRegistryUpdate,
} from '../src/index.js'

const T0 = '2026-01-01T00:00:00.000Z'
const T1 = '2026-06-01T00:00:00.000Z'
const T2 = '2026-07-01T00:00:00.000Z'

const a = generateKeyPair()
const b = generateKeyPair()
const c = generateKeyPair()

const entryA = buildKeyEntry(a.publicKey, T0)
const entryB = buildKeyEntry(b.publicKey, T1, {
  fingerprint: entryA.fingerprint,
  privateKey: a.privateKey,
})
const retiredA: KeyEntry = { ...entryA, validUntil: T1 }
const revokedA: KeyEntry = { ...retiredA, revokedAt: T2, revocationReason: 'leaked' }

const build = (entries: KeyEntry[], activePrivateKey: string): KeyRegistry =>
  buildKeyRegistry({ serverId: 'acme.test', entries, activePrivateKey })

// The states `glyph keys init`, `rotate` and `revoke` publish, in order.
const initial = build([entryA], a.privateKey)
const rotated = build([retiredA, entryB], b.privateKey)
const revoked = build([revokedA, entryB], b.privateKey)

test('verifyKeyRegistryUpdate accepts the same registry, a rotation and a revocation', () => {
  assert.equal(verifyKeyRegistryUpdate(initial, initial), true)
  assert.equal(verifyKeyRegistryUpdate(initial, rotated), true)
  assert.equal(verifyKeyRegistryUpdate(rotated, revoked), true)
  assert.equal(verifyKeyRegistryUpdate(initial, revoked), true)
  assert.equal(verifyKeyRegistryUpdate(revoked, revoked), true)
})

test('verifyKeyRegistryUpdate ignores the order of keys and accepts a re-dated revocation', () => {
  const next = build([entryB, { ...revokedA, revokedAt: T1 }], b.privateKey)
  assert.equal(verifyKeyRegistryUpdate(revoked, next), true)
})

test('verifyKeyRegistryUpdate refuses an older registry', () => {
  assert.equal(verifyKeyRegistryUpdate(rotated, initial), false)
  assert.equal(verifyKeyRegistryUpdate(revoked, initial), false)
})

test('verifyKeyRegistryUpdate refuses a registry that drops a revocation', () => {
  assert.equal(verifyKeyRegistry(rotated), true)
  assert.equal(verifyKeyRegistryUpdate(revoked, rotated), false)
})

test('verifyKeyRegistryUpdate: a revocation counts whatever its value', () => {
  for (const revokedAt of ['', 'not a date', '2999-01-01T00:00:00Z']) {
    const previous = build([{ ...retiredA, revokedAt }, entryB], b.privateKey)
    // buildKeyRegistry picks B as active in every case.
    assert.equal(verifyKeyRegistry(previous), true)
    assert.equal(verifyKeyRegistryUpdate(previous, rotated), false, JSON.stringify(revokedAt))
    assert.equal(verifyKeyRegistryUpdate(previous, revoked), true, JSON.stringify(revokedAt))
  }
})

test('verifyKeyRegistryUpdate refuses a fork signed by the revoked key', () => {
  const entryC = buildKeyEntry(c.publicKey, T2, {
    fingerprint: entryA.fingerprint,
    privateKey: a.privateKey,
  })
  const omitsB = build([retiredA, entryC], c.privateKey)
  const hidesRevocation = build([retiredA, entryB, entryC], c.privateKey)
  for (const fork of [omitsB, hidesRevocation]) {
    assert.equal(verifyKeyRegistry(fork), true)
    assert.equal(verifyKeyRegistryUpdate(revoked, fork), false)
  }
})

test('verifyKeyRegistryUpdate refuses a new key vouched for by a revoked one', () => {
  // Every known entry and revocation is kept, so only the new signer gives it away.
  const d = generateKeyPair()
  const entryC = buildKeyEntry(c.publicKey, T2, {
    fingerprint: entryA.fingerprint,
    privateKey: a.privateKey,
  })
  const entryD = buildKeyEntry(d.publicKey, T2, {
    fingerprint: entryC.fingerprint,
    privateKey: c.privateKey,
  })
  const forks = [
    build([revokedA, entryB, entryC], c.privateKey),
    build([revokedA, { ...entryB, revokedAt: T2 }, entryC], c.privateKey),
    build([revokedA, entryB, entryC, entryD], d.privateKey),
  ]
  for (const fork of forks) {
    assert.equal(verifyKeyRegistry(fork), true)
    assert.equal(verifyKeyRegistryUpdate(revoked, fork), false)
  }
  // The same key may be revoked right after it signed its successor.
  assert.equal(verifyKeyRegistryUpdate(initial, revoked), true)
})

test('verifyKeyRegistryUpdate refuses another genesis', () => {
  const other = build([buildKeyEntry(c.publicKey, T0)], c.privateKey)
  assert.equal(verifyKeyRegistryUpdate(initial, other), false)
})

test('verifyKeyRegistryUpdate accepts a genesis with a new validFrom, as after a restart', () => {
  // Servers that build their registry at startup date the genesis anew each time.
  const restarted = build([{ ...entryA, validFrom: T1 }], a.privateKey)
  assert.equal(verifyKeyRegistryUpdate(initial, restarted), true)
  const withSuccessor = build([{ ...revokedA, validFrom: T1 }, entryB], b.privateKey)
  assert.equal(verifyKeyRegistryUpdate(revoked, withSuccessor), true)
})

test('verifyKeyRegistryUpdate: a new genesis validFrom does not excuse a dropped revocation', () => {
  const next = build([{ ...retiredA, validFrom: T1 }, entryB], b.privateKey)
  assert.equal(verifyKeyRegistry(next), true)
  assert.equal(verifyKeyRegistryUpdate(revoked, next), false)
})

test('verifyKeyRegistryUpdate refuses a new validFrom on an entry that is not the genesis', () => {
  const reissuedB = buildKeyEntry(b.publicKey, T2, {
    fingerprint: entryA.fingerprint,
    privateKey: a.privateKey,
  })
  const next = build([retiredA, reissuedB], b.privateKey)
  assert.equal(verifyKeyRegistry(next), true)
  assert.equal(verifyKeyRegistryUpdate(rotated, next), false)
})

test('verifyKeyRegistryUpdate refuses when either registry does not verify', () => {
  const broken = { ...rotated, serverId: 'forged' }
  assert.equal(verifyKeyRegistryUpdate(initial, broken), false)
  assert.equal(verifyKeyRegistryUpdate(broken, rotated), false)
  for (const junk of [null, undefined, {}, [], 'x'] as unknown as KeyRegistry[]) {
    assert.equal(verifyKeyRegistryUpdate(initial, junk), false)
    assert.equal(verifyKeyRegistryUpdate(junk, initial), false)
  }
})
