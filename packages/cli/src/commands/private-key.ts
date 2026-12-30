import { open, readFile, unlink } from 'node:fs/promises'

/** A hex ed25519 private key: 32 bytes. */
const PRIVATE_KEY = /^[0-9a-f]{64}$/i

/** Validates a private key given through `option`. The value is never echoed. */
export function parsePrivateKey(text: string, option: string): string {
  const key = text.trim()
  if (!PRIVATE_KEY.test(key)) {
    throw new Error(`${option} does not hold an ed25519 private key (expected 64 hex characters)`)
  }
  return key
}

/** Reads a private key from a file, or from stdin when `path` is `-`. */
export async function readPrivateKey(path: string, option: string): Promise<string> {
  let text: string
  try {
    text = path === '-' ? await readStdin() : await readFile(path, 'utf8')
  } catch (err) {
    // The path is not repeated: it may be a key passed here by mistake.
    const { code } = err as NodeJS.ErrnoException
    throw new Error(`cannot read the private key file given to ${option} (${code ?? 'unreadable'})`)
  }
  return parsePrivateKey(text, option)
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = []
  for await (const chunk of process.stdin) chunks.push(chunk as Buffer)
  return Buffer.concat(chunks).toString('utf8')
}

/** Creates `path` with mode 0600 and stores the key there. Never overwrites. */
export async function writePrivateKeyFile(path: string, privateKey: string): Promise<void> {
  const file = await open(path, 'wx', 0o600).catch((err: NodeJS.ErrnoException) => {
    if (err.code !== 'EEXIST') throw err
    throw new Error(`${path} already exists: --private-key-out never overwrites a file`)
  })
  try {
    await file.chmod(0o600) // whatever the umask
    await file.writeFile(`${privateKey}\n`, 'utf8')
    // On disk before the registry starts depending on it.
    await file.sync()
  } catch (err) {
    await unlink(path)
    throw err
  } finally {
    await file.close()
  }
}
