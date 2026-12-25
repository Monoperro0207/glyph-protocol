import assert from 'node:assert/strict'
import { test } from 'node:test'
import { GlyphClient } from '@glyphp/client'
import { z } from 'zod'
import { defineGlyph, GlyphServer } from '../../../server/src/index.js'
import { glyphsAsOpenAiAgentTools } from '../src/index.js'

// The other tests use a hand-written client. This one uses the real client and
// server, so the confirmation hook depends on the errors they really produce.
test('onConfirmation decides whether a gated tool runs', async () => {
  let runs = 0
  const server = new GlyphServer().register(
    defineGlyph({
      name: 'pay',
      intent: 'Pays\u{E0041}',
      cost: {
        latency: 'fast',
        sideEffects: true,
        reversible: false,
        riskTier: 'danger',
        requiresConfirmation: true,
      },
      input: z.object({ v: z.string() }),
      output: z.object({ v: z.string() }),
      provider: 'test',
      handler: async (input) => {
        runs++
        return input
      },
    }),
  )
  const client = new GlyphClient({
    baseUrl: 'http://glyph',
    fetch: (async (request: Request) => server.fetch(request)) as typeof fetch,
  })

  let answer = false
  const tools = await glyphsAsOpenAiAgentTools(client, { onConfirmation: async () => answer })
  const tool = tools[0]!
  assert.equal(tool.description, 'Pays')

  await assert.rejects(async () => tool.execute({ v: 'x' }), /CONFIRMATION_REQUIRED/)
  assert.equal(runs, 0)
  answer = true
  assert.deepEqual(await tool.execute({ v: 'x' }), { v: 'x' })
  assert.equal(runs, 1)
})
