import { canonicalHash, verifyReceipt } from '@glyphp/core'
import type { CallReceipt, GlyphCard, SealedEnvelope } from '@glyphp/types'

/**
 * True when the envelope's receipt is validly signed and describes exactly
 * this payload and inspection report (and, given `callId`, this call). It says
 * nothing about WHO signed: the key is the one the receipt itself carries.
 */
export function receiptMatchesEnvelope(envelope: SealedEnvelope, callId?: string): boolean {
  const receipt = envelope.receipt as CallReceipt | undefined
  if (!receipt || !verifyReceipt(receipt)) return false
  if (canonicalHash(envelope.payload) !== receipt.outputHash) return false
  if (canonicalHash(envelope.inspection ?? {}) !== receipt.inspectionHash) return false
  // The server echoes the callId we sent as `clientCallId` (RFC-0005); a 0.2
  // receipt carries it as `callId`. Without this, a genuine envelope recorded
  // from an earlier call of the same tool could be replayed as this response.
  return callId === undefined || (receipt.clientCallId ?? receipt.callId) === callId
}

/**
 * True when an envelope is what `card`'s server signed: the receipt is present,
 * signed by the card's key, issued for that card, and matches the payload and
 * inspection report. Pass the card you approved (a pin's card), not one fetched
 * alongside the envelope, or a forger can supply both.
 *
 * Verifying the receipt alone is not enough: `verifyReceipt()` from
 * `@glyphp/core` checks the receipt's own signature, not that it belongs to
 * this payload or to a key you trust.
 */
export function verifyEnvelope(
  envelope: SealedEnvelope,
  card: GlyphCard,
  options: { callId?: string } = {},
): boolean {
  const receipt = envelope.receipt as CallReceipt | undefined
  // A missing receipt fails closed: every successful call produces one
  // (protocol §8.2), so its absence means a non-signing server or a receipt
  // stripped in transit.
  if (!receipt) return false
  if (!card.publicKey || receipt.serverPublicKey !== card.publicKey) return false
  if (receipt.glyphId !== card.id) return false
  return receiptMatchesEnvelope(envelope, options.callId)
}
