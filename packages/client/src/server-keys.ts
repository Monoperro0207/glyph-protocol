import { HttpKeyRegistry, type ResolveResult } from '@glyphp/core'

/** How long "this server publishes no registry" is remembered. */
const ABSENT_TTL_MS = 60_000

class NoRegistryError extends Error {}

/**
 * The key registry a server publishes about itself at `GET /keys` (RFC-0001).
 * The endpoint is optional, so a 404 means "no registry" and every key resolves
 * as `unknown`. Once this instance has seen a valid registry a 404 is an error
 * instead: otherwise hiding the registry would be enough to hide a revocation.
 * Caching of a valid registry and signature checks are HttpKeyRegistry's.
 */
export class ServerKeys {
  private http: HttpKeyRegistry
  private seen = false
  private absentUntil = 0

  constructor(baseUrl: string, get: (url: string) => Promise<Response>) {
    this.http = new HttpKeyRegistry(baseUrl, {
      fetchImpl: async (input) => {
        const res = await get(String(input))
        if (res.status === 404) {
          throw new NoRegistryError('the server no longer publishes GET /keys (404)')
        }
        return res
      },
    })
  }

  async resolve(publicKey: string): Promise<ResolveResult> {
    if (!this.seen && Date.now() < this.absentUntil) return { status: 'unknown' }
    try {
      const result = await this.http.resolve(publicKey)
      this.seen = true
      return result
    } catch (err) {
      if (this.seen || !(err instanceof NoRegistryError)) throw err
      this.absentUntil = Date.now() + ABSENT_TTL_MS
      return { status: 'unknown' }
    }
  }
}
