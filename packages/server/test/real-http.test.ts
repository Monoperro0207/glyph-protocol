/** Behavior that depends on the real Node HTTP adapter, not on app.fetch(). */

import assert from 'node:assert/strict'
import { request } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { serve } from '@hono/node-server'
import { getConnInfo } from '@hono/node-server/conninfo'
import { z } from 'zod'
import { defineGlyph, GlyphServer, MemoryRateLimitStore } from '../src/index.js'

type ServerOptions = ConstructorParameters<typeof GlyphServer>[0]

/** Listens on a free local port. `handler` lets a test hold a call open. */
async function listen(options: ServerOptions = {}, handler = async () => {}) {
  const ran = { started: 0, finished: 0 }
  const server = new GlyphServer({ maxBodyBytes: 100_000, ...options }).register(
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
      handler: async () => {
        ran.started++
        await handler()
        ran.finished++
        return { ok: true }
      },
    }),
  )
  const http = serve({ fetch: server.fetch, port: 0, hostname: '127.0.0.1' })
  await new Promise((resolve) => http.once('listening', resolve))
  const { port } = http.address() as AddressInfo

  /** Opens a POST /call; Node sends it chunked unless `headers` has a length. */
  const open = (headers: Record<string, string | number> = {}) =>
    request({
      port,
      host: '127.0.0.1',
      method: 'POST',
      path: '/glyphs/echo/call',
      headers: { 'content-type': 'application/json', ...headers },
    })
  const send = (chunks: string[], headers?: Record<string, string | number>) =>
    new Promise<{ status?: number; body: any }>((resolve, reject) => {
      const req = open(headers)
      req.on('error', reject)
      req.on('response', async (res) => {
        let text = ''
        for await (const chunk of res) text += chunk
        resolve({ status: res.statusCode, body: JSON.parse(text) })
      })
      for (const chunk of chunks) req.write(chunk)
      req.end()
    })
  const close = () =>
    new Promise<void>((resolve) => {
      http.close(() => resolve())
      if ('closeAllConnections' in http) http.closeAllConnections()
    })
  return { ran, open, send, close }
}

const BODY = '{"input":{},"callId":"x"}'
const FRAMINGS: Array<[string, string[], Record<string, string | number>]> = [
  ['chunked', [BODY.slice(0, 9), BODY.slice(9)], {}],
  ['with Content-Length', [BODY], { 'content-length': BODY.length }],
]

/** Resolves once `done()` is true; fails instead of hanging. */
async function until(done: () => boolean, what: string) {
  for (let i = 0; i < 400 && !done(); i++) await new Promise((r) => setTimeout(r, 5))
  assert.ok(done(), `timed out waiting for ${what}`)
}

for (const [framing, chunks, headers] of FRAMINGS) {
  test(`${framing}: the call runs, limiter and policy see the remote IP, policy reads the body`, async () => {
    const keys: string[] = []
    const limiter = new MemoryRateLimitStore()
    let seen: unknown
    const { send, close } = await listen({
      rateLimit: { windowMs: 60_000, max: 10 },
      rateLimitStore: {
        hit: (key, windowMs, now) => {
          keys.push(key)
          return limiter.hit(key, windowMs, now)
        },
      },
      policy: async (c) => {
        seen = { ip: getConnInfo(c).remote.address, body: await c.req.json() }
        return undefined
      },
    })
    try {
      const res = await send(chunks, headers)
      assert.equal(res.status, 200)
      assert.equal(res.body.receipt.clientCallId, 'x')
      assert.deepEqual(keys, ['ip:127.0.0.1'])
      assert.deepEqual(seen, { ip: '127.0.0.1', body: JSON.parse(BODY) })
    } finally {
      await close()
    }
  })

  test(`${framing}: a disconnect during the call reaches the request signal, not the tool`, async () => {
    let signal: AbortSignal | undefined
    let release = () => {}
    const held = new Promise<void>((resolve) => {
      release = resolve
    })
    const { ran, open, send, close } = await listen(
      {
        policy: (c) => {
          signal ??= c.req.raw.signal
          return undefined
        },
      },
      () => held,
    )
    try {
      const req = open(headers)
      req.on('error', () => {})
      for (const chunk of chunks) req.write(chunk)
      req.end()
      await until(() => ran.started === 1, 'the tool to start')
      req.destroy()
      await until(() => signal?.aborted === true, 'the request signal to abort')
      release()
      await until(() => ran.finished === 1, 'the tool to finish')
      assert.equal((await send(chunks, headers)).status, 200, 'the server still answers')
    } finally {
      release()
      await close()
    }
  })

  test(`${framing}: a disconnect in the middle of the body runs nothing`, async () => {
    const { ran, open, send, close } = await listen()
    try {
      const req = open(headers)
      req.on('error', () => {})
      await new Promise((resolve) => req.write(BODY.slice(0, 9), resolve))
      await new Promise((r) => setTimeout(r, 30))
      req.destroy()
      await new Promise((r) => setTimeout(r, 30))
      assert.equal((await send(chunks, headers)).status, 200, 'the server still answers')
      assert.equal(ran.started, 1)
    } finally {
      await close()
    }
  })
}

test('chunked: an upload is cut at the limit while the client is still sending', async () => {
  const { ran, open, send, close } = await listen()
  try {
    const req = open()
    req.on('error', () => {})
    // Never ends the request: only a server that stops reading can answer.
    const status = await new Promise((resolve) => {
      req.on('response', (res) => {
        res.resume()
        resolve(res.statusCode)
      })
      for (let i = 0; i < 5; i++) req.write(' '.repeat(40_000))
    })
    assert.equal(status, 413)
    req.destroy()
    assert.equal(ran.started, 0)
    assert.equal((await send([BODY])).status, 200, 'the server still answers')
  } finally {
    await close()
  }
})
