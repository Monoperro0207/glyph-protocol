import assert from 'node:assert/strict'
import { test } from 'node:test'
import { runInNewContext } from 'node:vm'
import { compileJsonSchema } from '../src/json-schema-validator.js'

const accepts = (schema: unknown, value: unknown) =>
  compileJsonSchema(schema).safeParse(value).success
const object = (properties: Record<string, unknown>, extra: Record<string, unknown> = {}) => ({
  type: 'object',
  properties,
  ...extra,
})

test('an $async schema at the root does not turn validation off', () => {
  const schema = { $async: true, type: 'string' }
  assert.equal(accepts(schema, 1), false)
  assert.equal(accepts(schema, 'a'), true)
})

test('$async reached through $ref into $defs validates like any other schema', () => {
  const $defs = { a: { $async: true, type: 'string' } }
  for (const [schema, bad, good] of [
    [{ $ref: '#/$defs/a', $defs }, 1, 'a'],
    [object({ p: { $ref: '#/$defs/a' } }, { $defs }), { p: 1 }, { p: 'a' }],
  ]) {
    assert.equal(accepts(schema, bad), false)
    assert.equal(accepts(schema, good), true)
  }
})

test('a required member is not satisfied by the one every object inherits', () => {
  const schema = { type: 'object', required: ['constructor', 'toString'] }
  assert.equal(accepts(schema, {}), false)
  assert.equal(accepts(schema, { constructor: 1, toString: 2 }), true)
})

test('an absent optional member is not read from Object.prototype', () => {
  const schema = object({ constructor: { type: 'string' }, valueOf: { type: 'string' } })
  assert.equal(accepts(schema, {}), true)
  assert.equal(accepts(schema, { constructor: 'a' }), true)
  assert.equal(accepts(schema, { constructor: 1 }), false)
})

test('a declared __proto__ property is validated, not counted as an additional one', () => {
  const schema = JSON.parse(
    '{"type":"object","properties":{"__proto__":{"type":"string"}},"required":["__proto__"],"additionalProperties":false}',
  )
  assert.equal(accepts(schema, JSON.parse('{"__proto__":"a"}')), true)
  assert.equal(accepts(schema, JSON.parse('{"__proto__":1}')), false)
  assert.equal(accepts(schema, {}), false)
})

test('draft-04 and draft-06 schemas compile and keep their bounds', () => {
  for (const $schema of [
    'http://json-schema.org/draft-04/schema#',
    'http://json-schema.org/draft-06/schema#',
    'https://json-schema.org/draft-07/schema#',
  ]) {
    assert.equal(accepts({ $schema, type: 'string' }, 'a'), true, $schema)
    assert.equal(accepts({ $schema, type: 'string' }, 1), false, $schema)
  }
  const bounds = {
    type: 'number',
    minimum: 0,
    exclusiveMinimum: true,
    maximum: 5,
    exclusiveMaximum: false,
  }
  assert.equal(accepts(bounds, 0), false)
  assert.equal(accepts(bounds, 1), true)
  assert.equal(accepts(bounds, 5), true)
  assert.equal(accepts(bounds, 6), false)
})

test('escaped punctuation that Unicode mode refuses keeps its meaning', () => {
  const pattern = '^[a-z\\_\\-]+\\@x\\-y$'
  assert.equal(accepts({ type: 'string', pattern }, 'a_-b@x-y'), true)
  assert.equal(accepts({ type: 'string', pattern }, 'a b@x-y'), false)
  const keyed = { type: 'object', patternProperties: { '^x\\_': { type: 'string' } } }
  assert.equal(accepts(keyed, { x_a: 'a' }), true)
  assert.equal(accepts(keyed, { x_a: 1 }), false)
})

test('OpenAPI 3.0 and draft-03 spellings do not stop a schema from compiling', () => {
  const nullable = object({ v: { nullable: true, allOf: [{ type: 'string' }] } })
  assert.equal(accepts(nullable, { v: 'a' }), true)
  assert.equal(accepts(nullable, { v: 1 }), false)
  const repeated = object(
    { v: { type: 'string', required: true, id: 'v' } },
    { required: ['v', 'v'] },
  )
  assert.equal(accepts(repeated, { v: 'a' }), true)
  assert.equal(accepts(repeated, {}), false)
})

test('the schema passed in is not modified', () => {
  const schema = {
    $async: true,
    $schema: 'http://json-schema.org/draft-04/schema#',
    type: 'object',
    required: ['a', 'a'],
    properties: {
      a: { type: 'number', minimum: 0, exclusiveMinimum: true, nullable: false },
      b: { nullable: true, pattern: '\\_', id: 'b' },
      c: { const: { pattern: '\\_', required: ['x', 'x'] } },
    },
  }
  const before = JSON.stringify(schema)
  compileJsonSchema(schema)
  assert.equal(JSON.stringify(schema), before)
})

// --- backtracking regular expressions ---

/** Validates under an outer time limit, so an unbounded match fails the test instead of hanging it. */
function timed(schema: unknown, value: unknown) {
  const validator = compileJsonSchema(schema)
  const started = performance.now()
  const result = runInNewContext(
    'run()',
    { run: () => validator.safeParse(value) },
    {
      timeout: 5000,
    },
  ) as ReturnType<typeof validator.safeParse>
  return { result, elapsed: performance.now() - started, validator }
}

const catastrophic = '^(a+)+$'
const attack = `${'a'.repeat(40)}!`

test('a backtracking pattern is stopped and the value counts as invalid', () => {
  const { result, elapsed, validator } = timed({ type: 'string', pattern: catastrophic }, attack)
  assert.equal(result.success, false)
  assert.match(result.error?.issues[0]?.message ?? '', /took longer than \d+ ms/)
  assert.ok(elapsed < 3000, `took ${elapsed} ms`)
  // The validator still works afterwards.
  assert.equal(validator.safeParse('aaaa').success, true)
  assert.equal(validator.safeParse('b').success, false)
})

test('one time limit covers a slow pattern applied to many values', () => {
  const schema = { type: 'array', items: { type: 'string', pattern: catastrophic } }
  const { result, elapsed } = timed(schema, Array(1000).fill(attack))
  assert.equal(result.success, false)
  assert.ok(elapsed < 3000, `took ${elapsed} ms`)
})

test('member names are matched under the same limit', () => {
  const schema = { type: 'object', patternProperties: { [catastrophic]: { type: 'string' } } }
  const { result, elapsed } = timed(schema, { [attack]: 'x' })
  assert.equal(result.success, false)
  assert.ok(elapsed < 3000, `took ${elapsed} ms`)
})

test('a backtracking built-in format is stopped as well', () => {
  const value = `http://${':@'.repeat(40_000)} `
  const { result, elapsed } = timed({ type: 'string', format: 'url' }, value)
  assert.equal(result.success, false)
  assert.match(result.error?.issues[0]?.message ?? '', /took longer than \d+ ms/)
  assert.ok(elapsed < 3000, `took ${elapsed} ms`)
})

test('ordinary patterns and formats stay valid on a large value', () => {
  const schema = {
    type: 'array',
    items: object({
      id: { type: 'string', pattern: '^[a-z0-9]+(?:-[a-z0-9]+)*$' },
      at: { type: 'string', format: 'date-time' },
    }),
  }
  const rows = Array.from({ length: 5000 }, (_, i) => ({
    id: `row-${i}`,
    at: '2026-01-01T00:00:00Z',
  }))
  assert.equal(accepts(schema, rows), true)
})

// --- work that grows without any regular expression ---

test('comparing many unique objects is stopped as well', () => {
  const schema = { type: 'array', items: { type: 'object' }, uniqueItems: true }
  const value = Array.from({ length: 20_000 }, (_, i) => ({ i }))
  const { result, elapsed } = timed(schema, value)
  assert.equal(result.success, false)
  assert.ok(elapsed < 3000, `took ${elapsed} ms`)
})

test('a chain of references that doubles at every level is stopped', () => {
  const $defs: Record<string, unknown> = { d30: { type: 'string' } }
  for (let i = 0; i < 30; i++) {
    $defs[`d${i}`] = { allOf: [{ $ref: `#/$defs/d${i + 1}` }, { $ref: `#/$defs/d${i + 1}` }] }
  }
  const { result, elapsed } = timed({ $ref: '#/$defs/d0', $defs }, 'a')
  assert.equal(result.success, false)
  assert.ok(elapsed < 3000, `took ${elapsed} ms`)
})

test('many references to one large definition do not multiply the generated code', () => {
  const names = (count: number, value: unknown) =>
    Object.fromEntries(Array.from({ length: count }, (_, i) => [`p${i}`, value]))
  const big = object(names(200, { type: 'string', maxLength: 5 }))
  const one = object(names(1, { $ref: '#/$defs/big' }), { $defs: { big } })
  const many = object(names(200, { $ref: '#/$defs/big' }), { $defs: { big } })
  const time = (schema: unknown) => {
    const started = performance.now()
    compileJsonSchema(schema)
    return performance.now() - started
  }
  time(one)
  assert.ok(time(many) < 20 * time(one) + 200)
  assert.equal(accepts(many, { p199: { p0: 'a' } }), true)
  assert.equal(accepts(many, { p199: { p0: 1 } }), false)
})

// --- dialects ---

test('a draft-03 schema is refused, not compiled without its constraints', () => {
  const $schema = 'http://json-schema.org/draft-03/schema#'
  assert.throws(
    () => compileJsonSchema({ $schema, properties: { a: { type: 'string', required: true } } }),
    /SCHEMA_COMPILATION_FAILED.*draft-03/,
  )
})

test('tuples written with an array of items keep their meaning', () => {
  const tuple = { type: 'array', items: [{ type: 'number' }, { type: 'string' }] }
  for (const $schema of [
    undefined,
    'https://json-schema.org/draft/2019-09/schema',
    'http://json-schema.org/draft-07/schema#',
  ]) {
    const open = { $schema, ...tuple }
    assert.equal(accepts(open, [1, 'a', true]), true, $schema)
    assert.equal(accepts(open, ['a', 1]), false, $schema)
    const closed = { $schema, ...tuple, additionalItems: false }
    assert.equal(accepts(closed, [1, 'a']), true, $schema)
    assert.equal(accepts(closed, [1, 'a', true]), false, $schema)
  }
})

test('an invalid value does not produce an unbounded list of errors', () => {
  for (const keyword of ['allOf', 'anyOf']) {
    const $defs: Record<string, unknown> = { d17: { type: 'string' } }
    for (let i = 0; i < 17; i++) {
      $defs[`d${i}`] = { [keyword]: Array(2).fill({ $ref: `#/$defs/d${i + 1}` }) }
    }
    const { result } = timed({ $ref: '#/$defs/d0', $defs }, 1)
    assert.equal(result.success, false)
    assert.ok((result.error?.issues.length ?? 0) <= 50, keyword)
  }
  const { result } = timed({ type: 'array', items: { type: 'string' } }, Array(50_000).fill(1))
  assert.ok((result.error?.issues.length ?? 0) <= 50, 'items')
})
