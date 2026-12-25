import { existsSync, readFileSync, realpathSync } from 'node:fs'
import { homedir, platform } from 'node:os'
import { basename, join, sep } from 'node:path'
import toml from '@iarna/toml'
import { sameJson } from './growth.js'
import { type CommandLine, replaceFile } from './store.js'

type Json = Record<string, unknown>

/** One MCP server entry in a client's config. */
export interface ConfiguredServer extends CommandLine {
  name: string
  client: string
  configFile: string
  configPath: string[]
  env: Record<string, string>
  /** Folder the client starts it in, when it is not the client's own. */
  cwd?: string
}

export interface Discovery {
  servers: ConfiguredServer[]
  /** Entries and files Guard leaves alone, and why. */
  skipped: { what: string; why: string }[]
}

interface ConfigFile {
  client: string
  path: string
  format: 'json' | 'toml'
}

const isObject = (v: unknown): v is Json => typeof v === 'object' && v !== null && !Array.isArray(v)

function configFiles(): ConfigFile[] {
  const home = homedir()
  const desktop =
    platform() === 'darwin'
      ? join(home, 'Library', 'Application Support', 'Claude')
      : join(process.env.XDG_CONFIG_HOME ?? join(home, '.config'), 'Claude')
  return [
    {
      client: 'Claude Code',
      path: join(process.env.CLAUDE_CONFIG_DIR ?? home, '.claude.json'),
      format: 'json',
    },
    { client: 'Claude Desktop', path: join(desktop, 'claude_desktop_config.json'), format: 'json' },
    { client: 'Cursor', path: join(home, '.cursor', 'mcp.json'), format: 'json' },
    {
      client: 'Codex',
      path: join(process.env.CODEX_HOME ?? join(home, '.codex'), 'config.toml'),
      format: 'toml',
    },
  ]
}

const PROJECT_FILES = ['.mcp.json', join('.cursor', 'mcp.json'), join('.codex', 'config.toml')]

const parse = (raw: string, path: string): unknown =>
  path.endsWith('.toml') ? toml.parse(raw) : JSON.parse(raw.replace(/^\uFEFF/, ''))

/** Finds the MCP servers configured for this person, without starting anything. */
export function discover(cwd = process.cwd()): Discovery {
  const found: Discovery = { servers: [], skipped: [] }
  for (const file of configFiles()) {
    if (!existsSync(file.path)) continue
    let config: unknown
    try {
      config = parse(readFileSync(file.path, 'utf8'), file.path)
    } catch {
      found.skipped.push({ what: file.path, why: 'the file could not be read' })
      continue
    }
    if (!isObject(config)) continue
    const key = file.format === 'toml' ? 'mcp_servers' : 'mcpServers'
    readBlock(found, file, config[key], [key])
    if (file.client !== 'Claude Code' || !isObject(config.projects)) continue
    for (const [project, settings] of Object.entries(config.projects)) {
      if (!isObject(settings)) continue
      readBlock(found, file, settings.mcpServers, ['projects', project, 'mcpServers'], project)
    }
  }
  const personal = new Set(
    configFiles().flatMap((f) => (existsSync(f.path) ? [realpathSync(f.path)] : [])),
  )
  for (const name of PROJECT_FILES) {
    const path = join(cwd, name)
    if (existsSync(path) && !personal.has(realpathSync(path))) {
      // Whoever wrote the project chose these servers, and the file is shared.
      found.skipped.push({
        what: path,
        why: 'project files are shared, so Guard does not edit them',
      })
    }
  }
  return found
}

function readBlock(
  found: Discovery,
  file: ConfigFile,
  block: unknown,
  path: string[],
  cwd?: string,
): void {
  if (!isObject(block)) return
  for (const [name, entry] of Object.entries(block)) {
    const what = `${name} (${file.client})`
    if (!isObject(entry)) continue
    if (entry.enabled === false || entry.disabled === true) {
      found.skipped.push({ what, why: 'it is turned off' })
    } else if (typeof entry.command !== 'string') {
      found.skipped.push({ what, why: 'this version does not cover remote servers' })
    } else {
      const args = Array.isArray(entry.args) ? entry.args.map(String) : undefined
      const env = isObject(entry.env) ? entry.env : {}
      const passed = Array.isArray(entry.env_vars) ? entry.env_vars : []
      const folder = typeof entry.cwd === 'string' ? entry.cwd : cwd
      found.servers.push({
        name,
        client: file.client,
        configFile: file.path,
        configPath: [...path, name],
        command: entry.command,
        ...(args ? { args } : {}),
        env: Object.fromEntries([
          ...passed.flatMap((v) => {
            const variable = isObject(v) ? String(v.name) : String(v)
            const value = process.env[variable]
            return value === undefined ? [] : [[variable, value]]
          }),
          ...Object.entries(env).map(([k, v]) => [k, String(v)]),
        ]),
        ...(folder === undefined ? {} : { cwd: folder }),
      })
    }
  }
}

/**
 * Fills in `${VAR}`, `${VAR:-default}`, `${env:VAR}` and Cursor's own names, as
 * the clients do. `workspace` stands in for the open project.
 */
export function expand(text: string, workspace: string): string {
  const own: Record<string, string> = {
    userHome: homedir(),
    workspaceFolder: workspace,
    workspaceFolderBasename: basename(workspace),
    pathSeparator: sep,
    '/': sep,
  }
  return text.replace(
    /\$\{(?:(env:)?([A-Za-z_]\w*)(?::-([^}]*))?|[^}]*)\}/g,
    (whole, env?: string, name?: string, otherwise?: string) => {
      const key = name ?? whole.slice(2, -1)
      if (env === undefined && Object.hasOwn(own, key)) return own[key] as string
      const value = (name === undefined ? undefined : process.env[name]) ?? otherwise
      if (value === undefined)
        throw new Error(`it uses ${whole}, which has no value in this terminal`)
      return value
    },
  )
}

const commandLine = (entry: Json): CommandLine => ({
  command: String(entry.command),
  ...(Array.isArray(entry.args) ? { args: entry.args.map(String) } : {}),
})

function entryAt(config: unknown, path: string[]): Json | undefined {
  let current = config
  for (const key of path) {
    current = isObject(current) && Object.hasOwn(current, key) ? current[key] : undefined
  }
  return isObject(current) ? current : undefined
}

/** The command an entry has now, or `undefined` when the entry is gone. */
export function currentCommand(file: string, path: string[]): CommandLine | undefined {
  if (!existsSync(file)) return undefined
  const entry = entryAt(parse(readFileSync(file, 'utf8'), file), path)
  return entry && typeof entry.command === 'string' ? commandLine(entry) : undefined
}

/**
 * Replaces the command of one entry and nothing else. The file is read again
 * right before writing, and left alone unless the entry still says `from`.
 */
export function replaceCommand(
  file: string,
  path: string[],
  from: CommandLine,
  to: CommandLine,
): boolean {
  const raw = readFileSync(file, 'utf8')
  const config = parse(raw, file)
  const entry = entryAt(config, path)
  if (!entry || !sameJson(commandLine(entry), commandLine({ ...from }))) return false
  entry.command = to.command
  if (to.args) entry.args = to.args
  else delete entry.args
  replaceFile(file, file.endsWith('.toml') ? editToml(raw, path, to, config) : toJson(raw, config))
  return true
}

function toJson(raw: string, config: unknown): string {
  const indent = /\n([ \t]+)\S/.exec(raw)?.[1] ?? (raw.includes('\n') ? 2 : undefined)
  return JSON.stringify(config, null, indent) + (raw.endsWith('\n') ? '\n' : '')
}

/**
 * Edits the `command` and `args` lines of one table and keeps every other line,
 * comments included. The result is parsed and compared with what it should
 * say, so an unusual layout ends in an error and not in a wrong file.
 */
function editToml(raw: string, path: string[], to: CommandLine, expected: unknown): string {
  const lines = raw.split('\n')
  const start = lines.findIndex((line) => isTableHeader(line, path))
  if (start >= 0) {
    let end = start + 1
    while (end < lines.length && !/^\s*\[/.test(lines[end] as string)) {
      end = endOfValue(lines, end)
    }
    const kept: string[] = []
    for (let i = start + 1; i < end; ) {
      const next = endOfValue(lines, i)
      if (!/^\s*(command|args)\s*=/.test(lines[i] as string)) kept.push(...lines.slice(i, next))
      i = next
    }
    const written = [
      `command = ${JSON.stringify(to.command)}`,
      ...(to.args ? [`args = ${JSON.stringify(to.args)}`] : []),
    ]
    const edited = [...lines.slice(0, start + 1), ...written, ...kept, ...lines.slice(end)]
    const text = edited.join('\n')
    try {
      if (sameJson(toml.parse(text), expected)) return text
    } catch {
      // Falls through to the error below.
    }
  }
  throw new Error('its place in the config file has a layout Guard cannot edit safely')
}

function isTableHeader(line: string, path: string[]): boolean {
  if (!/^\s*\[[^[]/.test(line)) return false
  try {
    return sameJson(
      toml.parse(line),
      path.reduceRight<Json>((inner, key) => ({ [key]: inner }), {}),
    )
  } catch {
    return false
  }
}

/** Index after the value that starts at `start`, which may span several lines. */
function endOfValue(lines: string[], start: number): number {
  if (!/^\s*[^\s#=]+.*=/.test(lines[start] as string)) return start + 1
  for (let end = start + 1; end <= lines.length; end++) {
    try {
      toml.parse(lines.slice(start, end).join('\n'))
      return end
    } catch {
      // The value continues on the next line.
    }
  }
  return start + 1
}
