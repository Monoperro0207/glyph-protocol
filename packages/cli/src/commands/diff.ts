import { diffCards } from '@glyphp/core'
import type { CardDiff, GlyphCard } from '@glyphp/types'
import { safeText } from '../terminal-safe.js'
import { loadCard } from './verify.js'

export interface DiffResult {
  ok: boolean
  report: string
}

/**
 * Loads two glyph cards (each a file path or an `http(s)` URL) and classifies
 * how they differ. `ok` is false when the diff carries a breaking change, so
 * `glyph diff-card` can gate CI on an un-reviewed tool update. With `strict` it
 * is false on any change: rewritten descriptions are not breaking for callers,
 * but the model reads them, so they can carry injected instructions.
 */
export async function runDiffCard(
  oldSource: string,
  newSource: string,
  options: { strict?: boolean } = {},
): Promise<DiffResult> {
  const [approved, next] = await Promise.all([loadCard(oldSource), loadCard(newSource)])
  const diff = diffCards(approved, next)
  const ok = options.strict ? !diff.changed : !diff.requiresApproval
  return { ok, report: formatDiff(approved, next, diff) }
}

/** Renders a CardDiff as a human-readable report. */
export function formatDiff(approved: GlyphCard, next: GlyphCard, diff: CardDiff): string {
  const lines = [
    `Comparing ${approved.name ? safeText(approved.name) : '(unnamed card)'}`,
    `  old id: ${safeText(approved.id)}`,
    `  new id: ${safeText(next.id)}`,
    '',
  ]

  if (!diff.changed) {
    lines.push('  no differences — the cards are identical', 'PASS')
    return lines.join('\n')
  }

  // Field names (any `cost.<key>`) and values come from the cards: escaped.
  const fields = diff.changes.map((c) => safeText(c.field))
  const width = Math.max(...fields.map((f) => f.length))
  diff.changes.forEach((c, i) => {
    const tag = c.severity === 'breaking' ? 'BREAKING' : 'review  '
    lines.push(`  ${(fields[i] ?? '').padEnd(width)}  ${tag}  ${fmt(c.before)} -> ${fmt(c.after)}`)
  })

  lines.push(
    '',
    `  id changed:   ${diff.idChanged ? 'yes' : 'no'}`,
    `  key changed:  ${diff.keyChanged ? 'yes' : 'no'}`,
    diff.requiresApproval
      ? 'REQUIRES APPROVAL — breaking changes present, re-approval needed'
      : 'REVIEW — descriptive changes only, no breaking change. The model reads this text: check it for instructions',
  )
  return lines.join('\n')
}

/** Compact one-line rendering of a field value for the report. */
function fmt(value: unknown): string {
  if (value === undefined) return '(absent)'
  const s = safeText(typeof value === 'string' ? value : JSON.stringify(value))
  return s.length > 60 ? `${s.slice(0, 57)}...` : s
}
