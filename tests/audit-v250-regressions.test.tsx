/**
 * v2.5.0+ Deep Debug & Qwen Token Plan / DSH 0.3.0 Regression Suite.
 *
 * Covers:
 * 1. Qwen Token Plan `deepseek-v4.1-flash-1214`, Team models, Day-0 dynamic discovery on `token-plan.*`,
 *    `happyhorse` / retired `-preview` filtering, and MiniMax M Plan `DeepSeek-Flash`.
 * 2. `catalog-key` hidden model preservation across scan / spec-fill / prune & `profile.baseURL` (MiniMax CN).
 * 3. Typert `STARAPI_REMOTE_INVOCATIONS` `result.decode` runtime execution & `decodeCodedError` precedence.
 * 4. `ThirdPartyUsagePill` synchronous Coding Plan -> Grok (`xai`) switch crash prevention + Grok remaining breakdown.
 * 5. `dsh-llm-pi-ai` 0.3.0 `off`-only `reasoningEfforts` guard (`grokReasoningEffortsFor` / `ladderFromValues`) & `parseGrokBilling`.
 * 6. `gpt-6.3-astra` specs, `largestCap` status-0 budget inconclusive safety, and outage re-probe `CatalogStore` preservation.
 * 7. Qwen >100% quota overrun clamping, `login_qwencloud_ticket` redaction, MiniMax count-only percent, & `PlanController` epoch guard.
 * 8. Client `planSignIn` gateway cache invalidation, split Settings tab counts, and `AdvancedTab` background account-switch refresh.
 */
import React from 'react'
import TestRenderer, { act } from 'react-test-renderer'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildCodexEntry,
  buildRcCodexEntry,
  CatalogStore,
  FAMILIES,
  grokReasoningEffortsFor,
  isCatalogModelSupported,
  isDedicatedPlanEndpoint,
  liveHostConfig,
  parseGrokBilling,
  PiAiProviderBackend,
  PLAN_SUPPORTED_MODELS,
  ThirdPartyController,
} from '../src/index.js'
import type { HostContextLike } from '../src/core/backend.js'
import type { StoredProviderProfile } from '../src/core/families.js'
import { scanCatalogModels, unsupportedConfiguredIds } from '../src/core/catalog-providers.js'
import { MODELS_DEV_SNAPSHOT } from '../src/core/models-dev-snapshot.js'
import { ladderFromValues, ModelsDevSource } from '../src/core/model-specs.js'
import { assembleQwenUsage, parseMinimax, QWEN_SESSION_KEY, redactPlanMessage } from '../src/core/plans.js'
import { PlanController } from '../src/core/plan-controller.js'
import { probeClaude } from '../src/core/probe.js'
import {
  decodeCodedError,
  GROUP_IDS,
  GROUP_META,
  modelHideKey,
  STARAPI_REMOTE_INVOCATIONS,
} from '../src/shared/rpc-contract.js'
import type {
  GatewayId,
  GroupId,
  GroupStateView,
  StorageStatsResult,
  UsageSnapshot,
} from '../src/shared/rpc-contract.js'
import { createStarapiClientApi } from '../src/client/remote.js'
import type { PillConfigSnapshot, StarapiClientApi } from '../src/client/remote.js'
import { createStaticTranslator } from '../src/client/i18n.js'
import { AdvancedTab, extractAdvancedSettings } from '../src/client/settings/AdvancedTab.js'
import { ThirdPartySettingsCard } from '../src/client/settings/SettingsCard.js'
import { ThirdPartyUsagePill } from '../src/client/usage-pill.js'
import { setupDom, teardownDom } from './helpers/dom.js'
import { composerSlotProps, settingsSlotProps } from './helpers/slot-props.js'

afterEach(() => {
  teardownDom()
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

function makeHostDouble(
  initialProviders: Record<string, StoredProviderProfile> = {},
  keys: Record<string, string> = {},
) {
  let entry = {
    options: {
      id: 'llm-pi-ai',
      config: { providers: structuredClone(initialProviders) },
    },
  }
  const records: Record<string, { kind?: string; configured?: boolean; payload?: unknown }> = {}
  const ctx: HostContextLike = {
    logger: { info: () => {}, warn: () => {} },
    credentials: {
      describe: async (ref) => ({ configured: Boolean(keys[ref]) }),
      resolve: async (ref) => (keys[ref] ? { value: keys[ref] } : undefined),
      set: async (ref, val) => {
        keys[ref] = val
      },
      unset: async (ref) => {
        delete keys[ref]
      },
      describeRecord: async (k) => (records[k] ? { configured: true, ...records[k] } : { configured: false }),
      readRecord: async (k) => records[k],
      modifyRecord: async (k, updater) => {
        const next = await updater(records[k])
        if (next) records[k] = next
        else delete records[k]
        return next
      },
      deleteRecord: async (k) => {
        delete records[k]
      },
    },
    get(name: string) {
      if (name !== 'configEditor') return undefined
      return {
        entries: () => [entry],
        edit: async (_target: unknown, change: (cur: Record<string, unknown>) => Record<string, unknown>) => {
          entry = {
            options: {
              id: 'llm-pi-ai',
              config: change(structuredClone(entry.options.config)) as typeof entry.options.config,
            },
          }
        },
      }
    },
  }
  return {
    ctx,
    records,
    readProviders: () => entry.options.config.providers,
  }
}

function idleGroupState(group: GroupId, overrides: Partial<GroupStateView> = {}): GroupStateView {
  const meta = GROUP_META[group]
  return {
    group,
    providerId: meta.providerId,
    gateway: meta.gateway,
    baseURL: meta.defaultRoot,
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
    lastSync: null,
    ...overrides,
  }
}

describe('1. Qwen Token Plan & MiniMax M Plan live discovery + Day-0 future model support', () => {
  const specs = new ModelsDevSource({ cachePath: null, offline: true, snapshot: MODELS_DEV_SNAPSHOT })

  it('discovers deepseek-v4.1-flash-1214 and Team models on Qwen Token Plan with full verified specs, and skips happyhorse/retired aliases', async () => {
    expect(PLAN_SUPPORTED_MODELS['qwen-plan']?.has('deepseek-v4.1-flash-1214')).toBe(true)
    expect(PLAN_SUPPORTED_MODELS['qwen-plan']?.has('kimi-k3.1-pro')).toBe(true)
    expect(isDedicatedPlanEndpoint('qwen-plan', FAMILIES['qwen-plan'].defaultRoot)).toBe(true)
    expect(isDedicatedPlanEndpoint('zai', FAMILIES.zai.defaultRoot)).toBe(false)

    const livePayload = {
      data: [
        { id: 'qwen4-max' },
        { id: 'deepseek-v4.1-flash-1017' },
        { id: 'deepseek-v4.1-flash-1214' },
        { id: 'qwen4.9-future-max' }, // Unreleased future chat model on dedicated token-plan.* host
        { id: 'happyhorse-1.1-i2v' },
        { id: 'happyhorse-1.1-t2v' },
        { id: 'qwen4-max-preview' },
        { id: 'qwen3.8-max-preview' },
        { id: 'wan3.0-video' },
        { id: 'auto' },
        { id: 'decision-model' },
      ],
    }

    const scanned = await scanCatalogModels(
      FAMILIES['qwen-plan'],
      FAMILIES['qwen-plan'].defaultRoot,
      'sk-sp-test',
      (async () => jsonResponse(livePayload)) as unknown as typeof fetch,
    )
    expect(scanned.ids).toEqual([
      'qwen4-max',
      'deepseek-v4.1-flash-1017',
      'deepseek-v4.1-flash-1214',
      'qwen4.9-future-max',
    ])
    expect(scanned.skipped).toEqual(
      expect.arrayContaining([
        'happyhorse-1.1-i2v',
        'happyhorse-1.1-t2v',
        'qwen4-max-preview',
        'qwen3.8-max-preview',
        'wan3.0-video',
        'auto',
        'decision-model',
      ]),
    )

    const ds1214Spec = await specs.spec('qwen-plan', 'deepseek-v4.1-flash-1214')
    expect(ds1214Spec).toMatchObject({
      name: 'DeepSeek V4.1 Flash 1214',
      contextWindow: 1_000_000,
      maxTokens: 384_000,
      input: ['text', 'image'],
      reasoningEfforts: { low: 'low', high: 'high', max: 'max' },
    })

    // A future model returned by the live report is treated as supported, whereas an arbitrary stale ID is not.
    const liveIds = new Set(scanned.ids)
    expect(isCatalogModelSupported('qwen-plan', 'qwen4.9-future-max', liveIds)).toBe(true)
    expect(isCatalogModelSupported('qwen-plan', 'legacy-dashscope-offplan', liveIds)).toBe(false)
    expect(
      unsupportedConfiguredIds(
        FAMILIES['qwen-plan'],
        { models: [{ id: 'qwen4.9-future-max' }, { id: 'legacy-dashscope-offplan' }] },
        liveIds,
      ),
    ).toEqual(['legacy-dashscope-offplan'])
  })

  it('discovers DeepSeek-Flash on MiniMax M Plan while still blocking off-plan MiniMax-M3 and MiniMax-M4-Highspeed', async () => {
    const scanned = await scanCatalogModels(
      FAMILIES.minimax,
      FAMILIES.minimax.defaultRoot,
      'mm-key',
      (async () =>
        jsonResponse({
          data: [
            { id: 'MiniMax-M4' },
            { id: 'MiniMax-M4-Highspeed' },
            { id: 'MiniMax-M3.1-Flash' },
            { id: 'DeepSeek-Flash' },
            { id: 'MiniMax-M3' },
            { id: 'MiniMax-M2.7' },
          ],
        })) as unknown as typeof fetch,
    )
    expect(scanned.ids).toEqual(['MiniMax-M4', 'MiniMax-M3.1-Flash', 'DeepSeek-Flash'])
    expect(scanned.skipped).toEqual(['MiniMax-M4-Highspeed', 'MiniMax-M3', 'MiniMax-M2.7'])

    const mmDs = await specs.spec('minimax', 'DeepSeek-Flash')
    expect(mmDs).toMatchObject({
      name: 'DeepSeek V4.1 Flash 1214',
      contextWindow: 1_000_000,
      maxTokens: 393_216,
      input: ['text', 'image'],
    })
  })
})

describe('2. catalog-key hidden models & custom profile.baseURL (MiniMax CN)', () => {
  it('uses profile.baseURL for MiniMax CN and preserves hidden hand-tuned models across scan & spec-fill', async () => {
    const tunedHidden = {
      id: 'MiniMax-M4',
      name: 'My Tuned M4',
      contextWindow: 1_000_000,
      maxTokens: 111_111,
      input: ['text', 'image'],
      reasoningEfforts: { high: 'high', max: 'max' },
    }
    const { ctx, readProviders } = makeHostDouble(
      {
        minimax: {
          apiKeyEnv: 'MINIMAX_API_KEY',
          baseURL: 'https://api.minimaxi.com/anthropic',
          models: [{ id: 'MiniMax-M3.1-Flash' }],
        },
      },
      { MINIMAX_API_KEY: 'sk-mm-cn' },
    )
    const catalog = new CatalogStore(null)
    catalog.setConnected(
      'minimax',
      [tunedHidden as never, { id: 'MiniMax-M3.1-Flash' } as never],
      { at: 1, models: [], dropped: [], skipped: [], upstreamDown: false },
    )
    const requestedUrls: string[] = []
    const controller = new ThirdPartyController({
      ctx,
      backend: new PiAiProviderBackend(ctx),
      catalog,
      config: liveHostConfig({
        hiddenModels: [modelHideKey('minimax', 'MiniMax-M4')],
      }),
      specs: new ModelsDevSource({ cachePath: null, offline: true, snapshot: MODELS_DEV_SNAPSHOT }),
      fetchImpl: (async (url) => {
        requestedUrls.push(String(url))
        return jsonResponse({ data: [{ id: 'MiniMax-M4' }, { id: 'MiniMax-M3.1-Flash' }, { id: 'DeepSeek-Flash' }] })
      }) as typeof fetch,
    })

    await controller.startConnect('minimax')
    for (let i = 0; i < 40; i++) {
      const st = await controller.getGroupState('minimax')
      if (!st.job.running) break
      await new Promise((r) => setTimeout(r, 10))
    }

    // Queried the CN host from profile.baseURL, NOT global api.minimax.io!
    expect(requestedUrls).toEqual(['https://api.minimaxi.com/anthropic/v1/models'])
    const st = await controller.getGroupState('minimax')
    // Hidden MiniMax-M4 was NOT reported as newly added, and its hand-tuned maxTokens survived!
    expect(st.job.detail).toBe('added: DeepSeek-Flash')
    expect(st.models.find((m) => m.id === 'MiniMax-M4')?.maxTokens).toBe(111_111)
    // Route in llm-pi-ai contains only visible models
    expect(readProviders().minimax?.models?.map((m) => m.id)).toEqual(['MiniMax-M3.1-Flash', 'DeepSeek-Flash'])
    await controller.disposeAsync()
  })
})

describe('3. Typert result.decode runtime wiring & decodeCodedError precedence', () => {
  it('wires result.decode on every invocation and backfills missing groups from legacy hosts', () => {
    for (const inv of STARAPI_REMOTE_INVOCATIONS) {
      expect(inv.result?.mode, inv.method).toBe('strict')
      expect(inv.result?.mode === 'strict' ? typeof inv.result.decode : undefined, inv.method).toBe('function')
    }
    const getAll = STARAPI_REMOTE_INVOCATIONS.find((i) => i.method === 'getAllStates')!
    const legacyRaw = {
      groups: {
        claude: idleGroupState('claude'),
        codex: idleGroupState('codex'),
        'rc-claude': idleGroupState('rc-claude'),
        'rc-codex': idleGroupState('rc-codex'),
      },
      hiddenModels: [],
      usagePillEnabled: true,
      usagePollMinutes: 5,
    }
    if (!getAll.result || getAll.result.mode !== 'strict' || !getAll.result.decode) {
      throw new Error('expected strict result codec with decode')
    }
    const decoded = getAll.result.decode(legacyRaw) as { groups: Record<GroupId, GroupStateView> }
    for (const id of GROUP_IDS) {
      expect(decoded.groups[id]?.group).toBe(id)
    }
  })

  it('decodeCodedError prefers bracketed [CODE] over generic transport error.code', () => {
    const err = Object.assign(new Error('[KEY_INVALID] Qwen rejected the stored key'), {
      code: 'gateway/internal',
    })
    expect(decodeCodedError(err)).toEqual({
      code: 'KEY_INVALID',
      detail: 'Qwen rejected the stored key',
    })
  })
})

describe('4. ThirdPartyUsagePill synchronous Coding Plan -> Grok switch & remaining breakdown', () => {
  it('does not crash or render NaN% when switching synchronously from qwen-token-plan to xai', async () => {
    setupDom()
    let currentRoute = { provider: 'qwen-token-plan', model: 'qwen4-max' }
    const listeners = new Set<() => void>()
    const store = {
      subscribe: (fn: () => void) => {
        listeners.add(fn)
        return () => listeners.delete(fn)
      },
      getSnapshot: () => ({ current: currentRoute }),
    }
    const qwenSnap: UsageSnapshot = {
      status: 'ok',
      gateway: 'qwen',
      group: 'qwen-plan',
      updatedAt: '2026-12-16T00:00:00Z',
      balance: 77,
      unit: '%',
      todayRequests: null,
      todayTokens: null,
      planUsage: { plan: 'Token Plan Pro', monthPercent: 23 },
      subscription: { plan: 'Token Plan Pro', monthPercent: 23 } as never,
    }
    const grokSnap: UsageSnapshot = {
      status: 'ok',
      gateway: 'xai',
      group: 'grok-xai',
      updatedAt: '2026-12-16T00:00:00Z',
      balance: 10,
      unit: 'USD',
      todayRequests: null,
      todayTokens: null,
      subscription: {
        plan: 'SuperGrok Plus',
        percent: 31,
        period: 'weekly',
        products: [{ product: 'chat', percent: 31 }],
      },
    }
    let pillCfg: PillConfigSnapshot = { enabled: true, pollMinutes: 0 }
    const api = {
      readGatewayUsage: async (gw: GatewayId) => (gw === 'xai' ? grokSnap : qwenSnap),
      getCachedGatewayUsage: (gw: GatewayId) => (gw === 'qwen' ? qwenSnap : null),
      subscribeGatewayUsage: () => () => undefined,
      getPillConfig: () => pillCfg,
      setPillConfig: (next: PillConfigSnapshot) => { pillCfg = next },
      subscribePillConfig: () => () => undefined,
      subscribeStatesChanged: () => () => undefined,
    } as unknown as StarapiClientApi

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<ThirdPartyUsagePill {...composerSlotProps} store={store} api={api} />)
    })
    expect(JSON.stringify(renderer.toJSON())).toContain('77%')

    // Switch synchronously to xai while `data` state still holds `qwenSnap` (no cached xai yet!)
    await act(async () => {
      currentRoute = { provider: 'xai', model: 'grok-4.7' }
      for (const fn of listeners) fn()
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })

    const text = JSON.stringify(renderer.toJSON())
    expect(text).not.toContain('NaN')
    expect(text).toContain('SuperGrok Plus')
    expect(text).toContain('69%')
    await act(async () => {
      renderer.unmount()
    })
  })
})

describe('5. dsh-llm-pi-ai off-only reasoningEfforts guard & Grok billing limit:0', () => {
  it('returns false/undefined when the only mapped effort level is off', () => {
    expect(grokReasoningEffortsFor(['none'])).toBe(false)
    expect(grokReasoningEffortsFor(['none', 'high'])).toEqual({ off: 'none', high: 'high' })
    expect(ladderFromValues(['none'])).toBeUndefined()
    expect(ladderFromValues(['off', 'ultra'])).toBeUndefined()
    expect(ladderFromValues(['none', 'low'])).toEqual({ off: 'none', low: 'low' })
  })

  it('distinguishes exhausted, unknown, and malformed billing', () => {
    const exhausted = parseGrokBilling({
      subscription_tier: 'SuperGrok',
      config: { used: { val: 500 }, monthlyLimit: { val: 0 } },
    })
    expect(exhausted.percent).toBe(100)

    expect(parseGrokBilling({ config: { used: { val: 0 }, monthlyLimit: { val: 0 } } }).percent).toBeNull()
    expect(parseGrokBilling({ subscription_tier: 'SuperGrok', config: {} })).toMatchObject({ plan: 'SuperGrok', percent: null })
    expect(() => parseGrokBilling({ config: [] })).toThrow(/no config/)
    expect(() => parseGrokBilling({ config: {}, error: { code: 'server_error' } })).toThrow(/error response/)
  })
})

describe('6. gpt-6.3-astra specs, largestCap budget safety & outage re-probe preservation', () => {
  it('provides 128K cap and xhigh/max fallback for gpt-6.3-astra and vetoes fake off on RC Codex', () => {
    const unverifiedProbe = { id: 'gpt-6.3-astra', state: 'unknown' as const, verified: false, off: true }
    const codex = buildCodexEntry(unverifiedProbe)
    expect(codex.maxTokens).toBe(128_000)
    expect(codex.contextWindow).toBe(272_000)
    expect(Object.keys(codex.reasoningEfforts as Record<string, unknown>)).toEqual([
      'low',
      'medium',
      'high',
      'xhigh',
      'max',
    ])

    const rcCodex = buildRcCodexEntry(unverifiedProbe)
    expect(rcCodex.maxTokens).toBe(128_000)
    expect(Object.hasOwn(rcCodex.reasoningEfforts as Record<string, unknown>, 'off')).toBe(false)
  })

  it('marks cap unconfirmed instead of locking in 64K when budget runs out mid-probe', async () => {
    let calls = 0
    // Availability (200) -> 128K transient 503 (+ retry 503) -> 64K 200 -> re-check 128K hits network/budget drop (throws)
    const fetchImpl = (async (_url: unknown, init?: RequestInit) => {
      calls += 1
      const body = init?.body ? (JSON.parse(String(init.body)) as { max_tokens?: number }) : {}
      if (body.max_tokens === 16) return jsonResponse({ id: 'm' }, 200)
      if (body.max_tokens === 128_000 && calls <= 3) return jsonResponse({ error: 'busy' }, 503)
      if (body.max_tokens === 64_000) return jsonResponse({ id: 'm' }, 200)
      throw new Error('network reset during 128K re-test')
    }) as unknown as typeof fetch

    const outcome = await probeClaude('https://relay.example', 'sk-test', 'claude-opus-5-5', Date.now() + 30_000, 5_000, fetchImpl)
    expect(outcome.cap).toBeUndefined()
    expect(outcome.verified).toBe(false)
    expect(outcome.reason).toBe('output cap unconfirmed')
  })
})

describe('7. Qwen >100% quota overrun, ticket redaction, MiniMax count-only percent & PlanController epoch', () => {
  it('clamps Qwen >1.0 quota overrun to 100% used instead of dividing by 100, and redacts login_qwencloud_ticket', () => {
    const zelda = (inner: unknown) => ({ data: { DataV2: { data: { data: inner } } } })
    const u = assembleQwenUsage({
      usage: zelda({ per1MonthPercentage: 1.04 }),
      subscription: zelda({ specCode: 'pro' }),
      quota: zelda({ pro: { monthly: 200_000 } }),
    })
    expect(u.monthPercent).toBe(100)
    expect(u.monthUsed).toBe(200_000)

    expect(redactPlanMessage('Cookie: login_qwencloud_ticket=SUPER_SECRET_TICKET; a=1')).toContain(
      'login_qwencloud_ticket=REDACTED',
    )
    expect(redactPlanMessage('Cookie: login_qwencloud_ticket=SUPER_SECRET_TICKET; a=1')).not.toContain(
      'SUPER_SECRET_TICKET',
    )

    const mm = parseMinimax({
      base_resp: { status_code: 0 },
      model_remains: [{ model_name: 'general', current_interval_total_count: 400, current_interval_usage_count: 300 }],
    })
    expect(mm.sessionUsed).toBe(100)
    expect(mm.sessionPercent).toBe(25)
  })

  it('prevents an in-flight PlanController.readUsage from poisoning cache after signOut()', async () => {
    const { ctx, records } = makeHostDouble()
    records[QWEN_SESSION_KEY] = { kind: 'grant', payload: { type: 'cookie', cookie: 'login_qwencloud_ticket=old' } }

    let releaseFetch!: () => void
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve
    })
    const zelda = (inner: unknown) => ({ data: { DataV2: { data: { data: inner } } } })
    const plans = new PlanController(ctx, {
      fetchImpl: (async (url) => {
        if (String(url).includes('info.json')) {
          await gate
          return jsonResponse({ data: { secToken: 'tok' } })
        }
        return jsonResponse(zelda({ per1MonthPercentage: 0.25, specCode: 'pro' }))
      }) as typeof fetch,
    })

    const slowRead = plans.readUsage('qwen')
    await new Promise((r) => setTimeout(r, 10))
    const signedOut = await plans.signOut()
    expect(signedOut.configured).toBe(false)

    // Let the stale pre-signOut request finish; it must NOT repopulate `_cache`!
    releaseFetch()
    await slowRead
    const subsequent = await plans.readUsage('qwen')
    expect(subsequent.configured).toBe(false)
    expect(subsequent.usage).toBeNull()
  })
})

describe('8. Client planSignIn cache invalidation, split tab counts & AdvancedTab background account switch', () => {
  it('invalidates cached qwen error in createStarapiClientApi when planSignIn succeeds', async () => {
    let authed = false
    const face = {
      getAllStates: async () => ({}),
      readUsage: async () =>
        authed
          ? {
              status: 'ok',
              gateway: 'qwen',
              group: 'qwen-plan',
              updatedAt: '2026-12-16T00:00:00Z',
              balance: 80,
              unit: '%',
              todayRequests: null,
              todayTokens: null,
              planUsage: { monthPercent: 20 },
            }
          : {
              status: 'error',
              gateway: 'qwen',
              group: 'qwen-plan',
              updatedAt: '2026-12-16T00:00:00Z',
              balance: null,
              unit: null,
              todayRequests: null,
              todayTokens: null,
              error: { code: 'PLAN_SIGN_IN_REQUIRED', detail: 'need login' },
            },
      planSignIn: async () => {
        authed = true
        return {
          provider: 'qwen',
          configured: true,
          status: 'authorized',
          error: null,
          usage: { monthPercent: 20 },
          fetchedAt: Date.now(),
        }
      },
    }
    const api = createStarapiClientApi({
      get: (name) => (name === 'remote.starapi' ? face : undefined),
    })

    const initial = await api.readGatewayUsage('qwen', { group: 'qwen-plan' })
    expect(initial.status).toBe('error')
    expect(api.getCachedGatewayUsage('qwen')?.status).toBe('error')

    await api.planSignIn('a=b')
    // Cache was immediately cleared on sign-in!
    expect(api.getCachedGatewayUsage('qwen')).toBeNull()
  })

  it('splits configured badges between Providers & Keys and Built-in Providers tabs, and reloads AdvancedTab storage after background account switch', async () => {
    setupDom()
    const groups = Object.fromEntries(GROUP_IDS.map((id) => [id, idleGroupState(id)])) as Record<
      GroupId,
      GroupStateView
    >
    groups.claude = idleGroupState('claude', { configured: true })
    groups['qwen-plan'] = idleGroupState('qwen-plan', { configured: true })
    groups.zai = idleGroupState('zai', { configured: true })

    let storageCalls = 0
    const accountListeners = new Set<() => void>()
    const api = {
      getAllStates: async () => ({
        groups,
        hiddenModels: [],
        usagePillEnabled: true,
        usagePollMinutes: 5,
      }),
      syncVisibility: async () => ({
        groups,
        hiddenModels: [],
        usagePillEnabled: true,
        usagePollMinutes: 5,
      }),
      getGroupState: async (g: GroupId) => groups[g],
      startConnect: async (g: GroupId) => groups[g],
      removeGroup: async (g: GroupId) => groups[g],
      pruneCatalogModels: async (g: GroupId) => groups[g],
      fillCatalogSpecs: async (g: GroupId) => groups[g],
      planUsage: async () => [],
      planSignIn: async () => { throw new Error('unused') },
      planSignOut: async () => { throw new Error('unused') },
      planLogin: async () => { throw new Error('unused') },
      planCancel: async () => { throw new Error('unused') },
      testModel: async () => { throw new Error('unused') },
      startGrokSignIn: async () => groups['grok-xai'],
      cancelGrokSignIn: async () => groups['grok-xai'],
      readGatewayUsage: async () => { throw new Error('unused') },
      getCachedGatewayUsage: () => null,
      subscribeGatewayUsage: () => () => undefined,
      getPillConfig: () => ({ enabled: true, pollMinutes: 5 }),
      setPillConfig: () => {},
      subscribePillConfig: () => () => undefined,
      notifyStatesChanged: () => {},
      subscribeStatesChanged: () => () => undefined,
      agyGetStorageStats: async (): Promise<StorageStatsResult> => {
        storageCalls += 1
        return { status: 'ok', count: storageCalls, totalSize: `${storageCalls} MB` }
      },
      agySubscribeAccountChanged: (fn: () => void) => {
        accountListeners.add(fn)
        return () => accountListeners.delete(fn)
      },
    } as unknown as StarapiClientApi

    let cardRenderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      cardRenderer = TestRenderer.create(<ThirdPartySettingsCard {...settingsSlotProps} remote={{}} api={api} />)
    })
    await act(async () => {
      await new Promise((r) => setTimeout(r, 20))
    })
    const cardJson = JSON.stringify(cardRenderer.toJSON())
    expect(cardJson).toContain('供應商與 Key (1)')
    expect(cardJson).toContain('內置供應商 (2)')
    await act(async () => {
      cardRenderer.unmount()
    })

    // Test AdvancedTab background account switch reload
    const t = createStaticTranslator('zh')
    const draft = extractAdvancedSettings(undefined)
    let advRenderer!: TestRenderer.ReactTestRenderer
    storageCalls = 0
    await act(async () => {
      advRenderer = TestRenderer.create(
        <AdvancedTab draft={draft} disabled={false} onChange={() => {}} api={api} active={true} t={t} />,
      )
    })
    expect(storageCalls).toBe(1)

    // Tab becomes inactive (user switched to Antigravity tab)
    await act(async () => {
      advRenderer.update(
        <AdvancedTab draft={draft} disabled={false} onChange={() => {}} api={api} active={false} t={t} />,
      )
    })
    // Account changes while AdvancedTab is inactive -> no background RPC yet, marked stale
    await act(async () => {
      for (const fn of accountListeners) fn()
    })
    expect(storageCalls).toBe(1)

    // User returns to AdvancedTab -> immediately reloads storage stats for the new account!
    await act(async () => {
      advRenderer.update(
        <AdvancedTab draft={draft} disabled={false} onChange={() => {}} api={api} active={true} t={t} />,
      )
    })
    expect(storageCalls).toBe(2)
    await act(async () => {
      advRenderer.unmount()
    })
  })
})
