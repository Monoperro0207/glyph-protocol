import assert from 'node:assert/strict'
import { test } from 'node:test'
import { CANONICAL_FIELDS, computeGlyphId, diffCards } from '@glyphp/core'
import type { GlyphCard } from '@glyphp/types'
import { diffExplainsContent } from '../src/index.js'

// The core invariant checked against the client's oracle: for any change to a
// canonical field or a `cost` key, diffCards(before, after) is non-empty and
// diffExplainsContent accepts it, so no honest update is ever "unexplained".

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

function card(content: Record<string, unknown>): GlyphCard {
  return {
    ...(content as Content),
    id: computeGlyphId(content as Content),
    createdAt: '2026-05-22T00:00:00.000Z',
    publicKey: 'aa'.repeat(32),
  }
}

const REVIEW = new Set(['name', 'intent', 'tags', 'examples', 'failureModes', 'cost.latency'])
const VALUES: unknown[] = ['x', 0, true, null, [], {}, { z: 1 }, undefined]

function variants(): Array<[string, GlyphCard]> {
  const out: Array<[string, GlyphCard]> = []
  for (const field of CANONICAL_FIELDS) {
    for (const value of VALUES) {
      const content: Record<string, unknown> = { ...BASE, [field]: value }
      if (value === undefined) delete content[field]
      out.push([`${field} = ${JSON.stringify(value)}`, card(content)])
    }
  }
  const costKeys = [...Object.keys(BASE.cost), 'note', 'zz-extra', 'a.b', 'constructor', 'toString']
  for (const key of costKeys) {
    for (const value of VALUES) {
      const cost: Record<string, unknown> = { ...BASE.cost, [key]: value }
      if (value === undefined) delete cost[key]
      out.push([`cost[${key}] = ${JSON.stringify(value)}`, card({ ...BASE, cost })])
    }
  }
  return out
}

test('diffExplainsContent accepts diffCards for every canonical field and cost key change', () => {
  const v1 = card(BASE)
  let checked = 0
  for (const [label, v2] of variants()) {
    for (const [x, y] of [
      [v1, v2],
      [v2, v1],
    ]) {
      const diff = diffCards(x, y)
      if (x.id === y.id) {
        assert.equal(diff.changes.length, 0, label)
        continue
      }
      checked++
      assert.ok(diff.changes.length > 0, `${label}: empty diff for a content change`)
      assert.equal(diffExplainsContent(x, y, diff), true, `${label}: unexplained`)
      for (const c of diff.changes) {
        assert.equal(
          c.severity,
          REVIEW.has(c.field) ? 'review' : 'breaking',
          `${label}: ${c.field}`,
        )
      }
    }
  }
  assert.ok(checked > 100, `only ${checked} content changes exercised`)
})
