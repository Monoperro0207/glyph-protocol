import assert from 'node:assert/strict'
import { test } from 'node:test'
import { fromLexicon, glyphsAsVercelAiTools, type VercelAiTool } from '../src/index.js'

// The lexicon is not signed, so a server chooses these names freely. The result
// is keyed by them, and assigning to `__proto__` replaces the prototype.
const lexicon = ['__proto__', 'constructor', 'send'].map((name) => ({
  id: name,
  name,
  intent: name,
  tags: [],
  riskTier: 'safe' as const,
}))
const client = {
  async getLexicon() {
    return lexicon
  },
  async getCard(name: string) {
    return { name, intent: name, input: { type: 'object' }, signature: 'verified by the client' }
  },
}

async function check(build: () => Promise<Record<string, VercelAiTool>>) {
  const warnings: string[] = []
  const realWarn = console.warn
  console.warn = (...args: unknown[]) => void warnings.push(args.join(' '))
  try {
    const tools = await build()
    assert.equal(Object.getPrototypeOf(tools), Object.prototype)
    assert.deepEqual(Object.keys(tools), ['constructor', 'send'])
    assert.equal(tools.description, undefined, 'nothing is inherited from a tool')
    assert.equal(warnings.length, 1)
    assert.match(warnings[0], /"__proto__" is not exposed/)
  } finally {
    console.warn = realWarn
  }
}

test('glyphsAsVercelAiTools does not let a tool name replace the prototype', async () => {
  await check(() => glyphsAsVercelAiTools(client as any))
})

test('fromLexicon does not let a tool name replace the prototype', async () => {
  await check(async () => fromLexicon(client as any, lexicon))
})
