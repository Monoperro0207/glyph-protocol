import assert from 'node:assert/strict'
import { test } from 'node:test'
import { generateKeyPair } from '@glyphp/core'
import { defineGlyph, GlyphServer } from '@glyphp/server'
import type { ProviderPolicies, SealedEnvelope } from '@glyphp/types'
import { z } from 'zod'
import {
  GlyphAttestationError,
  GlyphClient,
  GlyphTrustError,
  GlyphVerificationError,
  MemoryPinStore,
  ProviderTrustResolver,
} from '../src/index.js'

type ClientOptions = ConstructorParameters<typeof GlyphClient>[0]

/** A trusted provider with one tool, and a client under `policies` for it. */
async function setup(
  options: {
    policies?: unknown
    riskTier?: string
    pinned?: boolean
    client?: Partial<ClientOptions>
    tamper?: (envelope: SealedEnvelope) => void
    /** Answer calls from a server that runs the same tool under another key. */
    impostor?: boolean
  } = {},
) {
  const keyPair = generateKeyPair()
  const ran = { count: 0 }
  const logger = { info() {}, warn() {}, error() {} }
  const glyph = defineGlyph({
    name: 'wipe',
    intent: 'Wipe a disk',
    cost: {
      latency: 'fast',
      sideEffects: true,
      reversible: false,
      riskTier: (options.riskTier ?? 'danger') as 'danger',
      requiresConfirmation: false,
    },
    input: z.object({}),
    output: z.object({ ok: z.boolean() }),
    provider: 'acme',
    handler: async () => {
      ran.count++
      return { ok: true }
    },
  })
  const server = new GlyphServer({ keyPair, logger }).register(glyph)
  const impostor = new GlyphServer({ keyPair: generateKeyPair(), logger }).register(glyph)
  const client = new GlyphClient({
    baseUrl: 'http://glyph',
    fetch: (async (request: Request) => {
      if (!request.url.endsWith('/call')) return server.fetch(request)
      const res = await (options.impostor ? impostor : server).fetch(request)
      if (!options.tamper || !res.ok) return res
      const envelope = (await res.json()) as SealedEnvelope
      options.tamper(envelope)
      return Response.json(envelope)
    }) as typeof fetch,
    trust: {
      enabled: true,
      resolver: new ProviderTrustResolver({
        explicit: [
          {
            provider: 'acme',
            publicKeys: [keyPair.publicKey],
            policies: options.policies as ProviderPolicies,
          },
        ],
      }),
    },
    ...(options.pinned ? { pins: new MemoryPinStore() } : {}),
    ...options.client,
  })
  if (options.pinned) await client.approveCard(await client.getCard('wipe'))
  return { client, ran }
}

const stripReceipt = (envelope: SealedEnvelope) => {
  delete (envelope as { receipt?: unknown }).receipt
}

// ---------------------------------------------------------------------------
// allowedRiskTiers
// ---------------------------------------------------------------------------

for (const pinned of [false, true]) {
  test(`allowedRiskTiers (pinned: ${pinned}): a tier that is not listed does not run`, async () => {
    const { client, ran } = await setup({ pinned, policies: { allowedRiskTiers: ['safe'] } })
    await assert.rejects(
      () => client.call('wipe', {}),
      (e: unknown) =>
        e instanceof GlyphTrustError &&
        e.reason === 'risk_tier_not_allowed' &&
        e.provider === 'acme' &&
        /danger/.test(e.message),
    )
    assert.equal(ran.count, 0)
  })
}

test('allowedRiskTiers: a listed tier runs, and an empty list restricts nothing', async () => {
  for (const allowedRiskTiers of [['caution', 'danger'], []]) {
    const { client, ran } = await setup({ policies: { allowedRiskTiers } })
    await client.call('wipe', {})
    assert.equal(ran.count, 1)
  }
})

test('allowedRiskTiers: an unknown tier is not listed, so it does not run', async () => {
  const { client, ran } = await setup({
    riskTier: 'Danger',
    policies: { allowedRiskTiers: ['safe', 'caution', 'danger'] },
  })
  await assert.rejects(() => client.call('wipe', {}), GlyphTrustError)
  assert.equal(ran.count, 0)
})

// ---------------------------------------------------------------------------
// requireAttestation: the stricter of client and provider applies
// ---------------------------------------------------------------------------

for (const [client, provider, riskTier, runs] of [
  ['none', 'danger', 'danger', false],
  ['none', 'danger', 'safe', true],
  ['none', 'all', 'safe', false],
  ['danger', 'all', 'safe', false],
  ['all', 'none', 'safe', false], // a provider cannot loosen the client
  ['danger', 'none', 'danger', false],
  ['none', 'none', 'danger', true],
] as const) {
  test(`requireAttestation: client '${client}' + provider '${provider}', unattested ${riskTier} tool ${runs ? 'runs' : 'is refused'}`, async () => {
    const s = await setup({
      riskTier,
      policies: { requireAttestation: provider },
      client: { requireAttestation: client },
    })
    if (runs) await s.client.call('wipe', {})
    else await assert.rejects(() => s.client.call('wipe', {}), GlyphAttestationError)
    assert.equal(s.ran.count, runs ? 1 : 0)
  })
}

// ---------------------------------------------------------------------------
// requireReceiptVerification
// ---------------------------------------------------------------------------

for (const pinned of [false, true]) {
  test(`requireReceiptVerification (pinned: ${pinned}): applies even with verifyReceipts: false`, async () => {
    const base = {
      pinned,
      policies: { requireReceiptVerification: true },
      client: { verifyReceipts: false },
    }
    await (await setup(base)).client.call('wipe', {}) // a genuine receipt passes

    const missing = await setup({ ...base, tamper: stripReceipt })
    await assert.rejects(() => missing.client.call('wipe', {}), GlyphVerificationError)

    const altered = await setup({
      ...base,
      tamper: (e) => {
        e.payload = { ok: false }
      },
    })
    await assert.rejects(() => altered.client.call('wipe', {}), GlyphVerificationError)
  })
}

test('requireReceiptVerification: a receipt signed by another key is rejected without a PinStore', async () => {
  // The receipt is valid and answers this very call; only the key is wrong.
  await (await setup({ impostor: true })).client.call('wipe', {}) // accepted by default
  const { client } = await setup({
    impostor: true,
    policies: { requireReceiptVerification: true },
  })
  await assert.rejects(() => client.call('wipe', {}), GlyphVerificationError)
})

test('requireReceiptVerification: false does not loosen the client', async () => {
  const { client } = await setup({
    pinned: true,
    policies: { requireReceiptVerification: false },
    client: { secureMode: true },
    tamper: stripReceipt,
  })
  await assert.rejects(() => client.call('wipe', {}), GlyphVerificationError)
})

// ---------------------------------------------------------------------------
// Malformed policies (entries come from files and HTTP, unchecked) fail closed
// ---------------------------------------------------------------------------

test('a malformed policy value is read as the strictest one', async () => {
  const tiers = await setup({ riskTier: 'safe', policies: { allowedRiskTiers: 'safe' } })
  await assert.rejects(() => tiers.client.call('wipe', {}), GlyphTrustError)
  const attestation = await setup({ riskTier: 'safe', policies: { requireAttestation: 'ALL' } })
  await assert.rejects(() => attestation.client.call('wipe', {}), GlyphAttestationError)
  assert.equal(tiers.ran.count + attestation.ran.count, 0)
})

test('policies apply only when trust is enabled', async () => {
  const { client, ran } = await setup({
    policies: { allowedRiskTiers: ['safe'] },
    client: { trust: { enabled: false } },
  })
  await client.call('wipe', {})
  assert.equal(ran.count, 1)
})
