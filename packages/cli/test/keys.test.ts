/**
 * Private keys given to and produced by `glyph keys`, exercised through the
 * binary: what reaches the process list, stdout, stderr and the disk.
 */
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { existsSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { fingerprintKey, generateKeyPair, verifyKeyRegistry } from '@glyphp/core'
import type { KeyRegistry } from '@glyphp/types'

const CLI = fileURLToPath(new URL('../src/cli.ts', import.meta.url))
const TSX = import.meta.resolve('tsx')
const posix = process.platform !== 'win32'

function glyph(
  cwd: string,
  args: string[],
  input = '',
): Promise<{ code: number | null; stdout: string; stderr: string }> {
  const child = spawn(process.execPath, ['--import', TSX, CLI, 'keys', ...args], {
    cwd,
    env: { ...process.env, HOME: cwd, USERPROFILE: cwd },
  })
  let stdout = ''
  let stderr = ''
  child.stdout.on('data', (chunk) => (stdout += chunk))
  child.stderr.on('data', (chunk) => (stderr += chunk))
  child.stdin.on('error', () => {}) // the command may exit without reading it
  child.stdin.end(input)
  return new Promise((resolve) => child.on('close', (code) => resolve({ code, stdout, stderr })))
}

async function inTempDir(fn: (dir: string) => Promise<void>): Promise<void> {
  const dir = await mkdtemp(join(tmpdir(), 'glyph-keys-'))
  try {
    await fn(dir)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
}

const registry = async (dir: string): Promise<KeyRegistry> =>
  JSON.parse(await readFile(join(dir, 'keys.json'), 'utf8'))

/** Creates a registry and returns its first private key. */
async function init(dir: string): Promise<string> {
  const result = await glyph(dir, ['init'])
  assert.equal(result.code, 0, result.stderr)
  return /privateKey:\s+([0-9a-f]{64})/.exec(result.stdout)![1]!
}

/** The registry names the public half of the key stored in `keyFile`. */
async function assertActiveKeyIn(dir: string, keyFile: string): Promise<string> {
  const key = (await readFile(keyFile, 'utf8')).trim()
  assert.match(key, /^[0-9a-f]{64}$/)
  const current = await registry(dir)
  assert.ok(verifyKeyRegistry(current))
  // A rotation signed with the stored key proves it is the active one.
  const check = await glyph(dir, ['rotate', '--previous-private-key-file', keyFile])
  assert.equal(check.code, 0, check.stderr)
  return key
}

test('init --private-key-out stores the key with mode 0600 and prints it nowhere', async () => {
  await inTempDir(async (dir) => {
    const out = join(dir, 'private.key')
    const result = await glyph(dir, ['init', '--private-key-out', out])
    assert.equal(result.code, 0, result.stderr)
    assert.ok(existsSync(out), result.stdout)
    if (posix) assert.equal((await stat(out)).mode & 0o777, 0o600)
    const key = (await readFile(out, 'utf8')).trim()
    assert.ok(!`${result.stdout}${result.stderr}`.includes(key), 'the key was printed')
    await assertActiveKeyIn(dir, out)
  })
})

test('rotate --private-key-out stores the new key and prints it nowhere', async () => {
  await inTempDir(async (dir) => {
    const previous = await init(dir)
    await writeFile(join(dir, 'old.key'), `${previous}\n`, { mode: 0o600 })
    const out = join(dir, 'new.key')
    const result = await glyph(dir, [
      'rotate',
      '--previous-private-key-file',
      'old.key',
      '--private-key-out',
      out,
    ])
    assert.equal(result.code, 0, result.stderr)
    if (posix) assert.equal((await stat(out)).mode & 0o777, 0o600)
    const key = (await readFile(out, 'utf8')).trim()
    assert.notEqual(key, previous)
    assert.ok(!`${result.stdout}${result.stderr}`.includes(key), 'the key was printed')
    assert.doesNotMatch(result.stderr, /deprecated/)
    await assertActiveKeyIn(dir, out)
  })
})

test('--private-key-out never overwrites, and the registry stays as it was', async () => {
  await inTempDir(async (dir) => {
    const previous = await init(dir)
    const before = await readFile(join(dir, 'keys.json'), 'utf8')
    await writeFile(join(dir, 'taken.key'), 'precious\n')
    const result = await glyph(
      dir,
      ['rotate', '--previous-private-key-file', '-', '--private-key-out', 'taken.key'],
      previous,
    )
    assert.equal(result.code, 1)
    assert.match(result.stderr, /already exists/)
    assert.equal(await readFile(join(dir, 'taken.key'), 'utf8'), 'precious\n')
    assert.equal(await readFile(join(dir, 'keys.json'), 'utf8'), before)
  })
})

test('--private-key-out naming the registry file is refused', async () => {
  await inTempDir(async (dir) => {
    for (const alias of ['keys.json', join(dir, '.', 'keys.json')]) {
      const result = await glyph(dir, ['init', '--private-key-out', alias])
      assert.equal(result.code, 1, result.stdout)
      assert.match(result.stderr, /registry/)
      assert.deepEqual(await readdir(dir), [])
    }
  })
})

test('a key file that cannot be written leaves the registry unrotated', async () => {
  await inTempDir(async (dir) => {
    const previous = await init(dir)
    const before = await readFile(join(dir, 'keys.json'), 'utf8')
    const result = await glyph(
      dir,
      ['rotate', '--previous-private-key-file', '-', '--private-key-out', 'no/such/dir.key'],
      previous,
    )
    assert.equal(result.code, 1)
    assert.equal(await readFile(join(dir, 'keys.json'), 'utf8'), before)
  })
})

test('a registry that cannot be saved leaves no key file behind', {
  skip: !posix || process.getuid?.() === 0,
}, async () => {
  await inTempDir(async (dir) => {
    const previous = await init(dir)
    const locked = join(dir, 'locked')
    await mkdir(locked)
    await writeFile(join(locked, 'keys.json'), await readFile(join(dir, 'keys.json'), 'utf8'))
    await chmod(locked, 0o500)
    try {
      const result = await glyph(
        dir,
        [
          'rotate',
          '--file',
          'locked/keys.json',
          '--previous-private-key-file',
          '-',
          '--private-key-out',
          'new.key',
        ],
        previous,
      )
      assert.equal(result.code, 1)
      assert.match(result.stderr, /EACCES/)
      assert.equal(existsSync(join(dir, 'new.key')), false)
    } finally {
      await chmod(locked, 0o700)
    }
  })
})

test('a wrong previous key creates no key file', async () => {
  await inTempDir(async (dir) => {
    await init(dir)
    const before = await readFile(join(dir, 'keys.json'), 'utf8')
    const wrong = generateKeyPair().privateKey
    const result = await glyph(
      dir,
      ['rotate', '--previous-private-key-file', '-', '--private-key-out', 'new.key'],
      wrong,
    )
    assert.equal(result.code, 1)
    assert.match(result.stderr, /does not match/)
    assert.ok(!`${result.stdout}${result.stderr}`.includes(wrong))
    assert.equal(existsSync(join(dir, 'new.key')), false)
    assert.equal(await readFile(join(dir, 'keys.json'), 'utf8'), before)
  })
})

test('without --private-key-out the key is printed, with a warning on stderr', async () => {
  await inTempDir(async (dir) => {
    const result = await glyph(dir, ['init'])
    assert.equal(result.code, 0)
    assert.match(result.stdout, /privateKey:\s+[0-9a-f]{64}/)
    assert.match(result.stderr, /warning.*--private-key-out/)
  })
})

test('the argument form still works, with a deprecation warning that says why', async () => {
  await inTempDir(async (dir) => {
    const previous = await init(dir)
    const result = await glyph(dir, ['rotate', '--previous-private-key', previous])
    assert.equal(result.code, 0, result.stderr)
    assert.match(result.stderr, /--previous-private-key is deprecated.*process list/s)
    assert.match(result.stderr, /--previous-private-key-file/)
  })
})

test('revoke reads the active key from a file or stdin', async () => {
  await inTempDir(async (dir) => {
    const previous = await init(dir)
    const first = (await registry(dir)).active
    const rotated = await glyph(
      dir,
      ['rotate', '--previous-private-key-file', '-', '--private-key-out', 'active.key'],
      `${previous}\n`,
    )
    assert.equal(rotated.code, 0, rotated.stderr)
    const result = await glyph(dir, ['revoke', first, '--active-private-key-file', 'active.key'])
    assert.equal(result.code, 0, result.stderr)
    const revoked = (await registry(dir)).keys.find((k) => k.fingerprint === first)!
    assert.ok(revoked.revokedAt)
    assert.equal(fingerprintKey(revoked.publicKey), first)
  })
})

test('giving a key both ways is an error that changes nothing', async () => {
  await inTempDir(async (dir) => {
    const previous = await init(dir)
    await writeFile(join(dir, 'old.key'), previous)
    const before = await readFile(join(dir, 'keys.json'), 'utf8')
    for (const args of [
      ['rotate', '--previous-private-key', previous, '--previous-private-key-file', 'old.key'],
      ['revoke', 'x', '--active-private-key', previous, '--active-private-key-file', 'old.key'],
    ]) {
      const result = await glyph(dir, args)
      assert.equal(result.code, 2, result.stdout)
      assert.match(result.stderr, /not both/)
      assert.ok(!`${result.stdout}${result.stderr}`.includes(previous))
    }
    assert.equal(await readFile(join(dir, 'keys.json'), 'utf8'), before)
  })
})

test('no error message repeats a private key or a mistyped one', async () => {
  await inTempDir(async (dir) => {
    const previous = await init(dir)
    const before = await readFile(join(dir, 'keys.json'), 'utf8')
    const truncated = previous.slice(0, 63)
    for (const [args, input] of [
      [['rotate', '--previous-private-key', truncated], ''],
      [['rotate', '--previous-private-key-file', '-'], `${previous}zz`],
      // A key where a path belongs.
      [['rotate', '--previous-private-key-file', previous], ''],
      [['rotate', `--previous-private-key=${previous}`], ''],
      [['revoke', '--active-private-kye', previous, 'x'], ''],
    ] as const) {
      const result = await glyph(dir, [...args], input)
      assert.notEqual(result.code, 0, result.stdout)
      assert.ok(!`${result.stdout}${result.stderr}`.includes(truncated), result.stderr)
    }
    assert.equal(await readFile(join(dir, 'keys.json'), 'utf8'), before)
  })
})

test('a mistyped option is refused instead of being ignored', async () => {
  await inTempDir(async (dir) => {
    const result = await glyph(dir, ['init', '--private-key-ouy', 'k'])
    assert.equal(result.code, 2, result.stdout)
    assert.match(result.stderr, /unknown option --private-key-ouy/)
    assert.deepEqual(await readdir(dir), [])
  })
})

test('init refuses to replace an existing registry unless --force is given', async () => {
  await inTempDir(async (dir) => {
    await init(dir)
    const before = await readFile(join(dir, 'keys.json'), 'utf8')

    const refused = await glyph(dir, ['init', '--private-key-out', 'new.key'])
    assert.equal(refused.code, 1, refused.stdout)
    assert.match(refused.stderr, /already exists.*--force/)
    assert.equal(await readFile(join(dir, 'keys.json'), 'utf8'), before)
    assert.equal(existsSync(join(dir, 'new.key')), false)

    const forced = await glyph(dir, ['init', '--force', '--private-key-out', 'new.key'])
    assert.equal(forced.code, 0, forced.stderr)
    assert.notEqual(await readFile(join(dir, 'keys.json'), 'utf8'), before)
  })
})

test('--force is not an option of the other keys commands', async () => {
  await inTempDir(async (dir) => {
    const result = await glyph(dir, ['rotate', '--force'])
    assert.equal(result.code, 2)
    assert.match(result.stderr, /unknown option --force/)
  })
})
