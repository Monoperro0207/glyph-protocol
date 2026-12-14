import type { AuditReport } from './index.js'

/**
 * Declarative policy that decides whether the autonomous layer may promote an
 * audited tool update on its own (re-pin to the new card) without a human.
 *
 * The default, an empty policy `{}`, promotes nothing: every update that
 * changes at least one field needs a flag that allows that class of change,
 * and an update whose diff records no field change at all is never promoted.
 * Each flag opens one specific door. "Autonomous-with-policy" means even a
 * breaking change can be auto-promoted, but only when the operator has
 * explicitly allowed that class of change. A failed audit is never promotable
 * regardless of policy.
 *
 * Descriptive (`review`-severity) changes are a class of their own, not a free
 * pass. `intent`, `examples`, `failureModes`, `tags` and `name` are text the
 * model reads when it picks and drives a tool, so an update that only rewrites
 * them can carry a prompt injection ("tool description poisoning"). They are
 * promoted only under `allowReviewChanges`.
 */
export interface AutoPromotionPolicy {
  /** Require a valid signed update manifest describing the change. Default false. */
  requireManifest?: boolean
  /** Require a valid attestation on the new card. Default false. */
  requireAttestation?: boolean
  /**
   * Allow promoting `review`-severity (descriptive) changes: `name`, `intent`,
   * `tags`, `examples`, `failureModes`, `cost.latency`, and any change the
   * diff does not mark as breaking. These fields are read by the model, so
   * allowing them lets a provider change what the agent is told about a tool
   * with no human review. Default false.
   */
  allowReviewChanges?: boolean
  /** Allow promoting a change the diff marks as breaking. Default false. */
  allowBreaking?: boolean
  /**
   * Allow a riskTier escalation (e.g. safe → caution → danger). A move to a
   * tier other than `safe`, `caution` or `danger` (including a missing one)
   * counts as an escalation. `cost.riskTier` is a breaking field, so an
   * escalation also needs `allowBreaking`. Default false.
   */
  allowRiskEscalation?: boolean
  /** Allow a signing-key change. Default false. */
  allowKeyChange?: boolean
}

/** The outcome of evaluating one audited update against the promotion policy. */
export interface AuditDecision {
  report: AuditReport
  /** Whether the update was promoted (re-pinned) to the new card. */
  promoted: boolean
  /** Reasons promotion was withheld — empty when promoted. */
  reasons: string[]
}

const RISK_ORDER: Readonly<Record<string, number>> = { safe: 0, caution: 1, danger: 2 }

/**
 * The rank of a `cost.riskTier` value: 0 `safe`, 1 `caution`, 2 `danger`.
 * Anything else (a different case such as `'Danger'`, an unknown tier such as
 * `'critical'`, a missing tier, a non-string) ranks as the highest risk,
 * above `danger`, so an unrecognized tier is never treated as harmless.
 * Internal: shared with the client's attestation gate.
 */
export function riskTierRank(tier: unknown): number {
  return typeof tier === 'string' && Object.hasOwn(RISK_ORDER, tier)
    ? (RISK_ORDER[tier] as number)
    : Number.POSITIVE_INFINITY
}

/**
 * True when the riskTier change moves to a higher tier. A move to an
 * unrecognized tier counts as an escalation unless the value did not change.
 */
function isRiskEscalation(before: unknown, after: unknown): boolean {
  const a = riskTierRank(after)
  if (a === Number.POSITIVE_INFINITY) return after !== before
  return a > riskTierRank(before)
}

/**
 * Pure decision function: given an audit report and a policy, returns whether
 * the update may be auto-promoted and, if not, the reasons.
 *
 * Unconditional gates, which no policy opens: the audit must have passed (valid
 * card signature, no failed manifest or attestation check), and the diff must
 * record at least one classified field change. Every recorded change must then
 * be allowed by a flag: breaking changes by `allowBreaking`, everything else
 * (`review` severity) by `allowReviewChanges`, a signing-key change also by
 * `allowKeyChange`, and a riskTier escalation also by `allowRiskEscalation`.
 * It follows that `evaluatePromotion(report, {})` never promotes.
 */
export function evaluatePromotion(
  report: AuditReport,
  policy: AutoPromotionPolicy,
): { promote: boolean; reasons: string[] } {
  const reasons: string[] = []

  // Unconditional gates — a failed audit is never auto-promotable.
  if (!report.signatureValid) reasons.push('card signature invalid')
  if (!report.ok) reasons.push('audit did not pass')

  // Policy-gated requirements.
  if (policy.requireManifest && report.manifest !== 'valid') {
    reasons.push('policy requires a valid signed manifest')
  }
  if (policy.requireAttestation && report.attestation !== 'valid') {
    reasons.push('policy requires a valid attestation')
  }

  // Change-class gates.
  const diff = report.diff

  // A parked update whose diff explains nothing (no classified field change)
  // gives the policy nothing to authorize. Fail closed: the id or key moved
  // for a reason the diff cannot show, so a human has to look.
  if (diff.changes.length === 0) {
    reasons.push(
      'diff records no classified field change; an unexplained update is never auto-promoted',
    )
  }

  // Breaking: trust the per-change severities as well as the summary flag, so
  // a report whose `requiresApproval` disagrees with its changes still fails closed.
  const breaking = diff.requiresApproval || diff.changes.some((c) => c.severity === 'breaking')
  if (breaking && !policy.allowBreaking) {
    reasons.push('breaking change not allowed by policy')
  }

  // Descriptive: anything not marked breaking needs its own opt-in, because
  // these fields are what the model reads about the tool.
  const descriptive = [
    ...new Set(diff.changes.filter((c) => c.severity !== 'breaking').map((c) => c.field)),
  ]
  if (descriptive.length > 0 && !policy.allowReviewChanges) {
    reasons.push(
      `review-severity change not allowed by policy (allowReviewChanges): ${descriptive.join(', ')}`,
    )
  }

  if (diff.keyChanged && !policy.allowKeyChange) {
    reasons.push('signing-key change not allowed by policy')
  }
  const riskChange = diff.changes.find((c) => c.field === 'cost.riskTier')
  if (
    riskChange &&
    isRiskEscalation(riskChange.before, riskChange.after) &&
    !policy.allowRiskEscalation
  ) {
    reasons.push('risk escalation not allowed by policy')
  }

  return { promote: reasons.length === 0, reasons }
}
