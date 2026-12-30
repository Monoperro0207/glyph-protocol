import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import type { ProviderTrustEntry } from '@glyphp/types'

/** Limits for HTTP discovery. A trust entry is a few hundred bytes. */
const HTTP_TIMEOUT_MS = 5_000
const HTTP_MAX_BYTES = 64 * 1024

const DNS_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?'
// The last label starts with a letter: a URL parser reads a host that ends in
// a number (`127.1`, `0x7f.0x1`) as an IPv4 address.
const DNS_HOSTNAME = new RegExp(`^(?:${DNS_LABEL}\\.)+(?=[a-z])${DNS_LABEL}$`)

/**
 * True for a lower-case DNS name with two labels or more: no port, path,
 * userinfo, IP address or localhost. Upper case is refused because genesis
 * pins are looked up by the exact provider string, so another spelling of a
 * domain would escape its pin.
 */
function isDnsHostname(value: string): boolean {
  return value.length <= 253 && DNS_HOSTNAME.test(value) && !value.endsWith('.localhost')
}

/**
 * ProviderTrustResolver discovers and caches trust entries for glyph
 * providers. Discovery follows a fixed chain:
 *
 * 1. **Explicit** — entries passed in the constructor.
 * 2. **Filesystem** — reads `.glyph-trust.json` from `cwd` (or
 *    `fsDiscoveryPath`).
 * 3. **HTTP** — with `httpDiscovery`, fetches
 *    `https://{provider}/.well-known/glyph-trust`, only for a provider that is
 *    a DNS name the operator allowed: listed in `allowedDomains`, or with a
 *    pin in `genesis`. The provider name comes from an untrusted card, and a
 *    domain vouches for itself, so any other provider resolves to nothing.
 *
 * The first source that returns a valid entry wins. Entries are cached
 * in-memory; subsequent resolves return the cached entry.
 *
 * ## Genesis pinning (TRUSTREG-003)
 *
 * On the first encounter of a provider the resolver pins its genesis key
 * (`entry.genesisKey` when present, otherwise the first public key in
 * `entry.publicKeys`). Subsequent resolutions for the same provider must
 * present the same genesis key — a mismatch is treated as a distrust
 * signal and returns `undefined`.
 *
 * Genesis state is per-resolver instance. Consumers that need persistence
 * across restarts should save and restore {@link getGenesisSnapshot}.
 */
export class ProviderTrustResolver {
  private cache = new Map<string, ProviderTrustEntry>()
  private genesisPins = new Map<string, string>()
  private httpDiscovery: boolean
  private allowedDomains: Set<string>
  private fsDiscoveryPath: string
  private fetchImpl: typeof fetch

  constructor(options: {
    /**
     * Look providers up over HTTPS. Defaults to `false`. Only for domains
     * allowed by `allowedDomains` or `genesis`; without either, nothing is.
     */
    httpDiscovery?: boolean
    /**
     * Domains `httpDiscovery` may ask, matched exactly (`acme.com` does not
     * include `tools.acme.com`). Listing one means trusting whoever controls
     * it to name the signing keys of the provider with that name.
     */
    allowedDomains?: string[]
    fsDiscoveryPath?: string
    explicit?: ProviderTrustEntry[]
    /**
     * Inject a fetch implementation for testing. Defaults to the global
     * `fetch`.
     */
    fetchImpl?: typeof fetch
    /**
     * Pre-seeded genesis pins, e.g. restored from a previous session or
     * injected for testing. Keys are provider identifiers; values are
     * genesis key hex strings. A pin also allows `httpDiscovery` to ask that
     * provider's domain, and the entry found there must match it.
     */
    genesis?: Map<string, string>
  }) {
    this.httpDiscovery = options.httpDiscovery ?? false
    this.allowedDomains = new Set(options.allowedDomains?.map((d) => d.toLowerCase()))
    this.fsDiscoveryPath = options.fsDiscoveryPath ?? process.cwd()
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch

    if (options.genesis) {
      for (const [provider, key] of options.genesis) {
        this.genesisPins.set(provider, key)
      }
    }

    for (const entry of options.explicit ?? []) {
      this.cache.set(entry.provider, entry)
    }
  }

  /**
   * Resolves a provider to its trust entry. Returns `undefined` when:
   * - No discovery source returned an entry,
   * - A genesis pin exists and the new entry does not match it.
   */
  async resolve(provider: string): Promise<ProviderTrustEntry | undefined> {
    // 1. Check in-memory cache.
    const cached = this.cache.get(provider)
    if (cached) return this.enforceGenesis(provider, cached)

    // 2. Filesystem discovery.
    const fsEntry = await this.resolveFromFilesystem(provider)
    if (fsEntry) {
      this.cache.set(provider, fsEntry)
      return this.enforceGenesis(provider, fsEntry)
    }

    // 3. HTTP discovery.
    if (this.httpDiscovery) {
      const httpEntry = await this.resolveFromHttp(provider)
      if (httpEntry) {
        this.cache.set(provider, httpEntry)
        return this.enforceGenesis(provider, httpEntry)
      }
    }

    return undefined
  }

  /** All currently known provider identifiers. */
  list(): string[] {
    return Array.from(this.cache.keys())
  }

  /**
   * Returns the pinned genesis key for a provider, or `undefined` if the
   * provider has never been encountered (or was never resolved
   * successfully).
   */
  getGenesis(provider: string): string | undefined {
    return this.genesisPins.get(provider)
  }

  /**
   * Returns a snapshot of the current genesis pins suitable for
   * serialisation or for injecting into a new resolver instance.
   */
  getGenesisSnapshot(): Map<string, string> {
    return new Map(this.genesisPins)
  }

  // -- private ----------------------------------------------------------------

  /**
   * If the provider is new, pin its genesis key. If it already has a pinned
   * genesis, the entry's genesis must match — otherwise this is a distrust
   * signal and we return `undefined`.
   */
  private enforceGenesis(
    provider: string,
    entry: ProviderTrustEntry,
  ): ProviderTrustEntry | undefined {
    const candidateGenesis = entry.genesisKey ?? entry.publicKeys[0] ?? undefined
    if (!candidateGenesis) return entry // nothing to pin

    const pinned = this.genesisPins.get(provider)
    if (!pinned) {
      // First encounter — pin.
      this.genesisPins.set(provider, candidateGenesis)
      return entry
    }

    if (candidateGenesis !== pinned) return undefined
    return entry
  }

  private async resolveFromFilesystem(provider: string): Promise<ProviderTrustEntry | undefined> {
    const path = join(this.fsDiscoveryPath, '.glyph-trust.json')
    try {
      const raw = await readFile(path, 'utf8')
      const parsed = JSON.parse(raw) as ProviderTrustEntry
      if (!this.isValidEntry(parsed)) return undefined
      if (parsed.provider === provider) return parsed
      return undefined
    } catch {
      // File missing, unreadable, or invalid JSON — that's fine.
      return undefined
    }
  }

  private async resolveFromHttp(provider: string): Promise<ProviderTrustEntry | undefined> {
    if (!isDnsHostname(provider)) return undefined
    // Every provider resolved before is in the cache, so a pin seen here is one
    // the operator seeded.
    if (!this.allowedDomains.has(provider) && !this.genesisPins.has(provider)) return undefined
    const abort = new AbortController()
    const timer = setTimeout(() => abort.abort(), HTTP_TIMEOUT_MS)
    try {
      const res = await this.fetchImpl(`https://${provider}/.well-known/glyph-trust`, {
        redirect: 'error',
        signal: abort.signal,
      })
      if (!res.ok) return undefined
      const parsed = JSON.parse(await readCapped(res)) as ProviderTrustEntry
      if (!this.isValidEntry(parsed) || parsed.provider !== provider) return undefined
      return parsed
    } catch {
      return undefined
    } finally {
      clearTimeout(timer)
    }
  }

  /** Lightweight structural validation so we don't trust garbage. */
  private isValidEntry(value: unknown): value is ProviderTrustEntry {
    if (!value || typeof value !== 'object') return false
    const entry = value as Record<string, unknown>
    return (
      typeof entry.provider === 'string' &&
      entry.provider.length > 0 &&
      Array.isArray(entry.publicKeys) &&
      entry.publicKeys.length > 0 &&
      entry.publicKeys.every((k: unknown) => typeof k === 'string' && k.length > 0)
    )
  }
}

/** The body as text. Throws, dropping the rest, once it exceeds the limit. */
async function readCapped(res: Response): Promise<string> {
  const chunks: Uint8Array[] = []
  let size = 0
  for await (const chunk of res.body ?? []) {
    size += chunk.byteLength
    if (size > HTTP_MAX_BYTES) throw new Error('trust entry too large')
    chunks.push(chunk)
  }
  return Buffer.concat(chunks).toString('utf8')
}
