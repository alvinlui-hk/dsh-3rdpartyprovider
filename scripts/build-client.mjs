/**
 * Bundle `src/client/index.tsx` into a single-file DSH `window.__ModuleLoader__.load`
 * browser artifact (`dist/client.js`) via rolldown.
 * Externalizes `react` and `react/jsx-runtime` (provided by the DSH Web shell's React 19
 * module table; dsh-provider-ui 1.x imports the automatic JSX runtime) and asserts zero
 * `node:*` imports.
 */
import { mkdirSync, writeFileSync } from 'node:fs'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { rolldown } from 'rolldown'

const root = join(dirname(fileURLToPath(import.meta.url)), '..')
const entry = join(root, 'src', 'client', 'index.tsx')
const outFile = join(root, 'dist', 'client.js')

const bundle = await rolldown({
  input: entry,
  external: ['react', 'react/jsx-runtime'],
  platform: 'browser',
  transform: {
    jsx: { runtime: 'classic' },
  },
})

const { output } = await bundle.generate({
  format: 'cjs',
  exports: 'auto',
})
await bundle.close()

const chunk = output.find((item) => item.type === 'chunk')
if (!chunk) throw new Error('rolldown failed to emit client chunk')

if (/require\(["']node:/.test(chunk.code)) {
  throw new Error('Client bundle must not import any Node built-in module (node:*)')
}

const wrapped = [
  '/* Generated from src/client/index.tsx via scripts/build-client.mjs */',
  'window.__ModuleLoader__.load({',
  "  id: '@alvinlui-hk/dsh-starapi',",
  '  factory: (require) => {',
  '    const exports = {};',
  '    const module = { exports };',
  '    const __optionalRequire = (id) => { try { return require(id); } catch { return undefined; } };',
  chunk.code,
  '    const plugin = module.exports && module.exports.__esModule ? module.exports.default : module.exports;',
  '    if (plugin && typeof plugin.__setOptionalRequire === "function") plugin.__setOptionalRequire(__optionalRequire);',
  '    return plugin;',
  '  },',
  '});',
  '',
].join('\n')

mkdirSync(dirname(outFile), { recursive: true })
writeFileSync(outFile, wrapped, 'utf8')
console.log(`Built ${outFile} (${Buffer.byteLength(wrapped, 'utf8')} bytes)`)
