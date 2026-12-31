/**
 * Identical calls that arrive together must behave like a call and its retry.
 * Handlers are held open by the test, so no result depends on timing.
 */

import assert from 'node:assert/strict'
import { test } from 'node:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { z } from 'zod'
import { defineGlyph, GlyphServer } from '../src/index.js'
import { KeyedLock } from '../src/keyed-lock.js'

function deferred() {
  let resolve!: () => void
  let reject!: (err: Error) => void
  const promise = new Promise<void>((res, rej) => {
    resolve = res
    reject = rej
  })
  return { promise, resolve, reject }
}

/** Deferreds by position, created by whichever side asks first. */
function series() {
  const all: ReturnType<typeof deferred>[] = []
  return (i: number) => {
    all[i] ??= deferred()
    return all[i]
  }
}

/** A server whose handler runs stay open until the test settles their gate. */
function setup(requiresConfirmation = false) {
  const ran = { count: 0 }
  const started = series()
  const gate = series()
  const arrival = series()
  let arrivals = 0

  const server = new GlyphServer({
    dedupeByClientCallId: {},
    policy: (c) => {
      if (c.req.path.endsWith('/call')) arrival(arrivals++).resolve()
      return { scopes: [], id: 'u1' }
    },
  }).register(
    defineGlyph({
      name: 'transfer',
      intent: 'Moves money once per request',
      cost: {
        latency: 'fast',
        sideEffects: true,
        reversible: false,
        riskTier: 'safe',
        requiresConfirmation,
      },
      input: z.object({ amount: z.number() }),
      output: z.object({ run: z.number() }),
      provider: 'test',
      handler: async () => {
        const run = ran.count++
        started(run).resolve()
        await gate(run).promise
        return { run }
      },
    }),
  )

  const post = async (action: 'call' | 'prepare', body: Record<string, unknown> = {}) => {
    const res = await server.fetch(
      new Request(`http://glyph/glyphs/transfer/${action}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ input: { amount: 5 }, ...body }),
      }),
    )
    return { status: res.status, body: (await res.json()) as any }
  }

  /** Resolves once `n` calls have gone as far as they can without the handler finishing. */
  const arrived = async (n: number) => {
    await arrival(n - 1).promise
    await nextTurn()
  }

  return { ran, started, gate, arrived, post }
}

test('two simultaneous identical calls run the handler once', async () => {
  const { ran, started, gate, arrived, post } = setup()
  const calls = [post('call', { callId: 'req-1' }), post('call', { callId: 'req-1' })]
  await arrived(2)
  await started(0).promise
  assert.equal(ran.count, 1, 'the duplicate waits instead of running')

  gate(0).resolve()
  const [a, b] = await Promise.all(calls)
  assert.equal(a?.status, 200)
  assert.equal(b?.status, 200)
  assert.equal(b?.body.receipt.callId, a?.body.receipt.callId)
  assert.equal(ran.count, 1)
})

test('when the first call fails, the simultaneous duplicate runs the handler itself', async () => {
  const { ran, started, gate, arrived, post } = setup()
  const calls = [post('call', { callId: 'req-1' }), post('call', { callId: 'req-1' })]
  await arrived(2)
  await started(0).promise
  assert.equal(ran.count, 1, 'the duplicate waits instead of running')

  gate(0).reject(new Error('bank unreachable'))
  await started(1).promise
  gate(1).resolve()
  const results = await Promise.all(calls)
  assert.deepEqual(results.map((r) => r.status).sort(), [200, 502])
  assert.equal(results.find((r) => r.status === 200)?.body.payload.run, 1)
  assert.equal(ran.count, 2)
})

test('a different callId does not wait', async () => {
  const { ran, started, gate, arrived, post } = setup()
  const first = post('call', { callId: 'req-1' })
  await started(0).promise
  const second = post('call', { callId: 'req-2' })
  await arrived(2)
  assert.equal(ran.count, 2, 'the second call runs while the first is still running')

  gate(1).resolve()
  assert.equal((await second).status, 200)
  gate(0).resolve()
  assert.equal((await first).status, 200)
})

test('two simultaneous confirmed calls with one token run once and both succeed', async () => {
  const { ran, started, gate, arrived, post } = setup(true)
  const { confirmationToken } = (await post('prepare')).body
  const body = { callId: 'req-1', confirmationToken }
  const calls = [post('call', body), post('call', body)]
  await arrived(2)
  await started(0).promise

  gate(0).resolve()
  const [a, b] = await Promise.all(calls)
  assert.equal(a?.status, 200)
  assert.equal(b?.status, 200)
  assert.deepEqual(b?.body, a?.body)
  assert.equal(ran.count, 1)
})

test('a call rejected at the confirmation gate releases the key', async () => {
  const { ran, gate, post } = setup(true)
  gate(0).resolve()
  const missing = await post('call', { callId: 'req-1' })
  assert.equal(missing.body.error.code, 'CONFIRMATION_REQUIRED')
  const unknown = await post('call', { callId: 'req-1', confirmationToken: 'nope' })
  assert.equal(unknown.body.error.code, 'INVALID_CONFIRMATION')

  const { confirmationToken } = (await post('prepare')).body
  const valid = await post('call', { callId: 'req-1', confirmationToken })
  assert.equal(valid.status, 200)
  assert.equal(ran.count, 1)
})

test('KeyedLock runs one key in order, releases after a throw and keeps no keys', async () => {
  const lock = new KeyedLock()
  const log: string[] = []
  const gate = series()
  const task = (name: string, i: number) => async () => {
    log.push(`start ${name}`)
    await gate(i).promise
    log.push(`end ${name}`)
    return name
  }

  const a = lock.run('k', task('a', 0))
  const b = lock.run('k', task('b', 1))
  const c = lock.run('k', task('c', 2))
  const other = lock.run('other', task('other', 3))
  await nextTurn()
  assert.deepEqual(log, ['start a', 'start other'])
  assert.equal(lock.size, 2)

  gate(3).resolve()
  assert.equal(await other, 'other')
  assert.equal(lock.size, 1)

  const failed = assert.rejects(a, /boom/)
  gate(0).reject(new Error('boom'))
  await failed
  gate(2).resolve()
  gate(1).resolve()
  assert.deepEqual(await Promise.all([b, c]), ['b', 'c'])
  assert.deepEqual(log.slice(3), ['start b', 'end b', 'start c', 'end c'])
  assert.equal(lock.size, 0)
})
