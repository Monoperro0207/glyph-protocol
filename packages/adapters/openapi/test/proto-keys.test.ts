import assert from 'node:assert/strict'
import { test } from 'node:test'
import { computeGlyphId } from '@glyphp/core'
import { glyphsFromOpenApi } from '../src/index.js'
import type { OpenApiDoc } from '../src/openapi-types.js'

// Documents are built with JSON.parse, which creates "__proto__" as an own
// member (an object literal would set the prototype instead).
const parseDoc = (json: string) => JSON.parse(json) as OpenApiDoc
const options = { baseUrl: 'https://api.example.com' }

const doc = parseDoc(`{
  "openapi": "3.0.0",
  "info": { "title": "Proto API", "version": "1.0.0" },
  "paths": {
    "/p": {
      "get": {
        "operationId": "getP",
        "parameters": [
          { "name": "__proto__", "in": "header", "schema": { "type": "string" } },
          { "name": "q", "in": "query",
            "schema": { "__proto__": { "type": "integer" }, "description": "d" } }
        ],
        "responses": { "200": { "content": { "application/json": { "schema": {
          "type": "object",
          "properties": {
            "__proto__": { "type": "string", "description": "hidden" },
            "ok": { "type": "boolean" }
          }
        } } } } }
      }
    }
  }
}`)

test('a __proto__ member of a schema stays a member of the card', () => {
  const [glyph] = glyphsFromOpenApi(doc, options)
  assert.equal(
    JSON.stringify(glyph.card.input),
    '{"type":"object","properties":{"__proto__":{"type":"string"},"q":{"__proto__":{"type":"integer"},"description":"d"}},"required":[]}',
  )
  assert.equal(
    JSON.stringify(glyph.card.output),
    '{"type":"object","properties":{"__proto__":{"type":"string","description":"hidden"},"ok":{"type":"boolean"}}}',
  )
})

test('copied schema objects keep Object.prototype and inherit nothing from the document', () => {
  const [glyph] = glyphsFromOpenApi(doc, options)
  const input = glyph.card.input as { properties: Record<string, Record<string, unknown>> }
  const output = glyph.card.output as { properties: Record<string, unknown> }
  assert.equal(Object.getPrototypeOf(input.properties), Object.prototype)
  assert.equal(Object.getPrototypeOf(input.properties.q), Object.prototype)
  assert.equal(Object.getPrototypeOf(output.properties), Object.prototype)
  // `q` declares no type; it must not pick up "integer" from its __proto__ member.
  assert.equal(input.properties.q.type, undefined)
  assert.equal(glyph.inputSchema.safeParse({ q: 1.5 }).success, true)
})

test('the card id covers the __proto__ members', () => {
  const [glyph] = glyphsFromOpenApi(doc, options)
  const without = parseDoc(JSON.stringify(doc).replace('"__proto__":{"type":"integer"},', ''))
  const [other] = glyphsFromOpenApi(without, options)
  const { id, createdAt, ...base } = glyph.card
  assert.equal(id, computeGlyphId(base))
  assert.notEqual(id, other.card.id)
})

test('a parameter named __proto__ is sent only when the caller supplies it', async () => {
  const [glyph] = glyphsFromOpenApi(doc, options)
  const seen: Array<Record<string, string>> = []
  const realFetch = globalThis.fetch
  globalThis.fetch = (async (_url: string, init: { headers: Record<string, string> }) => {
    seen.push(init.headers)
    return new Response('{"ok":true}', { headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  try {
    await glyph.handler(JSON.parse('{"q":2}'), {} as never)
    await glyph.handler(JSON.parse('{"__proto__":"v"}'), {} as never)
  } finally {
    globalThis.fetch = realFetch
  }
  assert.equal(JSON.stringify(seen[0]), '{}')
  assert.equal(JSON.stringify(seen[1]), '{"__proto__":"v"}')
  assert.equal(Object.getPrototypeOf(seen[1]), Object.prototype)
})

test('a $ref resolves own members only', () => {
  const refDoc = parseDoc(`{
    "openapi": "3.0.0",
    "info": { "title": "Ref API", "version": "1.0.0" },
    "paths": { "/r": { "get": { "operationId": "getR", "responses": { "200": { "content": {
      "application/json": { "schema": { "type": "object", "properties": {
        "a": { "$ref": "#/components/schemas/constructor" },
        "b": { "$ref": "#/components/schemas/__proto__" }
      } } } } } } } } },
    "components": { "schemas": { "__proto__": { "type": "string" } } }
  }`)
  const [glyph] = glyphsFromOpenApi(refDoc, { ...options, outputValidation: 'none' })
  assert.equal(
    JSON.stringify(glyph.card.output),
    '{"type":"object","properties":{"a":{},"b":{"type":"string"}}}',
  )
})
