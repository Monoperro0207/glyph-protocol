import type { Readable } from 'node:stream'

/** Longest message accepted: a peer that never ends its line cannot fill the memory. */
const MAX_LINE = 64 * 1024 * 1024

/** Calls `onLine` for each newline-terminated message. MCP over stdio is one JSON per line. */
export function readLines(stream: Readable, onLine: (line: string) => void): void {
  let pending: string[] = []
  let size = 0
  stream.setEncoding('utf8')
  stream.on('data', (chunk: string) => {
    let start = 0
    for (let end = chunk.indexOf('\n'); end >= 0; end = chunk.indexOf('\n', start)) {
      const line = pending.join('') + chunk.slice(start, end)
      pending = []
      size = 0
      start = end + 1
      if (line.trim() !== '') onLine(line)
    }
    if (start < chunk.length) {
      pending.push(chunk.slice(start))
      size += chunk.length - start
      if (size > MAX_LINE) stream.destroy(new Error('message too long'))
    }
  })
}
