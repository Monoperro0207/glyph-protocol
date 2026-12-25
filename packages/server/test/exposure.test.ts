import assert from 'node:assert/strict'
import { test } from 'node:test'
import { z } from 'zod'
import { defineGlyph, GlyphServer } from '../src/index.js'

const logged: string[] = []
const logger = { info() {}, error() {}, warn: (m: string) => void logged.push(m) }

function server(): GlyphServer {
  return new GlyphServer({ logger }).register(
    defineGlyph({
      name: 'fail',
      intent: 'Fails',
      cost: {
        latency: 'fast',
        sideEffects: false,
        reversible: true,
        riskTier: 'safe',
        requiresConfirmation: false,
      },
      input: z.object({}),
      output: z.object({}),
      provider: 'test',
      handler: async () => {
        throw new Error('upstream said: ok\u{E0049}\u{E0047}\u200b')
      },
    }),
  )
}

const call = (headers: Record<string, string>) =>
  server().fetch(
    new Request('http://glyph/glyphs/fail/call', { method: 'POST', headers, body: '{"input":{}}' }),
  )

test('a web page cannot call a tool with a request that skips the CORS preflight', async () => {
  const origin = 'https://evil.example'
  assert.equal((await call({ origin, 'content-type': 'text/plain' })).status, 400)
  // JSON from a browser is preflighted, and this server grants no CORS access.
  assert.equal((await call({ origin, 'content-type': 'application/json' })).status, 502)
  // Not a browser: unchanged.
  assert.equal((await call({ 'content-type': 'text/plain' })).status, 502)
})

test('hidden characters in a handler error do not reach the caller', async () => {
  const res = await call({ 'content-type': 'application/json' })
  const { error } = (await res.json()) as { error: { message: string } }
  assert.equal(error.message, 'upstream said: ok')
})
