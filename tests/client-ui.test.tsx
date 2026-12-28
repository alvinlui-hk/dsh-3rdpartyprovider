// @vitest-environment happy-dom
/**
 * React component tests for `ThirdPartySettingsCard` (3 tabs, model toggles, advanced settings)
 * and `ThirdPartyUsagePill` (route filtering, isolated balances, disable toggle).
 */
import React from 'react'
import TestRenderer, { act } from 'react-test-renderer'
import { ComposerQuotaPill } from 'dsh-provider-ui'
import { describe, expect, it } from 'vitest'
import { GROUP_IDS, GROUP_META, modelHideKey } from '../src/shared/rpc-contract.js'
import type {
  AllStatesResult,
  GatewayId,
  GroupId,
  GroupStateView,
  UsageSnapshot,
} from '../src/shared/rpc-contract.js'
import type { PillConfigSnapshot, StarapiClientApi } from '../src/client/remote.js'
import { createStarapiClientApi } from '../src/client/remote.js'
import { formatShortTime } from '../src/client/i18n.js'
import { ThirdPartySettingsCard } from '../src/client/settings/SettingsCard.js'
import { ThirdPartyUsagePill } from '../src/client/usage-pill.js'
import { composerSlotProps, settingsSlotProps } from './helpers/slot-props.js'
import { nodeText } from './helpers/text.js'

function makeEmptyGroup(id: GroupId): GroupStateView {
  const meta = GROUP_META[id]
  return {
    group: id,
    providerId: meta.providerId,
    gateway: meta.gateway,
    baseURL: id === 'claude' ? meta.defaultRoot : `${meta.defaultRoot}/v1`,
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

function createFakeClientApi(initialGroups?: Partial<Record<GroupId, GroupStateView>>) {
  const groups = Object.fromEntries(
    GROUP_IDS.map((id) => [id, initialGroups?.[id] ?? makeEmptyGroup(id)]),
  ) as Record<GroupId, GroupStateView>

  let pillCfg: PillConfigSnapshot = { enabled: true, pollMinutes: 5 }
  const pillListeners = new Set<(c: PillConfigSnapshot) => void>()
  const stateListeners = new Set<() => void>()
  const usageCache = new Map<GatewayId | GroupId, UsageSnapshot>()
  const usageListeners = new Map<GatewayId | GroupId, Set<(s: UsageSnapshot | null) => void>>()
  let usageCalls = 0

  const api: StarapiClientApi = {
    getAllStates: async (): Promise<AllStatesResult> => ({
      groups: { ...groups },
      hiddenModels: [],
      usagePillEnabled: pillCfg.enabled,
      usagePollMinutes: pillCfg.pollMinutes,
    }),
    // v2.0.1: mirrors the real client's pre-2.0.1 fallback (answer with fresh states).
    syncVisibility: async (): Promise<AllStatesResult> => api.getAllStates(),
    getGroupState: async (group) => groups[group],
    startConnect: async (group) => groups[group],
    removeGroup: async (group) => groups[group],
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
      ms: 42,
      failure: null,
    }),
    readGatewayUsage: async (gateway, opts) => {
      const key = opts?.group ?? gateway
      if (!opts?.force && usageCache.has(key)) {
        return usageCache.get(key)!
      }
      usageCalls += 1
      const snap: UsageSnapshot =
        gateway === 'xai'
          ? {
              status: 'ok',
              gateway: 'xai',
              group: 'grok-xai',
              updatedAt: '2026-12-08T00:00:00Z',
              balance: 15,
              unit: 'USD',
              todayRequests: null,
              todayTokens: null,
              subscription: {
                plan: 'SuperGrok Plus',
                percent: 24,
                period: 'weekly',
                resetAt: '2026-12-14T00:00:00Z',
                products: [{ product: 'chat', percent: 24 }],
                prepaidBalance: 15,
              },
            }
          : {
              status: 'ok',
              gateway,
              group: opts?.group ?? (gateway === 'starapi' ? 'claude' : 'rc-claude'),
              updatedAt: '2026-12-08T00:00:00Z',
              balance: gateway === 'starapi' ? (opts?.group === 'codex' ? 2 : 12.35) : 88.5,
              unit: 'USD',
              todayRequests: 9,
              todayTokens: 5400,
            }
      usageCache.set(key, snap)
      const set = usageListeners.get(key)
      if (set) for (const fn of set) fn(snap)
      return snap
    },
    getCachedGatewayUsage: (gw, group) => usageCache.get(group ?? gw) ?? null,
    subscribeGatewayUsage: (gw, fn, group) => {
      let set = usageListeners.get(group ?? gw)
      if (!set) {
        set = new Set()
        usageListeners.set(group ?? gw, set)
      }
      set.add(fn)
      return () => set?.delete(fn)
    },
    getPillConfig: () => pillCfg,
    setPillConfig: (next) => {
      pillCfg = next
      for (const fn of pillListeners) fn(pillCfg)
    },
    subscribePillConfig: (fn) => {
      pillListeners.add(fn)
      return () => pillListeners.delete(fn)
    },
    notifyStatesChanged: () => {
      for (const fn of stateListeners) fn()
    },
    subscribeStatesChanged: (fn) => {
      stateListeners.add(fn)
      return () => stateListeners.delete(fn)
    },
  }

  return { api, getUsageCalls: () => usageCalls }
}

describe('Web Client TSX components', () => {
  it('renders ThirdPartySettingsCard with 3 tabs and flushes hiddenModels toggles through remote.settings.mutate', async () => {
    const claudeGroup: GroupStateView = {
      ...makeEmptyGroup('claude'),
      configured: true,
      keySet: true,
      routeReady: true,
      models: [
        {
          id: 'claude-opus-5-5',
          hideKey: modelHideKey('starapi-claude', 'claude-opus-5-5'),
          providerId: 'starapi-claude',
          group: 'claude',
          efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          maxTokens: 128_000,
          contextWindow: 1_000_000,
          hidden: false,
          verified: true,
        },
      ],
    }

    const { api } = createFakeClientApi({ claude: claudeGroup })
    const mutations: Array<{ ns: string; ops: unknown[]; rev: number }> = []
    let currentHidden: string[] = []
    let revision = 1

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
                value: { hiddenModels: currentHidden, usagePillEnabled: true, usagePollMinutes: 5 },
              },
            ],
          },
        }),
        mutate: async (ns: string, ops: Array<{ op: 'set'; path: string[]; value: unknown }>, rev: number) => {
          mutations.push({ ns, ops, rev })
          revision += 1
          const hiddenOp = ops.find((o) => o.path[0] === 'hiddenModels')
          if (hiddenOp && Array.isArray(hiddenOp.value)) {
            currentHidden = hiddenOp.value as string[]
          }
          return { ok: true, value: {} }
        },
      },
    }

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<ThirdPartySettingsCard {...settingsSlotProps} remote={remote} api={api} />)
    })

    const text = JSON.stringify(renderer.toJSON())
    expect(text).toContain('供應商與 Key')
    expect(text).toContain('Antigravity')
    expect(text).toContain('模型')
    expect(text).toContain('連接與高級')
    expect(text).toContain('StarAPI Claude')

    // Switch to Models tab and toggle `claude-opus-5-5`
    const tabs = renderer.root.findAll((node) => node.type === 'button' && node.props.role === 'tab')
    expect(tabs.length).toBe(5)
    await act(async () => {
      tabs[3]!.props.onClick()
    })

    const switches = renderer.root.findAll((node) => node.type === 'button' && node.props.role === 'switch')
    expect(switches.length).toBeGreaterThanOrEqual(1)
    await act(async () => {
      switches[0]!.props.onClick()
    })

    expect(mutations.length).toBe(1)
    expect(mutations[0]?.ns).toBe('include:starapi')
    expect(currentHidden).toEqual(['starapi-claude/claude-opus-5-5'])

    // Switch to Advanced tab, edit custom root URL, and save via DirtyBar
    await act(async () => {
      tabs[4]!.props.onClick()
    })

    const claudeRootInput = renderer.root.find((node) => node.type === 'input' && node.props.id === 'starapi-root-claude')
    await act(async () => {
      claudeRootInput.props.onChange({ target: { value: 'https://starapi-mirror.example' } })
    })

    const saveBtn = renderer.root.find(
      (node) =>
        node.type === 'button'
        && nodeText(node).includes('儲存高級設定'),
    )
    await act(async () => {
      saveBtn.props.onClick()
    })

    expect(mutations.length).toBe(2)
    expect(mutations[1]?.ops).toContainEqual({
      op: 'set',
      path: ['roots'],
      value: {
        claude: 'https://starapi-mirror.example',
        codex: '',
        'rc-claude': '',
        'rc-codex': '',
      },
    })

    await act(async () => {
      renderer.unmount()
    })
  })

  it('renders English dictionary when locale service reports en-US and runs QuickTestCard', async () => {
    const codexGroup: GroupStateView = {
      ...makeEmptyGroup('codex'),
      configured: true,
      keySet: true,
      routeReady: true,
      models: [
        {
          id: 'gpt-6.1-sol',
          hideKey: modelHideKey('starapi-codex', 'gpt-6.1-sol'),
          providerId: 'starapi-codex',
          group: 'codex',
          efforts: ['low', 'medium', 'high', 'xhigh', 'max'],
          maxTokens: 128_000,
          contextWindow: 272_000,
          hidden: false,
          verified: true,
        },
      ],
    }
    const { api } = createFakeClientApi({ codex: codexGroup })
    const enLocale = {
      getSnapshot: () => ({ active: 'en-US', revision: 1 }),
      subscribe: () => () => undefined,
      register: () => () => undefined,
      bind: () => (k: string) => k,
    }

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<ThirdPartySettingsCard {...settingsSlotProps} remote={undefined} api={api} locale={enLocale} />)
    })
    const html = JSON.stringify(renderer.toJSON())
    expect(html).toContain('Providers & Keys')
    expect(html).toContain('Connection & Advanced')

    // Switch to Models tab and click "Run test"
    const tabs = renderer.root.findAll((node) => node.type === 'button' && node.props.role === 'tab')
    await act(async () => {
      tabs[3]!.props.onClick()
    })
    const runBtn = renderer.root.find(
      (node) =>
        node.type === 'button'
        && nodeText(node).includes('Run test'),
    )
    await act(async () => {
      runBtn.props.onClick()
    })
    expect(JSON.stringify(renderer.toJSON())).toContain('pong')

    await act(async () => {
      renderer.unmount()
    })
  })

  it('renders ThirdPartyUsagePill with separate relay group balances and hides when disabled', async () => {
    const { api, getUsageCalls } = createFakeClientApi()
    let currentRoute = { provider: 'deepseek', model: 'deepseek-chat' }
    const storeListeners = new Set<() => void>()
    const store = {
      subscribe: (fn: () => void) => {
        storeListeners.add(fn)
        return () => storeListeners.delete(fn)
      },
      getSnapshot: () => ({ current: currentRoute }),
    }

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<ThirdPartyUsagePill {...composerSlotProps} store={store} api={api} />)
    })

    // Unrelated provider -> null
    expect(renderer.toJSON()).toBeNull()
    expect(getUsageCalls()).toBe(0)

    // Switch to `starapi-claude` -> shows `$12.35`
    await act(async () => {
      currentRoute = { provider: 'starapi-claude', model: 'claude-opus-5-5' }
      for (const fn of storeListeners) fn()
    })
    expect(JSON.stringify(renderer.toJSON())).toContain('StarAPI')
    expect(JSON.stringify(renderer.toJSON())).toContain('$12.35')
    expect(getUsageCalls()).toBe(1)

    // A sibling can use a different account or mirror.
    await act(async () => {
      currentRoute = { provider: 'starapi-codex', model: 'gpt-6.1-sol' }
      for (const fn of storeListeners) fn()
    })
    expect(JSON.stringify(renderer.toJSON())).toContain('$2.00')
    expect(JSON.stringify(renderer.toJSON())).not.toContain('$12.35')
    expect(getUsageCalls()).toBe(2)

    // Disable pill via settings -> hides immediately
    await act(async () => {
      api.setPillConfig({ enabled: false, pollMinutes: 5 })
    })
    expect(renderer.toJSON()).toBeNull()

    await act(async () => {
      renderer.unmount()
    })
  })

  it('marks stale balances with the last successful time and never carries them over to another scope', async () => {
    const success: UsageSnapshot = {
      status: 'ok', gateway: 'starapi', group: 'codex', scopeId: 'one', balance: 0, unit: 'USD',
      updatedAt: '2026-12-08T00:00:00Z', todayRequests: 2, todayTokens: 50,
    }
    let response = success
    const face = { getAllStates: async () => ({}), readUsage: async () => response }
    const api = createStarapiClientApi({ get: () => face })
    const store = {
      subscribe: () => () => {},
      getSnapshot: () => ({ current: { provider: 'starapi-codex', model: 'gpt-6.1-sol' } }),
    }
    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<ThirdPartyUsagePill {...composerSlotProps} store={store} api={api} />)
    })
    const pill = () => renderer.root.findByType(ComposerQuotaPill).props
    expect(pill().ariaLabel).toBe('StarAPI $0.00')
    response = {
      ...success, status: 'error', balance: null, updatedAt: '2026-12-09T00:00:00Z',
      error: { code: 'USAGE_FORBIDDEN', detail: 'HTTP 403 (JSON)' },
    }
    await act(async () => { pill().onRefresh() })
    expect(pill().ariaLabel).toContain('$0.00 · 舊值')
    expect(pill().tone).toBe('warn')
    // Render the body independently: the popover portal is closed by default.
    let details!: TestRenderer.ReactTestRenderer
    await act(async () => { details = TestRenderer.create(pill().children) })
    expect(nodeText(details.root)).toContain(`刷新失敗 · 上次成功：${formatShortTime(success.updatedAt)}`)
    expect(nodeText(details.root)).toContain('HTTP 403 (JSON)')
    expect(nodeText(details.root)).not.toContain('2 次')
    expect(nodeText(details.root)).not.toContain('Token50')
    await act(async () => { details.unmount() })
    response = { ...response, scopeId: 'two' }
    await act(async () => { api.invalidateRelayUsage?.() })
    expect(pill().ariaLabel).toBe('StarAPI 查詢被拒')
    expect(pill().tone).toBe('error')
    await act(async () => { renderer.unmount() })
  })

  it('does not flash a cleared balance on the first render after re-enabling the pill', async () => {
    const snapshot: UsageSnapshot = {
      status: 'ok', gateway: 'rc', group: 'rc-claude', scopeId: 'old', balance: 91, unit: 'USD',
      updatedAt: '2026-12-08T00:00:00Z', todayRequests: null, todayTokens: null,
    }
    let respond!: (value: UsageSnapshot) => void
    const pending = new Promise<UsageSnapshot>((resolve) => { respond = resolve })
    let initial = true
    const face = { getAllStates: async () => ({}), readUsage: async () => initial ? snapshot : pending }
    const api = createStarapiClientApi({ get: () => face })
    const store = {
      subscribe: () => () => {},
      getSnapshot: () => ({ current: { provider: 'rc-claude', model: 'claude-opus-5-5' } }),
    }
    let renderer!: TestRenderer.ReactTestRenderer
    const commits: string[] = []
    await act(async () => {
      renderer = TestRenderer.create(
        <React.Profiler id="relay" onRender={() => { commits.push(JSON.stringify(renderer.toJSON())) }}>
          <ThirdPartyUsagePill {...composerSlotProps} store={store} api={api} />
        </React.Profiler>,
      )
    })
    expect(commits.join('')).toContain('$91.00')
    await act(async () => { api.setPillConfig({ enabled: false, pollMinutes: 0 }) })
    initial = false
    api.invalidateRelayUsage?.()
    commits.length = 0
    await act(async () => { api.setPillConfig({ enabled: true, pollMinutes: 0 }) })
    expect(commits.join('')).toContain('讀取緊')
    expect(commits.join('')).not.toContain('$91.00')
    await act(async () => { respond({ ...snapshot, scopeId: 'new', balance: 5 }) })
    expect(JSON.stringify(renderer.toJSON())).toContain('$5.00')
    await act(async () => { renderer.unmount() })
  })

  it('v2.0.1: calls syncVisibility after a hiddenModels toggle and shows the per-group lastSync status', async () => {
    const claudeGroup: GroupStateView = {
      ...makeEmptyGroup('claude'),
      configured: true,
      keySet: true,
      routeReady: true,
      models: [
        {
          id: 'claude-opus-4-8',
          hideKey: modelHideKey('starapi-claude', 'claude-opus-4-8'),
          providerId: 'starapi-claude',
          group: 'claude',
          efforts: ['off', 'low', 'medium', 'high', 'xhigh', 'max'],
          maxTokens: 128_000,
          contextWindow: 1_000_000,
          hidden: false,
          verified: true,
        },
      ],
    }
    const { api } = createFakeClientApi({ claude: claudeGroup })

    let syncCalls = 0
    // The real host keeps lastSync in controller memory, so later getAllStates() calls return it too.
    // Mutating the shared group object mirrors that for the fake.
    api.syncVisibility = async () => {
      syncCalls += 1
      claudeGroup.lastSync = {
        at: Date.now(),
        trigger: 'rpc',
        outcome: 'failed',
        visible: 1,
        total: 1,
        error: 'llm-pi-ai accepted the starapi-claude edit but the route was not applied',
      }
      return api.getAllStates()
    }

    let currentHidden: string[] = []
    let revision = 1
    let mutations = 0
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
                value: { hiddenModels: currentHidden, usagePillEnabled: true, usagePollMinutes: 5 },
              },
            ],
          },
        }),
        mutate: async (_ns: string, ops: Array<{ op: 'set'; path: string[]; value: unknown }>) => {
          mutations += 1
          revision += 1
          const hiddenOp = ops.find((o) => o.path[0] === 'hiddenModels')
          if (hiddenOp && Array.isArray(hiddenOp.value)) currentHidden = hiddenOp.value as string[]
          return { ok: true, value: {} }
        },
      },
    }

    const settle = async () => {
      for (let i = 0; i < 6; i++) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10))
        })
      }
    }

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<ThirdPartySettingsCard {...settingsSlotProps} remote={remote} api={api} />)
    })
    await settle()

    const tabs = renderer.root.findAll((node) => node.type === 'button' && node.props.role === 'tab')
    await act(async () => {
      tabs[3]!.props.onClick()
    })
    expect(JSON.stringify(renderer.toJSON())).toContain('未同步')
    expect(syncCalls).toBe(0)

    const switches = renderer.root.findAll((node) => node.type === 'button' && node.props.role === 'switch')
    await act(async () => {
      switches[0]!.props.onClick()
    })
    await settle()

    expect(mutations).toBe(1)
    expect(currentHidden).toEqual(['starapi-claude/claude-opus-4-8'])
    expect(syncCalls).toBe(1)

    const text = JSON.stringify(renderer.toJSON())
    expect(text).toContain('同步失敗')
    expect(text).toContain('route was not applied')
    const problems = renderer.root.findAll((node) => node.props?.['data-sync-problem'] === 'true')
    expect(problems.length).toBeGreaterThanOrEqual(1)

    await act(async () => {
      renderer.unmount()
    })
  })

  it('v2.0.1: calls syncVisibility after saving changed relay roots in Connection & Advanced', async () => {
    const claudeGroup: GroupStateView = {
      ...makeEmptyGroup('claude'),
      configured: true,
      keySet: true,
      routeReady: true,
    }
    const { api } = createFakeClientApi({ claude: claudeGroup })

    let syncCalls = 0
    api.syncVisibility = async () => {
      syncCalls += 1
      return api.getAllStates()
    }

    let revision = 1
    const mutations: Array<Array<{ op: 'set'; path: string[]; value: unknown }>> = []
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
                value: { hiddenModels: [], usagePillEnabled: true, usagePollMinutes: 5 },
              },
            ],
          },
        }),
        mutate: async (_ns: string, ops: Array<{ op: 'set'; path: string[]; value: unknown }>) => {
          mutations.push(ops)
          revision += 1
          return { ok: true, value: {} }
        },
      },
    }

    const settle = async () => {
      for (let i = 0; i < 6; i++) {
        await act(async () => {
          await new Promise((resolve) => setTimeout(resolve, 10))
        })
      }
    }

    let renderer!: TestRenderer.ReactTestRenderer
    await act(async () => {
      renderer = TestRenderer.create(<ThirdPartySettingsCard {...settingsSlotProps} remote={remote} api={api} />)
    })
    await settle()

    const tabs = renderer.root.findAll((node) => node.type === 'button' && node.props.role === 'tab')
    await act(async () => {
      tabs[4]!.props.onClick()
    })

    const claudeRootInput = renderer.root.find((node) => node.type === 'input' && node.props.id === 'starapi-root-claude')
    await act(async () => {
      claudeRootInput.props.onChange({ target: { value: 'https://starapi-mirror.example' } })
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

    expect(mutations.length).toBe(1)
    expect(mutations[0]).toContainEqual({
      op: 'set',
      path: ['roots'],
      value: { claude: 'https://starapi-mirror.example', codex: '', 'rc-claude': '', 'rc-codex': '' },
    })
    // The route baseURL in llm-pi-ai must follow the new root without relying on loader/volatile-update.
    expect(syncCalls).toBe(1)

    await act(async () => {
      renderer.unmount()
    })
  })
})
