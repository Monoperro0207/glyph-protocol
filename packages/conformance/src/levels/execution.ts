import { randomUUID } from 'node:crypto'
import { canonicalHash, verifyReceipt } from '@glyphp/core'
import type { GlyphCard, SealedEnvelope } from '@glyphp/types'
import type { CheckResult, LevelRunner } from '../types.js'

/** A zero-width, a bidi-override and a Unicode-tag character (protocol §8.3). */
const HOSTILE_INPUT = 'glyph\u200Bprobe\u202Etext\u{E0041}end'
const CLEAN_OUTPUT = 'glyphprobetextend'
const HOSTILE_KINDS = ['zero-width', 'bidi-override', 'unicode-tags']

/**
 * Execution level — actually calls glyphs. Requires the server-under-test to
 * expose at least the `echo` fixture (a side-effect-free glyph that takes
 * `{ value: string }` and returns it). Optional fixtures cover input/output
 * validation and sanitization edge cases.
 */
export const executionLevel: LevelRunner = async (ctx) => {
  const checks: CheckResult[] = []
  const add = (name: string, status: 'passed' | 'failed' | 'skipped', detail: string) =>
    checks.push({ name, level: 'execution', status, detail })

  const echo = ctx.fixtures.echo
  if (!echo || !ctx.lexiconNames.includes(echo)) {
    add(
      'execution.call.success',
      'skipped',
      'fixtures.echo not declared or not present in /lexicon',
    )
    add('execution.call.receipt', 'skipped', 'depends on execution.call.success')
    add('execution.call.envelope', 'skipped', 'depends on execution.call.success')
    add('execution.call.sanitization', 'skipped', 'depends on execution.call.success')
  } else {
    const call = async (value: string) => {
      const callId = randomUUID()
      const res = await ctx.http('POST', `/glyphs/${encodeURIComponent(echo)}/call`, {
        input: { value },
        callId,
      })
      const ok = res.status === 200 && ctx.validators.sealedEnvelope(res.json) === true
      return { ...res, callId, ok }
    }

    // 1. POST /call succeeds with valid input and returns a SealedEnvelope
    try {
      const plain = await call('hello')
      add(
        'execution.call.success',
        plain.ok ? 'passed' : 'failed',
        plain.ok
          ? `POST /glyphs/${echo}/call → 200 SealedEnvelope`
          : `expected 200 SealedEnvelope, got ${plain.status}`,
      )

      if (plain.ok) {
        const { json } = plain
        // 2. Envelope shape
        add(
          'execution.call.envelope',
          json.type === 'data' && typeof json.payload === 'object' ? 'passed' : 'failed',
          'envelope.type=data with payload',
        )

        const hostile = await call(HOSTILE_INPUT)

        // 3. Receipts verify and are bound to their call
        try {
          const { json: card } = await ctx.http(
            'GET',
            `/glyphs/${encodeURIComponent(echo)}?depth=rich`,
          )
          const problem = [plain, hostile]
            .filter((c) => c.ok)
            .map((c) => receiptProblem(c.json, card, c.callId))
            .find(Boolean)
          add(
            'execution.call.receipt',
            problem ? 'failed' : 'passed',
            problem ?? 'receipts are signed by the card key and match what was delivered',
          )
        } catch (e) {
          add('execution.call.receipt', 'failed', errMsg(e))
        }

        // 4. Hidden characters are removed from the payload, and reported
        const [status, detail] = !hostile.ok
          ? (['failed', `expected 200 SealedEnvelope, got ${hostile.status}`] as const)
          : ctx.validators.sanitization(hostile.json.inspection) !== true
            ? (['failed', 'inspection missing or malformed'] as const)
            : sanitizationVerdict(hostile.json)
        add('execution.call.sanitization', status, detail)
      } else {
        add('execution.call.envelope', 'failed', 'envelope was not valid')
        add('execution.call.receipt', 'failed', 'envelope was not valid')
        add('execution.call.sanitization', 'failed', 'envelope was not valid')
      }
    } catch (e) {
      // Whatever did not get its own result before the request threw.
      for (const name of ['success', 'envelope', 'receipt', 'sanitization']) {
        if (!checks.some((c) => c.name === `execution.call.${name}`)) {
          add(`execution.call.${name}`, 'failed', errMsg(e))
        }
      }
    }

    // 5. Input validation — wrong type rejected
    try {
      const { status, json } = await ctx.http('POST', `/glyphs/${encodeURIComponent(echo)}/call`, {
        input: { value: 123 },
      })
      const ok =
        status === 400 &&
        ctx.validators.glyphError(json) === true &&
        json.error.code === 'VALIDATION_FAILED'
      add(
        'execution.call.inputValidation',
        ok ? 'passed' : 'failed',
        ok
          ? 'invalid input → 400 VALIDATION_FAILED'
          : `expected 400 VALIDATION_FAILED, got ${status} ${json?.error?.code ?? ''}`,
      )
    } catch (e) {
      add('execution.call.inputValidation', 'failed', errMsg(e))
    }

    // 6. Malformed JSON body
    try {
      const { status, json } = await ctx.http(
        'POST',
        `/glyphs/${encodeURIComponent(echo)}/call`,
        '{not json',
      )
      const ok =
        status === 400 &&
        ctx.validators.glyphError(json) === true &&
        json.error.code === 'MALFORMED_JSON'
      add(
        'execution.call.malformedJson',
        ok ? 'passed' : 'failed',
        ok
          ? 'non-JSON body → 400 MALFORMED_JSON'
          : `expected 400 MALFORMED_JSON, got ${status} ${json?.error?.code ?? ''}`,
      )
    } catch (e) {
      add('execution.call.malformedJson', 'failed', errMsg(e))
    }
  }

  // 7. Output validation fixture — if exposed, the server should yield
  //    502 OUTPUT_VALIDATION_FAILED when its handler violates the card schema.
  const invalidOutput = ctx.fixtures.invalidOutput
  if (!invalidOutput || !ctx.lexiconNames.includes(invalidOutput)) {
    add('execution.call.outputValidation', 'skipped', 'fixtures.invalidOutput not declared')
  } else {
    try {
      const { status, json } = await ctx.http(
        'POST',
        `/glyphs/${encodeURIComponent(invalidOutput)}/call`,
        { input: {} },
      )
      const ok =
        status === 502 &&
        ctx.validators.glyphError(json) === true &&
        json.error.code === 'OUTPUT_VALIDATION_FAILED'
      add(
        'execution.call.outputValidation',
        ok ? 'passed' : 'failed',
        ok
          ? 'mismatched handler output → 502 OUTPUT_VALIDATION_FAILED'
          : `expected 502 OUTPUT_VALIDATION_FAILED, got ${status} ${json?.error?.code ?? ''}`,
      )
    } catch (e) {
      add('execution.call.outputValidation', 'failed', errMsg(e))
    }
  }

  return checks
}

/**
 * Why the receipt does not stand for this call, or `undefined`. A receipt
 * carries its own key, so a valid signature alone proves nothing: it must be
 * the card's key, for that card, over what was delivered (protocol §8.2).
 *
 * `inputHash` is not compared: it covers the input after schema parsing, which
 * the suite cannot know (defaults, cleaning).
 */
function receiptProblem(
  envelope: SealedEnvelope,
  card: GlyphCard,
  callId: string,
): string | undefined {
  const { receipt, payload, inspection } = envelope
  if (!receipt || !verifyReceipt(receipt)) return 'receipt signature did not verify'
  if (receipt.serverPublicKey !== card.publicKey) {
    return 'receipt is signed by a key that is not the card key'
  }
  if (receipt.glyphId !== card.id || receipt.glyphName !== card.name) {
    return 'receipt is for another card'
  }
  if (receipt.outputHash !== canonicalHash(payload)) {
    return 'receipt outputHash does not match the payload'
  }
  if (receipt.inspectionHash !== canonicalHash(inspection)) {
    return 'receipt inspectionHash does not match the inspection report'
  }
  // 0.2 receipts carry the client's id as `callId`.
  if ((receipt.clientCallId ?? receipt.callId) !== callId) {
    return 'receipt does not carry the callId that was sent'
  }
  return undefined
}

/** Judges what came back after `HOSTILE_INPUT` went to the echo fixture. */
function sanitizationVerdict(envelope: SealedEnvelope): readonly ['passed' | 'failed', string] {
  if ((envelope.payload as { value?: unknown })?.value !== CLEAN_OUTPUT) {
    return ['failed', 'payload is not the echoed text without its hidden characters']
  }
  const { modified = false, findings = [] } = envelope.inspection ?? {}
  if (!modified && findings.length === 0) {
    // Allowed: a server may clean the input, so the output never held them.
    return ['passed', 'payload arrived clean, so output sanitization was not exercised']
  }
  const missing = HOSTILE_KINDS.filter((kind) => !findings.some((f) => f.kind === kind))
  if (!modified || missing.length > 0) {
    return ['failed', `inspection does not report the removal: ${missing.join(', ') || 'modified'}`]
  }
  return ['passed', 'hidden characters removed from the payload and reported']
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
