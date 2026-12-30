import { appendFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { registerFixtures } from '@glyphp/conformance'
import { FileKeyRegistry } from '@glyphp/core'
import { defineGlyph, GlyphServer } from '@glyphp/server'
import { z } from 'zod'

function required(name: string): string {
  const value = process.env[name]
  if (!value) throw new Error(`${name} is required`)
  return value
}

const keyPair = {
  publicKey: required('GLYPH_PUBLIC_KEY'),
  privateKey: required('GLYPH_PRIVATE_KEY'),
}
const authToken = required('GLYPH_AUTH_TOKEN')
const auditLog = process.env.GLYPH_AUDIT_LOG ?? '/app/audit/receipts.jsonl'

// The registry that `glyph keys init` wrote and `glyph keys rotate` extends.
// Clients remember it, so never rebuild it at boot. It holds no secrets: deploy
// it with the server, and restart after rotating or revoking.
const keysFile =
  process.env.GLYPH_KEYS_FILE ?? fileURLToPath(new URL('./keys.json', import.meta.url))
const keyRegistry = new FileKeyRegistry(keysFile)
const published = await keyRegistry.registry().catch((err) => {
  throw new Error(`Cannot load ${keysFile} (create it with glyph keys init): ${err.message}`)
})
const active = published.keys.find((k) => k.fingerprint === published.active)
if (active?.publicKey !== keyPair.publicKey) {
  throw new Error(`The active key in ${keysFile} is not GLYPH_PUBLIC_KEY.`)
}

// Your real tool — replace the `defineGlyph` below with your tools.
const echo = defineGlyph({
  name: 'echo',
  intent: 'Echoes its input — replace with your real tools',
  cost: {
    latency: 'fast',
    sideEffects: false,
    reversible: true,
    riskTier: 'safe',
    requiresConfirmation: false,
  },
  input: z.object({ value: z.string() }),
  output: z.object({ value: z.string() }),
  provider: 'production-template',
  handler: async (input) => input,
})

const server = new GlyphServer({
  port: Number(process.env.PORT ?? 3100),
  keyPair,
  auth: { tokens: [authToken] },
  rateLimit: { windowMs: 60_000, max: 200 },
  callTimeoutMs: 30_000,
  keyRegistry,
  onCall: (receipt) => {
    // Append-only audit trail. In production, ship this to your SIEM as well.
    appendFile(auditLog, `${JSON.stringify(receipt)}\n`).catch((err) => {
      console.error('[glyph] audit append failed:', err)
    })
  },
})

server.register(echo)
// Register the standard conformance fixture glyphs so external auditors
// can run `glyph-conformance` against this URL and verify all 4 levels.
registerFixtures(server)

await server.start()
