import { sanitize } from '@glyphp/core'

/**
 * Cleans text a provider wrote for the model to read (a tool description, an
 * error message) with the same rules as tool output: invisible characters are
 * removed, visible text stays. Apply it when handing the text to a model, not
 * to the card, whose id and signature cover the original.
 */
export function sanitizeToolText(text: string): string {
  return sanitize(text).value as string
}

/** Schema keywords whose value is example or literal data, not annotations. */
const DATA_KEYWORDS = new Set(['const', 'default', 'enum', 'examples'])

/** Schema keywords whose value maps author-chosen names to schemas. */
const NAME_MAPS = new Set([
  'properties',
  'patternProperties',
  '$defs',
  'definitions',
  'dependentSchemas',
])

/**
 * Cleans the `title` and `description` annotations of a JSON Schema, at every
 * level, and leaves everything that affects validation untouched.
 */
export function sanitizeToolSchema<T>(schema: T): T {
  return cleanSchema(schema, false) as T
}

function cleanSchema(node: unknown, isNameMap: boolean): unknown {
  if (Array.isArray(node)) return node.map((item) => cleanSchema(item, false))
  if (node === null || typeof node !== 'object') return node
  // fromEntries defines own members, so a property named `__proto__` survives.
  return Object.fromEntries(
    Object.entries(node).map(([key, value]) => {
      if (isNameMap) return [key, cleanSchema(value, false)]
      if ((key === 'title' || key === 'description') && typeof value === 'string') {
        return [key, sanitizeToolText(value)]
      }
      if (DATA_KEYWORDS.has(key)) return [key, value]
      return [key, cleanSchema(value, NAME_MAPS.has(key))]
    }),
  )
}
