/**
 * Bundle manifest, Cordis patch, locale metadata, and compiled `dist/client.js` verification.
 */
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { describe, expect, it } from 'vitest'

const readRel = (rel: string) => readFile(new URL(rel, import.meta.url), 'utf8')

describe('v2.0.0 manifest & compiled bundle integrity', () => {
  it('preserves @alvinlui-hk/dsh-starapi package identity and exports built dist entries', async () => {
    const manifest = JSON.parse(await readRel('../package.json'))
    expect(manifest.name).toBe('@alvinlui-hk/dsh-starapi')
    expect(manifest.version).toBe('2.5.0')
    expect(manifest.engines.dsh).toBe('^0.3.0-rc.2')
    expect(manifest.displayName).toBe('3rdPartyProvider')
    expect(manifest.exports['.']).toBe('./dist/index.js')
    expect(manifest.exports['./client']).toBe('./dist/client.js')
    expect(manifest.exports['./icon']).toBe('./icon.svg')
    expect(manifest.exports['./locale/*.json']).toBe('./locale/*.json')
    expect(manifest.dsh.bundle.patch).toBe('./cordis.patch.yml')
    expect(manifest.dsh.client.inject).toEqual([
      '@deepseek-ai/dsh-client-ui-settings',
      '@deepseek-ai/dsh-client-ui-model-selection',
      '@deepseek-ai/dsh-api-remotes',
    ])

    const patch = await readRel('../cordis.patch.yml')
    expect(patch).toMatch(/id:\s*starapi\s+name:\s*'@alvinlui-hk\/dsh-starapi'/)

    for (const lang of ['zh', 'en']) {
      const locale = JSON.parse(await readRel(`../locale/${lang}.json`))
      expect(locale.meta.title).toBe('3rdPartyProvider for DSH')
      expect(locale.meta.description).toMatch(/StarAPI Claude/)
      expect(locale.meta.description).toMatch(/RC Codex/)
    }
  })

  it('emits a valid browser client artifact with zero node:* dependencies and expected ModuleLoader id', async () => {
    const clientCode = await readRel('../dist/client.js')
    expect(clientCode).not.toMatch(/require\(["']node:/)

    let loadedSpec: { id?: string; factory?: (req: (id: string) => unknown) => unknown } | undefined
    const sandbox = {
      window: {
        __ModuleLoader__: {
          load(spec: { id?: string; factory?: (req: (id: string) => unknown) => unknown }) {
            loadedSpec = spec
          },
        },
      },
      console,
      setTimeout,
      clearTimeout,
    }
    vm.runInNewContext(clientCode, sandbox, { filename: 'dist/client.js' })
    expect(loadedSpec?.id).toBe('@alvinlui-hk/dsh-starapi')
    expect(typeof loadedSpec?.factory).toBe('function')
  })
})
