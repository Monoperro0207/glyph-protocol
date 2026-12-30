/**
 * What one caller leaves on the server (recorded responses, confirmation
 * tokens) must not be usable by another caller.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { z } from 'zod'
import type { DedupeStore, PolicyResolver, RateLimitStore } from '../src/index.js'
import {
  defineGlyph,
  GlyphServer,
  MemoryConfirmationStore,
  MemoryDedupeStore,
  MemoryRateLimitStore,
} from '../src/index.js'

type ServerOptions = ConstructorParameters<typeof GlyphServer>[0]

/** Tools that answer with the tenant they ran for and how often they ran. */
function setup(options: ServerOptions = {}, names = ['balance'], requiresConfirmation = false) {
  const ran = { count: 0 }
  const server = new GlyphServer({ dedupeByClientCallId: {}, ...options })
  for (const name of names) {
    server.register(
      defineGlyph({
        name,
        intent: 'Reads the balance of the calling tenant',
        cost: {
          latency: 'fast',
          sideEffects: false,
          reversible: true,
          riskTier: 'safe',
          requiresConfirmation,
        },
        input: z.object({ account: z.string() }),
        output: z.object({ tool: z.string(), tenant: z.string().nullable(), run: z.number() }),
        provider: 'test',
        handler: async (_input, ctx) => ({
          tool: name,
          tenant: ctx?.tenant ?? null,
          run: ++ran.count,
        }),
      }),
    )
  }
  const post = async (
    path: string,
    body: Record<string, unknown>,
    headers: Record<string, string> = {},
  ) => {
    const res = await server.fetch(
      new Request(`http://glyph/glyphs/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: JSON.stringify({ input: { account: 'main' }, ...body }),
      }),
    )
    return { status: res.status, body: (await res.json()) as any }
  }
  return { ran, post }
}

const bearer = (token: string) => ({ Authorization: `Bearer ${token}` })

/** `x-caller: <tenant>/<id>`, either part may be empty. */
const byHeader: PolicyResolver = (c) => {
  const header = c.req.header('x-caller')
  if (header === undefined) return undefined
  const [tenant, id] = header.split('/')
  return { scopes: [], tenant: tenant || undefined, id: id || undefined }
}

test('ctx.tenant carries the tenant the policy resolved', async () => {
  const { post } = setup({ policy: byHeader })
  const res = await post('balance/call', {}, { 'x-caller': 'acme/u1' })
  assert.equal(res.body.payload.tenant, 'acme')
})

test('ctx.tenant is undefined without a policy or without a tenant', async () => {
  assert.equal((await setup().post('balance/call', {})).body.payload.tenant, null)
  const { post } = setup({ policy: byHeader })
  assert.equal((await post('balance/call', {}, { 'x-caller': '/u1' })).body.payload.tenant, null)
})

test('dedupe: another tenant with the same callId and input gets its own result', async () => {
  const { ran, post } = setup({ policy: byHeader })
  const a = await post('balance/call', { callId: 'req-1' }, { 'x-caller': 'acme/u1' })
  const b = await post('balance/call', { callId: 'req-1' }, { 'x-caller': 'globex/u1' })
  assert.equal(a.body.payload.tenant, 'acme')
  assert.equal(b.body.payload.tenant, 'globex')
  assert.notEqual(b.body.callId, a.body.callId)
  assert.equal(ran.count, 2)
})

test('dedupe: another subject of the same tenant gets its own result', async () => {
  const { ran, post } = setup({ policy: byHeader })
  await post('balance/call', { callId: 'req-1' }, { 'x-caller': 'acme/u1' })
  await post('balance/call', { callId: 'req-1' }, { 'x-caller': 'acme/u2' })
  assert.equal(ran.count, 2)
})

test('dedupe: another bearer token gets its own result when there is no policy', async () => {
  const { ran, post } = setup({ auth: { tokens: ['token-a', 'token-b'] } })
  const a = await post('balance/call', { callId: 'req-1' }, bearer('token-a'))
  const b = await post('balance/call', { callId: 'req-1' }, bearer('token-b'))
  const retry = await post('balance/call', { callId: 'req-1' }, bearer('token-a'))
  assert.notEqual(b.body.callId, a.body.callId)
  assert.deepEqual(retry.body, a.body)
  assert.equal(ran.count, 2)
})

test('dedupe: a principal without id is told apart by its bearer token', async () => {
  const policy: PolicyResolver = () => ({ scopes: [], tenant: 'acme' })
  const { ran, post } = setup({ policy, auth: { tokens: ['token-a', 'token-b'] } })
  await post('balance/call', { callId: 'req-1' }, bearer('token-a'))
  await post('balance/call', { callId: 'req-1' }, bearer('token-b'))
  assert.equal(ran.count, 2)
})

test('dedupe: a retry of the same subject replays even if its token was refreshed', async () => {
  const policy: PolicyResolver = () => ({ scopes: [], tenant: 'acme', id: 'u1' })
  const { ran, post } = setup({ policy })
  const first = await post('balance/call', { callId: 'req-1' }, bearer('old'))
  const retry = await post('balance/call', { callId: 'req-1' }, bearer('refreshed'))
  assert.deepEqual(retry.body, first.body)
  assert.equal(ran.count, 1)
})

test('dedupe: names and callIds that contain ":" do not collide', async () => {
  const { post } = setup({}, ['a', 'a:b'])
  const first = await post('a:b/call', { callId: 'c' })
  const second = await post('a/call', { callId: 'b:c' })
  assert.equal(first.body.payload.tool, 'a:b')
  assert.equal(second.body.payload.tool, 'a')
})

test('store keys never contain the bearer token', async () => {
  const keys: string[] = []
  const dedupe = new MemoryDedupeStore()
  const store: DedupeStore = {
    get: (key) => {
      keys.push(key)
      return dedupe.get(key)
    },
    put: (key, json, ttlMs) => {
      keys.push(key)
      return dedupe.put(key, json, ttlMs)
    },
  }
  const limiter = new MemoryRateLimitStore()
  const rateLimitStore: RateLimitStore = {
    hit: (key, windowMs, now) => {
      keys.push(key)
      return limiter.hit(key, windowMs, now)
    },
  }
  const { post } = setup({
    auth: { tokens: ['s3cret-token'] },
    dedupeByClientCallId: { store },
    rateLimit: { windowMs: 60_000, max: 10 },
    rateLimitStore,
  })
  await post('balance/call', { callId: 'req-1' }, bearer('s3cret-token'))
  assert.equal(keys.length, 3)
  for (const key of keys) assert.ok(!key.includes('s3cret-token'), key)
})

test('confirmation: a token issued to one caller is refused to another', async () => {
  const { ran, post } = setup({ policy: byHeader }, ['balance'], true)
  const prepare = async () =>
    (await post('balance/prepare', {}, { 'x-caller': 'acme/u1' })).body.confirmationToken

  const stolen = await post(
    'balance/call',
    { confirmationToken: await prepare() },
    { 'x-caller': 'globex/u9' },
  )
  assert.equal(stolen.status, 403)
  assert.equal(stolen.body.error.code, 'INVALID_CONFIRMATION')
  assert.equal(ran.count, 0)

  const own = await post(
    'balance/call',
    { confirmationToken: await prepare() },
    { 'x-caller': 'acme/u1' },
  )
  assert.equal(own.status, 200)
})

test('confirmation: the caller binding survives a store that keeps only the documented fields', async () => {
  const memory = new MemoryConfirmationStore()
  const confirmationStore = {
    put: (token: string, e: { glyphName: string; inputHash: string; expiresAt: number }) =>
      memory.put(token, {
        glyphName: e.glyphName,
        inputHash: e.inputHash,
        expiresAt: e.expiresAt,
      }),
    consume: (token: string) => memory.consume(token),
    sweep: (now: number) => memory.sweep(now),
  }
  const { post } = setup(
    { confirmationStore, auth: { tokens: ['token-a', 'token-b'] } },
    ['balance'],
    true,
  )
  const ticket = async () =>
    (await post('balance/prepare', {}, bearer('token-a'))).body.confirmationToken
  const other = await post('balance/call', { confirmationToken: await ticket() }, bearer('token-b'))
  assert.equal(other.body.error.code, 'INVALID_CONFIRMATION')
  const own = await post('balance/call', { confirmationToken: await ticket() }, bearer('token-a'))
  assert.equal(own.status, 200)
})

test('dedupe: a tenant alone does not tell its users apart', async () => {
  const { ran, post } = setup({ policy: () => ({ scopes: [], tenant: 'acme' }) })
  await post('balance/call', { callId: 'req-1' }, { 'x-api-key': 'alice' })
  await post('balance/call', { callId: 'req-1' }, { 'x-api-key': 'bob' })
  assert.equal(ran.count, 2)
})

test('dedupe: a server that cannot tell callers apart says so at startup', () => {
  const said = (options: object) => {
    const warnings: string[] = []
    const logger = { info() {}, error() {}, warn: (m: unknown) => void warnings.push(String(m)) }
    new GlyphServer({ dedupeByClientCallId: {}, logger, ...options })
    return warnings.some((w) => /dedupeByClientCallId/.test(w))
  }
  assert.equal(said({}), true)
  assert.equal(said({ auth: { tokens: ['t'] } }), false)
  assert.equal(said({ policy: byHeader }), false)
  assert.equal(said({ dedupeByClientCallId: undefined }), false)
})

test('dedupe: callers the policy does not identify never share a recorded response', async () => {
  const warnings: unknown[] = []
  const logger = { info() {}, error() {}, warn: (...args: unknown[]) => void warnings.push(args) }
  // An API-key policy that forgets to return an id: every caller looks the same.
  const { ran, post } = setup({ policy: () => ({ scopes: [] }), logger })
  await post('balance/call', { callId: 'req-1' }, { 'x-api-key': 'alice' })
  await post('balance/call', { callId: 'req-1' }, { 'x-api-key': 'bob' })
  assert.equal(ran.count, 2)
  assert.equal(warnings.filter((w) => /dedupeByClientCallId/.test(String(w))).length, 1)
})
