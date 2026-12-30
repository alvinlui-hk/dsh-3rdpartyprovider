/**
 * Comprehensive Host & Typert RPC test suite:
 * - Preserves every v1.3.3 probe, classifier, context window, repair, retry, and race regression test;
 * - Adds v2.0.0 tests for `hiddenModels` live `.volatile()` toggling (including hiding 100% of models),
 *   `CatalogStore` disk persistence, `ProviderBackend` Option B seam, `StarapiRemoteService` RPC codecs,
 *   isolated `/v1/usage` caching, and `testModel` streaming & redaction.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import {
  buildClaudeEntry,
  buildCodexEntry,
  buildProviderProfile,
  buildRcCodexEntry,
  buildRcEntry,
  CatalogStore,
  classifyClaudeAvailability,
  classifyCodexAvailability,
  classifyEffort,
  classifyOff,
  classifyRcAvailability,
  claudeEfforts,
  claudeRepairReasons,
  codexEfforts,
  codexRepairReasons,
  createController,
  FAMILIES,
  normalizeBaseURL,
  normalizeKey,
  rcCodexRepairReasons,
  rcRepairReasons,
  redact,
  registerStarapiRemote,
  StarapiError,
} from '../src/index.js'
import type {
  FamilyDefinition,
  ProviderBackend,
  StoredModelLike,
  StoredProviderProfile,
  ThirdPartyHostConfig,
} from '../src/index.js'
import {
  decodeCodedError,
  matchSettingsNamespace,
  modelHideKey,
  parseAllStatesResult,
  parseGroupRequest,
  parseReadUsageRequest,
  parseRemoveGroupRequest,
  parseStartConnectRequest,
  parseTestModelRequest,
  STARAPI_REMOTE_INVOCATIONS,
} from '../src/shared/rpc-contract.js'
import type { GroupId, GroupStateView } from '../src/shared/rpc-contract.js'
import {
  CLAUDE_KEY,
  CODEX_KEY,
  RC_CODEX_KEY,
  RC_KEY,
  startFakeStarapi,
} from './helpers/fake-starapi.js'
import type { FakeStarapiHandle } from './helpers/fake-starapi.js'

function createHarness(
  initialProviders: Record<string, StoredProviderProfile> = {},
  {
    storedKeys = {},
    reloadOnEdit = false,
    config = {},
    cacheDir = null,
    fetchImpl,
    llmStream,
  }: {
    storedKeys?: Record<string, string>
    reloadOnEdit?: boolean
    config?: ThirdPartyHostConfig
    cacheDir?: string | null
    fetchImpl?: typeof fetch
    llmStream?: (req: {
      provider: string
      model: string
      reasoningEffort?: string
    }) => AsyncIterable<{ type: string; text?: string; reason?: { kind?: string; failure?: { code?: string; message?: string } } }>
  } = {},
) {
  const refs = new Map(Object.entries(storedKeys))
  let entry = {
    options: {
      id: 'llm-pi-ai',
      config: { providers: structuredClone(initialProviders) },
    },
  }
  const logs: string[] = []
  const liveConfig: ThirdPartyHostConfig = { ...config }

  const ctx = {
    logger: {
      info: (...args: unknown[]) => logs.push(args.map(String).join(' ')),
      warn: (...args: unknown[]) => logs.push(args.map(String).join(' ')),
    },
    credentials: {
      describe: async (ref: string) => ({ configured: refs.has(ref), writable: true }),
      resolve: async (ref: string) => (refs.has(ref) ? { value: refs.get(ref) } : undefined),
      set: async (ref: string, value: string) => {
        refs.set(ref, value)
      },
      unset: async (ref: string) => {
        refs.delete(ref)
      },
    },
    get(serviceName: string) {
      if (serviceName === 'configEditor') {
        return {
          entries: () => [entry],
          edit: async (target: typeof entry, change: (cur: Record<string, unknown>) => Record<string, unknown>) => {
            if (reloadOnEdit) {
              await new Promise((resolve) => setTimeout(resolve, 250))
              if (target !== entry) throw new Error('Configuration entry is no longer available')
              const next = {
                options: {
                  id: 'llm-pi-ai',
                  config: change(structuredClone(target.options.config)) as { providers: Record<string, StoredProviderProfile> },
                },
              }
              entry = next
              return
            }
            target.options.config = change(structuredClone(target.options.config)) as {
              providers: Record<string, StoredProviderProfile>
            }
          },
        }
      }
      if (serviceName === 'llm') {
        return {
          resolveModelInfo: async (provider: string, model: string) => {
            const p = entry.options.config.providers[provider]
            if (!p?.models?.some((m) => m.id === model)) throw new Error('Model not found')
            return { id: model }
          },
          ...(llmStream ? { stream: llmStream } : {}),
        }
      }
      return undefined
    },
  }

  const controller = createController(ctx, liveConfig, { cacheDir, fetchImpl })

  const connectAndWait = async (group: GroupId, key?: string): Promise<GroupStateView> => {
    await controller.startConnect(group, key)
    for (let tries = 0; tries < 400; tries++) {
      const state = await controller.getGroupState(group)
      if (!state.job.running) return state
      await new Promise((resolve) => setTimeout(resolve, 20))
    }
    throw new Error(`connect(${group}) did not settle`)
  }

  const provider = (group: GroupId): StoredProviderProfile | undefined =>
    entry.options.config.providers[FAMILIES[group].providerId]

  return {
    ctx,
    controller,
    liveConfig,
    refs,
    logs,
    connectAndWait,
    provider,
    providers: () => entry.options.config.providers,
  }
}

let fake: FakeStarapiHandle

beforeAll(async () => {
  fake = await startFakeStarapi()
})

afterAll(async () => {
  await fake.close()
})

describe('Pure helpers & classifiers', () => {
  it('normalizeBaseURL drops trailing /v1 and slash, and rejects non-http(s) URLs', () => {
    expect(normalizeBaseURL('https://www.starapi.io/v1/')).toBe('https://www.starapi.io')
    expect(normalizeBaseURL('  https://mirror.example/api/v1  ')).toBe('https://mirror.example/api')
    expect(normalizeBaseURL('')).toBe('https://www.starapi.io')
    expect(() => normalizeBaseURL('not a url')).toThrowError(/BAD_BASE_URL/)
    expect(() => normalizeBaseURL('ftp://example.com')).toThrowError(/BAD_BASE_URL/)
  })

  it('normalizeKey strips Bearer and quotes, and rejects malformed keys', () => {
    expect(normalizeKey('  "Bearer sk-test-1234567890" ')).toBe('sk-test-1234567890')
    expect(() => normalizeKey('short')).toThrowError(/KEY_MALFORMED/)
    expect(() => normalizeKey('has space inside key')).toThrowError(/KEY_MALFORMED/)
  })

  it('redact strips sk-*, sk_*, Bearer tokens, and explicit extra secrets', () => {
    expect(redact('bad key sk-secret-token-12345 and sk_other_987654')).toBe(
      'bad key sk-REDACTED and sk-REDACTED',
    )
    expect(redact('Authorization: Bearer customToken999')).toBe('Authorization: Bearer REDACTED')
    expect(redact('upstream echoed myCustomTokenABC', ['myCustomTokenABC'])).toBe('upstream echoed REDACTED')
  })

  it('Claude availability treats only model_not_found as absence, plain 404 as outage', () => {
    expect(classifyClaudeAvailability({ status: 200, message: '' })).toEqual({ state: 'ok', off: true })
    expect(
      classifyClaudeAvailability({ status: 400, message: 'claude-opus-5-5 requires adaptive thinking' }),
    ).toEqual({ state: 'ok', off: false })
    expect(
      classifyClaudeAvailability({ status: 404, errorType: 'model_not_found', message: 'not found' }),
    ).toEqual({ state: 'missing' })
    expect(classifyClaudeAvailability({ status: 404, message: 'Upstream request failed' }).state).toBe('unknown')
    expect(classifyClaudeAvailability({ status: 400, message: 'max_tokens too small' }).state).toBe('unknown')
  })

  it('Codex availability treats plain 404 as outage, model_not_found as absence', () => {
    expect(classifyCodexAvailability({ status: 200, message: '' })).toEqual({ state: 'ok' })
    expect(classifyCodexAvailability({ status: 404, errorType: 'model_not_found', message: '' })).toEqual({
      state: 'missing',
    })
    expect(classifyCodexAvailability({ status: 404, message: 'Upstream request failed' }).state).toBe('unknown')
    expect(classifyCodexAvailability({ status: 503, message: 'Service unavailable' }).state).toBe('unknown')
    expect(classifyCodexAvailability({ status: 401, message: '' })).toEqual({ state: 'auth' })
  })

  it('RC availability treats 404 as absent and 503 as outage', () => {
    expect(classifyRcAvailability({ status: 200, message: '' })).toEqual({ state: 'ok' })
    expect(classifyRcAvailability({ status: 401, message: '' })).toEqual({ state: 'auth' })
    expect(classifyRcAvailability({ status: 404, message: 'model not found' })).toEqual({ state: 'missing' })
    expect(classifyRcAvailability({ status: 503, message: 'All available accounts exhausted' }).state).toBe('unknown')
  })

  it('classifyEffort & classifyOff validate echoed levels on RC', () => {
    expect(classifyEffort({ status: 200, message: '', json: { reasoning: { effort: 'max' } } }, 'max')).toBe(true)
    expect(classifyEffort({ status: 200, message: '', json: { reasoning: { effort: 'xhigh' } } }, 'max')).toBe(false)
    expect(classifyEffort({ status: 200, message: '', json: {} }, 'max')).toBeUndefined()
    expect(classifyEffort({ status: 400, message: '' })).toBe(false)
    expect(classifyEffort({ status: 503, message: '' })).toBeUndefined()

    expect(classifyOff({ status: 200, message: '', json: { reasoning: { effort: 'none' } } })).toBe(true)
    expect(classifyOff({ status: 200, message: '', json: { reasoning: { effort: 'low' } } })).toBe(false)
    expect(classifyOff({ status: 200, message: '', json: {} })).toBeUndefined()
    expect(classifyOff({ status: 400, message: 'Unsupported reasoning effort "none"' })).toBe(false)
    expect(classifyOff({ status: 503, message: '' })).toBeUndefined()
  })

  it('entry builders and repair reasons enforce catalog context windows and valid thinking levels', () => {
    expect(Object.keys(claudeEfforts('claude-opus-4-8', true))).toEqual([
      'off',
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])
    expect(claudeEfforts('claude-opus-4-8', true).off).toBeNull()
    expect(Object.keys(codexEfforts(true, false))).toEqual(['low', 'medium', 'high', 'xhigh'])

    expect(buildClaudeEntry({ id: 'claude-sonnet-5-5', state: 'unknown' })).toEqual({
      id: 'claude-sonnet-5-5',
      name: 'claude-sonnet-5-5',
      input: ['text', 'image'],
      contextWindow: 1_000_000,
      maxTokens: 64_000,
      reasoningEfforts: { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    })
    expect(buildClaudeEntry({ id: 'claude-opus-4-5', state: 'unknown' }).contextWindow).toBe(200_000)

    const unprobedRc = buildRcEntry({ id: 'claude-sonnet-5-5', state: 'unknown' })
    expect(Object.keys(unprobedRc.reasoningEfforts)).toEqual(['low', 'medium', 'high'])
    expect(buildRcEntry({ id: 'claude-opus-4.5', state: 'unknown' }).contextWindow).toBe(200_000)

    // v2.0.1: gpt-6-sol became fake-off on 2026-12-08, so the real-off example is gpt-5.6-sol.
    const rcCodexReal = buildRcCodexEntry({
      id: 'gpt-5.6-sol',
      state: 'ok',
      off: true,
      xhigh: true,
      max: true,
      cap: 128_000,
    })
    expect(rcCodexReal.reasoningEfforts.off).toBe('none')
    // A fake-off model never gets `off`, even when the relay echoes `none`.
    const rcCodexFake = buildRcCodexEntry({
      id: 'gpt-6-sol',
      state: 'ok',
      off: true,
      xhigh: true,
      max: true,
      cap: 128_000,
    })
    expect(Object.hasOwn(rcCodexFake.reasoningEfforts, 'off')).toBe(false)

    expect(claudeRepairReasons({ api: 'openai-responses' })).toEqual(['protocol'])
    expect(claudeRepairReasons({ api: 'anthropic-messages', compat: {} })).toEqual(['adaptive'])
    expect(
      claudeRepairReasons({
        api: 'anthropic-messages',
        compat: { forceAdaptiveThinking: true },
        models: [{ id: 'claude-opus-4-5' }],
      }),
    ).toEqual(['context'])

    expect(
      codexRepairReasons({
        api: 'anthropic-messages',
        models: [
          { id: 'gpt-6.1-sol', reasoningEfforts: { off: null, low: 'low' } },
          { id: 'gpt-image-2' },
          { id: 'gpt-6-sol' },
        ],
      }),
    ).toEqual(['protocol', 'off-ignored', 'non-chat', 'no-levels', 'context'])

    expect(
      rcRepairReasons({
        api: 'openai-responses',
        models: [{ id: 'claude-opus-5-5', reasoningEfforts: { off: null, low: 'low' } }],
      }),
    ).toEqual(['off-ignored', 'context'])

    expect(
      rcCodexRepairReasons({
        api: 'openai-responses',
        models: [{ id: 'gpt-6.1-sol', contextWindow: 272_000, reasoningEfforts: { off: 'none', low: 'low' } }],
      }),
    ).toEqual(['off-fake'])

    const fixed = buildProviderProfile(
      FAMILIES.claude,
      {
        api: 'openai-responses',
        compat: { supportsDeveloperRole: false },
        headers: { 'x-team': 'a' },
        modelOverrides: { x: {} },
      },
      'https://www.starapi.io',
      [{ id: 'claude-opus-5' }],
    )
    expect(fixed.api).toBe('anthropic-messages')
    expect(fixed.headers).toEqual({ 'x-team': 'a' })
    expect(fixed.modelOverrides).toBeUndefined()
    expect(fixed.compat).toEqual({
      forceAdaptiveThinking: true,
      allowEmptySignature: true,
      supportsTemperature: false,
    })
  })
})

describe('Live probing across all 4 relay groups', () => {
  it('connects StarAPI Claude: drops uncallable models, sets caps & adaptive thinking, stores key safely', async () => {
    const h = createHarness({ other: { apiKeyEnv: 'OTHER_KEY' } }, { config: { baseURL: fake.url } })
    const before429 = fake.stats.rateLimited

    const state = await h.connectAndWait('claude', `  ${CLAUDE_KEY} `)
    expect(state.job.phase).toBe('done')
    expect(h.refs.get('STARAPI_CLAUDE_API_KEY')).toBe(CLAUDE_KEY)
    expect(h.providers().other).toEqual({ apiKeyEnv: 'OTHER_KEY' })

    const profile = h.provider('claude')!
    expect(profile.api).toBe('anthropic-messages')
    expect(profile.baseURL).toBe(fake.url)
    expect(profile.compat?.forceAdaptiveThinking).toBe(true)
    expect(JSON.stringify(h.providers())).not.toContain(CLAUDE_KEY)

    const byId = Object.fromEntries((profile.models ?? []).map((m) => [m.id!, m]))
    expect(Object.keys(byId)).toEqual([
      'claude-opus-4-8',
      'claude-sonnet-5',
      'claude-opus-5-5',
      'claude-fable-5-1',
      'claude-fable-5-2',
    ])
    expect(byId['claude-fable-5-1']?.maxTokens).toBe(64_000)
    expect(state.report?.dropped).toEqual(['claude-sonnet-5-5', 'claude-haiku-5-5'])
    expect(fake.stats.rateLimited).toBe(before429)
  })

  it('connects StarAPI Codex: skips image models, marks 503 model unverified with fallback', async () => {
    const h = createHarness({}, { config: { baseURL: fake.url } })
    const state = await h.connectAndWait('codex', CODEX_KEY)
    expect(state.job.phase).toBe('done')
    expect(state.report?.skipped).toEqual(['gpt-image-2', 'gpt-image-2.6'])
    const terra = state.report?.models.find((m) => m.id === 'gpt-6.1-terra')
    expect(terra?.verified).toBe(false)
    expect(terra?.reason).toBe('HTTP 503')
  })

  it('connects RC Claude & RC Codex: drops 404, keeps 503 unverified, catches echoed effort cap', async () => {
    const h = createHarness(
      {},
      { config: { roots: { 'rc-claude': fake.url, 'rc-codex': fake.url } } },
    )
    const rcClaude = await h.connectAndWait('rc-claude', RC_KEY)
    expect(rcClaude.job.phase).toBe('done')
    expect(rcClaude.report?.dropped).toEqual(['claude-fable-5-2'])

    const rcCodex = await h.connectAndWait('rc-codex', RC_CODEX_KEY)
    expect(rcCodex.job.phase).toBe('done')
    expect(rcCodex.report?.skipped).toEqual(['codex-auto-review'])
    const byId = Object.fromEntries((h.provider('rc-codex')?.models ?? []).map((m) => [m.id!, m]))
    // v2.0.1: gpt-6-sol is fake-off in KNOWN_RC_CODEX, so connect must not offer off even when the relay echoes none.
    expect(byId['gpt-6-sol']?.reasoningEfforts && 'off' in (byId['gpt-6-sol'].reasoningEfforts as object)).toBe(false)
    expect(byId['gpt-6.1-sol']?.reasoningEfforts && 'off' in (byId['gpt-6.1-sol'].reasoningEfforts as object)).toBe(false)
    expect(byId['gpt-6.1-terra']?.reasoningEfforts && 'max' in (byId['gpt-6.1-terra'].reasoningEfforts as object)).toBe(false)
  })

  it('rejects wrong-group keys and invalid keys without storing anything', async () => {
    const hWrong = createHarness({}, { config: { baseURL: fake.url } })
    expect((await hWrong.connectAndWait('codex', CLAUDE_KEY)).job.error).toBe('NO_MODELS')
    expect((await hWrong.connectAndWait('claude', 'sk-wrong-key-000000000')).job.error).toBe('KEY_INVALID')
    expect(hWrong.refs.size).toBe(0)
  })

  it('records a reason for body-less 503 responses and retries transient 500 blips', async () => {
    const bare = await startFakeStarapi({ rcBareOutage: true })
    try {
      const hBare = createHarness({}, { config: { roots: { 'rc-claude': bare.url } } })
      const st = await hBare.connectAndWait('rc-claude', RC_KEY)
      const unverified = st.report?.models.filter((m) => !m.verified && !m.reason) ?? []
      expect(unverified).toEqual([])
    } finally {
      await bare.close()
    }

    const flaky = await startFakeStarapi({ flaky: { 'claude-opus-4-8': 1 } })
    try {
      const hFlaky = createHarness({}, { config: { baseURL: flaky.url } })
      const st = await hFlaky.connectAndWait('claude', CLAUDE_KEY)
      expect(st.report?.models.find((m) => m.id === 'claude-opus-4-8')?.verified).toBe(true)
    } finally {
      await flaky.close()
    }
  })

  it('preserves both writes when concurrent groups trigger overlapping configEditor reloads', async () => {
    const hRace = createHarness(
      {},
      { reloadOnEdit: true, config: { baseURL: fake.url, roots: { 'rc-claude': fake.url } } },
    )
    const [a, b] = await Promise.all([
      hRace.connectAndWait('claude', CLAUDE_KEY),
      hRace.connectAndWait('rc-claude', RC_KEY),
    ])
    expect(a.job.phase).toBe('done')
    expect(b.job.phase).toBe('done')
    expect(hRace.provider('claude')).toBeDefined()
    expect(hRace.provider('rc-claude')).toBeDefined()
  })
})

describe('v2.0.0 new features: hiddenModels, CatalogStore persistence, ProviderBackend seam, usage cache & RPC', () => {
  it('toggles individual and ALL hiddenModels cleanly without losing probed capabilities or custom headers', async () => {
    const h = createHarness(
      {
        'starapi-claude': {
          displayName: 'Custom Claude',
          apiKeyEnv: 'STARAPI_CLAUDE_API_KEY',
          api: 'anthropic-messages',
          baseURL: fake.url,
          compat: { forceAdaptiveThinking: true },
          headers: { 'x-org': 'hk' },
          models: [{ id: 'claude-opus-4-8', contextWindow: 1_000_000 }],
        },
      },
      { config: { baseURL: fake.url } },
    )

    const connected = await h.connectAndWait('claude', CLAUDE_KEY)
    expect(connected.models.length).toBe(5)

    // Hide 2 models
    const hide1 = modelHideKey('starapi-claude', 'claude-fable-5-1')
    const hide2 = modelHideKey('starapi-claude', 'claude-fable-5-2')
    h.liveConfig.hiddenModels = [hide1, hide2]
    await h.controller.syncVolatileConfig()

    expect((h.provider('claude')?.models ?? []).map((m) => m.id)).toEqual([
      'claude-opus-4-8',
      'claude-sonnet-5',
      'claude-opus-5-5',
    ])
    const midState = await h.controller.getGroupState('claude')
    expect(midState.models.length).toBe(5)
    expect(midState.models.filter((m) => m.hidden).length).toBe(2)
    expect(midState.allHidden).toBe(false)

    // Hide ALL 5 models: route must be omitted from llm-pi-ai (never writing invalid `models: []`)
    // while `configured` and `allHidden` remain true!
    h.liveConfig.hiddenModels = connected.models.map((m) => m.hideKey)
    await h.controller.syncVolatileConfig()
    expect(h.provider('claude')).toBeUndefined()
    const allHiddenState = await h.controller.getGroupState('claude')
    expect(allHiddenState.configured).toBe(true)
    expect(allHiddenState.allHidden).toBe(true)
    expect(allHiddenState.models.length).toBe(5)

    // Re-enable 1 model (`claude-fable-5-1`, whose probed cap was 64_000) and verify custom headers + cap survived!
    h.liveConfig.hiddenModels = connected.models
      .filter((m) => m.id !== 'claude-fable-5-1')
      .map((m) => m.hideKey)
    await h.controller.syncVolatileConfig()

    const restored = h.provider('claude')!
    expect(restored.displayName).toBe('Custom Claude')
    expect(restored.headers).toEqual({ 'x-org': 'hk' })
    expect(restored.models?.length).toBe(1)
    expect(restored.models?.[0]?.id).toBe('claude-fable-5-1')
    expect(restored.models?.[0]?.maxTokens).toBe(64_000)

    // Remove provider clears both profile and catalog
    const removed = await h.controller.removeGroup('claude', true)
    expect(removed.configured).toBe(false)
    expect(removed.keySet).toBe(false)
  })

  it('persists CatalogStore atomically to disk across plugin reloads', () => {
    const dir = mkdtempSync(join(tmpdir(), 'starapi-cat-'))
    try {
      const store1 = new CatalogStore(dir)
      store1.setConnected(
        'codex',
        [buildCodexEntry({ id: 'gpt-6.1-sol', state: 'ok', xhigh: true, max: true, cap: 128_000 })],
        { at: 123, models: [{ id: 'gpt-6.1-sol', verified: true, maxTokens: 128_000 }], dropped: [], skipped: [], upstreamDown: false },
        { headers: { 'x-saved': '1' } },
      )
      const store2 = new CatalogStore(dir)
      expect(store2.get('codex')?.models[0]?.id).toBe('gpt-6.1-sol')
      expect(store2.get('codex')?.preservedProfile?.headers).toEqual({ 'x-saved': '1' })
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })

  it('supports custom ProviderBackend injection (Option B architectural seam)', async () => {
    const customProfiles = new Map<string, StoredModelLike[]>()
    const customBackend: ProviderBackend = {
      kind: 'custom-adapter',
      canEdit: () => true,
      assertAvailable: () => undefined,
      readProfile: (family: FamilyDefinition) =>
        customProfiles.has(family.providerId)
          ? { api: family.api, baseURL: family.baseFor(fake.url), compat: family.compat, models: customProfiles.get(family.providerId) }
          : undefined,
      writeModels: async (family, _root, visible) => {
        if (visible.length === 0) customProfiles.delete(family.providerId)
        else customProfiles.set(family.providerId, [...visible])
      },
      removeProfile: async (family) => customProfiles.delete(family.providerId),
      isRouteReady: async (family) => customProfiles.has(family.providerId),
    }

    const h = createHarness({}, { config: { baseURL: fake.url } })
    const controller = createController(h.ctx, { baseURL: fake.url }, { backend: customBackend, cacheDir: null })
    await controller.startConnect('claude', CLAUDE_KEY)
    for (let i = 0; i < 200; i++) {
      if (!(await controller.getGroupState('claude')).job.running) break
      await new Promise((r) => setTimeout(r, 20))
    }
    expect(customProfiles.get('starapi-claude')?.length).toBe(5)
    expect(h.providers()['starapi-claude']).toBeUndefined()
  })

  it('deduplicates /v1/usage only within each group, and forces refresh on demand', async () => {
    const beforeHits = fake.stats.usageHits
    const h = createHarness(
      {},
      {
        storedKeys: { STARAPI_CLAUDE_API_KEY: CLAUDE_KEY, STARAPI_CODEX_API_KEY: CODEX_KEY },
        config: { baseURL: fake.url },
      },
    )

    const [u1, u2, u3] = await Promise.all([
      h.controller.readUsage({ gateway: 'starapi', group: 'claude' }),
      h.controller.readUsage({ gateway: 'starapi', group: 'codex' }),
      h.controller.readUsage({ group: 'claude', force: true }),
    ])
    expect(u1).toMatchObject({ status: 'ok', group: 'claude', balance: 12.345, scopeId: expect.any(String) })
    expect(u2).toMatchObject({ status: 'ok', group: 'codex', balance: 12.345, scopeId: expect.any(String) })
    expect(u1.scopeId).not.toBe(u2.scopeId)
    expect(u3).toEqual(u1)
    expect(fake.stats.usageHits - beforeHits).toBe(2)

    // Cached read makes 0 network hits
    await h.controller.readUsage({ gateway: 'starapi', group: 'codex' })
    expect(fake.stats.usageHits - beforeHits).toBe(2)

    // Forced read makes 1 fresh hit
    const forced = await h.controller.readUsage({ gateway: 'starapi', force: true })
    expect(forced.scopeId).toBe(u1.scopeId)
    expect(fake.stats.usageHits - beforeHits).toBe(3)
  })

  it('never borrows sibling credentials for an explicit relay group or after a 403', async () => {
    const urls: string[] = []
    const h = createHarness({}, {
      storedKeys: { RC_CODEX_API_KEY: RC_CODEX_KEY },
      config: { roots: { 'rc-claude': 'https://a.invalid', 'rc-codex': 'https://b.invalid' } },
      fetchImpl: async (url) => {
        urls.push(String(url))
        return String(url).startsWith('https://a.invalid/')
          ? Response.json({ code: 'DENIED' }, { status: 403 })
          : Response.json({ balance: 0 })
      },
    })
    const missing = await h.controller.readUsage({ gateway: 'rc', group: 'rc-claude' })
    expect(missing).toMatchObject({ status: 'error', group: 'rc-claude', error: { code: 'NO_KEY' } })
    expect(missing.scopeId).toBeUndefined()
    expect(urls).toHaveLength(0)
    const fallback = await h.controller.readUsage({ gateway: 'rc' })
    expect(fallback).toMatchObject({ status: 'ok', group: 'rc-codex', balance: 0 })
    h.refs.set('RC_CLAUDE_API_KEY', RC_KEY)
    const [denied, ok] = await Promise.all([
      h.controller.readUsage({ gateway: 'rc' }),
      h.controller.readUsage({ group: 'rc-codex', force: true }),
    ])
    expect(denied).toMatchObject({ status: 'error', group: 'rc-claude', balance: null, scopeId: expect.any(String) })
    expect(ok).toMatchObject({ status: 'ok', group: 'rc-codex', balance: 0, scopeId: fallback.scopeId })
    expect(ok.scopeId).not.toBe(denied.scopeId)
    expect(urls.sort()).toEqual(['https://a.invalid/v1/usage', 'https://b.invalid/v1/usage', 'https://b.invalid/v1/usage'])
  })

  it('scopes a relay value to the normalized root and active credential, never restoring old data after failed refresh', async () => {
    let hits = 0
    const h = createHarness({}, {
      storedKeys: { STARAPI_CLAUDE_API_KEY: CLAUDE_KEY },
      config: { baseURL: 'https://first.invalid/v1/' },
      fetchImpl: async () => ++hits === 2 ? Response.json({}, { status: 403 }) : Response.json({ balance: hits }),
    })
    const read = (force = false) => h.controller.readUsage({ group: 'claude', force })
    const original = await read()
    h.liveConfig.baseURL = 'https://first.invalid'
    expect(await read()).toEqual(original)
    const denied = await read(true)
    expect(denied).toMatchObject({ status: 'error', error: { code: 'USAGE_FORBIDDEN' }, balance: null, scopeId: original.scopeId })
    expect(await read()).toEqual(denied)
    expect(hits).toBe(2)
    expect(await read(true)).toMatchObject({ balance: 3, scopeId: original.scopeId })
    h.liveConfig.baseURL = 'https://second.invalid'
    const mirror = await read()
    expect(mirror.balance).toBe(4)
    expect(mirror.scopeId).not.toBe(original.scopeId)
    h.refs.set('STARAPI_CLAUDE_API_KEY', CODEX_KEY)
    const rotated = await read()
    expect(rotated.balance).toBe(5)
    expect(rotated.scopeId).not.toBe(mirror.scopeId)
    expect(JSON.stringify(rotated)).not.toContain(CODEX_KEY)
    expect(JSON.stringify(rotated)).not.toContain('second.invalid')
    h.refs.delete('STARAPI_CLAUDE_API_KEY')
    expect(await read()).toMatchObject({ error: { code: 'NO_KEY' }, balance: null })
    h.refs.set('STARAPI_CLAUDE_API_KEY', CODEX_KEY)
    expect((await read()).scopeId).not.toBe(rotated.scopeId)
    expect(hits).toBe(6)
  })

  it.each(['key', 'root', 'invalidate'] as const)('discards a late /v1/usage response after %s changes', async (change) => {
    let finish!: (response: Response) => void
    const delayed = new Promise<Response>((resolve) => { finish = resolve })
    let started!: () => void
    const sent = new Promise<void>((resolve) => { started = resolve })
    let hits = 0
    const h = createHarness({}, {
      storedKeys: { STARAPI_CLAUDE_API_KEY: CLAUDE_KEY },
      fetchImpl: async () => {
        if (++hits !== 1) return Response.json({ balance: 2 })
        started()
        return delayed
      },
    })
    const read = () => h.controller.readUsage({ group: 'claude' })
    const obsolete = read()
    await sent
    if (change === 'key') h.refs.set('STARAPI_CLAUDE_API_KEY', CODEX_KEY)
    if (change === 'root') h.liveConfig.baseURL = 'https://second.invalid'
    if (change === 'invalidate') h.controller.invalidateUsageCache('starapi')
    const current = await read()
    expect(current.balance).toBe(2)
    finish(Response.json({ balance: 1 }))
    expect(await obsolete).toMatchObject({ status: 'error', error: { code: 'USAGE_SCOPE_CHANGED' }, balance: null })
    expect(await read()).toEqual(current)
    expect(hits).toBe(2)
  })

  it('ignores a superseded credential lookup before it can query the previous account', async () => {
    let hits = 0
    const h = createHarness({}, {
      storedKeys: { STARAPI_CLAUDE_API_KEY: CODEX_KEY },
      fetchImpl: async () => Response.json({ balance: ++hits }),
    })
    const resolve = h.ctx.credentials.resolve
    let finish!: (result: { value: string }) => void
    h.ctx.credentials.resolve = () => new Promise((done) => { finish = done })
    const read = () => h.controller.readUsage({ group: 'claude' })
    const obsolete = read()
    h.ctx.credentials.resolve = resolve
    const current = await read()
    finish({ value: CLAUDE_KEY })
    expect(await obsolete).toMatchObject({ error: { code: 'USAGE_SCOPE_CHANGED' }, balance: null })
    expect(await read()).toEqual(current)
    expect(hits).toBe(1)
  })

  it.each(['initial key', 'final key', 'final root'] as const)('redacts and invalidates after a failed %s lookup', async (failure) => {
    let hits = 0
    const h = createHarness({}, {
      storedKeys: { STARAPI_CLAUDE_API_KEY: CLAUDE_KEY },
      fetchImpl: async () => {
        if (++hits === 2 && failure === 'final root') h.liveConfig.baseURL = 'private-mirror-url'
        return Response.json({ balance: hits })
      },
    })
    const read = (force = false) => h.controller.readUsage({ group: 'claude', force })
    const original = await read()
    const resolve = h.ctx.credentials.resolve
    h.ctx.credentials.resolve = async (ref) => {
      if (failure === 'initial key' || (failure === 'final key' && hits === 2)) throw Error('sensitive lookup detail')
      return resolve(ref)
    }
    const failed = await read(failure !== 'initial key')
    expect(failed).toMatchObject({ status: 'error', balance: null, error: { code: failure === 'final root' ? 'BAD_BASE_URL' : 'USAGE_RPC' } })
    expect(failed.scopeId).toBeUndefined()
    expect(JSON.stringify(failed)).not.toMatch(/sensitive lookup detail|private-mirror-url/)
    h.ctx.credentials.resolve = resolve
    h.liveConfig.baseURL = undefined
    const next = await read()
    expect(next.status).toBe('ok')
    expect(next.scopeId).not.toBe(original.scopeId)
  })

  it('streams testModel through DSH llm service and redacts any echoed secret', async () => {
    const h = createHarness(
      {
        'starapi-claude': {
          api: 'anthropic-messages',
          compat: { forceAdaptiveThinking: true },
          reasoning: 'high',
          models: [buildClaudeEntry({ id: 'claude-opus-4-8', state: 'ok', off: true, cap: 128_000 })],
        },
      },
      {
        storedKeys: { STARAPI_CLAUDE_API_KEY: CLAUDE_KEY },
        llmStream: async function* () {
          yield { type: 'reasoning-delta', text: 'thinking' }
          yield { type: 'text-delta', text: `pong ${CLAUDE_KEY}` }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
    )

    const res = await h.controller.testModel({ group: 'claude', model: 'claude-opus-4-8', effort: 'high' })
    expect(res.passed).toBe(true)
    expect(res.thought).toBe(true)
    expect(res.text).toBe('pong REDACTED')
    expect(res.text).not.toContain(CLAUDE_KEY)
  })

  it('validates Typert RPC codecs, coded errors, settings namespace matching, and HMR retry', async () => {
    expect(STARAPI_REMOTE_INVOCATIONS.map((d) => d.method)).toEqual([
      'getAllStates',
      'syncVisibility',
      'getGroupState',
      'startConnect',
      'removeGroup',
      'pruneCatalogModels',
      'fillCatalogSpecs',
      'planUsage',
      'planSignIn',
      'planSignOut',
      'planLogin',
      'planCancel',
      'readUsage',
      'testModel',
      'startGrokSignIn',
      'cancelGrokSignIn',
      'agyReadQuota',
      'agyListModels',
      'agyListAccounts',
      'agyStartAccountLogin',
      'agyImportAccountRefreshToken',
      'agySubmitAccountCallback',
      'agyCancelAccountLogin',
      'agyActivateAccount',
      'agyRemoveAccount',
      'agyInstallCli',
      'agyGetStorageStats',
      'agyMaintainStorage',
    ])
    expect(parseGroupRequest({ group: 'rc-codex' })).toEqual({ group: 'rc-codex' })
    expect(() => parseGroupRequest({ group: 'unknown' })).toThrow(TypeError)
    expect(parseStartConnectRequest({ group: 'claude', key: 'sk-12345678' })).toEqual({
      group: 'claude',
      key: 'sk-12345678',
    })
    expect(parseRemoveGroupRequest({ group: 'codex', forgetKey: true })).toEqual({
      group: 'codex',
      forgetKey: true,
    })
    expect(parseReadUsageRequest(undefined)).toBeUndefined()
    expect(parseTestModelRequest({ group: 'claude', model: ' claude-opus-5 ', effort: ' high ' })).toEqual({
      group: 'claude',
      model: 'claude-opus-5',
      effort: 'high',
    })

    const err = new StarapiError('KEY_MALFORMED', 'bad token')
    expect(decodeCodedError(new Error(err.message))).toEqual({ code: 'KEY_MALFORMED', detail: 'bad token' })

    expect(
      matchSettingsNamespace([{ ns: 'include:other' }, { ns: 'include:starapi', revision: 4 }]),
    ).toEqual({ ns: 'include:starapi', revision: 4 })

    const h = createHarness()
    const all = await h.controller.getAllStates()
    expect(parseAllStatesResult(all).groups.claude.providerId).toBe('starapi-claude')

    // HMR retry on `already registered`
    let registerCalls = 0
    let disposed = false
    let cleanupFn: (() => void) | undefined
    const fakeCtx = {
      logger: { info: () => undefined, warn: () => undefined },
      inject(_deps: string[], fn: (scope: unknown) => void) {
        fn({
          get: () => ({
            register: () => {
              registerCalls += 1
              if (registerCalls === 1) throw new Error('Package face already registered')
              return () => {
                disposed = true
              }
            },
          }),
          effect: (cb: () => () => void) => {
            cleanupFn = cb()
          },
        })
      },
    }
    registerStarapiRemote(fakeCtx as never)
    await new Promise((r) => setTimeout(r, 160))
    expect(registerCalls).toBe(2)
    cleanupFn?.()
    expect(disposed).toBe(true)
  })
})
