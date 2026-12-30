/**
 * Workspace jail for the Hermes integration sandbox.
 *
 * Separated from server.ts so the path-jail logic can be unit-tested
 * without spinning up a Glyph server. Closes the symlink-escape vector
 * (textual prefix check is not enough: `ln -s /etc/hosts workspace/x;
 * read x` would have escaped the previous implementation).
 */

import { lstat, readlink, realpath } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, sep } from 'node:path'

export interface JailOptions {
  /** Absolute path of the workspace root. */
  root: string
}

function escapes(real: string, root: string): boolean {
  return real !== root && !real.startsWith(root + sep)
}

/**
 * The real file a write to `path` would create or overwrite. `realpath` cannot
 * resolve a file that does not exist yet (a dangling link), so each hop takes
 * the realpath of the directory, the deepest part that must already exist, and
 * then follows the last component by hand. Symlinked directories anywhere in a
 * link's target are followed this way too.
 */
async function resolveWriteTarget(path: string, max = 40): Promise<string> {
  let cur = path
  for (let i = 0; i < max; i++) {
    const file = join(await realpath(dirname(cur)), basename(cur))
    let link: string
    try {
      if (!(await lstat(file)).isSymbolicLink()) return file
      link = await readlink(file)
    } catch (e) {
      if ((e as NodeJS.ErrnoException).code === 'ENOENT') return file
      throw e
    }
    // Not `resolve()`: it drops `dir/..` as text, but `dir` may itself be a
    // link, and `..` then means the parent of what it points to.
    cur = isAbsolute(link) ? link : `${dirname(file)}${sep}${link}`
  }
  throw new Error('symlink chain too deep')
}

export function createJail({ root }: JailOptions) {
  const ROOT = resolve(root)
  let realRoot: string | null = null
  const workspaceReal = async (): Promise<string> => {
    if (realRoot !== null) return realRoot
    realRoot = await realpath(ROOT)
    return realRoot
  }

  /**
   * Resolve `input` for a READ. Follows symlinks via realpath() and
   * rejects if the resolved target lives outside the workspace root.
   */
  const jailedReadPath = async (input: string): Promise<string> => {
    const candidate = resolve(ROOT, input)
    const real = await realpath(candidate)
    const rr = await workspaceReal()
    if (escapes(real, rr)) {
      throw new Error(`path escapes workspace: ${input}`)
    }
    return real
  }

  /**
   * Resolve `input` for a WRITE. The file may not exist yet; every symlink is
   * followed, and the path that is checked is the one returned.
   *
   * Check-then-use: something that can create links inside the workspace while a
   * write is in flight can still swap one in after this returns. Closing that
   * needs directory handles (`openat`, `O_NOFOLLOW` per component), which
   * Node's fs API does not offer.
   */
  const jailedWritePath = async (input: string): Promise<string> => {
    const target = await resolveWriteTarget(resolve(ROOT, input))
    const rr = await workspaceReal()
    if (escapes(target, rr)) {
      throw new Error(`path escapes workspace: ${input}`)
    }
    return target
  }

  return { jailedReadPath, jailedWritePath }
}
