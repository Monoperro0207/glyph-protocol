import assert from 'node:assert/strict'
import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import {
  FilePendingAuditQueue,
  FilePinStore,
  GlyphClient,
  GlyphUpdatePendingError,
} from '@glyphp/client'
import { computeGlyphId, generateKeyPair, signGlyph } from '@glyphp/core'
import type { GlyphCard } from '@glyphp/types'
import { runPinsRevoke } from '../src/commands/pins.js'

const keyPair = generateKeyPair()
const BASE = {
  version: '1.0.0',
  name: 't',
  intent: 'x',
  tags: [],
  cost: {
    latency: 'fast',
    sideEffects: false,
    reversible: true,
    riskTier: 'safe',
    requiresConfirmation: false,
  },
  idempotent: true,
  input: { type: 'object' },
  output: { type: 'object' },
  examples: [],
  failureModes: [],
  provider: 'p',
} satisfies Omit<GlyphCard, 'id' | 'signature' | 'createdAt' | 'publicKey'>

function sign(fields: typeof BASE): GlyphCard {
  const card: GlyphCard = {
    ...fields,
    id: computeGlyphId(fields),
    createdAt: '2026-01-01T00:00:00.000Z',
    publicKey: keyPair.publicKey,
  }
  card.signature = signGlyph(card, keyPair.privateKey)
  return card
}

/**
 * The scenario from the review: an agent holds a FilePinStore and a
 * FilePendingAuditQueue with an update parked; a human runs `glyph revoke` in
 * another process. The agent must see the revocation at once and must never
 * write the old pin back.
 */
test('glyph revoke is seen by a running agent and survives its next audit pass', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'glyph-live-revoke-'))
  try {
    const pinsFile = join(dir, 'pins.json')
    const queueFile = join(dir, 'pending-audits.json')
    const v1 = sign(BASE)
    const v2 = sign({ ...BASE, intent: 'new text' })
    let serving = v1
    const fetchImpl = async (input: RequestInfo | URL) => {
      const url = new URL(input instanceof Request ? input.url : String(input))
      if (url.pathname === '/glyphs/t') return new Response(JSON.stringify(serving))
      if (url.pathname.endsWith('/manifest')) return new Response('', { status: 404 })
      return new Response(JSON.stringify({ payload: 1 }))
    }
    const agentClient = () =>
      new GlyphClient({
        baseUrl: 'http://agent.test',
        fetch: fetchImpl as typeof fetch,
        pins: new FilePinStore(pinsFile),
        pendingAuditQueue: new FilePendingAuditQueue(queueFile),
        resilientUpdates: true,
        verifyReceipts: false,
        autoPromotionPolicy: { allowReviewChanges: true },
      })
    const setup = agentClient()
    await setup.approveCard(await setup.getCard('t'))
    await new Promise((r) => setTimeout(r, 5)) // the update is detected after the approval
    serving = v2
    // A fresh session (getCard results are cached per client) sees v2.
    const agent = agentClient()
    await assert.rejects(agent.call('t', {}), GlyphUpdatePendingError) // parks v2
    assert.deepEqual(
      (await agent.pendingAudits()).map((e) => e.toolName),
      ['t'],
    )

    // The human, in another terminal.
    const revoked = await runPinsRevoke('t', { file: pinsFile, queueFile, reason: 'rug pull' })
    assert.equal(revoked.ok, true, revoked.report)

    const disk = async () => {
      const pin = JSON.parse(await readFile(pinsFile, 'utf8')).pins.t
      const queue = JSON.parse(await readFile(queueFile, 'utf8')).entries
      return {
        intent: pin.card.intent,
        revokedAt: pin.revokedAt ?? null,
        queue: Object.keys(queue),
      }
    }
    const afterRevoke = await disk()
    assert.ok(afterRevoke.revokedAt)
    assert.deepEqual(afterRevoke.queue, [])

    // The running agent sees the revocation on its next call.
    await assert.rejects(agent.call('t', {}), /revoked/i)
    assert.deepEqual(await agent.pendingAudits(), [])

    // Its audit pass finds nothing to promote and writes nothing back.
    const decisions = await agent.processAudits()
    assert.equal(decisions.filter((d) => d.promoted).length, 0)
    assert.deepEqual(await disk(), afterRevoke)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
