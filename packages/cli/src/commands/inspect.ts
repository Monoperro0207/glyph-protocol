import { GlyphClient } from '@glyphp/client'
import { verifyGlyph } from '@glyphp/core'
import type { GlyphCard, HandshakeResponse } from '@glyphp/types'
import { safeText } from '../terminal-safe.js'

/** Connects to a Glyph server and renders its lexicon, or one glyph card. */
export async function runInspect(
  url: string,
  glyphName?: string,
  authToken?: string,
): Promise<string> {
  const client = new GlyphClient({ baseUrl: url, authToken })
  if (glyphName) {
    const card = await client.getCard(glyphName, 'rich')
    return formatCard(card)
  }
  const handshake = await client.connect()
  return formatOverview(url, handshake)
}

/** Renders a server's handshake response — protocol info and the lexicon. */
export function formatOverview(url: string, handshake: HandshakeResponse): string {
  const lines = [
    `Glyph server  ${safeText(url)}`,
    `protocol ${safeText(handshake.protocolVersion)}  ·  server ${safeText(handshake.serverVersion)}  ·  ${handshake.lexicon.length} glyph(s)`,
  ]
  if (handshake.lexicon.length === 0) {
    lines.push('', '  (no glyphs registered)')
    return lines.join('\n')
  }
  lines.push('')
  for (const g of [...handshake.lexicon].sort((a, b) => a.name.localeCompare(b.name))) {
    lines.push(`  [${safeText(g.riskTier)}] ${safeText(g.name)} — ${safeText(g.intent)}`)
    if (g.tags.length) lines.push(`            tags: ${g.tags.map(safeText).join(', ')}`)
  }
  return lines.join('\n')
}

/** Renders one glyph card, including whether its signature verifies. */
export function formatCard(card: GlyphCard): string {
  const c = card.cost
  return [
    `${safeText(card.name)}  (${safeText(String(card.id).slice(0, 12))}…)`,
    `  intent:       ${safeText(card.intent)}`,
    `  provider:     ${safeText(card.provider)}`,
    `  risk:         ${safeText(c.riskTier)} · latency ${safeText(c.latency)} · ${c.sideEffects ? 'side effects' : 'no side effects'} · ${c.reversible ? 'reversible' : 'irreversible'}`,
    `  confirmation: ${c.requiresConfirmation ? 'required' : 'not required'}`,
    `  tags:         ${card.tags.map(safeText).join(', ') || '—'}`,
    `  signature:    ${verifyGlyph(card) ? 'OK' : 'INVALID'}`,
  ].join('\n')
}
