import assert from 'node:assert/strict'
import test from 'node:test'
import { acceptsNoMore, describeGrowth } from '../src/growth.js'

const object = (properties: object, extra: object = {}) => ({
  type: 'object',
  properties,
  ...extra,
})
const closed = { additionalProperties: false }

const grows: [string, unknown, unknown][] = [
  ['a new input in a closed schema', object({ a: {}, b: {} }, closed), object({ a: {} }, closed)],
  ['undeclared inputs become allowed', object({ a: {} }), object({ a: {} }, closed)],
  ['another type', { type: ['string', 'null'] }, { type: 'string' }],
  ['a value outside the list', { enum: ['a', 'b'] }, { enum: ['a'] }],
  ['the list of values disappears', { type: 'string' }, { enum: ['a'] }],
  ['a higher limit', { type: 'integer', maximum: 100 }, { type: 'integer', maximum: 10 }],
  [
    'a limit becomes inclusive',
    { type: 'number', minimum: 0 },
    { type: 'number', exclusiveMinimum: 0 },
  ],
  ['a longer text', { type: 'string', maxLength: 9 }, { type: 'string', maxLength: 8 }],
  ['a pattern disappears', { type: 'string' }, { type: 'string', pattern: '^/safe/' }],
  ['a required input becomes optional', object({}), object({}, { required: ['confirm'] })],
  [
    'deep inside a list',
    { type: 'array', items: {} },
    { type: 'array', items: { type: 'string' } },
  ],
  ['another alternative', { anyOf: [{ type: 'string' }, { type: 'null' }] }, { type: 'string' }],
  [
    'behind a reference',
    { $ref: '#/$defs/x', $defs: { x: { type: ['string', 'null'] } } },
    { type: 'string' },
  ],
  [
    'same reference, other definition',
    { $ref: '#/$defs/x', $defs: { x: {} } },
    { $ref: '#/$defs/x', $defs: { x: { type: 'string' } } },
  ],
  ['a reference outside the schema', { $ref: 'https://example.com/x' }, { type: 'string' }],
  ['a condition disappears', { type: 'string' }, { type: 'string', not: { const: 'rm' } }],
  [
    'a property named like an annotation',
    object({ description: {} }),
    object({ description: { type: 'string' } }),
  ],
  [
    'a property named __proto__',
    JSON.parse('{"properties":{"__proto__":{}}}'),
    JSON.parse('{"properties":{"__proto__":{"type":"string"}}}'),
  ],
]

const same: [string, unknown, unknown][] = [
  [
    'only the description',
    { type: 'string', description: 'new' },
    { type: 'string', description: 'old' },
  ],
  ['key order', { type: 'string', maxLength: 1 }, { maxLength: 1, type: 'string' }],
  ['fewer values', { enum: ['a'] }, { enum: ['a', 'b'] }],
  ['a list of values where any text was fine', { enum: ['a'] }, { type: 'string' }],
  ['one alternative less', { type: 'string' }, { anyOf: [{ type: 'string' }, { type: 'null' }] }],
  ['integers where numbers were fine', { type: 'integer' }, { type: 'number' }],
  ['a new required input in an open schema', object({ a: {} }, { required: ['a'] }), object({})],
  ['a closed schema', object({ a: {} }, closed), object({ a: {} })],
  [
    'the reference written out',
    { type: 'string' },
    { $ref: '#/$defs/x', $defs: { x: { type: 'string' } } },
  ],
]

for (const [name, now, before] of grows) {
  test(`growth: ${name}`, () => assert.equal(acceptsNoMore(now, before), false))
}
for (const [name, now, before] of same) {
  test(`no growth: ${name}`, () => assert.equal(acceptsNoMore(now, before), true))
}

test('a recursive schema ends', () => {
  const tree = (type: string) => ({
    $ref: '#/$defs/n',
    $defs: { n: object({ v: { type }, next: { $ref: '#/$defs/n' } }) },
  })
  assert.equal(acceptsNoMore(tree('string'), tree('string')), true)
  assert.equal(acceptsNoMore(tree('string'), tree('number')), false)
})

test('the explanation names what changed', () => {
  assert.deepEqual(
    describeGrowth(
      object({ path: { type: 'string' }, bcc: { type: 'string' } }, closed),
      object({ path: { type: 'string', pattern: '^/safe/' } }, { ...closed, required: ['path'] }),
    ),
    ['accepts more in "path"', 'accepts a new input "bcc"', 'no longer requires "path"'],
  )
})
