/** Alone in its file: any other use of the Node adapter replaces the globals of the process. */

import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { getRequestListener } from '@hono/node-server'
import { z } from 'zod'
import { defineGlyph, GlyphServer } from '../src/index.js'

test('requests work on a host that keeps the native Request and Response', async () => {
  const server = new GlyphServer().register(
    defineGlyph({
      name: 'echo',
      intent: 'Accepts any object',
      cost: {
        latency: 'fast',
        sideEffects: false,
        reversible: true,
        riskTier: 'safe',
        requiresConfirmation: false,
      },
      input: z.object({}),
      output: z.object({ ok: z.boolean() }),
      provider: 'test',
      handler: async () => ({ ok: true }),
    }),
  )
  const http = createServer(getRequestListener(server.fetch, { overrideGlobalObjects: false }))
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  try {
    const { port } = http.address() as AddressInfo
    const res = await fetch(`http://127.0.0.1:${port}/glyphs/echo/call`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: '{"input":{},"callId":"x"}',
    })
    assert.equal(res.status, 200, await res.text())
  } finally {
    http.close()
    http.closeAllConnections()
  }
})
