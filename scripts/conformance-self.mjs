#!/usr/bin/env node
import { randomUUID } from 'node:crypto'
import { FIXTURE_NAMES, formatReport, registerFixtures, runConformance } from '@glyphp/conformance'
import { buildKeyEntry, buildKeyRegistry, generateKeyPair, StaticKeyRegistry } from '@glyphp/core'
/**
 * Conformance self-test.
 *
 * Spins up an in-process reference server with all four fixture glyphs and
 * a freshly-built KeyRegistry, runs the full conformance suite against it
 * (every level), and exits non-zero if anything fails.
 */
import { GlyphServer } from '@glyphp/server'

const keyPair = generateKeyPair()
const genesis = buildKeyEntry(keyPair.publicKey, new Date().toISOString())
const registry = buildKeyRegistry({
  serverId: 'conformance-self.test',
  entries: [genesis],
  activePrivateKey: keyPair.privateKey,
})
// The `production` profile requires auth and a rate limit. The limit has to be
// under the suite's burst of 200 calls and above its other requests.
const authToken = randomUUID()
const server = new GlyphServer({
  // A 200ms timeout so the `slow` fixture trips HANDLER_TIMEOUT quickly.
  callTimeoutMs: 200,
  keyPair,
  keyRegistry: new StaticKeyRegistry(registry),
  auth: { tokens: [authToken] },
  rateLimit: { windowMs: 60_000, max: 100 },
})
registerFixtures(server)

const report = await runConformance('http://glyph-self', {
  fetch: server.fetch,
  fixtures: FIXTURE_NAMES,
  authToken,
  profile: 'production', // run all four levels including governance
})

console.log(formatReport(report))

if (!report.passed) {
  console.error('\nconformance:self FAILED')
  process.exit(1)
}
console.log('\nconformance:self OK')
