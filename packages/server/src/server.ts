import { randomUUID } from 'node:crypto'
import { createRequire } from 'node:module'
import type { GlyphKeyPair, GlyphSigner, KeyRegistrySource } from '@glyphp/core'
import {
  applyDepth,
  canonicalHash,
  computeGlyphId,
  Ed25519Signer,
  generateKeyPair,
  sanitize,
  sealResult,
  toLexiconEntry,
} from '@glyphp/core'
import type {
  CallReceipt,
  ConfirmationTicket,
  GlyphCard,
  HandshakeRequest,
  HandshakeResponse,
  UpdateManifest,
} from '@glyphp/types'
import { MANIFEST_VERSION, PROTOCOL_VERSION, RECEIPT_VERSION } from '@glyphp/types'
import { serve } from '@hono/node-server'
import type { Context } from 'hono'
import { Hono } from 'hono'
import type { GlyphDefinition } from './define.js'
import { errorResponse } from './errors.js'
import { KeyedLock } from './keyed-lock.js'
import type { AuthConfig, RateLimitConfig } from './middleware.js'
import { authMiddleware, buildVerify, callerIdentity, rateLimitMiddleware } from './middleware.js'
import type { CallerPrincipal, PolicyResolver } from './policy.js'
import { missingScopes } from './policy.js'
import type { ConfirmationStore, DedupeStore, RateLimitStore } from './stores.js'
import { MemoryConfirmationStore, MemoryDedupeStore } from './stores.js'

// Resolved from package.json so /health and handshake report the real
// release instead of a hardcoded constant. Works from src/ and dist/ alike.
const SERVER_VERSION: string = createRequire(import.meta.url)('../package.json').version
const CONFIRMATION_TTL_MS = 5 * 60_000
const MAX_PENDING_CONFIRMATIONS = 10_000
const DEFAULT_CALL_TIMEOUT_MS = 30_000
const MAX_BODY_BYTES = 1_048_576
// The callId is signed into the receipt, so its size is bounded.
const MAX_CALL_ID_LENGTH = 256
const MAX_BODY_DEPTH = 512
const CARD_DEPTHS = ['minimal', 'standard', 'rich'] as const

/**
 * Minimal logging seam. Defaults to `console`; inject a structured logger
 * (pino, winston, an OTel bridge) to own the server's operational output.
 */
export interface GlyphLogger {
  info(message: string, ...args: unknown[]): void
  warn(message: string, ...args: unknown[]): void
  error(message: string, ...args: unknown[]): void
}

class HandlerTimeoutError extends Error {}

/** Thrown when a request body cannot be parsed as JSON. */
class MalformedJsonError extends Error {}

/** Thrown when a request body is valid JSON but cannot be accepted. The message is sent. */
class InvalidBodyError extends Error {}

/** Thrown when the request body exceeds the size limit. */
class PayloadTooLargeError extends Error {}

/**
 * Reads a request body in chunks and stops as soon as it exceeds the limit,
 * whatever Content-Length says (it is absent from chunked requests).
 */
async function readBody(c: Context, maxBytes: number): Promise<Uint8Array<ArrayBuffer>> {
  const chunks: Uint8Array[] = []
  let size = 0
  const reader = c.req.raw.body?.getReader()
  while (reader) {
    const { done, value } = await reader.read()
    if (done) break
    size += value.byteLength
    if (size > maxBytes) {
      await reader.cancel().catch(() => {})
      throw new PayloadTooLargeError()
    }
    chunks.push(value)
  }
  const body = new Uint8Array(size)
  let offset = 0
  for (const chunk of chunks) {
    body.set(chunk, offset)
    offset += chunk.byteLength
  }
  return body
}

/** Reads and parses a request body that must be a JSON object, enforcing a size limit. */
async function readJson<T>(c: Context, maxBytes: number): Promise<T> {
  const contentLength = c.req.header('content-length')
  if (contentLength) {
    const length = Number.parseInt(contentLength, 10)
    if (!Number.isNaN(length) && length > maxBytes) {
      throw new PayloadTooLargeError()
    }
  }
  let body: Uint8Array<ArrayBuffer>
  try {
    body = await readBody(c, maxBytes)
  } catch (err) {
    if (err instanceof PayloadTooLargeError) throw err
    throw new MalformedJsonError()
  }
  // The stream is spent: put the bytes back for a policy resolver that reads them.
  // Built from its parts, because a native Request refuses the Node adapter's own.
  const { url, method, headers, signal } = c.req.raw
  c.req.raw = new Request(url, { method, headers, signal, body })
  let parsed: unknown
  try {
    parsed = JSON.parse(new TextDecoder().decode(body))
  } catch {
    throw new MalformedJsonError()
  }
  if (parsed === null || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new InvalidBodyError('Request body must be a JSON object')
  }
  assertHashable(parsed)
  return parsed as T
}

/**
 * Refuses what has no canonical form of its own: `1e999` parses to `Infinity`,
 * which hashes as `null`, and hashing a value nested too deeply overflows the
 * stack. The walk goes level by level, so it cannot overflow itself.
 */
function assertHashable(body: object): void {
  let level: unknown[] = [body]
  for (let depth = 1; level.length > 0; depth++) {
    if (depth > MAX_BODY_DEPTH) {
      throw new InvalidBodyError(`Request body is nested more than ${MAX_BODY_DEPTH} levels deep`)
    }
    const next: unknown[] = []
    for (const node of level) {
      for (const value of Object.values(node as object)) {
        if (typeof value === 'number' && !Number.isFinite(value)) {
          throw new InvalidBodyError('Request body holds a number out of range')
        }
        if (value !== null && typeof value === 'object') next.push(value)
      }
    }
    level = next
  }
}

/**
 * The commitment stored with a confirmation ticket. It covers the caller as
 * well as the input, so a leaked token is useless to anyone else, and custom
 * stores need no new field. `raw` is the input as sent: the parsed one alone
 * is not enough, because a Date, Set or Map in it hashes as `{}`.
 */
function confirmationHash(raw: unknown, input: unknown, caller: Record<string, string>): string {
  return canonicalHash({ raw, input, caller })
}

/** Refuses a card whose id is not its own, before any signer sees it. */
function assertCardId(card: GlyphCard): void {
  if (computeGlyphId(card) !== card.id) {
    throw new Error(`Cannot register "${card.name}": the card id does not match its content`)
  }
}

/**
 * True for a callId that can be signed into the receipt and written to an audit
 * log as it is: bounded, valid Unicode, and free of the characters sanitize()
 * strips and of the line breaks and tabs it keeps. Visible text that NFKC would rewrite is
 * fine, so that finding is ignored.
 */
function isValidCallId(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= MAX_CALL_ID_LENGTH &&
    !/[\t\n\r\u2028\u2029\p{Surrogate}]/u.test(value) &&
    sanitize(value).report.findings.every((f) => f.kind === 'nfkc-normalized')
  )
}

/** How many problems of one value are sent back: a list of wrong items can hold thousands. */
const MAX_REPORTED_ISSUES = 50

function invalidValue(
  c: Context,
  status: 400 | 502,
  code: 'VALIDATION_FAILED' | 'OUTPUT_VALIDATION_FAILED',
  message: string,
  issues: readonly unknown[],
) {
  return issues.length <= MAX_REPORTED_ISSUES
    ? errorResponse(c, status, code, message, issues)
    : errorResponse(
        c,
        status,
        code,
        `${message} (first ${MAX_REPORTED_ISSUES} of ${issues.length} problems)`,
        issues.slice(0, MAX_REPORTED_ISSUES),
      )
}

/**
 * The input is required, but a permissive schema accepts `undefined`, which has
 * no canonical form: it cannot be hashed into a ticket or a receipt.
 */
function missingInput(c: Context) {
  return errorResponse(c, 400, 'VALIDATION_FAILED', 'input is required')
}

function withTimeout<T>(promise: Promise<T>, ms: number, onTimeout?: () => void): Promise<T> {
  let timer: NodeJS.Timeout | undefined
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      onTimeout?.()
      reject(new HandlerTimeoutError())
    }, ms)
  })
  return Promise.race([promise, timeout]).finally(() => clearTimeout(timer))
}

/** True when `hostname` only accepts connections from this machine. */
function isLoopback(hostname: string | undefined): boolean {
  return hostname === 'localhost' || hostname === '::1' || /^127\./.test(hostname ?? '')
}

export class GlyphServer {
  private app = new Hono()
  private glyphs = new Map<string, GlyphDefinition<any, any>>()
  private manifests = new Map<string, UpdateManifest>()
  private confirmations: ConfirmationStore
  private rateLimitStore?: RateLimitStore
  private dedupe?: { ttlMs: number; store: DedupeStore }
  private dedupeLock = new KeyedLock()
  private logger: GlyphLogger
  private warnedUnidentified = false
  private port: number
  private hostname?: string
  private signer: GlyphSigner
  private auth?: AuthConfig
  private rateLimit?: RateLimitConfig
  private callTimeoutMs: number
  private onCall?: (receipt: CallReceipt) => void
  private keyRegistry?: KeyRegistrySource
  private policy?: PolicyResolver
  private maxPendingConfirmations: number
  private maxBodyBytes: number

  constructor(options?: {
    port?: number
    /**
     * Network interface to listen on. Pass `'127.0.0.1'` for a server only
     * this machine should reach. Unset, Node listens on every interface, so
     * other machines on the network can connect; `start()` warns when that is
     * the case and no `auth` is configured.
     */
    hostname?: string
    keyPair?: GlyphKeyPair
    /** Pluggable signer — when provided, takes precedence over keyPair. */
    signer?: GlyphSigner
    auth?: AuthConfig
    rateLimit?: RateLimitConfig
    callTimeoutMs?: number
    onCall?: (receipt: CallReceipt) => void
    /**
     * Optional KeyRegistry source — when provided, served from `GET /keys`
     * so clients can verify which keys this server currently signs with.
     * See `spec/rfcs/RFC-0001-key-registry.md`.
     */
    keyRegistry?: KeyRegistrySource
    /**
     * Optional principal resolver. Called per request to decide which
     * scopes/tenant the caller carries. When set, glyphs that declare
     * `requiredScopes` are enforced; when unset, any glyph that declares
     * scopes is rejected with `403 INSUFFICIENT_SCOPE`. See
     * `spec/rfcs/RFC-0002-policy-layer.md`.
     */
    policy?: PolicyResolver
    /** Hard cap on the number of unexpired pending confirmations (default 10_000). */
    maxPendingConfirmations?: number
    /** Max request body size in bytes (default 1_048_576 = 1 MiB). */
    maxBodyBytes?: number
    /**
     * Storage for single-use confirmation tickets. Defaults to in-memory
     * (per process). Inject a shared backend (Redis, database) so a ticket
     * issued by one replica can be consumed on another. See `stores.ts`.
     */
    confirmationStore?: ConfirmationStore
    /**
     * Counter storage for the rate limiter. Defaults to in-memory (per
     * process — with N replicas the effective limit is N × max). Inject a
     * shared backend to enforce one global limit. See `stores.ts`.
     */
    rateLimitStore?: RateLimitStore
    /**
     * Logger for the server's operational output (startup notices, hook and
     * policy errors). Defaults to `console`.
     */
    logger?: GlyphLogger
    /**
     * Opt-in idempotency: when set, a call that carries a client `callId` is
     * deduplicated on glyph name, `callId`, input as sent and caller — a retry
     * with the same id and identical input replays the recorded response instead of
     * re-executing the handler. The same id with different input, or from
     * another caller, is a different request and executes normally. The caller
     * is the policy principal's `tenant` and `id`; without an `id`, its
     * `tenant` and bearer token. A `policy` that yields neither an `id` nor a
     * token cannot tell callers apart, so their calls are not deduplicated.
     * Without a `policy`, all callers that send no bearer token count as one:
     * if a proxy, cookie or API key tells yours apart, return an `id` from a
     * `policy`. Default TTL 5 minutes; inject a shared `store` for
     * multi-replica deployments.
     *
     * Identical calls that reach the same server (one process) at once wait for
     * each other. Replicas do not: two that receive them at once can both run
     * the handler, even with a shared `store`.
     */
    dedupeByClientCallId?: { ttlMs?: number; store?: DedupeStore }
    /**
     * Enforce that production-critical configs (auth, rateLimit, keyPair) are
     * present when `NODE_ENV=production`. Defaults to `true` in production,
     * `false` otherwise. When true and configs are missing, the constructor
     * throws. When false, only a warning is logged.
     */
    strictProduction?: boolean
  }) {
    this.logger = options?.logger ?? console

    // ── Production Hardening Guard (PRODHARDEN-001) ──
    const isProduction = process.env.NODE_ENV === 'production'
    const strictProduction = options?.strictProduction ?? isProduction
    if (isProduction) {
      const missing: string[] = []
      if (!options?.auth) missing.push('auth')
      if (!options?.rateLimit) missing.push('rateLimit')
      if (!options?.keyPair && !options?.signer) missing.push('keyPair (or signer)')
      if (missing.length > 0) {
        const msg = `[glyph] Production mode requires: ${missing.join(', ')}. Set strictProduction: false to bypass (not recommended).`
        if (strictProduction) {
          throw new Error(msg)
        }
        this.logger.warn(msg)
      }
    }

    this.port = options?.port ?? 3100
    this.hostname = options?.hostname
    this.auth = options?.auth
    this.rateLimit = options?.rateLimit
    this.callTimeoutMs = options?.callTimeoutMs ?? DEFAULT_CALL_TIMEOUT_MS
    this.onCall = options?.onCall
    this.keyRegistry = options?.keyRegistry
    this.policy = options?.policy
    this.maxPendingConfirmations = options?.maxPendingConfirmations ?? MAX_PENDING_CONFIRMATIONS
    this.maxBodyBytes = options?.maxBodyBytes ?? MAX_BODY_BYTES
    this.confirmations = options?.confirmationStore ?? new MemoryConfirmationStore()
    this.rateLimitStore = options?.rateLimitStore
    if (options?.dedupeByClientCallId) {
      this.dedupe = {
        ttlMs: options.dedupeByClientCallId.ttlMs ?? 5 * 60_000,
        store: options.dedupeByClientCallId.store ?? new MemoryDedupeStore(),
      }
      if (!this.policy && !this.auth) {
        this.logger.warn(
          '[glyph] dedupeByClientCallId treats all callers without a bearer token as one: if yours are told apart in another way, return an `id` from `policy`.',
        )
      }
    }
    if (options?.signer) {
      this.signer = options.signer
    } else if (options?.keyPair) {
      this.signer = new Ed25519Signer(options.keyPair)
    } else {
      const kp = generateKeyPair()
      this.signer = new Ed25519Signer(kp)
      if (isProduction && strictProduction) {
        // Should be unreachable — caught by guard above. Defense-in-depth.
        throw new Error('[glyph] Production mode forbids ephemeral key pairs.')
      }
      this.logger.warn('[glyph] No keyPair provided — generated an ephemeral one for this run.')
    }
    this.logger.info('[glyph] provider publicKey:', this.signer.publicKey)
    this.setupRoutes()
  }

  register(glyph: GlyphDefinition<any, any>): this {
    if (this.glyphs.has(glyph.card.name)) {
      throw new Error(`A glyph named "${glyph.card.name}" is already registered`)
    }
    assertCardId(glyph.card)
    const signedCard = {
      ...glyph.card,
      publicKey: this.signer.publicKey,
      signature: this.signer.signGlyphSync(glyph.card),
    }
    this.glyphs.set(signedCard.name, { ...glyph, card: signedCard })
    return this
  }

  /**
   * Like {@link register}, but signs through the signer's async path. Required
   * for signers whose key material needs asynchronous coordination (KMS/HSM,
   * threshold signing) and whose `signGlyphSync` therefore throws.
   */
  async registerAsync(glyph: GlyphDefinition<any, any>): Promise<this> {
    if (this.glyphs.has(glyph.card.name)) {
      throw new Error(`A glyph named "${glyph.card.name}" is already registered`)
    }
    assertCardId(glyph.card)
    const signedCard = {
      ...glyph.card,
      publicKey: this.signer.publicKey,
      signature: await this.signer.signGlyph(glyph.card),
    }
    this.glyphs.set(signedCard.name, { ...glyph, card: signedCard })
    return this
  }

  /**
   * Publishes a signed update manifest for an already-registered glyph: an
   * on-the-record statement that the tool changed from `previousCardId` to the
   * glyph's current card. The server fills in `newCardId`, `issuedAt` and the
   * signature. Served from `GET /glyphs/:name/manifest`. Optional — a server
   * that never calls this simply has no manifest to serve.
   */
  registerManifest(
    toolName: string,
    manifest: {
      previousCardId: string
      reason: string
      breaking: boolean
      securityImpact: 'none' | 'low' | 'high'
    },
  ): this {
    const glyph = this.glyphs.get(toolName)
    if (!glyph) {
      throw new Error(`Cannot register a manifest for unknown glyph "${toolName}"`)
    }
    const base: Omit<UpdateManifest, 'signature'> = {
      manifestVersion: MANIFEST_VERSION,
      toolName,
      previousCardId: manifest.previousCardId,
      newCardId: glyph.card.id,
      reason: manifest.reason,
      breaking: manifest.breaking,
      securityImpact: manifest.securityImpact,
      issuedAt: new Date().toISOString(),
      serverPublicKey: this.signer.publicKey,
    }
    this.manifests.set(toolName, {
      ...base,
      signature: this.signer.signManifestSync(base),
    })
    return this
  }

  /** The request handler — usable in any fetch-based runtime, or for tests. */
  get fetch() {
    return this.app.fetch
  }

  /**
   * Resolve the caller principal for a request. Returns `undefined` when no
   * policy resolver is configured or it returns nothing — `missingScopes`
   * then treats the caller as having no scopes.
   */
  private async resolvePrincipal(c: Context): Promise<CallerPrincipal | undefined> {
    if (!this.policy) return undefined
    try {
      return await this.policy(c)
    } catch (err) {
      this.logger.error('[glyph] policy resolver threw:', err)
      return undefined
    }
  }

  private setupRoutes() {
    const { app } = this

    app.onError((err, c) => {
      if (err instanceof PayloadTooLargeError) {
        return errorResponse(
          c,
          413,
          'PAYLOAD_TOO_LARGE',
          'Request body exceeds the maximum allowed size',
        )
      }
      if (err instanceof MalformedJsonError) {
        return errorResponse(c, 400, 'MALFORMED_JSON', 'Request body is not valid JSON')
      }
      if (err instanceof InvalidBodyError) {
        return errorResponse(c, 400, 'VALIDATION_FAILED', err.message)
      }
      this.logger.error('[glyph] unhandled error:', err)
      return errorResponse(c, 500, 'INTERNAL_ERROR', 'Internal server error')
    })

    // Browsers send a cross-site POST without a CORS preflight when its body is
    // text/plain or a form, so a web page could otherwise run tools on a server
    // that has no auth. Requests from outside a browser carry no Origin.
    app.use('*', async (c, next) => {
      if (c.req.method === 'POST' && c.req.header('origin') !== undefined) {
        const type = (c.req.header('content-type') ?? '').split(';')[0]?.trim().toLowerCase()
        if (type !== 'application/json') {
          return errorResponse(
            c,
            400,
            'MALFORMED_JSON',
            'Requests from a browser must be sent as application/json',
          )
        }
      }
      return next()
    })

    // The rate limiter runs first, but it is given the auth verifier so an
    // unverified token cannot escape the limit by rotating fake values.
    if (this.rateLimit) {
      const verifyToken = this.auth ? buildVerify(this.auth) : undefined
      app.use('*', rateLimitMiddleware(this.rateLimit, verifyToken, this.rateLimitStore))
    }
    if (this.auth) app.use('*', authMiddleware(this.auth))

    app.get('/health', (c) =>
      c.json({
        ok: true,
        version: SERVER_VERSION,
        protocolVersion: PROTOCOL_VERSION,
      }),
    )

    // RFC-0001 Key Registry endpoint. Returns 404 when the server has not
    // been configured with one — clients fall back to per-card publicKey.
    app.get('/keys', async (c) => {
      if (!this.keyRegistry) {
        return errorResponse(c, 404, 'NOT_FOUND', 'No KeyRegistry published')
      }
      try {
        const registry = await this.keyRegistry.registry()
        return c.json(registry)
      } catch (err) {
        this.logger.error('[glyph] /keys failed:', err)
        return errorResponse(c, 500, 'INTERNAL_ERROR', 'KeyRegistry failed')
      }
    })

    app.post('/handshake', async (c) => {
      const body = await readJson<HandshakeRequest>(c, this.maxBodyBytes)

      // Protocol version negotiation. While Glyph is 0.x, every minor is
      // potentially breaking — client and server must speak the same version.
      if (body.protocolVersion !== PROTOCOL_VERSION) {
        return errorResponse(
          c,
          426,
          'PROTOCOL_VERSION_UNSUPPORTED',
          `This server speaks Glyph protocol ${PROTOCOL_VERSION}`,
          {
            serverProtocolVersion: PROTOCOL_VERSION,
            clientProtocolVersion: body.protocolVersion ?? null,
          },
        )
      }

      const cardDepth = body.preferredCardDepth ?? 'standard'
      if (!CARD_DEPTHS.includes(cardDepth)) {
        return errorResponse(c, 400, 'VALIDATION_FAILED', 'Invalid preferredCardDepth value', {
          field: 'preferredCardDepth',
          expected: CARD_DEPTHS,
          got: cardDepth,
        })
      }

      const lexicon = Array.from(this.glyphs.values()).map((g) => toLexiconEntry(g.card))
      const response: HandshakeResponse = {
        protocolVersion: PROTOCOL_VERSION,
        sessionId: randomUUID(),
        lexicon,
        cardDepth,
        serverVersion: SERVER_VERSION,
      }
      return c.json(response)
    })

    app.get('/lexicon', (c) => {
      const lexicon = Array.from(this.glyphs.values()).map((g) => toLexiconEntry(g.card))
      return c.json(lexicon)
    })

    app.get('/glyphs/:name', (c) => {
      const name = c.req.param('name')
      const depthRaw = c.req.query('depth')
      if (depthRaw !== undefined && !(CARD_DEPTHS as readonly string[]).includes(depthRaw)) {
        return errorResponse(c, 400, 'VALIDATION_FAILED', 'Invalid depth value', {
          field: 'depth',
          expected: CARD_DEPTHS,
          got: depthRaw,
        })
      }
      const depth = (depthRaw as (typeof CARD_DEPTHS)[number] | undefined) ?? 'rich'
      const glyph = this.glyphs.get(name)
      if (!glyph) return errorResponse(c, 404, 'NOT_FOUND', 'Glyph not found')
      return c.json(applyDepth(glyph.card, depth))
    })

    app.get('/glyphs/:name/manifest', (c) => {
      const name = c.req.param('name')
      if (!this.glyphs.has(name)) {
        return errorResponse(c, 404, 'NOT_FOUND', 'Glyph not found')
      }
      const manifest = this.manifests.get(name)
      if (!manifest) {
        return errorResponse(c, 404, 'NOT_FOUND', 'No update manifest for this glyph')
      }
      return c.json(manifest)
    })

    app.post('/glyphs/:name/prepare', async (c) => {
      const name = c.req.param('name')
      const glyph = this.glyphs.get(name)
      if (!glyph) return errorResponse(c, 404, 'NOT_FOUND', 'Glyph not found')

      const body = await readJson<{ input: unknown }>(c, this.maxBodyBytes)
      const parsed = glyph.inputSchema.safeParse(body.input)
      if (!parsed.success) {
        return invalidValue(
          c,
          400,
          'VALIDATION_FAILED',
          'Input validation failed',
          parsed.error.issues,
        )
      }

      if (parsed.data === undefined) return missingInput(c)

      // Same scope gate as /call: refuse to mint a confirmation token for a
      // caller that policy would reject at call time.
      const callerPrep = await this.resolvePrincipal(c)
      const missingPrep = missingScopes(glyph.card.requiredScopes, callerPrep)
      if (missingPrep.length > 0) {
        return errorResponse(
          c,
          403,
          'INSUFFICIENT_SCOPE',
          'Caller is missing one or more required scopes',
          { glyph: name, missing: missingPrep },
        )
      }

      const now = Date.now()
      // Unconditional sweep: expired entries are always cleaned before
      // checking the hard limit so short-lived spikes self-recover.
      const backlog = await this.confirmations.sweep(now)

      if (backlog.size >= this.maxPendingConfirmations) {
        // Use the earliest expiring entry to derive a reasonable Retry-After.
        const earliestExpiry = backlog.earliestExpiresAt ?? now + CONFIRMATION_TTL_MS
        const retryAfter = Math.max(1, Math.ceil((earliestExpiry - now) / 1000))
        c.header('Retry-After', String(retryAfter))
        return errorResponse(
          c,
          503,
          'CONFIRMATION_BACKLOG_FULL',
          'Too many pending confirmations. Retry after the next ticket expires.',
          { maxPendingConfirmations: this.maxPendingConfirmations },
        )
      }

      const confirmationToken = randomUUID()
      const expiresAt = now + CONFIRMATION_TTL_MS
      await this.confirmations.put(confirmationToken, {
        glyphName: name,
        inputHash: confirmationHash(body.input, parsed.data, callerIdentity(c, callerPrep)),
        expiresAt,
      })

      const ticket: ConfirmationTicket = {
        confirmationToken,
        glyphId: glyph.card.id,
        name: glyph.card.name,
        cost: glyph.card.cost,
        input: parsed.data,
        expiresAt: new Date(expiresAt).toISOString(),
      }
      return c.json(ticket)
    })

    app.post('/glyphs/:name/call', async (c) => {
      const name = c.req.param('name')
      const glyph = this.glyphs.get(name)
      if (!glyph) return errorResponse(c, 404, 'NOT_FOUND', 'Glyph not found')

      const body = await readJson<{
        input: unknown
        callId?: unknown
        confirmationToken?: unknown
        expectedGlyphId?: unknown
      }>(c, this.maxBodyBytes)
      const { callId: clientCallId, confirmationToken } = body
      const callId = randomUUID()
      if (clientCallId !== undefined && !isValidCallId(clientCallId)) {
        return errorResponse(
          c,
          400,
          'VALIDATION_FAILED',
          `callId must be a string of at most ${MAX_CALL_ID_LENGTH} characters, without control or invisible characters`,
        )
      }
      if (confirmationToken !== undefined && typeof confirmationToken !== 'string') {
        return errorResponse(c, 400, 'VALIDATION_FAILED', 'confirmationToken must be a string')
      }

      // The caller can name the card it approved, so a tool updated since then
      // does not run. Checked before the input, which may follow the old
      // schema, and before anything with an effect: the dedupe replay, the
      // single-use confirmation token and the handler. Answering before the
      // scope gate discloses nothing: whoever can reach this route can read
      // the same id from GET /lexicon and GET /glyphs/:name.
      const { expectedGlyphId } = body
      if (expectedGlyphId !== undefined && typeof expectedGlyphId !== 'string') {
        return errorResponse(c, 400, 'VALIDATION_FAILED', 'expectedGlyphId must be a string')
      }
      if (expectedGlyphId !== undefined && expectedGlyphId !== glyph.card.id) {
        return errorResponse(
          c,
          409,
          'GLYPH_CHANGED',
          'This glyph is no longer the one the caller expected',
          { glyph: name, expected: expectedGlyphId, current: glyph.card.id },
        )
      }

      const parsed = glyph.inputSchema.safeParse(body.input)
      if (!parsed.success) {
        return invalidValue(
          c,
          400,
          'VALIDATION_FAILED',
          'Input validation failed',
          parsed.error.issues,
        )
      }

      if (parsed.data === undefined) return missingInput(c)

      // RFC-0002 scope gate: a glyph that declares requiredScopes can only
      // be invoked by a caller whose principal carries every listed scope.
      // Resolved BEFORE the confirmation gate so we never burn a single-use
      // confirmation token on a request that policy would have rejected.
      const caller = await this.resolvePrincipal(c)
      const missing = missingScopes(glyph.card.requiredScopes, caller)
      if (missing.length > 0) {
        return errorResponse(
          c,
          403,
          'INSUFFICIENT_SCOPE',
          'Caller is missing one or more required scopes',
          { glyph: name, missing },
        )
      }

      // For the receipt. Computed before anything with an effect: it throws for
      // an input with no canonical form (a BigInt), and then nothing may run.
      const inputHash = canonicalHash(parsed.data)

      // Opt-in idempotency: replay a recorded response for the same
      // glyph + client callId + input + caller. Placed after the scope gate (a replay
      // must never leak a response policy would deny) and before the
      // confirmation gate (a retry of a confirmed call must not fail on its
      // already-consumed token).
      const dedupe = this.dedupe
      const identity = callerIdentity(c, caller)
      // A hash of a JSON object, not joined text: names and callIds may hold
      // any separator. `raw` for the same reason as in confirmationHash.
      // A tenant alone does not tell its users apart. Without a policy, callers
      // that send no token are one caller, as the constructor warns.
      const identified = !this.policy || 'id' in identity || 'tokenHash' in identity
      if (dedupe && clientCallId && !identified && !this.warnedUnidentified) {
        this.warnedUnidentified = true
        this.logger.warn(
          '[glyph] dedupeByClientCallId is skipped for callers that `policy` does not identify: return an `id` from it.',
        )
      }
      const dedupeKey =
        dedupe && clientCallId && identified
          ? canonicalHash({
              glyph: name,
              callId: clientCallId,
              raw: body.input,
              input: parsed.data,
              caller: identity,
            })
          : undefined
      // From the cache check to the stored response. Calls that share a key
      // take turns, so a simultaneous duplicate finds what the first recorded.
      const execute = async () => {
        if (dedupe && dedupeKey) {
          const cached = await dedupe.store.get(dedupeKey)
          if (cached) return c.json(JSON.parse(cached))
        }

        // Policy gate: a glyph that declares requiresConfirmation cannot run
        // without a single-use confirmation token, bound to this exact glyph,
        // input and caller, obtained from POST /glyphs/:name/prepare.
        if (glyph.card.cost.requiresConfirmation) {
          const token = confirmationToken
          // Spec distinguishes "missing token" from "token present but unknown/
          // expired/mismatched" — they are different failure modes for clients
          // and conformance tests to reason about.
          if (!token) {
            return errorResponse(
              c,
              403,
              'CONFIRMATION_REQUIRED',
              'This glyph requires confirmation',
              {
                glyph: name,
                cost: glyph.card.cost,
                hint: `POST /glyphs/${name}/prepare to obtain a confirmation token`,
              },
            )
          }
          const pending = await this.confirmations.consume(token) // single-use
          if (!pending) {
            return errorResponse(
              c,
              403,
              'INVALID_CONFIRMATION',
              'Unknown or already-consumed confirmation token',
            )
          }
          const valid =
            Date.now() < pending.expiresAt &&
            pending.glyphName === name &&
            pending.inputHash === confirmationHash(body.input, parsed.data, identity)
          if (!valid) {
            return errorResponse(
              c,
              403,
              'INVALID_CONFIRMATION',
              'Expired or mismatched confirmation token',
            )
          }
        }

        // The handler gets an AbortSignal that fires on timeout. A cooperating
        // handler forwards it to fetch/child processes so a timed-out call stops
        // doing real work; one that ignores it still runs to completion.
        const controller = new AbortController()
        const start = Date.now()
        let result: unknown
        try {
          result = await withTimeout(
            glyph.handler(parsed.data, { signal: controller.signal, tenant: caller?.tenant }),
            this.callTimeoutMs,
            () => controller.abort(),
          )
        } catch (err) {
          if (err instanceof HandlerTimeoutError) {
            return errorResponse(
              c,
              504,
              'HANDLER_TIMEOUT',
              `Handler exceeded the ${this.callTimeoutMs}ms timeout`,
            )
          }
          return errorResponse(
            c,
            502,
            'HANDLER_ERROR',
            // The message can quote upstream text (an MCP or HTTP error), and it
            // reaches the model like a result does: same cleaning as the payload.
            err instanceof Error
              ? (sanitize(err.message).value as string)
              : 'The handler threw an error',
          )
        }
        const latencyMs = Date.now() - start

        const checked = glyph.outputSchema.safeParse(result)
        if (!checked.success) {
          return invalidValue(
            c,
            502,
            'OUTPUT_VALIDATION_FAILED',
            'Handler output did not match the declared output schema',
            checked.error.issues,
          )
        }

        // Make "inert data" literal: strip invisible / dangerous characters from
        // the output before it is delivered or hashed. The receipt commits to
        // the sanitized payload and to the report of what was removed.
        const { value: cleanOutput, report: inspection } = sanitize(checked.data)

        // Signed audit receipt: a tamper-evident record of this execution.
        const receiptBase: Omit<CallReceipt, 'signature'> = {
          receiptVersion: RECEIPT_VERSION,
          callId,
          glyphId: glyph.card.id,
          glyphName: glyph.card.name,
          inputHash,
          outputHash: canonicalHash(cleanOutput),
          inspectionHash: canonicalHash(inspection),
          riskTier: glyph.card.cost.riskTier,
          provider: glyph.card.provider,
          latencyMs,
          timestamp: new Date().toISOString(),
          serverPublicKey: this.signer.publicKey,
          ...(clientCallId ? { clientCallId } : {}),
        }
        const receipt: CallReceipt = {
          ...receiptBase,
          signature: await this.signer.signReceipt(receiptBase),
        }
        if (this.onCall) {
          try {
            this.onCall(receipt)
          } catch (err) {
            this.logger.error('[glyph] onCall audit hook threw:', err)
          }
        }

        const envelope = sealResult(
          glyph.card.id,
          callId,
          cleanOutput,
          latencyMs,
          glyph.card.provider,
          inspection,
        )
        const response = { ...envelope, receipt }
        if (dedupe && dedupeKey) {
          await dedupe.store.put(dedupeKey, JSON.stringify(response), dedupe.ttlMs)
        }
        return c.json(response)
      }
      return dedupeKey ? this.dedupeLock.run(dedupeKey, execute) : execute()
    })
  }

  async start(): Promise<void> {
    if (!this.auth && !isLoopback(this.hostname)) {
      this.logger.warn(
        '[glyph] No auth configured and listening beyond this machine: anyone who can reach ' +
          "this port can call these tools. Set `auth`, or `hostname: '127.0.0.1'` for local use.",
      )
    }
    return new Promise((resolve) => {
      serve({ fetch: this.app.fetch, port: this.port, hostname: this.hostname }, () => {
        console.log(`Glyph server running on http://localhost:${this.port}`)
        resolve()
      })
    })
  }
}
