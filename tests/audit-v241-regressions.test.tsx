/**
 * Full-codebase audit & remediation regression suite (v2.4.1).
 *
 * Covers every bug fix and operational hardening invariant across:
 * 1. Catalog-key (`qwen-token-plan`, `zai`, `minimax`) data-loss guards & `specFillPending` convergence
 * 2. `CatalogStore.hydrateFromProfile` in-place metadata persistence & `ModelsDevSource` safety/cache validation
 * 3. Coding-plan null-coercion fixes, secret redaction (`sk_`, `xai-`), concurrent request coalescing & login race safety
 * 4. Grok non-JSON response handling, billing fallback & UI quota severity tone (remaining vs consumed)
 * 5. Controller root-URL fault isolation, `testModel` stream error redaction, `parseAllStatesResult` legacy compat & UI settings preservation
 * 6. Antigravity ACP package version resolution, Windows external URL safety, tar truncation & timeout guards, async bounded OTEL gunzip, `SessionStore` pre-load persistence & `pwsh`/`todo_write`/`skill` core tool tiering
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { gzipSync } from 'node:zlib'
import React from 'react'
import TestRenderer, { act } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { ToolSchema } from '@deepseek-ai/dsh-llm'
import {
  buildProviderProfile,
  CatalogStore,
  FAMILIES,
  GROK_BILLING_URL,
  GROK_CREDENTIAL_KEY,
  GROK_TOKEN_URL,
  liveHostConfig,
  PiAiProviderBackend,
  parseGrokBilling,
  redact,
  resolveGrokAccessToken,
  StarapiError,
  ThirdPartyController,
} from '../src/index.js'
import type { StoredProviderProfile } from '../src/index.js'
import type { HostContextLike, HostCredentialGrantRecord } from '../src/core/backend.js'
import { countSpecFillNow } from '../src/core/catalog-providers.js'
import {
  MODELS_DEV_MAX_BYTES,
  ModelsDevSource,
  SPEC_EXCEPTIONS,
  specFromModelsDev,
} from '../src/core/model-specs.js'
import { MODELS_DEV_SNAPSHOT } from '../src/core/models-dev-snapshot.js'
import {
  assembleQwenUsage,
  parseMinimax,
  parseZai,
  QWEN_SESSION_KEY,
  redactPlanMessage,
  ZAI_KEY_RECORD,
} from '../src/core/plans.js'
import { PlanController } from '../src/core/plan-controller.js'
import { fetchGrokSubscriptionUsage } from '../src/core/grok.js'
import {
  GROUP_IDS,
  GROUP_META,
  modelHideKey,
  parseAllStatesResult,
} from '../src/shared/rpc-contract.js'
import type {
  AllStatesResult,
  GatewayId,
  GroupId,
  GroupStateView,
  PlanUsageView,
  UsageSnapshot,
} from '../src/shared/rpc-contract.js'
import type { PillConfigSnapshot, StarapiClientApi } from '../src/client/remote.js'
import { createStaticTranslator, formatTokens } from '../src/client/i18n.js'
import { syncStatusText } from '../src/client/settings/ModelsTab.js'
import { PlanQuotaPanel } from '../src/client/settings/PlanQuotaPanel.js'
import { ThirdPartySettingsCard } from '../src/client/settings/SettingsCard.js'
import { ThirdPartyUsagePill } from '../src/client/usage-pill.js'
import { composerSlotProps, settingsSlotProps } from './helpers/slot-props.js'
import { setupDom, teardownDom } from './helpers/dom.js'
import { nodeText } from './helpers/text.js'
import { AGY_CLIENT_INFO } from '../src/antigravity/protocol/agent-link.js'
import { AntigravityHostController, openExternalUrl } from '../src/antigravity/host.js'
import { extractExecutableFromTar, installAgyCli } from '../src/antigravity/runtime/agy-cli-install.js'
import { McpToolBridge } from '../src/antigravity/bridge/mcp-bridge.js'
import { OTEL_AUTH_HEADER, OTEL_TRACES_PATH } from '../src/antigravity/bridge/otel-receiver.js'
import { SessionStore } from '../src/antigravity/session/session-store.js'
import type { SessionMapEntry } from '../src/antigravity/session/session-store.js'
import { planExposedTools } from '../src/antigravity/session/tool-args.js'

const tempDirs: string[] = []
const activeBridges: McpToolBridge[] = []

afterEach(async () => {
  vi.useRealTimers()
  teardownDom()
  for (const bridge of activeBridges.splice(0)) {
    await bridge.close().catch(() => undefined)
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function jsonResponse(body: unknown, status = 200, extraHeaders?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json', ...extraHeaders },
  })
}

function createPiAiHostDouble(
  initialProviders: Record<string, StoredProviderProfile>,
  envRefs: Record<string, string> = {},
) {
  const piAiEntry = {
    options: {
      id: 'llm-pi-ai',
      config: {
        providers: structuredClone(initialProviders),
      },
    },
  }
  const records: Record<string, HostCredentialGrantRecord | undefined> = {}
  const configEditor = {
    entries: () => [piAiEntry],
    edit: async (_entry: unknown, change: (cur: Record<string, unknown>) => Record<string, unknown>) => {
      piAiEntry.options.config = change(structuredClone(piAiEntry.options.config)) as typeof piAiEntry.options.config
    },
  }
  const ctx: HostContextLike = {
    get: (name: string) => (name === 'configEditor' ? configEditor : undefined),
    credentials: {
      describe: async (ref: string) => (Object.hasOwn(envRefs, ref) ? { configured: true } : undefined),
      resolve: async (ref: string) => (Object.hasOwn(envRefs, ref) ? { value: envRefs[ref] } : undefined),
      set: async (ref: string, val: string) => {
        envRefs[ref] = val
      },
      unset: async (ref: string) => {
        delete envRefs[ref]
      },
      describeRecord: async (key: string) => (records[key] ? { configured: true } : undefined),
      readRecord: async (key: string) => records[key],
      modifyRecord: async (
        key: string,
        updater: (cur: HostCredentialGrantRecord | undefined) => Promise<HostCredentialGrantRecord | undefined> | HostCredentialGrantRecord | undefined,
      ) => {
        const next = await updater(records[key])
        if (next) records[key] = next
        else delete records[key]
        return records[key]
      },
      deleteRecord: async (key: string) => {
        delete records[key]
      },
    },
  }
  return { ctx, piAiEntry, records }
}

function makeEmptyGroup(id: GroupId): GroupStateView {
  const meta = GROUP_META[id]
  return {
    group: id,
    providerId: meta.providerId,
    gateway: meta.gateway,
    baseURL: meta.authKind === 'api-key' && id !== 'claude' ? `${meta.defaultRoot}/v1` : meta.defaultRoot,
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

function createFakeClientApi(
  initialGroups?: Partial<Record<GroupId, GroupStateView>>,
  planRows: PlanUsageView[] = [],
  grokPercent = 12,
) {
  const groups = Object.fromEntries(
    GROUP_IDS.map((id) => [id, initialGroups?.[id] ?? makeEmptyGroup(id)]),
  ) as Record<GroupId, GroupStateView>

  let pillCfg: PillConfigSnapshot = { enabled: true, pollMinutes: 5 }
  const usageCache = new Map<GatewayId, UsageSnapshot>()
  let planUsageCalls = 0

  const api: StarapiClientApi = {
    getAllStates: async (): Promise<AllStatesResult> => ({
      groups: { ...groups },
      hiddenModels: [],
      usagePillEnabled: pillCfg.enabled,
      usagePollMinutes: pillCfg.pollMinutes,
    }),
    syncVisibility: async (): Promise<AllStatesResult> => api.getAllStates(),
    getGroupState: async (group) => groups[group],
    startConnect: async (group) => groups[group],
    removeGroup: async (group) => groups[group],
    pruneCatalogModels: async (group) => groups[group],
    fillCatalogSpecs: async (group) => groups[group],
    planUsage: async () => {
      planUsageCalls += 1
      return planRows
    },
    planSignIn: async () => planRows[0]!,
    planSignOut: async () => planRows[0]!,
    planLogin: async () => planRows[0]!,
    planCancel: async () => planRows[0]!,
    startGrokSignIn: async () => groups['grok-xai'],
    cancelGrokSignIn: async () => groups['grok-xai'],
    testModel: async ({ group, model, effort }) => ({
      passed: true,
      group,
      providerId: group === 'antigravity-acp' ? 'antigravity-acp' : GROUP_META[group].providerId,
      model,
      effort: effort ?? 'high',
      text: 'pong',
      thought: true,
      ms: 10,
      failure: null,
    }),
    readGatewayUsage: async (gateway) => {
      const snap: UsageSnapshot = {
        status: 'ok',
        gateway,
        group: 'grok-xai',
        updatedAt: '2026-12-10T00:00:00Z',
        balance: 20,
        unit: 'USD',
        todayRequests: null,
        todayTokens: null,
        subscription: {
          plan: 'SuperGrok Plus',
          percent: grokPercent,
          period: 'weekly',
          resetAt: '2026-12-14T00:00:00Z',
          products: [{ product: 'chat', percent: grokPercent }],
          prepaidBalance: 20,
        },
      }
      usageCache.set(gateway, snap)
      return snap
    },
    getCachedGatewayUsage: (gw) => usageCache.get(gw) ?? null,
    subscribeGatewayUsage: () => () => undefined,
    getPillConfig: () => pillCfg,
    setPillConfig: (next) => {
      pillCfg = { ...pillCfg, ...next }
    },
    subscribePillConfig: () => () => undefined,
    notifyStatesChanged: () => undefined,
    subscribeStatesChanged: () => () => undefined,
  }
  return { api, getPlanUsageCalls: () => planUsageCalls }
}

describe('1. Catalog-key data-loss guards & specFillPending convergence', () => {
  it('PiAiProviderBackend.writeModels refuses empty visibleModels for catalog-key families instead of deleting profile', async () => {
    const initial: StoredProviderProfile = {
      api: 'openai-completions',
      baseURL: FAMILIES['qwen-plan'].defaultRoot,
      apiKeyEnv: 'QWEN_TOKEN_PLAN_API_KEY',
      headers: { 'X-Custom': 'preserve-me' },
      compat: { thinkingFormat: 'qwen' },
      models: [{ id: 'qwen4-max', name: 'Qwen4-Max' }],
    }
    const { ctx, piAiEntry } = createPiAiHostDouble(
      { 'qwen-token-plan': initial },
      { QWEN_TOKEN_PLAN_API_KEY: 'sk-qwen-123456' },
    )
    const backend = new PiAiProviderBackend(ctx)

    await expect(
      backend.writeModels(FAMILIES['qwen-plan'], FAMILIES['qwen-plan'].defaultRoot, [], initial),
    ).rejects.toMatchObject({ code: 'CATALOG_PROTECTED' })

    // Profile and custom fields remain completely untouched.
    expect(piAiEntry.options.config.providers['qwen-token-plan']).toEqual(initial)
  })

  it('protects catalog-key profiles when 100% of models are hidden during startConnect, fillCatalogSpecs, and pruneCatalogModels', async () => {
    const initial: StoredProviderProfile = {
      api: 'openai-completions',
      baseURL: FAMILIES['qwen-plan'].defaultRoot,
      apiKeyEnv: 'QWEN_TOKEN_PLAN_API_KEY',
      headers: { 'X-User-Header': 'kept' },
      compat: { thinkingFormat: 'qwen' },
      models: [{ id: 'qwen4-max' }, { id: 'custom-offplan-model' }],
    }
    const hidden = [
      modelHideKey('qwen-token-plan', 'qwen4-max'),
      modelHideKey('qwen-token-plan', 'qwen3.7-max'),
      modelHideKey('qwen-token-plan', 'custom-offplan-model'),
    ]
    const { ctx, piAiEntry } = createPiAiHostDouble(
      { 'qwen-token-plan': initial },
      { QWEN_TOKEN_PLAN_API_KEY: 'sk-qwen-secret-key' },
    )
    const specs = new ModelsDevSource({ cachePath: null, offline: true, snapshot: MODELS_DEV_SNAPSHOT })
    const controller = new ThirdPartyController({
      ctx,
      backend: new PiAiProviderBackend(ctx),
      catalog: new CatalogStore(null),
      config: liveHostConfig({
        hiddenModels: { get: () => hidden } as unknown as string[],
      }),
      specs,
      fetchImpl: (async () => jsonResponse({ data: [{ id: 'qwen4-max' }, { id: 'qwen3.7-max' }] })) as typeof fetch,
    })

    // 1. fillCatalogSpecs refuses while all models are hidden
    await expect(controller.fillCatalogSpecs('qwen-plan')).rejects.toMatchObject({ code: 'CATALOG_PROTECTED' })
    expect(piAiEntry.options.config.providers['qwen-token-plan']?.apiKeyEnv).toBe('QWEN_TOKEN_PLAN_API_KEY')

    // 2. pruneCatalogModels refuses when kept model (`qwen4-max`) is hidden
    await expect(controller.pruneCatalogModels('qwen-plan', ['custom-offplan-model'])).rejects.toMatchObject({
      code: 'CATALOG_PROTECTED',
    })
    expect(piAiEntry.options.config.providers['qwen-token-plan']?.models).toHaveLength(2)

    // 3. startConnect skips writeModels with `skipped:catalog-protected` without wiping profile
    await controller.startConnect('qwen-plan')
    for (let i = 0; i < 20; i++) {
      const st = await controller.getGroupState('qwen-plan')
      if (!st.job.running) break
      await new Promise((r) => setTimeout(r, 15))
    }
    const state = await controller.getGroupState('qwen-plan')
    expect(state.lastSync?.outcome).toBe('skipped:catalog-protected')
    expect(piAiEntry.options.config.providers['qwen-token-plan']?.apiKeyEnv).toBe('QWEN_TOKEN_PLAN_API_KEY')
    expect(piAiEntry.options.config.providers['qwen-token-plan']?.headers).toEqual({ 'X-User-Header': 'kept' })
  })

  it('pruneCatalogModels clears only profile.models while preserving apiKeyEnv/compat/headers when 100% of models are off-plan', async () => {
    const initial: StoredProviderProfile = {
      api: 'openai-completions',
      baseURL: FAMILIES['qwen-plan'].defaultRoot,
      apiKeyEnv: 'QWEN_TOKEN_PLAN_API_KEY',
      headers: { 'X-Custom': 'survives' },
      compat: { thinkingFormat: 'qwen', supportsDeveloperRole: false },
      models: [{ id: 'legacy-offplan-alpha', name: 'Legacy Alpha' }],
    }
    const { ctx, piAiEntry } = createPiAiHostDouble(
      { 'qwen-token-plan': initial },
      { QWEN_TOKEN_PLAN_API_KEY: 'sk-qwen-secret-key' },
    )
    const controller = new ThirdPartyController({
      ctx,
      backend: new PiAiProviderBackend(ctx),
      catalog: new CatalogStore(null),
      config: liveHostConfig({}),
      specs: new ModelsDevSource({ cachePath: null, offline: true, snapshot: MODELS_DEV_SNAPSHOT }),
    })

    await controller.pruneCatalogModels('qwen-plan', ['legacy-offplan-alpha'])
    const saved = piAiEntry.options.config.providers['qwen-token-plan']
    expect(saved).toBeDefined()
    expect(saved?.apiKeyEnv).toBe('QWEN_TOKEN_PLAN_API_KEY')
    expect(saved?.headers).toEqual({ 'X-Custom': 'survives' })
    expect(saved?.compat).toEqual({ thinkingFormat: 'qwen', supportsDeveloperRole: false })
    expect(saved?.models).toBeUndefined()
  })

  it('converges specFillPending to 0 after fillCatalogSpecs on models without upstream reasoning-effort ladders', async () => {
    const initial: StoredProviderProfile = {
      api: 'openai-completions',
      baseURL: FAMILIES['qwen-plan'].defaultRoot,
      apiKeyEnv: 'QWEN_TOKEN_PLAN_API_KEY',
      models: [{ id: 'qwen3.7-max' }, { id: 'qwen3.7-plus' }, { id: 'qwen3.6-flash' }, { id: 'qwen4-max' }],
    }
    const { ctx } = createPiAiHostDouble(
      { 'qwen-token-plan': initial },
      { QWEN_TOKEN_PLAN_API_KEY: 'sk-qwen-secret-key' },
    )
    const specs = new ModelsDevSource({ cachePath: null, offline: true, snapshot: MODELS_DEV_SNAPSHOT })
    // Warm specs once so synchronous specFillPending reads loaded tables.
    await specs.spec('qwen-plan', 'qwen4-max')
    const controller = new ThirdPartyController({
      ctx,
      backend: new PiAiProviderBackend(ctx),
      catalog: new CatalogStore(null),
      config: liveHostConfig({}),
      specs,
    })

    const before = await controller.getGroupState('qwen-plan')
    expect(before.specFillPending).toBe(4)

    const after = await controller.fillCatalogSpecs('qwen-plan')
    expect(after.specFillPending).toBe(0)
    expect(
      countSpecFillNow(
        FAMILIES['qwen-plan'],
        {
          models: [
            {
              id: 'qwen3.7-max',
              name: 'Qwen3.7-Max',
              contextWindow: 262_144,
              maxTokens: 65_536,
              input: ['text', 'image'],
            },
          ],
        },
        specs,
      ),
    ).toBe(0)
  })
})

describe('2. CatalogStore hydration persistence & ModelsDevSource hardening', () => {
  it('CatalogStore.hydrateFromProfile persists in-place model metadata updates and preservedProfile changes across reload', () => {
    const dir = makeTempDir('starapi-cat-')
    const catalogPath = join(dir, 'catalog.json')
    const store1 = new CatalogStore(catalogPath)
    store1.hydrateFromProfile('claude', {
      api: 'anthropic-messages',
      baseURL: 'https://api.starapi.me',
      models: [{ id: 'claude-sonnet-5-5', name: 'Sonnet', maxTokens: 16_000, contextWindow: 200_000 }],
    })

    // Same model ID, updated maxTokens/contextWindow and newly added custom headers in preservedProfile.
    store1.hydrateFromProfile('claude', {
      api: 'anthropic-messages',
      baseURL: 'https://api.starapi.me',
      headers: { 'X-Relay-Region': 'hk' },
      models: [{ id: 'claude-sonnet-5-5', name: 'Sonnet 5.5', maxTokens: 64_000, contextWindow: 1_000_000 }],
    })

    const store2 = new CatalogStore(catalogPath)
    const reloaded = store2.get('claude')
    expect(reloaded?.models[0]?.maxTokens).toBe(64_000)
    expect(reloaded?.models[0]?.contextWindow).toBe(1_000_000)
    expect(reloaded?.preservedProfile?.headers).toEqual({ 'X-Relay-Region': 'hk' })
  })

  it('ModelsDevSource selects type==="effort" reasoning descriptors, unions SPEC_EXCEPTIONS in knownIds, rejects corrupt array cache, and guards content-length', async () => {
    // 1. Non-effort descriptor comes first; effort descriptor comes second.
    const parsed = specFromModelsDev({
      name: 'Hybrid Reasoner',
      reasoning: true,
      limit: { context: 200_000, output: 32_000 },
      modalities: { input: ['text'] },
      reasoning_options: [
        { type: 'budget_tokens', values: ['1024', '4096'] },
        { type: 'effort', values: ['low', 'medium', 'high'] },
      ],
    })
    expect(parsed?.reasoningEfforts).toBeDefined()
    expect(parsed?.reasoningEfforts?.high).toBe('high')

    // 2. knownIds unions SPEC_EXCEPTIONS keys even when absent from minimal snapshot table.
    const minimalSrc = new ModelsDevSource({ cachePath: null, offline: true, snapshot: {} })
    const known = new Set(await minimalSrc.knownIds('qwen-plan'))
    for (const id of Object.keys(SPEC_EXCEPTIONS['qwen-plan'] ?? {})) {
      expect(known.has(id)).toBe(true)
    }

    // 3. Corrupted cache file with array `doc: []` falls back to snapshot instead of returning empty table.
    const dir = makeTempDir('models-dev-cache-')
    const cachePath = join(dir, 'models-dev.json')
    writeFileSync(cachePath, JSON.stringify({ fetchedAt: Date.now(), doc: [] }), 'utf8')
    const cachedSrc = new ModelsDevSource({ cachePath, offline: true, snapshot: MODELS_DEV_SNAPSHOT })
    expect(await cachedSrc.spec('qwen-plan', 'qwen3.7-max')).toBeDefined()

    // 4. Oversized content-length (> MODELS_DEV_MAX_BYTES) cancels body immediately without calling response.text().
    let streamCancelled = false
    const oversizedFetch = (async () =>
      new Response(
        new ReadableStream({
          cancel() {
            streamCancelled = true
          },
        }),
        { status: 200, headers: { 'content-length': String(MODELS_DEV_MAX_BYTES + 1024) } },
      )) as typeof fetch
    const liveSrc = new ModelsDevSource({
      cachePath: join(dir, 'fresh.json'),
      fetchImpl: oversizedFetch,
      snapshot: MODELS_DEV_SNAPSHOT,
    })
    expect(await liveSrc.spec('zai', 'glm-5.3')).toBeDefined()
    expect(streamCancelled).toBe(true)
  })
})

describe('3. Coding plans null-coercion, secret redaction, request coalescing & login race safety', () => {
  it('does not coerce null, empty strings, or booleans to 0 across Qwen, Z.ai, and MiniMax quota parsers', () => {
    const zelda = (inner: unknown) => ({ data: { DataV2: { data: { data: inner } } } })
    const qwen = assembleQwenUsage({
      usage: zelda({
        per5HourPercentage: null,
        per1WeekPercentage: '',
        per1MonthPercentage: false,
      }),
      subscription: zelda({ specCode: 'pro', remainingDays: null }),
      quota: zelda({ pro: { five_hour: null, monthly: '' } }),
    })
    expect(qwen.fiveHourPercent).toBeUndefined()
    expect(qwen.weekPercent).toBeUndefined()
    expect(qwen.monthPercent).toBeUndefined()
    expect(qwen.remainingDays).toBeUndefined()

    const zai = parseZai(
      { code: 200, data: [{ productName: 'GLM Coding Pro', status: 'VALID' }] },
      {
        code: 200,
        data: {
          limits: [
            { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: null, nextResetTime: null },
            { type: 'TIME_LIMIT', percentage: '', usage: null, currentValue: false },
          ],
        },
      },
    )
    expect(zai.sessionPercent).toBeUndefined()
    expect(zai.searchesUsed).toBeUndefined()
    expect(zai.searchesTotal).toBeUndefined()

    // Critical MiniMax regression: `current_weekly_usage_count: null` with `weekly_total_count: 1500`
    // must NOT coerce `null` -> `0` remaining (`100%` exhausted)!
    const mm = parseMinimax({
      base_resp: { status_code: 0 },
      model_remains: [
        {
          model_name: 'MiniMax-M2.7',
          start_time: 1000,
          end_time: 2000,
          current_interval_total_count: 300,
          current_interval_usage_count: null,
          weekly_total_count: 1500,
          current_weekly_usage_count: null,
        },
      ],
    })
    expect(mm.sessionPercent).toBeUndefined()
    expect(mm.weekPercent).toBeUndefined()
  })

  it('redacts underscored sk_... and xai-... tokens across core errors and plan error messages', () => {
    const sample = 'Auth failed with sk_live_AbCdEf123456789 and xai-SuperSecretToken98765 plus Bearer tok_abc12345'
    expect(redact(sample)).not.toContain('AbCdEf123456789')
    expect(redact(sample)).not.toContain('SuperSecretToken98765')
    expect(redact(sample)).not.toContain('tok_abc12345')
    expect(redactPlanMessage(sample)).not.toContain('AbCdEf123456789')
    expect(redactPlanMessage(sample)).not.toContain('SuperSecretToken98765')
  })

  it('coalesces concurrent PlanController.readUsage calls and invalidates via ThirdPartyController.invalidateUsageCache', async () => {
    const { ctx, records } = createPiAiHostDouble({}, {})
    records[ZAI_KEY_RECORD] = {
      kind: 'grant',
      payload: { type: 'api-key', key: 'zai-test-key' },
    }
    let upstreamHits = 0
    const fakeFetch = (async (input: RequestInfo | URL) => {
      upstreamHits += 1
      await new Promise((r) => setTimeout(r, 25))
      const url = String(input)
      if (url.includes('subscription')) {
        return jsonResponse({ code: 200, data: [{ productName: 'GLM Pro', status: 'VALID' }] })
      }
      return jsonResponse({
        code: 200,
        data: { limits: [{ type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 15 }] },
      })
    }) as typeof fetch

    const controller = new ThirdPartyController({
      ctx,
      backend: new PiAiProviderBackend(ctx),
      catalog: new CatalogStore(null),
      config: liveHostConfig({}),
      fetchImpl: fakeFetch,
    })

    // 4 concurrent calls for zai -> only 1 pair of upstream requests (subscription + quota = 2 hits).
    const results = await Promise.all([
      controller.readUsage({ group: 'zai' }),
      controller.readUsage({ group: 'zai' }),
      controller.readUsage({ group: 'zai' }),
      controller.readUsage({ group: 'zai' }),
    ])
    expect(upstreamHits).toBe(2)
    for (const snap of results) {
      expect(snap.status).toBe('ok')
      expect(snap.balance).toBe(85)
      expect((snap.subscription as unknown as { sessionPercent?: number })?.sessionPercent).toBe(15)
    }

    // Cached read makes 0 extra hits.
    await controller.readUsage({ group: 'zai' })
    expect(upstreamHits).toBe(2)

    // Controller-level invalidateUsageCache('zai') clears PlanController cache too.
    controller.invalidateUsageCache('zai')
    await controller.readUsage({ group: 'zai' })
    expect(upstreamHits).toBe(4)
  })

  it('prevents delayed settlement of a cancelled Qwen login from clobbering an immediately restarted login', async () => {
    const { ctx, records } = createPiAiHostDouble({}, {})
    const pendingLogins: Array<{
      signal: AbortSignal
      resolve: (cookie: string) => void
      reject: (err: Error) => void
    }> = []

    const plans = new PlanController(ctx, {
      fetchImpl: (async () =>
        jsonResponse({
          data: { DataV2: { data: { data: { specCode: 'pro', status: 'VALID' } } } },
        })) as typeof fetch,
      login: (signal: AbortSignal) =>
        new Promise<string>((resolve, reject) => {
          pendingLogins.push({ signal, resolve, reject })
        }),
    })

    // Start login #1, cancel it, and immediately start login #2 BEFORE login #1's promise rejects.
    await plans.startLogin()
    expect(pendingLogins).toHaveLength(1)
    await plans.cancelLogin()
    expect(pendingLogins[0]!.signal.aborted).toBe(true)

    const secondView = await plans.startLogin()
    expect(secondView.status).toBe('pending')
    expect(pendingLogins).toHaveLength(2)

    // Now login #1 finally settles with an abort rejection.
    pendingLogins[0]!.reject(new DOMException('The operation was aborted.', 'AbortError'))
    await new Promise((r) => setTimeout(r, 15))

    // Login #2 MUST still be pending and cancellable/completable!
    const midView = await plans.readUsage('qwen')
    expect(midView.status).toBe('pending')

    // Complete login #2 and confirm session cookie is saved.
    pendingLogins[1]!.resolve('login_aliyunid_ticket=valid_ticket_2')
    await new Promise((r) => setTimeout(r, 25))
    expect(records[QWEN_SESSION_KEY]).toBeDefined()
    const finalView = await plans.readUsage('qwen')
    expect(finalView.configured).toBe(true)
    expect(finalView.status).toBe('authorized')
  })
})

describe('4. Grok non-JSON response handling, billing fallback & UI quota severity tone', () => {
  it('handles non-JSON HTML error pages during Grok token refresh and usage fetch cleanly, and falls back on empty creditUsagePercent', async () => {
    const htmlGatewayFetch = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === GROK_TOKEN_URL) {
        return new Response('<html>502 Bad Gateway</html>', {
          status: 502,
          headers: { 'content-type': 'text/html' },
        })
      }
      if (url === GROK_BILLING_URL) {
        return new Response('<html>Upstream Maintenance</html>', {
          status: 200,
          headers: { 'content-type': 'text/html' },
        })
      }
      return jsonResponse({})
    }) as typeof fetch

    const expiredRecord: HostCredentialGrantRecord = {
      kind: 'oauth2',
      payload: {
        accessToken: 'expired-tok',
        refreshToken: 'refresh-tok',
        expiresAt: Date.now() - 60_000,
      },
    }
    const { ctx } = createPiAiHostDouble({}, {})
    await ctx.credentials.modifyRecord!(GROK_CREDENTIAL_KEY, async () => expiredRecord)

    await expect(resolveGrokAccessToken(ctx, htmlGatewayFetch)).rejects.toBeInstanceOf(StarapiError)
    await expect(fetchGrokSubscriptionUsage('valid-access-token', htmlGatewayFetch)).rejects.toMatchObject({
      code: 'UPSTREAM',
    })

    // Empty-string creditUsagePercent must fall back to `used.val / monthlyLimit.val` (40 / 200 = 20%).
    const billing = parseGrokBilling({
      subscription_tier: 'SuperGrok',
      config: {
        creditUsagePercent: '',
        used: { val: 40 },
        monthlyLimit: { val: 200 },
      },
    })
    expect(billing.percent).toBe(20)
  })

  it('uses remaining-quota tone for Grok subscription bars in UsagePill (12% used -> ok, 95% used -> error)', async () => {
    setupDom()
    const grokGroup: GroupStateView = {
      ...makeEmptyGroup('grok-xai'),
      configured: true,
      keySet: true,
      routeReady: true,
    }
    const store = {
      subscribe: () => () => undefined,
      getSnapshot: () => ({ current: { provider: 'xai', model: 'grok-4.7' } }),
    }

    // 12% consumed (88% remaining) -> ok tone (`data-tone="ok"` on `.dp2-quota-mini-bar`)
    const lowUsed = createFakeClientApi({ 'grok-xai': grokGroup }, [], 12)
    let pillLow!: TestRenderer.ReactTestRenderer
    await act(async () => {
      pillLow = TestRenderer.create(<ThirdPartyUsagePill {...composerSlotProps} store={store} api={lowUsed.api} />)
    })
    const lowFills = pillLow.root.findAll((n) => n.props?.className === 'dp2-quota-mini-bar')
    expect(lowFills.length).toBeGreaterThanOrEqual(1)
    expect(lowFills[0]!.props['data-tone']).toBe('ok')
    await act(async () => {
      pillLow.unmount()
    })

    // 80% consumed (20% remaining) -> warn tone (`data-tone="warn"`; new warnThreshold=30)
    const warnUsed = createFakeClientApi({ 'grok-xai': grokGroup }, [], 80)
    let pillWarn!: TestRenderer.ReactTestRenderer
    await act(async () => {
      pillWarn = TestRenderer.create(<ThirdPartyUsagePill {...composerSlotProps} store={store} api={warnUsed.api} />)
    })
    const warnFills = pillWarn.root.findAll((n) => n.props?.className === 'dp2-quota-mini-bar')
    expect(warnFills[0]!.props['data-tone']).toBe('warn')
    await act(async () => {
      pillWarn.unmount()
    })

    // 95% consumed (5% remaining) -> error tone (`data-tone="error"`)
    const highUsed = createFakeClientApi({ 'grok-xai': grokGroup }, [], 95)
    let pillHigh!: TestRenderer.ReactTestRenderer
    await act(async () => {
      pillHigh = TestRenderer.create(<ThirdPartyUsagePill {...composerSlotProps} store={store} api={highUsed.api} />)
    })
    const highFills = pillHigh.root.findAll((n) => n.props?.className === 'dp2-quota-mini-bar')
    expect(highFills[0]!.props['data-tone']).toBe('error')
    await act(async () => {
      pillHigh.unmount()
    })
  })
})

describe('5. Controller fault isolation, stream error redaction & Client UI settings preservation', () => {
  it('isolates malformed custom root URLs per-group without crashing getAllStates() or sibling syncVolatileConfig()', async () => {
    const claudeProfile = buildProviderProfile(
      FAMILIES.claude,
      undefined,
      FAMILIES.claude.defaultRoot,
      [FAMILIES.claude.entry({ id: 'claude-sonnet-5-5', state: 'ok', verified: true })],
    )
    const codexProfile = buildProviderProfile(
      FAMILIES.codex,
      undefined,
      FAMILIES.codex.defaultRoot,
      [FAMILIES.codex.entry({ id: 'gpt-6.1-sol', state: 'ok', verified: true })],
    )
    const hidden: string[] = []
    const { ctx, piAiEntry } = createPiAiHostDouble(
      { 'starapi-claude': claudeProfile, 'starapi-codex': codexProfile },
      { STARAPI_CLAUDE_API_KEY: 'sk-starapi-claude123', STARAPI_CODEX_API_KEY: 'sk-starapi-12345678' },
    )
    const controller = new ThirdPartyController({
      ctx,
      backend: new PiAiProviderBackend(ctx),
      catalog: new CatalogStore(null),
      config: liveHostConfig({
        roots: { claude: 'not-a-valid-url-at-all' },
        hiddenModels: { get: () => hidden } as unknown as string[],
      }),
    })

    // getAllStates must NOT throw despite malformed claude root!
    const all = await controller.getAllStates()
    expect(all.groups.claude.baseURL).toBe(FAMILIES.claude.defaultRoot)
    expect(all.groups.codex.models).toHaveLength(1)

    // syncVolatileConfig isolates `claude` failure while `codex` still syncs cleanly!
    await controller.syncVolatileConfig('rpc')
    const afterSync = await controller.getAllStates()
    expect(afterSync.groups.claude.lastSync?.outcome).toBe('failed')
    expect(afterSync.groups.claude.lastSync?.error).toMatch(/BAD_BASE_URL|is not a URL/)
    expect(afterSync.groups.codex.lastSync?.outcome).toBe('unchanged')
    expect(piAiEntry.options.config.providers['starapi-codex']?.models).toHaveLength(1)
  })

  it('catches and redacts llm.stream exceptions in both ThirdPartyController.testModel and AntigravityHostController.testModel', async () => {
    const codexProfile: StoredProviderProfile = {
      api: 'openai-responses',
      baseURL: 'https://api.starapi.me/v1',
      apiKeyEnv: 'STARAPI_CODEX_API_KEY',
      models: [{ id: 'gpt-6.1-sol', name: 'GPT-6.1 Sol', maxTokens: 32_000, contextWindow: 200_000 }],
    }
    const { ctx } = createPiAiHostDouble(
      { 'starapi-codex': codexProfile },
      { STARAPI_CODEX_API_KEY: 'sk-starapi-12345678' },
    )
    const throwingLlm = {
      resolveModelInfo: async (provider: string, model: string) => ({ provider, model }),
      stream: async function* () {
        yield { type: 'text-delta', text: 'partial ' }
        throw Object.assign(new Error('Upstream aborted with key sk_live_Secret999888777 and xai-Token11223344'), {
          code: 'UPSTREAM_RESET',
        })
      },
    }
    const hostCtx: HostContextLike = {
      ...ctx,
      get: (name: string) => (name === 'llm' ? throwingLlm : ctx.get?.(name)),
    }
    const coreController = new ThirdPartyController({
      ctx: hostCtx,
      backend: new PiAiProviderBackend(hostCtx),
      catalog: new CatalogStore(null),
      config: liveHostConfig({}),
    })

    const coreRes = await coreController.testModel({ group: 'codex', model: 'gpt-6.1-sol' })
    expect(coreRes.passed).toBe(false)
    expect(coreRes.failure?.code).toBe('UPSTREAM_RESET')
    expect(coreRes.failure?.message).not.toContain('Secret999888777')
    expect(coreRes.failure?.message).not.toContain('Token11223344')

    const agyCacheDir = makeTempDir('agy-host-test-')
    writeFileSync(
      join(agyCacheDir, 'catalog.json'),
      JSON.stringify({ format: 3, models: [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon' }] }),
      'utf8',
    )
    const agyHost = new AntigravityHostController({
      ctx: { get: (name: string) => (name === 'llm' ? throwingLlm : undefined) },
      cacheDir: agyCacheDir,
      readHiddenModels: () => [],
      readAgyConfig: () => ({}),
    })
    try {
      const agyRes = await agyHost.testModel({ model: 'gemini-4-neon' })
      expect(agyRes.passed).toBe(false)
      expect(agyRes.failure?.code).toBe('UPSTREAM_RESET')
      expect(agyRes.failure?.message).not.toContain('Secret999888777')
      expect(agyRes.failure?.message).not.toContain('Token11223344')
    } finally {
      await agyHost.dispose()
    }
  })

  it('parseAllStatesResult backfills missing catalog groups from pre-2.3 hosts, formatTokens handles 1_048_576, and syncStatusText handles skipped:catalog-protected', () => {
    const legacyPayload = {
      groups: {
        claude: makeEmptyGroup('claude'),
        codex: makeEmptyGroup('codex'),
        'rc-claude': makeEmptyGroup('rc-claude'),
        'rc-codex': makeEmptyGroup('rc-codex'),
      },
      hiddenModels: [],
      usagePillEnabled: true,
      usagePollMinutes: 5,
    }
    const parsed = parseAllStatesResult(legacyPayload)
    expect(parsed.groups['grok-xai'].providerId).toBe('xai')
    expect(parsed.groups['qwen-plan'].providerId).toBe('qwen-token-plan')
    expect(parsed.groups.zai.providerId).toBe('zai')
    expect(parsed.groups.minimax.providerId).toBe('minimax')

    expect(formatTokens(1_048_576)).toBe('1M')
    expect(formatTokens(1_000_000)).toBe('1M')

    const zh = createStaticTranslator('zh')
    const en = createStaticTranslator('en')
    const zhOut = syncStatusText(zh, { at: 1, trigger: 'rpc', outcome: 'skipped:catalog-protected' })
    const enOut = syncStatusText(en, { at: 1, trigger: 'rpc', outcome: 'skipped:catalog-protected' })
    expect(zhOut.problem).toBe(true)
    expect(zhOut.text).toContain('至少保留顯示 1 個模型')
    expect(enOut.problem).toBe(true)
    expect(enOut.text).toContain('keep at least 1 visible')
  })

  it('PlanQuotaPanel skips background interval polling when active={false} and SettingsCard preserves unmanaged roots and antigravity keys', async () => {
    setupDom()
    vi.useFakeTimers()
    const planView: PlanUsageView = {
      provider: 'zai',
      configured: true,
      status: 'authorized',
      error: null,
      usage: { plan: 'GLM Coding Pro', status: 'VALID' },
      fetchedAt: Date.now(),
    }
    const { api, getPlanUsageCalls } = createFakeClientApi({}, [planView])
    const t = createStaticTranslator('en')

    let inactivePanel!: TestRenderer.ReactTestRenderer
    await act(async () => {
      inactivePanel = TestRenderer.create(<PlanQuotaPanel provider="zai" api={api} t={t} active={false} />)
    })
    // While inactive (`active={false}`), 0 fetches occur on mount AND 0 background polls fire over 5 minutes!
    expect(getPlanUsageCalls()).toBe(0)
    await act(async () => {
      await vi.advanceTimersByTimeAsync(300_000)
    })
    expect(getPlanUsageCalls()).toBe(0)

    // Activating the tab triggers an immediate fetch and renders without false `0%` bars for undefined windows.
    await act(async () => {
      inactivePanel.update(<PlanQuotaPanel provider="zai" api={api} t={t} active={true} />)
    })
    expect(getPlanUsageCalls()).toBe(1)
    expect(JSON.stringify(inactivePanel.toJSON())).not.toContain('0%')
    await act(async () => {
      inactivePanel.unmount()
    })
    vi.useRealTimers()

    // SettingsCard AdvancedTab save preserves unmanaged `roots` (`qwen-plan`) and `antigravity.*` (`extraArgs`, `promptTimeoutMs`)
    let revision = 1
    const mutations: Array<{ ns: string; ops: unknown[]; rev: number }> = []
    const remote = {
      settings: {
        describe: async () => ({
          ok: true,
          value: {
            writable: true,
            namespaces: [
              {
                ns: 'include:starapi',
                revision,
                value: {
                  usagePillEnabled: true,
                  usagePollMinutes: 5,
                  roots: {
                    claude: '',
                    'qwen-plan': 'https://custom-qwen.example/compatible-mode/v1',
                  },
                  antigravity: {
                    agyCliPath: '/usr/local/bin/agy',
                    proxyUrl: '',
                    resumeSessions: true,
                    idleRecycleMs: 900_000,
                    cancelGraceMs: 30_000,
                    extraArgs: ['--verbose'],
                    promptTimeoutMs: 2_400_000,
                  },
                },
              },
            ],
          },
        }),
        mutate: async (ns: string, ops: Array<{ op: 'set'; path: string[]; value: unknown }>, rev: number) => {
          mutations.push({ ns, ops, rev })
          revision += 1
          return { ok: true, value: {} }
        },
      },
    }

    let card!: TestRenderer.ReactTestRenderer
    await act(async () => {
      card = TestRenderer.create(<ThirdPartySettingsCard {...settingsSlotProps} remote={remote} api={api} />)
    })
    const tabs = card.root.findAll((node) => node.type === 'button' && node.props.role === 'tab')
    await act(async () => {
      tabs[4]!.props.onClick()
    })
    const claudeInput = card.root.find((node) => node.type === 'input' && node.props.id === 'starapi-root-claude')
    await act(async () => {
      claudeInput.props.onChange({ target: { value: 'https://relay.example' } })
    })
    const agyCliInput = card.root.find((node) => node.type === 'input' && node.props.id === 'starapi-agy-cli-path')
    await act(async () => {
      agyCliInput.props.onChange({ target: { value: '/opt/bin/agy' } })
    })
    const saveBtn = card.root.find(
      (node) => node.type === 'button' && nodeText(node).includes('儲存高級設定'),
    )
    await act(async () => {
      saveBtn.props.onClick()
    })

    expect(mutations).toHaveLength(1)
    expect(mutations[0]!.ops).toContainEqual({
      op: 'set',
      path: ['roots'],
      value: {
        claude: 'https://relay.example',
        codex: '',
        'rc-claude': '',
        'rc-codex': '',
        'qwen-plan': 'https://custom-qwen.example/compatible-mode/v1',
      },
    })
    expect(mutations[0]!.ops).toContainEqual({
      op: 'set',
      path: ['antigravity'],
      value: {
        agyCliPath: '/opt/bin/agy',
        proxyUrl: '',
        resumeSessions: true,
        idleRecycleMs: 900_000,
        cancelGraceMs: 30_000,
        extraArgs: ['--verbose'],
        promptTimeoutMs: 2_400_000,
      },
    })
    await act(async () => {
      card.unmount()
    })
  })
})

describe('6. Antigravity ACP protocol version, Windows URL safety, tar/OTEL hardening, SessionStore & tool tiering', () => {
  it('resolves AGY_CLIENT_INFO.version from package.json instead of falling back to 0.0.0', () => {
    const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
    expect(AGY_CLIENT_INFO.version).toBe(pkg.version)
    expect(AGY_CLIENT_INFO.version).not.toBe('0.0.0')
  })

  it('uses rundll32 FileProtocolHandler on Windows (preventing cmd.exe & truncation) and rejects non-http(s) URLs', async () => {
    const spawnedArgvs: string[][] = []
    const fakeSubprocess = {
      spawn: (opts: { argv: string[] }) => {
        spawnedArgvs.push(opts.argv)
        return {
          done: Promise.resolve({ exitCode: 0, stdout: Buffer.alloc(0), stderr: Buffer.alloc(0) }),
          kill: () => undefined,
        }
      },
    } as unknown as SubprocessRuntime

    const oauthUrl = 'https://accounts.google.com/o/oauth2/v2/auth?client_id=abc&redirect_uri=http%3A%2F%2F127.0.0.1&scope=openid'
    expect(await openExternalUrl(fakeSubprocess, oauthUrl, 'win32')).toBe(true)
    expect(spawnedArgvs[0]).toEqual(['rundll32.exe', 'url.dll,FileProtocolHandler', oauthUrl])

    expect(await openExternalUrl(fakeSubprocess, oauthUrl, 'darwin')).toBe(true)
    expect(spawnedArgvs[1]).toEqual(['open', oauthUrl])

    // Reject file://, cmd:, or malformed URLs before touching subprocess.spawn
    expect(await openExternalUrl(fakeSubprocess, 'file:///C:/Windows/System32/calc.exe', 'win32')).toBe(false)
    expect(await openExternalUrl(fakeSubprocess, 'javascript:alert(1)', 'win32')).toBe(false)
    expect(spawnedArgvs).toHaveLength(2)
  })

  it('rejects truncated tar archives in extractExecutableFromTar and attaches default AbortSignal timeout in installAgyCli', async () => {
    // Craft a tar header claiming 4096 bytes for `agy`, with only 16 bytes of body present.
    const header = Buffer.alloc(512)
    header.write('agy', 0, 'utf8')
    header.write('0000755\0', 100, 'utf8')
    header.write(`${(4096).toString(8).padStart(11, '0')}\0`, 124, 'utf8')
    header.write('0', 156, 'utf8')
    const truncated = Buffer.concat([header, Buffer.alloc(16)])
    expect(() => extractExecutableFromTar(truncated, ['agy'])).toThrow(/截断|长度非法/)

    let capturedSignal: AbortSignal | undefined
    const dir = makeTempDir('agy-install-timeout-')
    await expect(
      installAgyCli({
        targetDir: dir,
        target: { platform: 'linux_amd64', executable: 'agy' },
        exists: async () => false,
        fetchImpl: (async (_url: RequestInfo | URL, init?: RequestInit) => {
          capturedSignal = init?.signal ?? undefined
          return new Response('unavailable', { status: 503 })
        }) as typeof fetch,
      }),
    ).rejects.toThrow(/HTTP 503/)
    expect(capturedSignal).toBeInstanceOf(AbortSignal)
  })

  it('rejects oversized gzip-bomb payloads on McpToolBridge /v1/traces with HTTP 413 without crashing', async () => {
    const bridge = new McpToolBridge()
    activeBridges.push(bridge)
    await bridge.start()

    // 9 MiB of `'a'` compresses to ~9 KiB gzip (< 2 MiB compressed limit), exceeding 8 MiB decompressed limit!
    const compressedBomb = gzipSync(Buffer.alloc(9 * 1024 * 1024, 0x61))
    expect(compressedBomb.byteLength).toBeLessThan(2 * 1024 * 1024)

    const otel = bridge.otelConfig!
    const resp = await fetch(`${otel.endpoint}${OTEL_TRACES_PATH}`, {
      method: 'POST',
      headers: {
        [OTEL_AUTH_HEADER]: otel.token,
        'content-encoding': 'gzip',
        'content-type': 'application/json',
      },
      body: compressedBomb,
    })
    expect(resp.status).toBe(413)
    expect(bridge.listening).toBe(true)
  })

  it('SessionStore preserves pre-existing persisted entries when set() is called before load() on a replace-all backend', async () => {
    const baseEntry = (sessionId: string): SessionMapEntry => ({
      sessionId,
      cwd: '/work',
      sentCount: 1,
      sentHash: 'h1',
      outputHash: 'o1',
      route: 'r1',
      routeBase: 'rb1',
      routeVersion: 2,
      accountId: 'acc_1',
      updatedAt: Date.now(),
    })

    let persisted: Record<string, SessionMapEntry> = {
      'existing-conv': baseEntry('sess-existing'),
    }
    let saveCalls = 0

    const store = new SessionStore({
      load: async () => {
        await new Promise((r) => setTimeout(r, 20))
        return { ...persisted }
      },
      save: async (entries) => {
        saveCalls += 1
        persisted = { ...entries }
      },
    })

    // Fire burst writes BEFORE calling store.load()!
    store.set('new-conv-1', baseEntry('sess-new-1'))
    store.set('new-conv-2', baseEntry('sess-new-2'))
    await store.close()

    expect(persisted['existing-conv']?.sessionId).toBe('sess-existing')
    expect(persisted['new-conv-1']?.sessionId).toBe('sess-new-1')
    expect(persisted['new-conv-2']?.sessionId).toBe('sess-new-2')
    // Coalesced burst writes should not save redundant empty pre-load snapshots.
    expect(saveCalls).toBeLessThanOrEqual(2)
  })

  it('keeps pwsh, todo_write, and skill in core direct tools even under extreme MCP schema budget overflow', () => {
    const hugeTools: ToolSchema[] = [
      {
        name: 'pwsh',
        description: 'Execute PowerShell command. ' + 'x'.repeat(2_000),
        parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
      },
      {
        name: 'todo_write',
        description: 'Update checklist. ' + 'x'.repeat(2_000),
        parameters: { type: 'object', properties: { todos: { type: 'array' } }, required: ['todos'] },
      },
      {
        name: 'skill',
        description: 'Load skill. ' + 'x'.repeat(2_000),
        parameters: { type: 'object', properties: { name: { type: 'string' } }, required: ['name'] },
      },
      ...Array.from({ length: 40 }, (_, idx): ToolSchema => ({
        name: `extra_mcp_tool_${idx}`,
        description: 'Verbose custom MCP tool description. '.repeat(40),
        parameters: {
          type: 'object',
          properties: {
            argA: { type: 'string', description: 'Long argument docs. '.repeat(25) },
            argB: { type: 'string', description: 'Long argument docs. '.repeat(25) },
          },
        },
      })),
    ]

    const plan = planExposedTools(hugeTools)
    const directNames = new Set(plan.exposed.map((t) => t.name))
    expect(directNames.has('pwsh')).toBe(true)
    expect(directNames.has('todo_write')).toBe(true)
    expect(directNames.has('skill')).toBe(true)
  })
})
