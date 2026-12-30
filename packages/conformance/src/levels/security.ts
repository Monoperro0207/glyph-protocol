import { randomUUID } from 'node:crypto'
import type { CheckResult, LevelContext, LevelRunner } from '../types.js'

/**
 * Security level — confirmation gate, auth, rate limit and handler timeout.
 *
 * Confirmation tests require `fixtures.requiresConfirmation`; rate limit and
 * timeout checks require the corresponding fixtures or server config and are
 * skipped when absent.
 */
export const securityLevel: LevelRunner = async (ctx) => {
  const checks: CheckResult[] = []
  const add = (name: string, status: 'passed' | 'failed' | 'skipped', detail: string) =>
    checks.push({ name, level: 'security', status, detail })

  // 1+2+3. Confirmation gate — missing vs bogus vs valid token
  const reqConf = ctx.fixtures.requiresConfirmation
  if (!reqConf || !ctx.lexiconNames.includes(reqConf)) {
    add('security.confirmation.required', 'skipped', 'fixtures.requiresConfirmation not declared')
    add('security.confirmation.invalid', 'skipped', 'fixtures.requiresConfirmation not declared')
    for (const name of ['unlocks', 'singleUse', 'inputBound']) {
      add(`security.confirmation.${name}`, 'skipped', 'fixtures.requiresConfirmation not declared')
    }
  } else {
    // Missing token → CONFIRMATION_REQUIRED
    try {
      const { status, json } = await ctx.http(
        'POST',
        `/glyphs/${encodeURIComponent(reqConf)}/call`,
        { input: {} },
      )
      const ok =
        status === 403 &&
        ctx.validators.glyphError(json) === true &&
        json.error.code === 'CONFIRMATION_REQUIRED'
      add(
        'security.confirmation.required',
        ok ? 'passed' : 'failed',
        ok
          ? 'no token → 403 CONFIRMATION_REQUIRED'
          : `expected 403 CONFIRMATION_REQUIRED, got ${status} ${json?.error?.code ?? ''}`,
      )
    } catch (e) {
      add('security.confirmation.required', 'failed', errMsg(e))
    }

    // Bogus token → INVALID_CONFIRMATION (not CONFIRMATION_REQUIRED)
    try {
      const { status, json } = await ctx.http(
        'POST',
        `/glyphs/${encodeURIComponent(reqConf)}/call`,
        { input: {}, confirmationToken: 'not-a-real-token' },
      )
      const ok =
        status === 403 &&
        ctx.validators.glyphError(json) === true &&
        json.error.code === 'INVALID_CONFIRMATION'
      add(
        'security.confirmation.invalid',
        ok ? 'passed' : 'failed',
        ok
          ? 'bogus token → 403 INVALID_CONFIRMATION'
          : `expected 403 INVALID_CONFIRMATION, got ${status} ${json?.error?.code ?? ''}`,
      )
    } catch (e) {
      add('security.confirmation.invalid', 'failed', errMsg(e))
    }

    // Prepare + valid token → 200
    try {
      const prep = await ctx.http('POST', `/glyphs/${encodeURIComponent(reqConf)}/prepare`, {
        input: {},
      })
      if (prep.status === 200 && ctx.validators.confirmationTicket(prep.json) === true) {
        const { status, json } = await ctx.http(
          'POST',
          `/glyphs/${encodeURIComponent(reqConf)}/call`,
          { input: {}, confirmationToken: prep.json.confirmationToken },
        )
        const ok = status === 200 && ctx.validators.sealedEnvelope(json) === true
        add(
          'security.confirmation.unlocks',
          ok ? 'passed' : 'failed',
          ok ? 'valid token unlocks the call' : `expected 200 SealedEnvelope, got ${status}`,
        )

        const again = await ctx.http('POST', `/glyphs/${encodeURIComponent(reqConf)}/call`, {
          input: {},
          confirmationToken: prep.json.confirmationToken,
        })
        const refused = again.status === 403 && again.json?.error?.code === 'INVALID_CONFIRMATION'
        add(
          'security.confirmation.singleUse',
          refused ? 'passed' : 'failed',
          refused
            ? 'used token → 403 INVALID_CONFIRMATION'
            : `expected 403 INVALID_CONFIRMATION for a used token, got ${again.status}`,
        )
      } else {
        add(
          'security.confirmation.unlocks',
          'failed',
          `prepare did not return a ConfirmationTicket (status ${prep.status})`,
        )
        add('security.confirmation.singleUse', 'failed', 'no confirmation token to test')
      }
    } catch (e) {
      add('security.confirmation.unlocks', 'failed', errMsg(e))
    }

    // A token prepared for one input must not confirm another.
    try {
      const prep = await ctx.http('POST', `/glyphs/${encodeURIComponent(reqConf)}/prepare`, {
        input: {},
      })
      const { status, json } = await ctx.http(
        'POST',
        `/glyphs/${encodeURIComponent(reqConf)}/call`,
        {
          input: { conformance: 'not the prepared input' },
          confirmationToken: prep.json?.confirmationToken,
        },
      )
      // A strict fixture may refuse the extra member before it looks at the token.
      const code = json?.error?.code
      const ok =
        prep.status === 200 &&
        ((status === 403 && code === 'INVALID_CONFIRMATION') ||
          (status === 400 && code === 'VALIDATION_FAILED'))
      add(
        'security.confirmation.inputBound',
        ok ? 'passed' : 'failed',
        ok
          ? `token for another input → ${status} ${code}`
          : `expected 403 INVALID_CONFIRMATION for another input, got ${status} ${code ?? ''}`,
      )
    } catch (e) {
      add('security.confirmation.inputBound', 'failed', errMsg(e))
    }
  }

  // 4. Auth — server requires bearer token when one is configured for tests.
  //    If no authToken in options, this is a non-applicable check.
  if (!ctx.authToken) {
    add('security.auth.required', 'skipped', 'no authToken supplied — server is assumed open')
  } else {
    try {
      const open = await openEndpoints(ctx)
      add(
        'security.auth.required',
        open.length === 0 ? 'passed' : 'failed',
        open.length === 0
          ? 'requests with no token or a wrong one are rejected on every gated endpoint'
          : `expected 401/403, got ${open.join(', ')}`,
      )
    } catch (e) {
      add('security.auth.required', 'failed', errMsg(e))
    }
  }

  // 5. Timeout — fixture handler that exceeds the timeout must produce 504.
  const slow = ctx.fixtures.slow
  if (!slow || !ctx.lexiconNames.includes(slow)) {
    add('security.timeout', 'skipped', 'fixtures.slow not declared')
  } else {
    try {
      const { status, json } = await ctx.http('POST', `/glyphs/${encodeURIComponent(slow)}/call`, {
        input: {},
      })
      const ok =
        status === 504 &&
        ctx.validators.glyphError(json) === true &&
        json.error.code === 'HANDLER_TIMEOUT'
      add(
        'security.timeout',
        ok ? 'passed' : 'failed',
        ok
          ? 'slow handler → 504 HANDLER_TIMEOUT'
          : `expected 504 HANDLER_TIMEOUT, got ${status} ${json?.error?.code ?? ''}`,
      )
    } catch (e) {
      add('security.timeout', 'failed', errMsg(e))
    }
  }

  // 6. Rate limit — burst until the server responds 429. MUST run LAST in the
  //    whole suite (the runner runs this level last): it drains the rate-limit
  //    bucket and any subsequent HTTP check would receive spurious 429 responses.
  const echo = ctx.fixtures.echo
  if (!echo || !ctx.lexiconNames.includes(echo)) {
    add('security.rateLimit', 'skipped', 'fixtures.echo required for a rate-limit burst')
  } else {
    try {
      let sawLimit = false
      const burst = ctx.rateLimitBurst ?? 200
      const http = ctx.httpOnce ?? ctx.http
      for (let i = 0; i < burst; i++) {
        const { status } = await http('POST', `/glyphs/${encodeURIComponent(echo)}/call`, {
          input: { value: 'x' },
        })
        if (status === 429) {
          sawLimit = true
          break
        }
      }
      add(
        'security.rateLimit',
        sawLimit ? 'passed' : 'skipped',
        sawLimit
          ? 'burst eventually produced 429'
          : `no 429 within ${burst} calls — server may have rate limit disabled`,
      )
    } catch (e) {
      add('security.rateLimit', 'failed', errMsg(e))
    }
  }

  return checks
}

/**
 * The endpoints that answer without a token, or with one nobody issued. Only `/health` is public
 * (spec/security.md), so every other one is probed. POST bodies are not JSON:
 * a server that lets them through rejects them before any tool can run.
 */
async function openEndpoints(ctx: LevelContext): Promise<string[]> {
  // `optional` endpoints answer 404 when the server does not have them.
  const probes: { method: 'GET' | 'POST'; path: string; optional?: boolean }[] = [
    { method: 'POST', path: '/handshake' },
    { method: 'GET', path: '/lexicon' },
    { method: 'GET', path: '/keys', optional: true },
  ]
  const echo = ctx.fixtures.echo
  const name = echo && ctx.lexiconNames.includes(echo) ? echo : ctx.lexiconNames[0]
  if (name) {
    probes.push(
      { method: 'GET', path: '/glyphs/:name' },
      { method: 'GET', path: '/glyphs/:name/manifest', optional: true },
      { method: 'POST', path: '/glyphs/:name/prepare' },
      { method: 'POST', path: '/glyphs/:name/call' },
    )
  }

  const open: string[] = []
  for (const { method, path, optional } of probes) {
    for (const [token, authorization] of [
      ['no token', ''], // an empty value omits the header
      ['a wrong token', `Bearer ${randomUUID()}`],
    ] as const) {
      const { status } = await ctx.http(
        method,
        path.replace(':name', encodeURIComponent(name ?? '')),
        method === 'POST' ? '{not json' : undefined,
        { authorization },
      )
      if (status === 401 || status === 403 || (status === 404 && optional)) continue
      open.push(`${method} ${path} with ${token} → ${status}`)
      break
    }
  }
  return open
}

function errMsg(e: unknown): string {
  return e instanceof Error ? e.message : String(e)
}
