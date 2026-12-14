import type { GlyphCard } from '@glyphp/types'
import * as ed from '@noble/ed25519'
import { sha256 } from '@noble/hashes/sha2.js'

/**
 * The fields that make up a glyph's identity — the browser-side mirror of the
 * (module-private) `CANONICAL_FIELDS` in `@glyphp/core`.
 *
 * `publicKey`/`signature` are provenance, not behavior, so they are excluded:
 * rotating keys must not change the id. `id`/`createdAt` are excluded by
 * definition. `attestation` is behavior-defining, so it enters the id; when
 * absent, `canonicalJson` drops the undefined value, so a card without an
 * attestation hashes identically to a 0.2-era card.
 *
 * Exported here (core keeps it private) because a browser verifier has to be
 * auditable: a reader must be able to see what is covered. Drift against core
 * is caught by the mutation property test in `test/differential.test.ts`, which
 * is a stronger guarantee than sharing a constant would be.
 */
export const CANONICAL_FIELDS = [
  'version',
  'name',
  'intent',
  'tags',
  'cost',
  'idempotent',
  'input',
  'output',
  'examples',
  'failureModes',
  'provider',
  'requiredScopes',
  'attestation',
] as const

/**
 * Sets `obj[key] = value` as an own, enumerable data property for every key.
 * A plain assignment of `__proto__` runs the inherited setter, replacing the
 * prototype instead of creating a member. Byte-identical to `@glyphp/core`'s.
 */
const setOwn = (obj: Record<string, unknown>, key: string, value: unknown): void => {
  if (key === '__proto__') {
    Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true })
  } else {
    obj[key] = value
  }
}

/**
 * Recursively sorts object keys (UTF-16 code units), keeping every own
 * enumerable key, `__proto__` included. Same as `@glyphp/core`'s.
 *
 * `JSON.stringify` of the result is not always canonical: a JavaScript object
 * lists integer-like keys (`"2"`, `"10"`) first, in numeric order, while JCS
 * sorts them as strings. Use {@link canonicalJson} for canonical bytes.
 */
export function canonicalize(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(canonicalize)
  if (value !== null && typeof value === 'object') {
    const sorted: Record<string, unknown> = {}
    for (const key of Object.keys(value as Record<string, unknown>).sort()) {
      setOwn(sorted, key, canonicalize((value as Record<string, unknown>)[key]))
    }
    return sorted
  }
  return value
}

// JCS serialization, written out because a JavaScript object cannot hold
// integer-like keys in string order. Otherwise `JSON.stringify`'s behavior;
// undefined when `value` has no JSON form. Same as `@glyphp/core`'s.
function serializeCanonical(value: unknown): string | undefined {
  if (Array.isArray(value)) {
    const parts: string[] = []
    for (let i = 0; i < value.length; i++) parts.push(serializeCanonical(value[i]) ?? 'null')
    return `[${parts.join(',')}]`
  }
  if (value !== null && typeof value === 'object') {
    const src = value as Record<string, unknown>
    const parts: string[] = []
    for (const key of Object.keys(src).sort()) {
      const item = serializeCanonical(src[key])
      if (item !== undefined) parts.push(`${JSON.stringify(key)}:${item}`)
    }
    return `{${parts.join(',')}}`
  }
  return JSON.stringify(value)
}

/**
 * The canonical JSON text of a value (JCS, RFC 8785; spec/protocol.md §8.1).
 * Byte-identical to `@glyphp/core`'s. Throws a TypeError for a value with no
 * JSON form.
 */
export function canonicalJson(value: unknown): string {
  const text = serializeCanonical(value)
  if (text === undefined) throw new TypeError('canonicalJson: value has no JSON representation')
  return text
}

/** Hex encoding, via ed25519's own helpers — no `Buffer`. */
export const toHex = (bytes: Uint8Array): string => ed.etc.bytesToHex(bytes)
export const fromHex = (hex: string): Uint8Array => ed.etc.hexToBytes(hex)

const sha256Hex = (text: string): string => toHex(sha256(new TextEncoder().encode(text)))

/** Canonical SHA-256 of any JSON value — order-independent. */
export function canonicalHash(value: unknown): string {
  return sha256Hex(canonicalJson(value))
}

/**
 * The card's content-addressed id: SHA-256 over the canonical JSON of the
 * canonical fields only. Missing fields are written as `undefined` and
 * omitted from the canonical JSON, exactly as core does.
 */
export function computeGlyphId(
  card: Omit<GlyphCard, 'id' | 'signature' | 'createdAt' | 'publicKey'>,
): string {
  const picked: Record<string, unknown> = {}
  for (const field of CANONICAL_FIELDS) {
    picked[field] = (card as Record<string, unknown>)[field]
  }
  return sha256Hex(canonicalJson(picked))
}
