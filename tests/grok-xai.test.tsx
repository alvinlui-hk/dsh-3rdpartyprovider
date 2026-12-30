// @vitest-environment happy-dom
/**
 * v2.1.0 tests for Grok (xAI subscription) integration:
 * - Pure xAI `/v1/models`, `/v1/models/{id}`, and Grok CLI billing/settings parsers
 * - Atomic OAuth refresh inside `credentials.modifyRecord('llm-pi-ai/xai')`
 * - End-to-end Device-Code OAuth sign-in -> automatic catalog sync -> clean `providers.xai` write
 *   (no `apiKeyEnv`/`api`/`baseURL`, catalog-only `pricing` stripped from `cordis.patch.yml`)
 * - Live `hiddenModels` filtering (partial + 100% hidden + restore) and subscription quota caching
 * - React UI rendering for `GrokProviderCard` (device code, plan/quota bar), `ModelsTab` pricing
 *   & fixed reasoning, and `ThirdPartyUsagePill` subscription mode on `xai` routes
 */
import React from 'react'
import TestRenderer, { act } from 'react-test-renderer'
import { ComposerQuotaPill } from 'dsh-provider-ui'
import { describe, expect, it } from 'vitest'
import {
  CatalogStore,
  GROK_BILLING_URL,
  GROK_CREDENTIAL_KEY,
  GROK_MODELS_URL,
  GROK_SETTINGS_URL,
  GROK_TOKEN_URL,
  grokDisplayName,
  grokReasoningEffortsFor,
  liveHostConfig,
  parseGrokBilling,
  parseGrokModels,
  parseGrokSettings,
  PiAiProviderBackend,
  resolveGrokAccessToken,
  ThirdPartyController,
} from '../src/index.js'
import type {
  AuthorizationNoticeLike,
  AuthorizationServiceLike,
  StoredProviderProfile,
} from '../src/index.js'
import type { HostContextLike, HostCredentialGrantRecord } from '../src/core/backend.js'
import { GROUP_IDS, GROUP_META, modelHideKey } from '../src/shared/rpc-contract.js'
import type {
  AllStatesResult,
  GatewayId,
  GroupId,
  GroupStateView,
  UsageSnapshot,
} from '../src/shared/rpc-contract.js'
import type { PillConfigSnapshot, StarapiClientApi } from '../src/client/remote.js'
import { ThirdPartySettingsCard } from '../src/client/settings/SettingsCard.js'
import { ThirdPartyUsagePill } from '../src/client/usage-pill.js'
import { composerSlotProps, settingsSlotProps } from './helpers/slot-props.js'
import { nodeText } from './helpers/text.js'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

describe('Grok (xAI subscription) domain parsers & OAuth token lifecycle', () => {
  it('formats Grok display names, filters non-chat models, and extracts per-1M USD pricing', () => {
    expect(grokDisplayName('grok-4.7')).toBe('Grok 4.7')
    expect(grokDisplayName('grok-4.20-0309-reasoning')).toBe('Grok 4.20 (Reasoning)')
    expect(grokDisplayName('grok-5-preview-0612')).toBe('Grok 5 Preview')

    const parsed = parseGrokModels({
      data: [
        {
          id: 'grok-4.7',
          context_length: 500_000,
          prompt_text_token_price: 20_000, // $2 / 1M
          completion_text_token_price: 100_000, // $10 / 1M
          cached_prompt_text_token_price: 5_000, // $0.50 / 1M
          prompt_image_token_price: 20_000,
          long_context_threshold: 128_000,
          prompt_text_token_price_long_context: 40_000, // $4 / 1M
          completion_text_token_price_long_context: 200_000, // $20 / 1M
        },
        {
          id: 'grok-4.20-0309-non-reasoning',
          context_length: 1_000_000,
          prompt_text_token_price: 10_000,
          completion_text_token_price: 50_000,
          prompt_image_token_price: 0,
        },
        {
          id: 'grok-2-image-1212',
          completion_text_token_price: 10_000,
        },
        {
          id: 'grok-embedding-v1',
        },
      ],
    })

    expect(parsed.skipped).toEqual(['grok-2-image-1212', 'grok-embedding-v1'])
    expect(parsed.models).toHaveLength(2)
    expect(parsed.models[0]).toMatchObject({
      id: 'grok-4.7',
      name: 'Grok 4.7',
      contextWindow: 500_000,
      input: ['text', 'image'],
      pricing: {
        input: 2,
        output: 10,
        cachedInput: 0.5,
        longContextThreshold: 128_000,
        longContextInput: 4,
        longContextOutput: 20,
      },
    })
    expect(parsed.models[1]).toMatchObject({
      id: 'grok-4.20-0309-non-reasoning',
      input: ['text'],
    })

    expect(grokReasoningEffortsFor(['none', 'low', 'medium', 'high', 'xhigh'])).toEqual({
      off: 'none',
      low: 'low',
      medium: 'medium',
      high: 'high',
      xhigh: 'xhigh',
    })
    expect(grokReasoningEffortsFor([])).toBe(false)
    expect(grokReasoningEffortsFor(undefined)).toBe(false)
  })

  it('parses Grok subscription billing & settings payloads cleanly', () => {
    const billing = parseGrokBilling({
      subscription_tier: 'SuperGrok',
      config: {
        creditUsagePercent: 36.6,
        currentPeriod: {
          type: 'BILLING_PERIOD_WEEKLY',
          end: '2026-12-15T00:00:00Z',
        },
        productUsage: [
          { product: 'chat', usagePercent: 32.4 },
          { product: 'deepsearch', usagePercent: 4.2 },
        ],
        prepaidBalance: { val: 2550 },
      },
    })
    expect(billing).toEqual({
      plan: 'SuperGrok',
      percent: 37,
      period: 'weekly',
      resetAt: '2026-12-15T00:00:00.000Z',
      products: [
        { product: 'chat', percent: 32 },
        { product: 'deepsearch', percent: 4 },
      ],
      prepaidBalance: 25.5,
    })

    expect(
      parseGrokSettings({
        subscription_tier_display: 'SuperGrok Plus',
        default_model: 'grok-4.7',
      }),
    ).toEqual({
      plan: 'SuperGrok Plus',
      defaultModel: 'grok-4.7',
    })
  })

  it('does not turn a partial product breakdown into an account quota', () => {
    expect(parseGrokBilling({ config: {
      product_usage: [{ product: 'Build', usage_percent: 17 }, { product: 'chat', usage_percent: '0' },
        { product: 'image' }, { product: 'audio', usage_percent: -1 }],
      current_period: { type: 'BILLING_PERIOD_WEEKLY', end: '2026-12-31T00:00:00Z' },
    } })).toEqual({
      plan: null, percent: null, period: 'weekly', resetAt: '2026-12-31T00:00:00.000Z',
      products: [{ product: 'Build', percent: 17 }, { product: 'chat', percent: 0 }],
    })
    expect(parseGrokBilling({ config: { credit_usage_percent: '0' } }).percent).toBe(0)
    expect(parseGrokBilling({ config: { used: { val: 10 }, monthly_limit: { val: 25 } } }).percent).toBe(40)
  })

  it('reuses unexpired OAuth tokens and atomically refreshes near-expiry tokens inside modifyRecord', async () => {
    let record: HostCredentialGrantRecord | undefined = {
      kind: 'grant',
      configured: true,
      payload: {
        type: 'oauth',
        access: 'xai-valid-token',
        refresh: 'xai-refresh-1',
        expires: Date.now() + 30 * 60 * 1000,
      },
    }
    let refreshCalls = 0
    const fakeFetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === GROK_TOKEN_URL) {
        refreshCalls += 1
        return jsonResponse({
          access_token: 'xai-refreshed-token',
          refresh_token: 'xai-refresh-2',
          expires_in: 3600,
        })
      }
      return jsonResponse({}, 404)
    }) as typeof fetch

    const ctx: HostContextLike = {
      credentials: {
        describe: async () => undefined,
        resolve: async () => undefined,
        set: async () => {},
        unset: async () => {},
        describeRecord: async (key) => (key === GROK_CREDENTIAL_KEY && record ? { configured: true } : undefined),
        readRecord: async (key) => (key === GROK_CREDENTIAL_KEY ? record : undefined),
        modifyRecord: async (key, updater) => {
          if (key !== GROK_CREDENTIAL_KEY) return undefined
          record = (await updater(record)) ?? record
          return record
        },
        deleteRecord: async (key) => {
          if (key === GROK_CREDENTIAL_KEY) record = undefined
        },
      },
    }

    // 1. Valid token -> zero HTTP calls
    expect(await resolveGrokAccessToken(ctx, fakeFetch)).toBe('xai-valid-token')
    expect(refreshCalls).toBe(0)

    // 2. Near-expiry token -> refreshes and persists rotated refresh token
    record = {
      kind: 'grant',
      configured: true,
      payload: {
        type: 'oauth',
        access: 'xai-stale-token',
        refresh: 'xai-refresh-1',
        expires: Date.now() + 30_000,
      },
    }
    expect(await resolveGrokAccessToken(ctx, fakeFetch)).toBe('xai-refreshed-token')
    expect(refreshCalls).toBe(1)
    expect((record?.payload as { refresh?: string }).refresh).toBe('xai-refresh-2')
  })
})

describe('ThirdPartyController Grok OAuth sign-in, live hiddenModels sync, and subscription quota', () => {
  it('completes device-code OAuth sign-in, syncs Grok models cleanly to llm-pi-ai, toggles hiddenModels, and reads subscription usage', async () => {
    let grantRecord: HostCredentialGrantRecord | undefined
    let refuseWrite = false
    let reportedWindow = 500_000
    const piAiEntry = {
      options: {
        id: 'llm-pi-ai',
        config: {
          providers: {
            xai: {
              displayName: 'Custom Grok Name',
              headers: { 'X-Custom': 'keep-me' },
              // Stale API-key transport fields (older standalone plugin / hand edit) — must be stripped on write
              apiKeyEnv: 'XAI_API_KEY',
              api: 'openai-responses',
              baseURL: 'https://api.x.ai/v1',
            },
          } as Record<string, StoredProviderProfile>,
        },
      },
    }
    const configEditor = {
      entries: () => [piAiEntry],
      edit: async (_entry: unknown, change: (cur: Record<string, unknown>) => Record<string, unknown>) => {
        if (refuseWrite) throw new Error('fixture write failed')
        piAiEntry.options.config = change(structuredClone(piAiEntry.options.config)) as typeof piAiEntry.options.config
      },
    }

    let pushNotice!: (notice: AuthorizationNoticeLike) => void
    let finishAuth!: (outcome: { status: string }) => void
    const authService: AuthorizationServiceLike = {
      describe: () => ({
        inFlight: false,
        methods: [{ id: 'oauth', label: 'xAI Device OAuth' }],
      }),
      begin: ({ interaction }) => {
        pushNotice = (n) => interaction.notify(n)
        return new Promise((resolve) => {
          finishAuth = resolve
        })
      },
      cancel: () => {},
    }

    const llmService = {
      resolveModelInfo: async (provider: string, model: string) => ({ provider, model }),
      stream: async function* () {
        yield { type: 'text-delta', text: 'pong' }
        yield { type: 'finish', reason: { kind: 'stop' } }
      },
    }

    const fakeFetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === GROK_MODELS_URL) {
        return jsonResponse({
          data: [
            {
              id: 'grok-4.7',
              context_length: reportedWindow,
              prompt_text_token_price: 20_000,
              completion_text_token_price: 100_000,
              prompt_image_token_price: 20_000,
            },
            {
              id: 'grok-4.20-0309-reasoning',
              context_length: 1_000_000,
              prompt_text_token_price: 15_000,
              completion_text_token_price: 75_000,
              prompt_image_token_price: 15_000,
            },
            {
              id: 'grok-imagine-v2',
              completion_text_token_price: 10_000,
            },
          ],
        })
      }
      if (url === `${GROK_MODELS_URL}/grok-4.7`) {
        return jsonResponse({
          capabilities: {
            reasoning_effort: ['low', 'medium', 'high', 'xhigh'],
            default_reasoning_effort: 'high',
          },
        })
      }
      if (url === `${GROK_MODELS_URL}/grok-4.20-0309-reasoning`) {
        return jsonResponse({ capabilities: {} })
      }
      if (url === GROK_BILLING_URL) {
        return jsonResponse({
          subscription_tier: 'SuperGrok',
          config: {
            creditUsagePercent: 28,
            currentPeriod: { type: 'BILLING_PERIOD_WEEKLY', end: '2026-12-14T00:00:00Z' },
            productUsage: [{ product: 'chat', usagePercent: 28 }],
            prepaidBalance: { val: 1200 },
          },
        })
      }
      if (url === GROK_SETTINGS_URL) {
        return jsonResponse({ subscription_tier_display: 'SuperGrok Plus' })
      }
      return jsonResponse({ error: 'unexpected url ' + url }, 404)
    }) as typeof fetch

    const hiddenModels: string[] = []
    const ctx: HostContextLike = {
      get: (name) => {
        if (name === 'configEditor') return configEditor
        if (name === 'authorization') return authService
        if (name === 'llm') return llmService
        return undefined
      },
      credentials: {
        describe: async () => undefined,
        resolve: async () => undefined,
        set: async () => {},
        unset: async () => {},
        describeRecord: async (key) => (key === GROK_CREDENTIAL_KEY && grantRecord ? { configured: true } : undefined),
        readRecord: async (key) => (key === GROK_CREDENTIAL_KEY ? grantRecord : undefined),
        modifyRecord: async (key, updater) => {
          if (key !== GROK_CREDENTIAL_KEY) return undefined
          grantRecord = (await updater(grantRecord)) ?? grantRecord
          return grantRecord
        },
        deleteRecord: async (key) => {
          if (key === GROK_CREDENTIAL_KEY) grantRecord = undefined
        },
      },
    }

    const controller = new ThirdPartyController({
      ctx,
      backend: new PiAiProviderBackend(ctx),
      catalog: new CatalogStore(null),
      config: liveHostConfig({
        hiddenModels: { get: () => hiddenModels } as unknown as string[],
      }),
      fetchImpl: fakeFetch,
    })

    // 1. Start device-code sign-in and observe code + verification URL notice
    const pendingState = await controller.startGrokSignIn()
    expect(pendingState.oauth?.status).toBe('pending')
    expect(pendingState.oauth?.inFlight).toBe(true)

    pushNotice({
      message: 'Verify in browser',
      url: 'https://auth.x.ai/device',
      code: 'ABCD-1234',
    })
    const withCode = await controller.getGroupState('grok-xai')
    expect(withCode.oauth?.notices).toContainEqual({
      message: 'Verify in browser',
      url: 'https://auth.x.ai/device',
      code: 'ABCD-1234',
    })

    // 2. Complete authorization -> auto-syncs Grok models
    grantRecord = {
      kind: 'grant',
      configured: true,
      payload: {
        type: 'oauth',
        access: 'xai-oauth-secret-token',
        refresh: 'xai-refresh-secret',
        expires: Date.now() + 3600_000,
      },
    }
    finishAuth({ status: 'authorized' })

    for (let i = 0; i < 30; i++) {
      const s = await controller.getGroupState('grok-xai')
      if (!s.job.running && s.models.length === 2) break
      await new Promise((r) => setTimeout(r, 15))
    }

    const syncedState = await controller.getGroupState('grok-xai')
    expect(syncedState.keySet).toBe(true)
    expect(syncedState.configured).toBe(true)
    expect(syncedState.models.map((m) => m.id)).toEqual(['grok-4.7', 'grok-4.20-0309-reasoning'])
    expect(syncedState.models[0]?.pricing).toEqual({ input: 2, output: 10 })
    expect(syncedState.models[0]?.efforts).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(syncedState.models[1]?.efforts).toEqual([])
    expect(syncedState.models[1]?.effortsDisabled).toBeUndefined()
    expect(syncedState.report?.skipped).toEqual(['grok-imagine-v2'])

    // Verify written `providers.xai` preserves custom displayName/headers, omits api/apiKeyEnv/baseURL, and strips pricing
    const writtenProfile = piAiEntry.options.config.providers.xai!
    expect(writtenProfile.displayName).toBe('Custom Grok Name')
    expect(writtenProfile.headers).toEqual({ 'X-Custom': 'keep-me' })
    expect(writtenProfile.api).toBeUndefined()
    expect(writtenProfile.apiKeyEnv).toBeUndefined()
    expect(writtenProfile.baseURL).toBeUndefined()
    expect((writtenProfile.models?.[0] as Record<string, unknown>).pricing).toBeUndefined()

    // An xAI catalog read is not a successful sync if the route could not be saved.
    reportedWindow = 600_000
    refuseWrite = true
    await controller.startConnect('grok-xai')
    let afterFailure = await controller.getGroupState('grok-xai')
    for (let i = 0; i < 30 && afterFailure.job.running; i++) {
      await new Promise((r) => setTimeout(r, 15))
      afterFailure = await controller.getGroupState('grok-xai')
    }
    expect(afterFailure.job.phase).toBe('failed')
    expect(afterFailure.report).toEqual(syncedState.report)
    expect(afterFailure.models[0]?.contextWindow).toBe(500_000)
    refuseWrite = false

    // A second pass with no visibility change must be a no-op (stale transport fields no longer cause a perpetual diff)
    const idle = await controller.syncVisibility()
    expect(idle.groups['grok-xai'].lastSync?.outcome).toBe('unchanged')
    expect(piAiEntry.options.config.providers.xai?.baseURL).toBeUndefined()

    // 3. Hide one Grok model via syncVisibility -> route shrinks to 1 model, catalog retains both + pricing
    hiddenModels.push('xai/grok-4.20-0309-reasoning')
    const afterHideOne = await controller.syncVisibility()
    expect(afterHideOne.groups['grok-xai'].lastSync?.outcome).toBe('written')
    expect(piAiEntry.options.config.providers.xai?.models?.map((m) => m.id)).toEqual(['grok-4.7'])

    // Hide all Grok models -> route temporarily removed, un-hide -> restored with pricing still intact
    hiddenModels.push('xai/grok-4.7')
    const afterHideAll = await controller.syncVisibility()
    expect(afterHideAll.groups['grok-xai'].lastSync?.outcome).toBe('removed')
    expect(piAiEntry.options.config.providers.xai).toBeUndefined()

    hiddenModels.length = 0
    const afterRestore = await controller.syncVisibility()
    expect(afterRestore.groups['grok-xai'].lastSync?.outcome).toBe('written')
    expect(piAiEntry.options.config.providers.xai?.models?.map((m) => m.id)).toEqual([
      'grok-4.7',
      'grok-4.20-0309-reasoning',
    ])
    expect(afterRestore.groups['grok-xai'].models[0]?.pricing).toEqual({ input: 2, output: 10 })

    // 4. Subscription usage snapshot
    const usage = await controller.readUsage({ gateway: 'xai' })
    expect(usage.status).toBe('ok')
    expect(usage.subscription).toMatchObject({
      plan: 'SuperGrok Plus',
      percent: 28,
      period: 'weekly',
      prepaidBalance: 12,
    })

    // 5. Sign out + remove provider
    const afterRemove = await controller.removeGroup('grok-xai', true)
    expect(afterRemove.keySet).toBe(false)
    expect(afterRemove.configured).toBe(false)
    expect(grantRecord).toBeUndefined()
  })
})

describe('Grok Client UI: GrokProviderCard, ModelsTab pricing, and UsagePill subscription mode', () => {
  function makeEmptyGroup(id: GroupId): GroupStateView {
    const meta = GROUP_META[id]
    return {
      group: id,
      providerId: meta.providerId,
      gateway: meta.gateway,
      baseURL: `${meta.defaultRoot}/v1`,
      keySet: false,
      configured: false,
      allHidden: false,
      needsRepair: false,
      repairReasons: [],
      routeReady: false,
      canEdit: true,
      models: [],
      job: { running: false, phase: 'idle', done: 0, total: 0, error: null, detail: null, finishedAt: null },
      report: null,
    }
  }

  it('renders Grok OAuth device-code prompt, subscription bar, model pricing, and composer quota pill', async () => {
    const grokGroup: GroupStateView = {
      ...makeEmptyGroup('grok-xai'),
      keySet: false,
      configured: false,
      oauth: {
        authAvailable: true,
        methodLabel: 'xAI OAuth',
        status: 'idle',
        inFlight: false,
        notices: [],
        error: null,
      },
    }

    const groups = Object.fromEntries(
      GROUP_IDS.map((id) => [id, id === 'grok-xai' ? grokGroup : makeEmptyGroup(id)]),
    ) as Record<GroupId, GroupStateView>

    let pillCfg: PillConfigSnapshot = { enabled: true, pollMinutes: 5 }
    let signInCalls = 0
    let usagePercent: number | null = 31
    const api: StarapiClientApi = {
      getAllStates: async (): Promise<AllStatesResult> => ({
        groups: { ...groups },
        hiddenModels: [],
        usagePillEnabled: pillCfg.enabled,
        usagePollMinutes: pillCfg.pollMinutes,
      }),
      syncVisibility: async () => api.getAllStates(),
      getGroupState: async (g) => groups[g],
      startConnect: async (g) => groups[g],
      removeGroup: async (g) => groups[g],
      pruneCatalogModels: async (g: never) => { throw new Error("not used") },
      fillCatalogSpecs: async (g: never) => { throw new Error("not used") },
      planUsage: async () => [], planSignIn: async () => { throw new Error("not used") }, planSignOut: async () => { throw new Error("not used") }, planLogin: async () => { throw new Error("not used") }, planCancel: async () => { throw new Error("not used") },
      startGrokSignIn: async () => {
        signInCalls += 1
        groups['grok-xai'] = {
          ...groups['grok-xai'],
          oauth: {
            authAvailable: true,
            methodLabel: 'xAI OAuth',
            status: 'pending',
            inFlight: true,
            notices: [{ message: 'Enter code', url: 'https://auth.x.ai/device', code: 'GROK-9988' }],
            error: null,
          },
        }
        return groups['grok-xai']
      },
      cancelGrokSignIn: async () => groups['grok-xai'],
      testModel: async ({ group, model }) => ({
        passed: true,
        group,
        providerId: group === 'antigravity-acp' ? 'antigravity-acp' : GROUP_META[group].providerId,
        model,
        effort: null,
        text: 'pong',
        thought: true,
        ms: 35,
        failure: null,
      }),
      readGatewayUsage: async () => ({
        status: 'ok',
        gateway: 'xai' as GatewayId,
        group: 'grok-xai',
        updatedAt: '2026-12-08T00:00:00Z',
        balance: 15,
        unit: 'USD',
        todayRequests: null,
        todayTokens: null,
        subscription: {
          plan: 'SuperGrok Plus',
          percent: usagePercent,
          period: 'weekly',
          resetAt: '2026-12-15T00:00:00Z',
          products: [{ product: 'chat', percent: 31 }],
          prepaidBalance: 15,
        },
      }),
      getCachedGatewayUsage: () => null,
      subscribeGatewayUsage: () => () => undefined,
      getPillConfig: () => pillCfg,
      setPillConfig: (next) => {
        pillCfg = next
      },
      subscribePillConfig: () => () => undefined,
      notifyStatesChanged: () => {},
      subscribeStatesChanged: () => () => undefined,
    }

    const settle = async () => {
      for (let i = 0; i < 5; i++) {
        await act(async () => {
          await new Promise((r) => setTimeout(r, 10))
        })
      }
    }

    let cardRenderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      cardRenderer = TestRenderer.create(<ThirdPartySettingsCard {...settingsSlotProps} remote={{}} api={api} />)
    })
    await settle()

    // Click "登入 SuperGrok / X Premium" and verify device code GROK-9988 renders
    const signInBtn = cardRenderer.root.find(
      (n) => n.type === 'button' && nodeText(n).includes('登入 SuperGrok'),
    )
    await act(async () => {
      signInBtn.props.onClick()
    })
    await settle()
    expect(signInCalls).toBe(1)
    expect(JSON.stringify(cardRenderer.toJSON())).toContain('GROK-9988')

    // Simulate signed-in state with models & pricing, switch to Models tab
    groups['grok-xai'] = {
      ...groups['grok-xai'],
      keySet: true,
      configured: true,
      routeReady: true,
      oauth: {
        authAvailable: true,
        methodLabel: 'xAI OAuth',
        status: 'authorized',
        inFlight: false,
        notices: [],
        error: null,
      },
      models: [
        {
          id: 'grok-4.7',
          name: 'Grok 4.7',
          hideKey: modelHideKey('xai', 'grok-4.7'),
          providerId: 'xai',
          group: 'grok-xai',
          efforts: ['low', 'medium', 'high', 'xhigh'],
          maxTokens: null,
          contextWindow: 500_000,
          pricing: { input: 2, output: 10 },
          hidden: false,
        },
        {
          id: 'grok-4.20-0309-reasoning',
          name: 'Grok 4.20 (Reasoning)',
          hideKey: modelHideKey('xai', 'grok-4.20-0309-reasoning'),
          providerId: 'xai',
          group: 'grok-xai',
          efforts: [],
          effortsDisabled: true,
          maxTokens: null,
          contextWindow: 1_000_000,
          pricing: { input: 1.5, output: 7.5 },
          hidden: false,
        },
      ],
    }
    groups.claude = {
      ...groups.claude, configured: true, routeReady: true,
      models: [{
        id: 'claude-preview-fixture', name: 'Claude Preview Fixture',
        hideKey: modelHideKey(GROUP_META.claude.providerId, 'claude-preview-fixture'), providerId: GROUP_META.claude.providerId,
        group: 'claude', contextWindow: null, maxTokens: null, efforts: [], hidden: false,
      }],
    }

    const refreshBtn = cardRenderer.root.find(
      (n) => n.type === 'button' && nodeText(n).includes('重新整理狀態'),
    )
    await act(async () => {
      refreshBtn.props.onClick()
    })
    await settle()

    const providersJson = JSON.stringify(cardRenderer.toJSON())
    expect(providersJson).toContain('SuperGrok Plus')
    expect(providersJson).toContain('69%')

    const tabs = cardRenderer.root.findAll((n) => n.type === 'button' && n.props.role === 'tab')
    await act(async () => {
      tabs[1]!.props.onClick()
    })
    const modelsJson = JSON.stringify(cardRenderer.toJSON())
    expect(modelsJson).toContain('Grok 4.7 (grok-4.7)')
    expect(modelsJson).toContain('$2')
    expect(modelsJson).toContain('$10')
    expect(modelsJson).toContain('固定（無強度選項）')
    expect(modelsJson).toContain('Claude Preview Fixture')
    expect(modelsJson).toContain('未確認')

    await act(async () => {
      cardRenderer.unmount()
    })

    // Composer Quota Pill for `provider: 'xai'`
    const store = {
      subscribe: () => () => undefined,
      getSnapshot: () => ({ current: { provider: 'xai', model: 'grok-4.7' } }),
    }
    let pillRenderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      pillRenderer = TestRenderer.create(<ThirdPartyUsagePill {...composerSlotProps} store={store} api={api} />)
    })
    await settle()
    const pillJson = JSON.stringify(pillRenderer.toJSON())
    expect(pillJson).toContain('SuperGrok Plus')
    expect(pillJson).toContain('69%')

    usagePercent = null
    await act(async () => { pillRenderer.root.findByType(ComposerQuotaPill).props.onRefresh() })
    await settle()
    const partial = JSON.stringify(pillRenderer.toJSON())
    expect(partial).toContain('SuperGrok Plus')
    expect(partial).toContain('未知')
    expect(partial).not.toContain('69%')
    expect(pillRenderer.root.findByType(ComposerQuotaPill).props.percent).toBeNull()
    expect(pillRenderer.root.findByType(ComposerQuotaPill).props.miniBars).toBeUndefined()

    await act(async () => {
      pillRenderer.unmount()
    })
  })
})
