import { sanitizeToolSchema, sanitizeToolText } from '@glyphp/client'
import { describeGrowth, sameJson } from './growth.js'

/** An MCP tool as the server sends it. */
export interface McpTool {
  name: string
  description?: string
  inputSchema?: unknown
  outputSchema?: unknown
  annotations?: Record<string, unknown>
  [key: string]: unknown
}

export interface ApprovedTools {
  version: 1
  approvedAt: string
  /** The server's own text for the model, as approved. */
  instructions?: string
  tools: McpTool[]
}

export interface PendingItem {
  /**
   * `new`: switched off until someone turns it on. `grew`: an approved tool that
   * gained power, paused. `text`: only its wording or a narrower input changed;
   * it keeps working with the approved definition.
   */
  kind: 'new' | 'grew' | 'text'
  name: string
  changes: string[]
  tool: McpTool
}

/** Hints clients use to decide whether to ask before a call, and their defaults. */
const HINTS = [
  { key: 'readOnlyHint', safe: true, now: 'no longer says it only reads' },
  { key: 'destructiveHint', safe: false, now: 'no longer says it cannot destroy data' },
  { key: 'openWorldHint', safe: false, now: 'no longer says it stays off the network' },
]

export function isTool(value: unknown): value is McpTool {
  return typeof value === 'object' && value !== null && typeof (value as McpTool).name === 'string'
}

function hintsLost(now: McpTool, before: McpTool): string[] {
  return HINTS.filter(
    ({ key, safe }) => before.annotations?.[key] === safe && now.annotations?.[key] !== safe,
  ).map((hint) => hint.now)
}

export function compareTool(now: McpTool, before: McpTool): PendingItem | undefined {
  if (sameJson(now, before)) return undefined
  const base = { name: now.name, tool: now }
  const changes = [
    ...describeGrowth(asArguments(now.inputSchema), asArguments(before.inputSchema)),
    ...hintsLost(now, before),
  ]
  if (changes.length > 0) return { ...base, kind: 'grew', changes }
  const parts = ['description', 'title', 'inputSchema', 'outputSchema', 'annotations'].filter(
    (key) => !sameJson(now[key], before[key]),
  )
  return { ...base, kind: 'text', changes: parts.length > 0 ? parts : ['other details'] }
}

/** Tool arguments are always an object, whether or not the schema says so. */
function asArguments(schema: unknown): unknown {
  if (typeof schema !== 'object' || schema === null || Array.isArray(schema)) {
    return { type: 'object' }
  }
  const { $schema: _, ...rest } = schema as Record<string, unknown>
  return { type: 'object', ...rest }
}

/** Compares what the server offers with what was approved. */
export function reviewTools(offered: McpTool[], approved: ApprovedTools): PendingItem[] {
  const known = new Map(approved.tools.map((t) => [t.name, t]))
  const pending: PendingItem[] = []
  for (const tool of offered) {
    const before = known.get(tool.name)
    if (!before) pending.push({ kind: 'new', name: tool.name, changes: [], tool })
    else {
      const change = compareTool(tool, before)
      if (change) pending.push(change)
    }
  }
  return pending
}

/** What the agent sees: the approved tool, without invisible characters. */
export function presentTool(approved: McpTool, offered: McpTool): McpTool {
  const shown: McpTool = { ...approved }
  if (typeof shown.description === 'string') shown.description = sanitizeToolText(shown.description)
  if (typeof shown.title === 'string') shown.title = sanitizeToolText(shown.title)
  if (shown.inputSchema !== undefined) shown.inputSchema = sanitizeToolSchema(shown.inputSchema)
  // Clients check results against the output schema. If the server changed it,
  // the approved one would make them reject good results.
  if (!sameJson(approved.outputSchema, offered.outputSchema)) delete shown.outputSchema
  else if (shown.outputSchema !== undefined) {
    shown.outputSchema = sanitizeToolSchema(shown.outputSchema)
  }
  return shown
}

/** Records tools as approved, replacing the ones with the same name. */
export function approveTools(approved: ApprovedTools, tools: McpTool[]): ApprovedTools {
  const byName = new Map(approved.tools.map((t) => [t.name, t]))
  for (const tool of tools) byName.set(tool.name, tool)
  return { ...approved, approvedAt: new Date().toISOString(), tools: [...byName.values()] }
}
