#!/usr/bin/env node
import { createRequire } from 'node:module'
import { runAuditList } from './commands/audit.js'
import { runDiffCard } from './commands/diff.js'
import { ALL_CLIENT_IDS } from './commands/import-mcp/clients/index.js'
import { runImportMcp } from './commands/import-mcp/index.js'
import type { ClientId } from './commands/import-mcp/types.js'
import { runInit } from './commands/init.js'
import { runInspect } from './commands/inspect.js'
import { runKeysInit, runKeysList, runKeysRevoke, runKeysRotate } from './commands/keys.js'
import { runManifestVerify } from './commands/manifest.js'
import { runPinsApprove, runPinsList, runPinsRevoke } from './commands/pins.js'
import { runVerify } from './commands/verify.js'
import { safeReport, safeText } from './terminal-safe.js'

const HELP = `glyph — Glyph Protocol CLI

usage:
  glyph inspect <url> [glyph]    show a server's lexicon, or one glyph card
                                 flags: --token <bearer-token>
  glyph verify <file|url>        verify a glyph card's signature and content hash
  glyph diff-card <old> <new>    classify how two glyph cards differ; exits 1 on a
                                 breaking change
                                 flags: --strict (exit 1 on any change, including
                                        rewritten descriptions)
  glyph pins list                list every pinned tool and its status
  glyph approve <card>           approve a card after review (writes a pin and
                                 drops the tool's parked update from the queue)
                                 flags: --reinstate, --file <pin-store-path>,
                                        --queue <pending-audit-store-path>
  glyph revoke <tool>            revoke a previously approved tool (and drop its
                                 parked update from the queue)
                                 flags: --reason <text>, --file <pin-store-path>,
                                        --queue <pending-audit-store-path>
  glyph audit list               list tool updates parked awaiting audit
                                 flags: --queue <pending-audit-store-path>
                                        (--file is accepted as an alias),
                                        --pins <pin-store-path>
  glyph manifest verify <src>    verify an update manifest's signature
  glyph init [dir]               scaffold a new Glyph project
                                 flags: --profile <production-server|agent-ts|mcp-bridge|
                                                   openapi-wrapper|python-client|local-dev>
                                 (prompts interactively on a TTY when --profile is omitted)
  glyph import mcp               auto-map MCP servers from a client config or manual target
                                 flags: --from <claude-desktop|cursor|codex|openclaw|hermes-agent>,
                                        --pick, --command <stdio>, --url <http>, --bearer-token,
                                        --output <dir>, --port-base <n>, --timeout-ms <n>, --dry-run,
                                        --approve-changes (accept tools that differ from the
                                        ones approved in an earlier import)
                                 (interactive when no --from / --command / --url is passed)
  glyph keys init                generate the first keypair + registry
                                 flags: --file <path> (defaults to keys.json),
                                        --server-id <id>
  glyph keys rotate              rotate the active key — requires the previous
                                 private key via --previous-private-key <hex>
  glyph keys revoke <fingerprint>
                                 revoke a key (cannot be the active one)
                                 flags: --active-private-key <hex>, --reason <text>
  glyph keys list                show the registry contents
  glyph --version
  glyph --help

Pins are stored at ~/.glyph/pins.json and parked updates at
~/.glyph/pending-audits.json by default. Use --file / --pins and --queue to
point at a project-local store. Both files are safe to share with a running
agent: every write takes a lock file next to the store (<file>.lock).

Key registry is stored at ./keys.json by default. See RFC-0001 for details.`

const argv = process.argv.slice(2)
const [command, ...args] = argv

/** Parses --flag and --flag value pairs out of args, returning the rest. */
function parseFlags(
  raw: string[],
  withValue: string[] = [],
): { rest: string[]; flags: Record<string, string | boolean> } {
  const flags: Record<string, string | boolean> = {}
  const rest: string[] = []
  for (let i = 0; i < raw.length; i++) {
    const token = raw[i]!
    if (token.startsWith('--')) {
      const name = token.slice(2)
      if (withValue.includes(name)) {
        const value = raw[++i]
        if (value === undefined) fail(`--${name} requires a value`)
        flags[name] = value
      } else {
        flags[name] = true
      }
    } else {
      rest.push(token)
    }
  }
  return { rest, flags }
}

try {
  switch (command) {
    case 'inspect': {
      const { rest, flags } = parseFlags(args, ['token'])
      if (!rest[0]) fail('inspect requires a server URL')
      print(await runInspect(rest[0]!, rest[1], flags.token as string | undefined))
      break
    }
    case 'verify': {
      if (!args[0]) fail('verify requires a file path or URL')
      const { ok, report } = await runVerify(args[0])
      print(report)
      process.exit(ok ? 0 : 1)
      break
    }
    case 'diff-card': {
      const { rest, flags } = parseFlags(args)
      if (!rest[0] || !rest[1]) {
        fail('diff-card requires two card sources (file or URL)')
      }
      const { ok, report } = await runDiffCard(rest[0]!, rest[1]!, {
        strict: Boolean(flags.strict),
      })
      print(report)
      process.exit(ok ? 0 : 1)
      break
    }
    case 'pins': {
      const { rest, flags } = parseFlags(args, ['file'])
      const sub = rest[0]
      if (sub !== 'list') fail('pins list is the only subcommand for now')
      const { ok, report } = await runPinsList({
        file: flags.file as string | undefined,
      })
      print(report)
      process.exit(ok ? 0 : 1)
      break
    }
    case 'approve': {
      const { rest, flags } = parseFlags(args, ['file', 'queue'])
      if (!rest[0]) fail('approve requires a card source (file or URL)')
      const { ok, report } = await runPinsApprove(rest[0]!, {
        file: flags.file as string | undefined,
        queueFile: flags.queue as string | undefined,
        reinstate: Boolean(flags.reinstate),
      })
      print(report)
      process.exit(ok ? 0 : 1)
      break
    }
    case 'revoke': {
      const { rest, flags } = parseFlags(args, ['file', 'reason', 'queue'])
      if (!rest[0]) fail('revoke requires a tool name')
      const { ok, report } = await runPinsRevoke(rest[0]!, {
        file: flags.file as string | undefined,
        queueFile: flags.queue as string | undefined,
        reason: flags.reason as string | undefined,
      })
      print(report)
      process.exit(ok ? 0 : 1)
      break
    }
    case 'audit': {
      const { rest, flags } = parseFlags(args, ['file', 'pins', 'queue'])
      const sub = rest[0]
      if (sub !== 'list') fail('audit list is the only subcommand for now')
      if (flags.queue && flags.file && flags.queue !== flags.file) {
        fail('audit list: --queue and --file both name the queue file; pass only one')
      }
      const { ok, report } = await runAuditList({
        file: (flags.queue ?? flags.file) as string | undefined,
        pinsFile: flags.pins as string | undefined,
      })
      print(report)
      process.exit(ok ? 0 : 1)
      break
    }
    case 'manifest': {
      const sub = args[0]
      if (sub !== 'verify') fail('manifest verify is the only subcommand')
      if (!args[1]) fail('manifest verify requires a file path or URL')
      const { ok, report } = await runManifestVerify(args[1])
      print(report)
      process.exit(ok ? 0 : 1)
      break
    }
    case 'init': {
      const { rest, flags } = parseFlags(args, ['profile'])
      const dir = rest[0] ?? '.'
      let profile = flags.profile as
        | 'local-dev'
        | 'production-server'
        | 'agent-ts'
        | 'mcp-bridge'
        | 'openapi-wrapper'
        | 'python-client'
        | 'consumer-agent'
        | undefined
      // Interactive picker — only when the caller didn't pass --profile
      // AND stdin is an actual TTY (so CI/scripted use keeps the default).
      if (!profile && process.stdin.isTTY) {
        const { promptInitProfile } = await import('./commands/init.js')
        profile = await promptInitProfile()
      }
      console.log(await runInit(dir, { profile }))
      break
    }
    case 'import': {
      const sub = args[0]
      if (sub !== 'mcp') fail('import mcp is the only subcommand for now')
      const { flags } = parseFlags(args.slice(1), [
        'from',
        'command',
        'url',
        'bearer-token',
        'output',
        'port-base',
        'timeout-ms',
        'name',
      ])
      const from = flags.from as string | undefined
      if (from && !ALL_CLIENT_IDS.includes(from as ClientId)) {
        fail(`--from must be one of: ${ALL_CLIENT_IDS.join(', ')}`)
      }
      const manualCommand = flags.command as string | undefined
      const manualUrl = flags.url as string | undefined
      const manual =
        manualCommand || manualUrl
          ? {
              command: manualCommand,
              url: manualUrl,
              bearerToken: flags['bearer-token'] as string | undefined,
              name: flags.name as string | undefined,
            }
          : undefined
      const portBase = flags['port-base'] ? Number(flags['port-base'] as string) : 3100
      const timeoutMs = flags['timeout-ms'] ? Number(flags['timeout-ms'] as string) : 10_000
      if (!Number.isFinite(portBase) || portBase < 1 || portBase > 65535) {
        fail(`--port-base must be a valid port`)
      }
      if (!Number.isFinite(timeoutMs) || timeoutMs < 100) {
        fail(`--timeout-ms must be ≥ 100`)
      }
      const result = await runImportMcp({
        from: from as ClientId | undefined,
        pick: Boolean(flags.pick),
        manual,
        options: {
          output: (flags.output as string | undefined) ?? 'glyph-imports',
          portBase,
          dryRun: Boolean(flags['dry-run']),
          timeoutMs,
          approveChanges: Boolean(flags['approve-changes']),
        },
      })
      if (!flags['dry-run']) {
        console.log(
          `\n[glyph] done — ${result.imported.length} imported, ${result.skipped.length} skipped.`,
        )
        if (result.imported.length === 0) process.exit(1)
      }
      break
    }
    case 'keys': {
      const { rest, flags } = parseFlags(args, [
        'file',
        'server-id',
        'previous-private-key',
        'active-private-key',
        'reason',
      ])
      const sub = rest[0]
      const file = (flags.file as string | undefined) ?? './keys.json'
      if (sub === 'init') {
        const { ok, report } = await runKeysInit({
          file,
          serverId: flags['server-id'] as string | undefined,
        })
        print(report)
        process.exit(ok ? 0 : 1)
      }
      if (sub === 'rotate') {
        const previousPrivateKey = flags['previous-private-key'] as string | undefined
        if (!previousPrivateKey) {
          fail('keys rotate requires --previous-private-key <hex>')
        }
        const { ok, report } = await runKeysRotate({
          file,
          previousPrivateKey,
        })
        print(report)
        process.exit(ok ? 0 : 1)
      }
      if (sub === 'revoke') {
        const fingerprint = rest[1]
        if (!fingerprint) fail('keys revoke requires a fingerprint')
        const activePrivateKey = flags['active-private-key'] as string | undefined
        if (!activePrivateKey) {
          fail('keys revoke requires --active-private-key <hex>')
        }
        const { ok, report } = await runKeysRevoke(fingerprint, {
          file,
          activePrivateKey,
          reason: flags.reason as string | undefined,
        })
        print(report)
        process.exit(ok ? 0 : 1)
      }
      if (sub === 'list') {
        const { ok, report } = await runKeysList({ file })
        print(report)
        process.exit(ok ? 0 : 1)
      }
      fail('keys <init|rotate|revoke|list>')
      break
    }
    case '--version':
    case '-v':
      console.log(createRequire(import.meta.url)('../package.json').version)
      break
    case '--help':
    case '-h':
    case undefined:
      console.log(HELP)
      break
    default:
      fail(`unknown command: ${command}`)
  }
} catch (err) {
  // Error messages can quote card names, server responses or store contents.
  console.error(`glyph: ${safeText(err instanceof Error ? err.message : String(err))}`)
  process.exit(1)
}

/**
 * Prints a command report. Untrusted fields are already escaped by each
 * command; this escapes any terminal control left in the report as a whole,
 * keeping the report's own line breaks.
 */
function print(report: string): void {
  console.log(safeReport(report))
}

function fail(message: string): never {
  console.error(`glyph: ${safeText(message)}\n`)
  console.error(HELP)
  process.exit(2)
}
