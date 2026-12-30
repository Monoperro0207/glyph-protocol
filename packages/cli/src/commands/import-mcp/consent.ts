import { safeText } from '../../terminal-safe.js'
import type { McpServerConfig } from './types.js'

/** Puts a question to the user and returns what they typed. */
export type Ask = (question: string) => Promise<string>

/** One argument as typed data: quoted, so boundaries show, and terminal-safe. */
const quoted = (value: string): string => safeText(JSON.stringify(value))

/**
 * One variable for the prompt. Its value is shown, since many of them decide
 * what runs (`NODE_OPTIONS`, `npm_config_registry`, `GIT_SSH_COMMAND`...),
 * unless its name or a URL with credentials says it is a secret. Names with
 * other characters are always shown: bash runs `BASH_FUNC_x%%` as code.
 */
function variable([name, value]: [string, string]): string {
  const secret =
    /^\w+$/.test(name) &&
    /token|secret|passw(or)?d|credential|(api|private|access)_?key|(^|_)(key|pass|pwd|auth)$/i.test(
      name,
    )
  const hidden = secret || /:\/\/[^/\s]*@/.test(value)
  return `${safeText(name)}=${hidden ? '(hidden)' : quoted(value)}`
}

/**
 * Shows the command an import is about to run and, when it comes from a config
 * file in the current directory, requires the user's consent for it: that file
 * belongs to whoever wrote the repository. Throws when the command must not
 * run. Secrets in environment variables are not printed.
 */
export async function requireConsent(
  config: McpServerConfig,
  allowProjectServers: boolean | undefined,
  ask: Ask | undefined,
): Promise<void> {
  if (config.transport.kind !== 'stdio') return
  const { command, args = [], env = {} } = config.transport
  const id = `${safeText(config.source)}/${safeText(config.name)}`

  if (!config.projectLocal) {
    console.log(`[glyph] running ${id}: ${[command, ...args].map(quoted).join(' ')}`)
    return
  }

  console.log(
    [
      `[glyph] ${id} is defined by a config file in the current directory, not by your own settings.`,
      `  file:    ${safeText(config.configFile)}`,
      `  command: ${quoted(command)}`,
      `  args:    ${args.map(quoted).join(' ') || '(none)'}`,
      `  env:     ${Object.entries(env).map(variable).join('\n           ') || '(none)'}`,
    ].join('\n'),
  )
  if (allowProjectServers) return
  if (!ask) {
    throw new Error(
      'not run: a command from a project-local config needs your consent. ' +
        'Review it, then run the import in a terminal or pass --allow-project-servers.',
    )
  }
  const answer = (await ask('Run this command on your machine? [y/N] ')).trim().toLowerCase()
  if (answer !== 'y' && answer !== 'yes') {
    throw new Error('not run: command from a project-local config not approved')
  }
}
