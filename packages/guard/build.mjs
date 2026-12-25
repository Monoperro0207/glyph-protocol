import { readFileSync, writeFileSync } from 'node:fs'
import { createRequire } from 'node:module'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { build } from 'esbuild'

/** Lets esbuild drop the parts of these packages Guard does not use. */
const unusedPartsAreSafeToDrop = {
  name: 'no-side-effects',
  setup(build) {
    build.onResolve({ filter: /^(@glyphp\/|@noble\/|ajv|zod|\.\/json-schema-validator)/ }, async (args) => {
      if (args.pluginData === 'resolved') return undefined
      const { path, errors } = await build.resolve(args.path, {
        kind: args.kind,
        importer: args.importer,
        resolveDir: args.resolveDir,
        pluginData: 'resolved',
      })
      return { path, errors, sideEffects: false }
    })
  },
}

/**
 * Guard ships as one file with no dependencies: `guard on` copies it next to
 * the frozen servers, and every start runs that copy instead of downloading
 * anything.
 */
export function buildGuard(outfile) {
  const { version } = JSON.parse(readFileSync(new URL('./package.json', import.meta.url), 'utf8'))
  return build({
    entryPoints: [fileURLToPath(new URL('./src/cli.ts', import.meta.url))],
    outfile,
    bundle: true,
    platform: 'node',
    target: 'node20',
    format: 'esm',
    plugins: [unusedPartsAreSafeToDrop],
    legalComments: 'eof',
    define: { GUARD_VERSION: JSON.stringify(version) },
    banner: {
      js: [
        '#!/usr/bin/env node',
        '// Third-party licences: see THIRD-PARTY-LICENSES.txt in the @glyphp/guard package.',
        "import { createRequire as __createRequire } from 'node:module';",
        'const require = __createRequire(import.meta.url);',
      ].join('\n'),
    },
  })
}

/** The licences of the code inside the bundle ask to travel with it. */
function writeLicenses(outfile) {
  const guard = createRequire(import.meta.url)
  const core = createRequire(guard.resolve('@glyphp/core'))
  const texts = [
    ['@iarna/toml', join(dirname(guard.resolve('@iarna/toml')), 'LICENSE')],
    ['@noble/ed25519', join(dirname(core.resolve('@noble/ed25519')), 'LICENSE')],
  ].map(([name, file]) => `${name}\n\n${readFileSync(file, 'utf8')}`)
  writeFileSync(outfile, texts.join('\n---\n\n'))
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dist = fileURLToPath(new URL('./dist/', import.meta.url))
  await buildGuard(join(dist, 'guard.mjs'))
  writeLicenses(join(dist, 'THIRD-PARTY-LICENSES.txt'))
}
