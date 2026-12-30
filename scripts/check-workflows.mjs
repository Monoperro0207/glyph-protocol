/**
 * Fails when a workflow runs an action that is not pinned to a commit, or when
 * its default token can write. A tag or branch can be moved to other code, and
 * write access belongs to the one job that needs it.
 *
 * Usage: node scripts/check-workflows.mjs [workflow-directory]
 */
import { readdir, readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const dir = process.argv[2] ?? fileURLToPath(new URL('../.github/workflows', import.meta.url))

// `uses:` as a block key or inside a flow mapping, quoted or not.
const USES = /(?:^\s*(?:-\s+)?|[{,]\s*)["']?uses["']?\s*:\s*["']?([^\s"',}]*)/g
// Local actions, container images by digest, and actions by full commit SHA.
const PINNED = /^(?:\.\/.*|docker:\/\/.+@sha256:[0-9a-f]{64}|[^@]+@[0-9a-f]{40})$/

function problems(file, text) {
  const found = []
  const lines = text.split(/\r?\n/).map((line) => line.replace(/(^|\s)#.*$/, ''))

  lines.forEach((line, i) => {
    for (const [, action] of line.matchAll(USES)) {
      if (!PINNED.test(action)) {
        found.push(`${file}:${i + 1}: '${action}' is not pinned to a 40-character commit SHA`)
      }
    }
  })

  const start = lines.findIndex((line) => /^["']?permissions["']?\s*:/.test(line))
  if (start === -1) {
    found.push(`${file}: no top-level permissions, so jobs get the repository default`)
    return found
  }
  const rest = lines.slice(start + 1)
  const end = rest.findIndex((line) => /^\S/.test(line))
  const block = [lines[start], ...rest.slice(0, end === -1 ? rest.length : end)]
  block.forEach((line, i) => {
    if (/\bwrite(?:-all)?\b/.test(line)) {
      found.push(`${file}:${start + i + 1}: write permission at the top level; grant it per job`)
    }
  })
  return found
}

const files = (await readdir(dir)).filter((name) => /\.ya?ml$/.test(name)).sort()
if (files.length === 0) throw new Error(`no workflows found in ${dir}`)

const found = []
for (const name of files) found.push(...problems(name, await readFile(join(dir, name), 'utf8')))

if (found.length > 0) {
  console.error(found.join('\n'))
  process.exit(1)
}
console.log(`${files.length} workflows: actions pinned, no top-level write permissions`)
