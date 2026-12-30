/**
 * The server must publish the registry kept on disk, the one `glyph keys rotate`
 * extends: clients refuse a registry that does not continue the one they know.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, before, describe, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { buildKeyEntry, buildKeyRegistry, generateKeyPair } from '@glyphp/core'

const EXAMPLE = fileURLToPath(new URL('..', import.meta.url))
const TOKEN = 'example-11-test-token'

const first = generateKeyPair()
const second = generateKeyPair()
const genesis = buildKeyEntry(first.publicKey, '2026-01-01T00:00:00Z')
/** As `glyph keys rotate` leaves it: the first key retired, the second active. */
const rotated = buildKeyRegistry({
  serverId: 'example-11.test',
  entries: [
    { ...genesis, validUntil: '2030-01-01T00:00:00Z' },
    buildKeyEntry(second.publicKey, '2026-02-01T00:00:00Z', {
      fingerprint: genesis.fingerprint,
      privateKey: first.privateKey,
    }),
  ],
  activePrivateKey: second.privateKey,
})

let dir: string
before(async () => {
  dir = await mkdtemp(join(tmpdir(), 'glyph-example-11-'))
  await writeFile(join(dir, 'keys.json'), JSON.stringify(rotated))
})
after(() => rm(dir, { recursive: true, force: true }))

async function freePort(): Promise<number> {
  const probe = createServer().listen(0, '127.0.0.1')
  await new Promise((resolve) => probe.once('listening', resolve))
  const { port } = probe.address() as { port: number }
  await new Promise((resolve) => probe.close(resolve))
  return port
}

/** Starts server.ts; resolves once it answers /health or has exited. */
async function start(keys: typeof first, keysFile = join(dir, 'keys.json')) {
  const port = await freePort()
  const child = spawn(process.execPath, ['--import', 'tsx', 'server.ts'], {
    cwd: EXAMPLE,
    env: {
      ...process.env,
      PORT: String(port),
      GLYPH_PUBLIC_KEY: keys.publicKey,
      GLYPH_PRIVATE_KEY: keys.privateKey,
      GLYPH_AUTH_TOKEN: TOKEN,
      GLYPH_KEYS_FILE: keysFile,
      GLYPH_AUDIT_LOG: join(dir, 'receipts.jsonl'),
    },
  })
  let stderr = ''
  child.stderr.on('data', (chunk) => {
    stderr += chunk
  })
  const url = `http://127.0.0.1:${port}`
  const deadline = Date.now() + 20_000
  while (child.exitCode === null && Date.now() < deadline) {
    if (await fetch(`${url}/health`).catch(() => undefined)) break
    await new Promise((resolve) => setTimeout(resolve, 100))
  }
  return { child, url, exitCode: () => child.exitCode, stderr: () => stderr }
}

describe('example 11 server', () => {
  test('publishes the persisted registry as it is', async () => {
    const server = await start(second)
    try {
      const res = await fetch(`${server.url}/keys`, {
        headers: { authorization: `Bearer ${TOKEN}` },
      })
      assert.equal(res.status, 200, server.stderr())
      assert.deepEqual(await res.json(), JSON.parse(JSON.stringify(rotated)))
    } finally {
      server.child.kill()
    }
  })

  test('refuses to start without keys.json', async () => {
    const server = await start(second, join(dir, 'missing.json'))
    server.child.kill()

    assert.notEqual(server.exitCode(), 0)
    assert.notEqual(server.exitCode(), null, 'the server kept running')
    assert.match(server.stderr(), /Cannot load .*missing\.json/)
  })

  test('refuses to start when the active key is not GLYPH_PUBLIC_KEY', async () => {
    const server = await start(first)
    server.child.kill()

    assert.notEqual(server.exitCode(), null, 'the server kept running')
    assert.match(server.stderr(), /active key .* is not GLYPH_PUBLIC_KEY/)
  })
})
