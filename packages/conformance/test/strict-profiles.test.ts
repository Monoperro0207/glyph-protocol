/**
 * The `secure` and `production` profiles certify controls, so a check that
 * could not run must not count in their favour.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { createServer, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import {
  buildKeyEntry,
  buildKeyRegistry,
  generateKeyPair,
  StaticKeyRegistry,
  signManifest,
} from '@glyphp/core'
import { defineGlyph, GlyphServer } from '@glyphp/server'
import type { UpdateManifest } from '@glyphp/types'
import { z } from 'zod'
import {
  type ConformanceOptions,
  type ConformanceReport,
  FIXTURE_NAMES,
  formatReport,
  formatReportMarkdown,
  registerFixtures,
  runConformance,
} from '../src/index.js'

const TOKEN = 'conformance-test-token'

function echoGlyph() {
  return defineGlyph({
    name: 'echo',
    intent: 'Echoes its input back',
    cost: {
      latency: 'fast',
      sideEffects: false,
      reversible: true,
      riskTier: 'safe',
      requiresConfirmation: false,
    },
    input: z.object({ value: z.string() }),
    output: z.object({ value: z.string() }),
    provider: 'conformance',
    handler: async (input) => input,
  })
}

/** No auth, no rate limit, no key registry, no fixtures. */
function openServer(): GlyphServer {
  return new GlyphServer().register(echoGlyph())
}

function hardenedServer(
  overrides: { rateLimit?: number; keyRegistry?: boolean } = {},
): GlyphServer {
  const keyPair = generateKeyPair()
  const registry = buildKeyRegistry({
    serverId: 'strict-profiles.test',
    entries: [buildKeyEntry(keyPair.publicKey, new Date().toISOString())],
    activePrivateKey: keyPair.privateKey,
  })
  return registerFixtures(
    new GlyphServer({
      keyPair,
      auth: { tokens: [TOKEN] },
      rateLimit: { windowMs: 60_000, max: overrides.rateLimit ?? 100 },
      callTimeoutMs: 200,
      keyRegistry: overrides.keyRegistry === false ? undefined : new StaticKeyRegistry(registry),
    }),
  )
}

const HARDENED: ConformanceOptions = { fixtures: FIXTURE_NAMES, authToken: TOKEN }

function run(server: GlyphServer, options: ConformanceOptions): Promise<ConformanceReport> {
  return runConformance('http://glyph', { fetch: server.fetch, ...options })
}

function level(report: ConformanceReport, name: string) {
  const summary = report.levels.find((l) => l.level === name)
  assert.ok(summary, `level ${name} missing`)
  return summary
}

function check(report: ConformanceReport, name: string) {
  const found = report.checks.find((c) => c.name === name)
  assert.ok(found, `check ${name} missing`)
  return found
}

// ── mandatory checks ──

describe('secure and production profiles', () => {
  for (const options of [{}, { profile: 'secure' }, { profile: 'production' }] as const) {
    const label = 'profile' in options ? options.profile : 'default'

    test(`${label}: an open server with no fixtures does not pass`, async () => {
      const report = await run(openServer(), options)

      assert.equal(report.passed, false)
      assert.equal(level(report, 'security').status, 'fail')
      assert.equal(level(report, 'execution').status, 'fail')
      assert.ok(!report.compatibility.includes('security'))
    })
  }

  test('each skipped mandatory check says how to supply what is missing', async () => {
    const report = await run(openServer(), { profile: 'production' })

    for (const [name, hint] of [
      ['execution.call.success', /--fixture-echo/],
      ['execution.call.outputValidation', /--fixture-invalid-output/],
      ['security.confirmation.required', /--fixture-requires-confirmation/],
      ['security.auth.required', /--auth-token/],
      ['security.timeout', /--fixture-slow/],
      ['security.rateLimit', /--fixture-echo/],
      ['governance.keyRegistry', /\/keys/],
    ] as const) {
      assert.match(check(report, name).detail, hint, name)
      assert.equal(check(report, name).required, true, name)
    }
    assert.match(formatReport(report), /SKIP \(required\) {2}security\.timeout/)
    assert.match(formatReportMarkdown(report), /`security\.timeout` \| ❌ skipped \(required\)/)
  })

  test('a hardened server with every fixture passes production', async () => {
    const report = await run(hardenedServer(), { ...HARDENED, profile: 'production' })

    assert.equal(report.passed, true, formatReport(report))
    assert.equal(check(report, 'security.rateLimit').status, 'passed')
  })

  test('the update manifest is optional: none published is still a pass', async () => {
    const report = await run(hardenedServer(), { ...HARDENED, profile: 'production' })

    assert.equal(check(report, 'governance.manifest').status, 'skipped')
    assert.equal(level(report, 'governance').status, 'pass', formatReport(report))
  })

  test('production requires a key registry', async () => {
    const report = await run(hardenedServer({ keyRegistry: false }), {
      ...HARDENED,
      profile: 'production',
    })

    assert.equal(check(report, 'governance.keyRegistry').status, 'skipped')
    assert.equal(level(report, 'governance').status, 'fail')
    assert.equal(report.passed, false)
  })

  test('a rate limit above the default burst needs rateLimitBurst', async () => {
    const missed = await run(hardenedServer({ rateLimit: 300 }), HARDENED)
    assert.equal(level(missed, 'security').status, 'fail')
    assert.match(check(missed, 'security.rateLimit').detail, /--rate-limit-burst/)

    const found = await run(hardenedServer({ rateLimit: 300 }), {
      ...HARDENED,
      rateLimitBurst: 400,
    })
    assert.equal(found.passed, true, formatReport(found))
  })

  test('profile takes precedence over levels', async () => {
    const report = await run(openServer(), { profile: 'production', levels: ['discovery'] })

    assert.deepEqual(
      report.levels.map((l) => l.level),
      ['discovery', 'execution', 'security', 'governance'],
    )
    assert.equal(report.passed, false)
  })

  test('a run with no levels does not pass', async () => {
    const report = await run(openServer(), { levels: [] })

    assert.equal(report.passed, false)
  })
})

describe('runs without a strict profile', () => {
  for (const options of [
    { profile: 'minimal' },
    { levels: ['discovery', 'execution', 'security'] },
  ] as const) {
    const label = 'profile' in options ? options.profile : 'explicit levels'

    test(`${label}: skips still pass, and both reports say so`, async () => {
      const report = await run(openServer(), options)

      assert.equal(report.passed, true, formatReport(report))
      assert.match(formatReport(report), /PASS {2}execution .*checks were skipped/)
      assert.match(formatReport(report), /WARNING: \d+ checks were skipped/)
      assert.match(formatReportMarkdown(report), /✅ pass \(with skips\)/)
      assert.match(formatReportMarkdown(report), /\d+ checks were skipped/)
    })
  }
})

// ── update manifest signature ──

describe('governance.manifest', () => {
  async function manifestCheck(tamper: (manifest: UpdateManifest, key: string) => UpdateManifest) {
    const keyPair = generateKeyPair()
    const server = new GlyphServer({ keyPair }).register(echoGlyph())
    server.registerManifest('echo', {
      previousCardId: 'old-card-id',
      reason: 'security update',
      breaking: true,
      securityImpact: 'high',
    })
    const manifests = (server as any).manifests as Map<string, UpdateManifest>
    manifests.set('echo', tamper(manifests.get('echo') as UpdateManifest, keyPair.privateKey))
    const report = await run(server, { levels: ['discovery', 'governance'] })
    return check(report, 'governance.manifest')
  }

  const resign = (manifest: UpdateManifest, privateKey: string): UpdateManifest => {
    const { signature: _, ...unsigned } = manifest
    return { ...unsigned, signature: signManifest(unsigned, privateKey) }
  }

  test('a manifest signed by the server key passes', async () => {
    const result = await manifestCheck((manifest) => manifest)

    assert.equal(result.status, 'passed', result.detail)
  })

  test('a forged signature fails', async () => {
    const result = await manifestCheck((manifest) => ({
      ...manifest,
      signature: '00'.repeat(64),
    }))

    assert.equal(result.status, 'failed', result.detail)
    assert.match(result.detail, /signature/)
  })

  test('a valid signature from a key that is not the card key fails', async () => {
    const other = generateKeyPair()
    const result = await manifestCheck((manifest) =>
      resign({ ...manifest, serverPublicKey: other.publicKey }, other.privateKey),
    )

    assert.equal(result.status, 'failed', result.detail)
    assert.match(result.detail, /key/)
  })

  test('a signed manifest for another tool fails', async () => {
    const result = await manifestCheck((manifest, key) =>
      resign({ ...manifest, toolName: 'other' }, key),
    )

    assert.equal(result.status, 'failed', result.detail)
  })

  test('a signed manifest for another version of the card fails', async () => {
    const result = await manifestCheck((manifest, key) =>
      resign({ ...manifest, newCardId: 'ab'.repeat(32) }, key),
    )

    assert.equal(result.status, 'failed', result.detail)
  })
})

// ── CLI ──

/** Serves a GlyphServer's fetch handler on a free loopback port. */
async function listen(server: GlyphServer): Promise<{ url: string; http: Server }> {
  const http = createServer(async (req, res) => {
    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(chunk as Buffer)
    const response = await server.fetch(
      new Request(`http://${req.headers.host}${req.url}`, {
        method: req.method,
        headers: req.headers as Record<string, string>,
        body: chunks.length > 0 ? Buffer.concat(chunks) : undefined,
      }),
    )
    res.writeHead(response.status, Object.fromEntries(response.headers))
    res.end(Buffer.from(await response.arrayBuffer()))
  })
  await new Promise<void>((resolve) => http.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${(http.address() as AddressInfo).port}`, http }
}

async function cli(server: GlyphServer, ...args: string[]) {
  const { url, http } = await listen(server)
  try {
    const script = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
    const child = spawn(process.execPath, ['--import', 'tsx', script, url, ...args])
    let output = ''
    child.stdout.on('data', (data) => {
      output += data
    })
    child.stderr.on('data', (data) => {
      output += data
    })
    const code = await new Promise((resolve) => child.on('close', resolve))
    return { code, output }
  } finally {
    http.close()
  }
}

describe('glyph-conformance CLI', () => {
  for (const flag of ['--level', '--profile']) {
    for (const preset of ['secure', 'production']) {
      test(`${flag} ${preset} rejects an open server`, async () => {
        const { code, output } = await cli(openServer(), flag, preset)

        assert.equal(code, 1, output)
      })
    }
  }

  test('passes a hardened server with fixtures and a raised burst', async () => {
    const { code, output } = await cli(
      hardenedServer({ rateLimit: 300 }),
      ...['--level', 'production', '--auth-token', TOKEN, '--rate-limit-burst', '400'],
      ...['--fixture-echo', FIXTURE_NAMES.echo],
      ...['--fixture-requires-confirmation', FIXTURE_NAMES.requiresConfirmation],
      ...['--fixture-slow', FIXTURE_NAMES.slow],
      ...['--fixture-invalid-output', FIXTURE_NAMES.invalidOutput],
    )

    assert.equal(code, 0, output)
  })

  test('an unknown level name is an error, not a smaller run', async () => {
    const { code, output } = await cli(openServer(), '--level', 'discovery,secuirty')

    assert.equal(code, 2, output)
  })

  test('a burst that is not a positive integer is an error', async () => {
    const { code, output } = await cli(openServer(), '--rate-limit-burst', 'lots')

    assert.equal(code, 2, output)
  })
})
