/**
 * Debug Pass 2 regression suite.
 *
 * 1. `AntigravityHostController.deactivateRuntime()` snapshots/detaches runtime resources before its
 *    first `await`, so a re-activation during `cleaner.flush()` is never torn down by the stale run.
 * 2. `ThirdPartyController.removeGroup()` claims the group before queueing behind `_syncTail`, so a
 *    concurrent `startConnect()` reports BUSY instead of being silently wiped.
 * 3. `syncVolatileConfig()` no longer rewrites `catalog-key` routes (e.g. MiniMax CN custom `baseURL`)
 *    on every pass just because `managedBaseUrl()` is undefined for them.
 * 4. `startConnect()` for `catalog-key` groups preserves the last successful scan report across a
 *    failed rescan so Day-0 Qwen Token Plan models stay supported and protected from pruning.
 * 5. `testModel()` guards corrupted non-array `profile.models` with `UNKNOWN_MODEL` instead of `TypeError`.
 * 6. `ThirdPartyUsagePill` renders `Loading…` (not `Failed`) before the first `readGatewayUsage` settles.
 * 7. `PlanQuotaPanel` clears stale `error` notices on a subsequent successful poll and surfaces
 *    rejected-key / expired-session warnings instead of rendering a silent empty panel.
 */
import React from 'react'
import TestRenderer, { act } from 'react-test-renderer'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createUserMessage } from '@deepseek-ai/dsh-llm'
import type { GenerateOptions, ToolSchema } from '@deepseek-ai/dsh-llm'
import {
  CatalogStore,
  isCatalogModelSupported,
  liveHostConfig,
  PiAiProviderBackend,
  ThirdPartyController,
} from '../src/index.js'
import type { HostContextLike } from '../src/core/backend.js'
import type { StoredProviderProfile } from '../src/core/families.js'
import { MODELS_DEV_SNAPSHOT } from '../src/core/models-dev-snapshot.js'
import { ModelsDevSource } from '../src/core/model-specs.js'
import { AntigravityHostController } from '../src/antigravity/host.js'
import { AntigravityAcpAdapter } from '../src/antigravity/session/adapter.js'
import { CatalogStore as AgyCatalogStore } from '../src/antigravity/session/catalog-store.js'
import { SessionStore } from '../src/antigravity/session/session-store.js'
import { planExposedTools } from '../src/antigravity/session/tool-args.js'
import { classifyUpstreamFailure, describeUpstreamErrorNotice } from '../src/antigravity/session/turn-runner.js'
import { PROVIDER_ID as AGY_PROVIDER_ID } from '../src/antigravity/shared/rpc-contract.js'
import type { GatewayId, PlanUsageView, UsageSnapshot } from '../src/shared/rpc-contract.js'
import { createStaticTranslator } from '../src/client/i18n.js'
import type { PillConfigSnapshot, StarapiClientApi } from '../src/client/remote.js'
import { PlanQuotaPanel } from '../src/client/settings/PlanQuotaPanel.js'
import { ThirdPartyUsagePill } from '../src/client/usage-pill.js'
import { setupDom, teardownDom } from './helpers/dom.js'
import { composerSlotProps } from './helpers/slot-props.js'

afterEach(() => {
  vi.useRealTimers()
  teardownDom()
})

function makeHostDouble(
  initialProviders: Record<string, StoredProviderProfile> = {},
  keys: Record<string, string> = {},
  withLlm = false,
) {
  let entry = {
    options: { id: 'llm-pi-ai', config: { providers: structuredClone(initialProviders) } },
  }
  let edits = 0
  const fakeLlm = { stream: () => (async function* () {})() }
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
    },
    get(name: string) {
      if (name === 'llm') return withLlm ? fakeLlm : undefined
      if (name !== 'configEditor') return undefined
      return {
        entries: () => [entry],
        edit: async (_target: unknown, change: (cur: Record<string, unknown>) => Record<string, unknown>) => {
          edits += 1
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
  return { ctx, edits: () => edits, readProviders: () => entry.options.config.providers }
}

function makeController(
  ctx: HostContextLike,
  fetchImpl: typeof fetch = (async () => new Response('{}', { status: 503 })) as typeof fetch,
) {
  return new ThirdPartyController({
    ctx,
    backend: new PiAiProviderBackend(ctx),
    catalog: new CatalogStore(null),
    config: liveHostConfig({}),
    specs: new ModelsDevSource({ cachePath: null, offline: true, snapshot: MODELS_DEV_SNAPSHOT }),
    fetchImpl,
  })
}

describe('Pass 2: AntigravityHostController deactivate/activate race', () => {
  it('detaches adapter/runtime synchronously so a re-activation during cleaner.flush() survives', async () => {
    const host = new AntigravityHostController({
      ctx: {},
      readHiddenModels: () => [],
      readAgyConfig: () => ({}),
      cacheDir: null,
      accountsDir: null,
      findCli: () => undefined,
    } as never)
    const h = host as unknown as Record<string, unknown> & { deactivateRuntime(): Promise<void> }

    let releaseFlush!: () => void
    const flushGate = new Promise<void>((resolve) => {
      releaseFlush = resolve
    })
    const disposed: string[] = []
    let unregisterCalls = 0
    let scopeOffCalls = 0
    h._mounted = true
    h._ephemeralCleaner = { flush: () => flushGate, dispose: () => disposed.push('cleaner') }
    h._adapter = { dispose: async () => void disposed.push('old-adapter') }
    h._runtime = { dispose: async () => void disposed.push('old-runtime') }
    h._pluginFetch = { close: async () => void disposed.push('old-fetch') }
    h._unregisterAdapter = () => {
      unregisterCalls += 1
    }
    h._scopeEventDisposers = [
      () => { scopeOffCalls += 1 },
      () => { scopeOffCalls += 1 },
      () => { scopeOffCalls += 1 },
    ]

    const teardown = h.deactivateRuntime()
    expect(unregisterCalls).toBe(1)
    expect(scopeOffCalls).toBe(3)
    expect(h._adapter).toBeUndefined()
    expect(h._runtime).toBeUndefined()
    expect(h._pluginFetch).toBeUndefined()

    const newAdapter = { dispose: async () => void disposed.push('new-adapter') }
    const newRuntime = { dispose: async () => void disposed.push('new-runtime') }
    h._adapter = newAdapter
    h._runtime = newRuntime

    releaseFlush()
    await teardown

    expect(disposed).toEqual(['cleaner', 'old-adapter', 'old-runtime', 'old-fetch'])
    expect(h._adapter).toBe(newAdapter)
    expect(h._runtime).toBe(newRuntime)
    await host.dispose()
  })

  it('classifies real trailing-newline Antigravity quota banners (5-hour third-party & Individual quota) as QUOTA (429) without multiline false positives', () => {
    const thirdPartyRaw =
      '\n⚠ 5-hour third-party usage limit reached. Switch to Gemini models or wait for your limit to reset. Resets in 4h47m5s.\n'
    const thirdPartyNotice = describeUpstreamErrorNotice(thirdPartyRaw, false)
    expect(thirdPartyNotice).toContain('5 小时滚动额度上限')
    expect(classifyUpstreamFailure(thirdPartyRaw, thirdPartyNotice!)).toMatchObject({
      code: 'QUOTA',
      status: 429,
    })

    const individualRaw =
      '\n⚠ Individual quota reached. Please upgrade your subscription to increase your limits. Resets in 3h50m47s.\n'
    const individualNotice = describeUpstreamErrorNotice(individualRaw, false)
    expect(individualNotice).toContain('Individual quota reached')
    expect(classifyUpstreamFailure(individualRaw, individualNotice!)).toMatchObject({
      code: 'QUOTA',
      status: 429,
    })

    // Multi-line normal assistant response containing a warning line must NOT trigger a 403 false positive.
    const normalMultiLine =
      'Here is an example of a billing alert:\n⚠ Your account billing requires review.\nLet me explain what it means.'
    expect(describeUpstreamErrorNotice(normalMultiLine, false)).toBeUndefined()

    // 429 TPM rate-limit notice mentioning "exceeds the maximum number of tokens per minute" and "billing"
    // must stay RATE_LIMIT (429), neither hijacked as HTTP 403 nor misclassified as CONTEXT_WINDOW_EXCEEDED.
    const tpm429 =
      '⚠ RESOURCE_EXHAUSTED (code 429): Request exceeds the maximum number of tokens per minute; check your plan and billing details.'
    const tpm429Notice = describeUpstreamErrorNotice(tpm429, false)
    expect(tpm429Notice).toContain('HTTP 429')
    expect(classifyUpstreamFailure(tpm429, tpm429Notice!)).toMatchObject({
      code: 'RATE_LIMIT',
      status: 429,
    })

    // 400 max_output_tokens cap must NOT trigger emergency context compaction.
    const outCap400 =
      '⚠ INVALID_ARGUMENT (code 400): max_output_tokens exceeds the maximum number of tokens (65536).'
    const outCapNotice = describeUpstreamErrorNotice(outCap400, false)
    expect(classifyUpstreamFailure(outCap400, outCapNotice!).code).not.toBe('CONTEXT_WINDOW_EXCEEDED')

    // Substring "appealing" without word-boundary "appeal" must not trigger 403 billing/suspension notice.
    expect(describeUpstreamErrorNotice('⚠ Appealing design choice noted.', false)).toBeUndefined()
  })

  it('planExposedTools routes even a single oversized tool schema so estimatedAgyBytes stays within hardBudgetBytes', () => {
    const giantSingle: ToolSchema = {
      name: 'mcp__huge__single',
      description: 'oversized structural schema',
      parameters: {
        type: 'object',
        properties: Object.fromEntries(
          Array.from({ length: 450 }, (_, i) => [
            `structural_property_identifier_number_${String(i).padStart(4, '0')}`,
            { type: 'string', enum: ['option_alpha', 'option_beta', 'option_gamma'] },
          ]),
        ),
      },
    }
    const plan = planExposedTools([giantSingle], { maxBytes: 11_000, hardBudgetBytes: 14_000 })
    expect(plan.routedNames).toEqual(['mcp__huge__single'])
    expect(plan.exposed.map((t) => t.name)).toEqual(['dsh_call_tool'])
    expect(plan.estimatedAgyBytes).toBeLessThanOrEqual(14_000)
  })

  it('re-arms idleRecycleMs after a cancelled turn and keeps inFlight on disk until pendingCancel responds', async () => {
    const store = new SessionStore({
      load: async () => ({}),
      save: async () => {},
    })
    const catalog = new AgyCatalogStore({})
    let settlePrompt!: () => void
    let recycled = 0
    const fakeLink = {
      closed: false,
      supportsSessionMetaSystemPrompt: () => false,
      supportsForkSession: () => false,
      newSession: async () => ({
        sessionId: 'acp-cancel-1',
        configOptions: [
          {
            id: 'model',
            category: 'model',
            type: 'select',
            name: 'Model',
            currentValue: 'gemini-4-hydrogen',
            options: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
          },
        ],
      }),
      setConfigOption: async () => ({ configOptions: [] }),
      setMode: async () => ({}),
      closeSession: async () => {},
      cancel: async () => {},
      prompt: () =>
        new Promise<{ stopReason: 'cancelled' }>((resolve) => {
          settlePrompt = () => resolve({ stopReason: 'cancelled' })
        }),
    }

    const adapter = new AntigravityAcpAdapter({
      cwd: process.cwd(),
      catalog,
      getLink: async () => fakeLink as never,
      recycleLink: async () => {
        recycled += 1
      },
      sessionStore: store,
      readSettings: () => ({ resumeSessions: true, cancelGraceMs: 500, idleRecycleMs: 25 }),
    })

    const ac = new AbortController()
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
    const streamTask = (async () => {
      for await (const _chunk of adapter.stream({
        provider: AGY_PROVIDER_ID,
        model: 'gemini-4-hydrogen',
        sessionId: 'dsh-cancel-idle' as GenerateOptions['sessionId'],
        signal: ac.signal,
        messages: [u1],
      })) {
        // wait for abort
      }
    })()

    await new Promise((r) => setTimeout(r, 15))
    // Release conversation while prompt is still in-flight and not yet settled by the child:
    ac.abort(new Error('user stop'))
    await streamTask
    adapter.releaseConversation('dsh-cancel-idle')

    // Before the child acknowledges cancellation, `inFlight: true` must remain persisted on disk!
    const midEntry = await store.get('dsh-cancel-idle::chat')
    expect(midEntry?.inFlight).toBe(true)
    expect(adapter.busy).toBe(true)

    // Now child resolves `{ stopReason: 'cancelled' }`: `inFlight` flips to `cancelled: true` and idleRecycleMs fires!
    settlePrompt()
    await vi.waitFor(async () => {
      const settled = await store.get('dsh-cancel-idle::chat')
      expect(settled?.inFlight).toBeUndefined()
      expect(settled?.cancelled).toBe(true)
      expect(adapter.busy).toBe(false)
      expect(recycled).toBeGreaterThanOrEqual(1)
    })
    await adapter.dispose()
  })
})

describe('Pass 2: ThirdPartyController queue-window guards, catalog-key baseURL & report safety', () => {
  it('removeGroup claims the group before queueing so a concurrent startConnect reports BUSY', async () => {
    const { ctx } = makeHostDouble(
      {
        'starapi-claude': {
          apiKeyEnv: 'STARAPI_CLAUDE_API_KEY',
          baseURL: 'https://starapi.example',
          models: [{ id: 'claude-opus-5-5' }],
        },
      },
      { STARAPI_CLAUDE_API_KEY: 'sk-test' },
    )
    const controller = makeController(ctx)
    const removal = controller.removeGroup('claude')
    await expect(controller.startConnect('claude', 'sk-other')).rejects.toThrow(/in progress/)
    const after = await removal
    expect(after.job.running).toBe(false)
    await controller.disposeAsync()
  })

  it('does not rewrite a catalog-key route with a user-owned custom baseURL on every sync pass', async () => {
    const host = makeHostDouble(
      {
        minimax: {
          apiKeyEnv: 'MINIMAX_API_KEY',
          baseURL: 'https://api.minimaxi.com/anthropic',
          models: [{ id: 'MiniMax-M4' }, { id: 'MiniMax-M3.1-Flash' }],
        },
      },
      { MINIMAX_API_KEY: 'sk-mm-cn' },
    )
    const controller = makeController(host.ctx)
    await controller.syncVolatileConfig('volatile')
    await controller.syncVolatileConfig('volatile')
    expect(host.edits()).toBe(0)
    expect(host.readProviders().minimax?.baseURL).toBe('https://api.minimaxi.com/anthropic')
    await controller.disposeAsync()
  })

  it('preserves the last successful catalog-key scan report when a rescan fails so Day-0 models stay supported', async () => {
    const host = makeHostDouble(
      {
        'qwen-token-plan': {
          apiKeyEnv: 'QWEN_TOKEN_PLAN_API_KEY',
          baseURL: 'https://token-plan.dashscope.aliyuncs.com/v1',
          models: [{ id: 'qwen4-max' }],
        },
      },
      { QWEN_TOKEN_PLAN_API_KEY: 'sk-qwen' },
    )
    let failNext = false
    const fetchImpl = (async () => {
      if (failNext) return new Response('upstream unavailable', { status: 503 })
      return new Response(
        JSON.stringify({
          data: [
            { id: 'qwen4-max' },
            { id: 'deepseek-v4.1-flash-1214' },
            { id: 'qwen-day0-nextgen' },
          ],
        }),
        { status: 200, headers: { 'content-type': 'application/json' } },
      )
    }) as typeof fetch

    const controller = makeController(host.ctx, fetchImpl)
    await controller.startConnect('qwen-plan')
    await vi.waitFor(async () => {
      const s = await controller.getGroupState('qwen-plan')
      expect(s.job.running).toBe(false)
    })
    const firstState = await controller.getGroupState('qwen-plan')
    const firstIds = firstState.models.map((m) => m.id)
    expect(firstIds).toContain('deepseek-v4.1-flash-1214')
    expect(firstIds).toContain('qwen-day0-nextgen')
    const firstLiveIds = new Set((firstState.report?.models ?? []).map((m) => m.id))
    expect(firstIds.filter((id) => !isCatalogModelSupported('qwen-plan', id, firstLiveIds))).toEqual([])

    // Simulate a transient network/503 outage on rescan: the trusted live report must stay intact.
    failNext = true
    await controller.startConnect('qwen-plan')
    await vi.waitFor(async () => {
      const s = await controller.getGroupState('qwen-plan')
      expect(s.job.running).toBe(false)
    })
    const afterFailure = await controller.getGroupState('qwen-plan')
    const afterLiveIds = new Set((afterFailure.report?.models ?? []).map((m) => m.id))
    expect(afterLiveIds.has('qwen-day0-nextgen')).toBe(true)
    expect(
      afterFailure.models.map((m) => m.id).filter((id) => !isCatalogModelSupported('qwen-plan', id, afterLiveIds)),
    ).toEqual([])

    const pruneAttempt = await controller.pruneCatalogModels('qwen-plan', ['qwen-day0-nextgen'])
    expect(pruneAttempt.models.map((m) => m.id)).toContain('qwen-day0-nextgen')
    await controller.disposeAsync()
  })

  it('testModel throws UNKNOWN_MODEL instead of TypeError when profile.models is corrupted non-array', async () => {
    const host = makeHostDouble(
      {
        'qwen-token-plan': {
          apiKeyEnv: 'QWEN_TOKEN_PLAN_API_KEY',
          models: { broken: true } as unknown as StoredProviderProfile['models'],
        },
      },
      { QWEN_TOKEN_PLAN_API_KEY: 'sk-qwen' },
      true,
    )
    const controller = makeController(host.ctx)
    await expect(
      controller.testModel({ group: 'qwen-plan', model: 'deepseek-v4.1-flash-1214' }),
    ).rejects.toMatchObject({ code: 'UNKNOWN_MODEL' })
    await controller.disposeAsync()
  })
})

describe('Pass 2: ThirdPartyUsagePill loading state & PlanQuotaPanel error handling', () => {
  it('ThirdPartyUsagePill shows Loading (not Failed) before first readGatewayUsage settles', async () => {
    setupDom()
    let resolveSnap!: (snap: UsageSnapshot) => void
    const pendingSnap = new Promise<UsageSnapshot>((resolve) => {
      resolveSnap = resolve
    })
    let pillCfg: PillConfigSnapshot = { enabled: true, pollMinutes: 0 }
    const api = {
      readGatewayUsage: () => pendingSnap,
      getCachedGatewayUsage: (_gw: GatewayId) => null,
      subscribeGatewayUsage: () => () => undefined,
      getPillConfig: () => pillCfg,
      setPillConfig: (next: PillConfigSnapshot) => {
        pillCfg = next
      },
      subscribePillConfig: () => () => undefined,
      subscribeStatesChanged: () => () => undefined,
    } as unknown as StarapiClientApi
    const store = {
      subscribe: () => () => undefined,
      getSnapshot: () => ({ current: { provider: 'qwen-token-plan', model: 'deepseek-v4.1-flash-1214' } }),
    }

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<ThirdPartyUsagePill {...composerSlotProps} store={store} api={api} />)
    })
    const initialText = JSON.stringify(renderer.toJSON())
    expect(initialText).not.toContain('Failed')
    expect(initialText).not.toContain('失敗')
    expect(initialText).toMatch(/Loading|讀取緊/)

    await act(async () => {
      resolveSnap({
        status: 'ok',
        gateway: 'qwen',
        group: 'qwen-plan',
        updatedAt: '2026-12-16T00:00:00Z',
        balance: 82,
        unit: '%',
        todayRequests: null,
        todayTokens: null,
        planUsage: { plan: 'Token Plan Pro', monthPercent: 18 },
      })
      await Promise.resolve()
    })
    expect(JSON.stringify(renderer.toJSON())).toContain('82%')
    await act(async () => {
      renderer.unmount()
    })
  })

  it('PlanQuotaPanel clears stale RPC errors on recovery and surfaces rejected-key / expired-session warnings', async () => {
    setupDom()
    vi.useFakeTimers()
    const t = createStaticTranslator('en')
    let failRpc = true
    let zaiRow: PlanUsageView = {
      provider: 'zai',
      configured: true,
      status: 'authorized',
      error: 'PLAN_SIGN_IN_REQUIRED',
      usage: null,
      fetchedAt: Date.now(),
    }
    const api = {
      planUsage: async () => {
        if (failRpc) throw new Error('RPC temporary failure')
        return [zaiRow]
      },
    } as unknown as StarapiClientApi

    let panel!: TestRenderer.ReactTestRenderer
    await act(async () => {
      panel = TestRenderer.create(<PlanQuotaPanel provider="zai" api={api} t={t} active={true} />)
    })
    expect(JSON.stringify(panel.toJSON())).toContain('RPC temporary failure')

    // Next poll succeeds with PLAN_SIGN_IN_REQUIRED (401 rejected API key):
    // stale RPC error must clear AND rejected-key warning must render.
    failRpc = false
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    const recoveredText = JSON.stringify(panel.toJSON())
    expect(recoveredText).not.toContain('RPC temporary failure')
    expect(recoveredText).toContain('rejected the configured API key')
    await act(async () => {
      panel.unmount()
    })

    // Unconfigured Qwen hides expired-session warning; configured Qwen with expired cookie shows it.
    let qwenConfigured = false
    const qwenApi = {
      planUsage: async (): Promise<PlanUsageView[]> => [
        {
          provider: 'qwen',
          configured: qwenConfigured,
          status: qwenConfigured ? 'authorized' : 'idle',
          error: 'PLAN_SIGN_IN_REQUIRED',
          usage: null,
          fetchedAt: Date.now(),
        },
      ],
    } as unknown as StarapiClientApi

    let qwenPanel!: TestRenderer.ReactTestRenderer
    await act(async () => {
      qwenPanel = TestRenderer.create(<PlanQuotaPanel provider="qwen" api={qwenApi} t={t} active={true} />)
    })
    expect(JSON.stringify(qwenPanel.toJSON())).not.toContain('The session expired')

    qwenConfigured = true
    await act(async () => {
      await vi.advanceTimersByTimeAsync(60_000)
    })
    expect(JSON.stringify(qwenPanel.toJSON())).toContain('The session expired; please sign in again.')
    await act(async () => {
      qwenPanel.unmount()
    })
  })
})
