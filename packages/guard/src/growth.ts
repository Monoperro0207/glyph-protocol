/**
 * Decides whether a tool gained power: whether it accepts input today that the
 * approved version did not. `acceptsNoMore` answers "yes, it is the same or
 * narrower" only when it can prove it, so anything it does not understand
 * counts as growth and gets a person's attention instead of passing silently.
 */

type Json = Record<string, unknown>
interface Context {
  now: unknown
  before: unknown
}

const ALL_TYPES = ['object', 'array', 'string', 'number', 'integer', 'boolean', 'null']
const ANNOTATIONS = new Set([
  'description',
  'title',
  'examples',
  'example',
  'default',
  '$comment',
  'deprecated',
  'readOnly',
  'writeOnly',
])
const SCHEMA_KEYS = new Set([
  'additionalProperties',
  'items',
  'contains',
  'not',
  'if',
  'then',
  'else',
  'propertyNames',
  'additionalItems',
  'unevaluatedProperties',
  'unevaluatedItems',
])
const NAME_MAPS = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
])
const SCHEMA_LISTS = new Set(['anyOf', 'oneOf', 'allOf', 'prefixItems'])
/** Keywords only compared for equality. */
const OPAQUE = [
  'not',
  'if',
  'then',
  'else',
  'dependentRequired',
  'dependentSchemas',
  'dependencies',
  'contains',
  'minContains',
  'maxContains',
  'propertyNames',
  'unevaluatedProperties',
  'unevaluatedItems',
  'patternProperties',
]
const MAX_DEPTH = 25

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)
const own = (o: Json, key: string): unknown => (Object.hasOwn(o, key) ? o[key] : undefined)

/** Same JSON value, ignoring key order. */
export function sameJson(a: unknown, b: unknown): boolean {
  return stable(a) === stable(b)
}

function stable(value: unknown): string {
  return (
    JSON.stringify(value, (_key, v) =>
      isObject(v)
        ? Object.keys(v)
            .sort()
            .map((k) => [k, v[k]])
            .concat([['{}', 0]])
        : v,
    ) ?? 'undefined'
  )
}

/** Drops the texts and hints that do not affect which input is valid. */
export function withoutAnnotations(schema: unknown): unknown {
  if (!isObject(schema)) return schema
  const entries: [string, unknown][] = []
  for (const [key, value] of Object.entries(schema)) {
    if (ANNOTATIONS.has(key)) continue
    let clean = value
    if (SCHEMA_KEYS.has(key)) {
      clean = Array.isArray(value) ? value.map(withoutAnnotations) : withoutAnnotations(value)
    } else if (NAME_MAPS.has(key) && isObject(value)) {
      clean = Object.fromEntries(Object.entries(value).map(([k, v]) => [k, withoutAnnotations(v)]))
    } else if (SCHEMA_LISTS.has(key) && Array.isArray(value)) {
      clean = value.map(withoutAnnotations)
    }
    entries.push([key, clean])
  }
  return Object.fromEntries(entries)
}

function resolve(schema: unknown, root: unknown): unknown {
  let current = schema
  for (let i = 0; i < 20; i++) {
    if (!isObject(current) || typeof current.$ref !== 'string') return current
    const { $ref, ...siblings } = current
    const ref = $ref as string
    if (!ref.startsWith('#')) return undefined
    let target: unknown = root
    for (const part of ref.slice(1).split('/').filter(Boolean)) {
      const key = part.replaceAll('~1', '/').replaceAll('~0', '~')
      target = isObject(target) ? own(target, key) : undefined
    }
    if (target === undefined) return undefined
    current = Object.keys(siblings).length > 0 ? { allOf: [target, siblings] } : target
  }
  return undefined
}

function typesOf(schema: Json): string[] {
  const { type } = schema
  if (type === undefined) return ALL_TYPES
  return Array.isArray(type) ? type.map(String) : [String(type)]
}

function typeOfValue(value: unknown): string {
  if (value === null) return 'null'
  if (Array.isArray(value)) return 'array'
  if (typeof value === 'number') return Number.isInteger(value) ? 'integer' : 'number'
  return typeof value
}

const number = (value: unknown, fallback: number) => (typeof value === 'number' ? value : fallback)

/** [bound, exclusive]: compares so that the tighter bound is the greater one. */
function lowerBound(s: Json): [number, number] {
  const inclusive = number(s.minimum, Number.NEGATIVE_INFINITY)
  const exclusive = number(s.exclusiveMinimum, Number.NEGATIVE_INFINITY)
  return exclusive >= inclusive && exclusive !== Number.NEGATIVE_INFINITY
    ? [exclusive, 1]
    : [inclusive, 0]
}
function upperBound(s: Json): [number, number] {
  const inclusive = number(s.maximum, Number.POSITIVE_INFINITY)
  const exclusive = number(s.exclusiveMaximum, Number.POSITIVE_INFINITY)
  return exclusive <= inclusive && exclusive !== Number.POSITIVE_INFINITY
    ? [-exclusive, 1]
    : [-inclusive, 0]
}
const looser = (a: [number, number], b: [number, number]) =>
  a[0] < b[0] || (a[0] === b[0] && a[1] < b[1])

export function acceptsNoMore(now: unknown, before: unknown): boolean {
  const roots = { now: withoutAnnotations(now), before: withoutAnnotations(before) }
  return noMore(roots.now, roots.before, roots, 0)
}

function noMore(nowIn: unknown, beforeIn: unknown, ctx: Context, depth: number): boolean {
  if (beforeIn === true || nowIn === false) return true
  if (isObject(beforeIn) && Object.keys(beforeIn).length === 0) return true
  if (depth > MAX_DEPTH) return false
  if (sameJson(nowIn, beforeIn) && sameDefinitions(ctx)) return true

  const nowResolved = resolve(nowIn, ctx.now)
  const o = resolve(beforeIn, ctx.before)
  const n = nowResolved === true ? {} : nowResolved
  if (o === true) return true
  if (!isObject(n) || !isObject(o)) return false
  if (Object.keys(o).length === 0) return true
  const next = (a: unknown, b: unknown) => noMore(a, b, ctx, depth + 1)

  // A finite list of values is fine when each one was already accepted.
  const values = Object.hasOwn(n, 'const') ? [n.const] : n.enum
  if (Array.isArray(values)) {
    if (values.every((v) => next(schemaOfValue(v), withoutValueList(o, v)))) return true
  }

  // Every alternative on its own must stay within what was accepted.
  for (const key of ['anyOf', 'oneOf']) {
    const branches = n[key]
    if (!Array.isArray(branches)) continue
    const { [key]: _, ...rest } = n
    const narrowed = (branch: unknown) =>
      isObject(branch) && !Object.keys(branch).some((k) => Object.hasOwn(rest, k))
        ? { ...rest, ...branch }
        : branch
    if (branches.every((b) => next(narrowed(b), o))) return true
  }
  if (Array.isArray(n.allOf)) {
    if (n.allOf.some((part) => next(part, o))) return true
    const { allOf: _, ...rest } = n
    if (Object.keys(rest).length > 0 && next(rest, o)) return true
  }

  const types = typesOf(n)
  const allowed = typesOf(o)
  const typeAllowed = (t: string) =>
    allowed.includes(t) || (t === 'integer' && allowed.includes('number'))
  if (!types.every(typeAllowed)) return false
  if (Object.hasOwn(o, 'enum') || Object.hasOwn(o, 'const')) return false

  if (types.includes('number') || types.includes('integer')) {
    if (looser(lowerBound(n), lowerBound(o)) || looser(upperBound(n), upperBound(o))) return false
    if (o.multipleOf !== undefined && n.multipleOf !== o.multipleOf) {
      if (o.multipleOf !== 1 || types.includes('number')) return false
    }
  }
  for (const [type, min, max] of [
    ['string', 'minLength', 'maxLength'],
    ['array', 'minItems', 'maxItems'],
    ['object', 'minProperties', 'maxProperties'],
  ] as const) {
    if (!types.includes(type)) continue
    if (number(n[min], 0) < number(o[min], 0)) return false
    if (number(n[max], Number.POSITIVE_INFINITY) > number(o[max], Number.POSITIVE_INFINITY)) {
      return false
    }
  }
  if (types.includes('string')) {
    for (const key of ['pattern', 'format']) {
      if (o[key] !== undefined && n[key] !== o[key]) return false
    }
  }
  if (types.includes('array')) {
    if (o.uniqueItems === true && n.uniqueItems !== true) return false
    if (o.prefixItems !== undefined || Array.isArray(o.items)) {
      if (['prefixItems', 'items', 'additionalItems'].some((k) => !sameJson(n[k], o[k]))) {
        return false
      }
    } else if (o.items !== undefined && !next(n.items ?? true, o.items)) return false
  }
  if (OPAQUE.some((k) => o[k] !== undefined && !sameJson(n[k], o[k]))) return false
  if (types.includes('object')) {
    const required = new Set(Array.isArray(n.required) ? n.required : [])
    if (Array.isArray(o.required) && !o.required.every((r) => required.has(r))) return false
    const props = isObject(n.properties) ? n.properties : {}
    const oldProps = isObject(o.properties) ? o.properties : {}
    const rest = n.additionalProperties ?? true
    const oldRest = o.additionalProperties ?? true
    for (const name of new Set([...Object.keys(props), ...Object.keys(oldProps)])) {
      if (!next(own(props, name) ?? rest, own(oldProps, name) ?? oldRest)) return false
    }
    if (!next(rest, oldRest)) return false
  }
  for (const key of ['anyOf', 'oneOf']) {
    const branches = o[key]
    if (Array.isArray(branches) && !branches.some((b) => next(n, b))) return false
  }
  if (Array.isArray(o.allOf) && !o.allOf.every((part) => next(n, part))) return false
  return true
}

function sameDefinitions({ now, before }: Context): boolean {
  if (!isObject(now) || !isObject(before)) return true
  return ['$defs', 'definitions'].every((k) => sameJson(now[k], before[k]))
}

/** A schema that accepts exactly the shape of one literal value. */
function schemaOfValue(value: unknown): Json {
  const type = typeOfValue(value)
  if (typeof value === 'number') return { type, minimum: value, maximum: value }
  if (typeof value === 'string') {
    const { length } = [...value]
    return { type, minLength: length, maxLength: length }
  }
  return { type }
}

/** The old schema without its value list, or `false` when `value` was not on it. */
function withoutValueList(schema: Json, value: unknown): unknown {
  const { enum: list, const: only, ...rest } = schema
  if (Array.isArray(list) && !list.some((v) => sameJson(v, value))) return false
  if (Object.hasOwn(schema, 'const') && !sameJson(only, value)) return false
  if (Array.isArray(rest.anyOf) && Object.keys(rest).length === 1) {
    return { anyOf: rest.anyOf.map((b) => (isObject(b) ? withoutValueList(b, value) : b)) }
  }
  return rest
}

/** Short sentences on what a tool accepts now and did not before. Empty: nothing more. */
export function describeGrowth(now: unknown, before: unknown): string[] {
  if (acceptsNoMore(now, before)) return []
  const roots = { now: withoutAnnotations(now), before: withoutAnnotations(before) }
  const n = isObject(roots.now) ? roots.now : {}
  const o = isObject(roots.before) ? roots.before : {}
  const props = isObject(n.properties) ? n.properties : {}
  const oldProps = isObject(o.properties) ? o.properties : {}
  const lines: string[] = []
  for (const name of Object.keys(props)) {
    if (!Object.hasOwn(oldProps, name)) {
      if (!noMore(props[name], o.additionalProperties ?? true, roots, 0)) {
        lines.push(`accepts a new input ${JSON.stringify(name)}`)
      }
    } else if (!noMore(props[name], oldProps[name], roots, 0)) {
      lines.push(`accepts more in ${JSON.stringify(name)}`)
    }
  }
  const required = new Set(Array.isArray(n.required) ? n.required : [])
  for (const name of Array.isArray(o.required) ? o.required : []) {
    if (!required.has(name)) lines.push(`no longer requires ${JSON.stringify(name)}`)
  }
  if (!noMore(n.additionalProperties ?? true, o.additionalProperties ?? true, roots, 0)) {
    lines.push('accepts inputs it does not declare')
  }
  return lines.length > 0 ? lines : ['accepts input it did not accept before']
}
