import { randomUUID } from 'node:crypto'
import type { AttestationVerifier } from '@glyphp/core'
import {
  AttestationVerifierRegistry,
  canonicalHash,
  computeGlyphId,
  diffCards,
  verifyGlyph,
  verifyManifest,
  verifyProvidersRegistry,
} from '@glyphp/core'
import type {
  CallReceipt,
  CardDiff,
  ConfirmationTicket,
  GlyphCard,
  HandshakeRequest,
  HandshakeResponse,
  LexiconEntry,
  Pin,
  PublicProvidersRegistry,
  SealedEnvelope,
  UpdateManifest,
} from '@glyphp/types'
import { PROTOCOL_VERSION } from '@glyphp/types'
import { SigstoreVerifier, SlsaVerifier } from './attestation.js'
import type { PendingAuditEntry, PendingAuditQueue } from './audit-queue.js'
import { MemoryPendingAuditQueue } from './audit-queue.js'
import { checkPendingDiff, diffExplainsContent } from './pending-diff.js'
import type { PinStore } from './pins.js'
import type { AuditDecision, AutoPromotionPolicy } from './promotion-policy.js'
import { evaluatePromotion, riskTierRank } from './promotion-policy.js'
import { ProviderTrustResolver } from './trust.js'
import { receiptMatchesEnvelope, verifyEnvelope } from './verify-envelope.js'

export type { CardDiff, Pin, UpdateManifest } from '@glyphp/types'
export { SigstoreVerifier, SlsaVerifier } from './attestation.js'
export type { PendingAuditEntry, PendingAuditQueue } from './audit-queue.js'
export { MemoryPendingAuditQueue } from './audit-queue.js'
export { FilePendingAuditQueue } from './file-audit-queue.js'
export { FilePinStore } from './file-pin-store.js'
export type { PendingDiffCheck } from './pending-diff.js'
export { checkPendingDiff, diffExplainsContent } from './pending-diff.js'
export type { PinStore } from './pins.js'
export { MemoryPinStore } from './pins.js'
export type { AuditDecision, AutoPromotionPolicy } from './promotion-policy.js'
export { evaluatePromotion } from './promotion-policy.js'
export type { RenderOptions } from './render.js'
export { dataPreamble, renderEnvelope } from './render.js'
export { sanitizeToolSchema, sanitizeToolText } from './tool-text.js'
export { ProviderTrustResolver } from './trust.js'
export { verifyEnvelope } from './verify-envelope.js'

/**
 * Thrown when the server answers a request with an error status. `code` is the
 * protocol error code (`CONFIRMATION_REQUIRED`, `VALIDATION_FAILED`, ...) when
 * the response carried one, so callers can branch on it instead of on text.
 */
export class GlyphRequestError extends Error {
  readonly status: number
  readonly code?: string
  readonly details?: unknown
  constructor(message: string, status: number, code?: string, details?: unknown) {
    super(message)
    this.name = 'GlyphRequestError'
    this.status = status
    this.code = code
    this.details = details
  }
}

/** Thrown when a signed artifact (a card or a manifest) fails verification. */
export class GlyphVerificationError extends Error {
  constructor(subject: string) {
    super(`${subject} failed signature verification`)
    this.name = 'GlyphVerificationError'
  }
}

/**
 * Thrown by call() when a tool has been revoked by the consumer. A revoked
 * tool stays blocked until a deliberate `approveCard(card, { reinstate: true })`.
 */
export class GlyphRevokedError extends Error {
  readonly toolName: string
  readonly reason?: string
  constructor(toolName: string, reason?: string) {
    super(
      `Tool "${toolName}" was revoked${reason ? ` (${reason})` : ''} — reinstate it with approveCard(card, { reinstate: true }) after review`,
    )
    this.name = 'GlyphRevokedError'
    this.toolName = toolName
    this.reason = reason
  }
}

/**
 * Thrown by call() when trust enforcement is active and the provider is
 * unknown or its signing key is not in the trusted set.
 */
export class GlyphTrustError extends Error {
  readonly provider: string
  readonly reason: 'unknown_provider' | 'untrusted_key'
  constructor(provider: string, reason: 'unknown_provider' | 'untrusted_key') {
    super(
      reason === 'unknown_provider'
        ? `Provider "${provider}" is not in the trust registry`
        : `Provider "${provider}" signing key is not trusted`,
    )
    this.name = 'GlyphTrustError'
    this.provider = provider
    this.reason = reason
  }
}

/**
 * Thrown by call() when a PinStore is configured and the tool is not approved
 * — either never pinned ('new') or changed since approval ('changed'). For a
 * changed tool, `diff` explains what moved so a human can review and re-approve.
 */
export class GlyphNotApprovedError extends Error {
  readonly toolName: string
  readonly status: 'new' | 'changed'
  readonly diff?: CardDiff
  constructor(toolName: string, status: 'new' | 'changed', diff?: CardDiff) {
    super(
      status === 'new'
        ? `Tool "${toolName}" is not approved — review its card and call approveCard()`
        : `Tool "${toolName}" changed since approval — review the diff and re-approve`,
    )
    this.name = 'GlyphNotApprovedError'
    this.toolName = toolName
    this.status = status
    this.diff = diff
  }
}

/**
 * Thrown by call() when attestation policy requires a valid attestation and
 * the card is unattested, or all verifiers reject the attestation.
 */
export class GlyphAttestationError extends Error {
  readonly toolName: string
  readonly details?: string
  constructor(toolName: string, details?: string) {
    super(
      `Tool "${toolName}" requires attestation but none is valid${details ? ` — ${details}` : ''}`,
    )
    this.name = 'GlyphAttestationError'
    this.toolName = toolName
    this.details = details
  }
}

/** The pin status of a card relative to what the PinStore has approved. */
export interface CardInspection {
  status: 'new' | 'unchanged' | 'changed' | 'revoked'
  /** The matching pin, when one exists (any status but 'new'). */
  pin?: Pin
  /** What changed since approval — present only when status is 'changed'. */
  diff?: CardDiff
}

/** The pin status of one lexicon entry, matched by id alone (no key check). */
export interface LexiconInspection {
  name: string
  status: 'new' | 'unchanged' | 'changed' | 'revoked'
}

/**
 * The result of auditing one parked tool update. Reports the verification
 * outcome of every applicable check; it does NOT promote the update — that is
 * a separate, policy-gated decision. `ok` is true when no applicable check
 * failed.
 */
export interface AuditReport {
  toolName: string
  /** The id of the unaudited new card this report covers. */
  newCardId: string
  /** The new card's own ed25519 signature and content hash verify. */
  signatureValid: boolean
  /** Signed update manifest: 'valid' (describes this update), 'invalid', or 'absent'. */
  manifest: 'valid' | 'invalid' | 'absent'
  /** External attestation: 'valid', 'invalid' (all verifiers rejected), or 'absent'. */
  attestation: 'valid' | 'invalid' | 'absent'
  /**
   * The diff from the current pin to the new card, recomputed at audit time
   * (the queue entry's stored diff is not trusted). When the tool has no pin,
   * or the parked card is filed under another name, this is the stored diff,
   * unverified, and `ok` is false.
   */
  diff: CardDiff
  /**
   * True when every applicable check passed, including the parked-entry checks
   * of {@link checkPendingDiff}: a current, unrevoked pin approved before the
   * update was parked, a stored diff that matches the recomputed one, and a
   * diff that explains the whole content change.
   */
  ok: boolean
  /** Human-readable notes for any failed check. */
  notes: string[]
}

/** An audit report together with exactly what it was judged on. Internal. */
interface AuditedEntry {
  report: AuditReport
  /** Snapshot of the parked card the report describes; the only card promotable on it. */
  card: GlyphCard
  /** The pin the diff was computed against, read once during the audit. */
  basePin: Pin | undefined
}

/** Configuration for provider trust enforcement. See TRUSTREG-002. */
export interface TrustConfig {
  /** When true, every call() checks the provider against the trust registry. */
  enabled: boolean
  /**
   * The resolver used to look up provider trust entries. When omitted,
   * a default resolver with HTTP + filesystem discovery is created.
   */
  resolver?: ProviderTrustResolver
  /**
   * When true, providers that are not in the trust registry are allowed to
   * execute. Defaults to false — unknown providers are rejected.
   */
  allowUnknownProviders?: boolean
}

export class GlyphClient {
  private baseUrl: string
  private consumerId: string
  private contextBudget: number
  private authToken?: string
  private extraHeaders: Record<string, string>
  private fetchImpl: typeof fetch
  private pins?: PinStore
  private secureMode: boolean
  private autoApproveReviewChanges: boolean
  private verifyReceipts: boolean
  private attestationRegistry: AttestationVerifierRegistry
  private requireAttestation: 'none' | 'danger' | 'all'
  /** Per-session cache of verified rich cards, keyed by tool name. */
  private cardCache = new Map<string, GlyphCard>()
  /** Trust configuration — when enabled, every call is gated by provider trust. */
  private trustEnabled: boolean
  private trustResolver?: ProviderTrustResolver
  private trustAllowUnknown: boolean
  /** When true, a never-seen tool is auto-pinned on first use (trust-on-first-use). */
  private tofu: boolean
  /** When true, a detected card change is parked for audit instead of throwing. */
  private resilientUpdates: boolean
  private pendingAuditQueue?: PendingAuditQueue
  private onPendingAudit?: (entry: PendingAuditEntry) => void
  /** Autonomous layer: policy + runner that audit and promote in the background. */
  private autoPromotionPolicy?: AutoPromotionPolicy
  private onAuditComplete?: (decision: AuditDecision) => void
  private runnerActive = false
  private runnerHandle?: ReturnType<typeof setInterval>
  /** The most recent background audit pass, so flushAudits() can await it. */
  private runnerInFlight?: Promise<void>

  constructor(options: {
    baseUrl: string
    consumerId?: string
    contextBudget?: number
    /** Bearer token sent as `Authorization: Bearer <token>` on every request. */
    authToken?: string
    /** Extra headers merged into every request. */
    headers?: Record<string, string>
    /**
     * fetch implementation to use — defaults to the global fetch. Inject an
     * in-process handler (e.g. a GlyphServer's `fetch`) to talk to a server
     * without a network round-trip, which is also how the client is tested.
     */
    fetch?: typeof fetch
    /**
     * Approved-card store. When set, call() refuses any tool that is not
     * pinned, or whose card changed since it was approved. Without it, the
     * client behaves as before — no pin gate.
     */
    pins?: PinStore
    /**
     * Refuses to construct without a PinStore. Use this for production
     * agents that should never accidentally run a tool the user has not
     * approved — `secureMode: true` + a persistent {@link FilePinStore} is
     * the recommended posture.
     */
    secureMode?: boolean
    /**
     * With a PinStore, a card change whose diff is review-only (intent, tags,
     * examples, failureModes, name, cost.latency) is gated like any other
     * change by default: call() refuses the tool, or parks the update when
     * `resilientUpdates` is on. This applies with or without `secureMode`.
     * Set this to `true` to re-pin review-only changes automatically. Those
     * fields are text the model reads, so opting in lets the provider change
     * what the agent is told about a tool with no human review. Breaking
     * changes are never auto-approved. Defaults to `false`.
     */
    autoApproveReviewChanges?: boolean
    /**
     * When secureMode is active, receipts included in call responses are
     * verified against the pinned card's key and content before the payload
     * is returned to the caller, and a missing receipt is an error. Outside
     * secureMode there is no approved key to compare with: a receipt that is
     * present must be consistent with the payload and the call, and a missing
     * one is accepted. Defaults to `true`. Set to `false` to opt out (e.g. for
     * servers that don't sign receipts yet).
     */
    verifyReceipts?: boolean
    /**
     * Provider trust enforcement. When enabled, every call() verifies the
     * tool's provider against a trust registry. Unknown providers are
     * rejected unless `allowUnknownProviders` is true. Untrusted signing
     * keys are always rejected. See {@link TrustConfig}.
     */
    trust?: TrustConfig
    /**
     * Attestation verification policy. Controls whether tools must carry a
     * valid external attestation (Sigstore, SLSA, etc.) before execution.
     * - `'none'` (default): no attestation required — fully backward compatible.
     * - `'danger'`: only tools with `riskTier: 'danger'` must have a valid
     *   attestation. A tier other than `'safe'` or `'caution'` (unknown,
     *   differently cased, or missing) counts as `'danger'`. With a PinStore,
     *   the pinned card's tier is used.
     * - `'all'`: every tool must have a valid attestation.
     */
    requireAttestation?: 'none' | 'danger' | 'all'
    /**
     * Custom attestation verifiers to register alongside the built-in
     * SigstoreVerifier and SlsaVerifier. Each verifier must implement
     * {@link AttestationVerifier}.
     */
    attestationVerifiers?: AttestationVerifier[]
    /**
     * Fail-to-last-known-good instead of fail-closed. When true, a tool whose
     * card changed since approval is NOT rejected: the new card is parked in
     * the {@link PendingAuditQueue} for later audit while call() keeps running
     * the last approved (stable) pin. A never-pinned tool still throws — there
     * is no stable version to fall back to. Defaults to `false`: the strict
     * gate is unchanged. Requires a PinStore.
     */
    resilientUpdates?: boolean
    /**
     * Where parked tool updates await audit. Defaults to an in-memory queue
     * when resilientUpdates is enabled. Supply a persistent implementation to
     * keep the queue across restarts.
     */
    pendingAuditQueue?: PendingAuditQueue
    /**
     * Trust-on-first-use. When true, a never-seen tool is auto-pinned on its
     * first call (after its signature verifies) instead of throwing
     * GlyphNotApprovedError — so an agent does not need an explicit
     * approveCard() for every new tool. A later card change (especially a key
     * swap) is still gated by the pin, exactly as without TOFU. Only the FIRST
     * encounter is relaxed. Defaults to `false`. Requires a PinStore.
     */
    tofu?: boolean
    /** Invoked each time a changed tool is parked for audit. */
    onPendingAudit?: (entry: PendingAuditEntry) => void
    /**
     * Autonomous-layer promotion policy. When set, `processAudits()` (and the
     * background runner) may re-pin a parked update to its new card once the
     * audit passes AND the policy allows every change class in the diff. Both
     * the default (unset) and an empty policy `{}` promote nothing — every
     * update waits for an explicit `approveCard()`. Descriptive changes
     * (intent, examples, ...) need `allowReviewChanges`, breaking ones
     * `allowBreaking`.
     */
    autoPromotionPolicy?: AutoPromotionPolicy
    /** Invoked with the decision after each audited update is processed. */
    onAuditComplete?: (decision: AuditDecision) => void
  }) {
    if (options.secureMode && !options.pins) {
      throw new Error(
        'GlyphClient: secureMode requires a PinStore (use FilePinStore for persistence)',
      )
    }
    if (options.resilientUpdates && !options.pins) {
      throw new Error('GlyphClient: resilientUpdates requires a PinStore')
    }
    if (options.tofu && !options.pins) {
      throw new Error('GlyphClient: tofu requires a PinStore')
    }
    this.baseUrl = options.baseUrl.replace(/\/$/, '')
    this.consumerId = options.consumerId ?? randomUUID()
    this.contextBudget = options.contextBudget ?? 50000
    this.authToken = options.authToken
    this.extraHeaders = options.headers ?? {}
    this.fetchImpl = options.fetch ?? globalThis.fetch
    this.pins = options.pins
    this.secureMode = options.secureMode ?? false
    this.autoApproveReviewChanges = options.autoApproveReviewChanges ?? false
    this.verifyReceipts = options.verifyReceipts ?? true
    this.trustEnabled = options.trust?.enabled ?? false
    this.trustResolver = options.trust?.resolver
    this.trustAllowUnknown = options.trust?.allowUnknownProviders ?? false
    this.tofu = options.tofu ?? false
    this.resilientUpdates = options.resilientUpdates ?? false
    this.pendingAuditQueue =
      options.pendingAuditQueue ??
      (this.resilientUpdates ? new MemoryPendingAuditQueue() : undefined)
    this.onPendingAudit = options.onPendingAudit
    this.autoPromotionPolicy = options.autoPromotionPolicy
    this.onAuditComplete = options.onAuditComplete
    this.requireAttestation = options.requireAttestation ?? 'none'
    this.attestationRegistry = new AttestationVerifierRegistry()
    // Register built-in verifiers
    this.attestationRegistry.register(new SigstoreVerifier())
    this.attestationRegistry.register(new SlsaVerifier())
    // Register user-provided verifiers
    for (const v of options.attestationVerifiers ?? []) {
      this.attestationRegistry.register(v)
    }
  }

  /**
   * Constructs a client with the recommended production-hardened posture, so
   * the safe configuration is the easy path rather than something each caller
   * must assemble correctly.
   *
   * Hardened defaults applied (each still overridable by `options`):
   * - `secureMode: true` — refuse to run a tool that is not pinned/approved.
   * - `verifyReceipts: true` — verify every response receipt against the pin.
   * - `autoApproveReviewChanges: false` — even descriptive card changes pause
   *   (also the constructor default; set here explicitly so it cannot drift).
   * - `tofu: false` — never auto-trust a tool on first sight.
   *
   * A {@link PinStore} is **required** (use a persistent `FilePinStore`); the
   * factory throws if it is missing rather than silently degrading. Provider
   * trust ({@link TrustConfig}) and `requireAttestation` are left to the caller
   * because they need a resolver / verifier the operator supplies.
   */
  static production(options: ConstructorParameters<typeof GlyphClient>[0]): GlyphClient {
    if (!options.pins) {
      throw new Error(
        'GlyphClient.production() requires a PinStore — pass `pins` (FilePinStore for persistence)',
      )
    }
    return new GlyphClient({
      secureMode: true,
      verifyReceipts: true,
      autoApproveReviewChanges: false,
      tofu: false,
      ...options,
    })
  }

  async connect(options?: {
    cardDepth?: 'minimal' | 'standard' | 'rich'
  }): Promise<HandshakeResponse> {
    const body: HandshakeRequest = {
      protocolVersion: PROTOCOL_VERSION,
      consumerId: this.consumerId,
      contextBudget: this.contextBudget,
      preferredCardDepth: options?.cardDepth ?? 'standard',
    }
    return this.post<HandshakeResponse>('/handshake', body)
  }

  async getLexicon(): Promise<LexiconEntry[]> {
    return this.get<LexiconEntry[]>('/lexicon')
  }

  async getCard(name: string, depth?: 'minimal' | 'standard' | 'rich'): Promise<GlyphCard> {
    const query = depth ? `?depth=${depth}` : ''
    const card = await this.get<GlyphCard>(`/glyphs/${encodeURIComponent(name)}${query}`)
    // A card that carries a signature must verify — present-but-invalid means
    // tampering. Depth-stripped cards carry none; they cannot be verified or
    // pinned, and the pin gate rejects them downstream.
    if (card.signature && !verifyGlyph(card)) {
      throw new GlyphVerificationError(`Card "${name}"`)
    }
    if (card.signature && card.publicKey) this.cardCache.set(name, card)
    return card
  }

  // Prepare a confirmation ticket — required before calling a glyph whose
  // card declares cost.requiresConfirmation.
  async prepare(name: string, input: unknown): Promise<ConfirmationTicket> {
    return this.post<ConfirmationTicket>(`/glyphs/${encodeURIComponent(name)}/prepare`, { input })
  }

  async call<T = unknown>(
    name: string,
    input: unknown,
    options?: { confirmationToken?: string },
  ): Promise<SealedEnvelope & { payload: T }> {
    await this.ensureApproved(name)
    await this.enforceTrust(name)
    await this.ensureAttested(name)
    const callId = randomUUID()
    const envelope = await this.post<SealedEnvelope>(`/glyphs/${encodeURIComponent(name)}/call`, {
      input,
      callId,
      confirmationToken: options?.confirmationToken,
    })
    // In secureMode with receipt verification enabled (the default), validate
    // the receipt against the pinned card before returning the payload. When a
    // resilient update is parked for this tool, the stable pin — not the
    // unaudited new card — governs: a server that actually swapped to the new
    // card produces a receipt whose glyphId won't match the pin, so its output
    // is rejected. The unaudited card's result never reaches the caller.
    //
    // The pin — never the session cache — is the reference. ensureApproved()
    // leaves a pin on every path that reaches here, whereas the cache only
    // holds signed cards: a card served without its signature still matches
    // the pin by (id, publicKey) but is never cached, and must not turn
    // verification into a no-op.
    if (this.secureMode && this.verifyReceipts && this.pins) {
      const pin = await this.pins.get(name)
      if (!pin) throw new GlyphVerificationError(`Receipt for "${name}"`)
      this.verifyReceipt(envelope, pin.card, callId)
    } else if (this.verifyReceipts && envelope.receipt) {
      // Without a pin there is no approved key to hold the receipt to, so this
      // proves only that the receipt describes this payload and this call. It
      // catches a payload altered after signing; it does not authenticate the
      // server, and a stripped receipt goes unnoticed. That needs secureMode.
      if (!receiptMatchesEnvelope(envelope, callId)) {
        throw new GlyphVerificationError(`Receipt for "${name}"`)
      }
    }
    return envelope as SealedEnvelope & { payload: T }
  }

  async invoke<T = unknown>(
    name: string,
    input: unknown,
    options?: { confirmationToken?: string },
  ): Promise<T> {
    const envelope = await this.call<T>(name, input, options)
    return envelope.payload
  }

  /**
   * Compares a card against the PinStore. Does not throw — returns the status
   * ('new' | 'unchanged' | 'changed') plus, for a changed card, a diff to
   * triage. Use it to drive a review-then-approve flow.
   *
   * A card is `unchanged` only when its id and publicKey match the pin AND its
   * content hashes to that id. A card that claims the pinned id over other
   * content (possible for an unsigned card, which nothing else checks) is
   * reported as `changed`, with the diff showing what differs from the pin.
   */
  async inspectCard(card: GlyphCard): Promise<CardInspection> {
    const pin = await this.requirePins().get(card.name)
    if (!pin) return { status: 'new' }
    // A revocation dominates: a revoked tool is blocked regardless of whether
    // its card still matches.
    if (pin.revokedAt) return { status: 'revoked', pin }
    if (
      pin.card.id === card.id &&
      pin.card.publicKey === card.publicKey &&
      contentMatchesId(card)
    ) {
      return { status: 'unchanged', pin }
    }
    return { status: 'changed', pin, diff: diffCards(pin.card, card) }
  }

  /**
   * Approves a card: verifies its signature, then writes a pin keyed by the
   * card's name. After this, call() will run that exact (id, publicKey). This
   * is the explicit human-approval step — only call it after review.
   *
   * Approving a tool that is currently revoked requires `{ reinstate: true }`,
   * so a revocation can never be cleared by accident. Approving also drops any
   * update parked for the tool in this client's pending-audit queue: the human
   * decision supersedes it.
   */
  async approveCard(card: GlyphCard, options?: { reinstate?: boolean }): Promise<Pin> {
    if (!card.signature || !verifyGlyph(card)) {
      throw new GlyphVerificationError(`Card "${card.name}"`)
    }
    const store = this.requirePins()
    const existing = await store.get(card.name)
    if (existing?.revokedAt && !options?.reinstate) {
      throw new GlyphRevokedError(card.name, existing.revokeReason)
    }
    const pin: Pin = {
      toolName: card.name,
      approvedAt: new Date().toISOString(),
      card,
    }
    await store.set(pin)
    // A human decision supersedes anything parked for this tool: an update
    // queued before it must not be promoted on top of it later.
    await this.pendingAuditQueue?.remove(card.name)
    return pin
  }

  /**
   * Revokes a tool: marks its pin so call() refuses it even if the card still
   * matches. Idempotent. Throws if the tool has no pin — an un-pinned tool is
   * already blocked, so there is nothing to revoke. A revoked tool is cleared
   * only by `approveCard(card, { reinstate: true })`. Revoking also drops any
   * update parked for the tool in this client's pending-audit queue.
   */
  async revokeTool(toolName: string, reason?: string): Promise<Pin> {
    const store = this.requirePins()
    const pin = await store.get(toolName)
    if (!pin) {
      throw new Error(
        `No pin for "${toolName}" — an unapproved tool is already blocked; nothing to revoke`,
      )
    }
    // A revocation also discards any update parked for the tool.
    if (pin.revokedAt) {
      await this.pendingAuditQueue?.remove(toolName)
      return pin
    }
    const revoked: Pin = {
      ...pin,
      revokedAt: new Date().toISOString(),
      revokeReason: reason,
    }
    await store.set(revoked)
    await this.pendingAuditQueue?.remove(toolName)
    return revoked
  }

  /**
   * Classifies every lexicon entry against the PinStore by id alone — a cheap
   * early check right after connect(), before any card is fetched. It cannot
   * see a key swap (the lexicon carries no publicKey); getCard()/call() do.
   */
  async inspectLexicon(lexicon: LexiconEntry[]): Promise<LexiconInspection[]> {
    const pins = this.requirePins()
    const out: LexiconInspection[] = []
    for (const entry of lexicon) {
      const pin = await pins.get(entry.name)
      out.push({
        name: entry.name,
        status: !pin
          ? 'new'
          : pin.revokedAt
            ? 'revoked'
            : pin.card.id === entry.id
              ? 'unchanged'
              : 'changed',
      })
    }
    return out
  }

  /**
   * Fetches the optional signed update manifest for a tool. Returns `undefined`
   * when the server publishes none. The manifest is verified for
   * self-consistency, that it describes the requested tool, and — when a
   * PinStore is configured and a pin exists — that it is signed by the *pinned*
   * key. A manifest signed by a key the consumer never approved cannot be
   * trusted to describe the update, and is rejected.
   */
  async getManifest(name: string): Promise<UpdateManifest | undefined> {
    const res = await this.fetchImpl(
      new Request(`${this.baseUrl}/glyphs/${encodeURIComponent(name)}/manifest`, {
        headers: this.buildHeaders(false),
      }),
    )
    if (res.status === 404) return undefined
    if (!res.ok) {
      throw new Error(`GET /glyphs/${name}/manifest failed: ${res.status}`)
    }
    const manifest = (await res.json()) as UpdateManifest
    if (manifest.toolName !== name || !verifyManifest(manifest)) {
      throw new GlyphVerificationError(`Manifest for "${name}"`)
    }
    if (this.pins) {
      const pin = await this.pins.get(name)
      if (pin && pin.card.publicKey !== manifest.serverPublicKey) {
        throw new GlyphVerificationError(`Manifest for "${name}"`)
      }
    }
    return manifest
  }

  /**
   * Fetches a public providers registry (RFC-0003) from any URL and returns it
   * only if its signature verifies against the `trustRoot` the consumer pinned
   * out of band. The registry is a *directory*, not a name authority: this call
   * NEVER approves a glyph — approval still requires the pin store and the
   * normal diffCards flow on the first getCard() per provider. Throws
   * GlyphVerificationError when the signature or the trust root does not match.
   */
  async discoverProviders(
    url: string,
    options: { trustRoot: string },
  ): Promise<PublicProvidersRegistry> {
    const res = await this.fetchImpl(new Request(url, { headers: this.buildHeaders(false) }))
    if (!res.ok) throw new Error(`GET ${url} failed: ${res.status}`)
    const registry = (await res.json()) as PublicProvidersRegistry
    if (!verifyProvidersRegistry(registry, { trustRoot: options.trustRoot })) {
      throw new GlyphVerificationError(`Providers registry "${registry.registryId ?? url}"`)
    }
    return registry
  }

  /**
   * Verifies a call receipt against the pinned card's key and content, and
   * against the call it answers.
   * Called during call() when secureMode is active and verifyReceipts is
   * not explicitly disabled. Throws GlyphVerificationError on any mismatch.
   */
  private verifyReceipt(envelope: SealedEnvelope, card: GlyphCard, callId: string): void {
    if (!verifyEnvelope(envelope, card, { callId })) {
      throw new GlyphVerificationError(`Receipt for "${card.name}"`)
    }
  }

  private requirePins(): PinStore {
    if (!this.pins) {
      throw new Error('GlyphClient was constructed without a PinStore')
    }
    return this.pins
  }

  /**
   * Trust gate for call(): when trust is enabled, the provider must be
   * known to the trust registry and the card's signing key must be in the
   * provider's trusted set. With a PinStore, the pinned card is judged (see
   * {@link policyCard}).
   */
  private async enforceTrust(name: string): Promise<void> {
    if (!this.trustEnabled) return

    const card = await this.policyCard(name)
    const provider = card.provider
    const resolver = this.trustResolver ?? new ProviderTrustResolver({})

    const entry = await resolver.resolve(provider)
    if (!entry) {
      if (this.trustAllowUnknown) return
      throw new GlyphTrustError(provider, 'unknown_provider')
    }

    // The card's publicKey must be in the provider's trusted set.
    if (!card.publicKey || !entry.publicKeys.includes(card.publicKey)) {
      throw new GlyphTrustError(provider, 'untrusted_key')
    }
  }

  /**
   * Fetches the card the call() gates judge (session cache first). Its name
   * must match and its content must hash to its id, signed or not: a signed
   * card was fully verified by getCard(), and an unsigned one is otherwise
   * unchecked, so this is what stops a card that claims one id over other
   * content (e.g. a lowered riskTier under the pinned id).
   */
  private async fetchGateCard(name: string): Promise<GlyphCard> {
    const card = this.cardCache.get(name) ?? (await this.getCard(name))
    if (card.name !== name || !contentMatchesId(card)) {
      throw new GlyphVerificationError(`Card "${name}"`)
    }
    return card
  }

  /**
   * The card the trust and attestation gates judge. With a PinStore it is the
   * pinned card: ensureApproved() has just checked the served card against it,
   * and it is what call() runs (receipts are verified against it), including
   * while an unaudited update is parked under `resilientUpdates`. Without a
   * PinStore it is the fetched card, checked by {@link fetchGateCard}.
   */
  private async policyCard(name: string): Promise<GlyphCard> {
    if (!this.pins) return this.fetchGateCard(name)
    const pin = await this.pins.get(name)
    if (!pin) throw new GlyphNotApprovedError(name, 'new')
    if (pin.revokedAt) throw new GlyphRevokedError(name, pin.revokeReason)
    return pin.card
  }

  /**
   * Pin gate for call(): with a PinStore configured, a tool must have a pin
   * that still matches its current card. A new tool throws
   * GlyphNotApprovedError. A changed tool throws (or, with resilientUpdates,
   * is parked while the stable pin keeps running), whatever the diff says,
   * unless `autoApproveReviewChanges` is set and the diff is review-only: then
   * the pin is updated so execution resumes without human re-approval.
   */
  private async ensureApproved(name: string): Promise<void> {
    if (!this.pins) return
    const card = await this.fetchGateCard(name)
    const inspection = await this.inspectCard(card)
    if (inspection.status === 'unchanged') return
    if (inspection.status === 'revoked') {
      throw new GlyphRevokedError(name, inspection.pin?.revokeReason)
    }
    // Trust-on-first-use: a never-seen tool is auto-pinned on first encounter
    // instead of throwing, so an agent needn't approve every new tool by hand.
    // The card's signature must verify first — TOFU trusts provenance on first
    // sight, but never pins something it cannot verify. Only the FIRST
    // encounter is relaxed: once pinned, a later change (key swap, schema, risk)
    // is gated by the pin exactly as without TOFU.
    if (this.tofu && inspection.status === 'new') {
      if (!card.signature || !verifyGlyph(card)) {
        throw new GlyphVerificationError(`Card "${name}"`)
      }
      await this.pins.set({ toolName: name, approvedAt: new Date().toISOString(), card })
      return
    }
    // Review-only changes (intent, tags, examples, ...) are re-pinned without a
    // human ONLY when the caller opted in via `autoApproveReviewChanges`, in
    // every mode. Descriptive metadata is text the model reads, so rewriting
    // it can inject instructions ("tool description poisoning"); by default a
    // review-only change is gated like any other change (thrown below, or
    // parked when resilientUpdates is on). Breaking changes — key swaps, risk
    // escalation, schema changes — always require explicit re-approval.
    // The diff must also explain the whole content change: a key diffCards
    // does not classify (e.g. a new `cost.note`) changes the id without being
    // recorded, and must never ride along as "review-only". And the new card
    // must carry a signature that verifies: getCard() lets an unsigned card
    // through, and anyone can rewrite `intent`, recompute the id and keep the
    // pinned publicKey without the private key. An unsigned change falls
    // through to the gate below (parked or refused), like any other change.
    if (
      this.autoApproveReviewChanges &&
      inspection.status === 'changed' &&
      inspection.diff &&
      !inspection.diff.requiresApproval &&
      card.signature &&
      verifyGlyph(card)
    ) {
      if (inspection.pin && diffExplainsContent(inspection.pin.card, card, inspection.diff)) {
        const updated: Pin = { ...inspection.pin, card, approvedAt: new Date().toISOString() }
        await this.pins.set(updated)
        return
      }
    }
    // Resilient updates: a tool we have a stable pin for changed in a way that
    // would otherwise block. Instead of breaking the workflow, park the new
    // card for audit and keep running the stable pin. A 'new' tool has no
    // stable version to fall back to, so it still throws below.
    if (
      this.resilientUpdates &&
      inspection.status === 'changed' &&
      inspection.pin &&
      inspection.diff
    ) {
      const entry: PendingAuditEntry = {
        toolName: name,
        newCard: card,
        diff: inspection.diff,
        detectedAt: new Date().toISOString(),
      }
      await this.pendingAuditQueue?.enqueue(entry)
      this.onPendingAudit?.(entry)
      // Autonomous layer: when the runner is active, audit + maybe promote in
      // the background. call() is NOT blocked — it returns on the stable pin
      // while verification happens behind it.
      if (this.runnerActive) this.triggerBackgroundAudit()
      return
    }
    throw new GlyphNotApprovedError(name, inspection.status, inspection.diff)
  }

  /** Lists the tool updates currently parked awaiting audit. */
  async pendingAudits(): Promise<PendingAuditEntry[]> {
    return (await this.pendingAuditQueue?.list()) ?? []
  }

  /**
   * Starts the autonomous audit runner. Each parked update is audited and,
   * when the audit passes and {@link AutoPromotionPolicy} allows the change
   * class, promoted (re-pinned) on its own. Without `intervalMs` the runner
   * is trigger-based: a pass fires in the background each time call() parks an
   * update. With `intervalMs` it also polls on that interval. Returns a stop
   * function; the interval is unref'd so it never keeps the process alive.
   */
  startAuditRunner(options?: { intervalMs?: number }): () => void {
    this.runnerActive = true
    if (options?.intervalMs && options.intervalMs > 0) {
      this.runnerHandle = setInterval(() => this.triggerBackgroundAudit(), options.intervalMs)
      this.runnerHandle.unref?.()
    }
    return () => this.stopAuditRunner()
  }

  /** Stops the autonomous audit runner. In-flight passes still settle. */
  stopAuditRunner(): void {
    this.runnerActive = false
    if (this.runnerHandle) {
      clearInterval(this.runnerHandle)
      this.runnerHandle = undefined
    }
  }

  /** Awaits the most recent background audit pass — for deterministic tests. */
  async flushAudits(): Promise<void> {
    await this.runnerInFlight
  }

  /** Schedules a background audit pass, tracked so flushAudits() can await it. */
  private triggerBackgroundAudit(): void {
    this.runnerInFlight = this.processAudits().then(
      () => undefined,
      () => undefined,
    )
  }

  /**
   * Audits every parked update and promotes the ones the policy allows. A
   * promotion re-pins the tool to its new card and removes it from the queue.
   * The invariant holds throughout: an update is promoted only after its audit
   * passes and the policy is satisfied — never before. What gets pinned is the
   * exact card snapshot the audit judged, and only if, at write time, the queue
   * still holds that card and the pin is still the base the audit diffed
   * against. Returns one decision per parked update.
   */
  async processAudits(): Promise<AuditDecision[]> {
    if (!this.resilientUpdates || !this.pendingAuditQueue) return []
    const audited = await this.auditPendingEntries()
    const decisions: AuditDecision[] = []
    for (const { report, card, basePin } of audited) {
      const { promote, reasons } = this.autoPromotionPolicy
        ? evaluatePromotion(report, this.autoPromotionPolicy)
        : { promote: false, reasons: ['no auto-promotion policy configured'] }

      let promoted = false
      if (promote && this.pins && basePin) {
        const withheld = await this.promoteAudited(report.toolName, card, basePin)
        if (withheld) reasons.push(withheld)
        else promoted = true
      }

      const decision: AuditDecision = { report, promoted, reasons }
      decisions.push(decision)
      this.onAuditComplete?.(decision)
    }
    return decisions
  }

  /**
   * Pins `card`, the exact snapshot the audit judged, provided nothing it was
   * judged on moved while the audit ran: the queue still holds that card and
   * the pin record is unchanged in every field. Returns the reason when it does
   * not promote. Both re-reads happen before the write with no await in
   * between, so within this process nothing can interleave between the last
   * check and `pins.set()`. (The PinStore interface has no compare-and-set, so a write
   * from another process sharing a FilePinStore can still race the write.)
   */
  private async promoteAudited(
    toolName: string,
    card: GlyphCard,
    basePin: Pin,
  ): Promise<string | undefined> {
    const queue = this.pendingAuditQueue
    const pins = this.pins
    if (!queue || !pins) return 'no pin store or queue'
    // The parked entry must still hold the card that was audited, compared on
    // its full content (id, publicKey, signature and every other field): the
    // id excludes publicKey, so an id match alone would let a key-swapped copy
    // parked during the audit ride on this report.
    const current = await queue.get(toolName)
    if (!current || canonicalHash(current.newCard) !== canonicalHash(card)) {
      return 'the parked update changed while it was being audited; it needs its own audit'
    }
    // The pin must still be exactly the record the audit judged against —
    // card, approvedAt, revokedAt and every other field. A human approval,
    // revocation, or revoke-then-reinstate made meanwhile (even one that
    // restores the same card) wins over the automation: a fresh audit would
    // see a newer approvedAt and refuse the update.
    const pin = await pins.get(toolName)
    if (!pin || pin.revokedAt || canonicalHash(pin) !== canonicalHash(basePin)) {
      return 'the pin changed while the update was being audited; a human decision supersedes the audit'
    }
    // Defense in depth: the audit already failed an unsigned or invalid card,
    // but nothing automatic may pin a card whose signature does not verify.
    if (!card.signature || !verifyGlyph(card)) {
      return 'the audited card does not carry a valid signature'
    }
    await pins.set({ toolName, approvedAt: new Date().toISOString(), card })
    // Drop the entry only if it still holds the promoted card.
    const after = await queue.get(toolName)
    if (after && canonicalHash(after.newCard) === canonicalHash(card)) await queue.remove(toolName)
    return undefined
  }

  /**
   * Re-verifies every parked tool update and returns a report per entry. This
   * is a read-only primitive: it checks the new card's signature, any signed
   * update manifest, and any attestation, but it does NOT promote the update
   * or drain the queue. Promotion is a separate, policy-gated decision.
   */
  async auditPending(): Promise<AuditReport[]> {
    return (await this.auditPendingEntries()).map((a) => a.report)
  }

  /** Audits every parked update, keeping what each report was judged on. */
  private async auditPendingEntries(): Promise<AuditedEntry[]> {
    const entries = (await this.pendingAuditQueue?.list()) ?? []
    const audited: AuditedEntry[] = []
    for (const entry of entries) {
      audited.push(await this.auditEntry(entry))
    }
    return audited
  }

  /**
   * Audits a single parked update. See {@link auditPending}. The entry is
   * snapshotted first, and every check runs on the snapshot and on one read of
   * the pin, so the report describes exactly `card` judged against `basePin`.
   * processAudits() promotes that snapshot and nothing else.
   */
  private async auditEntry(parked: PendingAuditEntry): Promise<AuditedEntry> {
    const entry = structuredClone(parked)
    const notes: string[] = []

    // 1. The new card's own signature and content hash must verify.
    const signatureValid = Boolean(entry.newCard.signature) && verifyGlyph(entry.newCard)
    if (!signatureValid) notes.push('card signature/content hash failed verification')

    // 2. An optional signed update manifest must verify (getManifest already
    // checks self-consistency + the pinned key). Whether it describes THIS
    // update is checked below, against the same pin the diff is taken from.
    let fetchedManifest: UpdateManifest | undefined
    let manifest: AuditReport['manifest'] = 'absent'
    try {
      fetchedManifest = await this.getManifest(entry.toolName)
    } catch {
      manifest = 'invalid'
      notes.push('manifest failed verification')
    }

    // 3. An optional attestation is run through the registered verifiers.
    let attestation: AuditReport['attestation'] = 'absent'
    if (entry.newCard.attestation) {
      attestation = (await this.attestationValid(entry.newCard)) ? 'valid' : 'invalid'
      if (attestation === 'invalid') notes.push('attestation rejected by all verifiers')
    }

    // 4. The base: one read of the current pin, after every await above.
    const basePin = this.pins ? await this.pins.get(entry.toolName) : undefined
    if (fetchedManifest) {
      const describesUpdate =
        fetchedManifest.newCardId === entry.newCard.id &&
        (!basePin || fetchedManifest.previousCardId === basePin.card.id)
      manifest = describesUpdate ? 'valid' : 'invalid'
      if (!describesUpdate) notes.push('manifest does not describe this update')
    }

    // 5. The diff is recomputed from that pin, never taken from the queue
    // entry, and must explain the whole content change. See checkPendingDiff.
    const check = checkPendingDiff(entry, basePin)
    notes.push(...check.notes)

    const ok =
      signatureValid && manifest !== 'invalid' && attestation !== 'invalid' && check.verified
    return {
      report: {
        toolName: entry.toolName,
        newCardId: entry.newCard.id,
        signatureValid,
        manifest,
        attestation,
        diff: check.diff,
        ok,
        notes,
      },
      card: entry.newCard,
      basePin,
    }
  }

  /** True when any registered verifier trusts the card's attestation. */
  private async attestationValid(card: GlyphCard): Promise<boolean> {
    for (const type of this.attestationRegistry.list()) {
      const verifier = this.attestationRegistry.get(type)
      if (!verifier) continue
      const result = await verifier.verify(card)
      if (result.valid && result.trusted !== false) return true
    }
    return false
  }

  /**
   * Attestation gate for call(): when requireAttestation is not 'none',
   * validates that the card carries a verifiable external attestation
   * before execution. The policy controls which risk tiers require it:
   * under `'danger'`, a tier other than `safe` or `caution` (an unknown or
   * missing one included) counts as `danger`. With a PinStore, the pinned card
   * is judged (see {@link policyCard}).
   */
  private async ensureAttested(name: string): Promise<void> {
    if (this.requireAttestation === 'none') return

    const card = await this.policyCard(name)

    // Determine whether attestation is required for this tool
    const required =
      this.requireAttestation === 'all' ||
      (this.requireAttestation === 'danger' &&
        riskTierRank(card.cost?.riskTier) >= riskTierRank('danger'))

    if (!required) return

    // Card must carry an attestation
    if (!card.attestation) {
      throw new GlyphAttestationError(
        name,
        `card has no attestation (policy: ${this.requireAttestation})`,
      )
    }

    // Run all registered verifiers
    let anyValid = false
    const failures: string[] = []
    for (const verifierType of this.attestationRegistry.list()) {
      const verifier = this.attestationRegistry.get(verifierType)
      if (!verifier) continue
      const result = await verifier.verify(card)
      if (result.valid && result.trusted !== false) {
        anyValid = true
        break // One trusted attestation type is sufficient
      }
      if (result.valid && result.trusted === false) {
        failures.push(`${verifier.type}: structural validation only`)
      } else if (result.error) {
        failures.push(`${verifierType}: ${result.error}`)
      }
    }

    if (!anyValid) {
      throw new GlyphAttestationError(
        name,
        failures.length > 0
          ? `all verifiers rejected: ${failures.join('; ')}`
          : 'no matching verifier',
      )
    }
  }

  /** Builds the header set for a request, applying auth and any extra headers. */
  private buildHeaders(json: boolean): Headers {
    const headers = new Headers(this.extraHeaders)
    if (json) headers.set('Content-Type', 'application/json')
    if (this.authToken) headers.set('Authorization', `Bearer ${this.authToken}`)
    return headers
  }

  private async get<T>(path: string): Promise<T> {
    const res = await this.fetchImpl(
      new Request(`${this.baseUrl}${path}`, {
        headers: this.buildHeaders(false),
      }),
    )
    if (!res.ok) throw new Error(`GET ${path} failed: ${res.status}`)
    return res.json() as Promise<T>
  }

  private async post<T>(path: string, body: unknown): Promise<T> {
    const res = await this.fetchImpl(
      new Request(`${this.baseUrl}${path}`, {
        method: 'POST',
        headers: this.buildHeaders(true),
        body: JSON.stringify(body),
      }),
    )
    if (!res.ok) {
      const text = await res.text()
      const error = parseGlyphError(text)
      throw new GlyphRequestError(
        `POST ${path} failed: ${res.status} — ${text}`,
        res.status,
        error?.code,
        error?.details,
      )
    }
    return res.json() as Promise<T>
  }
}

/** Reads the protocol error out of a response body, if it is one. */
function parseGlyphError(body: string): { code: string; details?: unknown } | undefined {
  try {
    const error = (JSON.parse(body) as { error?: { code?: unknown; details?: unknown } }).error
    return typeof error?.code === 'string'
      ? { code: error.code, details: error.details }
      : undefined
  } catch {
    return undefined
  }
}

/** True when the card's canonical content hashes to its claimed id. */
function contentMatchesId(card: GlyphCard): boolean {
  try {
    return computeGlyphId(card) === card.id
  } catch {
    return false
  }
}
