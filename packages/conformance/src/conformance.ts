import { PROTOCOL_VERSION } from '@glyphp/types'
import { discoveryLevel } from './levels/discovery.js'
import { executionLevel } from './levels/execution.js'
import { governanceLevel } from './levels/governance.js'
import { securityLevel } from './levels/security.js'
import { validators } from './schemas.js'
import {
  ALL_LEVELS,
  type CheckResult,
  type ConformanceLevel,
  type ConformanceOptions,
  type ConformanceProfile,
  type ConformanceReport,
  type FetchLike,
  type HttpFn,
  type LevelContext,
  type LevelRunner,
  type LevelSummary,
} from './types.js'

const RUNNERS: Record<ConformanceLevel, LevelRunner> = {
  discovery: discoveryLevel,
  execution: executionLevel,
  security: securityLevel,
  governance: governanceLevel,
}

/** Preset conformance profiles as defined in CONFPROF-001. */
export const PROFILE_LEVELS: Record<ConformanceProfile, readonly ConformanceLevel[]> = {
  minimal: ['discovery', 'execution'],
  secure: ['discovery', 'execution', 'security'],
  production: ['discovery', 'execution', 'security', 'governance'],
}

/**
 * Default profile when no `--level` flag or `profile` option is specified.
 * CONFPROF-001: defaults to "secure".
 */
export const DEFAULT_PROFILE: ConformanceProfile = 'secure'

/**
 * The security level runs last: its rate-limit burst drains the bucket the
 * other levels' requests share.
 */
const RUN_ORDER: readonly ConformanceLevel[] = ['discovery', 'execution', 'governance', 'security']

/**
 * The `secure` and `production` profiles certify controls, so a check that did
 * not run fails its level there. The one exception is the update manifest:
 * protocol.md §4 makes it optional and a server without one answers 404.
 */
const OPTIONAL_CHECKS: ReadonlySet<string> = new Set(['governance.manifest'])

const ECHO = 'supply fixtures.echo (--fixture-echo <name>)'
const CONFIRMATION = 'supply fixtures.requiresConfirmation (--fixture-requires-confirmation <name>)'
const GLYPHS = 'register at least one glyph on the server'

/** What the operator has to supply for a mandatory check that was skipped. */
const REMEDIES: Record<string, string> = {
  'discovery.card.shape': GLYPHS,
  'discovery.card.signature': GLYPHS,
  'execution.call.success': ECHO,
  'execution.call.envelope': ECHO,
  'execution.call.receipt': ECHO,
  'execution.call.sanitization': ECHO,
  'execution.call.outputValidation':
    'supply fixtures.invalidOutput (--fixture-invalid-output <name>)',
  'security.confirmation.required': CONFIRMATION,
  'security.confirmation.invalid': CONFIRMATION,
  'security.confirmation.unlocks': CONFIRMATION,
  'security.confirmation.singleUse': CONFIRMATION,
  'security.confirmation.inputBound': CONFIRMATION,
  'security.auth.required':
    'protect the server with bearer auth and supply authToken (--auth-token <token>)',
  'security.timeout': 'supply fixtures.slow (--fixture-slow <name>)',
  'security.rateLimit': `${ECHO} on a rate-limited server; if the limit is above the burst, raise rateLimitBurst (--rate-limit-burst <n>)`,
  'governance.card.depthIdentity': GLYPHS,
  'governance.keyRegistry': 'publish a signed key registry at GET /keys',
}

/**
 * Resolve a user-supplied level string to a concrete list of conformance
 * levels. Accepts preset profile names (`minimal`, `secure`, `production`),
 * the alias `all`, and comma-separated individual level names for backward
 * compatibility.
 */
export function resolveProfile(input: string): readonly ConformanceLevel[] {
  if (input === 'all') return [...ALL_LEVELS]
  if (input in PROFILE_LEVELS) return PROFILE_LEVELS[input as ConformanceProfile]
  // Comma-separated individual levels (backward compat)
  return input
    .split(',')
    .map((s) => s.trim() as ConformanceLevel)
    .filter((s) => (ALL_LEVELS as readonly string[]).includes(s))
}

/**
 * Runs the Glyph conformance suite against a server and produces a report.
 *
 * Each level is independent: `discovery` always runs first to populate the
 * lexicon, then execution, governance and security. A level passes when no
 * check in it failed. In the `secure` and `production` profiles (the default is
 * `secure`) it must also have run every mandatory check; elsewhere a skipped
 * check is allowed.
 */
export async function runConformance(
  baseUrl: string,
  options: ConformanceOptions = {},
): Promise<ConformanceReport> {
  const doFetch: FetchLike = options.fetch ?? ((req) => globalThis.fetch(req))
  const base = baseUrl.replace(/\/$/, '')
  const profile = options.profile ?? (options.levels ? undefined : DEFAULT_PROFILE)
  const requested: readonly ConformanceLevel[] =
    (profile ? PROFILE_LEVELS[profile] : options.levels) ?? PROFILE_LEVELS[DEFAULT_PROFILE]
  const strict = profile !== undefined && profile !== 'minimal'
  const httpOnce = buildHttp(base, doFetch, options.authToken)
  const ctx: LevelContext = {
    baseUrl: base,
    http: waitingOutRateLimits(httpOnce),
    httpOnce,
    validators: validators as unknown as LevelContext['validators'],
    fixtures: options.fixtures ?? {},
    authToken: options.authToken,
    rateLimitBurst: options.rateLimitBurst,
    lexiconNames: [],
  }

  // Discovery must always run before execution/security/governance, because
  // those consume `lexiconNames`. If the caller skipped discovery, populate
  // lexiconNames lazily so dependent levels can still attempt to run.
  const ordered = RUN_ORDER.filter((level) => requested.includes(level))

  // If discovery isn't selected but dependent levels are, populate lexiconNames
  // via a quiet lexicon fetch so those levels still have something to test.
  if (!requested.includes('discovery') && requested.length > 0) {
    try {
      const lex = await ctx.http('GET', '/lexicon')
      if (lex.status === 200 && Array.isArray(lex.json)) {
        ctx.lexiconNames = lex.json
          .map((e: any) => e?.name)
          .filter((n: any): n is string => typeof n === 'string')
      }
    } catch {
      /* ignore — dependent levels will skip their fixture-dependent checks */
    }
  }

  const checks: CheckResult[] = []
  for (const level of ordered) {
    const runner = RUNNERS[level]
    const levelChecks = await runner(ctx)
    checks.push(...levelChecks)
  }
  // Report the levels in their canonical order, whatever order they ran in.
  checks.sort((a, b) => ALL_LEVELS.indexOf(a.level) - ALL_LEVELS.indexOf(b.level))

  if (strict) {
    for (const check of checks) {
      if (check.status !== 'skipped' || OPTIONAL_CHECKS.has(check.name)) continue
      check.required = true
      const remedy = REMEDIES[check.name]
      if (remedy) check.detail = `${check.detail}; ${remedy}`
    }
  }

  const levels: LevelSummary[] = []
  const compatibility: ConformanceLevel[] = []
  for (const level of requested) {
    const levelChecks = checks.filter((c) => c.level === level)
    const passed = levelChecks.filter((c) => c.status === 'passed').length
    const failed = levelChecks.filter((c) => c.status === 'failed').length
    const skipped = levelChecks.filter((c) => c.status === 'skipped').length
    const unproven = strict && (passed === 0 || levelChecks.some((c) => c.required))
    const status: 'pass' | 'fail' = failed === 0 && !unproven ? 'pass' : 'fail'
    levels.push({ level, passed, failed, skipped, status })
    if (status === 'pass') compatibility.push(level)
  }

  return {
    baseUrl: base,
    protocolVersion: PROTOCOL_VERSION,
    timestamp: new Date().toISOString(),
    passed: levels.length > 0 && levels.every((l) => l.status === 'pass'),
    compatibility,
    levels,
    checks,
  }
}

function skippedNotice(report: ConformanceReport): string | undefined {
  const skipped = report.checks.filter((c) => c.status === 'skipped').length
  if (skipped === 0) return undefined
  const subject = skipped === 1 ? '1 check was' : `${skipped} checks were`
  return `${subject} skipped and not verified by this result`
}

/** Plain-text report for the terminal. */
export function formatReport(report: ConformanceReport): string {
  const lines: string[] = [`Glyph conformance — ${report.baseUrl}`]
  for (const summary of report.levels) {
    const tag = summary.status === 'pass' ? 'PASS' : 'FAIL'
    let note = ''
    if (summary.status === 'pass' && summary.skipped > 0) {
      note =
        summary.passed === 0
          ? ' (nothing verified: all checks were skipped)'
          : ' (some checks were skipped)'
    }
    lines.push(
      `\n  ${tag}  ${summary.level} — ${summary.passed} passed, ${summary.failed} failed, ${summary.skipped} skipped${note}`,
    )
    for (const check of report.checks.filter((c) => c.level === summary.level)) {
      const skip = check.required ? 'SKIP (required)' : 'SKIP'
      const marker = check.status === 'passed' ? 'PASS' : check.status === 'failed' ? 'FAIL' : skip
      lines.push(`    ${marker}  ${check.name} — ${check.detail}`)
    }
  }
  lines.push('')
  const notice = skippedNotice(report)
  if (notice) lines.push(`WARNING: ${notice}`)
  lines.push(
    report.passed
      ? `compatible: ${report.compatibility.join(', ')}`
      : `compatible: ${report.compatibility.join(', ') || '(none)'}`,
  )
  return lines.join('\n')
}

/** Markdown report — suitable for committing alongside a README badge. */
export function formatReportMarkdown(report: ConformanceReport): string {
  const notice = skippedNotice(report)
  const lines: string[] = [
    `# Glyph conformance — \`${report.baseUrl}\``,
    '',
    `- protocol: ${report.protocolVersion}`,
    `- timestamp: ${report.timestamp}`,
    `- compatible: \`${report.compatibility.join(', ') || '(none)'}\``,
    ...(notice ? [`- warning: ${notice}`] : []),
    '',
    '| Level | Status | Passed | Failed | Skipped |',
    '| --- | --- | --: | --: | --: |',
  ]
  for (const s of report.levels) {
    const pass = s.skipped > 0 ? '✅ pass (with skips)' : '✅ pass'
    lines.push(
      `| ${s.level} | ${s.status === 'pass' ? pass : '❌ fail'} | ${s.passed} | ${s.failed} | ${s.skipped} |`,
    )
  }
  lines.push('')
  for (const summary of report.levels) {
    lines.push(`## ${summary.level}`)
    lines.push('')
    lines.push('| Check | Result | Detail |')
    lines.push('| --- | --- | --- |')
    for (const check of report.checks.filter((c) => c.level === summary.level)) {
      const skip = check.required ? '❌' : '⏭'
      const marker = check.status === 'passed' ? '✅' : check.status === 'failed' ? '❌' : skip
      const status = check.required ? 'skipped (required)' : check.status
      lines.push(`| \`${check.name}\` | ${marker} ${status} | ${check.detail} |`)
    }
    lines.push('')
  }
  return lines.join('\n')
}

/**
 * Shields.io endpoint-format badge for a conformance report. Drop the
 * returned JSON at a public URL and reference it with
 * `https://img.shields.io/endpoint?url=<URL>`.
 */
export function formatBadgeJson(report: ConformanceReport): {
  schemaVersion: 1
  label: string
  message: string
  color: string
} {
  const passing = report.passed
  return {
    schemaVersion: 1,
    label: `glyph conformance ${report.protocolVersion}`,
    message: passing ? report.compatibility.join(', ') || 'passing' : 'failing',
    color: passing ? 'brightgreen' : 'red',
  }
}

/** Longest total time a run waits for rate limits. */
const MAX_RATE_LIMIT_WAIT_MS = 5 * 60_000

/** A server with a low limit is still compliant: its 429 says when to come back. */
function waitingOutRateLimits(http: HttpFn): HttpFn {
  let left = MAX_RATE_LIMIT_WAIT_MS
  return async (...request) => {
    const response = await http(...request)
    const wait = Number(response.headers.get('retry-after') ?? Number.NaN) * 1000
    if (response.status !== 429 || !(wait >= 0 && wait <= left)) return response
    left -= wait
    await new Promise((resolve) => setTimeout(resolve, wait))
    return http(...request)
  }
}

function buildHttp(base: string, doFetch: FetchLike, authToken?: string): HttpFn {
  return async (method, path, body, extraHeaders) => {
    const headers: Record<string, string> = {}
    if (body !== undefined && !(typeof body === 'string')) {
      headers['content-type'] = 'application/json'
    } else if (typeof body === 'string') {
      // Pre-serialised body (used to test MALFORMED_JSON). Send raw text.
      headers['content-type'] = 'application/json'
    }
    if (authToken) headers.authorization = `Bearer ${authToken}`
    if (extraHeaders) {
      for (const [k, v] of Object.entries(extraHeaders)) {
        if (v === '') delete headers[k.toLowerCase()]
        else headers[k.toLowerCase()] = v
      }
    }

    const req = new Request(`${base}${path}`, {
      method,
      headers,
      body: body === undefined ? undefined : typeof body === 'string' ? body : JSON.stringify(body),
    })
    const res = await doFetch(req)
    const text = await res.text()
    let json: any
    try {
      json = text ? JSON.parse(text) : undefined
    } catch {
      json = undefined
    }
    return { status: res.status, headers: res.headers, json, text }
  }
}

export type { CheckResult, ConformanceOptions, ConformanceReport, FetchLike }
export { ALL_LEVELS }
