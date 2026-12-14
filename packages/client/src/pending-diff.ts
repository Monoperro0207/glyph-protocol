import { canonicalHash, computeGlyphId, diffCards } from '@glyphp/core'
import type { CardDiff, GlyphCard, Pin } from '@glyphp/types'
import type { PendingAuditEntry } from './audit-queue.js'

type CanonicalContent = Parameters<typeof computeGlyphId>[0]

/**
 * True when the field changes `diff` records account for the whole content
 * change from `before` to `after`.
 *
 * The card id hashes every canonical field, but `diffCards` only records the
 * fields it knows how to classify; inside `cost` it looks at five subfields,
 * so a new `cost.note` (or any key a future card format adds) changes the id
 * while the diff stays silent about it. To catch that, this replays the
 * recorded changes: it copies each recorded field (a top-level name or a
 * dotted path such as `cost.latency`) from `after` onto a copy of `before`,
 * hashes the result with `computeGlyphId`, and requires it to equal the hash
 * of `after`. Any residue is a change the diff did not explain.
 *
 * Both sides are hashed from content, so a card whose claimed `id` does not
 * match its content cannot make the check pass. Fields outside the id (such as
 * `publicKey`) never contribute; key changes are judged by `keyChanged`.
 */
export function diffExplainsContent(before: GlyphCard, after: GlyphCard, diff: CardDiff): boolean {
  const replayed = structuredClone(before) as unknown as Record<string, unknown>
  for (const change of diff.changes) {
    setPath(replayed, change.field.split('.'), getPath(after, change.field.split('.')))
  }
  return (
    computeGlyphId(replayed as unknown as CanonicalContent) ===
    computeGlyphId(after as unknown as CanonicalContent)
  )
}

function getPath(value: unknown, path: string[]): unknown {
  let cur = value
  for (const key of path) {
    if (cur === null || typeof cur !== 'object') return undefined
    cur = (cur as Record<string, unknown>)[key]
  }
  return structuredClone(cur)
}

function setPath(target: Record<string, unknown>, path: string[], value: unknown): void {
  let cur = target
  for (const key of path.slice(0, -1)) {
    const next = cur[key]
    if (next === null || typeof next !== 'object' || Array.isArray(next)) cur[key] = {}
    cur = cur[key] as Record<string, unknown>
  }
  const last = path[path.length - 1]
  if (value === undefined) delete cur[last]
  else cur[last] = value
}

/** The result of re-checking a parked update against the current pin. */
export interface PendingDiffCheck {
  /**
   * `diffCards(pin.card, entry.newCard)` when there is a pin and the card is
   * filed under its own name; otherwise the stored diff, unverified.
   */
  diff: CardDiff
  /** True when nothing below failed; the update may then be judged on `diff`. */
  verified: boolean
  /** True when `diff` was recomputed from the pin rather than taken from the entry. */
  recomputed: boolean
  /** The stored diff differs from the recomputed one. */
  storedDiffMismatch: boolean
  /** The recomputed diff does not account for the whole content change. */
  unexplainedChange: boolean
  /** One human-readable note per failed check. */
  notes: string[]
}

/**
 * Re-checks a parked update against the tool's current pin without trusting
 * anything the queue entry says about itself. Pure. Used by the client's
 * audit and by `glyph audit list`, so the human and the autonomous runner see
 * the same diff and the same failures. `verified` is false when:
 *
 * - the parked card is filed under another tool's name;
 * - there is no current pin, or it is revoked;
 * - the entry was detected before the pin was approved (or either timestamp
 *   is unreadable): a human decision made after the update was parked
 *   supersedes it;
 * - the stored diff differs from the recomputed one (the pin moved, or the
 *   entry was altered);
 * - the recomputed diff does not explain the whole content change
 *   ({@link diffExplainsContent}).
 */
export function checkPendingDiff(entry: PendingAuditEntry, pin: Pin | undefined): PendingDiffCheck {
  const notes: string[] = []
  const unverified = (note: string): PendingDiffCheck => ({
    diff: entry.diff,
    verified: false,
    recomputed: false,
    storedDiffMismatch: false,
    unexplainedChange: false,
    notes: [note],
  })

  if (entry.newCard.name !== entry.toolName) {
    return unverified(`parked card is named "${entry.newCard.name}", not "${entry.toolName}"`)
  }
  if (!pin) return unverified('no current pin to diff against; the stored diff is unverified')

  const diff = diffCards(pin.card, entry.newCard)
  if (pin.revokedAt) notes.push('the tool is revoked')

  const detected = Date.parse(entry.detectedAt)
  const approved = Date.parse(pin.approvedAt)
  if (Number.isNaN(detected) || Number.isNaN(approved)) {
    notes.push('cannot order the update against the current approval (unreadable timestamp)')
  } else if (detected < approved) {
    notes.push(
      'the update was parked before the current pin was approved; that approval supersedes it',
    )
  }

  const storedDiffMismatch = canonicalHash(diff) !== canonicalHash(entry.diff)
  if (storedDiffMismatch) {
    notes.push(
      'stored diff does not match the diff recomputed against the current pin (the pin moved since the update was parked, or the queue entry was altered)',
    )
  }

  const unexplainedChange = !diffExplainsContent(pin.card, entry.newCard, diff)
  if (unexplainedChange) {
    notes.push(
      'the card changed in fields the diff does not classify (unexplained change); a human must review it',
    )
  }

  return {
    diff,
    verified: notes.length === 0,
    recomputed: true,
    storedDiffMismatch,
    unexplainedChange,
    notes,
  }
}
