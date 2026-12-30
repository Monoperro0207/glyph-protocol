/** Boots the server `glyph init` scaffolds and checks the key registry it publishes. */
import assert from 'node:assert/strict'
import { type ChildProcess, spawn } from 'node:child_process'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { createServer } from 'node:net'
import { dirname, join } from 'node:path'
import { after, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { generateKeyPair, verifyKeyRegistryUpdate } from '@glyphp/core'
import type { KeyRegistry } from '@glyphp/types'
import { runInit } from '../src/commands/init.js'
import { runKeysInit, runKeysRevoke, runKeysRotate } from '../src/commands/keys.js'

// Inside the package, so the generated project resolves the workspace packages.
const here = dirname(fileURLToPath(import.meta.url))
let dir: string
let port: number

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const probe = createServer()
    probe.once('error', reject)
    probe.listen(0, '127.0.0.1', () => {
      const { port: free } = probe.address() as { port: number }
      probe.close(() => resolve(free))
    })
  })
}

before(async () => {
  dir = await mkdtemp(join(here, '.tmp-init-'))
  port = await freePort()
  await runInit(dir, { profile: 'production-server' })
  const source = await readFile(join(dir, 'server.ts'), 'utf8')
  await writeFile(join(dir, 'server.ts'), source.replace('port: 3100', `port: ${port}`))
})

after(() => rm(dir, { recursive: true, force: true }))

interface Keys {
  publicKey: string
  privateKey: string
}

/** Starts the server; resolves with the registry it publishes, or rejects with its output. */
async function publishedRegistry(keys: Keys): Promise<KeyRegistry> {
  const child: ChildProcess = spawn(
    process.execPath,
    ['--import', import.meta.resolve('tsx'), 'server.ts'],
    {
      cwd: dir,
      env: {
        ...process.env,
        GLYPH_PUBLIC_KEY: keys.publicKey,
        GLYPH_PRIVATE_KEY: keys.privateKey,
        GLYPH_AUTH_TOKEN: 'test-token',
      },
    },
  )
  let output = ''
  const collect = (chunk: Buffer) => (output += chunk.toString())
  child.stdout!.on('data', collect)
  child.stderr!.on('data', collect)
  const exited = new Promise((resolve) => child.once('exit', resolve))
  try {
    for (let attempt = 0; attempt < 1200; attempt++) {
      if (child.exitCode !== null) throw new Error(output)
      try {
        const res = await fetch(`http://127.0.0.1:${port}/keys`, {
          headers: { authorization: 'Bearer test-token' },
        })
        if (res.ok) return (await res.json()) as KeyRegistry
      } catch {
        // not listening yet
      }
      await new Promise((resolve) => setTimeout(resolve, 100))
    }
    throw new Error(`no registry: ${output}`)
  } finally {
    child.kill()
    await exited
  }
}

/** Runs a `keys` command and returns the private key it generated. */
const newKeys = async (run: Promise<{ ok: boolean; report: string }>): Promise<Keys> => {
  const { report } = await run
  return {
    publicKey: /publicKey:\s+([0-9a-f]{64})/i.exec(report)![1]!,
    privateKey: /privateKey:\s+([0-9a-f]{64})/i.exec(report)![1]!,
  }
}

test('the production server publishes the keys.json the next steps create', async () => {
  const file = join(dir, 'keys.json')
  const stored = async () => JSON.parse(await readFile(file, 'utf8')) as KeyRegistry

  await assert.rejects(publishedRegistry(generateKeyPair()), /keys\.json.*glyph keys init/)

  const first = await newKeys(runKeysInit({ file }))
  const before = await publishedRegistry(first)
  assert.deepEqual(before, await stored())

  await assert.rejects(publishedRegistry(generateKeyPair()), /not GLYPH_PUBLIC_KEY/)

  const second = await newKeys(runKeysRotate({ file, previousPrivateKey: first.privateKey }))
  await runKeysRevoke(before.active, { file, activePrivateKey: second.privateKey })
  const after = await publishedRegistry(second)
  assert.deepEqual(after, await stored())
  // What a client that remembered the first registry requires of the next one.
  assert.ok(verifyKeyRegistryUpdate(before, after))
  assert.ok(after.keys.find((k) => k.fingerprint === before.active)?.revokedAt)

  const onDisk = await readFile(file, 'utf8')
  for (const keys of [first, second]) assert.ok(!onDisk.includes(keys.privateKey))
})
