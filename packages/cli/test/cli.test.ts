import assert from 'node:assert/strict'
import { mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { defineGlyph, GlyphServer } from '@glyphp/server'
import type { GlyphCard, HandshakeResponse } from '@glyphp/types'
import { z } from 'zod'
import { runDiffCard } from '../src/commands/diff.js'
import { runInit } from '../src/commands/init.js'
import { formatCard, formatOverview } from '../src/commands/inspect.js'
import { runVerify } from '../src/commands/verify.js'

// A real, server-signed card to verify against.
const server = new GlyphServer()
server.register(
  defineGlyph({
    name: 'greet',
    intent: 'Greets someone',
    cost: {
      latency: 'fast',
      sideEffects: false,
      reversible: true,
      riskTier: 'safe',
      requiresConfirmation: false,
    },
    input: z.object({ name: z.string() }),
    output: z.object({ greeting: z.string() }),
    provider: 'test',
    handler: async () => ({ greeting: 'hi' }),
  }),
)

async function fetchCard(): Promise<GlyphCard> {
  const res = await server.fetch(new Request('http://glyph/glyphs/greet?depth=rich'))
  return (await res.json()) as GlyphCard
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'glyph-cli-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

test('verify accepts a valid signed card from a file', async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, 'card.json')
    await writeFile(file, JSON.stringify(await fetchCard()))
    const result = await runVerify(file)
    assert.equal(result.ok, true, result.report)
  })
})

test('verify rejects a tampered card', async () => {
  await withTempDir(async (dir) => {
    const card = await fetchCard()
    card.intent = 'something else entirely'
    const file = join(dir, 'card.json')
    await writeFile(file, JSON.stringify(card))
    const result = await runVerify(file)
    assert.equal(result.ok, false)
  })
})

test('diff-card reports identical cards as a pass', async () => {
  await withTempDir(async (dir) => {
    const file = join(dir, 'card.json')
    await writeFile(file, JSON.stringify(await fetchCard()))
    const result = await runDiffCard(file, file)
    assert.equal(result.ok, true, result.report)
    assert.match(result.report, /identical/)
  })
})

test('diff-card flags a breaking change and fails', async () => {
  await withTempDir(async (dir) => {
    const oldCard = await fetchCard()
    const newCard = await fetchCard()
    newCard.cost = { ...newCard.cost, riskTier: 'danger' }
    const oldFile = join(dir, 'old.json')
    const newFile = join(dir, 'new.json')
    await writeFile(oldFile, JSON.stringify(oldCard))
    await writeFile(newFile, JSON.stringify(newCard))
    const result = await runDiffCard(oldFile, newFile)
    assert.equal(result.ok, false)
    assert.match(result.report, /cost\.riskTier/)
    assert.match(result.report, /BREAKING/)
  })
})

test('init scaffolds a project and refuses to overwrite', async () => {
  await withTempDir(async (dir) => {
    const target = join(dir, 'proj')
    await runInit(target)
    const files = await readdir(target)
    assert.ok(files.includes('package.json'))
    assert.ok(files.includes('server.ts'))
    assert.ok(files.includes('tsconfig.json'))
    await assert.rejects(() => runInit(target), /already contains a project/)
  })
})

test('init production-server profile includes strictProduction in scaffold', async () => {
  await withTempDir(async (dir) => {
    const target = join(dir, 'prod')
    await runInit(target, { profile: 'production-server' })
    const { readFile } = await import('node:fs/promises')
    const server = await readFile(join(target, 'server.ts'), 'utf8')
    assert.match(server, /strictProduction:\s*true/)
    assert.match(server, /keyPair/)
    assert.match(server, /auth/)
    assert.match(server, /rateLimit/)
  })
})

test('init keeps env and key files out of git and keeps the key off the screen', async () => {
  await withTempDir(async (dir) => {
    for (const profile of ['production-server', 'mcp-bridge'] as const) {
      const target = join(dir, profile)
      const steps = await runInit(target, { profile })
      assert.match(steps, /glyph keys init .*--private-key-out glyph\.key/)
      const ignored = await readFile(join(target, '.gitignore'), 'utf8')
      assert.match(ignored, /^\.env$/m)
      assert.match(ignored, /^\*\.key$/m)
    }
  })
})

test('init mcp-bridge profile scaffolds an MCP-aware server', async () => {
  await withTempDir(async (dir) => {
    const target = join(dir, 'mcp')
    await runInit(target, { profile: 'mcp-bridge' })
    const files = await readdir(target)
    assert.ok(files.includes('server.ts'))
    assert.ok(files.includes('package.json'))
    const { readFile } = await import('node:fs/promises')
    const server = await readFile(join(target, 'server.ts'), 'utf8')
    assert.match(server, /adapter-mcp/)
    assert.match(server, /checkToolLock/)
  })
})

test('init openapi-wrapper profile scaffolds an OpenAPI-aware server', async () => {
  await withTempDir(async (dir) => {
    const target = join(dir, 'oas')
    await runInit(target, { profile: 'openapi-wrapper' })
    const { readFile } = await import('node:fs/promises')
    const server = await readFile(join(target, 'server.ts'), 'utf8')
    assert.match(server, /adapter-openapi/)
    assert.match(server, /glyphsFromOpenApi/)
  })
})

test('init python-client profile scaffolds a Python project', async () => {
  await withTempDir(async (dir) => {
    const target = join(dir, 'py')
    await runInit(target, { profile: 'python-client' })
    const files = await readdir(target)
    assert.ok(files.includes('agent.py'))
    assert.ok(files.includes('requirements.txt'))
    // No TypeScript config for a Python project.
    assert.ok(!files.includes('tsconfig.json'))
    const { readFile } = await import('node:fs/promises')
    const reqs = await readFile(join(target, 'requirements.txt'), 'utf8')
    assert.match(reqs, /glyph-protocol/)
  })
})

test('init agent-ts profile scaffolds a TypeScript consumer (rename of consumer-agent)', async () => {
  await withTempDir(async (dir) => {
    const target = join(dir, 'agent')
    await runInit(target, { profile: 'agent-ts' })
    const files = await readdir(target)
    assert.ok(files.includes('agent.ts'))
  })
})

test('init keeps consumer-agent working as a legacy alias', async () => {
  await withTempDir(async (dir) => {
    const target = join(dir, 'legacy')
    await runInit(target, { profile: 'consumer-agent' })
    const files = await readdir(target)
    assert.ok(files.includes('agent.ts'))
  })
})

test('formatOverview renders the lexicon', () => {
  const handshake: HandshakeResponse = {
    protocolVersion: '0.1',
    sessionId: 's1',
    cardDepth: 'standard',
    serverVersion: '0.1.0',
    lexicon: [
      {
        id: 'a',
        name: 'send-email',
        intent: 'Sends an email',
        tags: ['email'],
        riskTier: 'caution',
      },
    ],
  }
  const out = formatOverview('http://glyph', handshake)
  assert.match(out, /protocol 0\.1/)
  assert.match(out, /\[caution\] send-email/)
})

test('formatCard reports the signature status', async () => {
  const out = formatCard(await fetchCard())
  assert.match(out, /signature:\s+OK/)
})

test('every scaffold imports only names its packages export', async () => {
  // A scaffold is code inside a string: nothing type-checks it, and two of them
  // once shipped importing functions that never existed.
  const modules: Record<string, Record<string, unknown>> = {
    '@glyphp/adapter-mcp': await import('../../adapters/mcp/src/index.js'),
    '@glyphp/adapter-openapi': await import('../../adapters/openapi/src/index.js'),
    '@glyphp/client': await import('@glyphp/client'),
    '@glyphp/core': await import('@glyphp/core'),
    '@glyphp/server': await import('@glyphp/server'),
  }
  const profiles = [
    'local-dev',
    'production-server',
    'agent-ts',
    'mcp-bridge',
    'openapi-wrapper',
  ] as const
  await withTempDir(async (dir) => {
    for (const profile of profiles) {
      const target = join(dir, profile)
      await runInit(target, { profile })
      const entry = profile === 'agent-ts' ? 'agent.ts' : 'server.ts'
      const source = await readFile(join(target, entry), 'utf8')
      const pkg = JSON.parse(await readFile(join(target, 'package.json'), 'utf8'))
      const imports = [...source.matchAll(/import \{([^}]+)\} from '([^']+)'/g)]
      assert.ok(imports.length > 0, profile)
      for (const [, names, from] of imports) {
        if (from!.startsWith('node:')) continue
        const packageName = from!.startsWith('@')
          ? from!.split('/').slice(0, 2).join('/')
          : from!.split('/')[0]!
        assert.ok(pkg.dependencies[packageName], `${profile} does not depend on ${packageName}`)
        const module = modules[from!]
        if (!module) continue
        for (const name of names!
          .split(',')
          .map((n) => n.trim())
          .filter(Boolean)) {
          assert.ok(name in module, `${profile}: ${from} does not export ${name}`)
        }
      }
    }
  })
})
