import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { existsSync, readFileSync, readlinkSync } from 'node:fs'
import { mkdir, readdir, readFile, readlink, writeFile } from 'node:fs/promises'
import { join, relative, sep } from 'node:path'
import { promisify } from 'node:util'
import type { PackageRequest } from './request.js'
import type { FrozenPackage } from './store.js'

const run = promisify(execFile)
export const WAIT_DAYS = 3
const INSTALL_TIMEOUT_MS = 180_000

/** Fingerprint of every installed file, checked before each start. */
export type Fingerprints = Record<string, string>

export interface FreezeOptions {
  /** Ignore versions, of any package in the tree, published after this moment. */
  before?: Date
}

export const waitLimit = (now = Date.now()): Date => new Date(now - WAIT_DAYS * 86_400_000)

/**
 * Installs the package and everything it depends on into `folder`. Nothing it
 * ships runs during the install.
 */
export async function freeze(
  request: PackageRequest,
  serverFolder: string,
  folder: string,
  { before }: FreezeOptions,
): Promise<{ frozen: FrozenPackage; files: Fingerprints }> {
  const target = join(serverFolder, folder)
  await mkdir(target, { recursive: true, mode: 0o700 })
  const details =
    request.ecosystem === 'npm'
      ? await freezeNpm(request, target, before)
      : await freezePypi(request, target, before)
  const frozen: FrozenPackage = {
    ecosystem: request.ecosystem,
    name: request.name,
    request: request.request,
    ...(request.extras ? { extras: request.extras } : {}),
    ...(request.python ? { python: request.python } : {}),
    folder,
    frozenAt: new Date().toISOString(),
    ...details,
  }
  return { frozen, files: await fingerprint(target) }
}

type Details = Pick<FrozenPackage, 'version' | 'bin' | 'entry' | 'node' | 'packageCount'>

async function execute(command: string, args: string[], cwd: string): Promise<string> {
  try {
    const { stdout } = await run(command, args, {
      cwd,
      timeout: INSTALL_TIMEOUT_MS,
      maxBuffer: 64 * 1024 * 1024,
    })
    return stdout
  } catch (err) {
    const { stderr, code } = err as { stderr?: string; code?: unknown }
    if (code === 'ENOENT') throw new Error(`${command} is not installed`)
    throw new Error(explainInstallError(stderr || String(err)))
  }
}

function explainInstallError(output: string): string {
  if (/ETARGET|with a date before|No matching version/i.test(output)) {
    return `no version that satisfies the request is at least ${WAIT_DAYS} days old`
  }
  if (/E404|was not found in the package registry/i.test(output)) return 'package not found'
  if (/no-build|--no-build|building source distributions is disabled/i.test(output)) {
    return 'one of its packages must run code to install'
  }
  const line = output.split('\n').find((l) => /error|×/i.test(l)) ?? output.split('\n')[0]
  return `install failed: ${(line ?? '').trim().slice(0, 200)}`
}

/** npm's own script, when npx started us: avoids picking another npm on PATH. */
function npmCommand(): [string, string[]] {
  const script = process.env.npm_execpath
  if (script && /npm-cli\.[cm]?js$/.test(script)) return [process.execPath, [script]]
  return ['npm', []]
}

async function freezeNpm(
  request: PackageRequest,
  target: string,
  before: Date | undefined,
): Promise<Details> {
  await writeFile(join(target, 'package.json'), '{"name":"guard-frozen","private":true}\n')
  const [command, prefix] = npmCommand()
  await execute(
    command,
    [
      ...prefix,
      'install',
      '--ignore-scripts',
      '--no-audit',
      '--no-fund',
      '--save-exact',
      ...(before ? [`--before=${before.toISOString()}`] : []),
      '--',
      request.request,
    ],
    target,
  )
  const root = join(target, 'node_modules', request.name)
  const manifest = JSON.parse(await readFile(join(root, 'package.json'), 'utf8')) as {
    version: string
    bin?: string | Record<string, string>
  }
  const short = request.name.split('/').pop() as string
  const bins = typeof manifest.bin === 'string' ? { [short]: manifest.bin } : (manifest.bin ?? {})
  const names = Object.keys(bins)
  const bin = request.bin ?? (names.length === 1 ? names[0] : names.find((n) => n === short))
  const script = bin === undefined ? undefined : bins[bin]
  if (bin === undefined || script === undefined) throw new Error('cannot tell which program to run')
  const file = join(root, script)
  if (relative(target, file).startsWith('..')) throw new Error('its program is outside the package')
  const firstLine = (await readFile(file, 'utf8')).split('\n', 1)[0] ?? ''
  const lock = JSON.parse(await readFile(join(target, 'package-lock.json'), 'utf8')) as {
    packages?: Record<string, unknown>
  }
  return {
    version: manifest.version,
    bin,
    entry: relative(target, file).split(sep).join('/'),
    node: firstLine.startsWith('#!') ? /\bnode\b/.test(firstLine) : /\.[cm]?js$/.test(file),
    packageCount: Object.keys(lock.packages ?? {}).filter((k) => k !== '').length,
  }
}

async function freezePypi(
  request: PackageRequest,
  target: string,
  before: Date | undefined,
): Promise<Details> {
  const pythonArgs = request.python ? ['--python', request.python] : []
  const found = (
    await execute(
      'uv',
      ['python', 'find', '--no-project', ...(request.python ? [request.python] : [])],
      target,
    )
  ).trim()
  const version = (
    await execute(found, ['-I', '-c', 'import sys;print("%d.%d"%sys.version_info[:2])'], target)
  ).trim()
  const dependencies = [request.request, ...(request.extras ?? [])]
  await writeFile(
    join(target, 'pyproject.toml'),
    [
      '[project]',
      'name = "guard-frozen"',
      'version = "0"',
      `requires-python = "==${version}.*"`,
      `dependencies = ${JSON.stringify(dependencies)}`,
      '',
    ].join('\n'),
  )
  // `--no-build`: only ready-made packages, because building one runs its code.
  const common = ['--no-build', ...pythonArgs]
  const limit = before ? ['--exclude-newer', before.toISOString()] : []
  await execute('uv', ['lock', ...common, ...limit], target)
  await execute('uv', ['sync', '--frozen', '--no-install-project', ...common, ...limit], target)
  const lock = await readFile(join(target, 'uv.lock'), 'utf8')
  const packages = [...lock.matchAll(/\[\[package\]\]\nname = "([^"]+)"\nversion = "([^"]+)"/g)]
  const normal = (name: string) => name.toLowerCase().replace(/[-_.]+/g, '-')
  const own = packages.find((p) => normal(p[1] as string) === normal(request.name))
  const bin = request.bin ?? request.name
  const entry = `.venv/bin/${bin}`
  if (!own || !/^[\w.-]+$/.test(bin) || !existsSync(join(target, entry))) {
    throw new Error('cannot tell which program to run')
  }
  return { version: own[2] as string, bin, entry, node: false, packageCount: packages.length - 1 }
}

const digest = (content: Buffer | string) => createHash('sha256').update(content).digest('base64')

async function fingerprint(root: string): Promise<Fingerprints> {
  const files: Fingerprints = {}
  for (const item of await readdir(root, { recursive: true, withFileTypes: true })) {
    const path = join(item.parentPath, item.name)
    const name = relative(root, path)
    if (item.isSymbolicLink()) files[name] = `link:${await readlink(path)}`
    else if (item.isFile()) files[name] = digest(await readFile(path))
  }
  return files
}

/**
 * Returns the first installed file that changed or disappeared. Added files are
 * ignored: some servers write caches next to their code.
 */
export function findTampering(root: string, files: Fingerprints): string | undefined {
  for (const [name, expected] of Object.entries(files)) {
    const path = join(root, name)
    try {
      const actual = expected.startsWith('link:')
        ? `link:${readlinkSync(path)}`
        : digest(readFileSync(path))
      if (actual !== expected) return name
    } catch {
      return name
    }
  }
  return undefined
}
