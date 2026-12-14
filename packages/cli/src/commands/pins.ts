import { FilePendingAuditQueue, FilePinStore, GlyphClient } from '@glyphp/client'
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
 * A client over the pin store and the on-disk pending-audit queue. Only its
 * approve/revoke are used (the baseUrl is unused); both drop the tool's parked
 * update from the queue, so a human decision is not undone by a stale entry
 * that `glyph audit list` or an agent's audit would otherwise still act on.
 */
function clientFor(options?: { file?: string; queueFile?: string }): GlyphClient {
  return new GlyphClient({
    baseUrl: 'http://unused',
    pins: storeFor(options?.file),
    pendingAuditQueue: new FilePendingAuditQueue(options?.queueFile ?? DEFAULT_QUEUE_FILE),
  })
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
    const why = pin.revokeReason ? ` — ${pin.revokeReason}` : ''
    lines.push(`  ${pin.toolName.padEnd(28)} ${status.padEnd(9)} ${when}${why}`)
    lines.push(`    id:        ${pin.card.id}`)
    lines.push(`    publicKey: ${pin.card.publicKey}`)
  }
  return { ok: true, report: lines.join('\n') }
}

/**
 * Approves a card from a file or URL: verifies its signature, then writes a
 * pin and drops any update parked for the tool in the pending-audit queue
 * (`queueFile`, default {@link DEFAULT_QUEUE_FILE}). Pass `--reinstate` to
 * clear an existing revocation deliberately.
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
  // The client is used only for its verification, revoke handling and
  // queue cleanup.
  const pin = await clientFor(options).approveCard(card, {
    reinstate: options?.reinstate,
  })
  return {
    ok: true,
    report: [
      `Approved "${pin.toolName}"`,
      `  id:        ${pin.card.id}`,
      `  publicKey: ${pin.card.publicKey}`,
      `  saved to:  ${options?.file ?? DEFAULT_PIN_FILE}`,
    ].join('\n'),
  }
}

/**
 * Revokes a tool: future call()s refuse it until a deliberate reinstate. Also
 * drops any update parked for the tool in the pending-audit queue (`queueFile`,
 * default {@link DEFAULT_QUEUE_FILE}). Throws if the tool has no pin — there
 * is nothing to revoke.
 */
export async function runPinsRevoke(
  toolName: string,
  options?: { file?: string; reason?: string; queueFile?: string },
): Promise<PinsResult> {
  if (!toolName) {
    return { ok: false, report: 'revoke requires a tool name' }
  }
  const pin = await clientFor(options).revokeTool(toolName, options?.reason)
  return {
    ok: true,
    report: [
      `Revoked "${pin.toolName}"`,
      pin.revokeReason ? `  reason: ${pin.revokeReason}` : null,
      `  reinstate with: glyph approve <card> --reinstate`,
    ]
      .filter(Boolean)
      .join('\n'),
  }
}
