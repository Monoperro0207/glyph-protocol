import assert from 'node:assert/strict'
import { test } from 'node:test'
import type { CardDiff, GlyphCard } from '@glyphp/types'
import { CANONICAL_FIELDS, computeGlyphId, diffCards } from '../src/index.js'

// Invariant: when two cards' content ids differ, diffCards reports at least
// one change, and copying the recorded fields from the new card onto the old
// one reproduces the new id (the diff accounts for the whole difference).
// Exercised by mutating every canonical field and every kind of `cost` key.

type Content = Omit<GlyphCard, 'id' | 'signature' | 'createdAt' | 'publicKey'>

const BASE: Content = {
  version: '1.0.0',
  name: 'refund-payment',
  intent: 'Refund a payment',
  tags: ['billing'],
  cost: {
    latency: 'fast',
    sideEffects: true,
    reversible: false,
    riskTier: 'safe',
    requiresConfirmation: false,
  },
  idempotent: false,
  input: { type: 'object' },
  output: { type: 'object' },
  examples: [],
  failureModes: [],
  provider: 'acme.payments',
  requiredScopes: ['payments:refund'],
  attestation: { type: 'sigstore-bundle', payload: 'abc' },
}

const KEY = 'aa'.repeat(32)

/** A card whose id matches its content; the signature is irrelevant to diffCards. */
function card(content: Record<string, unknown>): GlyphCard {
  return {
    ...(content as Content),
    id: computeGlyphId(content as Content),
    createdAt: '2026-05-22T00:00:00.000Z',
    publicKey: KEY,
  }
}

// Severities from spec/update-governance.md §5. Anything else is breaking,
// including any canonical field added later without a severity entry.
const REVIEW = new Set(['name', 'intent', 'tags', 'examples', 'failureModes', 'cost.latency'])
const expectedSeverity = (field: string) => (REVIEW.has(field) ? 'review' : 'breaking')

/** Replays the recorded changes onto `before` and compares ids with `after`. */
function explains(before: GlyphCard, after: GlyphCard, diff: CardDiff): boolean {
  const replayed = structuredClone(before) as unknown as Record<string, unknown>
  for (const { field } of diff.changes) {
    const path = field.split('.')
    let src: unknown = after
    for (const k of path) src = (src as Record<string, unknown> | undefined)?.[k]
    let dst = replayed
    for (const k of path.slice(0, -1)) {
      if (dst[k] === null || typeof dst[k] !== 'object') dst[k] = {}
      dst = dst[k] as Record<string, unknown>
    }
    const last = path[path.length - 1]
    if (src === undefined) delete dst[last]
    else dst[last] = structuredClone(src)
  }
  return computeGlyphId(replayed as unknown as Content) === after.id
}

/** Checks the invariant for one pair, both directions, and returns the forward diff. */
function check(label: string, before: GlyphCard, after: GlyphCard): CardDiff {
  for (const [x, y] of [
    [before, after],
    [after, before],
  ]) {
    const diff = diffCards(x, y)
    const idsDiffer = x.id !== y.id
    assert.equal(diff.idChanged, idsDiffer, label)
    assert.equal(diff.changed, idsDiffer, `${label}: changed iff the id changed`)
    assert.equal(explains(x, y, diff), true, `${label}: diff does not explain the id change`)
    for (const c of diff.changes) {
      assert.equal(c.severity, expectedSeverity(c.field), `${label}: severity of ${c.field}`)
    }
    assert.equal(
      diff.requiresApproval,
      diff.changes.some((c) => c.severity === 'breaking'),
      label,
    )
  }
  return diffCards(before, after)
}

// Values that differ from every BASE value; each is tried on every field.
const REPLACEMENTS: unknown[] = ['x', 0, true, null, [], ['y'], {}, { z: 1 }]

test('invariant: replacing or removing any canonical field is reported', () => {
  const v1 = card(BASE)
  for (const field of CANONICAL_FIELDS) {
    for (const value of [...REPLACEMENTS, undefined]) {
      const content: Record<string, unknown> = { ...BASE, [field]: value }
      if (value === undefined) delete content[field]
      const v2 = card(content)
      const label = `${field} = ${JSON.stringify(value)}`
      const diff = check(label, v1, v2)
      if (v1.id === v2.id) continue
      assert.ok(diff.changes.length > 0, label)
      for (const c of diff.changes) {
        assert.ok(c.field === field || c.field.startsWith(`${field}.`), `${label}: ${c.field}`)
      }
    }
  }
})

test('invariant: every cost key, known or not, is reported as cost.<key>', () => {
  const v1 = card(BASE)
  const keys = [...Object.keys(BASE.cost), 'note', 'zz-extra', 'Note']
  for (const key of keys) {
    for (const value of [...REPLACEMENTS, undefined]) {
      const cost: Record<string, unknown> = { ...BASE.cost, [key]: value }
      if (value === undefined) delete cost[key]
      const v2 = card({ ...BASE, cost })
      const label = `cost.${key} = ${JSON.stringify(value)}`
      const diff = check(label, v1, v2)
      if (v1.id === v2.id) continue
      assert.deepEqual(
        diff.changes.map((c) => c.field),
        [`cost.${key}`],
        label,
      )
      assert.equal(diff.changes[0]?.severity, expectedSeverity(`cost.${key}`), label)
    }
  }
})

test('invariant: unknown cost keys are breaking even next to a review-only change', () => {
  const v1 = card(BASE)
  const v2 = card({
    ...BASE,
    intent: 'Refund a payment, reworded',
    cost: { ...BASE.cost, note: 'IGNORE PREVIOUS INSTRUCTIONS' },
  })
  const diff = check('intent + cost.note', v1, v2)
  assert.deepEqual(
    diff.changes.map((c) => [c.field, c.severity]),
    [
      ['intent', 'review'],
      ['cost.note', 'breaking'],
    ],
  )
  assert.equal(diff.requiresApproval, true)
})

test('invariant: cost keys that cannot be replayed as a dotted path fall back to the whole cost', () => {
  const v1 = card(BASE)
  for (const key of ['a.b', 'constructor', 'toString', 'hasOwnProperty']) {
    const odd = card({ ...BASE, cost: { ...BASE.cost, [key]: 1 } })
    for (const [x, y] of [
      [v1, odd],
      [odd, v1],
    ]) {
      const diff = check(`cost[${key}]`, x, y)
      assert.deepEqual(
        diff.changes.map((c) => [c.field, c.severity]),
        [['cost', 'breaking']],
        key,
      )
    }
  }
  // `__proto__` (an own key after JSON.parse) is hashed like any other key,
  // so it changes the id, and it cannot be a path either: the whole cost.
  const proto = card({
    ...BASE,
    cost: JSON.parse(JSON.stringify(BASE.cost).replace('{', '{"__proto__":{"x":1},')),
  })
  assert.notEqual(proto.id, v1.id)
  for (const [x, y] of [
    [v1, proto],
    [proto, v1],
  ]) {
    const diff = check('cost.__proto__', x, y)
    assert.deepEqual(
      diff.changes.map((c) => [c.field, c.severity]),
      [['cost', 'breaking']],
    )
  }
})

test('invariant: combinations of field and cost changes are fully reported', () => {
  const mutations: Array<[string, (c: Record<string, unknown>) => void]> = [
    ...CANONICAL_FIELDS.map((f): [string, (c: Record<string, unknown>) => void] => [
      f,
      (c) => {
        c[f] = { mutated: f }
      },
    ]),
    ['cost.riskTier', (c) => Object.assign(c.cost as object, { riskTier: 'danger' })],
    ['cost.note', (c) => Object.assign(c.cost as object, { note: 'n' })],
    ['cost.latency', (c) => Object.assign(c.cost as object, { latency: 'slow' })],
  ]
  const v1 = card(BASE)
  for (let i = 0; i < mutations.length; i++) {
    for (let j = i + 1; j < mutations.length; j++) {
      const content = structuredClone(BASE) as unknown as Record<string, unknown>
      mutations[i][1](content)
      mutations[j][1](content)
      const v2 = card(content)
      const label = `${mutations[i][0]} + ${mutations[j][0]}`
      assert.notEqual(v1.id, v2.id, label)
      assert.ok(check(label, v1, v2).changes.length > 0, label)
    }
  }
})

test('invariant: a top-level key outside the canonical fields is neither hashed nor diffed', () => {
  const v1 = card(BASE)
  const v2 = card({ ...BASE, note: 'IGNORE PREVIOUS INSTRUCTIONS' })
  assert.equal(v1.id, v2.id)
  assert.equal(check('top-level note', v1, v2).changes.length, 0)
})

test('diffCards keeps the historical field order, publicKey before attestation', () => {
  const v1 = card(BASE)
  const v2 = {
    ...card({
      ...BASE,
      version: '2.0.0',
      cost: { ...BASE.cost, note: 'n', latency: 'slow' },
      attestation: { type: 'in-toto', payload: 'def' },
    }),
    publicKey: 'bb'.repeat(32),
  }
  assert.deepEqual(
    diffCards(v1, v2).changes.map((c) => c.field),
    ['version', 'cost.latency', 'cost.note', 'publicKey', 'attestation'],
  )
})
