import { resolveKey, verifyKeyRegistry, verifyManifest } from '@glyphp/core'
import type { GlyphCard, UpdateManifest } from '@glyphp/types'
import type { CheckResult, LevelRunner } from '../types.js'

/** Glyphs whose card and manifest are checked, so a long lexicon stays cheap. */
const MAX_GLYPHS = 25

/**
 * Governance level — manifest endpoint, key registry endpoint (when present),
 * and cards that survive a depth round-trip without changing identity.
 *
 * Most checks here are optional: a minimal server can pass `discovery +
 * execution + security` without ever publishing a manifest or registry.
 */
export const governanceLevel: LevelRunner = async (ctx) => {
  const checks: CheckResult[] = []
  const add = (name: string, status: 'passed' | 'failed' | 'skipped', detail: string) =>
    checks.push({ name, level: 'governance', status, detail })

  // 1. Card depth round-trip — `id` must persist across every depth so a
  //    consumer that fetched a `minimal` card later can match it against the
  //    `rich` form. (Signature only ships at depth=rich; that is intentional —
  //    the verifier asks for `rich` when it needs to verify.)
  const name = ctx.lexiconNames[0]
  const sample = ctx.lexiconNames.slice(0, MAX_GLYPHS)
  const total = ctx.lexiconNames.length
  const scope = total > sample.length ? ` (checked ${sample.length} of ${total} glyphs)` : ''

  const cards = new Map<string, GlyphCard>()
  const richCard = async (glyph: string): Promise<GlyphCard> => {
    const cached = cards.get(glyph)
    if (cached) return cached
    const { status, json } = await ctx.http(
      'GET',
      `/glyphs/${encodeURIComponent(glyph)}?depth=rich`,
    )
    if (status !== 200) throw new Error(`expected 200 for the card of '${glyph}', got ${status}`)
    cards.set(glyph, json)
    return json
  }

  if (!name) {
    add('governance.card.depthIdentity', 'skipped', 'no glyphs advertised')
  } else {
    try {
      const minimal = await ctx.http('GET', `/glyphs/${encodeURIComponent(name)}?depth=minimal`)
      const standard = await ctx.http('GET', `/glyphs/${encodeURIComponent(name)}?depth=standard`)
      const rich = await ctx.http('GET', `/glyphs/${encodeURIComponent(name)}?depth=rich`)
      const ok =
        minimal.status === 200 &&
        standard.status === 200 &&
        rich.status === 200 &&
        typeof rich.json?.id === 'string' &&
        minimal.json?.id === rich.json.id &&
        standard.json?.id === rich.json.id
      add(
        'governance.card.depthIdentity',
        ok ? 'passed' : 'failed',
        ok ? `'${name}' id identical across depths` : 'id drifted with depth',
      )
    } catch (e) {
      add('governance.card.depthIdentity', 'failed', errMsg(e))
    }
  }

  // 2. Manifest endpoint — optional. 404 is acceptable; if 200, it must be
  //    a valid UpdateManifest that the server's key signed for this card.
  if (!name) {
    add('governance.manifest', 'skipped', 'no glyphs advertised')
  } else {
    try {
      let published = 0
      let problem: string | undefined
      for (const glyph of sample) {
        const { status, json } = await ctx.http(
          'GET',
          `/glyphs/${encodeURIComponent(glyph)}/manifest`,
        )
        if (status === 404) continue
        published++
        const why =
          status === 200 && ctx.validators.updateManifest(json) === true
            ? manifestProblem(glyph, json, await richCard(glyph))
            : `expected 200 + UpdateManifest, got ${status}`
        if (why) {
          problem = `'${glyph}': ${why}`
          break
        }
      }
      if (problem) {
        add('governance.manifest', 'failed', problem)
      } else if (published === 0) {
        add('governance.manifest', 'skipped', `no manifest published${scope}`)
      } else {
        add(
          'governance.manifest',
          'passed',
          `${published} published manifest(s) signed by the card key and describing their card${scope}`,
        )
      }
    } catch (e) {
      add('governance.manifest', 'failed', errMsg(e))
    }
  }

  // 3. Key registry — optional GET /keys (Glyph protocol 1.0).
  //    When present, it must vouch for the keys that sign the cards: a key that
  //    is not listed can never be rotated or revoked through it (RFC-0001 §3).
  try {
    const { status, json } = await ctx.http('GET', '/keys')
    if (status === 404) {
      add('governance.keyRegistry', 'skipped', 'server does not publish /keys yet')
    } else if (status !== 200 || !verifyKeyRegistry(json)) {
      add(
        'governance.keyRegistry',
        'failed',
        `expected 200 + verifiable KeyRegistry, got ${status}`,
      )
    } else {
      let problem: string | undefined
      for (const glyph of sample) {
        const { publicKey } = await richCard(glyph)
        const state = publicKey ? resolveKey(json, publicKey).status : 'missing'
        if (state !== 'active' && state !== 'retired') {
          problem = `the key that signs '${glyph}' is ${state} in the registry`
          break
        }
      }
      const keyCount = json.keys.length
      add(
        'governance.keyRegistry',
        problem ? 'failed' : 'passed',
        problem ??
          `${keyCount} key${keyCount === 1 ? '' : 's'} published and verified, card keys in good standing${scope}`,
      )
    }
  } catch (e) {
    add('governance.keyRegistry', 'failed', errMsg(e))
  }

  return checks
}

/**
 * Why a well-shaped manifest cannot be believed, or `undefined`. The signature
 * alone proves nothing, the key travels inside the manifest, so that key must be
 * the one that signed the card (update-governance.md §7.2).
 */
function manifestProblem(
  name: string,
  manifest: UpdateManifest,
  card: GlyphCard,
): string | undefined {
  if (!verifyManifest(manifest)) return 'manifest signature does not verify'
  if (manifest.toolName !== name) return `manifest is for another tool, not '${name}'`
  if (manifest.serverPublicKey !== card?.publicKey) {
    return 'manifest is not signed by the key that signed the card'
  }
  if (manifest.newCardId !== card?.id) return 'manifest describes another version of the card'
  return undefined
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
