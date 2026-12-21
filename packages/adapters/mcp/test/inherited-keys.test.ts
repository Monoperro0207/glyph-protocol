import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { McpTool } from '../src/index.js'
import { glyphsFromMcpTools } from '../src/index.js'

const validator = (inputSchema: unknown) =>
  glyphsFromMcpTools([{ name: 't', inputSchema } as McpTool], async () => ({ content: [] }))[0]
    .inputSchema

test('a missing optional property is not read from Object.prototype', () => {
  for (const key of ['constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
    for (const propSchema of [{ type: 'string' }, {}]) {
      const schema = validator({ type: 'object', properties: { [key]: propSchema } })
      const parsed = schema.safeParse({ extra: 1 })
      assert.equal(parsed.success, true, key)
      assert.deepEqual(Object.keys(parsed.data as object), ['extra'], key)
    }
  }
})

test('a missing required property is reported, not satisfied by the inherited one', () => {
  const schema = validator({
    type: 'object',
    properties: { constructor: {}, a: { type: 'number' } },
    required: ['constructor', 'a'],
  })
  const parsed = schema.safeParse({})
  assert.equal(parsed.success, false)
  assert.deepEqual(parsed.error?.issues.map((issue) => issue.path.join('/')).sort(), [
    'a',
    'constructor',
  ])
})

test('a supplied property is validated and kept, also when nested', () => {
  const nested = { type: 'object', properties: { constructor: { type: 'string' } } }
  const schema = validator({ type: 'object', properties: { n: nested, toString: nested } })
  const good = { n: { constructor: 'x' }, toString: { constructor: 'y' } }
  assert.deepEqual(schema.parse(good), good)
  const bad = schema.safeParse({ n: { constructor: 1 }, toString: { constructor: 2 } })
  assert.deepEqual(bad.error?.issues.map((issue) => issue.path.join('/')).sort(), [
    'n/constructor',
    'toString/constructor',
  ])
})
