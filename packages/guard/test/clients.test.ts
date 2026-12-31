import assert from 'node:assert/strict'
import { readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import test from 'node:test'
import { currentCommand, replaceCommand } from '../src/clients.js'
import { temporary } from './helpers.js'

const guard = { command: 'node', args: ['/g/guard.mjs', 'run', 'x-1', '--'] }

function file(name: string, content: string): string {
  const path = join(temporary('config'), name)
  writeFileSync(path, content)
  return path
}

test('a TOML edit keeps comments, other tables and values over several lines', () => {
  const path = file(
    'config.toml',
    `model = "x" # keep

[mcp_servers."my server"] # mine
# about it
args = [
  "-y", # yes
  "pkg]", 
]
command = "npx"
timeout = 5

[mcp_servers."my server".env]
command = "not this one"
`,
  )
  const from = { command: 'npx', args: ['-y', 'pkg]'] }
  assert.equal(replaceCommand(path, ['mcp_servers', 'my server'], from, guard), true)
  assert.equal(
    readFileSync(path, 'utf8'),
    `model = "x" # keep

[mcp_servers."my server"] # mine
command = "node"
args = ["/g/guard.mjs","run","x-1","--"]
# about it
timeout = 5

[mcp_servers."my server".env]
command = "not this one"
`,
  )
  assert.deepEqual(currentCommand(path, ['mcp_servers', 'my server']), guard)
})

test('a TOML layout it cannot edit is refused and left alone', () => {
  const content = '[mcp_servers]\nx = { command = "npx", args = ["pkg"] }\n'
  const path = file('config.toml', content)
  assert.throws(
    () => replaceCommand(path, ['mcp_servers', 'x'], { command: 'npx', args: ['pkg'] }, guard),
    /cannot edit safely/,
  )
  assert.equal(readFileSync(path, 'utf8'), content)
})

test('an entry that no longer says what was expected is left alone', () => {
  const content = '{"mcpServers":{"x":{"command":"npx","args":["other"]}}}'
  const path = file('mcp.json', content)
  const from = { command: 'npx', args: ['pkg'] }
  assert.equal(replaceCommand(path, ['mcpServers', 'x'], from, guard), false)
  assert.equal(replaceCommand(path, ['mcpServers', 'gone'], from, guard), false)
  assert.equal(readFileSync(path, 'utf8'), content)
})
