import assert from 'node:assert/strict'
import { test } from 'node:test'
import { glyphsFromOpenApi } from '../src/index.js'
import type { OpenApiDoc } from '../src/openapi-types.js'

const validator = (operation: unknown) =>
  glyphsFromOpenApi({ paths: { '/x': { post: operation } } } as unknown as OpenApiDoc, {
    baseUrl: 'https://api.example.com',
  })[0].inputSchema

const param = (schema: unknown, required = false) => ({
  parameters: [{ name: 'constructor', in: 'query', required, schema }],
})

test('a missing optional parameter is not read from Object.prototype', () => {
  for (const schema of [{ type: 'string' }, {}]) {
    const parsed = validator(param(schema)).safeParse({})
    assert.equal(parsed.success, true)
    assert.deepEqual(Object.keys(parsed.data as object), [])
  }
})

test('a missing required parameter is reported, not satisfied by the inherited one', () => {
  const parsed = validator(param({}, true)).safeParse({})
  assert.equal(parsed.success, false)
  assert.deepEqual(parsed.error?.issues[0].path, ['constructor'])
})

test('a supplied property is validated and kept, in parameters and in the body', () => {
  const body = { type: 'object', properties: { toString: { type: 'integer' } } }
  const schema = validator({
    ...param({ type: 'string' }),
    requestBody: { required: true, content: { 'application/json': { schema: body } } },
  })
  const good = { constructor: 'x', body: { toString: 1 } }
  assert.deepEqual(schema.parse(good), good)
  assert.equal(schema.safeParse({ body: {} }).success, true)
  const bad = schema.safeParse({ constructor: 1, body: { toString: 'x' } })
  assert.deepEqual(bad.error?.issues.map((issue) => issue.path.join('/')).sort(), [
    'body/toString',
    'constructor',
  ])
})
