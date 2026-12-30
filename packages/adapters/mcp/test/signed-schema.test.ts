import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { McpTool } from '../src/index.js'
import { glyphsFromMcpTools } from '../src/index.js'

const callTool = async () => ({ content: [] })
const validator = (inputSchema: unknown) =>
  glyphsFromMcpTools([{ name: 't', inputSchema } as McpTool], callTool)[0].inputSchema
const object = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  properties,
  ...extra,
})
const accepts = (schema: unknown, input: unknown) => validator(schema).safeParse(input).success

function captureWarnings<T>(run: () => T): { result: T; warnings: string[] } {
  const warnings: string[] = []
  const realWarn = console.warn
  console.warn = (...args: unknown[]) => void warnings.push(args.join(' '))
  try {
    return { result: run(), warnings }
  } finally {
    console.warn = realWarn
  }
}

test('inputs that break a constraint of the signed schema are rejected', () => {
  const cases: Array<[string, unknown, unknown]> = [
    ['pattern', object({ p: { type: 'string', pattern: '^/tmp/' } }), { p: '/etc/passwd' }],
    ['maxLength', object({ s: { type: 'string', maxLength: 3 } }), { s: 'abcd' }],
    ['minLength', object({ s: { type: 'string', minLength: 1 } }), { s: '' }],
    ['maximum', object({ n: { type: 'integer', maximum: 10 } }), { n: 11 }],
    ['minimum', object({ n: { type: 'number', minimum: 1 } }), { n: 0 }],
    ['multipleOf', object({ n: { type: 'number', multipleOf: 5 } }), { n: 7 }],
    ['minItems', object({ a: { type: 'array', minItems: 1 } }), { a: [] }],
    ['maxItems', object({ a: { type: 'array', maxItems: 1 } }), { a: [1, 2] }],
    ['uniqueItems', object({ a: { type: 'array', uniqueItems: true } }), { a: [1, 1] }],
    ['additionalProperties', object({}, { additionalProperties: false }), { extra: 1 }],
    [
      'nested additionalProperties',
      object({ o: object({ a: { type: 'string' } }, { additionalProperties: false }) }),
      { o: { a: 'x', b: 'y' } },
    ],
    ['nested enum', object({ a: { type: 'array', items: { enum: ['x'] } } }), { a: ['y'] }],
    ['oneOf', object({ v: { oneOf: [{ type: 'string' }, { type: 'boolean' }] } }), { v: 1 }],
    ['const', object({ v: { const: 'x' } }), { v: 'y' }],
    ['type list', object({ v: { type: ['string', 'null'] } }), { v: 1 }],
    ['required without properties', { type: 'object', required: ['a'] }, {}],
  ]
  for (const [label, schema, input] of cases) {
    assert.equal(accepts(schema, input), false, label)
  }
})

test('the issue names the member that broke the signed schema', () => {
  const result = validator(object({ n: { type: 'integer', maximum: 10 } })).safeParse({ n: 11 })
  assert.deepEqual(
    result.error?.issues.map((issue) => issue.path.join('/')),
    ['n'],
  )
})

test('valid inputs are accepted and reach the handler unchanged', () => {
  const schema = object(
    {
      p: { type: 'string', pattern: '^/tmp/', maxLength: 64 },
      n: { type: 'integer', maximum: 10, default: 3 },
      tags: { type: 'array', items: { enum: ['a', 'b'] } },
    },
    { required: ['p'], additionalProperties: false },
  )
  const input = { p: '/tmp/x', tags: ['a'] }
  assert.deepEqual(validator(schema).parse(input), input)
})

test('the checks the adapter already made stay in place', () => {
  const email = object({ to: { type: 'string', format: 'email' } })
  assert.equal(accepts(email, { to: 'nope' }), false)
  assert.equal(accepts(email, { to: 'a@example.com' }), true)
})

test('declared members named after Object.prototype ones satisfy the signed schema', () => {
  const schema = object(
    {
      constructor: { type: 'string', maxLength: 3 },
      toString: { type: 'string' },
    },
    { additionalProperties: false },
  )
  assert.equal(accepts(schema, {}), true)
  assert.equal(accepts(schema, { constructor: 'abc', toString: 'x' }), true)
  assert.equal(accepts(schema, { constructor: 'abcd' }), false)

  const proto = JSON.parse(
    '{"type":"object","properties":{"__proto__":{"type":"string"}},"required":["__proto__"],"additionalProperties":false}',
  )
  const parsed = validator(proto).parse(JSON.parse('{"__proto__":"ok"}'))
  assert.equal(JSON.stringify(parsed), '{"__proto__":"ok"}')
  assert.equal(accepts(proto, {}), false)
})

test('a required member without a declared schema is not satisfied by an inherited one', () => {
  assert.equal(accepts({ type: 'object', required: ['constructor'] }, {}), false)
})

test('schema dialects that real servers emit still compile', () => {
  const string = (extra: Record<string, unknown>) => object({ v: { type: 'string', ...extra } })
  // Identity escapes are valid in a pattern, but not in the Unicode mode AJV uses.
  const escaped = string({ pattern: '^[a-z\\_\\-]+\\@x\\-y$' })
  assert.equal(accepts(escaped, { v: 'a_-b@x-y' }), true)
  assert.equal(accepts(escaped, { v: 'a b@x-y' }), false)

  for (const $schema of [
    'https://json-schema.org/draft-07/schema#',
    'http://json-schema.org/draft-06/schema#',
    'http://json-schema.org/draft-04/schema#',
    'https://spec.openapis.org/oas/3.1/dialect/base',
  ]) {
    const schema = { $schema, ...string({ maxLength: 1 }) }
    assert.equal(accepts(schema, { v: 'a' }), true, $schema)
    assert.equal(accepts(schema, { v: 'ab' }), false, $schema)
  }

  const exclusive = object({ n: { type: 'number', minimum: 0, exclusiveMinimum: true } })
  assert.equal(accepts(exclusive, { n: 1 }), true)
  assert.equal(accepts(exclusive, { n: 0 }), false)

  const nullable = object({ v: { nullable: true, allOf: [{ type: 'string' }] } })
  assert.equal(accepts(nullable, { v: 'a' }), true)

  const repeated = object({ v: { type: 'string' } }, { required: ['v', 'v'] })
  assert.equal(accepts(repeated, { v: 'a' }), true)
  assert.equal(accepts(repeated, {}), false)

  // Keywords with no meaning to a validator that AJV would still refuse.
  const sloppy = string({ required: true, id: 'v', maxLength: 1 })
  assert.equal(accepts(sloppy, { v: 'a' }), true)
  assert.equal(accepts(sloppy, { v: 'ab' }), false)

  const annotated = string({ format: 'made-up', 'x-vendor': 1, example: 'a', discriminator: {} })
  assert.equal(accepts(annotated, { v: 'a' }), true)
})

test('values inside const and enum are not rewritten', () => {
  const value = { pattern: 'a\\_b', nullable: true, required: ['x', 'x'] }
  assert.equal(accepts(object({ v: { const: value } }), { v: value }), true)
  assert.equal(
    accepts(object({ default: { type: 'string', maxLength: 1 } }), { default: 'ab' }),
    false,
  )
})

test('an $async schema does not turn validation off', async () => {
  const schema = { $async: true, ...object({ s: { type: 'string', maxLength: 1 } }) }
  assert.equal(accepts(schema, { s: 'ab' }), false)
  assert.equal(accepts(schema, { s: 'a' }), true)
})

test('a tool whose input schema cannot be compiled rejects every call', () => {
  const tools: McpTool[] = [
    { name: 'broken', inputSchema: object({ a: { type: 'dict' } }) },
    { name: 'fine', inputSchema: object({ a: { type: 'string' } }) },
  ]
  const [broken, fine] = glyphsFromMcpTools(tools, callTool)
  const { result, warnings } = captureWarnings(() => [
    broken.inputSchema.safeParse({ a: 'x' }),
    broken.inputSchema.safeParse({ a: 'x' }),
    fine.inputSchema.safeParse({ a: 'x' }),
  ])
  assert.deepEqual(
    result.map((parsed) => parsed.success),
    [false, false, true],
  )
  assert.match(result[0].error?.issues[0]?.message ?? '', /cannot be compiled/)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /"broken".*every call/)
})

test('the rejection names the option that falls back to the weaker checks', () => {
  const [broken] = glyphsFromMcpTools(
    [{ name: 'broken', inputSchema: object({ a: { type: 'dict' } }) }],
    callTool,
  )
  const { result, warnings } = captureWarnings(() => broken.inputSchema.safeParse({ a: 'x' }))
  assert.match(result.error?.issues[0]?.message ?? '', /inputValidation: 'basic'/)
  assert.match(warnings[0] ?? '', /inputValidation: 'basic'/)
})

test("inputValidation: 'basic' checks only what the type conversion covers", () => {
  const tools: McpTool[] = [
    { name: 'broken', inputSchema: object({ a: { type: 'dict' } }) },
    { name: 'bounded', inputSchema: object({ s: { type: 'string', maxLength: 1 } }) },
  ]
  const [broken, bounded] = glyphsFromMcpTools(tools, callTool, { inputValidation: 'basic' })
  const { result, warnings } = captureWarnings(() => [
    broken.inputSchema.safeParse({ a: 'x' }),
    bounded.inputSchema.safeParse({ s: 'ab' }),
    bounded.inputSchema.safeParse({ s: 1 }),
  ])
  assert.deepEqual(
    result.map((parsed) => parsed.success),
    [true, true, false],
  )
  assert.deepEqual(warnings, [])
  assert.equal(
    bounded.card.id,
    glyphsFromMcpTools(tools, callTool)[1].card.id,
    'the option does not change the card',
  )
})

// Card ids are what consumers approve and pin: validating against the signed
// schema must not change them.
test('card ids do not change', () => {
  const tools = JSON.parse(`[
    { "name": "read_file", "description": "Reads a file",
      "inputSchema": { "$schema": "http://json-schema.org/draft-04/schema#", "type": "object",
        "additionalProperties": false, "required": ["path", "path"],
        "properties": {
          "path": { "type": "string", "pattern": "^\\\\/tmp\\\\_", "maxLength": 64 },
          "limit": { "type": "integer", "minimum": 0, "exclusiveMinimum": true },
          "mode": { "nullable": true },
          "__proto__": { "type": "string" }
        } } },
    { "name": "ping" },
    { "name": "broken", "inputSchema": { "type": "dict" } }
  ]`) as McpTool[]
  const before = JSON.stringify(tools)
  const result = glyphsFromMcpTools(tools, callTool)
  captureWarnings(() => result.map((glyph) => glyph.inputSchema.safeParse({})))
  assert.equal(JSON.stringify(tools), before)
  assert.deepEqual(
    result.map((glyph) => glyph.card.id),
    [
      '16eaa8172be71ff6c719cfd9fa5c9c933082ec9228738618320c8de374abd750',
      '2a93b3fa892db8eaed626d16128901b452a38674b454b45493d1bb9ca3f382f0',
      'e954bcfa7cbc3a1fd46cf84f74fc1bf094a0800ce18b23f3be110886cdfb6fc7',
    ],
  )
})
