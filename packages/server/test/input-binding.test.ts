/**
 * Confirmations and recorded responses are bound to the input as it was sent.
 * The parsed input alone is not enough: a `Date`, `Set` or `Map` has no
 * enumerable keys, so canonicalHash() sees every one of them as `{}`.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { z } from 'zod'
import { defineGlyph, GlyphServer } from '../src/index.js'

function setup(input: z.ZodType<any>, requiresConfirmation: boolean) {
  const seen: any[] = []
  const errors: unknown[][] = []
  const server = new GlyphServer({
    dedupeByClientCallId: {},
    logger: { info() {}, warn() {}, error: (...args) => void errors.push(args) },
  })
  const card = defineGlyph({
    name: 'pay',
    intent: 'Schedules a payment',
    cost: {
      latency: 'fast',
      sideEffects: true,
      reversible: false,
      riskTier: 'danger',
      requiresConfirmation,
    },
    // The advertised schema does not matter here, only how input is parsed.
    input: z.any(),
    output: z.object({ run: z.number() }),
    provider: 'test',
    handler: async (value) => ({ run: seen.push(value) }),
  })
  server.register({ ...card, inputSchema: input })
  const post = async (path: string, body: unknown) => {
    const res = await server.fetch(
      new Request(`http://glyph/glyphs/pay/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
      }),
    )
    return { status: res.status, body: (await res.json()) as any }
  }
  const confirm = async (prepared: unknown, called: unknown) => {
    const { confirmationToken } = (await post('prepare', { input: prepared })).body
    return post('call', { input: called, confirmationToken })
  }
  return { seen, errors, post, confirm }
}

const CASES: Array<{ name: string; schema: z.ZodType<any>; a: unknown; b: unknown }> = [
  {
    name: 'a coerced date',
    schema: z.object({ when: z.coerce.date() }),
    a: { when: '2020-01-01' },
    b: { when: '2030-12-31' },
  },
  {
    name: 'an array turned into a Set',
    schema: z.object({ to: z.array(z.string()).transform((v) => new Set(v)) }),
    a: { to: ['alice'] },
    b: { to: ['mallory'] },
  },
  {
    name: 'an object turned into a Map',
    schema: z.object({
      amounts: z.record(z.string(), z.number()).transform((v) => new Map(Object.entries(v))),
    }),
    a: { amounts: { alice: 1 } },
    b: { amounts: { alice: 1000 } },
  },
]

for (const { name, schema, a, b } of CASES) {
  test(`confirmation: ${name} cannot be swapped after it was prepared`, async () => {
    const { seen, confirm } = setup(schema, true)
    const swapped = await confirm(a, b)
    assert.equal(swapped.status, 403)
    assert.equal(swapped.body.error.code, 'INVALID_CONFIRMATION')
    assert.equal(seen.length, 0)
    assert.equal((await confirm(a, a)).status, 200)
  })

  test(`dedupe: ${name} makes a different request, the same one still replays`, async () => {
    const { seen, post } = setup(schema, false)
    const first = await post('call', { input: a, callId: 'req-1' })
    const other = await post('call', { input: b, callId: 'req-1' })
    const retry = await post('call', { input: a, callId: 'req-1' })
    assert.equal(other.body.payload.run, 2)
    assert.deepEqual(retry.body, first.body)
    assert.equal(seen.length, 2)
  })
}

const withDefault = z.object({ amount: z.number(), currency: z.string().default('EUR') })

test('confirmation: a field left to its default in both requests confirms', async () => {
  const { seen, confirm } = setup(withDefault, true)
  assert.equal((await confirm({ amount: 1 }, { amount: 1 })).status, 200)
  assert.deepEqual(seen, [{ amount: 1, currency: 'EUR' }])
})

test('confirmation: key order does not matter, writing out a default does', async () => {
  const { confirm } = setup(withDefault, true)
  const usd = { amount: 1, currency: 'USD' }
  assert.equal((await confirm(usd, { currency: 'USD', amount: 1 })).status, 200)
  const filled = await confirm({ amount: 1 }, { amount: 1, currency: 'EUR' })
  assert.equal(filled.body.error.code, 'INVALID_CONFIRMATION')
})

test('confirmation: a whole input left to its default confirms', async () => {
  const { confirm } = setup(z.object({ amount: z.number() }).default({ amount: 1 }), true)
  assert.equal((await confirm(undefined, undefined)).status, 200)
})

test('an input with no canonical form fails before the tool runs', async () => {
  const schema = z.object({ amount: z.coerce.bigint() })
  const input = { amount: '1' }
  for (const body of [{ input }, { input, callId: 'req-1' }]) {
    const { seen, errors, post } = setup(schema, false)
    const res = await post('call', body)
    assert.equal(res.status, 500)
    assert.equal(res.body.error.message, 'Internal server error')
    assert.equal(seen.length, 0, 'the tool ran for a call that was reported as failed')
    assert.match(String(errors[0]?.[1]), /BigInt/)
  }
  const { post } = setup(schema, true)
  assert.equal((await post('prepare', { input })).status, 500)
})
