import assert from 'node:assert/strict'
import test from 'node:test'
import { olderVersion } from '../src/commands.js'
import { parseRequest, withoutVersion } from '../src/request.js'

const parse = (line: string) => {
  const [command, ...args] = line.split(' ') as [string, ...string[]]
  return parseRequest({ command, args })
}

test('reads npx command lines', () => {
  assert.deepEqual(parse('npx -y @scope/server@1.2.3 --root /tmp'), {
    ecosystem: 'npm',
    name: '@scope/server',
    request: '@scope/server@1.2.3',
    args: ['--root', '/tmp'],
  })
  const other = parse('/opt/homebrew/bin/npx --yes --package=pkg@latest tool -y')
  assert.equal(other?.name, 'pkg')
  assert.equal(other?.bin, 'tool')
  assert.deepEqual(other?.args, ['-y'])
})

test('reads uvx command lines', () => {
  assert.equal(parse('uvx mcp-server-time@latest')?.request, 'mcp-server-time')
  assert.equal(parse('uvx mcp-server-time@1.2')?.request, 'mcp-server-time==1.2')
  assert.deepEqual(parse('uv tool run --from pkg[http]==2 --with extra --python 3.12 tool x'), {
    ecosystem: 'pypi',
    name: 'pkg',
    request: 'pkg[http]==2',
    bin: 'tool',
    extras: ['extra'],
    python: '3.12',
    args: ['x'],
  })
})

test('does not guess about anything else', () => {
  for (const line of [
    'node server.js',
    'docker run image',
    'npx',
    'npx -c something',
    'npx github:owner/repo',
    'npx https://example.com/x.tgz',
    'npx ./local',
    'npx --registry=https://example.com pkg',
    'uvx --from git+https://example.com/x tool',
    'uvx --index-url https://example.com pkg',
    'uvx --python /bin/evil pkg',
  ]) {
    assert.equal(parse(line), undefined, line)
  }
})

test('drops the version to look for a newer one, and compares versions', () => {
  assert.equal(withoutVersion('npm', '@scope/server@1.2.3'), '@scope/server')
  assert.equal(withoutVersion('pypi', 'pkg[http]==2'), 'pkg[http]')
  assert.equal(olderVersion('1.9.0', '1.10.0'), true)
  assert.equal(olderVersion('1.10.0', '1.10.0'), false)
  assert.equal(olderVersion('2.0', '1.10.0'), false)
})
