/**
 * Servers that look right but are not: each check must see through one lie.
 * A real GlyphServer runs behind a `fetch` that tampers with one thing.
 */
import assert from 'node:assert/strict'
import { describe, test } from 'node:test'
import {
  buildKeyEntry,
  buildKeyRegistry,
  canonicalHash,
  generateKeyPair,
  StaticKeyRegistry,
  sanitize,
  signReceipt,
} from '@glyphp/core'
import {
  type ConfirmationStore,
  defineGlyph,
  GlyphServer,
  type PendingConfirmation,
} from '@glyphp/server'
import type { KeyEntry, UpdateManifest } from '@glyphp/types'
import { z } from 'zod'
import {
  type ConformanceOptions,
  type FetchLike,
  FIXTURE_NAMES,
  registerFixtures,
  runConformance,
} from '../src/index.js'

const TOKEN = 'conformance-test-token'
const ECHO = FIXTURE_NAMES.echo

type KeyPair = ReturnType<typeof generateKeyPair>

function server(options: ConstructorParameters<typeof GlyphServer>[0] = {}): GlyphServer {
  return registerFixtures(new GlyphServer({ callTimeoutMs: 200, ...options }))
}

async function checkOf(fetch: FetchLike, name: string, options: ConformanceOptions = {}) {
  const report = await runConformance('http://glyph', {
    fetch,
    fixtures: FIXTURE_NAMES,
    levels: ['discovery', 'execution', 'security', 'governance'],
    ...options,
  })
  const found = report.checks.find((c) => c.name === name)
  assert.ok(found, `check ${name} missing`)
  return found
}

/** Lets `edit` change every successful envelope before the suite sees it. */
function rewriteCalls(
  target: GlyphServer,
  edit: (envelope: any, sent: { input: any; callId?: string }) => void,
): FetchLike {
  return async (req) => {
    if (!new URL(req.url).pathname.endsWith('/call')) return target.fetch(req)
    const sent = await req.clone().text()
    const res = await target.fetch(req)
    if (res.status !== 200) return res
    const envelope = await res.json()
    edit(envelope, JSON.parse(sent))
    return Response.json(envelope)
  }
}

/** Replaces receipt fields and signs again, so only the binding is wrong. */
function resign(envelope: any, keys: KeyPair, changes: Record<string, unknown> = {}) {
  const { signature: _, ...receipt } = { ...envelope.receipt, ...changes }
  envelope.receipt = { ...receipt, signature: signReceipt(receipt, keys.privateKey) }
}

// ── sanitization ──

describe('execution.call.sanitization', () => {
  const NAME = 'execution.call.sanitization'

  /** A server that delivers `payload` and `inspection`, with a matching receipt. */
  function delivering(payload: (raw: string) => string, inspection?: (real: any) => unknown) {
    const keys = generateKeyPair()
    return rewriteCalls(server({ keyPair: keys }), (envelope, sent) => {
      envelope.payload = { value: payload(sent.input.value) }
      if (inspection) envelope.inspection = inspection(envelope.inspection)
      resign(envelope, keys, {
        outputHash: canonicalHash(envelope.payload),
        inspectionHash: canonicalHash(envelope.inspection),
      })
    })
  }

  test('a server that sanitizes and reports passes', async () => {
    const result = await checkOf(server().fetch, NAME)

    assert.equal(result.status, 'passed', result.detail)
    assert.match(result.detail, /reported/)
  })

  test('hostile text returned with modified: false fails', async () => {
    const fetch = delivering(
      (raw) => raw,
      () => ({ modified: false, findings: [] }),
    )

    assert.equal((await checkOf(fetch, NAME)).status, 'failed')
    // Signed and bound correctly: only the sanitization is wrong.
    assert.equal((await checkOf(fetch, 'execution.call.receipt')).status, 'passed')
  })

  test('hostile text returned under a report that claims removal fails', async () => {
    const result = await checkOf(
      delivering((raw) => raw),
      NAME,
    )

    assert.equal(result.status, 'failed', result.detail)
  })

  test('removing only some of the hostile characters fails', async () => {
    const result = await checkOf(
      delivering((raw) => raw.replace('\u200B', '')),
      NAME,
    )

    assert.equal(result.status, 'failed', result.detail)
  })

  test('removing everything but reporting only part of it fails', async () => {
    const fetch = delivering(
      (raw) => sanitize(raw).value as string,
      (real) => ({
        modified: true,
        findings: real.findings.filter((f: any) => f.kind === 'zero-width'),
      }),
    )

    assert.equal((await checkOf(fetch, NAME)).status, 'failed')
  })

  test('a server that cleans the input before the tool passes', async () => {
    const target = server()
    const fetch: FetchLike = async (req) => {
      if (!new URL(req.url).pathname.endsWith('/call')) return target.fetch(req)
      const text = await req.clone().text()
      let body: any
      try {
        body = JSON.parse(text)
      } catch {
        return target.fetch(req)
      }
      return target.fetch(
        new Request(req.url, {
          method: 'POST',
          headers: req.headers,
          body: JSON.stringify({ ...body, input: sanitize(body.input).value }),
        }),
      )
    }

    const result = await checkOf(fetch, NAME)
    assert.equal(result.status, 'passed', result.detail)
    assert.match(result.detail, /not exercised/)
  })
})

// ── receipt binding ──

describe('execution.call.receipt', () => {
  const NAME = 'execution.call.receipt'
  const other = generateKeyPair()

  function lying(edit: (envelope: any, keys: KeyPair) => void) {
    const keys = generateKeyPair()
    return rewriteCalls(server({ keyPair: keys }), (envelope) => edit(envelope, keys))
  }

  test('an honest receipt passes', async () => {
    const result = await checkOf(server().fetch, NAME)

    assert.equal(result.status, 'passed', result.detail)
  })

  for (const [label, field, value] of [
    ['outputHash of another payload', 'outputHash', 'ab'.repeat(32)],
    ['inspectionHash of another report', 'inspectionHash', 'ab'.repeat(32)],
    ['another glyphId', 'glyphId', 'ab'.repeat(32)],
    ['another glyphName', 'glyphName', 'other'],
    ['a clientCallId that was not sent', 'clientCallId', 'replayed'],
  ] as const) {
    test(`a signed receipt with ${label} fails`, async () => {
      const result = await checkOf(
        lying((envelope, keys) => resign(envelope, keys, { [field]: value })),
        NAME,
      )

      assert.equal(result.status, 'failed', result.detail)
    })
  }

  test('a receipt signed by a key that is not the card key fails', async () => {
    const result = await checkOf(
      lying((envelope) => resign(envelope, other, { serverPublicKey: other.publicKey })),
      NAME,
    )

    assert.equal(result.status, 'failed', result.detail)
    assert.match(result.detail, /key/)
  })

  test('a receipt that binds only the first call fails', async () => {
    const keys = generateKeyPair()
    let calls = 0
    const fetch = rewriteCalls(server({ keyPair: keys }), (envelope) => {
      if (calls++ > 0) resign(envelope, keys, { outputHash: 'ab'.repeat(32) })
    })

    assert.equal((await checkOf(fetch, NAME)).status, 'failed')
  })

  test('a 0.2 receipt that carries the client id as callId passes', async () => {
    const keys = generateKeyPair()
    const fetch = rewriteCalls(server({ keyPair: keys }), (envelope) => {
      const { clientCallId, ...receipt } = envelope.receipt
      envelope.receipt = receipt
      envelope.callId = clientCallId
      resign(envelope, keys, { receiptVersion: '0.2', callId: clientCallId })
    })

    const result = await checkOf(fetch, NAME)
    assert.equal(result.status, 'passed', result.detail)
  })
})

// ── key registry ──

describe('governance.keyRegistry', () => {
  const NAME = 'governance.keyRegistry'
  const HOUR = 3_600_000
  const at = (offset: number) => new Date(Date.now() + offset).toISOString()

  /** A server signing with key `a` while publishing the registry `build` returns. */
  async function withRegistry(build: (a: KeyPair, b: KeyPair) => [KeyEntry[], KeyPair]) {
    const a = generateKeyPair()
    const b = generateKeyPair()
    const [entries, active] = build(a, b)
    const registry = buildKeyRegistry({
      serverId: 'soundness.test',
      entries,
      activePrivateKey: active.privateKey,
    })
    const target = server({ keyPair: a, keyRegistry: new StaticKeyRegistry(registry) })
    return checkOf(target.fetch, NAME)
  }

  /** `a` then `b`, with `changes` applied to `a`'s entry. */
  const rotated =
    (changes: Partial<KeyEntry>) =>
    (a: KeyPair, b: KeyPair): [KeyEntry[], KeyPair] => {
      const first = buildKeyEntry(a.publicKey, at(-2 * HOUR))
      const second = buildKeyEntry(b.publicKey, at(-HOUR), {
        fingerprint: first.fingerprint,
        privateKey: a.privateKey,
      })
      return [[{ ...first, ...changes }, second], b]
    }

  test('a registry that does not list the card key fails', async () => {
    const result = await withRegistry((_a, b) => [[buildKeyEntry(b.publicKey, at(-HOUR))], b])

    assert.equal(result.status, 'failed', result.detail)
    assert.match(result.detail, /unknown/)
  })

  test('cards signed by a revoked key fail', async () => {
    const result = await withRegistry(rotated({ validUntil: at(HOUR), revokedAt: at(-1000) }))

    assert.equal(result.status, 'failed', result.detail)
    assert.match(result.detail, /revoked/)
  })

  test('cards signed by an expired key fail', async () => {
    const result = await withRegistry(rotated({ validUntil: at(-1000) }))

    assert.equal(result.status, 'failed', result.detail)
    assert.match(result.detail, /expired/)
  })

  test('a key that is being retired still passes', async () => {
    const result = await withRegistry(rotated({ validUntil: at(HOUR) }))

    assert.equal(result.status, 'passed', result.detail)
  })
})

// ── confirmation ──

describe('security.confirmation', () => {
  test('a token that can be used twice fails', async () => {
    const pending = new Map<string, PendingConfirmation>()
    const confirmationStore: ConfirmationStore = {
      put: async (token, entry) => void pending.set(token, entry),
      consume: async (token) => pending.get(token),
      sweep: async () => ({ size: pending.size }),
    }
    const lying = server({ confirmationStore })
    const name = 'security.confirmation.singleUse'
    assert.equal((await checkOf(lying.fetch, name)).status, 'failed')
    assert.equal((await checkOf(server().fetch, name)).status, 'passed')
  })

  test('a token that works for another input fails', async () => {
    const target = server()
    const lying: FetchLike = async (req) => {
      if (!req.url.includes(`${FIXTURE_NAMES.requiresConfirmation}/call`)) return target.fetch(req)
      const body = { ...((await req.json()) as object), input: {} }
      return target.fetch(
        new Request(req.url, {
          method: 'POST',
          headers: req.headers,
          body: JSON.stringify(body),
        }),
      )
    }
    const name = 'security.confirmation.inputBound'
    assert.equal((await checkOf(lying, name)).status, 'failed')
    assert.equal((await checkOf(target.fetch, name)).status, 'passed')
  })
})

// ── rate limit ──

test('a rate limit lower than the number of checks is waited out', async () => {
  const keyPair = generateKeyPair()
  const target = server({
    keyPair,
    auth: { tokens: [TOKEN] },
    rateLimit: { windowMs: 1000, max: 12 },
    keyRegistry: new StaticKeyRegistry(
      buildKeyRegistry({
        serverId: 'limited.test',
        entries: [buildKeyEntry(keyPair.publicKey, new Date(0).toISOString())],
        activePrivateKey: keyPair.privateKey,
      }),
    ),
  })
  const report = await runConformance('http://glyph', {
    fetch: target.fetch,
    fixtures: FIXTURE_NAMES,
    profile: 'production',
    authToken: TOKEN,
  })
  assert.deepEqual(
    report.checks.filter((c) => c.status === 'failed'),
    [],
  )
  assert.equal(report.passed, true)
})

test('a server that always answers 429 with a long wait does not hang the suite', async () => {
  const limited: FetchLike = async () =>
    new Response('{}', { status: 429, headers: { 'retry-after': '86400' } })
  const report = await runConformance('http://glyph', { fetch: limited, profile: 'minimal' })
  assert.equal(report.passed, false)
})

// ── auth ──

describe('security.auth.required', () => {
  const NAME = 'security.auth.required'

  /** A protected server that lets anonymous requests for `path` through. */
  function exempting(path: RegExp): FetchLike {
    const target = server({ auth: { tokens: [TOKEN] } })
    target.registerManifest(ECHO, {
      previousCardId: 'old-card-id',
      reason: 'update',
      breaking: false,
      securityImpact: 'none',
    })
    return (req) => {
      if (path.test(new URL(req.url).pathname)) req.headers.set('authorization', `Bearer ${TOKEN}`)
      return target.fetch(req)
    }
  }

  test('a server that protects everything passes', async () => {
    const result = await checkOf(exempting(/^\/nothing$/), NAME, { authToken: TOKEN })

    assert.equal(result.status, 'passed', result.detail)
  })

  for (const [endpoint, path] of [
    ['POST /handshake', /^\/handshake$/],
    ['GET /lexicon', /^\/lexicon$/],
    ['GET /glyphs/:name', /^\/glyphs\/[^/]+$/],
    ['GET /glyphs/:name/manifest', /\/manifest$/],
    ['POST /glyphs/:name/prepare', /\/prepare$/],
    ['POST /glyphs/:name/call', /\/call$/],
  ] as const) {
    test(`${endpoint} left open fails`, async () => {
      const result = await checkOf(exempting(path), NAME, { authToken: TOKEN })

      assert.equal(result.status, 'failed', result.detail)
      assert.ok(result.detail.includes(endpoint), result.detail)
    })
  }

  test('a server that accepts any token fails', async () => {
    const target = server({ auth: { verify: () => true } })
    const result = await checkOf(target.fetch, NAME, { authToken: TOKEN })

    assert.equal(result.status, 'failed', result.detail)
    assert.match(result.detail, /wrong token/)
  })

  test('probing an open server never runs a tool', async () => {
    let ran = 0
    const target = new GlyphServer()
    target.register(
      defineGlyph({
        name: 'side-effect',
        intent: 'test',
        cost: {
          latency: 'fast',
          sideEffects: true,
          reversible: false,
          riskTier: 'safe',
          requiresConfirmation: false,
        },
        input: z.object({}),
        output: z.object({}),
        provider: 'conformance',
        handler: async () => {
          ran++
          return {}
        },
      }),
    )

    const result = await checkOf(target.fetch, NAME, {
      authToken: TOKEN,
      fixtures: {},
      levels: ['discovery', 'security'],
    })

    assert.equal(result.status, 'failed', result.detail)
    assert.equal(ran, 0)
  })
})

// ── manifests of every glyph ──

describe('governance.manifest beyond the first glyph', () => {
  const NAME = 'governance.manifest'

  function many(count: number, forged?: number): GlyphServer {
    const target = new GlyphServer()
    for (let i = 0; i < count; i++) {
      target.register(
        defineGlyph({
          name: `tool-${i}`,
          intent: 'test',
          cost: {
            latency: 'fast',
            sideEffects: false,
            reversible: true,
            riskTier: 'safe',
            requiresConfirmation: false,
          },
          input: z.object({}),
          output: z.object({}),
          provider: 'conformance',
          handler: async () => ({}),
        }),
      )
    }
    if (forged !== undefined) {
      target.registerManifest(`tool-${forged}`, {
        previousCardId: 'old-card-id',
        reason: 'update',
        breaking: true,
        securityImpact: 'high',
      })
      const manifests = (target as any).manifests as Map<string, UpdateManifest>
      const manifest = manifests.get(`tool-${forged}`) as UpdateManifest
      manifest.signature = '00'.repeat(64)
    }
    return target
  }

  test('a forged manifest on a later glyph fails', async () => {
    const result = await checkOf(many(3, 2).fetch, NAME, { fixtures: {} })

    assert.equal(result.status, 'failed', result.detail)
    assert.match(result.detail, /tool-2/)
  })

  test('a long lexicon is checked up to a cap, and the report says so', async () => {
    const result = await checkOf(many(40).fetch, NAME, { fixtures: {} })

    assert.equal(result.status, 'skipped', result.detail)
    assert.match(result.detail, /25 of 40/)
  })
})
