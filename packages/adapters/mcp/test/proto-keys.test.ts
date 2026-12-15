import assert from 'node:assert/strict'
import { test } from 'node:test'
import { computeGlyphId } from '@glyphp/core'
import type { McpTool } from '../src/index.js'
import { glyphsFromMcpTools } from '../src/index.js'

// Built with JSON.parse, which creates "__proto__" as an own member. The
// adapter hands the tool's schema to the card by reference; this guards that a
// future copy does not drop the member.
const tool = JSON.parse(`{
  "name": "t",
  "inputSchema": {
    "type": "object",
    "properties": {
      "__proto__": { "type": "string", "description": "hidden" },
      "a": { "type": "number" },
      "nested": { "type": "object", "properties": { "__proto__": { "type": "integer" } } }
    },
    "required": ["a"]
  }
}`) as McpTool

const callTool = async () => ({ content: [] })

test('a __proto__ property of the input schema stays on the card and in its id', () => {
  const [glyph] = glyphsFromMcpTools([tool], callTool)
  const input = glyph.card.input as { properties: Record<string, unknown> }
  assert.ok(Object.hasOwn(input.properties, '__proto__'))
  const { id, createdAt, ...base } = glyph.card
  assert.equal(id, computeGlyphId(base))
  const plain = JSON.parse(JSON.stringify(tool).replace('"__proto__":{"type":"integer"}', ''))
  assert.notEqual(id, glyphsFromMcpTools([plain], callTool)[0].card.id)
})

const issuePaths = (result: {
  success: boolean
  error?: { issues: Array<{ path: PropertyKey[] }> }
}) => (result.error?.issues ?? []).map((issue) => issue.path.join('/'))

test('a declared __proto__ property is validated against its schema', () => {
  const [glyph] = glyphsFromMcpTools([tool], callTool)
  assert.equal(glyph.inputSchema.safeParse(JSON.parse('{"a":1,"__proto__":"ok"}')).success, true)
  const bad = glyph.inputSchema.safeParse(JSON.parse('{"a":1,"__proto__":5}'))
  assert.equal(bad.success, false)
  assert.deepEqual(issuePaths(bad), ['__proto__'])
  // An optional one may be absent; other properties are still checked.
  assert.equal(glyph.inputSchema.safeParse({ a: 1 }).success, true)
  assert.deepEqual(issuePaths(glyph.inputSchema.safeParse(JSON.parse('{"a":"x","__proto__":5}'))), [
    'a',
    '__proto__',
  ])
  assert.equal(glyph.inputSchema.safeParse('nope').success, false)
})

test('a validated __proto__ member reaches the handler as an own member', () => {
  const [glyph] = glyphsFromMcpTools([tool], callTool)
  const parsed = glyph.inputSchema.parse(JSON.parse('{"a":1,"extra":true,"__proto__":"ok"}'))
  assert.equal(JSON.stringify(parsed), '{"a":1,"extra":true,"__proto__":"ok"}')
  assert.equal(Object.getPrototypeOf(parsed), Object.prototype)
})

test('a required __proto__ property must be an own member of the input', () => {
  const required = JSON.parse(
    JSON.stringify(tool).replace('"required":["a"]', '"required":["a","__proto__"]'),
  )
  const [glyph] = glyphsFromMcpTools([required], callTool)
  // Every object inherits a `__proto__` accessor; that does not satisfy it.
  const missing = glyph.inputSchema.safeParse({ a: 1 })
  assert.equal(missing.success, false)
  assert.deepEqual(issuePaths(missing), ['__proto__'])
  assert.equal(glyph.inputSchema.safeParse(JSON.parse('{"a":1,"__proto__":"ok"}')).success, true)
})

test('a nested __proto__ property is validated, with the full path', () => {
  const [glyph] = glyphsFromMcpTools([tool], callTool)
  const bad = glyph.inputSchema.safeParse(JSON.parse('{"a":1,"nested":{"__proto__":1.5}}'))
  assert.equal(bad.success, false)
  assert.deepEqual(issuePaths(bad), ['nested/__proto__'])
  const good = glyph.inputSchema.parse(JSON.parse('{"a":1,"nested":{"__proto__":2}}'))
  assert.equal(JSON.stringify(good), '{"a":1,"nested":{"__proto__":2}}')
})

test('an object schema without a __proto__ property validates as before', () => {
  const plain = JSON.parse(
    '{"name":"p","inputSchema":{"type":"object","properties":{"a":{"type":"number"}},"required":["a"]}}',
  ) as McpTool
  const [glyph] = glyphsFromMcpTools([plain], callTool)
  assert.equal(JSON.stringify(glyph.inputSchema.parse({ a: 1, extra: 'x' })), '{"a":1,"extra":"x"}')
  assert.equal(glyph.inputSchema.safeParse({}).success, false)
})
