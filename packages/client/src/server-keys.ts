import {
  HttpKeyRegistry,
  type ResolveResult,
  resolveKey,
  verifyKeyRegistryUpdate,
} from '@glyphp/core'
import type { KeyRegistry } from '@glyphp/types'
import type { KeyRegistryStore } from './key-registry-store.js'

/** How long "this server publishes no registry" is remembered. */
const ABSENT_TTL_MS = 60_000

class NoRegistryError extends Error {}

/** The server's answer contradicts the registry it published before. */
export class RegistryHistoryError extends Error {
  constructor(
    readonly reason: 'rolled_back' | 'disappeared',
    message: string,
  ) {
    super(message)
  }
}

/**
 * The key registry a server publishes about itself at `GET /keys` (RFC-0001).
 * The endpoint is optional, so a 404 means "no registry" and every key resolves
 * as `unknown`. Once a valid registry was accepted, a 404 is an error instead,
 * and so is a registry that does not extend the accepted one: otherwise hiding
 * the registry, or serving an old one, would be enough to hide a revocation.
 *
 * The last accepted registry is kept in this instance, and in `store` when
 * given, which makes it survive a restart. A client that has never seen this
 * server cannot tell that the first registry it is shown is out of date.
 *
 * Caching of a valid registry and signature checks are HttpKeyRegistry's.
 */
export class ServerKeys {
  private http: HttpKeyRegistry
  private accepted?: KeyRegistry
  private absentUntil = 0
  private loading?: Promise<KeyRegistry>

  constructor(
    private baseUrl: string,
    private get: (url: string) => Promise<Response>,
    private store?: KeyRegistryStore,
  ) {
    this.http = this.connect()
  }

  async resolve(publicKey: string): Promise<ResolveResult> {
    if (!this.accepted && Date.now() < this.absentUntil) return { status: 'unknown' }
    let registry: KeyRegistry
    try {
      // Shared by concurrent calls, so that no answer from before a rotation
      // arrives after a newer one was accepted.
      this.loading ??= this.load().finally(() => {
        this.loading = undefined
      })
      registry = await this.loading
    } catch (err) {
      if (!(err instanceof NoRegistryError)) throw err
      if (this.accepted ?? (await this.store?.get(this.storeKey()))) {
        throw new RegistryHistoryError('disappeared', `${err.message}. ${this.recovery()}`)
      }
      this.absentUntil = Date.now() + ABSENT_TTL_MS
      return { status: 'unknown' }
    }
    return resolveKey(registry, publicKey)
  }

  private async load(): Promise<KeyRegistry> {
    const registry = await this.http.registry()
    // The cached registry is the same object until it is fetched again.
    if (registry === this.accepted) return registry
    try {
      await this.accept(registry)
      return registry
    } catch (err) {
      if (!(err instanceof RegistryHistoryError)) throw err
    }
    // One replica may lag behind a rotation: ask once more before refusing.
    const again = await this.http.registry()
    await this.accept(again)
    return again
  }

  private async accept(registry: KeyRegistry): Promise<void> {
    const extend = (stored?: KeyRegistry): KeyRegistry => {
      const previous = stored ?? this.accepted
      if (previous && !verifyKeyRegistryUpdate(previous, registry)) {
        throw new RegistryHistoryError(
          'rolled_back',
          `the registry at GET /keys does not extend the one this server published before: a known key or a revocation is missing or was changed. ${this.recovery()}`,
        )
      }
      return registry
    }
    try {
      if (this.store) await this.store.update(this.storeKey(), extend)
      else extend()
    } catch (err) {
      // Drop the cached copy, so the next call asks the server again.
      this.http = this.connect()
      throw err
    }
    this.accepted = registry
  }

  private connect(): HttpKeyRegistry {
    return new HttpKeyRegistry(this.baseUrl, {
      fetchImpl: async (input) => {
        const res = await this.get(String(input))
        if (res.status === 404) {
          throw new NoRegistryError('the server no longer publishes GET /keys (404)')
        }
        return res
      },
    })
  }

  /** What an operator does when the provider really started over. */
  private recovery(): string {
    const forget = this.store
      ? `delete the entry "${this.storeKey()}" from the keyRegistryStore and `
      : ''
    return `This can hide a revocation. If the provider confirms the change, ${forget}restart this client`
  }

  /** The normalized registry URL, so two spellings of a server share a memory. */
  private storeKey(): string {
    return new URL(`${this.baseUrl}/keys`).href
  }
}
