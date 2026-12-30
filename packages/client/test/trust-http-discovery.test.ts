import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import type { ProviderTrustEntry } from '@glyphp/types'
import { ProviderTrustResolver } from '../src/index.js'

const KEY = 'aa'.repeat(32)
const DOMAIN = 'glyph.acme.com'

/** A fetch that answers every request with `body` and records what was asked. */
function answering(body: (url: string) => unknown) {
  const urls: string[] = []
  const fetchImpl = (async (input: string | URL) => {
    urls.push(String(input))
    return Response.json(body(String(input)))
  }) as typeof fetch
  return { urls, fetchImpl }
}

const entryFor = (provider: string): ProviderTrustEntry => ({ provider, publicKeys: [KEY] })

test('HTTP discovery resolves nothing, and asks nobody, for a domain the operator did not allow', async () => {
  const { urls, fetchImpl } = answering(() => entryFor('evil.example'))
  for (const allowedDomains of [undefined, [], [DOMAIN]]) {
    const resolver = new ProviderTrustResolver({ httpDiscovery: true, allowedDomains, fetchImpl })
    assert.equal(await resolver.resolve('evil.example'), undefined)
    assert.equal(resolver.getGenesis('evil.example'), undefined)
  }
  assert.deepEqual(urls, [])
})

test('HTTP discovery resolves an allowed domain', async () => {
  const { urls, fetchImpl } = answering(() => entryFor(DOMAIN))
  const resolver = new ProviderTrustResolver({
    httpDiscovery: true,
    allowedDomains: ['Glyph.ACME.com'],
    fetchImpl,
  })
  assert.equal((await resolver.resolve(DOMAIN))?.publicKeys[0], KEY)
  assert.deepEqual(urls, [`https://${DOMAIN}/.well-known/glyph-trust`])
})

test('a seeded genesis allows its domain, and the entry must match it', async () => {
  const { fetchImpl } = answering(() => entryFor(DOMAIN))
  const resolve = (genesis: string) =>
    new ProviderTrustResolver({
      httpDiscovery: true,
      genesis: new Map([[DOMAIN, genesis]]),
      fetchImpl,
    }).resolve(DOMAIN)
  assert.equal((await resolve(KEY))?.provider, DOMAIN)
  assert.equal(await resolve('bb'.repeat(32)), undefined)
})

test('HTTP discovery refuses a provider that is not a plain DNS name, even when allowed', async () => {
  const { urls, fetchImpl } = answering((url) => entryFor(new URL(url).host))
  const bad = [
    `${DOMAIN}:8443`,
    `${DOMAIN}/path`,
    `${DOMAIN}?q=1`,
    `${DOMAIN}#x`,
    `user@${DOMAIN}`,
    `user:pw@${DOMAIN}`,
    `${DOMAIN}\\x`,
    `${DOMAIN}.`,
    ` ${DOMAIN}`,
    `${DOMAIN}\n`,
    'GLYPH.acme.com',
    '127.0.0.1',
    '0x7f.0.0.0x1',
    '127.1',
    '2130706433',
    '[::1]',
    '::1',
    'localhost',
    'app.localhost',
    'intranet',
    '-a.example',
    'a-.example',
    'a..example',
    '.example.com',
    'a_b.example',
    'exämple.com',
    `${'a'.repeat(64)}.example`,
    `${'a.'.repeat(130)}example`,
    '',
  ]
  const resolver = new ProviderTrustResolver({
    httpDiscovery: true,
    allowedDomains: bad,
    genesis: new Map(bad.map((provider) => [provider, KEY])),
    fetchImpl,
  })
  for (const provider of bad) {
    assert.equal(await resolver.resolve(provider), undefined, JSON.stringify(provider))
  }
  assert.deepEqual(urls, [])
})

test('HTTP discovery refuses an entry about another provider', async () => {
  const { fetchImpl } = answering(() => entryFor('bank.example'))
  const resolver = new ProviderTrustResolver({
    httpDiscovery: true,
    allowedDomains: [DOMAIN],
    fetchImpl,
  })
  assert.equal(await resolver.resolve(DOMAIN), undefined)
  assert.deepEqual(resolver.list(), [])
})

test('HTTP discovery follows no redirect and caps the response size', async () => {
  const entry = JSON.stringify(entryFor(DOMAIN))
  let path = '/ok'
  const server = createServer((req, res) => {
    if (req.url === '/redirect') return res.writeHead(302, { location: '/ok' }).end()
    res.setHeader('content-type', 'application/json')
    res.end(req.url === '/huge' ? entry + ' '.repeat(1024 * 1024) : entry)
  })
  await new Promise<void>((done) => server.listen(0, '127.0.0.1', done))
  try {
    const { port } = server.address() as AddressInfo
    const resolve = () =>
      new ProviderTrustResolver({
        httpDiscovery: true,
        allowedDomains: [DOMAIN],
        fetchImpl: ((_url, init) => fetch(`http://127.0.0.1:${port}${path}`, init)) as typeof fetch,
      }).resolve(DOMAIN)
    assert.equal((await resolve())?.provider, DOMAIN)
    for (path of ['/redirect', '/huge']) assert.equal(await resolve(), undefined, path)
  } finally {
    server.closeAllConnections()
    server.close()
  }
})

test('HTTP discovery gives up on a server that never answers', async (t) => {
  t.mock.timers.enable({ apis: ['setTimeout'] })
  let asked = false
  let signal: AbortSignal | null | undefined
  const resolver = new ProviderTrustResolver({
    httpDiscovery: true,
    allowedDomains: [DOMAIN],
    fetchImpl: ((_url, init) => {
      asked = true
      signal = init?.signal
      return new Promise((_, reject) => {
        signal?.addEventListener('abort', () => reject(signal?.reason))
      })
    }) as typeof fetch,
    fsDiscoveryPath: '/nonexistent',
  })
  const pending = resolver.resolve(DOMAIN)
  while (!asked) await new Promise((r) => setImmediate(r))
  assert.ok(signal, 'the request carries no abort signal')
  t.mock.timers.tick(60_000)
  assert.equal(await pending, undefined)
})
