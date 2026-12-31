import { cpSync, existsSync, readdirSync, readFileSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { extname, join, relative, sep } from 'node:path'
import type { Fingerprints } from './freeze.js'

/**
 * Some servers keep the person's data next to their own code (the reference
 * memory server does). Guard moves the code, so it must carry that data along
 * and never delete it.
 */

/** Files that are caches, not data. */
const isCache = (path: string) =>
  path.split(sep).some((part) => part === '__pycache__' || part === '.cache')

const CODE = new Set([
  '.js',
  '.cjs',
  '.mjs',
  '.ts',
  '.cts',
  '.mts',
  '.map',
  '.json',
  '.md',
  '.node',
])

function filesIn(root: string): string[] {
  return readdirSync(root, { recursive: true, withFileTypes: true })
    .filter((item) => item.isFile())
    .map((item) => relative(root, join(item.parentPath, item.name)))
}

/** Files the server wrote inside its installed copy, relative to it. */
export function writtenByServer(root: string, installed: Fingerprints): string[] {
  if (!existsSync(root)) return []
  return filesIn(root).filter((path) => !Object.hasOwn(installed, path) && !isCache(path))
}

/** Copies files, never over one that is already there. */
export function copyData(from: string, to: string, paths: string[]): void {
  for (const path of paths) {
    cpSync(join(from, path), join(to, path), { recursive: true, force: false })
  }
}

/** Looks in npx's cache for data an npm server wrote before Guard froze it. */
export function findNpxData(
  name: string,
  frozenPackage: string,
): { folder: string; paths: string[] } | undefined {
  const cache = join(process.env.npm_config_cache ?? join(homedir(), '.npm'), '_npx')
  if (!existsSync(cache)) return undefined
  const version = (folder: string): unknown =>
    JSON.parse(readFileSync(join(folder, 'package.json'), 'utf8')).version
  const known = new Set(filesIn(frozenPackage))
  const found = readdirSync(cache).flatMap((entry) => {
    const folder = join(cache, entry, 'node_modules', name)
    if (!existsSync(join(folder, 'package.json'))) return []
    const nested = `node_modules${sep}`
    // Another version ships other files: count only what cannot be code.
    const sameVersion = version(folder) === version(frozenPackage)
    const paths = filesIn(folder).filter(
      (path) =>
        !known.has(path) &&
        !path.startsWith(nested) &&
        !isCache(path) &&
        (sameVersion || !(CODE.has(extname(path)) || extname(path) === '')),
    )
    if (paths.length === 0) return []
    const changed = Math.max(...paths.map((path) => statSync(join(folder, path)).mtimeMs))
    return [{ folder, paths, changed }]
  })
  return found.sort((a, b) => b.changed - a.changed)[0]
}
