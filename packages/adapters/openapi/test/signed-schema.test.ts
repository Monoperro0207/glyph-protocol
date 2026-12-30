import assert from 'node:assert/strict'
import { test } from 'node:test'
import { glyphsFromOpenApi } from '../src/index.js'
import type { OpenApiDoc } from '../src/openapi-types.js'

const options = { baseUrl: 'https://api.example.com' }
const post = (operationId: string, operation: Record<string, unknown>) => ({
  post: { operationId, ...operation },
})
const jsonBody = (schema: unknown) => ({
  requestBody: { required: true, content: { 'application/json': { schema } } },
})
const docOf = (paths: Record<string, unknown>, components?: Record<string, unknown>) =>
  ({ openapi: '3.0.3', info: { title: 'T', version: '1' }, paths, components }) as OpenApiDoc

const validatorFor = (operation: Record<string, unknown>) =>
  glyphsFromOpenApi(docOf({ '/p': post('op', operation) }), options)[0].inputSchema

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

test('parameters that break a constraint of the signed schema are rejected', () => {
  const schema = validatorFor({
    parameters: [
      { name: 'id', in: 'query', schema: { type: 'string', pattern: '^[0-9]+$', maxLength: 4 } },
      { name: 'n', in: 'query', schema: { type: 'integer', format: 'int32', maximum: 10 } },
    ],
  })
  assert.equal(schema.safeParse({ id: '12', n: 10 }).success, true)
  assert.equal(schema.safeParse({ id: '1; drop' }).success, false)
  assert.equal(schema.safeParse({ id: '12345' }).success, false)
  assert.equal(schema.safeParse({ n: 11 }).success, false)
})

test('a request body is held to the whole signed schema', () => {
  const schema = validatorFor(
    jsonBody({
      type: 'object',
      additionalProperties: false,
      required: ['items'],
      properties: {
        items: { type: 'array', minItems: 1, items: { type: 'string', enum: ['a'] } },
      },
    }),
  )
  assert.equal(schema.safeParse({ body: { items: ['a'] } }).success, true)
  assert.equal(schema.safeParse({ body: { items: ['a'], admin: true } }).success, false)
  assert.equal(schema.safeParse({ body: { items: [] } }).success, false)
  assert.equal(schema.safeParse({ body: { items: ['b'] } }).success, false)
})

test('OpenAPI 3.0 schema dialect still compiles', () => {
  const schema = validatorFor(
    jsonBody({
      type: 'object',
      properties: {
        n: { type: 'number', minimum: 0, exclusiveMinimum: true },
        max: { type: 'number', maximum: 5, exclusiveMaximum: false },
        owner: { nullable: true, allOf: [{ type: 'object' }] },
        note: { type: 'string', nullable: true, example: 'x', xml: {} },
        slug: { type: 'string', pattern: '^[a-z\\_]+$' },
      },
    }),
  )
  const valid = { n: 1, max: 5, owner: {}, note: 'x', slug: 'a_b' }
  assert.deepEqual(schema.parse({ body: valid }), { body: valid })
  assert.equal(schema.safeParse({ body: { n: 0 } }).success, false)
  assert.equal(schema.safeParse({ body: { max: 6 } }).success, false)
})

test('a parameter repeated in two locations does not break validation', () => {
  const schema = validatorFor({
    parameters: [
      { name: 'id', in: 'path', required: true, schema: { type: 'string', maxLength: 2 } },
      { name: 'id', in: 'query', required: true, schema: { type: 'string', maxLength: 2 } },
    ],
  })
  assert.equal(schema.safeParse({ id: 'ab' }).success, true)
  assert.equal(schema.safeParse({ id: 'abc' }).success, false)
})

test('an operation whose input schema cannot be compiled rejects every call', () => {
  const doc = docOf({
    '/broken': post('broken', jsonBody({ type: 'float' })),
    '/fine': post('fine', jsonBody({ type: 'number' })),
  })
  const [broken, fine] = glyphsFromOpenApi(doc, options)
  const { result, warnings } = captureWarnings(() => [
    broken.inputSchema.safeParse({ body: 1 }),
    broken.inputSchema.safeParse({ body: 1 }),
    fine.inputSchema.safeParse({ body: 1 }),
  ])
  assert.deepEqual(
    result.map((parsed) => parsed.success),
    [false, false, true],
  )
  assert.match(result[0].error?.issues[0]?.message ?? '', /cannot be compiled/)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /"broken".*every call/)
})

test("inputValidation: 'basic' is the opt-out the rejection names", () => {
  const doc = docOf({
    '/broken': post('broken', jsonBody({ type: 'float' })),
    '/bounded': post('bounded', jsonBody({ type: 'string', maxLength: 1 })),
  })
  const [strict] = glyphsFromOpenApi(doc, options)
  const rejected = captureWarnings(() => strict.inputSchema.safeParse({ body: 1 }))
  assert.match(rejected.result.error?.issues[0]?.message ?? '', /inputValidation: 'basic'/)
  assert.match(rejected.warnings[0] ?? '', /inputValidation: 'basic'/)

  const [broken, bounded] = glyphsFromOpenApi(doc, { ...options, inputValidation: 'basic' })
  const { result, warnings } = captureWarnings(() => [
    broken.inputSchema.safeParse({ body: 1 }),
    bounded.inputSchema.safeParse({ body: 'ab' }),
    bounded.inputSchema.safeParse({ body: 1 }),
  ])
  assert.deepEqual(
    result.map((parsed) => parsed.success),
    [true, true, false],
  )
  assert.deepEqual(warnings, [])
  assert.equal(broken.card.id, strict.card.id, 'the option does not change the card')
})

// Card ids are what consumers approve and pin: validating against the signed
// schema must not change them.
test('card ids do not change', () => {
  const doc = JSON.parse(`{
    "openapi": "3.0.3",
    "info": { "title": "Pinned", "version": "1.0.0" },
    "components": { "schemas": { "Pet": { "type": "object", "additionalProperties": false,
      "properties": { "name": { "type": "string", "maxLength": 8 },
        "age": { "type": "integer", "minimum": 0, "exclusiveMinimum": true },
        "owner": { "nullable": true } } } } },
    "paths": { "/pets/{id}": {
      "get": { "operationId": "getPet", "parameters": [
        { "name": "id", "in": "path", "required": true, "schema": { "type": "string", "pattern": "^a\\\\_" } },
        { "name": "id", "in": "query", "required": true, "schema": { "type": "string" } }
      ] },
      "put": { "operationId": "putPet", "requestBody": { "required": true,
        "content": { "application/json": { "schema": { "$ref": "#/components/schemas/Pet" } } } } }
    } }
  }`) as OpenApiDoc
  const before = JSON.stringify(doc)
  const result = glyphsFromOpenApi(doc, options)
  captureWarnings(() => result.map((glyph) => glyph.inputSchema.safeParse({})))
  assert.equal(JSON.stringify(doc), before)
  assert.deepEqual(
    result.map((glyph) => glyph.card.id),
    [
      '56d430ee204bf59aab5dc19a20f2cd757e5da0d591654ad87ef34fb163760660',
      '0719d7d1bb178e85225d490030b9f439698ec7f0c8abd7357f3c26aa926f1e8a',
    ],
  )
})

test('a plain body may leave out its required readOnly members', () => {
  const operation = {
    parameters: [{ name: 'p', in: 'query', required: true, schema: { readOnly: true } }],
    ...jsonBody({
      type: 'object',
      required: ['id', 'name', 'owner'],
      properties: {
        id: { type: 'string', readOnly: true },
        name: { type: 'string' },
        owner: {
          type: 'object',
          required: ['id', 'mail'],
          properties: { id: { type: 'string', readOnly: true }, mail: { type: 'string' } },
        },
      },
    }),
  }
  const doc = docOf({ '/p': post('op', operation) })
  for (const inputValidation of ['schema', 'basic'] as const) {
    const [glyph] = glyphsFromOpenApi(doc, { ...options, inputValidation })
    const ok = (input: unknown) => glyph.inputSchema.safeParse(input).success
    assert.equal(ok({ p: 1, body: { name: 'n', owner: { mail: 'm' } } }), true, inputValidation)
    assert.equal(ok({ p: 1, body: { name: 'n', owner: {} } }), false, inputValidation)
    assert.equal(ok({ p: 1, body: { owner: { mail: 'm' } } }), false, inputValidation)
    assert.equal(ok({ body: { name: 'n', owner: { mail: 'm' } } }), false, inputValidation)
    // The signed card still says what the document says.
    const { body } = (glyph.card.input as { properties: { body: { required: string[] } } })
      .properties
    assert.deepEqual(body.required, ['id', 'name', 'owner'])
  }
})

test('readOnly is found when required sits in another part of an allOf', () => {
  const id = { type: 'string', readOnly: true }
  for (const body of [
    { required: ['id', 'name'], allOf: [{ properties: { id } }] },
    { properties: { id }, allOf: [{ required: ['id', 'name'] }] },
    { allOf: [{ properties: { id } }, { allOf: [{ required: ['id', 'name'] }] }] },
  ]) {
    const schema = validatorFor(jsonBody(body))
    assert.equal(schema.safeParse({ body: { name: 'n' } }).success, true, JSON.stringify(body))
    assert.equal(schema.safeParse({ body: {} }).success, false, JSON.stringify(body))
  }
})

test('a required readOnly member is only required in responses', () => {
  const example = { id: 'x', required: ['id'], properties: { id: { readOnly: true } } }
  const schema = validatorFor(
    jsonBody({
      allOf: [
        {
          type: 'object',
          required: ['id', 'kind'],
          properties: { id: { type: 'string', readOnly: true }, kind: { type: 'string' } },
        },
        { type: 'object', properties: { name: { type: 'string' }, copy: { enum: [example] } } },
      ],
    }),
  )
  assert.equal(schema.safeParse({ body: { kind: 'a', name: 'x' } }).success, true)
  assert.equal(schema.safeParse({ body: { name: 'x' } }).success, false)
  assert.equal(schema.safeParse({ body: { kind: 'a', id: 1 } }).success, false)
  // Values are data, even when they look like a schema.
  assert.equal(schema.safeParse({ body: { kind: 'a', copy: example } }).success, true)
})
