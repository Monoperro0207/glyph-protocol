import { basename } from 'node:path'
import type { CommandLine } from './store.js'

/** A package a config runs straight from a registry. */
export interface PackageRequest {
  ecosystem: 'npm' | 'pypi'
  /** Registry name, without version. */
  name: string
  /** Full request: name, extras and version. */
  request: string
  /** Executable to run, when the config names it. */
  bin?: string
  extras?: string[]
  python?: string
  /** Arguments for the server itself. */
  args: string[]
}

const NPM = /^(@[a-z0-9~][\w.~-]*\/[a-z0-9~][\w.~-]*|[a-z0-9~][\w.~-]*)(?:@([\w.^~<>=|* +-]+))?$/i
const PYPI = /^([a-z0-9][\w.-]*)(\[[\w,. -]+\])?\s*((?:[=<>!~]=?=?\s*[\w.*+!,<>=~ -]+)?)$/i

const program = (command: string) =>
  basename(command.replaceAll('\\', '/'))
    .replace(/\.(exe|cmd)$/i, '')
    .toLowerCase()

/**
 * Reads `npx …` and `uvx …` command lines. Returns `undefined` for anything it
 * does not fully understand: a wrong guess would freeze the wrong program.
 */
export function parseRequest({ command, args = [] }: CommandLine): PackageRequest | undefined {
  const name = program(command)
  if (name === 'npx') return parseNpx(args)
  if (name === 'uvx') return parseUvx(args)
  if (name === 'uv' && args[0] === 'tool' && args[1] === 'run') return parseUvx(args.slice(2))
  return undefined
}

function parseNpx(args: string[]): PackageRequest | undefined {
  let from: string | undefined
  let i = 0
  for (; i < args.length; i++) {
    const arg = args[i] as string
    if (arg === '--') {
      i++
      break
    }
    if (!arg.startsWith('-')) break
    if (['-y', '--yes', '-q', '--quiet', '--prefer-online', '--prefer-offline'].includes(arg)) {
      continue
    }
    const value = /^--package=(.+)$/.exec(arg)?.[1]
    if (value === undefined && arg !== '-p' && arg !== '--package') return undefined
    if (from !== undefined) return undefined
    from = value ?? args[++i]
  }
  const target = args[i]
  if (target === undefined) return undefined
  const request = from ?? target
  const name = NPM.exec(request)?.[1]
  if (!name) return undefined
  return {
    ecosystem: 'npm',
    name,
    request,
    ...(from === undefined ? {} : { bin: target }),
    args: args.slice(i + 1),
  }
}

function parseUvx(args: string[]): PackageRequest | undefined {
  let from: string | undefined
  let python: string | undefined
  const extras: string[] = []
  let i = 0
  for (; i < args.length; i++) {
    const arg = args[i] as string
    if (!arg.startsWith('-')) break
    if (arg === '-q' || arg === '--quiet') continue
    const [flag, inline] = arg.startsWith('--') ? splitFlag(arg) : [arg, undefined]
    const value = inline ?? args[++i]
    if (value === undefined) return undefined
    if (flag === '--from') from = value
    else if (flag === '--with') extras.push(...value.split(',').map((v) => v.trim()))
    else if (flag === '-p' || flag === '--python') python = value
    else return undefined
  }
  const target = args[i]
  if (target === undefined) return undefined
  const spec = pythonSpec(from ?? target)
  if (!spec || !extras.every((e) => pythonSpec(e)?.request === e)) return undefined
  if (python !== undefined && !/^\d+(\.\d+){0,2}$/.test(python)) return undefined
  return {
    ecosystem: 'pypi',
    name: spec.name,
    request: spec.request,
    bin: from === undefined ? spec.name : target,
    ...(extras.length > 0 ? { extras } : {}),
    ...(python === undefined ? {} : { python }),
    args: args.slice(i + 1),
  }
}

function splitFlag(arg: string): [string, string | undefined] {
  const at = arg.indexOf('=')
  return at < 0 ? [arg, undefined] : [arg.slice(0, at), arg.slice(at + 1)]
}

/** `name`, `name[extra]==1.2` or uvx's `name@1.2` and `name@latest`. */
function pythonSpec(text: string): { name: string; request: string } | undefined {
  const at = /^([\w.[\],-]+)@([\w.]+)$/.exec(text)
  const spec = at ? (at[2] === 'latest' ? (at[1] as string) : `${at[1]}==${at[2]}`) : text
  const name = PYPI.exec(spec)?.[1]
  return name ? { name, request: spec } : undefined
}

/** The same package without a version, to look for a newer one. */
export function withoutVersion(ecosystem: 'npm' | 'pypi', request: string): string {
  if (ecosystem === 'npm') return NPM.exec(request)?.[1] ?? request
  const match = PYPI.exec(request)
  return match ? `${match[1]}${match[2] ?? ''}` : request
}
