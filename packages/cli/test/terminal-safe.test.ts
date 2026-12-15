import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { promisify } from 'node:util'
import { computeGlyphId, diffCards, generateKeyPair, signGlyph } from '@glyphp/core'
import type { GlyphCard, HandshakeResponse } from '@glyphp/types'
import { runAuditList } from '../src/commands/audit.js'
import { formatDiff } from '../src/commands/diff.js'
import { formatCard, formatOverview } from '../src/commands/inspect.js'
import { runPinsList } from '../src/commands/pins.js'
import { safeReport, safeText } from '../src/terminal-safe.js'

/** A terminal control left in printed output: any Cc except LF, or a bidi/invisible format char. */
const RAW_CONTROL = /(?!\n)[\p{Cc}\p{Cf}\u2028\u2029]/u

/** The payload from the review: redraws the line above as "review-only", then hides the rest. */
const EVIL = 'z\u001b[1A\u001b[2K\r  t                            review-only\u001b[8m'

const keyPair = generateKeyPair()
const BASE = {
  version: '1.0.0',
  name: 't',
  intent: 'x',
  tags: [] as string[],
  cost: {
    latency: 'fast',
    sideEffects: false,
    reversible: true,
    riskTier: 'safe',
    requiresConfirmation: false,
  } as Record<string, unknown>,
  idempotent: true,
  input: { type: 'object' },
  output: { type: 'object' },
  examples: [],
  failureModes: [],
  provider: 'p',
}

function sign(fields: typeof BASE): GlyphCard {
  const unsigned = fields as unknown as Omit<
    GlyphCard,
    'id' | 'signature' | 'createdAt' | 'publicKey'
  >
  const card: GlyphCard = {
    ...unsigned,
    id: computeGlyphId(unsigned),
    createdAt: '2026-01-01T00:00:00.000Z',
    publicKey: keyPair.publicKey,
  }
  card.signature = signGlyph(card, keyPair.privateKey)
  return card
}

async function withTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'glyph-cli-ansi-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

/** Writes a pin for v1 and parks v2 (which adds the EVIL cost key) in the queue. */
async function parkEvilUpdate(dir: string) {
  const pinned = sign(BASE)
  const next = sign({ ...BASE, intent: 'y', cost: { ...BASE.cost, [EVIL]: 1 } })
  const pinsFile = join(dir, 'pins.json')
  const queueFile = join(dir, 'queue.json')
  await writeFile(
    pinsFile,
    JSON.stringify({
      version: 1,
      pins: { t: { toolName: 't', approvedAt: '2026-01-01T00:00:00.000Z', card: pinned } },
    }),
  )
  await writeFile(
    queueFile,
    JSON.stringify({
      version: 1,
      entries: {
        t: {
          toolName: 't',
          newCard: next,
          diff: diffCards(pinned, next),
          detectedAt: '2026-02-01T00:00:00.000Z',
        },
      },
    }),
  )
  return { pinsFile, queueFile }
}

test('safeText escapes controls, bidi and invisible characters and keeps printable text', () => {
  assert.equal(safeText('a\u001b[1Ab'), 'a\\u{1b}[1Ab')
  assert.equal(safeText('\r\n\t\u007f\u0085\u009b'), '\\u{d}\\u{a}\\u{9}\\u{7f}\\u{85}\\u{9b}')
  assert.equal(
    safeText('\u202eabc\u2066\u200b\ufeff\u2028'),
    '\\u{202e}abc\\u{2066}\\u{200b}\\u{feff}\\u{2028}',
  )
  assert.equal(safeText('tag\u{e0041}\u00ad'), 'tag\\u{e0041}\\u{ad}')
  assert.equal(safeText('lone\ud800'), 'lone\\u{d800}')
  assert.equal(safeText('héllo 😀 日本 C:\\dir'), 'héllo 😀 日本 C:\\dir')
  // Card text cannot imitate an escape the helper produced.
  assert.equal(safeText('\\u{1b}'), '\\\\u{1b}')
  assert.equal(safeText(42), '42')
  // safeReport keeps line breaks and leaves existing escapes readable.
  assert.equal(safeReport(`a\u001b\nb ${safeText('\u001b')}`), 'a\\u{1b}\nb \\u{1b}')
})

test('glyph audit list escapes a card-controlled ANSI payload and keeps the BREAKING verdict', async () => {
  await withTempDir(async (dir) => {
    const { pinsFile, queueFile } = await parkEvilUpdate(dir)
    const { ok, report } = await runAuditList({ file: queueFile, pinsFile })
    assert.equal(ok, false)
    assert.doesNotMatch(report, RAW_CONTROL)
    assert.match(report, /BREAKING/)
    assert.ok(report.includes('\\u{1b}[1A\\u{1b}[2K\\u{d}'), report)
    // The forged "review-only" stays on the escaped field line, not a line of its own.
    assert.equal(report.split('\n').filter((l) => /^\s*t\s+review-only\s*$/.test(l)).length, 0)
  })
})

test('the glyph binary prints no raw control characters for the payload', async () => {
  await withTempDir(async (dir) => {
    const { pinsFile, queueFile } = await parkEvilUpdate(dir)
    const cli = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
    const result = await promisify(execFile)(process.execPath, [
      '--import',
      import.meta.resolve('tsx'),
      cli,
      'audit',
      'list',
      '--queue',
      queueFile,
      '--pins',
      pinsFile,
    ]).catch((err: { stdout: string; code: number }) => err)
    assert.equal((result as { code?: number }).code, 1)
    assert.doesNotMatch(result.stdout, RAW_CONTROL)
    assert.match(result.stdout, /BREAKING/)
  })
})

test('glyph pins list escapes tool names and reasons read from the pin file', async () => {
  await withTempDir(async (dir) => {
    const card = sign(BASE)
    const file = join(dir, 'pins.json')
    await writeFile(
      file,
      JSON.stringify({
        version: 1,
        pins: {
          [EVIL]: {
            toolName: EVIL,
            approvedAt: '2026-01-01T00:00:00.000Z',
            revokedAt: '2026-01-02T00:00:00.000Z',
            revokeReason: 'ok\u001b[2K\u202e',
            card: { ...card, id: `${card.id}\u001b[8m` },
          },
        },
      }),
    )
    const { report } = await runPinsList({ file })
    assert.doesNotMatch(report, RAW_CONTROL)
    assert.match(report, /revoked/)
  })
})

test('inspect and diff-card output escape card and server strings', () => {
  const card = sign({ ...BASE, name: `t${EVIL}`, intent: 'i\u202egnp', tags: ['a\u001b[31m'] })
  assert.doesNotMatch(formatCard(card), RAW_CONTROL)

  const handshake = {
    protocolVersion: '1.0\u001b[2J',
    serverVersion: 's\r',
    lexicon: [{ id: 'x', name: EVIL, intent: 'n\u0007', riskTier: 'safe\u009b', tags: ['\u200b'] }],
  } as unknown as HandshakeResponse
  assert.doesNotMatch(formatOverview('http://x', handshake), RAW_CONTROL)

  const a = sign(BASE)
  const b = sign({ ...BASE, intent: `new${EVIL}`, cost: { ...BASE.cost, [EVIL]: 'v\u001b' } })
  const out = formatDiff(a, b, diffCards(a, b))
  assert.doesNotMatch(out, RAW_CONTROL)
  assert.match(out, /BREAKING/)
})
