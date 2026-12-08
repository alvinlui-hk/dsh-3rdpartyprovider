/**
 * Regression tests for the v2.0.0 hiddenModels live-sync fix:
 * - `loader/volatile-update` fires while the Settings save still holds the profile writer lock,
 *   so `llm-pi-ai` writes must retry lock timeouts and the sync must be deferred/debounced.
 * - One failing provider route must not block the other three.
 * - Client RPC failures caused by the DSH session (401/403) map to `[UNAUTHORIZED]`.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PiAiProviderBackend, RETRYABLE_EDIT_ERROR } from '../src/core/backend.js'
import type { HostContextLike, ProviderBackend } from '../src/core/backend.js'
import { CatalogStore } from '../src/core/catalog-store.js'
import { ThirdPartyController, VOLATILE_SYNC_DELAY_MS } from '../src/core/controller.js'
import { claudeContextWindow, FAMILIES } from '../src/core/families.js'
import type { FamilyDefinition, StoredModelLike, StoredProviderProfile } from '../src/core/families.js'
import { liveHostConfig } from '../src/settings.js'
import { normalizeRemoteError } from '../src/client/remote.js'
import { decodeCodedError, GROUP_IDS } from '../src/shared/rpc-contract.js'

const LOCK_TIMEOUT = 'atomic-write: timed out waiting for the writer lock at C:\\p\\package.json.lock'

const credentials = {
  describe: async () => ({ configured: true }),
  resolve: async () => ({}),
  set: async () => {},
  unset: async () => {},
}

function piAiHarness(failures: string[]) {
  const entry = { options: { id: 'llm-pi-ai', config: { providers: {} as Record<string, StoredProviderProfile> } } }
  let attempts = 0
  const editor = {
    entries: () => [entry],
    edit: async (_target: unknown, change: (cur: Record<string, unknown>) => Record<string, unknown>) => {
      attempts++
      const failure = failures.shift()
      if (failure !== undefined) throw new Error(failure)
      entry.options.config = change(structuredClone(entry.options.config)) as typeof entry.options.config
    },
  }
  const ctx = {
    get: (name: string) => (name === 'configEditor' ? editor : undefined),
    credentials,
  } as unknown as HostContextLike
  return { backend: new PiAiProviderBackend(ctx), entry, attempts: () => attempts }
}

const efforts = { low: 'low', medium: 'medium', high: 'high' }

function profiles(): Record<string, StoredProviderProfile> {
  const claudeModel = (id: string): StoredModelLike => ({ id, name: id, contextWindow: claudeContextWindow(id), maxTokens: 128_000, reasoningEfforts: efforts })
  const respModel = (id: string): StoredModelLike => ({ id, name: id, contextWindow: 272_000, maxTokens: 128_000, reasoningEfforts: efforts })
  const grokModel = (id: string): StoredModelLike => ({ id, name: id, contextWindow: 500_000, input: ['text', 'image'], reasoningEfforts: efforts })
  return {
    'starapi-claude': {
      api: 'anthropic-messages',
      baseURL: 'https://www.starapi.io',
      compat: { forceAdaptiveThinking: true, allowEmptySignature: true, supportsTemperature: false },
      models: [claudeModel('claude-opus-5-5'), claudeModel('claude-sonnet-5-5')],
    },
    'starapi-codex': { api: 'openai-responses', baseURL: 'https://www.starapi.io/v1', models: [respModel('gpt-6.2-sol'), respModel('gpt-6.2-astra')] },
    'rc-claude': { api: 'openai-responses', baseURL: 'https://api.site/v1', models: [respModel('claude-opus-5-5'), respModel('claude-sonnet-5-5')] },
    'rc-codex': { api: 'openai-responses', baseURL: 'https://api.site/v1', models: [respModel('gpt-6.2-sol'), respModel('gpt-6.2-astra')] },
    xai: { displayName: 'xAI (Grok)', models: [grokModel('grok-4.7'), grokModel('grok-4.6')] },
  }
}

function controllerHarness(failProvider?: string) {
  const providers = profiles()
  const writes: string[] = []
  const logs: string[] = []
  const backend: ProviderBackend = {
    kind: 'pi-ai',
    canEdit: () => true,
    assertAvailable() {},
    readProfile: (f: FamilyDefinition) => providers[f.providerId],
    async writeModels(f: FamilyDefinition, _root: string, visible: readonly StoredModelLike[]) {
      if (f.providerId === failProvider) throw new Error(LOCK_TIMEOUT)
      writes.push(`${f.providerId}:${visible.map((m) => m.id).join(',')}`)
    },
    async removeProfile() {
      return true
    },
    async isRouteReady() {
      return true
    },
  }
  const ctx = {
    get: () => undefined,
    logger: { info: (msg: string) => logs.push(msg), warn: (msg: string) => logs.push(msg) },
    credentials,
  } as unknown as HostContextLike
  // Hide the second model of every group so each route needs a rewrite.
  const hiddenModels = Object.entries(providers).map(([pid, p]) => `${pid}/${p.models![1]!.id}`)
  const controller = new ThirdPartyController({
    ctx,
    backend,
    catalog: new CatalogStore(null),
    config: liveHostConfig({ hiddenModels }),
  })
  return { controller, providers, writes, logs }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('llm-pi-ai writes under a concurrent Settings save', () => {
  it('classifies DSH lock/reload errors as retryable and real failures as fatal', () => {
    expect(RETRYABLE_EDIT_ERROR.test(LOCK_TIMEOUT)).toBe(true)
    expect(RETRYABLE_EDIT_ERROR.test('Configuration entry is no longer available')).toBe(true)
    expect(RETRYABLE_EDIT_ERROR.test('Configuration entry changed during reload')).toBe(true)
    expect(RETRYABLE_EDIT_ERROR.test('Configuration plugin is no longer active')).toBe(true)
    expect(RETRYABLE_EDIT_ERROR.test('Profile patch must be a YAML sequence')).toBe(false)
    expect(RETRYABLE_EDIT_ERROR.test('Configuration for "llm-pi-ai" is overridden by a home patch')).toBe(false)
  })

  it('retries a writer-lock timeout and then commits the route', async () => {
    const h = piAiHarness([LOCK_TIMEOUT])
    const family = FAMILIES['rc-codex']
    await h.backend.writeModels(family, family.defaultRoot, profiles()['rc-codex']!.models!.slice(0, 1))
    expect(h.attempts()).toBe(2)
    expect(h.entry.options.config.providers['rc-codex']?.models?.map((m) => m.id)).toEqual(['gpt-6.2-sol'])
  })

  it('does not retry a non-transient edit failure', async () => {
    const h = piAiHarness(['Profile patch must be a YAML sequence'])
    const family = FAMILIES['rc-codex']
    await expect(h.backend.writeModels(family, family.defaultRoot, profiles()['rc-codex']!.models!)).rejects.toThrow(/YAML sequence/)
    expect(h.attempts()).toBe(1)
  })
})

describe('hiddenModels volatile sync', () => {
  it('test profiles pass every repair check, so sync never skips them', () => {
    const p = profiles()
    for (const id of GROUP_IDS) {
      expect(FAMILIES[id].repairReasons(p[FAMILIES[id].providerId]!)).toEqual([])
    }
  })

  it('debounces bursts of volatile updates into one deferred sync', async () => {
    vi.useFakeTimers()
    const { controller } = controllerHarness()
    const sync = vi.spyOn(controller, 'syncVolatileConfig').mockResolvedValue(undefined)
    controller.scheduleVolatileSync()
    controller.scheduleVolatileSync()
    controller.scheduleVolatileSync()
    vi.advanceTimersByTime(VOLATILE_SYNC_DELAY_MS - 1)
    expect(sync).not.toHaveBeenCalled()
    vi.advanceTimersByTime(1)
    expect(sync).toHaveBeenCalledTimes(1)
  })

  it('cancels a pending sync on dispose', () => {
    vi.useFakeTimers()
    const { controller } = controllerHarness()
    const sync = vi.spyOn(controller, 'syncVolatileConfig').mockResolvedValue(undefined)
    controller.scheduleVolatileSync()
    controller.dispose()
    vi.advanceTimersByTime(5_000)
    expect(sync).not.toHaveBeenCalled()
  })

  it('applies hidden models to every route', async () => {
    const h = controllerHarness()
    await h.controller.syncVolatileConfig()
    expect(h.writes.sort()).toEqual([
      'rc-claude:claude-opus-5-5',
      'rc-codex:gpt-6.2-sol',
      'starapi-claude:claude-opus-5-5',
      'starapi-codex:gpt-6.2-sol',
      'xai:grok-4.7',
    ])
  })

  it('keeps syncing the other groups when one route write fails', async () => {
    const h = controllerHarness('starapi-claude')
    await h.controller.syncVolatileConfig()
    expect(h.writes.sort()).toEqual([
      'rc-claude:claude-opus-5-5',
      'rc-codex:gpt-6.2-sol',
      'starapi-codex:gpt-6.2-sol',
      'xai:grok-4.7',
    ])
    expect(h.logs.some((line) => /claude hiddenModels sync failed/.test(line))).toBe(true)
  })
})

describe('client RPC error normalization', () => {
  it('leaves already-coded host errors untouched (relay 401 is not a DSH sign-in issue)', () => {
    expect(normalizeRemoteError(new Error('[KEY_INVALID] relay refused')).message).toBe('[KEY_INVALID] relay refused')
    expect(normalizeRemoteError(new Error('[UPSTREAM] relay HTTP 401')).message).toBe('[UPSTREAM] relay HTTP 401')
  })

  it('maps uncoded 401/403 transport failures to UNAUTHORIZED', () => {
    const byStatus = Object.assign(new Error('request rejected'), { status: 403 })
    expect(normalizeRemoteError(byStatus).message).toBe('[UNAUTHORIZED] 403')
    expect(normalizeRemoteError(new Error('Request failed with status 401')).message).toBe('[UNAUTHORIZED] 401')
    expect(normalizeRemoteError(new Error('Forbidden')).message).toBe('[UNAUTHORIZED] Forbidden')
    expect(decodeCodedError(normalizeRemoteError(new Error('HTTP 401')))).toEqual({ code: 'UNAUTHORIZED', detail: '401' })
  })

  it('passes unrelated failures through unchanged', () => {
    expect(normalizeRemoteError(new Error('socket hang up')).message).toBe('socket hang up')
    expect(normalizeRemoteError('plain string').message).toBe('plain string')
  })
})
