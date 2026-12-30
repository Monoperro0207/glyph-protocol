import { lstat, readFile, unlink } from 'node:fs/promises'
import {
  buildKeyEntry,
  buildKeyRegistry,
  FileKeyRegistry,
  generateKeyPair,
  verifyKeyRegistry,
} from '@glyphp/core'
import type { KeyEntry, KeyRegistry } from '@glyphp/types'
import { isSameFile } from '../same-file.js'
import { safeText } from '../terminal-safe.js'
import { writePrivateKeyFile } from './private-key.js'

interface KeysCommandOptions {
  file: string
  serverId?: string
  reason?: string
  /** Store the new private key here (mode 0600) instead of printing it. */
  privateKeyOut?: string
  /** Let `keys init` replace an existing registry, and its key history. */
  force?: boolean
}

async function exists(path: string): Promise<boolean> {
  try {
    await lstat(path)
    return true
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return false
    throw err
  }
}

/**
 * Saves a registry whose active key was just generated. With `keyFile`, the
 * private key is stored first, so no failure can leave a saved registry whose
 * private key was lost.
 */
async function saveWithNewKey(
  path: string,
  registry: KeyRegistry,
  keyPair: { publicKey: string; privateKey: string },
  keyFile: string | undefined,
): Promise<void> {
  const store = new FileKeyRegistry(path)
  if (keyFile === undefined) return store.save(registry)
  await writePrivateKeyFile(keyFile, keyPair.privateKey)
  try {
    if (await isSameFile(keyFile, path)) {
      throw new Error('--private-key-out must not be the registry file')
    }
    await store.save(registry)
  } catch (err) {
    // Remove the key file, unless the registry may already name that key.
    const saved = await readFile(path, 'utf8').catch((e: NodeJS.ErrnoException) =>
      e.code === 'ENOENT' ? '' : undefined,
    )
    if (saved !== undefined && !saved.includes(keyPair.publicKey)) await unlink(keyFile)
    throw err
  }
}

const shownKey = (privateKey: string, keyFile: string | undefined): string =>
  keyFile === undefined ? privateKey : `not shown, written to ${keyFile} (mode 0600)`

/**
 * `glyph keys init` — generates the first keypair and writes a signed
 * single-entry registry to disk. The new private key goes to
 * `privateKeyOut`, or is printed on stdout when that is not set, so the
 * operator can persist it via secret manager. Refuses to replace an existing
 * registry unless `force` is set.
 */
export async function runKeysInit(options: KeysCommandOptions): Promise<{
  ok: boolean
  report: string
}> {
  if (!options.force && (await exists(options.file))) {
    throw new Error(
      `${options.file} already exists: a new registry would discard its key history. ` +
        'Use `glyph keys rotate` to change the key, or --force to start over.',
    )
  }
  const serverId = options.serverId ?? `glyph-${Math.random().toString(36).slice(2, 10)}.local`
  const kp = generateKeyPair()
  const entry = buildKeyEntry(kp.publicKey, new Date().toISOString())
  const registry = buildKeyRegistry({
    serverId,
    entries: [entry],
    activePrivateKey: kp.privateKey,
  })
  await saveWithNewKey(options.file, registry, kp, options.privateKeyOut)
  return {
    ok: true,
    report: [
      `glyph keys init — wrote ${options.file}`,
      ``,
      `  serverId:    ${serverId}`,
      `  fingerprint: ${entry.fingerprint}`,
      `  publicKey:   ${kp.publicKey}`,
      `  privateKey:  ${shownKey(kp.privateKey, options.privateKeyOut)}`,
      ``,
      `Persist the private key via a secret manager — it is required to`,
      `sign cards, receipts, and any future rotation.`,
    ].join('\n'),
  }
}

/**
 * `glyph keys rotate` — generates a new active key, authorises it with the
 * outgoing key (chain-of-trust), retires the old entry, and re-signs the
 * registry. Requires the outgoing private key (the operator looks it up from
 * their secret manager).
 */
export async function runKeysRotate(
  options: KeysCommandOptions & { previousPrivateKey: string },
): Promise<{ ok: boolean; report: string }> {
  const file = new FileKeyRegistry(options.file)
  const current = await file.registry()
  const activeEntry = current.keys.find((k) => k.fingerprint === current.active)
  if (!activeEntry) {
    return { ok: false, report: 'no active key in current registry' }
  }
  const now = new Date().toISOString()
  const newKp = generateKeyPair()
  const newEntry = buildKeyEntry(newKp.publicKey, now, {
    fingerprint: activeEntry.fingerprint,
    privateKey: options.previousPrivateKey,
  })
  const retiredEntries: KeyEntry[] = current.keys.map((k) =>
    k.fingerprint === activeEntry.fingerprint ? { ...k, validUntil: now } : k,
  )
  const next = buildKeyRegistry({
    serverId: current.serverId,
    entries: [...retiredEntries, newEntry],
    activePrivateKey: newKp.privateKey,
  })
  if (!verifyKeyRegistry(next)) {
    throw new Error('the previous private key does not match the active key; nothing was changed')
  }
  await saveWithNewKey(options.file, next, newKp, options.privateKeyOut)
  return {
    ok: true,
    report: [
      `glyph keys rotate — registry rotated`,
      ``,
      `  previous fingerprint: ${activeEntry.fingerprint}  (retired ${now})`,
      `  new active:           ${newEntry.fingerprint}`,
      `  new publicKey:        ${newKp.publicKey}`,
      `  new privateKey:       ${shownKey(newKp.privateKey, options.privateKeyOut)}`,
      ``,
      `Update your secret manager with the new private key.`,
    ].join('\n'),
  }
}

/**
 * `glyph keys revoke <fingerprint>` — marks a key as revoked and re-signs
 * the registry with the active key. A revoked key can never be unrevoked.
 */
export async function runKeysRevoke(
  fingerprint: string,
  options: KeysCommandOptions & { activePrivateKey: string },
): Promise<{ ok: boolean; report: string }> {
  const file = new FileKeyRegistry(options.file)
  const current = await file.registry()
  const target = current.keys.find((k) => k.fingerprint === fingerprint)
  if (!target) {
    return { ok: false, report: `no key with fingerprint ${safeText(fingerprint)}` }
  }
  if (fingerprint === current.active) {
    return {
      ok: false,
      report: 'cannot revoke the active key — rotate first, then revoke',
    }
  }
  const now = new Date().toISOString()
  const updated: KeyEntry[] = current.keys.map((k) =>
    k.fingerprint === fingerprint ? { ...k, revokedAt: now, revocationReason: options.reason } : k,
  )
  const next = buildKeyRegistry({
    serverId: current.serverId,
    entries: updated,
    activePrivateKey: options.activePrivateKey,
  })
  if (!verifyKeyRegistry(next)) {
    throw new Error('the private key does not match the active key; nothing was changed')
  }
  await file.save(next)
  return {
    ok: true,
    report: [
      `glyph keys revoke — ${safeText(fingerprint)} revoked`,
      options.reason ? `  reason: ${safeText(options.reason)}` : '',
      ``,
      `Re-published registry signed by ${safeText(current.active)}.`,
    ]
      .filter(Boolean)
      .join('\n'),
  }
}

/** `glyph keys list` — prints the registry contents in human form. */
export async function runKeysList(options: { file: string }): Promise<{
  ok: boolean
  report: string
}> {
  const file = new FileKeyRegistry(options.file)
  const registry = await file.registry()
  const lines: string[] = [
    `glyph keys list — ${options.file}`,
    ``,
    `  serverId:    ${safeText(registry.serverId)}`,
    `  active:      ${safeText(registry.active)}`,
    `  issuedAt:    ${safeText(registry.issuedAt)}`,
    `  ttlSeconds:  ${safeText(registry.ttlSeconds)}`,
    `  verified:    ${verifyKeyRegistry(registry) ? 'yes' : 'NO — chain or signature broken'}`,
    ``,
    `keys (${registry.keys.length}):`,
  ]
  for (const entry of registry.keys) {
    const tag = entry.revokedAt ? 'REVOKED' : entry.validUntil ? 'retired' : 'active'
    lines.push(
      `  [${tag}] ${safeText(entry.fingerprint)}  validFrom=${safeText(entry.validFrom)}` +
        (entry.validUntil ? `  validUntil=${safeText(entry.validUntil)}` : '') +
        (entry.revokedAt ? `  revokedAt=${safeText(entry.revokedAt)}` : '') +
        (entry.revocationReason ? `  reason=${safeText(entry.revocationReason)}` : '') +
        (entry.signedBy ? `  signedBy=${safeText(entry.signedBy)}` : '  (genesis)'),
    )
  }
  return { ok: true, report: lines.join('\n') }
}
