import assert from 'node:assert/strict'
import { test } from 'node:test'
import { defineGlyph, GlyphServer } from '@glyphp/server'
import type { SealedEnvelope } from '@glyphp/types'
import { z } from 'zod'
import {
  GlyphClient,
  GlyphRequestError,
  GlyphVerificationError,
  sanitizeToolSchema,
  verifyEnvelope,
} from '../src/index.js'

function echoServer(requiresConfirmation = false): GlyphServer {
  return new GlyphServer().register(
    defineGlyph({
      name: 'echo',
      intent: 'Echo',
      cost: {
        latency: 'fast',
        sideEffects: false,
        reversible: true,
        riskTier: 'safe',
        requiresConfirmation,
      },
      input: z.object({ v: z.string() }),
      output: z.object({ v: z.string() }),
      provider: 'test',
      handler: async (input) => input,
    }),
  )
}

/** A client whose /call responses pass through `tamper` on the way back. */
function clientFor(server: GlyphServer, tamper: (envelope: any) => void = () => {}): GlyphClient {
  return new GlyphClient({
    baseUrl: 'http://glyph',
    fetch: (async (request: Request) => {
      const res = await server.fetch(request)
      if (!request.url.endsWith('/call') || !res.ok) return res
      const envelope = await res.json()
      tamper(envelope)
      return Response.json(envelope)
    }) as typeof fetch,
  })
}

test('a refused request carries the protocol error code', async () => {
  const client = clientFor(echoServer(true))
  await assert.rejects(client.call('echo', { v: 'x' }), (err: unknown) => {
    assert.ok(err instanceof GlyphRequestError)
    assert.equal(err.status, 403)
    assert.equal(err.code, 'CONFIRMATION_REQUIRED')
    assert.match(err.message, /^POST \/glyphs\/echo\/call failed: 403/)
    return true
  })
})

test('without pins, a payload altered after signing is rejected', async () => {
  const client = clientFor(echoServer(), (e) => {
    e.payload = { v: 'forged' }
  })
  await assert.rejects(client.call('echo', { v: 'x' }), GlyphVerificationError)
})

test('without pins, a response with no receipt is still accepted', async () => {
  const client = clientFor(echoServer(), (e) => {
    delete e.receipt
  })
  assert.deepEqual((await client.call('echo', { v: 'x' })).payload, { v: 'x' })
})

test('verifyEnvelope binds the payload to the approved card and key', async () => {
  const client = clientFor(echoServer())
  const card = await client.getCard('echo')
  const envelope = await client.call('echo', { v: 'x' })
  assert.equal(verifyEnvelope(envelope, card), true)
  assert.equal(verifyEnvelope({ ...envelope, payload: { v: 'forged' } }, card), false)
  assert.equal(verifyEnvelope({ ...envelope, receipt: undefined } as SealedEnvelope, card), false)
  assert.equal(verifyEnvelope(envelope, card, { callId: 'another-call' }), false)
  // Same tool and content, signed by someone else's key.
  const impostor = await clientFor(echoServer()).call('echo', { v: 'x' })
  assert.equal(verifyEnvelope(impostor, card), false)
})

test('sanitizeToolSchema cleans annotations and nothing that affects validation', () => {
  const hidden = '\u{E0041}'
  const schema = {
    type: 'object',
    description: `d${hidden}`,
    properties: {
      description: { type: 'string', title: `t${hidden}`, enum: [`e${hidden}`] },
    },
    default: { description: `v${hidden}` },
  }
  assert.deepEqual(sanitizeToolSchema(schema), {
    type: 'object',
    description: 'd',
    properties: { description: { type: 'string', title: 't', enum: [`e${hidden}`] } },
    default: { description: `v${hidden}` },
  })
})
