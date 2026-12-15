import { readFile } from 'node:fs/promises'
import { computeGlyphId, verifyGlyph } from '@glyphp/core'
import type { GlyphCard } from '@glyphp/types'
import { safeText } from '../terminal-safe.js'

export interface VerifyResult {
  ok: boolean
  report: string
}

/**
 * Loads a glyph card from a file path or an `http(s)` URL and checks its
 * content hash and signature.
 */
export async function runVerify(source: string): Promise<VerifyResult> {
  const card = await loadCard(source)

  const idOk = computeGlyphId(card) === card.id
  const sigOk = verifyGlyph(card)
  const ok = idOk && sigOk

  const report = [
    `Verifying ${card.name ? safeText(card.name) : '(unnamed card)'} — ${safeText(source)}`,
    `  content hash: ${idOk ? 'OK (id matches the canonical content)' : 'FAIL (id does not match the content)'}`,
    `  signature:    ${sigOk ? 'OK (verifies against the embedded public key)' : 'FAIL (missing or invalid)'}`,
    ok ? 'PASS' : 'FAIL',
  ].join('\n')

  return { ok, report }
}

/** Loads a glyph card from a file path or an `http(s)` URL. */
export async function loadCard(source: string): Promise<GlyphCard> {
  let raw: string
  if (/^https?:\/\//.test(source)) {
    const res = await fetch(source)
    if (!res.ok) throw new Error(`could not fetch ${safeText(source)}: HTTP ${res.status}`)
    raw = await res.text()
  } else {
    raw = await readFile(source, 'utf8')
  }
  try {
    return JSON.parse(raw) as GlyphCard
  } catch {
    throw new Error(`${safeText(source)} is not valid JSON`)
  }
}
