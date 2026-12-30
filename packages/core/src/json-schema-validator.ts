// Ajv 8 ships as CommonJS with a default export that TS sees as a namespace
// under ESM; unwrap once to get the actual constructor.

import { type Context, createContext, Script } from 'node:vm'
import AjvDraft07Import from 'ajv'
import Ajv2020Import from 'ajv/dist/2020.js'
import addFormatsImport from 'ajv-formats'
import { z } from 'zod'

type AjvConstructor = new (
  opts?: object,
) => {
  compile: (schema: object) => ((value: unknown) => boolean) & {
    errors?: Array<{ instancePath?: string; message?: string }> | null
  }
}
const Ajv2020 = ((Ajv2020Import as any).default ?? Ajv2020Import) as AjvConstructor
const AjvDraft07 = ((AjvDraft07Import as any).default ?? AjvDraft07Import) as AjvConstructor
const addFormats = ((addFormatsImport as any).default ?? addFormatsImport) as (
  ajv: unknown,
  formats?: string[] | object,
) => unknown

/** Thrown when a JSON Schema exceeds the complexity limits. */
export class SchemaComplexityError extends Error {
  constructor(
    message: string,
    public readonly detail: { nodes: number; depth: number; maxNodes: number; maxDepth: number },
  ) {
    super(message)
    this.name = 'SchemaComplexityError'
  }
}

/** Thrown when a JSON Schema cannot be compiled by AJV. */
export class SchemaCompilationError extends Error {
  constructor(
    message: string,
    public readonly cause?: Error,
  ) {
    super(message)
    this.name = 'SchemaCompilationError'
  }
}

/**
 * Recursively walks a JSON Schema value and counts:
 *   - `nodes`: every object encountered (including the root)
 *   - `depth`: maximum nesting depth (root is depth 1)
 *
 * Throws `SchemaComplexityError` if either limit is exceeded.
 */
export function validateSchemaComplexity(schema: unknown, maxNodes = 1000, maxDepth = 32): void {
  let totalNodes = 0
  let maxSeenDepth = 0

  function walk(node: unknown, depth: number): void {
    if (depth > maxSeenDepth) maxSeenDepth = depth
    if (node === null || typeof node !== 'object') return
    totalNodes++
    if (totalNodes > maxNodes) {
      throw new SchemaComplexityError(
        `SCHEMA_TOO_COMPLEX: schema has at least ${totalNodes} nodes (max ${maxNodes})`,
        { nodes: totalNodes, depth: maxSeenDepth, maxNodes, maxDepth },
      )
    }
    if (depth > maxDepth) {
      throw new SchemaComplexityError(
        `SCHEMA_TOO_COMPLEX: schema depth ${depth} exceeds maximum ${maxDepth}`,
        { nodes: totalNodes, depth, maxNodes, maxDepth },
      )
    }
    if (Array.isArray(node)) {
      for (const item of node) walk(item, depth + 1)
    } else {
      for (const value of Object.values(node as Record<string, unknown>)) {
        walk(value, depth + 1)
      }
    }
  }

  walk(schema, 1)
}

/** True when the schema's root `$schema` declares JSON Schema draft-07. */
function isDraft07(schema: unknown): boolean {
  const dialect = (schema as { $schema?: unknown }).$schema
  return (
    typeof dialect === 'string' && /^https?:\/\/json-schema\.org\/draft-07\/schema#?$/.test(dialect)
  )
}

/** Keywords whose value is a schema or a list of schemas. */
const SUBSCHEMA_KEYWORDS = new Set([
  'items',
  'prefixItems',
  'additionalItems',
  'additionalProperties',
  'unevaluatedItems',
  'unevaluatedProperties',
  'contains',
  'propertyNames',
  'contentSchema',
  'not',
  'if',
  'then',
  'else',
  'allOf',
  'anyOf',
  'oneOf',
])

/** Keywords whose value maps names to schemas. */
const SCHEMA_MAP_KEYWORDS = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
  'dependencies',
])

/**
 * AJV compiles patterns in Unicode mode, which refuses escaped punctuation such
 * as `\_` or `\@`. Write those as `\xNN`, the same character in either mode.
 * Anything else that does not compile is left for AJV to refuse.
 */
function unicodePattern(pattern: string): string {
  try {
    new RegExp(pattern, 'u')
    return pattern
  } catch {
    return pattern.replace(/\\(.)/g, (escaped, char: string) =>
      /[ -~]/.test(char) && !/[A-Za-z0-9^$\\.*+?()[\]{}|/]/.test(char)
        ? `\\x${char.charCodeAt(0).toString(16)}`
        : escaped,
    )
  }
}

/**
 * A copy of the schema that AJV accepts: spellings that real servers and OpenAPI
 * 3.0 documents use are rewritten to their equivalent. The caller's schema is
 * not modified. Values such as `const` and `enum` are data and are not touched.
 */
function compilableSchema(schema: unknown): unknown {
  if (Array.isArray(schema)) return schema.map(compilableSchema)
  if (schema === null || typeof schema !== 'object') return schema
  const out: Record<string, unknown> = Object.fromEntries(
    Object.entries(schema).map(([key, value]) => {
      if (SUBSCHEMA_KEYWORDS.has(key)) return [key, compilableSchema(value)]
      if (
        !SCHEMA_MAP_KEYWORDS.has(key) ||
        value === null ||
        typeof value !== 'object' ||
        Array.isArray(value)
      ) {
        return [key, value]
      }
      const members = Object.entries(value).map(([name, member]) => [
        key === 'patternProperties' ? unicodePattern(name) : name,
        compilableSchema(member),
      ])
      return [key, Object.fromEntries(members)]
    }),
  )
  // An `$async` validator returns a promise, which would read as "valid".
  delete out.$async
  // Older drafts compile as draft-07; any other dialect as the default, 2020-12.
  if (typeof out.$schema === 'string') {
    if (/draft-0[467]\/schema/.test(out.$schema)) {
      out.$schema = 'http://json-schema.org/draft-07/schema#'
    } else {
      delete out.$schema
    }
  }
  // Draft-04 and OpenAPI 3.0 make the exclusive bounds booleans.
  for (const [exclusive, bound] of [
    ['exclusiveMinimum', 'minimum'],
    ['exclusiveMaximum', 'maximum'],
  ]) {
    if (typeof out[exclusive] !== 'boolean') continue
    if (out[exclusive] && typeof out[bound] === 'number') {
      out[exclusive] = out[bound]
      delete out[bound]
    } else {
      delete out[exclusive]
    }
  }
  // None of these three constrains a value, yet AJV refuses the schema for them.
  if (out.type === undefined) delete out.nullable
  if (typeof out.id === 'string') delete out.id
  if (typeof out.required === 'boolean') delete out.required
  if (Array.isArray(out.required)) out.required = [...new Set(out.required)]
  if (typeof out.pattern === 'string') out.pattern = unicodePattern(out.pattern)
  // AJV skips a property named `__proto__`: its schema would never run, and
  // `additionalProperties` would refuse the member. A pattern is not skipped.
  const properties = out.properties
  if (properties && typeof properties === 'object' && Object.hasOwn(properties, '__proto__')) {
    const member = Object.getOwnPropertyDescriptor(properties, '__proto__')?.value
    Reflect.deleteProperty(properties, '__proto__')
    const patterns = (out.patternProperties ?? {}) as Record<string, unknown>
    const name = '^__proto__$'
    out.patternProperties = {
      ...patterns,
      [name]: Object.hasOwn(patterns, name) ? { allOf: [patterns[name], member] } : member,
    }
  }
  return out
}

/**
 * True when validating against the schema can run a regular expression: its own
 * `pattern`s, those built into a `format`, or whatever an outside `$ref` brings.
 * Errs on the side of true, since it does not tell keywords from names.
 */
function runsRegExp(node: unknown): boolean {
  if (node === null || typeof node !== 'object') return false
  return Object.entries(node).some(
    ([key, value]) =>
      key === 'pattern' ||
      key === 'patternProperties' ||
      key === 'format' ||
      ((key === '$ref' || key === '$dynamicRef') && !String(value).startsWith('#')) ||
      runsRegExp(value),
  )
}

/** How long one validation may run before the value counts as invalid. */
const VALIDATION_TIME_LIMIT_MS = 500

let sandbox: { context: Context; script: Script } | undefined

/**
 * Runs `check` and interrupts it after `VALIDATION_TIME_LIMIT_MS`. A regular
 * expression that backtracks may never return, and `node:vm` is what Node offers
 * to stop one. `check` is passed as a value: no schema or input text is code.
 */
function withTimeLimit(check: () => boolean): boolean {
  sandbox ??= { context: createContext({}), script: new Script('check()') }
  const { context, script } = sandbox
  context.check = check
  try {
    return script.runInContext(context, { timeout: VALIDATION_TIME_LIMIT_MS }) as boolean
  } finally {
    context.check = undefined
  }
}

/**
 * Options for `compileJsonSchema`.
 */
export interface CompileJsonSchemaOptions {
  /**
   * When `'none'`, output validation is disabled — the returned validator
   * passes through any value (`z.unknown()`). Use this escape hatch only when
   * you explicitly intend to skip output validation.
   */
  outputValidation?: 'none'
}

/**
 * Compiles a JSON Schema into a Zod-compatible validator. The dialect is
 * draft 2020-12 unless the schema's own `$schema` names draft-07, which many
 * MCP servers still emit.
 *
 * The protocol promises that a server validates handler output against the
 * card's declared `output` schema before sealing the envelope. Native glyphs
 * defined with `defineGlyph` get this for free because they ship a Zod
 * schema, but adapters (MCP, OpenAPI) start from a raw JSON Schema. This
 * function bridges the gap — the returned validator plugs into the same
 * `safeParse` contract the server already expects.
 *
 * The result accepts any JSON value and emits per-error Zod issues with paths
 * derived from `instancePath`, so downstream code (and the
 * `OUTPUT_VALIDATION_FAILED` error response) gets useful diagnostics.
 *
 * Only own members of the value count. Older dialects and OpenAPI 3.0
 * spellings are accepted, and `$async` is ignored. When the schema runs regular
 * expressions, a validation that takes longer than 500 ms is stopped and the
 * value is invalid, so a backtracking `pattern` or `format` cannot hang the
 * process.
 *
 * @throws {SchemaCompilationError} When the schema cannot be compiled by AJV
 *   and `outputValidation` is not set to `'none'`.
 */
export function compileJsonSchema(schema: unknown, opts?: CompileJsonSchemaOptions): z.ZodTypeAny {
  if (opts?.outputValidation === 'none') {
    // Explicit opt-out: skip validation entirely, return passthrough.
    return z.unknown()
  }

  if (
    schema === undefined ||
    schema === null ||
    (typeof schema === 'object' &&
      schema !== null &&
      Object.keys(schema as Record<string, unknown>).length === 0)
  ) {
    // An empty or absent schema means "no constraint declared". Pass through.
    return z.unknown()
  }

  // Measured on the schema as given, before anything walks or rewrites it.
  validateSchemaComplexity(schema)

  let validate: ReturnType<InstanceType<AjvConstructor>['compile']>
  let limited: boolean
  try {
    const prepared = compilableSchema(schema) as object
    limited = runsRegExp(prepared)
    const ajv = new (isDraft07(prepared) ? AjvDraft07 : Ajv2020)({
      strict: false,
      allErrors: true,
      coerceTypes: false,
      // `required: ['constructor']` must not be met by the inherited member.
      ownProperties: true,
    })
    addFormats(ajv)
    validate = ajv.compile(prepared)
  } catch (cause) {
    throw new SchemaCompilationError(
      `SCHEMA_COMPILATION_FAILED: the JSON Schema could not be compiled by AJV — ${(cause as Error).message}`,
      cause instanceof Error ? cause : undefined,
    )
  }

  return z.unknown().superRefine((value, ctx) => {
    let valid: boolean
    try {
      valid = limited ? withTimeLimit(() => validate(value)) : validate(value)
    } catch (err) {
      const { code, message } = err as NodeJS.ErrnoException
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message:
          code === 'ERR_SCRIPT_EXECUTION_TIMEOUT'
            ? `<root> validation took longer than ${VALIDATION_TIME_LIMIT_MS} ms and was stopped, so the value counts as invalid: a "pattern" or "format" of the schema can backtrack on it`
            : `<root> could not be validated: ${message}`,
      })
      return
    }
    if (valid) return
    for (const err of validate.errors ?? []) {
      const path = (err.instancePath || '')
        .split('/')
        .filter(Boolean)
        .map((segment: string) => {
          const n = Number(segment)
          return Number.isInteger(n) && String(n) === segment ? n : segment
        })
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        message: `${err.instancePath || '<root>'} ${err.message ?? 'failed validation'}`,
        path,
      })
    }
  })
}
