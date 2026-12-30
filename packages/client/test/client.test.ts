import assert from 'node:assert/strict'
import { test } from 'node:test'
import { computeGlyphId } from '@glyphp/core'
import type { GlyphCard } from '@glyphp/types'
import { GlyphClient } from '../src/index.js'

function jsonResponse(data: unknown): Response {
  return new Response(JSON.stringify(data), {
    headers: { 'content-type': 'application/json' },
  })
}

/** A fetch stub that records the last Request it was handed. */
function recorder(data: unknown = []): {
  fetch: typeof fetch
  last: () => Request
} {
  let seen: Request | undefined
  const fetchImpl: typeof fetch = async (input) => {
    seen = input as Request
    return jsonResponse(data)
  }
  return {
    fetch: fetchImpl,
    last: () => {
      if (!seen) throw new Error('fetch was never called')
      return seen
    },
  }
}

test('GlyphClient sends the bearer token on every request', async () => {
  const rec = recorder()
  const client = new GlyphClient({
    baseUrl: 'http://glyph',
    authToken: 's3cret',
    fetch: rec.fetch,
  })
  await client.getLexicon()
  assert.equal(rec.last().headers.get('Authorization'), 'Bearer s3cret')
})

test('GlyphClient omits Authorization when no token is set', async () => {
  const rec = recorder()
  const client = new GlyphClient({ baseUrl: 'http://glyph', fetch: rec.fetch })
  await client.getLexicon()
  assert.equal(rec.last().headers.get('Authorization'), null)
})

test('GlyphClient merges custom headers into requests', async () => {
  const rec = recorder()
  const client = new GlyphClient({
    baseUrl: 'http://glyph',
    headers: { 'X-Trace': 'abc' },
    fetch: rec.fetch,
  })
  await client.getLexicon()
  assert.equal(rec.last().headers.get('X-Trace'), 'abc')
})

test('GlyphClient percent-encodes the glyph name in the path', async () => {
  const name = 'weird/name with spaces'
  const rec = recorder({ name, id: computeGlyphId({ name } as GlyphCard) })
  const client = new GlyphClient({ baseUrl: 'http://glyph', fetch: rec.fetch })
  await client.getCard(name)
  assert.ok(
    rec.last().url.endsWith('/glyphs/weird%2Fname%20with%20spaces'),
    `unexpected url: ${rec.last().url}`,
  )
})

test('GlyphClient sends the auth token on a glyph call too', async () => {
  const rec = recorder({ type: 'data', payload: {} })
  const client = new GlyphClient({
    baseUrl: 'http://glyph',
    authToken: 'tok',
    fetch: rec.fetch,
  })
  await client.call('greet', { name: 'Ada' })
  const req = rec.last()
  assert.equal(req.headers.get('Authorization'), 'Bearer tok')
  assert.equal(req.headers.get('Content-Type'), 'application/json')
})

test('GlyphClient refuses a name that would change the request path, and sends nothing', async () => {
  const sent: string[] = []
  const client = new GlyphClient({
    baseUrl: 'http://glyph',
    fetch: async (input) => {
      sent.push((input as Request).url)
      return jsonResponse({})
    },
  })
  for (const name of ['', '.', '..']) {
    for (const request of [
      () => client.getCard(name),
      () => client.getCard(name, 'minimal'),
      () => client.getManifest(name),
      () => client.prepare(name, {}),
      () => client.call(name, {}),
      () => client.invoke(name, {}),
    ]) {
      await assert.rejects(request, /Invalid tool name/, `${JSON.stringify(name)} ${request}`)
    }
  }
  assert.deepEqual(sent, [])
})

test('GlyphClient keeps an already escaped or dotted name inside its path segment', async () => {
  const rec = recorder({ type: 'data', payload: {} })
  const client = new GlyphClient({ baseUrl: 'http://glyph', fetch: rec.fetch })
  for (const [name, segment] of [
    ['%2e%2e', '%252e%252e'],
    ['.%2E', '.%252E'],
    ['../keys', '..%2Fkeys'],
    ['..\\keys', '..%5Ckeys'],
    ['...', '...'],
    ['a.b', 'a.b'],
  ]) {
    await client.call(name, {})
    assert.equal(rec.last().url, `http://glyph/glyphs/${segment}/call`)
  }
})
