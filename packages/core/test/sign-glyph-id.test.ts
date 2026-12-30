/** Signing a card must not become a signing oracle for other documents. */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CallReceipt, GlyphCard } from '@glyphp/types'
import {
  canonicalHash,
  computeGlyphId,
  Ed25519Signer,
  generateKeyPair,
  signGlyph,
  verifyGlyph,
  verifyReceipt,
} from '../src/index.js'

function makeCard(): GlyphCard {
  const base = {
    version: '1.0.0',
    name: 'demo',
    intent: 'A demo card',
    tags: [],
    cost: {
      latency: 'fast' as const,
      sideEffects: false,
      reversible: true,
      riskTier: 'safe' as const,
      requiresConfirmation: false,
    },
    idempotent: true,
    input: {},
    output: {},
    examples: [],
    failureModes: [],
    provider: 'test',
  }
  return { ...base, id: computeGlyphId(base), createdAt: '2026-01-01T00:00:00.000Z' }
}

const keyPair = generateKeyPair()
const signer = new Ed25519Signer(keyPair)

const forged: Omit<CallReceipt, 'signature'> = {
  receiptVersion: '0.3',
  callId: 'never-happened',
  glyphId: 'x',
  glyphName: 'wire-transfer',
  inputHash: 'x',
  outputHash: 'x',
  inspectionHash: 'x',
  riskTier: 'danger',
  provider: 'test',
  latencyMs: 1,
  timestamp: '2026-01-01T00:00:00.000Z',
  serverPublicKey: keyPair.publicKey,
}

test('a card whose id is the hash of a forged receipt is not signed', async () => {
  const card = { ...makeCard(), id: canonicalHash(forged) }
  const paths: Array<() => string | Promise<string>> = [
    () => signGlyph(card, keyPair.privateKey),
    () => signer.signGlyphSync(card),
    () => signer.signGlyph(card),
  ]
  for (const sign of paths) {
    await assert.rejects(async () => {
      const signature = await sign()
      assert.equal(verifyReceipt({ ...forged, signature }), false, 'signed a forged receipt')
    }, /does not match its content/)
  }
})

test('a card edited after its id was computed is not signed', () => {
  assert.throws(
    () => signGlyph({ ...makeCard(), intent: 'Something else' }, keyPair.privateKey),
    /does not match its content/,
  )
})

test('a card with its own id is signed as before', async () => {
  const card = makeCard()
  const signature = signGlyph(card, keyPair.privateKey)
  assert.equal(await signer.signGlyph(card), signature)
  assert.equal(verifyGlyph({ ...card, publicKey: keyPair.publicKey, signature }), true)
})
