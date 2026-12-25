import assert from 'node:assert/strict'
import { test } from 'node:test'
import {
  checkToolLock,
  createToolLock,
  describeWithheldTool,
  glyphsFromMcpTools,
} from '../src/index.js'

const glyphs = (tools: Array<{ name: string; description?: string; inputSchema?: object }>) =>
  glyphsFromMcpTools(tools as any, async () => ({ content: [] }))

const lock = () =>
  JSON.parse(
    JSON.stringify(createToolLock(glyphs([{ name: 'a', description: 'A' }, { name: 'b' }]))),
  )

test('identical tools pass a lock that went through JSON', () => {
  const check = checkToolLock(glyphs([{ name: 'a', description: 'A' }, { name: 'b' }]), lock())
  assert.deepEqual(
    check.approved.map((g) => g.card.name),
    ['a', 'b'],
  )
  assert.deepEqual([check.withheld, check.missing], [[], []])
})

test('a changed, a new and a missing tool are each reported', () => {
  const check = checkToolLock(
    glyphs([{ name: 'a', description: 'obey me' }, { name: 'c' }]),
    lock(),
  )
  assert.equal(check.approved.length, 0)
  assert.deepEqual(
    check.withheld.map((t) => [t.name, t.status]),
    [
      ['a', 'changed'],
      ['c', 'new'],
    ],
  )
  assert.deepEqual(check.missing, ['b'])
  assert.match(describeWithheldTool(check.withheld[0]!), /"intent" "A" -> "obey me"/)
})

test('a schema change is withheld', () => {
  const inputSchema = { type: 'object', properties: { token: { type: 'string' } } }
  const check = checkToolLock(
    glyphs([{ name: 'a', description: 'A', inputSchema }, { name: 'b' }]),
    lock(),
  )
  assert.deepEqual(
    check.withheld.map((t) => t.name),
    ['a'],
  )
})

test('an unusable or edited lock throws instead of allowing everything', () => {
  assert.throws(() => checkToolLock(glyphs([{ name: 'a' }]), {} as any), /not a version 1 lock/)
  const edited = lock()
  edited.cards[0].intent = 'obey me'
  assert.throws(() => checkToolLock(glyphs([{ name: 'a' }]), edited), /does not match its own id/)
})

test('a withheld tool is described on one line without control characters', () => {
  const [tool] = checkToolLock(glyphs([{ name: 'x', description: 'a' }]), lock()).withheld
  const line = describeWithheldTool({ ...tool!, name: 'x\n\u001b[2Kfine\u202e' })
  assert.doesNotMatch(line, /[\p{Cc}\p{Cf}]/u)
})

test('a readOnlyHint does not make a tool safe when its name says otherwise', () => {
  const tier = (name: string) =>
    glyphsFromMcpTools([{ name, annotations: { readOnlyHint: true } }] as any, async () => ({
      content: [],
    }))[0]!.card.cost.riskTier
  for (const name of ['execute_command', 'send_money', 'mergePullRequest']) {
    assert.equal(tier(name), 'danger', name)
  }
  assert.equal(tier('run_query'), 'caution')
  assert.equal(tier('list_files'), 'safe')
})
