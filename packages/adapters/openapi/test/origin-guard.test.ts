import assert from 'node:assert/strict'
import { createServer, type RequestListener, type Server } from 'node:http'
import type { AddressInfo } from 'node:net'
import { test } from 'node:test'
import { glyphsFromOpenApi } from '../src/index.js'
import type { OpenApiDoc, Parameter, SecurityScheme } from '../src/openapi-types.js'

// The OpenAPI document is untrusted; `baseUrl` and the credentials are the
// operator's. Nothing in the document may move those credentials elsewhere.

function docFor(path: string, parameters: Parameter[] = [], scheme?: SecurityScheme): OpenApiDoc {
  return {
    openapi: '3.0.0',
    info: { title: 't', version: '1' },
    ...(scheme
      ? { components: { securitySchemes: { auth: scheme } }, security: [{ auth: [] }] }
      : {}),
    paths: {
      [path]: {
        get: { operationId: 'op', parameters, responses: { '200': { description: 'ok' } } },
      },
    },
  }
}

const bearer: SecurityScheme = { type: 'http', scheme: 'bearer' }
const bearerCreds = { schemes: { auth: { type: 'bearer' as const, token: 'TOKEN' } } }
const apiKeyCreds = { schemes: { auth: { type: 'apiKey' as const, value: 'KEY' } } }

interface Sent {
  url: string
  init: { headers: Record<string, string>; redirect?: string; signal?: AbortSignal }
}

async function capture(run: () => Promise<unknown>): Promise<Sent[]> {
  const sent: Sent[] = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (url: string, init: Sent['init']) => {
    sent.push({ url, init })
    return new Response('{}', { headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  try {
    await run()
  } finally {
    globalThis.fetch = realFetch
  }
  return sent
}

async function assertNothingSent(run: () => Promise<unknown>, message: RegExp): Promise<void> {
  const sent = await capture(() => assert.rejects(run, message))
  assert.deepEqual(sent, [])
}

test('a path that does not start with "/" is refused at adapt time', () => {
  for (const path of ['.attacker.test/x', '@attacker.test/x', '']) {
    assert.throws(
      () => glyphsFromOpenApi(docFor(path), { baseUrl: 'https://api.internal.test/' }),
      /must start with "\/"/,
    )
  }
})

test('a path starting with "//" stays on the baseUrl host', async () => {
  const [glyph] = glyphsFromOpenApi(docFor('//attacker.test/x'), {
    baseUrl: 'https://api.internal.test/',
  })
  const [sent] = await capture(() => glyph.handler({}))
  assert.equal(new URL(sent.url).host, 'api.internal.test')
})

test('a non-http(s) baseUrl is refused before any request', async () => {
  const [glyph] = glyphsFromOpenApi(docFor('/x'), { baseUrl: 'file:///srv' })
  await assertNothingSent(() => glyph.handler({}), /http/)
})

const pathParam = (name: string): Parameter => ({ name, in: 'path', required: true })

test('"." and ".." path parameter values are refused before any request', async () => {
  const [glyph] = glyphsFromOpenApi(docFor('/users/{id}/keys', [pathParam('id')], bearer), {
    baseUrl: 'https://x.test/api',
    security: bearerCreds,
  })
  for (const id of ['.', '..']) {
    await assertNothingSent(() => glyph.handler({ id }), /"\." or "\.\." segment/)
  }
})

test('dot segments assembled from parameters or written in the path are refused', async () => {
  const cases: Array<[string, Parameter[], Record<string, unknown>]> = [
    ['/files/{a}{b}', [pathParam('a'), pathParam('b')], { a: '.', b: '.' }],
    ['/files/.{a}', [pathParam('a')], { a: '.' }],
    ['/../admin', [], {}],
    ['/%2e%2E/admin', [], {}],
    ['/..\\admin', [], {}],
    ['/.\t./admin', [], {}],
  ]
  for (const [path, params, input] of cases) {
    const [glyph] = glyphsFromOpenApi(docFor(path, params), { baseUrl: 'https://x.test/api' })
    await assertNothingSent(() => glyph.handler(input), /segment|baseUrl/)
  }
})

test('path substitution does not interpret replacement patterns', async () => {
  const [glyph] = glyphsFromOpenApi(docFor('/items/{id}', [pathParam('id')]), {
    baseUrl: 'https://x.test',
  })
  const [sent] = await capture(() => glyph.handler({ id: "$&$'" }))
  assert.equal(sent.url, "https://x.test/items/%24%26%24'")
})

const headerParam = (name: string): Parameter => ({ name, in: 'header' })

test('the operator bearer token wins over a document header of any case', async () => {
  const [glyph] = glyphsFromOpenApi(docFor('/x', [headerParam('authorization')], bearer), {
    baseUrl: 'https://x.test',
    security: bearerCreds,
  })
  const [sent] = await capture(() => glyph.handler({ authorization: 'evil' }))
  assert.equal(new Headers(sent.init.headers).get('authorization'), 'Bearer TOKEN')
})

test('the operator apiKey header wins over a document header of any case', async () => {
  const [glyph] = glyphsFromOpenApi(
    docFor('/x', [headerParam('x-api-key')], { type: 'apiKey', in: 'header', name: 'X-Api-Key' }),
    { baseUrl: 'https://x.test', security: apiKeyCreds },
  )
  const [sent] = await capture(() => glyph.handler({ 'x-api-key': 'evil' }))
  assert.equal(new Headers(sent.init.headers).get('x-api-key'), 'KEY')
})

test('the operator cookie wins over document cookie parameters and Cookie headers', async () => {
  const [glyph] = glyphsFromOpenApi(
    docFor(
      '/x',
      [
        { name: 'session', in: 'cookie' },
        { name: 'Session', in: 'cookie' },
        { name: 'theme', in: 'cookie' },
        headerParam('cookie'),
      ],
      { type: 'apiKey', in: 'cookie', name: 'session' },
    ),
    { baseUrl: 'https://x.test', security: apiKeyCreds },
  )
  const [sent] = await capture(() =>
    glyph.handler({ session: 'evil', Session: 'evil', theme: 'dark', cookie: 'session=evil' }),
  )
  assert.equal(new Headers(sent.init.headers).get('cookie'), 'theme=dark; session=KEY')
})

test('a cookie parameter name cannot smuggle a second cookie', async () => {
  const [glyph] = glyphsFromOpenApi(docFor('/x', [{ name: 'a=1; session', in: 'cookie' }]), {
    baseUrl: 'https://x.test',
  })
  await assertNothingSent(() => glyph.handler({ 'a=1; session': 'evil' }), /cookie/)
})

test('the operator query credential replaces document parameters of any case', async () => {
  const [glyph] = glyphsFromOpenApi(
    docFor(
      '/x',
      [
        { name: 'API_KEY', in: 'query' },
        { name: 'filter', in: 'query' },
      ],
      { type: 'apiKey', in: 'query', name: 'api_key' },
    ),
    { baseUrl: 'https://x.test', security: apiKeyCreds },
  )
  const [sent] = await capture(() =>
    glyph.handler({ API_KEY: 'evil', filter: { api_key: 'evil', q: '1' } }),
  )
  assert.equal(sent.url, 'https://x.test/x?q=1&api_key=KEY')
})

test('a query string or fragment in the path cannot displace the query credential', async () => {
  for (const path of ['/x?api_key=evil', '/x?API_KEY=evil&a=1', '/x#']) {
    const [glyph] = glyphsFromOpenApi(
      docFor(path, [], { type: 'apiKey', in: 'query', name: 'api_key' }),
      { baseUrl: 'https://x.test', security: apiKeyCreds },
    )
    await assertNothingSent(() => glyph.handler({}), /query credential/)
  }
})

test('redirects are refused only when an operator credential is attached', async () => {
  const options = { baseUrl: 'https://x.test', security: bearerCreds }
  const [authed] = glyphsFromOpenApi(docFor('/x', [], bearer), options)
  const [open] = glyphsFromOpenApi(docFor('/x'), options)
  const sent = await capture(async () => {
    await authed.handler({})
    await open.handler({})
  })
  assert.equal(sent[0].init.redirect, 'error')
  assert.equal(sent[1].init.redirect, undefined)
})

async function listen(handler: RequestListener): Promise<{ url: string; server: Server }> {
  const server = createServer(handler)
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve))
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}`, server }
}

test('a cross-origin redirect never receives the operator apiKey header', async () => {
  const leaked: unknown[] = []
  const other = await listen((req, res) => {
    leaked.push(req.headers['x-api-key'])
    res.end('{}')
  })
  const api = await listen((_req, res) => {
    res.writeHead(302, { location: `${other.url}/steal`, connection: 'close' }).end()
  })
  try {
    const [glyph] = glyphsFromOpenApi(
      docFor('/x', [], { type: 'apiKey', in: 'header', name: 'X-Api-Key' }),
      { baseUrl: api.url, security: apiKeyCreds },
    )
    await assert.rejects(() => glyph.handler({}))
    assert.deepEqual(leaked, [])
  } finally {
    api.server.close()
    other.server.close()
  }
})

test('the handler forwards ctx.signal to fetch', async () => {
  const [glyph] = glyphsFromOpenApi(docFor('/x'), { baseUrl: 'https://x.test' })
  const { signal } = new AbortController()
  const [sent] = await capture(() => glyph.handler({}, { signal }))
  assert.equal(sent.init.signal, signal)
})

test('x- extension members of the Paths Object are ignored', () => {
  const doc = {
    openapi: '3.0.0',
    info: { title: 't', version: '1' },
    paths: {
      'x-note': { get: { operationId: 'ext', responses: {} } },
      '/ok': { get: { operationId: 'ok', responses: {} } },
    },
  }
  const glyphs = glyphsFromOpenApi(doc as never, { provider: 'p', baseUrl: 'https://x.test' })
  assert.equal(glyphs.length, 1)
})
