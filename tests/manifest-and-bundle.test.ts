/**
 * Bundle manifest, Cordis patch, locale metadata, and compiled `dist/client.js` verification.
 */
import { readFile } from 'node:fs/promises'
import vm from 'node:vm'
import { createAssistantMessage, createToolResultMessage, createUserMessage } from '@deepseek-ai/dsh-llm'
import type { ToolCallId } from '@deepseek-ai/dsh-llm'
import { describe, expect, it } from 'vitest'
import clientPlugin, { bindPillPreferences, watchRelayChanges } from '../src/client/index.js'
import {
  createClientRemoteFacade,
  createStarapiClientApi,
  readSettingsRemoteFace,
  readStarapiRemoteFace,
} from '../src/client/remote.js'
import { evaluateRecordContinuity } from '../src/antigravity/session/session-coordinator.js'
import type { EvaluatedRecord } from '../src/antigravity/session/session-coordinator.js'
import {
  coreMessages,
  corePrefixHash,
  coreSkeletonPrefixHash,
  developerMessageDigests,
  hasCompactionCheckpoint,
  isRetirableInjectedMessage,
  outputHash,
  prefixHash,
  ROUTE_FINGERPRINT_VERSION,
  routeBaseFingerprint,
  routeFingerprint,
  routeSystemFingerprint,
} from '../src/antigravity/session/session-reuse.js'
import { isAuxiliaryUserInjection, isCompactionCheckpointKind } from '../src/antigravity/session/transcript.js'

const readRel = (rel: string) => readFile(new URL(rel, import.meta.url), 'utf8')

describe('v2.0.0 manifest & compiled bundle integrity', () => {
  it('preserves @alvinlui-hk/dsh-starapi package identity and exports built dist entries', async () => {
    const manifest = JSON.parse(await readRel('../package.json'))
    expect(manifest.name).toBe('@alvinlui-hk/dsh-starapi')
    const lock = JSON.parse(await readRel('../package-lock.json'))
    expect(manifest.version).toMatch(/^\d+\.\d+\.\d+(?:-[\w.-]+)?$/)
    expect(lock.version).toBe(manifest.version)
    expect(lock.packages[''].version).toBe(manifest.version)
    expect(manifest.engines.dsh).toBe('>=0.3.0-rc.2 <1.0.0-0')
    expect(manifest.peerDependencies['@deepseek-ai/cordis']).toBe('>=4.2.0 <5.0.0-0')
    expect(manifest.peerDependencies['@deepseek-ai/dsh-llm']).toBe('>=0.3.0-rc.2 <1.0.0-0')
    expect(manifest.peerDependencies['@deepseek-ai/dsh-attachment']).toBe('>=0.3.0-rc.2 <1.0.0-0')
    expect(manifest.peerDependencies['@deepseek-ai/dsh-subprocess']).toBe('>=0.3.0-rc.2 <1.0.0-0')
    expect(manifest.peerDependencies['@deepseek-ai/dsh-typert-protocol']).toBe('>=0.3.0-rc.2 <1.0.0-0')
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

  it('waits for saved preferences before allowing the composer to read balances', async () => {
    let enabled = false
    const handlers = new Map<string, (ns?: string) => void>()
    const api = createStarapiClientApi({ get: () => ({ getAllStates: async () => ({ usagePillEnabled: enabled, usagePollMinutes: 7 }) }) })
    const off = bindPillPreferences({ $on: (name, handler) => {
      handlers.set(name, handler)
      return () => { handlers.delete(name) }
    } }, api)
    expect(api.getPillConfig().enabled).toBe(false)
    await new Promise((done) => setTimeout(done, 0))
    expect(api.getPillConfig()).toEqual({ enabled: false, pollMinutes: 7 })
    enabled = true
    handlers.get('settings/document-updated')!('include:starapi')
    await new Promise((done) => setTimeout(done, 0))
    expect(api.getPillConfig()).toEqual({ enabled: true, pollMinutes: 7 })
    off()
    expect(handlers.size).toBe(0)
  })

  it('does not re-enable a disabled composer after a delayed bootstrap response', async () => {
    let complete!: (value: unknown) => void
    const initial = new Promise((resolve) => { complete = resolve })
    const api = createStarapiClientApi({ get: () => ({ getAllStates: () => initial }) })
    const read = api.getAllStates()
    api.setPillConfig({ enabled: false, pollMinutes: 0 })
    complete({ usagePillEnabled: true, usagePollMinutes: 5 })
    await read
    expect(api.getPillConfig()).toEqual({ enabled: false, pollMinutes: 0 })
  })

  it('invalidates relay views for relevant profile and credential events only and disposes listeners', () => {
    const handlers = new Map<string, (ns?: string) => void>()
    let calls = 0
    const off = watchRelayChanges({ $on: (name, handler) => {
      handlers.set(name, handler)
      return () => { handlers.delete(name) }
    } }, () => { calls++ })
    handlers.get('settings/document-updated')!('include:other')
    handlers.get('credentials/reference-updated')!('OTHER_API_KEY')
    expect(calls).toBe(0)
    handlers.get('settings:updated')!('starapi')
    handlers.get('settings/document-updated')!('include:starapi')
    handlers.get('credentials/reference-updated')!('STARAPI_CODEX_API_KEY')
    handlers.get('credentials/reference-updated')!('RC_CLAUDE_API_KEY')
    expect(calls).toBe(4)
    off()
    expect(handlers.size).toBe(0)
  })

  it('resolves colon (DSH 0.4+) and dot (DSH 0.3.x) remote services without un-injected property reads', async () => {
    expect(clientPlugin.inject).toEqual(['slots', 'remote'])

    // 1. DSH 0.4.x+ / Cordis 4.3+ strict mode (colon keys only, no P19 dot shim, reading ctx.remote.settings throws)
    const colonStarapi = {
      getAllStates: async () => ({
        groups: {},
        hiddenModels: ['starapi-claude/claude-opus-5-5'],
        usagePillEnabled: true,
        usagePollMinutes: 5,
      }),
    }
    let mountedSettings: { describe: () => Promise<unknown>; mutate: () => Promise<unknown> } | undefined
    const strict04Ctx = {
      get(name: string) {
        if (name === 'remote:starapi') return colonStarapi
        if (name === 'remote:settings') return mountedSettings
        return undefined
      },
      remote: {
        get settings(): never {
          throw new Error('cannot get property "remote:settings" without inject')
        },
      },
    }

    expect(readStarapiRemoteFace(strict04Ctx)).toBe(colonStarapi)
    expect(readSettingsRemoteFace(strict04Ctx)).toBeUndefined()

    const api04 = createStarapiClientApi(strict04Ctx)
    const states04 = await api04.getAllStates()
    expect(states04.hiddenModels).toEqual(['starapi-claude/claude-opus-5-5'])

    // Late-mounted remote:settings resolves cleanly through createClientRemoteFacade without throwing
    setTimeout(() => {
      mountedSettings = {
        describe: async () => ({ ok: true, value: { entries: [] } }),
        mutate: async () => ({ ok: true, value: {} }),
      }
    }, 20)
    const facade04 = createClientRemoteFacade(strict04Ctx)
    await expect(facade04.settings!.describe()).resolves.toEqual({ ok: true, value: { entries: [] } })

    // 2. DSH 0.3.x fallback (legacy dot keys only)
    const dotStarapi = {
      getAllStates: async () => ({
        groups: {},
        hiddenModels: [],
        usagePillEnabled: false,
        usagePollMinutes: 10,
      }),
    }
    const dotSettings = {
      describe: async () => ({ entries: ['dot'] }),
      mutate: async () => ({ mutated: true }),
    }
    const legacy03Ctx = {
      get(name: string) {
        if (name === 'remote.starapi') return dotStarapi
        if (name === 'remote.settings') return dotSettings
        return undefined
      },
    }
    expect(readStarapiRemoteFace(legacy03Ctx)).toBe(dotStarapi)
    expect(readSettingsRemoteFace(legacy03Ctx)).toBe(dotSettings)
    const facade03 = createClientRemoteFacade(legacy03Ctx)
    await expect(facade03.settings!.describe()).resolves.toEqual({ entries: ['dot'] })
  })

  it('recognizes DSH 0.4 spine-checkpoint/spine-fold compaction and resets cleanly on cross-provider tool switchback', () => {
    for (const kind of ['compact-checkpoint', 'spine-checkpoint', 'spine-fold']) {
      expect(isCompactionCheckpointKind(kind)).toBe(true)
      const checkpointMsg = createUserMessage({
        content: [{ type: 'text', text: `[${kind}]` }],
        source: { kind, form: 'snapshot' } as never,
      })
      expect(isAuxiliaryUserInjection(checkpointMsg)).toBe(true)
      expect(isRetirableInjectedMessage(checkpointMsg)).toBe(false)
      expect(hasCompactionCheckpoint([checkpointMsg])).toBe(true)
    }

    // Cross-provider tool switchback: Turn 1 on antigravity-acp -> Turn 2 on starapi-claude with tool call -> Turn 3 back to antigravity-acp
    const u1 = createUserMessage({
      content: [{ type: 'text', text: 'hello agy' }],
      source: { kind: 'user' },
    })
    const a1Blocks = [{ type: 'text' as const, text: 'hi from agy' }]
    const a1 = createAssistantMessage({
      content: a1Blocks,
      source: { provider: 'antigravity-acp', model: 'gemini-4-carbon' },
    })
    const baseOpts = {
      provider: 'antigravity-acp',
      model: 'gemini-4-carbon',
      system: 'sys',
      messages: [u1],
    }
    const core = coreMessages([u1])
    const record: EvaluatedRecord = {
      sessionId: 'agy-sess-1',
      cwd: '/repo',
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      route: routeFingerprint(baseOpts),
      routeBase: routeBaseFingerprint(baseOpts),
      routeSystem: routeSystemFingerprint(baseOpts),
      sentCount: 1,
      sentHash: prefixHash([u1], 1),
      coreSentCount: core.length,
      coreSentHash: corePrefixHash(core, core.length),
      coreSkeletonHash: coreSkeletonPrefixHash(core, core.length),
      sentDeveloperDigests: developerMessageDigests([u1]),
      outputHash: outputHash(a1Blocks),
      updatedAt: Date.now(),
    }

    const u2 = createUserMessage({
      content: [{ type: 'text', text: 'run tool on other provider' }],
      source: { kind: 'user' },
    })
    const callId = 'call-foreign-1' as ToolCallId
    const aForeign1 = createAssistantMessage({
      content: [{ type: 'tool-call', id: callId, name: 'read', arguments: '{}' }],
      source: { provider: 'starapi-claude', model: 'claude-opus-5-5' },
    })
    const tForeign = createToolResultMessage({
      callId,
      content: [{ type: 'text', text: 'ok' }],
      isError: false,
    })
    const aForeign2 = createAssistantMessage({
      content: [{ type: 'text', text: 'done on starapi-claude' }],
      source: { provider: 'starapi-claude', model: 'claude-opus-5-5' },
    })
    const u3 = createUserMessage({
      content: [{ type: 'text', text: 'back to agy' }],
      source: { kind: 'user' },
    })

    const verdict = evaluateRecordContinuity(
      record,
      {
        ...baseOpts,
        messages: [u1, a1, u2, aForeign1, tForeign, aForeign2, u3],
      },
      '/repo',
    )
    expect(verdict.ok).toBe(false)
    if (!verdict.ok) {
      expect(verdict.kind).toBe('reset-fresh')
    }
  })
})
