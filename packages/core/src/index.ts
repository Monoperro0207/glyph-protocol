import { createHash, randomUUID } from 'node:crypto'
import type {
  CallReceipt,
  CardAttestation,
  CardDiff,
  CardFieldChange,
  GlyphCard,
  LexiconEntry,
  Sanitization,
  SanitizationFinding,
  SealedEnvelope,
  UpdateManifest,
} from '@glyphp/types'
import * as ed from '@noble/ed25519'

// @noble/ed25519 needs a sha512 implementation wired in for synchronous use.
// v3 types hashes.sha512 as `undefined | (msg) => bytes`, so this assigns directly.
// Uint8Array.from copies into a fresh ArrayBuffer-backed view, matching the
// `Uint8Array<ArrayBuffer>` return type noble expects (digest() is ArrayBufferLike).
ed.hashes.sha512 = (msg: Uint8Array) => {
  return Uint8Array.from(createHash('sha512').update(msg).digest())
}

const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex')
const fromHex = (hex: string): Uint8Array => new Uint8Array(Buffer.from(hex, 'hex'))

// The fields that make up a glyph's identity. publicKey/signature are
// provenance, not behavior, so they are excluded — rotating keys must not
// change the id. id/createdAt are excluded by definition. `attestation` is
// behavior-defining (it commits to a specific build), so it enters the id;
// when absent (the common case today) canonicalJson drops the undefined
// value, so a card without an attestation hashes identically to a 0.2-era
// card — the addition is backwards-compatible.
//
// `diffCards` derives the fields it compares from this list, so a field added
// here is diffed (and, without a severity entry, classified `breaking`).
export const CANONICAL_FIELDS = Object.freeze([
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
] as const)

/** A card field that contributes to the content-addressed id. */
export type CanonicalField = (typeof CANONICAL_FIELDS)[number]

/**
 * Sets `obj[key] = value` as an own, enumerable data property for every key.
 * A plain assignment cannot do that for `__proto__`: it runs the inherited
 * `Object.prototype.__proto__` setter, which replaces the prototype and
 * creates no property, so the member would vanish from hashes and copies.
 * `JSON.parse` creates `__proto__` as an ordinary own property, and so must
 * every object this module builds from parsed JSON. The result keeps
 * `Object.prototype` as its prototype, exactly like a `JSON.parse` result.
 */
const setOwn = (obj: Record<string, unknown>, key: string, value: unknown): void => {
  if (key === '__proto__') {
    Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true })
  } else {
    obj[key] = value
  }
}

/**
 * Returns a copy of `value` with every object's keys in UTF-16 code unit
 * order. Every own enumerable key is kept, `__proto__` included.
 *
 * `JSON.stringify` of the result is NOT always the canonical form: a
 * JavaScript object lists integer-like keys (`"2"`, `"10"`) first, in numeric
 * order, whatever order they were inserted in, while JCS sorts them as
 * strings (`"10"` before `"2"`). Use {@link canonicalJson} for canonical bytes.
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

// JCS serialization (spec/protocol.md §8.1). Written out rather than
// `JSON.stringify(canonicalize(v))`, because a JavaScript object cannot hold
// integer-like keys in string order (see canonicalize). Everything else is
// `JSON.stringify`'s own behavior: its number and string encoding, members
// whose value has no JSON form (undefined, functions, symbols) are omitted
// and such array elements written as `null`; returns undefined when `value`
// itself has no JSON form. Like canonicalize, any non-array object is read
// through its own enumerable keys (`toJSON` is not called).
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
 * The canonical JSON text of a value (JCS, RFC 8785; spec/protocol.md §8.1):
 * the exact bytes every protocol hash is taken over. Object keys are sorted by
 * UTF-16 code units, every own enumerable key (including `__proto__`) is
 * written, numbers and strings are encoded as `JSON.stringify` encodes them.
 * Throws a TypeError for a value with no JSON form (`undefined`, a function).
 */
export function canonicalJson(value: unknown): string {
  const text = serializeCanonical(value)
  if (text === undefined) throw new TypeError('canonicalJson: value has no JSON representation')
  return text
}

export type GlyphKeyPair = { publicKey: string; privateKey: string }

export function computeGlyphId(
  card: Omit<GlyphCard, 'id' | 'signature' | 'createdAt' | 'publicKey'>,
): string {
  const picked: Record<string, unknown> = {}
  for (const field of CANONICAL_FIELDS) {
    picked[field] = (card as Record<string, unknown>)[field]
  }
  return createHash('sha256').update(canonicalJson(picked)).digest('hex')
}

export function generateKeyPair(): GlyphKeyPair {
  const privateKey = ed.utils.randomSecretKey()
  const publicKey = ed.getPublicKey(privateKey)
  return { publicKey: toHex(publicKey), privateKey: toHex(privateKey) }
}

/**
 * Signs a card's id. Throws when the id is not the hash of the card's content:
 * a receipt or manifest is also signed as a bare hash, so signing whatever `id`
 * holds would sign any document whose hash an untrusted card claims as its id.
 */
export function signGlyph(card: GlyphCard, privateKey: string): string {
  if (computeGlyphId(card) !== card.id) {
    throw new Error(`Cannot sign "${card.name}": the card id does not match its content`)
  }
  const message = new TextEncoder().encode(card.id)
  return toHex(ed.sign(message, fromHex(privateKey)))
}

export function verifyGlyph(card: GlyphCard): boolean {
  if (!card.signature || !card.publicKey) return false
  // 1. Content integrity: the id must still match the canonical content.
  if (computeGlyphId(card) !== card.id) return false
  // 2. Provenance: the signature over the id must verify against the key.
  try {
    const message = new TextEncoder().encode(card.id)
    return ed.verify(fromHex(card.signature), message, fromHex(card.publicKey))
  } catch {
    return false
  }
}

// How each card field is treated when it changes between an approved card and
// a new one. 'breaking' fields gate execution (need human re-approval);
// 'review' fields are descriptive. publicKey is included because the protocol
// id deliberately excludes it, yet a key swap is provenance-critical. A field
// with no entry here (a new canonical field, an unknown `cost` key, or `cost`
// as a whole) is 'breaking': an unclassified change fails closed.
const FIELD_SEVERITY: Readonly<Record<string, CardFieldChange['severity']>> = {
  version: 'breaking',
  name: 'review',
  intent: 'review',
  tags: 'review',
  'cost.latency': 'review',
  'cost.sideEffects': 'breaking',
  'cost.reversible': 'breaking',
  'cost.riskTier': 'breaking',
  'cost.requiresConfirmation': 'breaking',
  idempotent: 'breaking',
  input: 'breaking',
  output: 'breaking',
  examples: 'review',
  failureModes: 'review',
  provider: 'breaking',
  requiredScopes: 'breaking',
  publicKey: 'breaking',
  attestation: 'breaking',
}

// A field missing on both sides (undefined) is equal; missing on one side is not.
const canonEqual = (a: unknown, b: unknown): boolean =>
  serializeCanonical(a) === serializeCanonical(b)

const severityOf = (field: string): CardFieldChange['severity'] =>
  Object.hasOwn(FIELD_SEVERITY, field) ? FIELD_SEVERITY[field] : 'breaking'

// The fields diffCards compares, in report order: every canonical field, plus
// publicKey (outside the id, but provenance-critical). publicKey goes before
// attestation to keep the order diffs had before this list was derived, since
// stored diffs are compared by canonical hash and array order counts.
const DIFF_FIELDS: readonly string[] = (() => {
  const fields: string[] = [...CANONICAL_FIELDS]
  const at = fields.indexOf('attestation')
  fields.splice(at === -1 ? fields.length : at, 0, 'publicKey')
  return fields
})()

// Fields diffed key by key, reported as `<field>.<key>`. The listed keys come
// first in this order; any other key present on either side follows, sorted.
const KEYED_FIELDS: Readonly<Record<string, readonly string[]>> = {
  cost: ['latency', 'sideEffects', 'reversible', 'riskTier', 'requiresConfirmation'],
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  v !== null && typeof v === 'object' && !Array.isArray(v)

// A key that can be reported as `<field>.<key>` and replayed from that path
// unambiguously by a plain property walk (as the client's diffExplainsContent
// does). Excluded: keys containing '.', and names of Object.prototype members
// (`constructor`, `toString`, `__proto__`, ...), which such a walk resolves to
// the inherited member when the key is absent on one side. A `cost` holding
// such a key is reported as the whole `cost`. (An own `__proto__` key is
// hashed and compared like any other member; it only cannot be a path.)
const isPathSafeKey = (key: string): boolean => !key.includes('.') && !(key in Object.prototype)

/**
 * Compares an approved card against a newly seen one and classifies every
 * difference. The content-addressed id is the *detector* — any canonical
 * change already flips it; this diff is the *explainer* a human uses to triage
 * whether the change is safe to re-approve. Pure.
 *
 * Every canonical field is compared (plus `publicKey`), so when the two cards'
 * content ids differ the diff is non-empty and the recorded changes account
 * for the whole difference. `cost` is compared over the union of both sides'
 * keys and reported as `cost.<key>`; if either side's `cost` is not a plain
 * object, or a key cannot be written as a dotted path, `cost` is reported as a
 * whole. A field with no severity entry is classified `breaking`.
 */
export function diffCards(approved: GlyphCard, next: GlyphCard): CardDiff {
  const changes: CardFieldChange[] = []
  const record = (field: string, before: unknown, after: unknown): void => {
    if (!canonEqual(before, after)) {
      changes.push({ field, severity: severityOf(field), before, after })
    }
  }
  const a = approved as unknown as Record<string, unknown>
  const b = next as unknown as Record<string, unknown>

  for (const field of DIFF_FIELDS) {
    const known = KEYED_FIELDS[field]
    const before = a[field]
    const after = b[field]
    if (known && isPlainObject(before) && isPlainObject(after)) {
      const extra = [...new Set([...Object.keys(before), ...Object.keys(after)])]
        .filter((k) => !known.includes(k))
        .sort()
      const keys = [...known, ...extra]
      if (keys.every(isPathSafeKey)) {
        for (const k of keys) record(`${field}.${k}`, before[k], after[k])
        continue
      }
    }
    record(field, before, after)
  }

  return {
    changed: changes.length > 0,
    idChanged: approved.id !== next.id,
    keyChanged: approved.publicKey !== next.publicKey,
    changes,
    requiresApproval: changes.some((c) => c.severity === 'breaking'),
  }
}

/** Canonical SHA-256 of any JSON value — order-independent. */
export function canonicalHash(value: unknown): string {
  return createHash('sha256').update(canonicalJson(value)).digest('hex')
}

/** Signs a call receipt with the server's ed25519 private key. */
export function signReceipt(receipt: Omit<CallReceipt, 'signature'>, privateKey: string): string {
  const message = new TextEncoder().encode(canonicalHash(receipt))
  return toHex(ed.sign(message, fromHex(privateKey)))
}

/** Verifies a receipt's signature against its embedded serverPublicKey. */
export function verifyReceipt(receipt: CallReceipt): boolean {
  if (!receipt.signature || !receipt.serverPublicKey) return false
  const { signature, ...rest } = receipt
  try {
    const message = new TextEncoder().encode(canonicalHash(rest))
    return ed.verify(fromHex(signature), message, fromHex(receipt.serverPublicKey))
  } catch {
    return false
  }
}

/** Signs an update manifest with the server's ed25519 private key. */
export function signManifest(
  manifest: Omit<UpdateManifest, 'signature'>,
  privateKey: string,
): string {
  const message = new TextEncoder().encode(canonicalHash(manifest))
  return toHex(ed.sign(message, fromHex(privateKey)))
}

/** Verifies a manifest's signature against its embedded serverPublicKey. */
export function verifyManifest(manifest: UpdateManifest): boolean {
  if (!manifest.signature || !manifest.serverPublicKey) return false
  const { signature, ...rest } = manifest
  try {
    const message = new TextEncoder().encode(canonicalHash(rest))
    return ed.verify(fromHex(signature), message, fromHex(manifest.serverPublicKey))
  } catch {
    return false
  }
}

/**
 * Verifies an attestation envelope is *well-formed*. This is deliberately
 * limited: a real attestation must be checked against an external trust root
 * (Sigstore registry, GitHub OIDC, SLSA verifier, etc.) that the consumer
 * already trusts. The SDK cannot certify its own host, so it cannot produce
 * or fully verify an attestation on its own. A consumer that has a verifier
 * for a particular `type` should plug it in by inspecting `attestation` and
 * calling its own logic — this function checks only the shape and signals
 * which formats are recognised.
 *
 * Returns `{ ok, recognized }`:
 *   - `ok` — the envelope has the required fields and non-empty payload.
 *   - `recognized` — whether the `type` is one the SDK has a known schema
 *     for. `false` is not a failure; it means the consumer must bring its
 *     own verifier for that format.
 */
export function verifyAttestation(attestation: CardAttestation | undefined): {
  ok: boolean
  recognized: boolean
} {
  if (!attestation) return { ok: false, recognized: false }
  const ok =
    typeof attestation.type === 'string' &&
    attestation.type.length > 0 &&
    typeof attestation.payload === 'string' &&
    attestation.payload.length > 0
  const KNOWN_TYPES = new Set(['sigstore-bundle', 'slsa-provenance', 'in-toto'])
  return { ok, recognized: ok && KNOWN_TYPES.has(attestation.type) }
}

export function toLexiconEntry(card: GlyphCard): LexiconEntry {
  return {
    id: card.id,
    name: card.name,
    intent: card.intent,
    tags: card.tags,
    riskTier: card.cost.riskTier,
  }
}

export function applyDepth(
  card: GlyphCard,
  depth: 'minimal' | 'standard' | 'rich',
): Partial<GlyphCard> {
  if (depth === 'rich') return card

  const base: Partial<GlyphCard> = {
    id: card.id,
    name: card.name,
    intent: card.intent,
    input: card.input,
    output: card.output,
  }

  if (depth === 'standard') {
    return {
      ...base,
      cost: card.cost,
      examples: card.examples.slice(0, 2),
    }
  }

  return base
}

export function sealResult(
  glyphId: string,
  callId: string,
  payload: unknown,
  latencyMs: number,
  provider: string,
  inspection?: Sanitization,
): SealedEnvelope {
  const envelope: SealedEnvelope = {
    type: 'data',
    glyphId,
    callId: callId || randomUUID(),
    payload,
    meta: {
      latencyMs,
      provider,
      timestamp: new Date().toISOString(),
    },
  }
  if (inspection) envelope.inspection = inspection
  return envelope
}

// Code-point ranges that render as nothing for an LLM consumer but are classic
// vehicles for hiding instructions or bytes inside "inert" tool output.
//
// The rule (spec/protocol.md §8.3): strip every code point with the Unicode
// property Default_Ignorable_Code_Point, plus the interlinear annotation
// controls U+FFF9–FFFB, plus C0/C1 controls (keeping tab/newline/return).
// The ranges are a fixed, explicit list rather than a lookup in the runtime's
// Unicode tables, so every SDK strips exactly the same code points regardless
// of which Unicode version its runtime ships. Kinds are applied in this order
// and each removed code point is counted once, under the first kind that
// matches it.
//
// Built numerically from code points so this file — a sanitizer — stays free
// of the very characters it strips.
//
// Documented side effects: stripping U+FE0F (and U+200D) turns emoji
// presentation / ZWJ sequences into their text-presentation components;
// stripping U+200E/200F/061C can change how mixed-direction text is displayed;
// stripping U+180B–180F, U+FE00–FE0F and U+E0100–E01EF drops Mongolian and
// CJK glyph-variant selection. None of these change which visible characters
// the consumer receives.
const STRIP_CLASSES: ReadonlyArray<{
  kind: SanitizationFinding['kind']
  ranges: ReadonlyArray<readonly [number, number]>
}> = [
  // Tag block: invisible ASCII mirror, the original "ASCII smuggling" carrier.
  { kind: 'unicode-tags', ranges: [[0xe0000, 0xe007f]] },
  {
    // Every other Default_Ignorable_Code_Point that is not a bidi control,
    // plus U+FFF9–FFFB (interlinear annotation anchor/separator/terminator).
    kind: 'zero-width',
    ranges: [
      [0x00ad, 0x00ad], // soft hyphen
      [0x034f, 0x034f], // combining grapheme joiner
      [0x115f, 0x1160], // Hangul choseong / jungseong fillers
      [0x17b4, 0x17b5], // Khmer inherent vowels
      [0x180b, 0x180f], // Mongolian free variation selectors, vowel separator
      [0x200b, 0x200d], // zero-width space, non-joiner, joiner
      [0x2060, 0x2065], // word joiner, invisible operators, reserved
      [0x206a, 0x206f], // deprecated format characters
      [0x3164, 0x3164], // Hangul filler
      [0xfe00, 0xfe0f], // variation selectors 1-16
      [0xfeff, 0xfeff], // zero-width no-break space / BOM
      [0xffa0, 0xffa0], // halfwidth Hangul filler
      [0xfff0, 0xfffb], // reserved + interlinear annotation controls
      [0x1bca0, 0x1bca3], // shorthand format controls
      [0x1d173, 0x1d17a], // musical symbol format controls
      [0xe0080, 0xe0fff], // variation selectors 17-256 + reserved
    ],
  },
  {
    // Bidirectional marks, embeddings, overrides and isolates.
    kind: 'bidi-override',
    ranges: [
      [0x061c, 0x061c], // Arabic letter mark
      [0x200e, 0x200f], // left-to-right / right-to-left mark
      [0x202a, 0x202e], // embeddings and overrides
      [0x2066, 0x2069], // isolates
    ],
  },
  {
    kind: 'control-char',
    ranges: [
      [0x00, 0x08],
      [0x0b, 0x0c],
      [0x0e, 0x1f],
      [0x7f, 0x9f],
    ],
  },
]

const buildRegex = (ranges: ReadonlyArray<readonly [number, number]>): RegExp => {
  const body = ranges
    .map(([lo, hi]) =>
      lo === hi ? `\\u{${lo.toString(16)}}` : `\\u{${lo.toString(16)}}-\\u{${hi.toString(16)}}`,
    )
    .join('')
  return new RegExp(`[${body}]`, 'gu')
}

const STRIP_REGEXES: ReadonlyArray<{
  kind: SanitizationFinding['kind']
  re: RegExp
}> = STRIP_CLASSES.map(({ kind, ranges }) => ({ kind, re: buildRegex(ranges) }))

// JSON Pointer (RFC 6901) token escaping, so a finding's path is unambiguous.
const escapeToken = (key: string): string => key.replace(/~/g, '~0').replace(/\//g, '~1')

// An unpaired UTF-16 surrogate: a high half not followed by a low half, or a
// low half not preceded by a high half. Deliberately a non-`u` regex, so it
// matches code units rather than code points.
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/g

/**
 * Replaces every unpaired surrogate with U+FFFD (spec/protocol.md §8.3,
 * step 0). Without this, removing a character that sits between two halves
 * joins them into a real supplementary code point (for example a tag
 * character) after the pass that would have removed it. U+FFFD is what Go's
 * JSON decoder already produces for the same `\uD800`-style escapes, so the
 * three SDKs agree on the same JSON input. Not reported as a finding: an SDK
 * whose decoder did the replacement cannot see it.
 */
const toWellFormed = (s: string): string => s.replace(LONE_SURROGATE, '\ufffd')

/**
 * Orders two well-formed strings by Unicode code point. JavaScript's `<`
 * compares UTF-16 code units, which puts U+10000 and above (surrogates,
 * D800–DFFF) before U+E000–FFFF; at the first differing unit, shift both so
 * that surrogates sort above E000–FFFF.
 */
function compareCodePoints(a: string, b: string): number {
  const n = Math.min(a.length, b.length)
  for (let i = 0; i < n; i++) {
    let x = a.charCodeAt(i)
    let y = b.charCodeAt(i)
    if (x === y) continue
    if (x >= 0xd800 && y >= 0xd800) {
      x += x >= 0xe000 ? -0x800 : 0x2000
      y += y >= 0xe000 ? -0x800 : 0x2000
    }
    return x - y
  }
  return a.length - b.length
}

function sanitizeString(input: string, path: string, findings: SanitizationFinding[]): string {
  let s = toWellFormed(input)
  for (const { kind, re } of STRIP_REGEXES) {
    const matches = s.match(re)
    if (matches && matches.length > 0) {
      findings.push({ path, kind, count: matches.length })
      s = s.replace(re, '')
    }
  }

  const normalized = s.normalize('NFKC')
  if (normalized !== s) {
    let count = 0
    for (const cp of s) if (cp.normalize('NFKC') !== cp) count++
    findings.push({ path, kind: 'nfkc-normalized', count: count || 1 })
    s = normalized
  }
  return s
}

function sanitizeValue(value: unknown, path: string, findings: SanitizationFinding[]): unknown {
  if (typeof value === 'string') return sanitizeString(value, path, findings)
  if (Array.isArray(value)) {
    return value.map((item, i) => sanitizeValue(item, `${path}/${i}`, findings))
  }
  if (value !== null && typeof value === 'object') {
    const src = value as Record<string, unknown>
    // Keys are not sanitized, only made well-formed (step 0). If two keys
    // become equal, the later one wins, as it does in a JSON decoder that
    // performs the replacement itself (Go's).
    const entries = new Map<string, unknown>()
    for (const key of Object.keys(src)) entries.set(toWellFormed(key), src[key])
    // setOwn: an own `__proto__` key stays an own member of the output (and
    // the output keeps Object.prototype), as JSON.parse would produce it.
    const out: Record<string, unknown> = {}
    for (const [key, item] of entries) {
      setOwn(out, key, sanitizeValue(item, `${path}/${escapeToken(key)}`, findings))
    }
    return out
  }
  return value
}

/**
 * Strips invisible / dangerous characters from every string in a JSON value —
 * every Unicode Default_Ignorable_Code_Point (tag block, zero-width and other
 * format characters, variation selectors, Hangul fillers), bidi controls, the
 * interlinear annotation controls U+FFF9–FFFB, and C0/C1 control chars other
 * than tab/newline/return — then applies NFKC normalization. Unpaired
 * surrogates (in strings and object keys) are first replaced with U+FFFD,
 * without a finding. The exact rules are normative in spec/protocol.md §8.3.
 * Returns the cleaned value plus a deterministic report of what was removed,
 * with findings sorted by path (in code point order), then kind. Pure;
 * sanitizing its own output reports `modified: false` (§8.3 states the
 * conditions).
 */
export function sanitize(value: unknown): {
  value: unknown
  report: Sanitization
} {
  const findings: SanitizationFinding[] = []
  const cleaned = sanitizeValue(value, '', findings)
  findings.sort(
    (a, b) => compareCodePoints(a.path, b.path) || (a.kind < b.kind ? -1 : a.kind > b.kind ? 1 : 0),
  )
  return { value: cleaned, report: { modified: findings.length > 0, findings } }
}

export type { AttestationResult, AttestationVerifier } from './attestation.js'
export {
  AttestationVerifierRegistry,
  DigestVerifier,
} from './attestation.js'
export type { CompileJsonSchemaOptions } from './json-schema-validator.js'
export { compileJsonSchema, SchemaCompilationError } from './json-schema-validator.js'
export type {
  KeyRegistrySource,
  ResolveResult,
  VerifyKeyRegistryOptions,
} from './key-registry.js'
export {
  buildKeyEntry,
  buildKeyRegistry,
  FileKeyRegistry,
  fingerprintKey,
  HttpKeyRegistry,
  KEY_REGISTRY_VERSION,
  resolveKey,
  StaticKeyRegistry,
  verifyKeyRegistry,
  verifyKeyRegistryUpdate,
} from './key-registry.js'
export type { KeylessBackend, KeylessBundle, KeylessIdentityPolicy } from './keyless.js'
export { KeylessVerifier, keylessSubjectDigest } from './keyless.js'
export {
  PROVIDERS_REGISTRY_VERSION,
  signProvidersRegistry,
  verifyProvidersRegistry,
} from './providers-registry.js'
export type { GlyphSigner } from './signer.js'
export { Ed25519Signer } from './signer.js'
