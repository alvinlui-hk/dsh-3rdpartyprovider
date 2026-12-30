// @vitest-environment happy-dom
/**
 * v2.2.0 End-to-End Integration Suite for Google Antigravity (ACP) inside 3rdPartyProvider:
 * - `DUPLICATE_ADAPTER` graceful conflict detection (never crashes StarAPI/RC/Grok)
 * - Prefixed `hiddenModels` (`antigravity-acp/<id>`) isolation from `starapi-claude/claude-opus-5-5`
 * - Immediate `llm/models-updated` sync on `syncVisibility()` and `loader/volatile-update`
 * - Antigravity `QuickTest` (`testModel({ group: 'antigravity-acp' })`) defaultEffort & tier enforcement
 * - `StarapiRemoteService` + `createStarapiClientApi` `agy*` RPCs & SWR quota cache invalidation
 * - 4-tab `ThirdPartySettingsCard` (`Antigravity` tab, `Models` tab, `Connection & Advanced` tab) & `ThirdPartyUsagePill`
 */
import React from 'react'
import TestRenderer, { act } from 'react-test-renderer'
import { describe, expect, it } from 'vitest'
import { Context } from '@deepseek-ai/cordis'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import {
  AGY_PROVIDER_ID,
  agyModelHideKey,
  bindVolatileSync,
  createController,
  extractAgyHiddenModelIds,
  StarapiRemoteService,
} from '../src/index.js'
import type { ThirdPartyHostConfig } from '../src/index.js'
import { createStarapiClientApi } from '../src/client/remote.js'
import type { StarapiClientApi } from '../src/client/remote.js'
import { ThirdPartySettingsCard } from '../src/client/settings/SettingsCard.js'
import { ThirdPartyUsagePill } from '../src/client/usage-pill.js'
import { composerSlotProps, settingsSlotProps } from './helpers/slot-props.js'
import { nodeText } from './helpers/text.js'
import type {
  AccountsResult,
  AllStatesResult,
  GroupId,
  GroupStateView,
  ModelsResult,
  QuotaSnapshot,
  StorageStatsResult,
} from '../src/shared/rpc-contract.js'
import { GROUP_IDS, GROUP_META } from '../src/shared/rpc-contract.js'

const settle = async (rounds = 5) => {
  for (let i = 0; i < rounds; i++) {
    await act(async () => {
      await Promise.resolve()
    })
  }
}

function createStubSubprocess(): SubprocessRuntime {
  return {
    spawn() {
      const done = Promise.resolve({ exitCode: 1, signal: null, timedOut: false })
      return {
        pid: 12345,
        stdin: null,
        stdout: null,
        stderr: null,
        done,
        kill() {},
      } as unknown as ReturnType<SubprocessRuntime['spawn']>
    },
  } as unknown as SubprocessRuntime
}

function seedAgyCatalog(controller: ReturnType<typeof createController>): void {
  const catalog = controller.antigravity!.catalog
  const modelOpt: SessionConfigOption = {
    id: 'model',
    name: 'Model',
    category: 'model',
    type: 'select',
    currentValue: 'gemini-4-hydrogen',
    options: [
      { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
      { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
      { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
    ],
  }
  const hydrogenThought: SessionConfigOption = {
    id: 'thought_level',
    name: 'Thought Level',
    category: 'thought_level',
    type: 'select',
    currentValue: 'high',
    options: [
      { value: 'low', name: 'Low' },
      { value: 'medium', name: 'Medium' },
      { value: 'high', name: 'High' },
      { value: 'xhigh', name: 'Extra' },
    ],
  }
  catalog.observeConfigOptions([modelOpt, hydrogenThought])
  catalog.observeAvailableModels({
    availableModels: [
      { modelId: 'gemini-4-hydrogen-low', name: 'Gemini 4 Hydrogen' },
      { modelId: 'gemini-4-hydrogen-medium', name: 'Gemini 4 Hydrogen' },
      { modelId: 'gemini-4-hydrogen-high', name: 'Gemini 4 Hydrogen' },
      { modelId: 'gemini-4-hydrogen-xhigh', name: 'Gemini 4 Hydrogen' },
      { modelId: 'gemini-4-carbon-low', name: 'Gemini 4 Carbon' },
      { modelId: 'gemini-4-carbon-medium', name: 'Gemini 4 Carbon' },
      { modelId: 'gemini-4-carbon-high', name: 'Gemini 4 Carbon' },
      { modelId: 'claude-opus-5-5-low', name: 'Claude Opus 5.5' },
      { modelId: 'claude-opus-5-5-medium', name: 'Claude Opus 5.5' },
      { modelId: 'claude-opus-5-5-high', name: 'Claude Opus 5.5' },
    ],
  })
  catalog.noteContextWindow('gemini-4-carbon', 1_048_576)
  catalog.noteContextWindow('claude-opus-5-5', 1_000_000)
}

function emptyGroup(group: GroupId): GroupStateView {
  const meta = GROUP_META[group]
  return {
    group,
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
    lastSync: null,
  }
}

describe('v2.2.0 Google Antigravity (ACP) host & RPC integration', () => {
  it('activates inside a Cordis fiber that only injected credentials (never reads ctx.llm as a property)', async () => {
    // Regression: reading `ctx.llm` / `ctx.subprocess` as properties from a fiber that has not
    // declared them in `inject` throws `cannot get property "llm" without inject`, which aborted the
    // whole starapi fiber and made every group's RPC return HTTP 404.
    const root = new Context()
    const registered: string[][] = []
    root.provide('credentials', {
      describe: async () => ({ configured: false, writable: true }),
      resolve: async () => undefined,
      set: async () => {},
      unset: async () => {},
    })
    root.provide('llm', {
      registerAdapter(providers: string[]) {
        registered.push(providers)
        return () => {}
      },
    })
    root.provide('subprocess', createStubSubprocess())

    let controller: ReturnType<typeof createController> | undefined
    let propertyReadThrew = false

    root.inject(['credentials'], (scope) => {
      // Record whether this Cordis build guards direct service property reads. DSH's loader fiber
      // does (`cannot get property "llm" without inject`); the plugin must not rely on either behaviour.
      try {
        void (scope as unknown as { llm: unknown }).llm
      } catch {
        propertyReadThrew = true
      }
      controller = createController(scope as never, {}, { cacheDir: null, agyFindCli: () => undefined })
    })

    // Cordis may defer the inject callback until the fiber settles.
    for (let i = 0; i < 50 && !controller; i++) {
      await new Promise((resolve) => setTimeout(resolve, 5))
    }

    // Either way, activation must succeed via ctx.inject + get(), never via a service property read.
    void propertyReadThrew
    expect(controller).toBeDefined()
    expect(registered).toEqual([[AGY_PROVIDER_ID]])
    expect(controller!.antigravity?.adapterConflict).toBe(false)
    expect(controller!.antigravity?.isAdapterRegistered).toBe(true)

    const states = await controller!.getAllStates()
    expect(Object.keys(states.groups)).toEqual([...GROUP_IDS])

    await controller!.disposeAsync()
  })

  it('catches DUPLICATE_ADAPTER gracefully when standalone dsh-bundle-antigravity-acp is still active', async () => {
    const warnings: string[] = []
    const ctx = {
      logger: {
        info: () => {},
        warn: (...args: unknown[]) => warnings.push(args.map(String).join(' ')),
      },
      credentials: {
        describe: async () => ({ configured: false, writable: true }),
        resolve: async () => undefined,
        set: async () => {},
        unset: async () => {},
      },
      subprocess: createStubSubprocess(),
      llm: {
        registerAdapter() {
          throw new LlmError('Provider antigravity-acp already registered', 'DUPLICATE_ADAPTER')
        },
      },
      get(name: string) {
        if (name === 'llm') return this.llm
        if (name === 'subprocess') return this.subprocess
        return undefined
      },
    }

    const controller = createController(ctx, {}, { cacheDir: null, agyFindCli: () => undefined })
    try {
      expect(controller.antigravity?.adapterConflict).toBe(true)
      expect(controller.antigravity?.isAdapterRegistered).toBe(false)
      expect(warnings.some((w) => w.includes('dsh-bundle-antigravity-acp'))).toBe(true)

      // StarAPI / RC / Grok states still work normally without crashing
      const allStates = await controller.getAllStates()
      expect(Object.keys(allStates.groups)).toEqual([...GROUP_IDS])

      const accounts = await controller.antigravity!.listAccounts()
      expect(accounts.adapterConflict).toBe(true)
      expect(accounts.adapterConflictMessage).toContain('dsh-bundle-antigravity-acp')

      const models = await controller.antigravity!.listModels()
      expect(models.adapterConflict).toBe(true)
      expect(models.registered).toBe(false)
    } finally {
      await controller.disposeAsync()
    }
  })

  it('isolates prefixed antigravity-acp/<id> hiddenModels, emits llm/models-updated on syncVisibility, and streams QuickTest', async () => {
    expect(
      extractAgyHiddenModelIds([
        'starapi-claude/claude-opus-5-5',
        'rc-claude/claude-opus-5-5',
        'antigravity-acp/gemini-4-neon',
      ]),
    ).toEqual(['gemini-4-neon'])
    expect(agyModelHideKey('claude-opus-5-5')).toBe('antigravity-acp/claude-opus-5-5')

    const emitted: Array<{ event: string; args: unknown[] }> = []
    const volatileListeners: Array<(paths: readonly (readonly string[])[]) => void> = []
    const seenStreamRequests: Array<{ provider: string; model: string; reasoningEffort?: string }> = []
    let registeredProviders: string[] = []

    const liveConfig: ThirdPartyHostConfig = {
      // Hiding claude-opus-5-5 on StarAPI and RC MUST NOT hide it on Antigravity ACP
      hiddenModels: ['starapi-claude/claude-opus-5-5', 'rc-claude/claude-opus-5-5'],
      antigravity: {},
    }

    const ctx = {
      logger: { info: () => {}, warn: () => {} },
      credentials: {
        describe: async () => ({ configured: false, writable: true }),
        resolve: async () => undefined,
        set: async () => {},
        unset: async () => {},
      },
      subprocess: createStubSubprocess(),
      llm: {
        registerAdapter(providers: string[]) {
          registeredProviders = providers
          return () => {
            registeredProviders = []
          }
        },
        async *stream(req: { provider: string; model: string; reasoningEffort?: string }) {
          seenStreamRequests.push(req)
          yield { type: 'reasoning-delta', text: 'thinking' }
          yield { type: 'text-delta', text: 'pong' }
          yield { type: 'finish', reason: { kind: 'stop' } }
        },
      },
      emit(event: string, ...args: unknown[]) {
        emitted.push({ event, args })
      },
      on(event: string, listener: (paths: readonly (readonly string[])[]) => void) {
        if (event === 'loader/volatile-update') volatileListeners.push(listener)
      },
      get(name: string) {
        if (name === 'llm') return this.llm
        if (name === 'subprocess') return this.subprocess
        return undefined
      },
    }

    const controller = createController(ctx, liveConfig, {
      cacheDir: null,
      agyFindCli: () => undefined,
    })
    bindVolatileSync(ctx, controller)

    try {
      expect(registeredProviders).toEqual([AGY_PROVIDER_ID])
      seedAgyCatalog(controller)

      // 1. All 3 Antigravity models are visible despite starapi-claude/claude-opus-5-5 being hidden
      const visibleBefore = await controller.antigravity!.catalog.listVisibleModels(AGY_PROVIDER_ID)
      expect(visibleBefore.map((m) => m.id)).toEqual([
        'gemini-4-hydrogen',
        'gemini-4-carbon',
        'claude-opus-5-5',
      ])

      // 2. Hide antigravity-acp/claude-opus-5-5 and call syncVisibility()
      emitted.length = 0
      liveConfig.hiddenModels = [
        'starapi-claude/claude-opus-5-5',
        'rc-claude/claude-opus-5-5',
        'antigravity-acp/claude-opus-5-5',
      ]
      await controller.syncVisibility()
      expect(emitted.some((e) => e.event === 'llm/models-updated' && e.args[0] === AGY_PROVIDER_ID)).toBe(true)

      const visibleAfter = await controller.antigravity!.catalog.listVisibleModels(AGY_PROVIDER_ID)
      expect(visibleAfter.map((m) => m.id)).toEqual(['gemini-4-hydrogen', 'gemini-4-carbon'])

      // Settings listModels still returns all 3 models with rich metadata
      const settingsModels = await controller.antigravity!.listModels()
      expect(settingsModels.status).toBe('ok')
      expect(settingsModels.registered).toBe(true)
      expect(settingsModels.models.map((m) => m.hideKey)).toEqual([
        'antigravity-acp/gemini-4-hydrogen',
        'antigravity-acp/gemini-4-carbon',
        'antigravity-acp/claude-opus-5-5',
      ])
      const hydrogenRow = settingsModels.models.find((m) => m.id === 'gemini-4-hydrogen')
      const carbonRow = settingsModels.models.find((m) => m.id === 'gemini-4-carbon')
      expect(hydrogenRow?.efforts).toEqual(['low', 'medium', 'high', 'xhigh'])
      expect(carbonRow?.efforts).toEqual(['low', 'medium', 'high'])
      expect(carbonRow?.contextWindow).toBe(512_000)

      // 3. QuickTest leaves the ACP default untouched when this model has no observed default.
      const testRes = await controller.testModel({
        group: 'antigravity-acp',
        model: 'gemini-4-carbon',
      })
      expect(testRes.passed).toBe(true)
      expect(testRes.group).toBe('antigravity-acp')
      expect(testRes.providerId).toBe('antigravity-acp')
      expect(testRes.effort).toBeNull()
      expect(testRes.text).toBe('pong')
      expect(seenStreamRequests.at(-1)).toMatchObject({
        provider: 'antigravity-acp',
        model: 'gemini-4-carbon',
      })
      expect(seenStreamRequests.at(-1)).not.toHaveProperty('reasoningEffort')
      const hydrogenDefault = await controller.testModel({ group: 'antigravity-acp', model: 'gemini-4-hydrogen' })
      expect(hydrogenDefault.effort).toBe('high')
      expect(seenStreamRequests.at(-1)).toMatchObject({ reasoningEffort: 'high' })

      // Rejects xhigh on Carbon (which only supports low/medium/high), allows xhigh on Hydrogen
      await expect(
        controller.testModel({ group: 'antigravity-acp', model: 'gemini-4-carbon', effort: 'xhigh' }),
      ).rejects.toThrow(/UNKNOWN_EFFORT/)
      const hydrogenTest = await controller.testModel({
        group: 'antigravity-acp',
        model: 'gemini-4-hydrogen',
        effort: 'xhigh',
      })
      expect(hydrogenTest.passed).toBe(true)
      expect(hydrogenTest.effort).toBe('xhigh')

      // Rejects hidden model
      await expect(
        controller.testModel({ group: 'antigravity-acp', model: 'claude-opus-5-5' }),
      ).rejects.toThrow(/UNKNOWN_MODEL/)

      // 4. Volatile update on `antigravity.agyCliPath` notifies catalog immediately
      emitted.length = 0
      liveConfig.antigravity = { agyCliPath: '/custom/agy' }
      volatileListeners[0]?.([['antigravity', 'agyCliPath']])
      expect(emitted.some((e) => e.event === 'llm/models-updated' && e.args[0] === AGY_PROVIDER_ID)).toBe(true)
    } finally {
      await controller.disposeAsync()
      expect(registeredProviders).toEqual([])
    }
  })

  it('routes StarapiRemoteService agy* RPCs through createStarapiClientApi and purges quota cache on account switch', async () => {
    const ctx = {
      logger: { info: () => {}, warn: () => {} },
      credentials: {
        describe: async () => ({ configured: false, writable: true }),
        resolve: async () => undefined,
        set: async () => {},
        unset: async () => {},
      },
      subprocess: createStubSubprocess(),
      llm: {
        registerAdapter: () => () => {},
      },
      get(name: string) {
        if (name === 'llm') return this.llm
        if (name === 'subprocess') return this.subprocess
        return undefined
      },
    }
    const controller = createController(ctx, {}, { cacheDir: null, agyFindCli: () => undefined })
    seedAgyCatalog(controller)
    // `TypertRemoteService` extends Cordis `Service`, so it needs a real Context (service registry).
    const serviceCtx = new Context()
    const service = new StarapiRemoteService(serviceCtx, { controller })

    const clientApi = createStarapiClientApi({
      get(name) {
        if (name === 'remote.starapi') return service
        return undefined
      },
    })

    try {
      const accounts = await clientApi.agyListAccounts!()
      expect(accounts.activeAccountId).toBe('primary')
      expect(accounts.cliInstalled).toBe(false)

      const models = await clientApi.agyListModels!(false)
      expect(models.status).toBe('ok')
      expect(models.models.length).toBe(3)

      const quota = await clientApi.agyReadCurrentQuota!({ force: true })
      expect(quota.status).toBe('error')
      expect(quota.error?.code).toBe('cli-missing')

      const stats = await clientApi.agyGetStorageStats!()
      expect(stats.status).toBe('error')
    } finally {
      await controller.disposeAsync()
    }
  })
})

describe('v2.2.0 Client UI: 4th Antigravity tab, ModelsTab integration, AdvancedTab settings, and UsagePill', () => {
  it('renders dedicated Antigravity tab, toggles antigravity-acp/<id> models, saves antigravity settings, and renders Antigravity quota pill', async () => {
    const groups = Object.fromEntries(GROUP_IDS.map((id) => [id, emptyGroup(id)])) as Record<
      GroupId,
      GroupStateView
    >
    let currentHidden: string[] = []
    let currentAgySettings: Record<string, unknown> = {}
    let revision = 1
    let syncCalls = 0
    let activatedId: string | null = null
    let compacted = false
    const mutations: Array<Array<{ op: 'set'; path: string[]; value: unknown }>> = []

    const quotaSnap: QuotaSnapshot = {
      status: 'ok',
      updatedAt: '2026-12-09T00:00:00Z',
      plan: 'Google AI Ultra',
      groups: [
        {
          id: 'gemini',
          name: 'Gemini',
          models: ['gemini-4-carbon', 'gemini-4-hydrogen'],
          buckets: [
            { name: '5h', window: '5h', remainingPct: 82, resetTime: '2026-12-09T05:00:00Z', disabled: false },
            { name: 'Weekly', window: 'weekly', remainingPct: 91, resetTime: '2026-12-15T00:00:00Z', disabled: false },
          ],
        },
      ],
    }

    let accountsState: AccountsResult = {
      activeAccountId: 'primary',
      cliInstalled: true,
      auth: { phase: 'idle' },
      accounts: [
        {
          id: 'primary',
          alias: '主账号（系统登录）',
          email: 'main@example.com',
          system: true,
          active: true,
          ready: true,
          createdAt: 1,
        },
        {
          id: 'acc-2',
          alias: 'Work Alt',
          email: 'alt@example.com',
          system: false,
          active: false,
          ready: true,
          createdAt: 2,
        },
      ],
    }

    const agyModelsState: ModelsResult = {
      status: 'ok',
      registered: true,
      models: [
        {
          id: 'gemini-4-carbon',
          name: 'Gemini 4 Carbon',
          hideKey: 'antigravity-acp/gemini-4-carbon',
          contextWindow: 1_048_576,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'high',
        },
        {
          id: 'claude-opus-5-5',
          name: 'Claude Opus 5.5',
          hideKey: 'antigravity-acp/claude-opus-5-5',
          contextWindow: 1_000_000,
          efforts: ['low', 'medium', 'high'],
          defaultEffort: 'high',
        },
      ],
    }

    let pillCfg = { enabled: true, pollMinutes: 5 }
    const pillListeners = new Set<(c: { enabled: boolean; pollMinutes: number }) => void>()
    const accountListeners = new Set<() => void>()

    const api: StarapiClientApi = {
      getAllStates: async (): Promise<AllStatesResult> => ({
        groups,
        hiddenModels: currentHidden,
        usagePillEnabled: pillCfg.enabled,
        usagePollMinutes: pillCfg.pollMinutes,
      }),
      syncVisibility: async () => {
        syncCalls += 1
        return api.getAllStates()
      },
      getGroupState: async (g) => groups[g],
      startConnect: async (g) => groups[g],
      removeGroup: async (g) => groups[g],
      pruneCatalogModels: async (g: never) => { throw new Error("not used") },
      fillCatalogSpecs: async (g: never) => { throw new Error("not used") },
      planUsage: async () => [], planSignIn: async () => { throw new Error("not used") }, planSignOut: async () => { throw new Error("not used") }, planLogin: async () => { throw new Error("not used") }, planCancel: async () => { throw new Error("not used") },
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
        ms: 55,
        failure: null,
      }),
      readGatewayUsage: async () => {
        throw new Error('unexpected relay usage call')
      },
      getCachedGatewayUsage: () => null,
      subscribeGatewayUsage: () => () => {},
      getPillConfig: () => pillCfg,
      setPillConfig: (next) => {
        pillCfg = next
        for (const fn of pillListeners) fn(next)
      },
      subscribePillConfig: (fn) => {
        pillListeners.add(fn)
        return () => {
          pillListeners.delete(fn)
        }
      },
      notifyStatesChanged: () => {},
      subscribeStatesChanged: () => () => {},

      agyListAccounts: async () => accountsState,
      agyListModels: async () => agyModelsState,
      agyActivateAccount: async (id) => {
        activatedId = id
        accountsState = {
          ...accountsState,
          activeAccountId: id,
          accounts: accountsState.accounts.map((a) => ({ ...a, active: a.id === id })),
        }
        return accountsState
      },
      agyReadCurrentQuota: async () => quotaSnap,
      agyReadAccountQuota: async () => quotaSnap,
      agyGetCachedCurrentQuota: () => quotaSnap,
      agyGetCachedAccountQuota: () => quotaSnap,
      agySubscribeCurrentQuota: () => () => {},
      agySubscribeAccountQuota: () => () => {},
      agyNotifyAccountChanged: () => {
        for (const fn of accountListeners) fn()
      },
      agySubscribeAccountChanged: (fn) => {
        accountListeners.add(fn)
        return () => {
          accountListeners.delete(fn)
        }
      },
      agyGetStorageStats: async (): Promise<StorageStatsResult> => ({
        status: 'ok',
        count: 14,
        totalSize: '18.4 MB',
      }),
      agyMaintainStorage: async (action): Promise<StorageStatsResult> => {
        if (action === 'compact') compacted = true
        return {
          status: 'ok',
          count: 10,
          totalSize: '12.1 MB',
          message: '已壓縮空閒會話',
        }
      },
    }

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
                  hiddenModels: currentHidden,
                  roots: {},
                  usagePillEnabled: true,
                  usagePollMinutes: 5,
                  probeTimeoutMs: 25000,
                  probeBudgetMs: 150000,
                  antigravity: currentAgySettings,
                },
              },
            ],
          },
        }),
        mutate: async (
          _ns: string,
          ops: Array<{ op: 'set'; path: string[]; value: unknown }>,
        ) => {
          mutations.push(ops)
          revision += 1
          for (const op of ops) {
            if (op.path[0] === 'hiddenModels') currentHidden = op.value as string[]
            if (op.path[0] === 'antigravity') currentAgySettings = op.value as Record<string, unknown>
          }
          return { ok: true, value: { revision } }
        },
      },
    }

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<ThirdPartySettingsCard {...settingsSlotProps} remote={remote} api={api} />)
    })
    await settle()

    const tabs = renderer.root.findAll((node) => node.type === 'button' && node.props.role === 'tab')
    expect(tabs.length).toBe(5)
    const shellJson = JSON.stringify(renderer.toJSON())
    expect(shellJson).toContain('Antigravity (2)')
    expect(shellJson).toContain('模型 (2)')

    // 1. Switch to 4th dedicated Antigravity tab (`tabs[1]`) and activate `acc-2`
    await act(async () => {
      tabs[1]!.props.onClick()
    })
    await settle()

    const agyText = JSON.stringify(renderer.toJSON())
    expect(agyText).toContain('主帳號（系統登入）')
    expect(agyText).toContain('Work Alt')
    expect(agyText).toContain('Google AI Ultra')
    expect(agyText).toContain('82%')

    const switchAccBtn = renderer.root.find(
      (node) =>
        node.type === 'button'
        && nodeText(node).includes('切換使用'),
    )
    await act(async () => {
      switchAccBtn.props.onClick()
    })
    await settle()
    expect(activatedId).toBe('acc-2')

    // 2. Switch to Models tab (`tabs[3]`), verify Antigravity models & QuickTest, toggle `gemini-4-carbon`
    await act(async () => {
      tabs[3]!.props.onClick()
    })
    await settle()

    const modelsText = JSON.stringify(renderer.toJSON())
    expect(modelsText).toContain('Google Antigravity（ACP）')
    expect(modelsText).toContain('Gemini 4 Carbon (gemini-4-carbon)')
    expect(modelsText).toContain('已掛載原生 ACP 路由')

    const runTestBtn = renderer.root.find(
      (node) =>
        node.type === 'button'
        && nodeText(node).includes('發送測試'),
    )
    await act(async () => {
      runTestBtn.props.onClick()
    })
    await settle()
    expect(JSON.stringify(renderer.toJSON())).toContain('pong')

    const switches = renderer.root.findAll((node) => node.type === 'button' && node.props.role === 'switch')
    await act(async () => {
      switches[0]!.props.onClick()
    })
    await settle()
    expect(currentHidden).toEqual(['antigravity-acp/gemini-4-carbon'])
    expect(syncCalls).toBe(1)

    // 3. Switch to Connection & Advanced (`tabs[4]`), edit `proxyUrl`, save, and run storage compact
    await act(async () => {
      tabs[4]!.props.onClick()
    })
    await settle()

    expect(JSON.stringify(renderer.toJSON())).toContain('18.4 MB')
    const compactBtn = renderer.root.find(
      (node) =>
        node.type === 'button'
        && nodeText(node).includes('壓縮空閒會話'),
    )
    await act(async () => {
      compactBtn.props.onClick()
    })
    await settle()
    expect(compacted).toBe(true)
    expect(JSON.stringify(renderer.toJSON())).toContain('12.1 MB')

    const proxyInput = renderer.root.find(
      (node) => node.type === 'input' && node.props.id === 'starapi-agy-proxy',
    )
    await act(async () => {
      proxyInput.props.onChange({ target: { value: 'http://127.0.0.1:7890' } })
    })

    const saveBtn = renderer.root.find(
      (node) =>
        node.type === 'button'
        && nodeText(node).includes('儲存高級設定'),
    )
    await act(async () => {
      saveBtn.props.onClick()
    })
    await settle()

    expect(currentAgySettings).toMatchObject({
      proxyUrl: 'http://127.0.0.1:7890',
      resumeSessions: true,
      idleRecycleMs: 900000,
      cancelGraceMs: 30000,
    })
    expect(syncCalls).toBe(2)

    await act(async () => {
      renderer.unmount()
    })

    // 4. Composer Quota Pill for `antigravity-acp/gemini-4-carbon`
    let pillRenderer!: TestRenderer.ReactTestRenderer
    const store = {
      subscribe: () => () => {},
      getSnapshot: () => ({ current: { provider: 'antigravity-acp', model: 'gemini-4-carbon' } }),
    }
    await act(async () => {
      pillRenderer = TestRenderer.create(<ThirdPartyUsagePill {...composerSlotProps} store={store} api={api} />)
    })
    await settle()

    const pillJson = JSON.stringify(pillRenderer.toJSON())
    expect(pillJson).toContain('Gemini')
    expect(pillJson).toContain('82%')

    await act(async () => {
      api.setPillConfig({ enabled: false, pollMinutes: 5 })
    })
    expect(pillRenderer.toJSON()).toBeNull()

    await act(async () => {
      pillRenderer.unmount()
    })
  })
})
