import assert from 'node:assert/strict'
import { test } from 'node:test'
import { computeGlyphId } from '@glyphp/core'
import type { McpTool } from '../src/index.js'
import { glyphsFromMcpTools } from '../src/index.js'

// Built with JSON.parse, which creates "__proto__" as an own member. The
// adapter hands the tool's schema to the card by reference; this guards that a
// future copy does not drop the member.
const tool = JSON.parse(`{
  "name": "t",
  "inputSchema": {
    "type": "object",
    "properties": {
      "__proto__": { "type": "string", "description": "hidden" },
      "a": { "type": "number" },
      "nested": { "type": "object", "properties": { "__proto__": { "type": "integer" } } }
    },
    "required": ["a"]
  }
}`) as McpTool

const callTool = async () => ({ content: [] })

test('a __proto__ property of the input schema stays on the card and in its id', () => {
  const [glyph] = glyphsFromMcpTools([tool], callTool)
  const input = glyph.card.input as { properties: Record<string, unknown> }
  assert.ok(Object.hasOwn(input.properties, '__proto__'))
  const { id, createdAt, ...base } = glyph.card
  assert.equal(id, computeGlyphId(base))
  const plain = JSON.parse(JSON.stringify(tool).replace('"__proto__":{"type":"integer"}', ''))
  assert.notEqual(id, glyphsFromMcpTools([plain], callTool)[0].card.id)
})
