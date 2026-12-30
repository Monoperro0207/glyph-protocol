import { createHash } from 'node:crypto'
import { readFile, rename, writeFile } from 'node:fs/promises'
import type { KeyEntry, KeyRegistry } from '@glyphp/types'
import * as ed from '@noble/ed25519'
import { canonicalHash } from './index.js'

const toHex = (bytes: Uint8Array): string => Buffer.from(bytes).toString('hex')
const fromHex = (hex: string): Uint8Array => new Uint8Array(Buffer.from(hex, 'hex'))

export const KEY_REGISTRY_VERSION = '1.0'

/** Deterministic fingerprint of a hex ed25519 public key. */
export function fingerprintKey(publicKey: string): string {
  return createHash('sha256').update(publicKey).digest('hex')
}

/**
 * Canonical hash of every `KeyEntry` field except `signature` — the message
 * the parent key signs to authorise the entry. The fields are picked in a
 * fixed order so the hash is deterministic across hosts.
 */
function entrySigningPayload(entry: KeyEntry): string {
  const picked: Record<string, unknown> = {
    fingerprint: entry.fingerprint,
    publicKey: entry.publicKey,
    validFrom: entry.validFrom,
    signedBy: entry.signedBy ?? null,
  }
  return canonicalHash(picked)
}

/**
 * Canonical hash of every `KeyRegistry` field except `signature` — the
 * message the currently active key signs to authorise the entire registry.
 */
function registrySigningPayload(reg: Omit<KeyRegistry, 'signature'>): string {
  return canonicalHash({
    registryVersion: reg.registryVersion,
    serverId: reg.serverId,
    active: reg.active,
    keys: reg.keys,
    issuedAt: reg.issuedAt,
    ttlSeconds: reg.ttlSeconds,
  })
}

const HEX = /^(?:[0-9a-f]{2})+$/i

// `Buffer.from(…, 'hex')` silently drops everything after the first non-hex
// character, so the text is checked first.
const verifyHex = (signature: string, payload: string, publicKey: string): boolean =>
  HEX.test(signature) &&
  HEX.test(publicKey) &&
  ed.verify(fromHex(signature), new TextEncoder().encode(payload), fromHex(publicKey))

export interface VerifyKeyRegistryOptions {
  /** Expected fingerprint of the genesis key, obtained out of band. */
  genesisFingerprint?: string
}

/**
 * Verifies the entire chain-of-trust of a `KeyRegistry`:
 *
 *  - `fingerprint` matches `sha256(publicKey)` for every entry, and no two
 *    entries share one.
 *  - Exactly one entry, the genesis, has no `signedBy`. It matches
 *    `options.genesisFingerprint` when given.
 *  - Every other entry has a `signature` that verifies against its `signedBy`
 *    entry's public key, and following `signedBy` from it reaches the genesis.
 *  - The outer signature was produced by the entry whose fingerprint is
 *    `active`, and that entry is not revoked.
 *
 * Returns `true` only when every check passes. Malformed input returns `false`.
 */
export function verifyKeyRegistry(
  registry: KeyRegistry,
  options: VerifyKeyRegistryOptions = {},
): boolean {
  try {
    return checkKeyRegistry(registry, options)
  } catch {
    // Untrusted JSON: a missing field or a wrong-sized key or signature throws.
    return false
  }
}

function checkKeyRegistry(registry: KeyRegistry, options: VerifyKeyRegistryOptions): boolean {
  if (registry.registryVersion !== KEY_REGISTRY_VERSION) return false
  if (typeof registry.serverId !== 'string' || typeof registry.issuedAt !== 'string') return false
  if (typeof registry.ttlSeconds !== 'number' || !Array.isArray(registry.keys)) return false
  const byFingerprint = new Map<string, KeyEntry>()
  for (const entry of registry.keys) {
    if (typeof entry.validFrom !== 'string') return false
    // One spelling per key: another case would be a second fingerprint for it.
    if (entry.publicKey !== entry.publicKey.toLowerCase()) return false
    if (fingerprintKey(entry.publicKey) !== entry.fingerprint) return false
    if (byFingerprint.has(entry.fingerprint)) return false
    byFingerprint.set(entry.fingerprint, entry)
  }

  const [genesis, ...others] = registry.keys.filter((e) => e.signedBy == null)
  if (!genesis || others.length > 0) return false
  const { genesisFingerprint } = options
  if (genesisFingerprint !== undefined && genesis.fingerprint !== genesisFingerprint) return false

  // Each non-genesis entry must verify against its signedBy.
  for (const entry of registry.keys) {
    if (entry === genesis) continue
    const parent = byFingerprint.get(entry.signedBy as string)
    if (!parent) return false
    const payload = entrySigningPayload(entry)
    if (!verifyHex(entry.signature as string, payload, parent.publicKey)) return false
  }
  // Walk the chain down from the genesis (a Set also visits members added
  // while iterating). Self-signed entries and cycles are never reached.
  const reached = new Set([genesis.fingerprint])
  for (const parent of reached) {
    for (const entry of registry.keys) {
      if (entry.signedBy === parent) reached.add(entry.fingerprint)
    }
  }
  if (reached.size !== registry.keys.length) return false

  // Outer signature must verify against the active key.
  const active = byFingerprint.get(registry.active)
  if (!active || active.revokedAt != null) return false
  return verifyHex(registry.signature, registrySigningPayload(registry), active.publicKey)
}

/**
 * Whether `next` is a legitimate successor of `previous`, a registry accepted
 * earlier from the same server. {@link verifyKeyRegistry} judges one registry
 * on its own, so it also accepts an old one, or a fork signed by a key that has
 * been revoked since. This returns `true` only when:
 *
 *  - both registries verify and have the same genesis,
 *  - every entry of `previous` is still in `next`, matched by `publicKey` in
 *    lower case, with the same `fingerprint`, `validFrom` and `signedBy`. The
 *    genesis may change its `validFrom`: no key signs it, and servers that
 *    build their registry at startup date it anew each time,
 *  - every entry with a `revokedAt` in `previous`, whatever its value, has one
 *    in `next`,
 *  - no new entry is signed by a key that `previous` already lists as revoked:
 *    only whoever took that key would still sign with it.
 *
 * New entries and new revocations are allowed. It cannot tell that the first
 * registry a consumer ever sees is already out of date.
 */
export function verifyKeyRegistryUpdate(previous: KeyRegistry, next: KeyRegistry): boolean {
  if (!verifyKeyRegistry(previous)) return false
  const genesisFingerprint = previous.keys.find((e) => e.signedBy == null)?.fingerprint
  if (!verifyKeyRegistry(next, { genesisFingerprint })) return false
  const known = new Set(previous.keys.map((e) => e.fingerprint))
  const revoked = new Set(
    previous.keys.filter((e) => e.revokedAt != null).map((e) => e.fingerprint),
  )
  const signedByRevoked = next.keys.some(
    (e) => !known.has(e.fingerprint) && revoked.has(e.signedBy as string),
  )
  if (signedByRevoked) return false
  const byPublicKey = new Map(next.keys.map((e) => [e.publicKey.toLowerCase(), e]))
  return previous.keys.every((before) => {
    const after = byPublicKey.get(before.publicKey.toLowerCase())
    if (!after) return false
    // The genesis was already matched by its fingerprint above.
    const isGenesis = before.signedBy == null
    if (!isGenesis && entrySigningPayload(after) !== entrySigningPayload(before)) return false
    return before.revokedAt == null || after.revokedAt != null
  })
}

/**
 * Looks up the registry entry that vouches for a signing key. Returns the
 * entry plus a `reason` flag when the key is unusable.
 *
 * Fails closed: a `revokedAt` of any value means `revoked` whatever `at` is,
 * and an unreadable timestamp or `at` never yields `active` or `retired`.
 * Does not verify the registry; call {@link verifyKeyRegistry} first.
 */
export type ResolveResult =
  | { status: 'active' | 'retired'; entry: KeyEntry }
  | { status: 'revoked' | 'expired' | 'not-yet-valid'; entry: KeyEntry; reason?: string }
  | { status: 'unknown' }

// `Date.parse` alone also accepts free text such as "foo 2014".
const RFC_3339 = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/

/** Epoch milliseconds, or `NaN` (which fails every comparison) if unreadable. */
const asTime = (value: string): number => (RFC_3339.test(value) ? Date.parse(value) : Number.NaN)

export function resolveKey(
  registry: KeyRegistry,
  publicKey: string,
  at: Date = new Date(),
): ResolveResult {
  const target = fingerprintKey(publicKey.toLowerCase())
  const now = at.getTime()
  for (const entry of registry.keys) {
    if (entry.fingerprint !== target) continue
    if (entry.revokedAt != null) {
      return { status: 'revoked', entry, reason: entry.revocationReason }
    }
    // Negated comparisons, so that NaN is rejected.
    if (!(asTime(entry.validFrom) <= now)) return { status: 'not-yet-valid', entry }
    if (entry.validUntil == null) return { status: 'active', entry }
    if (!(now < asTime(entry.validUntil))) return { status: 'expired', entry }
    return { status: 'retired', entry }
  }
  return { status: 'unknown' }
}

// ---- registry builders -----------------------------------------------------

export interface BuildRegistryOptions {
  serverId: string
  /** All known keys, oldest first. The last non-revoked one is treated as active. */
  entries: KeyEntry[]
  /** Hex private key of the currently active entry (to sign the outer registry). */
  activePrivateKey: string
  ttlSeconds?: number
  issuedAt?: string
}

/**
 * Builds and signs a `KeyRegistry` from its entries + the active private key.
 * Used both at startup (single-key genesis) and during rotation/revocation.
 */
export function buildKeyRegistry(opts: BuildRegistryOptions): KeyRegistry {
  const issuedAt = opts.issuedAt ?? new Date().toISOString()
  const ttlSeconds = opts.ttlSeconds ?? 3600
  // Active key = the last entry without validUntil and without revokedAt.
  const active = [...opts.entries].reverse().find((e) => !e.validUntil && !e.revokedAt)
  if (!active) {
    throw new Error('buildKeyRegistry: no active (non-retired, non-revoked) key in entries')
  }
  const base: Omit<KeyRegistry, 'signature'> = {
    registryVersion: KEY_REGISTRY_VERSION,
    serverId: opts.serverId,
    active: active.fingerprint,
    keys: opts.entries,
    issuedAt,
    ttlSeconds,
  }
  const signature = toHex(
    ed.sign(new TextEncoder().encode(registrySigningPayload(base)), fromHex(opts.activePrivateKey)),
  )
  return { ...base, signature }
}

/**
 * Produces the signed entry that introduces a new key, authorised by an
 * existing key. The genesis entry calls this without a parent and the
 * caller drops the resulting signature/signedBy.
 */
export function buildKeyEntry(
  publicKey: string,
  validFrom: string,
  parent?: { fingerprint: string; privateKey: string },
): KeyEntry {
  const fingerprint = fingerprintKey(publicKey)
  const base: KeyEntry = {
    fingerprint,
    publicKey,
    validFrom,
    signedBy: parent?.fingerprint,
  }
  if (!parent) return base
  const signature = toHex(
    ed.sign(new TextEncoder().encode(entrySigningPayload(base)), fromHex(parent.privateKey)),
  )
  return { ...base, signature }
}

// ---- KeyRegistry sources ---------------------------------------------------

/**
 * The two operations a verification path needs from a key source:
 *
 *  - resolve a public key to its registry status,
 *  - hand back the full registry for inspection.
 *
 * Implementations include in-memory, file-backed and HTTP-backed registries.
 */
export interface KeyRegistrySource {
  resolve(publicKey: string, at?: Date): Promise<ResolveResult>
  registry(): Promise<KeyRegistry>
}

/** Simple wrapper around an already-built registry. */
export class StaticKeyRegistry implements KeyRegistrySource {
  constructor(private value: KeyRegistry) {}
  async registry(): Promise<KeyRegistry> {
    return this.value
  }
  async resolve(publicKey: string, at?: Date): Promise<ResolveResult> {
    return resolveKey(this.value, publicKey, at)
  }
  /** Replace the contained registry (used by FileKeyRegistry). */
  update(next: KeyRegistry): void {
    this.value = next
  }
}

/**
 * A registry persisted to a JSON file. Writes are atomic (write-to-temp +
 * rename), so a crash mid-write leaves the previous valid registry intact.
 */
export class FileKeyRegistry implements KeyRegistrySource {
  private cache?: KeyRegistry
  constructor(private path: string) {}

  async load(): Promise<KeyRegistry> {
    if (this.cache) return this.cache
    const raw = await readFile(this.path, 'utf8')
    const parsed = JSON.parse(raw) as KeyRegistry
    if (!verifyKeyRegistry(parsed)) {
      throw new Error(`FileKeyRegistry: signature verification failed (${this.path})`)
    }
    this.cache = parsed
    return parsed
  }

  async save(registry: KeyRegistry): Promise<void> {
    if (!verifyKeyRegistry(registry)) {
      throw new Error('FileKeyRegistry: refusing to save an unsigned registry')
    }
    const tmp = `${this.path}.${process.pid}.tmp`
    await writeFile(tmp, `${JSON.stringify(registry, null, 2)}\n`, 'utf8')
    await rename(tmp, this.path)
    this.cache = registry
  }

  async registry(): Promise<KeyRegistry> {
    return this.load()
  }

  async resolve(publicKey: string, at?: Date): Promise<ResolveResult> {
    return resolveKey(await this.load(), publicKey, at)
  }
}

/**
 * A registry fetched from a remote Glyph server's `GET /keys` endpoint.
 * Caches the response for at most `min(ttlSeconds, maxAge)` and refetches
 * after that. Verifies the chain-of-trust on every fresh fetch; set
 * `genesisFingerprint` to also pin the key the chain must start from.
 */
export class HttpKeyRegistry implements KeyRegistrySource {
  private cache?: { value: KeyRegistry; expiresAt: number }
  constructor(
    private baseUrl: string,
    private options: VerifyKeyRegistryOptions & {
      maxAgeSeconds?: number
      fetchImpl?: typeof fetch
    } = {},
  ) {}

  async registry(): Promise<KeyRegistry> {
    const now = Date.now()
    if (this.cache && this.cache.expiresAt > now) return this.cache.value
    const f = this.options.fetchImpl ?? fetch
    const res = await f(`${this.baseUrl.replace(/\/$/, '')}/keys`)
    if (!res.ok) {
      throw new Error(`HttpKeyRegistry: GET /keys returned ${res.status} ${res.statusText}`)
    }
    const parsed = (await res.json()) as KeyRegistry
    if (!verifyKeyRegistry(parsed, this.options)) {
      throw new Error('HttpKeyRegistry: signature verification failed')
    }
    const ttl = Math.min(parsed.ttlSeconds, this.options.maxAgeSeconds ?? 3600)
    this.cache = { value: parsed, expiresAt: now + ttl * 1000 }
    return parsed
  }

  async resolve(publicKey: string, at?: Date): Promise<ResolveResult> {
    return resolveKey(await this.registry(), publicKey, at)
  }
}
