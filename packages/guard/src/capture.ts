import { spawn } from 'node:child_process'
import { readLines } from './lines.js'
import { isTool, type McpTool } from './tools.js'

export interface Launch {
  command: string
  args: string[]
  env: Record<string, string>
  cwd?: string
}

export interface Offered {
  instructions?: string
  tools: McpTool[]
}

const LEGACY_VERSION = '2025-11-25'
const MODERN_VERSION = '2026-07-28'
const TIMEOUT_MS = 60_000
const MAX_PAGES = 100

const CLIENT = { name: 'glyph-guard', version: '1' }
const MODERN_META = {
  'io.modelcontextprotocol/protocolVersion': MODERN_VERSION,
  'io.modelcontextprotocol/clientInfo': CLIENT,
  'io.modelcontextprotocol/clientCapabilities': {},
}

/**
 * The variables a program needs to start, without the rest of the shell, which
 * may hold secrets unrelated to this server.
 */
export function basicEnvironment(): Record<string, string> {
  const names = [
    'HOME',
    'LANG',
    'LOGNAME',
    'PATH',
    'SHELL',
    'TERM',
    'TMPDIR',
    'USER',
    // Needed to reach the network behind a proxy.
    'HTTP_PROXY',
    'HTTPS_PROXY',
    'NO_PROXY',
    'http_proxy',
    'https_proxy',
    'no_proxy',
    'NODE_EXTRA_CA_CERTS',
    'SSL_CERT_FILE',
    // Without these, npx and uvx could fetch from another registry than usual.
    'npm_config_registry',
    'npm_config_cache',
    'UV_DEFAULT_INDEX',
    'UV_INDEX_URL',
    'UV_CACHE_DIR',
  ]
  return Object.fromEntries(
    names.flatMap((n) => (process.env[n] === undefined ? [] : [[n, process.env[n] as string]])),
  )
}

/** Starts a server, reads its tools and stops it. */
export async function readOfferedTools(launch: Launch): Promise<Offered> {
  const child = spawn(launch.command, launch.args, {
    env: launch.env,
    ...(launch.cwd === undefined ? {} : { cwd: launch.cwd }),
    stdio: ['pipe', 'pipe', 'pipe'],
  })
  let errors = ''
  child.stderr.setEncoding('utf8').on('data', (text: string) => {
    errors = (errors + text).slice(-2000)
  })
  child.stdin.on('error', () => {})
  const waiting = new Map<number, { done: (m: Message) => void; fail: (e: Error) => void }>()
  let failure: Error | undefined
  const failAll = (error: Error) => {
    failure ??= error
    for (const { fail } of waiting.values()) fail(failure)
  }
  child.on('error', (err) => failAll(new Error(`could not start: ${err.message}`)))
  child.on('exit', () => {
    const last = errors.trim().split('\n').pop()
    failAll(new Error(`it stopped while starting${last ? `: ${last.slice(0, 200)}` : ''}`))
  })
  const timer = setTimeout(() => failAll(new Error('it did not answer in time')), TIMEOUT_MS)
  readLines(child.stdout, (line) => {
    let message: Message
    try {
      message = JSON.parse(line) as Message
    } catch {
      return
    }
    if (message?.method === undefined && typeof message?.id === 'number') {
      waiting.get(message.id)?.done(message)
    }
  })

  let nextId = 1
  const send = (message: object) =>
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', ...message })}\n`)
  const request = (method: string, params: object) =>
    new Promise<Message>((done, fail) => {
      if (failure) return fail(failure)
      const id = nextId++
      waiting.set(id, { done, fail })
      send({ id, method, params })
    })

  try {
    let intro = await request('initialize', {
      protocolVersion: LEGACY_VERSION,
      capabilities: {},
      clientInfo: CLIENT,
    })
    let common = {}
    if (intro.error) {
      // Servers that only speak the stateless revision have no `initialize`.
      common = { _meta: MODERN_META }
      intro = await request('server/discover', common)
      if (intro.error) throw new Error('it did not accept the connection')
    } else send({ method: 'notifications/initialized' })

    const tools: McpTool[] = []
    let cursor: unknown
    for (let page = 0; page < MAX_PAGES; page++) {
      const answer = await request('tools/list', {
        ...common,
        ...(cursor === undefined ? {} : { cursor }),
      })
      if (answer.error) throw new Error('it did not list its tools')
      if (Array.isArray(answer.result?.tools)) tools.push(...answer.result.tools.filter(isTool))
      cursor = answer.result?.nextCursor
      if (cursor === undefined || cursor === null) break
    }
    const instructions = intro.result?.instructions
    return { ...(typeof instructions === 'string' ? { instructions } : {}), tools }
  } finally {
    clearTimeout(timer)
    child.removeAllListeners('exit')
    child.stdin.end()
    if (child.exitCode === null && child.signalCode === null) {
      const kill = setTimeout(() => child.kill('SIGKILL'), 2000)
      child.on('exit', () => clearTimeout(kill))
      child.kill()
    }
  }
}

interface Message {
  id?: unknown
  method?: string
  result?: { tools?: unknown[]; nextCursor?: unknown; instructions?: unknown }
  error?: unknown
}
