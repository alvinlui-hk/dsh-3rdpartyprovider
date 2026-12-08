/**
 * v2.0.1 regression tests for hiddenModels live-sync diagnostics.
 *
 * Field reports (Windows ROG, macOS, dev box, 2026-12-08): toggling a model in the Models tab
 * writes `starapi.hiddenModels` at once and the debounced sync starts (the catalog cache is
 * rewritten ~0.46 s later), yet the `llm-pi-ai` route never changes, and neither platform
 * exposes a host log. These tests pin:
 * - the real `loader/volatile-update` wiring (listener -> debounced sync -> llm-pi-ai write),
 *   including re-showing a previously hidden model;
 * - a per-group `lastSync` record on `getAllStates()` (trigger, outcome, counts, detail and a
 *   redacted error) so a field tester can read why a sync did nothing;
 * - post-write verification: an `edit()` that resolves without applying is a failure;
 * - exhausted writer-lock retries surface as a failure instead of vanishing;
 * - an explicit `syncVisibility()` path the Settings card calls after saving;
 * - RC Codex fake-off consistency between connect (`buildRcCodexEntry`) and repair detection.
 */
import { afterEach, describe, expect, it, vi } from 'vitest'
import { PiAiProviderBackend } from '../src/core/backend.js'
import type { HostContextLike } from '../src/core/backend.js'
import { CatalogStore } from '../src/core/catalog-store.js'
import { ThirdPartyController, VOLATILE_SYNC_DELAY_MS } from '../src/core/controller.js'
import {
  buildRcCodexEntry,
  claudeContextWindow,
  KNOWN_CLAUDE,
  rcCodexRepairReasons,
} from '../src/core/families.js'
import type { StoredModelLike, StoredProviderProfile } from '../src/core/families.js'
import { bindVolatileSync } from '../src/index.js'
import { liveHostConfig } from '../src/settings.js'
import type { GroupId } from '../src/shared/rpc-contract.js'

/** Shape 2.0.1 adds to every `GroupStateView` as `lastSync` (null until the first sync). */
interface SyncRecord {
  at: number
  trigger: 'startup' | 'volatile' | 'rpc'
  outcome: 'written' | 'removed' | 'unchanged' | 'failed' | 'skipped:repair' | 'skipped:running' | 'skipped:no-editor'
  visible?: number
  total?: number
  detail?: string
  error?: string
}

type Listener = (paths: string[][]) => void
type Providers = Record<string, StoredProviderProfile>

const LOCK_TIMEOUT = 'atomic-write: timed out waiting for the writer lock at C:\\p\\package.json.lock'
const OPUS_48 = 'starapi-claude/claude-opus-4-8'
const ALL_THREE = ['claude-opus-4-8', 'claude-opus-5-5', 'claude-sonnet-5-5']
const TWO_VISIBLE = ['claude-opus-5-5', 'claude-sonnet-5-5']

function claudeModel(id: string, off = false): StoredModelLike {
  return {
    id,
    name: id,
    input: ['text', 'image'],
    contextWindow: claudeContextWindow(id),
    maxTokens: 128_000,
    reasoningEfforts: {
      ...(off ? { off: null } : {}),
      low: 'low',
      medium: 'medium',
      high: 'high',
      xhigh: 'xhigh',
      max: 'max',
    },
  }
}

function claudeProfile(overrides: Partial<StoredProviderProfile> = {}): StoredProviderProfile {
  return {
    displayName: 'StarAPI Claude',
    apiKeyEnv: 'STARAPI_CLAUDE_API_KEY',
    api: 'anthropic-messages',
    baseURL: 'https://www.starapi.io',
    reasoning: 'high',
    models: [claudeModel('claude-opus-4-8', true), claudeModel('claude-opus-5-5'), claudeModel('claude-sonnet-5-5')],
    compat: { forceAdaptiveThinking: true, allowEmptySignature: true, supportsTemperature: false },
    ...overrides,
  }
}

interface HarnessOptions {
  hidden?: string[]
  /** Errors thrown by successive `configEditor.edit()` calls before they start succeeding. */
  editFailures?: string[]
  /** `resolve-without-applying`: `edit()` fulfils but the entry config never changes. */
  editMode?: 'apply' | 'resolve-without-applying'
  profile?: StoredProviderProfile
}

function harness(opts: HarnessOptions = {}) {
  let hidden = [...(opts.hidden ?? [])]
  const failures = [...(opts.editFailures ?? [])]
  const entry = {
    options: {
      id: 'llm-pi-ai',
      config: { providers: { 'starapi-claude': opts.profile ?? claudeProfile() } as Providers },
    },
  }
  let edits = 0
  const editor = {
    entries: () => [entry],
    edit: async (_target: unknown, change: (cur: Record<string, unknown>) => Record<string, unknown>) => {
      edits++
      const failure = failures.shift()
      if (failure !== undefined) throw new Error(failure)
      if (opts.editMode === 'resolve-without-applying') return
      entry.options.config = change(structuredClone(entry.options.config)) as typeof entry.options.config
    },
  }
  const listeners = new Map<string, Listener[]>()
  const logs: string[] = []
  const log = (...args: unknown[]) => {
    logs.push(args.map(String).join(' '))
  }
  const ctx = {
    get(name: string) {
      if (name === 'configEditor') return editor
      if (name === 'llm') {
        return {
          resolveModelInfo: async (provider: string, model: string) => {
            if (!entry.options.config.providers[provider]?.models?.some((m) => m.id === model)) {
              throw new Error('Model not found')
            }
            return { id: model }
          },
        }
      }
      return undefined
    },
    on(name: string, fn: Listener) {
      const list = listeners.get(name) ?? []
      list.push(fn)
      listeners.set(name, list)
      return () => {
        listeners.set(name, (listeners.get(name) ?? []).filter((l) => l !== fn))
      }
    },
    effect: () => {},
    logger: { info: log, warn: log, debug: log },
    credentials: {
      describe: async () => ({ configured: true, writable: true }),
      resolve: async () => ({ value: 'sk-test-00000000' }),
      set: async () => {},
      unset: async () => {},
    },
  } as unknown as HostContextLike

  // Same live-read contract as Cordis `Volatile<T>`: `liveHostConfig` calls `.get()` on each read.
  const config = liveHostConfig({ hiddenModels: { get: () => hidden } as never })
  const controller = new ThirdPartyController({
    ctx,
    backend: new PiAiProviderBackend(ctx),
    catalog: new CatalogStore(null),
    config,
  })

  return {
    ctx,
    controller,
    logs,
    edits: () => edits,
    setHidden(next: string[]) {
      hidden = [...next]
    },
    emitVolatile(paths: string[][]) {
      for (const fn of listeners.get('loader/volatile-update') ?? []) fn(paths)
    },
    routeIds: () => entry.options.config.providers['starapi-claude']?.models?.map((m) => m.id) ?? null,
    async lastSync(group: GroupId = 'claude'): Promise<SyncRecord | null | undefined> {
      const states = await controller.getAllStates()
      return (states.groups[group] as unknown as { lastSync?: SyncRecord | null }).lastSync
    },
  }
}

afterEach(() => {
  vi.useRealTimers()
  vi.restoreAllMocks()
})

describe('loader/volatile-update wiring', () => {
  it('re-shows a previously hidden model in llm-pi-ai after a real hiddenModels volatile update', async () => {
    const h = harness({ hidden: [OPUS_48] })
    await h.controller.syncVolatileConfig('startup')
    expect(h.routeIds()).toEqual(TWO_VISIBLE)

    bindVolatileSync(h.ctx, h.controller)
    h.setHidden([])
    h.emitVolatile([['hiddenModels']])

    await vi.waitFor(() => expect(h.routeIds()).toEqual(ALL_THREE), { timeout: VOLATILE_SYNC_DELAY_MS + 2_000 })
    const record = await h.lastSync()
    expect(record).toMatchObject({ trigger: 'volatile', outcome: 'written', visible: 3, total: 3 })
  })

  it('ignores volatile updates that touch no visibility-related path', async () => {
    const h = harness({ hidden: [OPUS_48] })
    bindVolatileSync(h.ctx, h.controller)
    h.emitVolatile([['usagePollMinutes']])
    await new Promise((resolve) => setTimeout(resolve, VOLATILE_SYNC_DELAY_MS + 200))
    expect(h.edits()).toBe(0)
    expect(h.routeIds()).toEqual(ALL_THREE)
  })
})

describe('lastSync diagnostics', () => {
  it('records written, then unchanged, with visible/total counts', async () => {
    const h = harness({ hidden: [OPUS_48] })
    await h.controller.syncVolatileConfig('startup')
    expect(await h.lastSync()).toMatchObject({ trigger: 'startup', outcome: 'written', visible: 2, total: 3 })

    await h.controller.syncVolatileConfig('volatile')
    const record = await h.lastSync()
    expect(record).toMatchObject({ trigger: 'volatile', outcome: 'unchanged', visible: 2, total: 3 })
    expect(typeof record?.at).toBe('number')
  })

  it('records a non-retryable edit failure with its message instead of only logging it', async () => {
    const h = harness({ hidden: [OPUS_48], editFailures: ['Profile patch must be a YAML sequence'] })
    await h.controller.syncVolatileConfig('volatile')
    const record = await h.lastSync()
    expect(record?.outcome).toBe('failed')
    expect(record?.error).toContain('YAML sequence')
    expect(h.edits()).toBe(1)
    expect(h.routeIds()).toEqual(ALL_THREE)
  })

  it('treats an edit() that resolves without applying the route as a failure', async () => {
    const h = harness({ hidden: [OPUS_48], editMode: 'resolve-without-applying' })
    await h.controller.syncVolatileConfig('volatile')
    const record = await h.lastSync()
    expect(record?.outcome).toBe('failed')
    expect(record?.error).toMatch(/not applied/i)
    expect(h.routeIds()).toEqual(ALL_THREE)
  })

  it('records exhausted writer-lock retries as a failure', async () => {
    vi.useFakeTimers()
    const h = harness({ hidden: [OPUS_48], editFailures: Array.from({ length: 6 }, () => LOCK_TIMEOUT) })
    const run = h.controller.syncVolatileConfig('volatile')
    await vi.advanceTimersByTimeAsync(6_000)
    await run
    const record = await h.lastSync()
    expect(h.edits()).toBe(6)
    expect(record?.outcome).toBe('failed')
    expect(record?.error).toMatch(/writer lock/i)
  })

  it('redacts key material from the recorded error', async () => {
    const h = harness({ hidden: [OPUS_48], editFailures: ['relay refused sk-abcdef1234567890XYZ'] })
    await h.controller.syncVolatileConfig('volatile')
    const record = await h.lastSync()
    expect(record?.outcome).toBe('failed')
    expect(record?.error ?? '').not.toContain('abcdef1234567890')
  })

  it('records skipped:repair with the repair reasons instead of skipping silently', async () => {
    const h = harness({ hidden: [OPUS_48], profile: claudeProfile({ api: 'openai-responses' }) })
    await h.controller.syncVolatileConfig('volatile')
    const record = await h.lastSync()
    expect(record?.outcome).toBe('skipped:repair')
    expect(record?.detail).toContain('protocol')
    expect(h.edits()).toBe(0)
  })
})

describe('syncVisibility()', () => {
  it('runs the sync immediately and returns states carrying the rpc lastSync', async () => {
    const h = harness({ hidden: [] })
    h.setHidden([OPUS_48])
    const states = await h.controller.syncVisibility()
    expect(h.routeIds()).toEqual(TWO_VISIBLE)
    const record = (states.groups.claude as unknown as { lastSync?: SyncRecord }).lastSync
    expect(record).toMatchObject({ trigger: 'rpc', outcome: 'written', visible: 2, total: 3 })
  })
})

describe('reference tables agree with connect output', () => {
  type Probe = Parameters<typeof buildRcCodexEntry>[0]
  const probe = (id: string, off: boolean): Probe =>
    ({ id, state: 'ok', off, xhigh: true, max: true, cap: 128_000 }) as unknown as Probe
  const efforts = (entry: unknown) =>
    ((entry as { reasoningEfforts?: Record<string, string | null> }).reasoningEfforts ?? {})

  it('RC Codex connect never offers off on a fake-off model, so its own profile needs no repair', () => {
    for (const id of ['gpt-6-sol', 'gpt-6.2-sol', 'gpt-6.2-astra']) {
      const entry = buildRcCodexEntry(probe(id, true))
      expect(Object.hasOwn(efforts(entry), 'off'), id).toBe(false)
      const profile = { api: 'openai-responses', models: [entry] } as unknown as StoredProviderProfile
      expect(rcCodexRepairReasons(profile), id).toEqual([])
    }
  })

  it('RC Codex keeps a real off switch where the table allows it', () => {
    const entry = buildRcCodexEntry(probe('gpt-5.6-sol', true))
    expect(efforts(entry).off).toBe('none')
  })

  it('KNOWN_CLAUDE matches v1.3.3 for claude-sonnet-5 (off is still decided by the live probe)', () => {
    expect(KNOWN_CLAUDE['claude-sonnet-5']?.off).toBe(true)
  })
})
