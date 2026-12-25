import { computeGlyphId, diffCards, sanitize } from '@glyphp/core'
import type { GlyphDefinition } from '@glyphp/server'
import type { CardDiff, GlyphCard } from '@glyphp/types'

/**
 * The tool definitions a person approved for one MCP server. An MCP server can
 * change a tool's description or schema at any time, and a bridge that signs
 * whatever it is handed gives the new text a valid signature. The lock is what
 * the bridge compares against before it signs.
 */
export interface McpToolLock {
  lockVersion: 1
  approvedAt: string
  /** The approved cards, unsigned; ids cover name, text, schemas and cost. */
  cards: GlyphCard[]
}

export interface WithheldTool {
  name: string
  /** `new`: not in the lock. `changed`: differs from the approved card. */
  status: 'new' | 'changed'
  diff?: CardDiff
}

export interface ToolLockCheck {
  /** Tools identical to what was approved: the only ones to register. */
  approved: GlyphDefinition<any, any>[]
  withheld: WithheldTool[]
  /** Approved tools the server no longer offers. */
  missing: string[]
}

/** Records the current definitions as approved. Call it after a person reviewed them. */
export function createToolLock(glyphs: GlyphDefinition<any, any>[]): McpToolLock {
  return {
    lockVersion: 1,
    approvedAt: new Date().toISOString(),
    cards: glyphs.map((g) => g.card),
  }
}

/**
 * Compares the definitions an MCP server offers now with the approved ones.
 * Throws when the lock is not usable, so a damaged file never reads as "no
 * restrictions".
 *
 * This covers the definitions only. A server whose code changed behind an
 * identical definition passes.
 */
export function checkToolLock(
  glyphs: GlyphDefinition<any, any>[],
  lock: McpToolLock,
): ToolLockCheck {
  if (lock?.lockVersion !== 1 || !Array.isArray(lock.cards)) {
    throw new Error('MCP tool lock is not a version 1 lock')
  }
  const locked = new Map<string, GlyphCard>()
  for (const card of lock.cards) {
    if (computeGlyphId(card) !== card.id) {
      throw new Error(`MCP tool lock entry "${card.name}" does not match its own id`)
    }
    locked.set(card.name, card)
  }

  const approved: GlyphDefinition<any, any>[] = []
  const withheld: WithheldTool[] = []
  const offered = new Set<string>()
  for (const glyph of glyphs) {
    const { card } = glyph
    offered.add(card.name)
    const before = locked.get(card.name)
    if (!before) withheld.push({ name: card.name, status: 'new' })
    else if (before.id === card.id) approved.push(glyph)
    else {
      withheld.push({ name: card.name, status: 'changed', diff: diffCards(before, card) })
    }
  }
  return { approved, withheld, missing: [...locked.keys()].filter((name) => !offered.has(name)) }
}

/** One line per withheld tool, safe to print: provider text is cleaned and quoted. */
export function describeWithheldTool(tool: WithheldTool): string {
  const name = quote(tool.name)
  if (tool.status === 'new') return `${name}: new tool, never approved`
  const changes = (tool.diff?.changes ?? []).map(
    (c) => `${quote(c.field)} ${quote(c.before)} -> ${quote(c.after)}`,
  )
  return `${name}: changed since approval: ${changes.join('; ')}`
}

function quote(value: unknown): string {
  const text = JSON.stringify(sanitize(value).value) ?? '(absent)'
  return text.length > 200 ? `${text.slice(0, 200)}…` : text
}
