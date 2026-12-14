import { checkPendingDiff, FilePendingAuditQueue, FilePinStore } from '@glyphp/client'
import type { CardDiff } from '@glyphp/types'

export interface AuditResult {
  ok: boolean
  report: string
}

const HOME = process.env.HOME || process.env.USERPROFILE || '.'

/**
 * Default location of the persisted pending-audit queue. Override with --file
 * on `glyph audit list`. Kept under the home directory so the CLI behaves the
 * same from any working directory. `glyph approve` / `glyph revoke` drop the
 * tool's entry from this file.
 */
export const DEFAULT_QUEUE_FILE = `${HOME}/.glyph/pending-audits.json`

/** Default pin store, the same file `glyph pins` / `glyph approve` use. Override with --pins. */
const DEFAULT_PIN_FILE = `${HOME}/.glyph/pins.json`

/** Renders one CardDiff as indented field-change lines. */
function renderDiff(diff: CardDiff): string[] {
  if (diff.changes.length === 0) return ['    (no classified field changes)']
  const width = Math.max(...diff.changes.map((c) => c.field.length))
  return diff.changes.map((c) => {
    const tag = c.severity === 'breaking' ? 'BREAKING' : 'review  '
    return `    ${c.field.padEnd(width)}  ${tag}`
  })
}

/**
 * Lists the tool updates an agent has parked for audit. Read-only. Each
 * entry's diff is recomputed against the current pin (the same check the
 * client's autonomous audit runs, `checkPendingDiff`), so the human sees what
 * actually changed rather than what the queue file claims. An entry that
 * cannot be verified (no pin, a stored diff that disagrees with the recomputed
 * one, changes the diff cannot classify, a later approval) is flagged and
 * shows the reasons. `ok` is false when any parked update carries a breaking
 * change awaiting review or could not be verified.
 */
export async function runAuditList(options?: {
  file?: string
  pinsFile?: string
}): Promise<AuditResult> {
  const queue = new FilePendingAuditQueue(options?.file ?? DEFAULT_QUEUE_FILE)
  const pins = new FilePinStore(options?.pinsFile ?? DEFAULT_PIN_FILE)
  const entries = await queue.list()
  if (entries.length === 0) {
    return { ok: true, report: 'No pending audits. Tool updates are all reviewed.' }
  }

  let allClear = true
  const lines = ['Pending tool updates awaiting audit:']
  for (const entry of entries) {
    const check = checkPendingDiff(entry, await pins.get(entry.toolName))
    const breaking = check.diff.requiresApproval
    if (breaking || !check.verified) allClear = false
    const verdict = !check.verified
      ? 'UNVERIFIED — needs review'
      : breaking
        ? 'BREAKING — needs review'
        : 'review-only'
    lines.push(`  ${entry.toolName.padEnd(28)} ${verdict}`)
    lines.push(`    new id:    ${entry.newCard.id}`)
    lines.push(`    detected:  ${entry.detectedAt}`)
    if (check.diff.keyChanged) lines.push('    keyChanged: yes')
    for (const note of check.notes) lines.push(`    ! ${note}`)
    if (check.recomputed) {
      lines.push('    diff (recomputed against the current pin):')
      lines.push(...renderDiff(check.diff))
      if (check.storedDiffMismatch) {
        lines.push('    diff stored in the queue (does not match):')
        lines.push(...renderDiff(entry.diff))
      }
    } else {
      lines.push('    diff stored in the queue (unverified):')
      lines.push(...renderDiff(entry.diff))
    }
  }
  lines.push('')
  lines.push('Review a card and run `glyph approve <card>` to promote it.')
  return { ok: allClear, report: lines.join('\n') }
}
