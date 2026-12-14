import { FilePendingAuditQueue, FilePinStore, GlyphClient } from '@glyphp/client'
import { safeText } from '../terminal-safe.js'
import { DEFAULT_QUEUE_FILE } from './audit.js'
import { loadCard } from './verify.js'

export interface PinsResult {
  ok: boolean
  report: string
}

/**
 * Default pin file location. A user can override it per command with --file.
 * Kept under the home directory so a user-level CLI behaves consistently
 * whether invoked from a project root or anywhere else.
 */
const DEFAULT_PIN_FILE = `${process.env.HOME || process.env.USERPROFILE || '.'}/.glyph/pins.json`

function storeFor(file?: string): FilePinStore {
  return new FilePinStore(file ?? DEFAULT_PIN_FILE)
}

/**
 * A client over the pin store only. Its approve/revoke supply the signature
 * check and the revocation rules; the pending-audit queue is cleaned by the
 * commands themselves (see {@link cleanQueue}) so a queue failure can be
 * reported precisely instead of surfacing as an error after the pin moved.
 */
function clientFor(options?: { file?: string }): GlyphClient {
  return new GlyphClient({ baseUrl: 'http://unused', pins: storeFor(options?.file) })
}

/**
 * Reads the queue file before anything is written. A corrupt or unreadable
 * queue then fails the command with the pin store untouched.
 */
async function openQueue(queueFile?: string): Promise<FilePendingAuditQueue> {
  const queue = new FilePendingAuditQueue(queueFile ?? DEFAULT_QUEUE_FILE)
  await queue.list()
  return queue
}

/**
 * Drops the tool's parked update after the pin was written, so a human
 * decision is not undone by a stale entry that `glyph audit list` or an
 * agent's audit would otherwise still act on. Returns an error line when the
 * queue could not be cleaned (it changed or became unreadable since
 * {@link openQueue}); the pin is written either way.
 */
async function cleanQueue(queue: FilePendingAuditQueue, toolName: string): Promise<string[]> {
  try {
    await queue.remove(toolName)
    return []
  } catch (err) {
    return [
      `ERROR: the pin was written, but the parked update for "${safeText(toolName)}" could not be`,
      `  removed from ${safeText(queue.path)}: ${safeText(err instanceof Error ? err.message : err)}`,
      '  An agent may still audit and promote that update. Fix the queue file and run the command again.',
    ]
  }
}

/** Lists every pin in the store, with status (approved/revoked) and tool id. */
export async function runPinsList(options?: { file?: string }): Promise<PinsResult> {
  const store = storeFor(options?.file)
  const pins = await store.list()
  if (pins.length === 0) {
    return { ok: true, report: 'No pins. Use `glyph approve` to record one.' }
  }
  const lines = ['Pinned tools:']
  for (const pin of pins) {
    const status = pin.revokedAt ? 'revoked' : 'approved'
    const when = pin.revokedAt ?? pin.approvedAt
    const why = pin.revokeReason ? ` — ${safeText(pin.revokeReason)}` : ''
    lines.push(`  ${safeText(pin.toolName).padEnd(28)} ${status.padEnd(9)} ${safeText(when)}${why}`)
    lines.push(`    id:        ${safeText(pin.card?.id)}`)
    lines.push(`    publicKey: ${safeText(pin.card?.publicKey)}`)
  }
  return { ok: true, report: lines.join('\n') }
}

/**
 * Approves a card from a file or URL: verifies its signature, then writes a
 * pin and drops any update parked for the tool in the pending-audit queue
 * (`queueFile`, default {@link DEFAULT_QUEUE_FILE}). Pass `--reinstate` to
 * clear an existing revocation deliberately.
 *
 * The queue file is read before the pin is written, so a corrupt queue fails
 * the command with no change. If the queue cannot be cleaned afterwards, the
 * report says the pin was written and `ok` is false.
 */
export async function runPinsApprove(
  source: string,
  options?: { file?: string; reinstate?: boolean; queueFile?: string },
): Promise<PinsResult> {
  if (!source) {
    return {
      ok: false,
      report: 'approve requires a card source (file or URL)',
    }
  }
  const card = await loadCard(source)
  const queue = await openQueue(options?.queueFile)
  // The client is used only for its verification and revoke handling.
  const pin = await clientFor(options).approveCard(card, {
    reinstate: options?.reinstate,
  })
  const queueErrors = await cleanQueue(queue, pin.toolName)
  return {
    ok: queueErrors.length === 0,
    report: [
      `Approved "${safeText(pin.toolName)}"`,
      `  id:        ${safeText(pin.card.id)}`,
      `  publicKey: ${safeText(pin.card.publicKey)}`,
      `  saved to:  ${safeText(options?.file ?? DEFAULT_PIN_FILE)}`,
      ...queueErrors,
    ].join('\n'),
  }
}

/**
 * Revokes a tool: future call()s refuse it until a deliberate reinstate. Also
 * drops any update parked for the tool in the pending-audit queue (`queueFile`,
 * default {@link DEFAULT_QUEUE_FILE}). Throws if the tool has no pin — there
 * is nothing to revoke. Same queue handling as {@link runPinsApprove}.
 */
export async function runPinsRevoke(
  toolName: string,
  options?: { file?: string; reason?: string; queueFile?: string },
): Promise<PinsResult> {
  if (!toolName) {
    return { ok: false, report: 'revoke requires a tool name' }
  }
  const queue = await openQueue(options?.queueFile)
  const pin = await clientFor(options).revokeTool(toolName, options?.reason)
  const queueErrors = await cleanQueue(queue, toolName)
  return {
    ok: queueErrors.length === 0,
    report: [
      `Revoked "${safeText(pin.toolName)}"`,
      pin.revokeReason ? `  reason: ${safeText(pin.revokeReason)}` : null,
      `  reinstate with: glyph approve <card> --reinstate`,
      ...queueErrors,
    ]
      .filter(Boolean)
      .join('\n'),
  }
}
