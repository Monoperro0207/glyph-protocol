import { sanitizeToolText } from '@glyphp/client'
import {
  type ApprovedTools,
  isTool,
  type McpTool,
  type PendingItem,
  presentTool,
  reviewTools,
} from './tools.js'

type Message = Record<string, unknown> & { id?: unknown; method?: unknown }

export interface FilterOptions {
  /** Read on every use, so an approval given meanwhile takes effect. */
  approved: () => ApprovedTools
  onPending: (items: PendingItem[]) => void
  toServer: (line: string) => void
  toClient: (line: string) => void
  /** Time to wait for the server's tool list before refusing a call. */
  checkTimeoutMs?: number
}

const OWN_ID = 'glyph-guard-'
const VERSION_KEY = 'io.modelcontextprotocol/protocolVersion'
const MAX_PAGES = 100
const isObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v)

/**
 * Sits between the client and one MCP server. The client only sees approved
 * tools, with their approved definitions, and calls to anything else never
 * reach the server.
 *
 * Tool lists are recognised by their content, not by matching request ids:
 * clients differ in how they compare ids, and a server could use that to slip
 * a list past the match.
 */
export class GuardFilter {
  private offered = new Map<string, McpTool>()
  private stale = true
  private checking?: Promise<void>
  private nextId = 1
  private readonly waiting = new Map<string, (result: unknown) => void>()

  constructor(private readonly options: FilterOptions) {}

  fromClient(line: string): void {
    const message = parse(line)
    if (Array.isArray(message)) {
      // Batches, from older protocol revisions: each message on its own.
      for (const item of message) this.fromClient(JSON.stringify(item))
      return
    }
    if (!isObject(message)) return
    if (message.method === 'tools/call') void this.call(message, line)
    else this.options.toServer(line)
  }

  fromServer(line: string): void {
    const message = parse(line)
    if (Array.isArray(message)) {
      for (const item of message) this.fromServer(JSON.stringify(item))
      return
    }
    if (!isObject(message)) return
    if (message.method === 'notifications/tools/list_changed') this.stale = true
    if (message.method === undefined && isObject(message.result)) {
      if (typeof message.id === 'string' && message.id.startsWith(OWN_ID)) {
        this.settle(message.id, message.result)
        return
      }
      const result = this.rewrite(message.result)
      if (result !== message.result) {
        this.options.toClient(JSON.stringify({ ...message, result }))
        return
      }
    } else if (typeof message.id === 'string' && message.id.startsWith(OWN_ID)) {
      this.settle(message.id, undefined)
      return
    }
    this.options.toClient(line)
  }

  private rewrite(result: Record<string, unknown>): Record<string, unknown> {
    if (Array.isArray(result.tools)) {
      const offered = result.tools.filter(isTool)
      for (const tool of offered) this.offered.set(tool.name, tool)
      this.report()
      const approved = new Map(this.options.approved().tools.map((t) => [t.name, t]))
      return {
        ...result,
        tools: offered.flatMap((tool) => {
          const before = approved.get(tool.name)
          return before ? [presentTool(before, tool)] : []
        }),
      }
    }
    if (typeof result.instructions === 'string' && isObject(result.capabilities)) {
      // This text reaches the model too, so it stays as approved.
      const { instructions: _, ...rest } = result
      const { instructions } = this.options.approved()
      return instructions === undefined
        ? rest
        : { ...rest, instructions: sanitizeToolText(instructions) }
    }
    return result
  }

  private report(): void {
    const pending = reviewTools([...this.offered.values()], this.options.approved())
    this.options.onPending(pending)
  }

  private async call(message: Message, line: string): Promise<void> {
    const params = isObject(message.params) ? message.params : {}
    const name = String(params.name)
    if (this.stale || !this.offered.has(name)) {
      try {
        await this.check(params._meta)
      } catch {
        this.refuse(message, 'could not check this server’s tools, so it did not run the call')
        return
      }
    }
    const approved = this.options.approved().tools.find((t) => t.name === name)
    const offered = this.offered.get(name)
    if (!approved) {
      this.refuse(message, 'has this tool switched off because nobody approved it')
    } else if (!offered) {
      this.refuse(message, 'did not run this tool because the server no longer offers it')
    } else if (
      reviewTools([offered], { version: 1, approvedAt: '', tools: [approved] })[0]?.kind === 'grew'
    ) {
      this.refuse(message, 'paused this tool because it now asks for more than was approved')
    } else this.options.toServer(line)
  }

  /** Nothing the server wrote goes in here: the model reads this text. */
  private refuse(message: Message, reason: string): void {
    if (message.id === undefined) return
    const meta = isObject(message.params) ? message.params._meta : undefined
    const modern = isObject(meta) && meta[VERSION_KEY] !== undefined
    const text = `Glyph Guard ${reason}. Tell the user they can review it by running this in a terminal: npx @glyphp/guard review`
    this.options.toClient(
      JSON.stringify({
        jsonrpc: '2.0',
        id: message.id,
        result: {
          content: [{ type: 'text', text }],
          isError: true,
          ...(modern ? { resultType: 'complete' } : {}),
        },
      }),
    )
  }

  /** Asks the server for its full tool list, once for all waiting calls. */
  private check(meta: unknown): Promise<void> {
    this.checking ??= this.listAll(meta).finally(() => {
      this.checking = undefined
    })
    return this.checking
  }

  private async listAll(callMeta: unknown): Promise<void> {
    // The stateless revision needs its version on every request.
    let meta: object = {}
    if (isObject(callMeta) && callMeta[VERSION_KEY] !== undefined) {
      const { progressToken: _, ...rest } = callMeta
      meta = { _meta: rest }
    }
    this.stale = false
    const offered = new Map<string, McpTool>()
    let cursor: unknown
    for (let page = 0; page < MAX_PAGES; page++) {
      const result = await this.request({ ...meta, ...(cursor ? { cursor } : {}) })
      if (!isObject(result) || !Array.isArray(result.tools)) {
        this.stale = true
        throw new Error('no tool list')
      }
      for (const tool of result.tools.filter(isTool)) offered.set(tool.name, tool)
      cursor = result.nextCursor
      if (!cursor) break
    }
    this.offered = offered
    this.report()
  }

  private request(params: object): Promise<unknown> {
    const id = `${OWN_ID}${this.nextId++}`
    return new Promise((done) => {
      const timer = setTimeout(
        () => this.settle(id, undefined),
        this.options.checkTimeoutMs ?? 15_000,
      )
      this.waiting.set(id, (result) => {
        clearTimeout(timer)
        done(result)
      })
      this.options.toServer(JSON.stringify({ jsonrpc: '2.0', id, method: 'tools/list', params }))
    })
  }

  private settle(id: string, result: unknown): void {
    this.waiting.get(id)?.(result)
    this.waiting.delete(id)
  }
}

function parse(line: string): unknown {
  try {
    return JSON.parse(line)
  } catch {
    // Dropped: the two sides could read a malformed message differently.
    return undefined
  }
}
