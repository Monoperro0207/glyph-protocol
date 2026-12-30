import { compileJsonSchema, computeGlyphId } from '@glyphp/core'
import type { GlyphDefinition } from '@glyphp/server'
import type { GlyphCard } from '@glyphp/types'
import { z } from 'zod'
import type {
  HttpMethod,
  JsonSchema,
  OpenApiDoc,
  Operation,
  Parameter,
  SecurityScheme,
} from './openapi-types.js'

const HTTP_METHODS: HttpMethod[] = ['get', 'post', 'put', 'patch', 'delete']

const SENSITIVE_PARAMS = new Set([
  'api_key',
  'apikey',
  'key',
  'token',
  'access_token',
  'secret',
  'password',
  'authorization',
])

/**
 * Redact sensitive query parameter values in a URL string.
 *
 * Replaces values of known secret parameters (api_key, token, etc.) and any
 * caller-supplied extra names (e.g. OpenAPI security scheme names in query
 * position) with `***`. Returns the original URL unchanged when there are no
 * query parameters or no sensitive ones to redact.
 */
export function redactUrl(url: string, extraSensitiveParams?: string[]): string {
  const questionIdx = url.indexOf('?')
  if (questionIdx === -1) return url

  const extraSet = new Set(extraSensitiveParams?.map((p) => p.toLowerCase()) ?? [])
  const base = url.slice(0, questionIdx)
  const queryString = url.slice(questionIdx + 1)

  // URLSearchParams decodes values, so we reconstruct the query string from
  // its entries to avoid leaking encoded secrets through the raw substring.
  const params = new URLSearchParams(queryString)
  let changed = false
  const redacted = new URLSearchParams()

  for (const [key, value] of params.entries()) {
    const isSensitive = SENSITIVE_PARAMS.has(key.toLowerCase()) || extraSet.has(key.toLowerCase())
    if (isSensitive) {
      redacted.append(key, '***')
      changed = true
    } else {
      redacted.append(key, value)
    }
  }

  if (!changed) return url

  const qs = redacted.toString()
  return qs ? `${base}?${qs}` : base
}

/**
 * Auth credentials supplied by the adapter operator. The OpenAPI document
 * names the schemes (under `components.securitySchemes`); the operator
 * provides the actual values here. The adapter looks up each scheme by name
 * and applies it as a header / query param / cookie / Authorization header.
 */
export interface OpenApiSecurityConfig {
  /** scheme-name → credential. Resolved against `components.securitySchemes`. */
  schemes?: Record<
    string,
    | { type: 'bearer'; token: string }
    | { type: 'basic'; username: string; password: string }
    | { type: 'apiKey'; value: string }
  >
}

export interface OpenApiAdapterOptions {
  /**
   * Base URL for the upstream API. Optional — if the document declares
   * `servers[]`, the first entry is used as a fallback. An error is thrown
   * at adapt-time when neither is available.
   */
  baseUrl?: string
  provider?: string
  /**
   * - `'schema'` (default): validate every upstream response against the
   *   declared 2xx response schema and fail with OUTPUT_VALIDATION_FAILED on
   *   a mismatch.
   * - `'none'`: passthrough; the card still publishes the schema.
   */
  outputValidation?: 'schema' | 'none'
  /**
   * Controls validation of tool input against the schema the card publishes.
   * - `'schema'` (default): the input must also satisfy `card.input`. A tool
   *   whose schema cannot be compiled rejects every call.
   * - `'basic'`: only the type conversion (types, enums, required members, a few
   *   string formats), which ignores `pattern`, bounds, `additionalProperties`
   *   and more. It is weaker: use it only for a trusted upstream. The card still
   *   publishes the schema. Applies to every imported tool.
   */
  inputValidation?: 'schema' | 'basic'
  /** Credentials for the OpenAPI security schemes the operation declares. */
  security?: OpenApiSecurityConfig
  /**
   * Set to true to trust the server URL declared in the OpenAPI document.
   * Default is false for security: document-declared URLs may point to
   * attacker-controlled hosts (SSRF vector). Prefer explicit `baseUrl`.
   */
  allowDocumentServerUrl?: boolean
  /**
   * Optional host allowlist. When set and `allowDocumentServerUrl` is true,
   * the resolved host from the document's server URL MUST be in this list.
   * Ignored when an explicit `baseUrl` is provided.
   */
  allowedHosts?: string[]
}

export function glyphsFromOpenApi(
  doc: OpenApiDoc,
  options: OpenApiAdapterOptions,
): GlyphDefinition<any, any>[] {
  const provider = options.provider ?? doc.info?.title ?? 'openapi'
  const documentServerUrl = doc.servers?.[0]?.url

  let baseUrl: string
  if (options.baseUrl) {
    // Explicit baseUrl always wins — trust the operator, not the document.
    baseUrl = options.baseUrl
  } else if (options.allowDocumentServerUrl) {
    if (!documentServerUrl) {
      throw new Error(
        'OpenAPI adapter: allowDocumentServerUrl is true but the document declares no servers[].url',
      )
    }
    // Validate against allowedHosts if provided.
    if (options.allowedHosts && options.allowedHosts.length > 0) {
      const host = extractHost(documentServerUrl)
      if (!options.allowedHosts.includes(host)) {
        throw new Error(
          `OpenAPI adapter: document server URL host "${host}" is not in the allowed hosts list`,
        )
      }
    }
    baseUrl = documentServerUrl
  } else if (documentServerUrl) {
    // Document declares a server URL but the operator hasn't opted in.
    // This is the SSRF-prevention gate: implicit trust is refused.
    throw new Error(
      'OpenAPI adapter: document declares a server URL but no explicit baseUrl is provided. ' +
        'Set `baseUrl` to use a trusted URL, or set `allowDocumentServerUrl: true` to opt in ' +
        'to the document-declared URL. Implicit trust of document server URLs is refused as an SSRF vector.',
    )
  } else {
    throw new Error(
      'OpenAPI adapter requires a baseUrl (or allowDocumentServerUrl + a `servers[]` entry in the document)',
    )
  }
  const outputValidation = options.outputValidation ?? 'schema'
  const inputValidation = options.inputValidation ?? 'schema'
  const securitySchemes = doc.components?.securitySchemes ?? {}
  const documentSecurity = doc.security ?? []
  const glyphs: GlyphDefinition<any, any>[] = []

  for (const [path, item] of Object.entries(doc.paths ?? {})) {
    // `x-` members of the Paths Object are specification extensions, not paths.
    if (path.startsWith('x-')) continue
    // The path is appended to baseUrl as text, so without a leading "/" it
    // would extend the host name (`https://api.test` + `.evil.test`).
    if (!path.startsWith('/')) {
      throw new Error(`OpenAPI adapter: path "${path}" must start with "/"`)
    }
    for (const method of HTTP_METHODS) {
      const op = item[method]
      if (!op) continue

      const outputSchemaJson = buildOutputSchema(op, doc)
      const cardBase = {
        version: '1.0.0',
        name: operationName(method, path, op),
        intent: op.summary ?? op.description ?? `${method.toUpperCase()} ${path}`,
        tags: op.tags ?? [],
        cost: deriveCost(method, op),
        idempotent: method === 'get' || method === 'put' || method === 'delete',
        input: buildInputSchema(op, doc),
        output: outputSchemaJson,
        examples: [],
        failureModes: [
          {
            code: 'HTTP_ERROR',
            description: 'The upstream API returned a non-2xx status',
          },
        ],
        provider,
      }
      const card: GlyphCard = {
        ...cardBase,
        id: computeGlyphId(cardBase),
        createdAt: new Date().toISOString(),
      }
      glyphs.push({
        card,
        inputSchema:
          inputValidation === 'basic'
            ? buildZodInput(op, doc)
            : signedInputValidator(
                card.name,
                buildInputSchema(op, doc, requestBodySchema(op, doc)),
                buildZodInput(op, doc),
              ),
        outputSchema:
          outputValidation === 'schema' &&
          outputSchemaJson &&
          Object.keys(outputSchemaJson).length > 0
            ? compileJsonSchema(outputSchemaJson)
            : z.unknown(),
        handler: buildHandler(method, path, op, baseUrl, {
          securitySchemes,
          documentSecurity,
          credentials: options.security?.schemes ?? {},
        }),
      })
    }
  }
  return glyphs
}

export { compileJsonSchema } from '@glyphp/core'

/** Extracts the hostname from a URL string. Returns empty string on parse failure. */
function extractHost(url: string): string {
  try {
    return new URL(url).hostname
  } catch {
    return ''
  }
}

const RISK_TIERS = new Set<GlyphCard['cost']['riskTier']>(['safe', 'caution', 'danger'])

function deriveCost(method: HttpMethod, op?: Operation): GlyphCard['cost'] {
  const isRead = method === 'get'
  const derivedTier: GlyphCard['cost']['riskTier'] =
    method === 'delete' ? 'danger' : isRead ? 'safe' : 'caution'

  // `x-glyph-risk` lets the API author override the method heuristic (e.g. a
  // POST that is genuinely safe, or a GET that triggers an expensive/irreversible
  // job). It is trusted at the same level as the rest of the spec. An unknown
  // value fails closed rather than being silently ignored.
  const override = op?.['x-glyph-risk']
  if (override != null && !RISK_TIERS.has(override as GlyphCard['cost']['riskTier'])) {
    throw new Error(`invalid x-glyph-risk "${override}" — expected one of safe, caution, danger`)
  }
  const riskTier = (override as GlyphCard['cost']['riskTier']) ?? derivedTier

  // sideEffects / reversible stay factual to the HTTP method — overriding the
  // risk classification must not misreport whether the call mutates state.
  return {
    latency: 'medium',
    sideEffects: !isRead,
    reversible: isRead,
    riskTier,
    requiresConfirmation: riskTier === 'danger',
  }
}

function toKebab(text: string): string {
  return text
    .replace(/([a-z0-9])([A-Z])/g, '$1-$2')
    .replace(/[^a-zA-Z0-9]+/g, '-')
    .toLowerCase()
    .replace(/^-+|-+$/g, '')
}

function operationName(method: HttpMethod, path: string, op: Operation): string {
  if (op.operationId) return toKebab(op.operationId)
  return toKebab(`${method}-${path.replace(/[{}]/g, '')}`)
}

/** `body` replaces the document's body schema, for checking a request. */
function buildInputSchema(op: Operation, doc: OpenApiDoc, body?: JsonSchema): JsonSchema {
  const properties: Record<string, unknown> = {}
  const required: string[] = []
  for (const param of op.parameters ?? []) {
    setOwn(properties, param.name, resolveRefs(param.schema ?? {}, doc))
    if (param.required) required.push(param.name)
  }
  const bodySchema = op.requestBody?.content?.['application/json']?.schema
  if (bodySchema) {
    properties.body = body ?? resolveRefs(bodySchema, doc)
    if (op.requestBody?.required) required.push('body')
  }
  return { type: 'object', properties, required }
}

/** Keywords whose value maps names to schemas. */
const SCHEMA_MAPS = new Set(['properties', 'patternProperties', 'dependentSchemas'])
/** Keywords whose schemas apply to the same object as the schema that holds them. */
const SAME_OBJECT = new Set(['allOf', 'anyOf', 'oneOf', 'then', 'else'])
/** Keywords whose value is data, or a condition whose meaning must not change. */
const UNTOUCHED = new Set(['const', 'enum', 'default', 'example', 'examples', 'not', 'if'])

/** The `readOnly` members a schema declares, itself or through `allOf`. */
function readOnlyMembers(schema: unknown): string[] {
  if (schema === null || typeof schema !== 'object') return []
  const { properties, allOf } = schema as JsonSchema
  const own = Object.entries(properties ?? {})
    .filter(([, member]) => (member as JsonSchema | null)?.readOnly === true)
    .map(([name]) => name)
  return Array.isArray(allOf) ? [...own, ...allOf.flatMap(readOnlyMembers)] : own
}

/**
 * A copy of a request body schema without its `readOnly` members in `required`:
 * in OpenAPI they are required in responses only, so a request may leave them out.
 */
function optionalReadOnly(schema: unknown, outer: string[] = []): unknown {
  if (Array.isArray(schema)) return schema.map((member) => optionalReadOnly(member, outer))
  if (schema === null || typeof schema !== 'object') return schema
  const readOnly = [...outer, ...readOnlyMembers(schema)]
  return Object.fromEntries(
    Object.entries(schema).map(([key, value]) => {
      if (UNTOUCHED.has(key)) return [key, value]
      if (key === 'required' && Array.isArray(value)) {
        return [key, value.filter((name) => !readOnly.includes(name))]
      }
      if (SCHEMA_MAPS.has(key) && value !== null && typeof value === 'object') {
        const members = Object.entries(value)
        return [key, Object.fromEntries(members.map(([n, m]) => [n, optionalReadOnly(m)]))]
      }
      return [key, optionalReadOnly(value, SAME_OBJECT.has(key) ? readOnly : [])]
    }),
  )
}

/** The resolved schema of the JSON body, as a request has to satisfy it. */
function requestBodySchema(op: Operation, doc: OpenApiDoc): JsonSchema | undefined {
  const schema = op.requestBody?.content?.['application/json']?.schema
  return schema && (optionalReadOnly(resolveRefs(schema, doc)) as JsonSchema)
}

function buildOutputSchema(op: Operation, doc: OpenApiDoc): JsonSchema {
  const responses = op.responses ?? {}
  const key = Object.keys(responses).find((k) => k.startsWith('2'))
  const schema = key ? responses[key]?.content?.['application/json']?.schema : undefined
  return schema ? (resolveRefs(schema, doc) as JsonSchema) : {}
}

function buildZodInput(op: Operation, doc: OpenApiDoc): z.ZodTypeAny {
  const fields: Array<[string, z.ZodTypeAny, boolean]> = []
  for (const param of op.parameters ?? []) {
    const resolved = param.schema ? (resolveRefs(param.schema, doc) as JsonSchema) : undefined
    fields.push([param.name, jsonTypeToZod(resolved), param.required === true])
  }
  if (op.requestBody) {
    const body = jsonTypeToZod(requestBodySchema(op, doc))
    fields.push(['body', body, op.requestBody.required === true])
  }
  return objectValidator(fields)
}

/**
 * Builds the validator for an object with declared properties.
 *
 * `z.object()` reads each declared key with `input[key]`, so a property named
 * after an `Object.prototype` member (`constructor`, `toString`, ...) that is
 * missing from the input yields the inherited function: a valid input is
 * rejected, or the function reaches the handler. It also cannot express
 * `__proto__`: it ignores that shape key and drops the member from what it
 * parses. Properties with such names are checked separately from the rest:
 * validated against their schema when the input has them as own members,
 * reported when required and missing, and kept on the result as own members.
 */
function objectValidator(
  fields: Array<[key: string, field: z.ZodTypeAny, required: boolean]>,
): z.ZodTypeAny {
  const shape: Record<string, z.ZodTypeAny> = {}
  const inherited = new Map<string, { field: z.ZodTypeAny; required: boolean }>()
  for (const [key, field, required] of fields) {
    if (key in Object.prototype) inherited.set(key, { field, required })
    else shape[key] = required ? field : field.optional()
  }
  const base = z.object(shape).passthrough()
  if (inherited.size === 0) return base

  return z.unknown().transform((value, ctx) => {
    let ok = true
    const parsed = base.safeParse(value)
    if (!parsed.success) {
      ok = false
      for (const issue of parsed.error.issues) {
        ctx.issues.push({ ...issue, input: value } as z.core.$ZodRawIssue)
      }
    }
    const members: Array<[key: string, value: unknown]> = []
    if (value !== null && typeof value === 'object' && !Array.isArray(value)) {
      for (const [key, { field, required }] of inherited) {
        if (Object.hasOwn(value, key)) {
          const raw = Object.getOwnPropertyDescriptor(value, key)?.value
          const result = field.safeParse(raw)
          if (result.success) {
            members.push([key, result.data])
          } else {
            ok = false
            for (const issue of result.error.issues) {
              ctx.issues.push({
                ...issue,
                input: raw,
                path: [key, ...issue.path],
              } as z.core.$ZodRawIssue)
            }
          }
        } else if (required) {
          ok = false
          ctx.issues.push({
            code: 'custom',
            message: `Invalid input: expected a "${key}" member, received undefined`,
            input: value,
            path: [key],
          })
        }
      }
    }
    if (!ok || !parsed.success) return z.NEVER
    const out = parsed.data as Record<string, unknown>
    for (const [key, member] of members) {
      Object.defineProperty(out, key, {
        value: member,
        writable: true,
        enumerable: true,
        configurable: true,
      })
    }
    return out
  })
}

function jsonTypeToZod(schema: JsonSchema | undefined): z.ZodTypeAny {
  if (!schema || typeof schema !== 'object') return z.unknown()

  const enumValues = schema.enum
  if (Array.isArray(enumValues) && enumValues.length > 0) {
    const literals = enumValues.map((v) => z.literal(v as never))
    return literals.length === 1
      ? literals[0]
      : z.union(literals as unknown as [z.ZodTypeAny, z.ZodTypeAny, ...z.ZodTypeAny[]])
  }

  switch (schema.type) {
    case 'string': {
      let s = z.string()
      if (schema.format === 'email') s = s.email()
      else if (schema.format === 'uri' || schema.format === 'url') s = s.url()
      else if (schema.format === 'uuid') s = s.uuid()
      else if (schema.format === 'date-time') s = s.datetime()
      return s
    }
    case 'integer':
      return z.number().int()
    case 'number':
      return z.number()
    case 'boolean':
      return z.boolean()
    case 'array': {
      const items = schema.items
      return z.array(
        items && typeof items === 'object' ? jsonTypeToZod(items as JsonSchema) : z.unknown(),
      )
    }
    case 'object': {
      const props = schema.properties
      if (props && typeof props === 'object') {
        const required = new Set(
          Array.isArray(schema.required) ? (schema.required as string[]) : [],
        )
        return objectValidator(
          Object.entries(props as Record<string, JsonSchema>).map(([key, prop]) => [
            key,
            jsonTypeToZod(prop),
            required.has(key),
          ]),
        )
      }
      return z.record(z.string(), z.unknown())
    }
    default:
      return z.unknown()
  }
}

/**
 * Validates an input against the schema the card signs, on top of the Zod
 * conversion, which covers only part of JSON Schema (no `pattern`, `maximum`,
 * `additionalProperties`, ...). The input must pass both, and the handler gets
 * what the conversion parsed. A schema that cannot be compiled rejects every
 * input: the tool must not run unvalidated.
 */
function signedInputValidator(
  tool: string,
  schema: unknown,
  converted: z.ZodTypeAny,
): z.ZodTypeAny {
  const compile = (): z.ZodTypeAny => {
    try {
      return compileJsonSchema(schema)
    } catch (err) {
      const message = `the input schema cannot be compiled, so no input can be checked against it (for a trusted upstream, inputValidation: 'basic' checks types only): ${(err as Error).message}`
      console.warn(
        `[@glyphp/adapter-openapi] tool ${JSON.stringify(tool)}: every call will be rejected, ${message}`,
      )
      return z.unknown().refine(() => false, { message })
    }
  }
  // Compiled on the first input: AJV takes tens of milliseconds per schema,
  // which would add up to seconds when importing a large catalog.
  let signed: z.ZodTypeAny | undefined
  return z.unknown().transform((value, ctx) => {
    const parsed = converted.safeParse(value)
    signed ??= compile()
    const checked = parsed.success ? signed.safeParse(value) : parsed
    if (parsed.success && checked.success) return parsed.data
    // Zod lists every problem, and a long list of wrong items has thousands.
    for (const issue of checked.error?.issues.slice(0, 50) ?? []) {
      ctx.issues.push({ ...issue, input: value } as z.core.$ZodRawIssue)
    }
    return z.NEVER
  })
}

interface SecurityContext {
  securitySchemes: Record<string, SecurityScheme>
  documentSecurity: Array<Record<string, string[]>>
  credentials: NonNullable<OpenApiSecurityConfig['schemes']>
}

function buildHandler(
  method: HttpMethod,
  path: string,
  op: Operation,
  baseUrl: string,
  security: SecurityContext,
): GlyphDefinition<Record<string, unknown>, unknown>['handler'] {
  const params = op.parameters ?? []
  const effectiveSecurity = op.security ?? security.documentSecurity

  // Collect OpenAPI security scheme names that land in query position so
  // we can redact them from error messages.
  const querySchemeNames: string[] = []
  for (const [, scheme] of Object.entries(security.securitySchemes)) {
    if (scheme.type === 'apiKey' && scheme.in === 'query' && scheme.name) {
      querySchemeNames.push(scheme.name)
    }
  }

  return async (input, ctx) => {
    let resolvedPath = path
    const query = new URLSearchParams()
    const headers: Record<string, string> = {}
    const cookies = new Map<string, string>()

    for (const param of params) {
      // Own members only: `input['__proto__']` on an object without that member
      // is Object.prototype, which would be sent upstream as "[object Object]".
      const value = Object.hasOwn(input, param.name) ? input[param.name] : undefined
      if (value === undefined) continue
      switch (param.in) {
        case 'path':
          resolvedPath = resolvedPath.replace(`{${param.name}}`, () =>
            encodeURIComponent(String(value)),
          )
          break
        case 'query':
          appendQuery(query, param, value)
          break
        case 'header':
          setOwn(headers, param.name, String(value))
          break
        case 'cookie':
          // The name is written as is, so a separator in it would add cookies.
          if (/[\s;,=]/.test(param.name)) {
            throw new Error(`OpenAPI adapter: invalid cookie parameter name "${param.name}"`)
          }
          cookies.set(param.name, encodeURIComponent(String(value)))
          break
      }
    }

    const credentials = applySecurity(effectiveSecurity, security, headers, query, cookies)

    let url = baseUrl.replace(/\/$/, '') + resolvedPath
    const qs = query.toString()
    if (qs) url += `?${qs}`
    if (cookies.size > 0) {
      headers.Cookie = [...cookies].map(([name, value]) => `${name}=${value}`).join('; ')
    }
    assertWithinBaseUrl(url, baseUrl, resolvedPath)
    assertQueryCredentials(url, credentials.query)

    const init: {
      method: string
      headers: Record<string, string>
      body?: string
      redirect?: 'error'
      signal?: AbortSignal
    } = {
      method: method.toUpperCase(),
      headers,
      signal: ctx?.signal,
    }
    // fetch keeps custom headers on a cross-origin redirect, so a request that
    // carries an operator credential follows none.
    if (credentials.applied) init.redirect = 'error'
    if (op.requestBody && input.body !== undefined) {
      init.headers['Content-Type'] = 'application/json'
      init.body = JSON.stringify(input.body)
    }

    const res = await fetch(url, init)
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} from ${init.method} ${redactUrl(url, querySchemeNames)}`)
    }
    return parseResponse(res)
  }
}

function appendQuery(query: URLSearchParams, param: Parameter, value: unknown): void {
  // OpenAPI's default style for query is `form` with `explode=true`: arrays
  // become repeated keys, objects flatten into keys. We honor that without
  // depending on full spec semantics — enough for the common case.
  if (Array.isArray(value)) {
    for (const item of value) query.append(param.name, String(item))
    return
  }
  if (value !== null && typeof value === 'object') {
    for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
      query.append(k, String(v))
    }
    return
  }
  query.append(param.name, String(value))
}

/**
 * Throws unless the assembled URL is still the operator's: same http(s) origin
 * and user info as `baseUrl`, under its path prefix, with no dot segment that
 * the URL parser would resolve away. Error messages leave out the query.
 */
function assertWithinBaseUrl(url: string, baseUrl: string, path: string): void {
  const pathname = path.split(/[?#]/)[0]
  const segments = pathname.split(/[/\\]/)
  if (segments.some((segment) => /^(\.|%2e){1,2}$/i.test(segment))) {
    throw new Error(`OpenAPI adapter: request path "${pathname}" has a "." or ".." segment`)
  }
  const base = new URL(baseUrl)
  const target = new URL(url)
  if (base.protocol !== 'http:' && base.protocol !== 'https:') {
    throw new Error(`OpenAPI adapter: baseUrl must be http or https, got "${base.protocol}"`)
  }
  if (
    target.origin !== base.origin ||
    target.username !== base.username ||
    target.password !== base.password ||
    !target.pathname.startsWith(`${base.pathname.replace(/\/$/, '')}/`)
  ) {
    throw new Error(`OpenAPI adapter: request path "${pathname}" leaves the baseUrl`)
  }
}

/**
 * A path from the document can carry its own query string or fragment, which
 * would duplicate a query credential or cut it off the request.
 */
function assertQueryCredentials(url: string, credentials: Map<string, string>): void {
  const sent = [...new URL(url).searchParams]
  for (const [name, value] of credentials) {
    const matches = sent.filter(([key]) => key.toLowerCase() === name)
    if (matches.length !== 1 || matches[0][1] !== value) {
      throw new Error(`OpenAPI adapter: the path interferes with the query credential "${name}"`)
    }
  }
}

/** Removes every member whose name equals `name`, ignoring case. */
function deleteIgnoringCase(keys: Iterable<string>, name: string, remove: (key: string) => void) {
  const lower = name.toLowerCase()
  for (const key of [...keys]) {
    if (key.toLowerCase() === lower) remove(key)
  }
}

/**
 * Writes the operator's credentials, replacing anything the document or the
 * input put under the same name. Returns whether any was applied, and the
 * query ones by lower-cased name.
 */
function applySecurity(
  requirements: Array<Record<string, string[]>>,
  ctx: SecurityContext,
  headers: Record<string, string>,
  query: URLSearchParams,
  cookies: Map<string, string>,
): { applied: boolean; query: Map<string, string> } {
  const result = { applied: false, query: new Map<string, string>() }
  const setHeader = (name: string, value: string): void => {
    deleteIgnoringCase(Object.keys(headers), name, (key) => delete headers[key])
    setOwn(headers, name, value)
    // A Cookie header set by a scheme must not be overwritten by document cookies.
    if (name.toLowerCase() === 'cookie') cookies.clear()
    result.applied = true
  }
  for (const requirement of requirements) {
    for (const schemeName of Object.keys(requirement)) {
      const scheme = ctx.securitySchemes[schemeName]
      const credential = ctx.credentials[schemeName]
      if (!scheme || !credential) continue
      if (scheme.type === 'http' && scheme.scheme === 'bearer') {
        if (credential.type === 'bearer') {
          setHeader('Authorization', `Bearer ${credential.token}`)
        }
        continue
      }
      if (scheme.type === 'http' && scheme.scheme === 'basic') {
        if (credential.type === 'basic') {
          const enc = Buffer.from(`${credential.username}:${credential.password}`).toString(
            'base64',
          )
          setHeader('Authorization', `Basic ${enc}`)
        }
        continue
      }
      if (scheme.type === 'apiKey' && scheme.name) {
        const value = credential.type === 'apiKey' ? credential.value : undefined
        if (!value) continue
        if (scheme.in === 'header') setHeader(scheme.name, value)
        else if (scheme.in === 'query') {
          deleteIgnoringCase(query.keys(), scheme.name, (key) => query.delete(key))
          query.set(scheme.name, value)
          result.query.set(scheme.name.toLowerCase(), value)
          result.applied = true
        } else if (scheme.in === 'cookie') {
          deleteIgnoringCase(cookies.keys(), scheme.name, (key) => cookies.delete(key))
          // A document `Cookie` header parameter would be merged with ours.
          deleteIgnoringCase(Object.keys(headers), 'cookie', (key) => delete headers[key])
          cookies.set(scheme.name, encodeURIComponent(value))
          result.applied = true
        }
      }
      // oauth2 / openIdConnect: out of scope for v1; the operator can pass a
      // bearer token via an `http`/`bearer` scheme alias if they need to.
    }
  }
  return result
}

async function parseResponse(res: Response): Promise<unknown> {
  const contentType = res.headers?.get?.('content-type') ?? ''
  const text = await res.text()
  if (!text) return null
  // Treat empty or JSON content-types as JSON to stay compatible with mocked
  // fetch responses that omit headers — the common case in tests.
  if (!contentType || contentType.includes('application/json')) {
    try {
      return JSON.parse(text)
    } catch {
      return contentType ? { raw: text, contentType } : null
    }
  }
  return { raw: text, contentType }
}

/**
 * Sets `obj[key] = value` as an own, enumerable data property for every key.
 * Plain assignment cannot do that for `__proto__`: it runs the inherited
 * setter, which replaces the prototype and creates no member. JSON documents
 * (parsed with `JSON.parse`) can carry `__proto__` as an ordinary member name,
 * and a copy must keep it as one rather than inherit from its value.
 */
function setOwn<T>(obj: Record<string, T>, key: string, value: T): void {
  if (key === '__proto__') {
    Object.defineProperty(obj, key, { value, writable: true, enumerable: true, configurable: true })
  } else {
    obj[key] = value
  }
}

function resolveRefs(node: unknown, doc: OpenApiDoc, seen: Set<string> = new Set()): unknown {
  if (Array.isArray(node)) return node.map((n) => resolveRefs(n, doc, seen))
  if (node !== null && typeof node === 'object') {
    const ref = (node as Record<string, unknown>).$ref
    if (typeof ref === 'string') {
      if (seen.has(ref)) return {}
      const target = pointerLookup(doc, ref)
      if (target === undefined) return {}
      return resolveRefs(target, doc, new Set([...seen, ref]))
    }
    const out: Record<string, unknown> = {}
    for (const [key, value] of Object.entries(node as Record<string, unknown>)) {
      setOwn(out, key, resolveRefs(value, doc, seen))
    }
    return out
  }
  return node
}

function pointerLookup(doc: OpenApiDoc, ref: string): unknown {
  if (!ref.startsWith('#/')) return undefined
  let current: unknown = doc
  for (const part of ref.slice(2).split('/')) {
    const key = part.replace(/~1/g, '/').replace(/~0/g, '~')
    // Own members only, so a pointer segment such as `constructor` or a
    // missing `__proto__` cannot resolve to something inherited.
    if (current !== null && typeof current === 'object' && Object.hasOwn(current, key)) {
      current = (current as Record<string, unknown>)[key]
    } else {
      return undefined
    }
  }
  return current
}
