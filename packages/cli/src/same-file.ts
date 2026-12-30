import { realpath } from 'node:fs/promises'

/** Whether both paths lead to one existing file, symlinks resolved. */
export async function isSameFile(a: string, b: string): Promise<boolean> {
  try {
    return (await realpath(a)) === (await realpath(b))
  } catch {
    return false
  }
}
