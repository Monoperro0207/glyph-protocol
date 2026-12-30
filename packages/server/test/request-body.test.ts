/** Hostile request bodies, and what an internal failure tells the caller. */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { z } from 'zod'
import type { GlyphLogger } from '../src/index.js'
import { defineGlyph, GlyphServer, MemoryConfirmationStore } from '../src/index.js'

type ServerOptions = ConstructorParameters<typeof GlyphServer>[0]

const cost = {
  latency: 'fast' as const,
  sideEffects: false,
  reversible: true,
  riskTier: 'safe' as const,
  requiresConfirmation: false,
}

function setup(options: ServerOptions = {}, requiresConfirmation = false) {
  const ran = { count: 0 }
  const handler = async () => {
    ran.count++
    return { ok: true }
  }
  const output = z.object({ ok: z.boolean() })
  const server = new GlyphServer(options)
    .register(
      defineGlyph({
        name: 'echo',
        intent: 'Accepts any object',
        cost: { ...cost, requiresConfirmation },
        input: z.object({}),
        output,
        provider: 'test',
        handler,
      }),
    )
    .register(
      defineGlyph({
        name: 'anything',
        intent: 'Accepts any value',
        cost,
        input: z.unknown(),
        output,
        provider: 'test',
        handler,
      }),
    )
  const send = async (path: string, body: BodyInit, headers: Record<string, string> = {}) => {
    const res = await server.fetch(
      new Request(`http://glyph${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body,
        ...(body instanceof ReadableStream ? { duplex: 'half' } : {}),
      } as RequestInit),
    )
    return { status: res.status, body: (await res.json()) as any }
  }
  const post = (path: string, body: unknown) => send(path, JSON.stringify(body))
  return { ran, server, send, post }
}

const ROUTES = ['/handshake', '/glyphs/echo/prepare', '/glyphs/echo/call']

/** An endless body that counts how many bytes were taken from it. */
function endlessBody() {
  const taken = { bytes: 0, cancelled: false }
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      // Bounded so that a server that buffers everything fails, not hangs.
      if (taken.bytes >= 8 * 1024 * 1024) return controller.close()
      taken.bytes += 65_536
      controller.enqueue(new Uint8Array(65_536).fill(0x20))
    },
    cancel() {
      taken.cancelled = true
    },
  })
  return { stream, taken }
}

for (const route of ROUTES) {
  test(`${route}: a body without Content-Length is not read past the limit`, async () => {
    const { send } = setup({ maxBodyBytes: 100_000 })
    const { stream, taken } = endlessBody()
    const res = await send(route, stream)
    assert.equal(res.status, 413)
    assert.equal(res.body.error.code, 'PAYLOAD_TOO_LARGE')
    assert.ok(taken.bytes <= 4 * 65_536, `took ${taken.bytes} bytes for a limit of 100000`)
    assert.equal(taken.cancelled, true)
  })

  test(`${route}: a Content-Length smaller than the body does not lift the limit`, async () => {
    const { send } = setup({ maxBodyBytes: 100 })
    const res = await send(route, JSON.stringify({ pad: 'x'.repeat(1000) }), {
      'content-length': '10',
    })
    assert.equal(res.status, 413)
  })

  for (const body of ['null', '[]', '1', '"text"', 'true']) {
    test(`${route}: the JSON body ${body} is a 400, not a 500`, async () => {
      const res = await setup().send(route, body)
      assert.equal(res.status, 400)
      assert.equal(res.body.error.code, 'VALIDATION_FAILED')
    })
  }
}

test('a multi-byte character split between chunks is decoded', async () => {
  const bytes = new TextEncoder().encode(JSON.stringify({ input: {}, callId: 'ñ-😀' }))
  const { send } = setup()
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const byte of bytes) controller.enqueue(new Uint8Array([byte]))
      controller.close()
    },
  })
  const res = await send('/glyphs/echo/call', stream)
  assert.equal(res.body.receipt.clientCallId, 'ñ-😀')
})

test('a policy resolver can still read the request body', async () => {
  let seen: unknown
  const { post } = setup({
    policy: async (c) => {
      seen = await c.req.json()
      return undefined
    },
  })
  assert.equal((await post('/glyphs/echo/call', { input: {}, callId: 'x' })).status, 200)
  assert.deepEqual(seen, { input: {}, callId: 'x' })
})

for (const callId of [1, 0, false, null, {}, ['x'], 'x'.repeat(257)]) {
  test(`callId ${JSON.stringify(callId).slice(0, 12)} is rejected before the handler`, async () => {
    const { ran, post } = setup()
    const res = await post('/glyphs/echo/call', { input: {}, callId })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'VALIDATION_FAILED')
    assert.equal(ran.count, 0)
  })
}

const HIDDEN: Record<string, string> = {
  'line feed': '\n',
  'carriage return': '\r',
  tab: '\t',
  'line separator': '\u2028',
  'paragraph separator': '\u2029',
  NUL: '\u0000',
  escape: '\u001b',
  'C1 control': '\u0085',
  'zero-width space': '\u200b',
  'bidi override': '\u202e',
  'tag character': '\u{e0041}',
}
for (const [name, char] of Object.entries(HIDDEN)) {
  test(`a callId with a ${name} is rejected and not echoed`, async () => {
    const { ran, post } = setup()
    const res = await post('/glyphs/echo/call', { input: {}, callId: `req${char}forged` })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'VALIDATION_FAILED')
    assert.ok(!JSON.stringify(res.body).includes('forged'))
    assert.equal(ran.count, 0)
  })
}

// The last three are visible but change under NFKC, which sanitize() also reports.
for (const callId of ['pedido-ñ-日本-😀', 'order 7:a/b', 'e\u0301', 'ﬁn', '１２']) {
  test(`the visible callId ${callId} is accepted and signed as sent`, async () => {
    const res = await setup().post('/glyphs/echo/call', { input: {}, callId })
    assert.equal(res.status, 200)
    assert.equal(res.body.receipt.clientCallId, callId)
  })
}

test('a callId of 256 characters is accepted', async () => {
  const callId = 'x'.repeat(256)
  const res = await setup().post('/glyphs/echo/call', { input: {}, callId })
  assert.equal(res.body.receipt.clientCallId, callId)
})

test('a confirmationToken that is not a string never reaches the store', async () => {
  const tokens: unknown[] = []
  const confirmationStore = new MemoryConfirmationStore()
  confirmationStore.consume = async (token) => {
    tokens.push(token)
    return undefined
  }
  const { post } = setup({ confirmationStore }, true)
  for (const confirmationToken of [1, {}, ['x'], true]) {
    const res = await post('/glyphs/echo/call', { input: {}, confirmationToken })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'VALIDATION_FAILED')
  }
  assert.deepEqual(tokens, [])
})

for (const path of ['/glyphs/anything/prepare', '/glyphs/anything/call']) {
  test(`${path}: a missing input is a 400 even if the schema accepts undefined`, async () => {
    const { ran, post } = setup()
    const res = await post(path, {})
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'VALIDATION_FAILED')
    assert.equal(ran.count, 0)
  })
}

test('handshake: an unknown preferredCardDepth is rejected, a missing one is standard', async () => {
  const { post } = setup()
  for (const preferredCardDepth of ['huge', 1, { a: 1 }]) {
    const res = await post('/handshake', { protocolVersion: '1.0', preferredCardDepth })
    assert.equal(res.status, 400)
    assert.equal(res.body.error.code, 'VALIDATION_FAILED')
  }
  const ok = await post('/handshake', { protocolVersion: '1.0' })
  assert.equal(ok.body.cardDepth, 'standard')
})

const SECRET = 'connect ECONNREFUSED redis://:hunter2@10.0.0.5'

/** A logger that keeps everything it is given as text. */
function memoryLogger() {
  const lines: string[] = []
  const log = (...args: unknown[]) => void lines.push(args.map(String).join(' '))
  return { lines, logger: { info: log, warn: log, error: log } satisfies GlyphLogger }
}

const fail = async (): Promise<never> => {
  throw new Error(SECRET)
}

test('GET /keys: a registry failure is logged, not sent to the client', async () => {
  const { lines, logger } = memoryLogger()
  const { server } = setup({ logger, keyRegistry: { registry: fail, resolve: fail } })
  const res = await server.fetch(new Request('http://glyph/keys'))
  const text = await res.text()
  assert.equal(res.status, 500)
  assert.equal(JSON.parse(text).error.code, 'INTERNAL_ERROR')
  assert.ok(!text.includes('hunter2'), text)
  assert.ok(lines.some((l) => l.includes(SECRET)))
})

test('store failures are logged, not sent to the client', async () => {
  const { lines, logger } = memoryLogger()
  const { post } = setup({
    logger,
    dedupeByClientCallId: { store: { get: fail, put: fail } },
    confirmationStore: { put: fail, consume: fail, sweep: fail },
  })
  for (const path of ['/glyphs/echo/prepare', '/glyphs/echo/call']) {
    const res = await post(path, { input: {}, callId: 'x' })
    assert.equal(res.status, 500)
    assert.deepEqual(res.body, {
      error: { code: 'INTERNAL_ERROR', message: 'Internal server error' },
    })
  }
  assert.equal(lines.filter((l) => l.includes(SECRET)).length, 2)
})

test('a number that JSON cannot represent is refused, not hashed as null', async () => {
  const { ran, send } = setup()
  for (const path of ['/glyphs/anything/call', '/glyphs/anything/prepare']) {
    for (const value of ['1e999', '-1e999', '{"a":[1e999]}']) {
      const res = await send(path, `{"input":${value}}`)
      assert.equal(res.status, 400, `${path} ${value}`)
      assert.equal(res.body.error.code, 'VALIDATION_FAILED')
    }
  }
  assert.equal(ran.count, 0)
})

test('a body nested too deeply is refused instead of overflowing the stack', async () => {
  const { ran, send } = setup({ dedupeByClientCallId: {} })
  const nested = (levels: number) => '['.repeat(levels) + ']'.repeat(levels)
  const res = await send('/glyphs/echo/call', `{"input":{"junk":${nested(200_000)}},"callId":"d"}`)
  assert.equal(res.status, 400)
  assert.equal(res.body.error.code, 'VALIDATION_FAILED')
  assert.equal(ran.count, 0)
  assert.equal((await send('/glyphs/echo/call', `{"input":{"junk":${nested(100)}}}`)).status, 200)
})

test('a callId with a lone surrogate is refused, a paired one is not', async () => {
  const { send } = setup()
  assert.equal((await send('/glyphs/echo/call', '{"input":{},"callId":"a\\ud800b"}')).status, 400)
  assert.equal(
    (await send('/glyphs/echo/call', '{"input":{},"callId":"a\\ud83d\\ude00b"}')).status,
    200,
  )
})

test('the error for a value with many problems stays small', async () => {
  const server = new GlyphServer().register(
    defineGlyph({
      name: 'list',
      intent: 'Takes a list',
      cost: {
        latency: 'fast',
        sideEffects: false,
        reversible: true,
        riskTier: 'safe',
        requiresConfirmation: false,
      },
      input: z.array(z.string()),
      output: z.any(),
      provider: 'test',
      handler: async () => null,
    }),
  )
  for (const route of ['call', 'prepare']) {
    const res = await server.fetch(
      new Request(`http://glyph/glyphs/list/${route}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ input: Array(20_000).fill(1) }),
      }),
    )
    const text = await res.text()
    assert.equal(res.status, 400)
    assert.ok(text.length < 20_000, `${text.length} characters`)
    assert.match(text, /20000/)
  }
})
