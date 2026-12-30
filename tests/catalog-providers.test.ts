/**
 * v2.3.0 — built-in catalog providers (`qwen-token-plan`, `zai`, `minimax`).
 *
 * The point of these tests is the safety contract: a live scan may only APPEND missing IDs.
 * Anything the user tuned by hand (reasoningEfforts, compat, contextWindow, maxTokens,
 * modelOverrides, apiKeyEnv) must survive byte-for-byte.
 *
 * Endpoint shapes below are the real ones observed against the vendors on 2026-12-09.
 */
import { describe, expect, it } from 'vitest'
import {
  catalogAuthHeaders,
  catalogModelsUrl,
  parseCatalogModelIds,
  planCatalogModels,
  planSpecFill,
  scanCatalogModels,
  unsupportedConfiguredIds,
} from '../src/core/catalog-providers.js'
import { buildProviderProfile, FAMILIES, PLAN_SUPPORTED_MODELS, rootFor } from '../src/core/families.js'
import { ladderFromValues, ModelsDevSource, parseModelsDev, SPEC_EXCEPTIONS, specFromModelsDev } from '../src/core/model-specs.js'
import type { ModelSpec, ModelSpecSource, SpecGroupId } from '../src/core/model-specs.js'
import { MODELS_DEV_SNAPSHOT } from '../src/core/models-dev-snapshot.js'
import type { StoredProviderProfile } from '../src/core/families.js'
import { createController } from '../src/index.js'
import type { HostContextLike } from '../src/core/backend.js'
import { GROUP_META } from '../src/shared/rpc-contract.js'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** The production source in its offline mode: bundled snapshot only, no network, no disk. */
function snapshotSource(): ModelSpecSource {
  return new ModelsDevSource({ cachePath: null, offline: true, snapshot: MODELS_DEV_SNAPSHOT })
}

/** Real Qwen list (24 entries) — chat models plus image/video/audio/router noise. */
const QWEN_LIVE = {
  data: [
    'qwen3.7-max', 'qwen3.7-plus', 'qwen3.6-flash', 'glm-5.2', 'deepseek-v4-pro',
    'wan2.7-image', 'wan2.7-image-pro', 'qwen-audio-3.0-tts-plus', 'deepseek-v4-flash-0731',
    'qwen3.8-max', 'qwen-audio-3.0-realtime-plus', 'deepseek-v4-pro-0813', 'qwen3.8-flash',
    'deepseek-v4.1-flash', 'glm-5.3', 'auto', 'wan3.0-video', 'deepseek-v4.1-flash-1017',
    'qwen-image-3.0-pro', 'qwen-audio-3.0-asr-flash', 'qwen4-max', 'decision-model',
    'glm-5.4', 'happywan',
  ].map((id) => ({ id })),
}
const ZAI_LIVE = {
  data: ['glm-4.5', 'glm-4.5-air', 'glm-4.6', 'glm-4.7', 'glm-5', 'glm-5-turbo', 'glm-5.1',
    'glm-5.2', 'glm-5.3', 'glm-5.3-flash', 'glm-5.3-flashx', 'glm-5.3-flashx-legal', 'glm-5.4'].map((id) => ({ id })),
}
const MINIMAX_LIVE = {
  data: ['MiniMax-M4', 'MiniMax-M3.1-Flash', 'MiniMax-M3', 'MiniMax-M2.7', 'MiniMax-M2.7-highspeed',
    'MiniMax-M2.5', 'MiniMax-M2.5-highspeed', 'MiniMax-M2.1', 'MiniMax-M2.1-highspeed', 'MiniMax-M2'].map((id) => ({ id })),
}

/** The user's real, hand-tuned qwen4-max entry. */
const TUNED_QWEN4: StoredProviderProfile['models'] = [
  {
    id: 'qwen4-max',
    name: 'Qwen4-Max',
    contextWindow: 1_000_000,
    maxTokens: 131_072,
    input: ['text', 'image'],
    reasoningEfforts: { minimal: 'low', low: 'low', medium: 'high', high: 'high', xhigh: 'xhigh', max: 'xhigh' },
    compat: {
      supportsStrictMode: true,
      thinkingFormat: 'qwen',
      supportsDeveloperRole: false,
      supportsStore: false,
      supportsReasoningEffort: true,
    },
  },
]

describe('catalog endpoint wiring', () => {
  it('builds the correct live list URL and auth headers per provider', () => {
    const qwen = FAMILIES['qwen-plan']
    const zai = FAMILIES.zai
    const mm = FAMILIES.minimax

    expect(catalogModelsUrl(qwen, qwen.defaultRoot)).toBe(
      'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1/models',
    )
    expect(catalogModelsUrl(zai, zai.defaultRoot)).toBe('https://api.z.ai/api/coding/paas/v4/models')
    // MiniMax's built-in route is the Anthropic surface.
    expect(catalogModelsUrl(mm, mm.defaultRoot)).toBe('https://api.minimax.io/anthropic/v1/models')

    expect(catalogAuthHeaders(qwen, 'K').authorization).toBe('Bearer K')
    expect(catalogAuthHeaders(zai, 'K').authorization).toBe('Bearer K')
    const mmHeaders = catalogAuthHeaders(mm, 'K')
    expect(mmHeaders['x-api-key']).toBe('K')
    expect(mmHeaders['anthropic-version']).toBe('2023-06-01')
    expect(mmHeaders.authorization).toBeUndefined()
  })

  it('keeps the /v1 path of built-in endpoints (relay normalization would 404 Qwen)', () => {
    // Regression: rootFor() used normalizeBaseURL(), which strips a trailing /v1.
    expect(rootFor(FAMILIES['qwen-plan'])).toBe(
      'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
    )
    expect(catalogModelsUrl(FAMILIES['qwen-plan'], rootFor(FAMILIES['qwen-plan']))).toMatch(/\/compatible-mode\/v1\/models$/)
    expect(rootFor(FAMILIES.zai)).toBe('https://api.z.ai/api/coding/paas/v4')
    expect(rootFor(FAMILIES.minimax)).toBe('https://api.minimax.io/anthropic')
    // A trailing slash is still trimmed, and an explicit override is honoured verbatim.
    expect(rootFor(FAMILIES['qwen-plan'], { roots: { 'qwen-plan': 'https://mirror.example/compatible-mode/v1/' } }))
      .toBe('https://mirror.example/compatible-mode/v1')
  })

  it('parses openai data[], models[] and bare-array shapes', () => {
    expect(parseCatalogModelIds({ data: [{ id: 'a' }, { id: 'b' }] })).toEqual(['a', 'b'])
    expect(parseCatalogModelIds({ models: [{ model_id: 'c' }] })).toEqual(['c'])
    expect(parseCatalogModelIds(['d', 'd', ' e '])).toEqual(['d', 'e'])
    expect(parseCatalogModelIds(null)).toEqual([])
    expect(parseCatalogModelIds({ nope: 1 })).toEqual([])
    expect(parseCatalogModelIds({ data: [{ id: 42 }, { id: {} }, { model_id: false }, { id: 'not an id' }, { id: 'valid/id' }] })).toEqual(['valid/id'])
  })
})

describe('live scan filters non-chat models', () => {
  it('surfaces qwen4-max and drops image/video/audio/router entries', async () => {
    const fetchImpl = (async () => jsonResponse(QWEN_LIVE)) as unknown as typeof fetch
    const { ids, skipped } = await scanCatalogModels(FAMILIES['qwen-plan'], FAMILIES['qwen-plan'].defaultRoot, 'K', fetchImpl)
    expect(ids).toContain('qwen4-max')
    expect(ids).toContain('glm-5.4')
    expect(ids).toContain('deepseek-v4.1-flash-1017')
    for (const noise of ['wan2.7-image', 'wan3.0-video', 'qwen-audio-3.0-tts-plus', 'qwen-image-3.0-pro', 'auto', 'decision-model', 'happywan']) {
      expect(ids).not.toContain(noise)
      expect(skipped).toContain(noise)
    }
  })

  it('surfaces MiniMax-M4 and glm-5.4, and skips the families retired on 2026-11-18', async () => {
    const mm = await scanCatalogModels(FAMILIES.minimax, FAMILIES.minimax.defaultRoot, 'K',
      (async () => jsonResponse(MINIMAX_LIVE)) as unknown as typeof fetch)
    // M Plan includes only M4 and M3.1 Flash on every tier; M3 is a public-catalogue model.
    expect(mm.ids).toEqual(['MiniMax-M4', 'MiniMax-M3.1-Flash'])
    // The endpoint still advertises these, but the official model list marks them retired.
    for (const retired of ['MiniMax-M2.7', 'MiniMax-M2.7-highspeed', 'MiniMax-M2.5', 'MiniMax-M2.1', 'MiniMax-M2']) {
      expect(mm.ids).not.toContain(retired)
      expect(mm.skipped).toContain(retired)
    }
    expect(mm.skipped).toContain('MiniMax-M3')

    const zai = await scanCatalogModels(FAMILIES.zai, FAMILIES.zai.defaultRoot, 'K',
      (async () => jsonResponse(ZAI_LIVE)) as unknown as typeof fetch)
    // The GLM Coding Plan includes exactly these three, although the endpoint lists 13.
    expect(zai.ids).toEqual(['glm-5.3', 'glm-5.3-flash', 'glm-5.4'])
    expect(zai.skipped).toContain('glm-4.5')
    expect(zai.skipped).toContain('glm-5.2')
  })

  it('trusts dynamic Qwen plan IDs only from known dedicated HTTPS list URLs', async () => {
    const qwen = FAMILIES['qwen-plan']
    const fetchImpl = (async (_url, request) => {
      expect(request?.redirect).toBe('manual')
      return jsonResponse({ data: [{ id: 'qwen4-max' }, { id: 'qwen-new-day-zero' }] })
    }) as typeof fetch
    for (const root of [qwen.defaultRoot, 'https://token-plan.maas.qianwenaiapi.com/compatible-mode/v1', 'https://token-plan.dashscope.aliyuncs.com/v1']) {
      expect((await scanCatalogModels(qwen, root, 'K', fetchImpl)).ids).toEqual(['qwen4-max', 'qwen-new-day-zero'])
    }
    for (const root of ['https://token-plan.unrelated.example/compatible-mode/v1', qwen.defaultRoot.replace('/compatible-mode', '/proxy'), qwen.defaultRoot.replace('https:', 'http:')]) {
      expect(await scanCatalogModels(qwen, root, 'K', fetchImpl)).toEqual({ ids: ['qwen4-max'], skipped: ['qwen-new-day-zero'] })
    }
  })

  it('maps 401/403 to KEY_INVALID and other failures to UPSTREAM', async () => {
    const f = FAMILIES.zai
    await expect(scanCatalogModels(f, f.defaultRoot, 'K', (async () => jsonResponse({}, 401)) as unknown as typeof fetch))
      .rejects.toThrow(/KEY_INVALID/)
    await expect(scanCatalogModels(f, f.defaultRoot, 'K', (async () => jsonResponse({}, 500)) as unknown as typeof fetch))
      .rejects.toThrow(/UPSTREAM/)
  })
})

describe('model-spec source (models.dev + measured exceptions)', () => {
  const ALL_LEVELS = new Set<string>(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
  const source = snapshotSource()

  it('describes every chat model each plan includes', async () => {
    for (const group of ['qwen-plan', 'zai', 'minimax'] as SpecGroupId[]) {
      for (const id of PLAN_SUPPORTED_MODELS[group]!) {
        expect(await source.spec(group, id), '${group}/${id}').toBeDefined()
      }
    }
  })

  it('only ever emits DSH effort keys, in DSH order', async () => {
    for (const group of ['qwen-plan', 'zai', 'minimax'] as SpecGroupId[]) {
      for (const id of PLAN_SUPPORTED_MODELS[group]!) {
        // models.dev has no ladder for some rows (qwen3.7-*); that is a missing value, not a bad key.
        const ladder = (await source.spec(group, id))!.reasoningEfforts ?? {}
        const keys = Object.keys(ladder)
        for (const k of keys) expect(ALL_LEVELS.has(k), '${group}/${id} -> ${k}').toBe(true)
        expect(keys).toEqual([...ALL_LEVELS].filter((l) => keys.includes(l)))
      }
    }
  })

  it('maps a vendor "none" onto the DSH off level but keeps the vendor spelling on the wire', () => {
    expect(ladderFromValues(['none', 'low', 'high'])).toEqual({ off: 'none', low: 'low', high: 'high' })
    expect(ladderFromValues(['off', 'low'])).toEqual({ off: 'off', low: 'low' })
  })

  it('drops values DSH has no level for (ultra) and non-strings', () => {
    expect(ladderFromValues(['low', 'ultra', 42, null])).toEqual({ low: 'low' })
    expect(ladderFromValues(['ultra'])).toBeUndefined()
  })

  it('ignores a reasoning_options blob on a non-reasoning row', () => {
    const row = { limit: { context: 1 }, reasoning: false, reasoning_options: [{ type: 'effort', values: ['low'] }] }
    expect(specFromModelsDev(row)!.reasoningEfforts).toBeUndefined()
  })

  it('ignores budget, format and untyped descriptors rather than interpreting them as efforts', () => {
    const noise = [{ type: 'budget', values: ['low'] }, { type: 'format', values: ['max'] }, { values: ['high'] }]
    const model = { reasoning: true, limit: { context: 100 } }
    expect(specFromModelsDev({ ...model, reasoning_options: noise })?.reasoningEfforts).toBeUndefined()
    expect(specFromModelsDev({ ...model, reasoning_options: [
      ...noise, { type: 'effort', values: ['none'] }, { type: 'effort', values: ['low', 'high'] },
    ] })?.reasoningEfforts).toEqual({ low: 'low', high: 'high' })
  })

  it('returns undefined for a row with nothing usable, so the entry stays bare', () => {
    expect(specFromModelsDev({})).toBeUndefined()
    expect(specFromModelsDev(null)).toBeUndefined()
    expect(specFromModelsDev({ limit: { context: 0, output: -1 }, modalities: { input: ['video'] } })).toBeUndefined()
  })

  it('keeps only text/image modalities from a longer vendor list', () => {
    expect(specFromModelsDev({ modalities: { input: ['text', 'image', 'video', 'pdf'] } })!.input).toEqual(['text', 'image'])
  })

  it('reads the models.dev document shape and tolerates a missing provider', () => {
    const doc = { 'zai-coding-plan': { models: { 'glm-5.3': { name: 'GLM-5.3', limit: { context: 1000000, output: 131072 } } } } }
    expect([...parseModelsDev(doc, 'zai-coding-plan').keys()]).toEqual(['glm-5.3'])
    expect(parseModelsDev(doc, 'nope').size).toBe(0)
    expect(parseModelsDev(null, 'zai-coding-plan').size).toBe(0)
  })

  it('adds the measured exceptions on top of models.dev without discarding its other fields', async () => {
    // models.dev lists Z.ai glm-5.4 as low/high/max; the probe showed xhigh is a distinct step.
    const s = (await source.spec('zai', 'glm-5.4'))!
    expect(s.reasoningEfforts).toEqual({ low: 'low', high: 'high', xhigh: 'xhigh', max: 'max' })
    expect(s.contextWindow).toBe(1_000_000)
    expect(s.input).toEqual(['text', 'image'])
    // MiniMax: models.dev starts at low; the probe showed minimal really thinks.
    expect(Object.keys((await source.spec('minimax', 'MiniMax-M4'))!.reasoningEfforts!)).toEqual(
      ['minimal', 'low', 'medium', 'high', 'xhigh', 'max'],
    )
    // Exceptions are field-level: they replace reasoningEfforts, never the caps.
    expect(SPEC_EXCEPTIONS.zai!['glm-5.4']!.contextWindow).toBeUndefined()
  })

  it('Qwen-plan ladders follow models.dev (only levels that behave differently), not the accepted set', async () => {
    const q = async (id: string) => Object.keys((await source.spec('qwen-plan', id))!.reasoningEfforts!)
    expect(await q('qwen3.8-max')).toEqual(['low', 'medium', 'xhigh'])
    expect(await q('qwen4-max')).toEqual(['off', 'low', 'high', 'xhigh'])
    expect(await q('glm-5.4')).toEqual(['low', 'high', 'max'])
    // deepseek-v4-pro rejects "none" on the live plan and models.dev agrees.
    expect(await q('deepseek-v4-pro')).not.toContain('off')
  })

  it('carries the per-model output caps that differ between otherwise identical rows', async () => {
    const out = async (id: string) => (await source.spec('qwen-plan', id))!.maxTokens
    expect(await out('qwen3.6-flash')).toBe(65_536)
    expect(await out('qwen3.7-plus')).toBe(65_536)
    expect(await out('qwen3.8-max')).toBe(131_072)
    expect(await out('deepseek-v4.1-flash')).toBe(384_000)
    expect((await source.spec('minimax', 'MiniMax-M3.1-Flash'))!.maxTokens).toBe(524_288)
  })

  it('reports an unknown model as unknown instead of guessing', async () => {
    expect(await source.spec('qwen-plan', 'qwen9-future')).toBeUndefined()
    expect(await source.spec('zai', 'glm-4.7')).toBeUndefined() // real model, but not on this plan's list
  })
})

describe('append-only merge protects hand-tuned settings', () => {
  const source = snapshotSource()

  it('keeps the tuned qwen4-max object identical and appends the missing IDs with their specs', async () => {
    const profile: StoredProviderProfile = { apiKeyEnv: 'QWEN_TOKEN_PLAN_API_KEY', models: TUNED_QWEN4 }
    const before = JSON.stringify(profile.models)
    const plan = await planCatalogModels(FAMILIES['qwen-plan'], profile, ['qwen4-max', 'qwen3.8-max', 'glm-5.4'], source)

    expect(plan.added).toEqual(['qwen3.8-max', 'glm-5.4'])
    // Existing entry is carried through by reference — untouched.
    expect(plan.value[0]).toBe(TUNED_QWEN4![0])
    expect(JSON.stringify(plan.value.slice(0, 1))).toBe(before)
    expect(plan.value[1]).toMatchObject({ id: 'qwen3.8-max', contextWindow: 1_000_000, maxTokens: 131_072 })
    expect(plan.value[2]).toMatchObject({ id: 'glm-5.4', input: ['text', 'image'] })
  })

  it('is a no-op when everything is already configured', async () => {
    const plan = await planCatalogModels(FAMILIES['qwen-plan'], { models: TUNED_QWEN4 }, ['qwen4-max'], source)
    expect(plan.added).toEqual([])
    expect(plan.value).toEqual(TUNED_QWEN4)
  })

  it('refuses to touch a route with modelOverrides or a non-array models value', async () => {
    const p1 = await planCatalogModels(FAMILIES['qwen-plan'], { models: TUNED_QWEN4, modelOverrides: { 'qwen4-max': {} } }, ['glm-5.4'], source)
    const p2 = await planCatalogModels(FAMILIES['qwen-plan'], { models: 'bogus' as never }, ['glm-5.4'], source)
    expect(p1.refusal).toBe('model-overrides')
    expect(p2.refusal).toBe('models-not-array')
  })

  it('appends a fully described row when the source knows the model', async () => {
    const plan = await planCatalogModels(FAMILIES.minimax, { apiKeyEnv: 'MINIMAX_API_KEY' }, ['MiniMax-M4'], source)
    expect(plan.value[0]).toEqual({
      id: 'MiniMax-M4',
      name: 'MiniMax-M4',
      contextWindow: 1_000_000,
      maxTokens: 262_144,
      input: ['text', 'image'],
      reasoningEfforts: { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    })
  })

  it('takes the id from the row, never from the source', async () => {
    const evil: ModelSpecSource = {
      knownIds: async () => ['x'],
      spec: async () => ({ name: 'n', contextWindow: 1, maxTokens: 2, input: ['text'] }),
    }
    const plan = await planCatalogModels(FAMILIES.zai, { apiKeyEnv: 'ZAI_API_KEY' }, ['glm-5.3'], evil)
    expect(plan.value[0]!.id).toBe('glm-5.3')
  })

  it('leaves a model the source does not know as a bare {id} (never guessed)', async () => {
    const plan = await planCatalogModels(FAMILIES['qwen-plan'], { apiKeyEnv: 'QWEN_TOKEN_PLAN_API_KEY' }, ['qwen9-future'], source)
    expect(plan.value).toEqual([{ id: 'qwen9-future' }])
  })
})

/** A source that only knows a fixed table; used to make assertions independent of models.dev. */
function fakeSource(table: Partial<Record<SpecGroupId, Record<string, ModelSpec>>>): ModelSpecSource {
  return {
    knownIds: async (g) => Object.keys(table[g] ?? {}),
    spec: async (g, id) => table[g]?.[id],
  }
}

describe('buildProviderProfile for catalog-key touches only models', () => {
  it('preserves apiKeyEnv, api, baseURL, reasoning, compat, headers and modelOverrides verbatim', () => {
    const existing: StoredProviderProfile = {
      apiKeyEnv: 'QWEN_TOKEN_PLAN_API_KEY',
      api: 'openai-completions',
      baseURL: 'https://custom.example/v1',
      reasoning: 'medium',
      compat: { thinkingFormat: 'qwen', supportsStore: false },
      headers: { 'X-Keep': 'yes' },
      modelOverrides: { 'qwen4-max': { maxTokens: 1 } },
      models: TUNED_QWEN4,
    }
    const built = buildProviderProfile(FAMILIES['qwen-plan'], existing, 'ignored', [{ id: 'glm-5.4' }])
    expect(built.apiKeyEnv).toBe('QWEN_TOKEN_PLAN_API_KEY')
    expect(built.api).toBe('openai-completions')
    expect(built.baseURL).toBe('https://custom.example/v1')
    expect(built.reasoning).toBe('medium')
    expect(built.compat).toEqual(existing.compat)
    expect(built.headers).toEqual(existing.headers)
    expect(built.modelOverrides).toEqual(existing.modelOverrides)
    expect(built.models).toEqual([{ id: 'glm-5.4' }])
    // Nothing else was injected.
    expect(Object.keys(built).sort()).toEqual([...Object.keys(existing)].sort())
  })

  it('never writes api/baseURL for a catalog provider that had none', () => {
    const built = buildProviderProfile(FAMILIES.zai, { apiKeyEnv: 'ZAI_API_KEY' }, 'ignored', [{ id: 'glm-5.4' }])
    expect(built.api).toBeUndefined()
    expect(built.baseURL).toBeUndefined()
    expect(built.apiKeyEnv).toBe('ZAI_API_KEY')
  })
})

function harness(
  initial: Record<string, StoredProviderProfile>,
  live: unknown,
  keys: Record<string, string> = {},
  specsOverride?: ModelSpecSource,
) {
  // The route is keyed by provider id (`qwen-token-plan`), which differs from the group id (`qwen-plan`).
  const routed: Record<string, StoredProviderProfile> = {}
  for (const [groupId, profile] of Object.entries(initial)) {
    routed[(FAMILIES as Record<string, { providerId: string }>)[groupId]?.providerId ?? groupId] = profile
  }
  let entry = { options: { id: 'llm-pi-ai', config: { providers: structuredClone(routed) } } }
  const writes: string[] = []
  const ctx = {
    logger: { info: () => {}, warn: () => {} },
    credentials: {
      describe: async (ref: string) => ({ configured: Object.hasOwn(keys, ref) }),
      resolve: async (ref: string) => (keys[ref] ? { value: keys[ref] } : undefined),
      set: async () => {},
      unset: async () => {},
    },
    get(name: string) {
      if (name !== 'configEditor') return undefined
      return {
        entries: () => [entry],
        edit: async (_t: unknown, change: (cur: Record<string, unknown>) => Record<string, unknown>) => {
          writes.push('edit')
          entry = { options: { id: 'llm-pi-ai', config: change(structuredClone(entry.options.config)) as typeof entry.options.config } }
        },
      }
    },
  } as unknown as HostContextLike
  const fetchImpl = (async () => jsonResponse(live)) as unknown as typeof fetch
  // Every test uses the same spec source as production (bundled snapshot, no network, no disk).
  const controller = createController(ctx, {}, { cacheDir: null, fetchImpl, specs: specsOverride ?? snapshotSource() })
  return { controller, writes, providers: () => entry.options.config.providers }
}

async function settle(controller: ReturnType<typeof createController>, group: Parameters<typeof controller.getGroupState>[0]) {
  for (let i = 0; i < 200; i++) {
    const s = await controller.getGroupState(group)
    if (!s.job.running) return s
    await new Promise((r) => setTimeout(r, 5))
  }
  throw new Error('job did not settle')
}

describe('plan allowlist and explicit pruning', () => {
  it('keeps every Qwen Token Plan model the plan documents, and drops nothing extra', async () => {
    const { ids } = await scanCatalogModels(FAMILIES['qwen-plan'], FAMILIES['qwen-plan'].defaultRoot, 'K',
      (async () => jsonResponse(QWEN_LIVE)) as unknown as typeof fetch)
    expect([...ids].sort()).toEqual([
      'deepseek-v4-flash-0731', 'deepseek-v4-pro', 'deepseek-v4-pro-0813',
      'deepseek-v4.1-flash', 'deepseek-v4.1-flash-1017',
      'glm-5.2', 'glm-5.3', 'glm-5.4',
      'qwen3.6-flash', 'qwen3.7-max', 'qwen3.7-plus', 'qwen3.8-flash', 'qwen3.8-max', 'qwen4-max',
    ])
  })

  it('lists configured models the plan does not include, without touching anything', () => {
    const profile: StoredProviderProfile = {
      apiKeyEnv: 'MINIMAX_API_KEY',
      models: [
        { id: 'MiniMax-M3', name: 'MiniMax-M3', contextWindow: 1_000_000, maxTokens: 512_000 },
        { id: 'MiniMax-M4' },
        { id: 'MiniMax-M2.7', name: 'MiniMax-M2.7' },
      ],
    }
    expect(unsupportedConfiguredIds(FAMILIES.minimax, profile)).toEqual(['MiniMax-M3', 'MiniMax-M2.7'])
    // Pure inspection: the profile object is untouched.
    expect(profile.models).toHaveLength(3)
  })

  it('prunes only the exact IDs requested and preserves every other byte', async () => {
    const tuned = { id: 'MiniMax-M4', name: 'M4 tuned', contextWindow: 1_000_000, maxTokens: 999 }
    const h = harness({
      minimax: {
        apiKeyEnv: 'MINIMAX_API_KEY',
        compat: { keepMe: true },
        models: [tuned, { id: 'MiniMax-M3', name: 'MiniMax-M3' }, { id: 'MiniMax-M2.7' }],
      },
    }, MINIMAX_LIVE, { MINIMAX_API_KEY: 'K' })

    // Ask to prune M3 only; M2.7 is unsupported too but was not requested, so it must survive.
    await h.controller.pruneCatalogModels('minimax', ['MiniMax-M3'])
    const after = h.providers().minimax!
    expect(after.models!.map((m) => m.id)).toEqual(['MiniMax-M4', 'MiniMax-M2.7'])
    expect(after.models![0]).toEqual(tuned)
    expect(after.apiKeyEnv).toBe('MINIMAX_API_KEY')
    expect(after.compat).toEqual({ keepMe: true })
    await h.controller.disposeAsync()
  })

  it('forgets pruned models in the catalog so hydrateFromProfile cannot resurrect them', async () => {
    // Regression: the route was pruned but the catalog kept the rows (hydrate deliberately retains
    // hidden models), so the card kept offering to prune the same 8 models forever.
    const h = harness({
      minimax: {
        apiKeyEnv: 'MINIMAX_API_KEY',
        models: [{ id: 'MiniMax-M4' }, { id: 'MiniMax-M3' }, { id: 'MiniMax-M2.7' }],
      },
    }, MINIMAX_LIVE, { MINIMAX_API_KEY: 'K' })

    // Prime the catalog the same way a scan would.
    await h.controller.startConnect('minimax')
    await settle(h.controller, 'minimax')
    expect((await h.controller.getGroupState('minimax')).models.map((m) => m.id)).toContain('MiniMax-M3')

    await h.controller.pruneCatalogModels('minimax', ['MiniMax-M3', 'MiniMax-M2.7'])
    const after = await h.controller.getGroupState('minimax')
    expect(after.models.map((m) => m.id)).toEqual(['MiniMax-M4', 'MiniMax-M3.1-Flash'])
    // And it stays gone on a later read (hydrate runs again).
    expect((await h.controller.getGroupState('minimax')).models.map((m) => m.id)).toEqual(['MiniMax-M4', 'MiniMax-M3.1-Flash'])
    await h.controller.disposeAsync()
  })

  it('clears stale catalog rows even when the route was already pruned', async () => {
    // Regression: after an earlier prune the route held only supported models, so an allow-list
    // built from the profile alone was empty and prune returned early — the stale catalog rows
    // (and the "remove 8 off-plan models" button) could never be cleared.
    const h = harness({
      minimax: { apiKeyEnv: 'MINIMAX_API_KEY', models: [{ id: 'MiniMax-M4' }, { id: 'MiniMax-M3.1-Flash' }] },
    }, MINIMAX_LIVE, { MINIMAX_API_KEY: 'K' })

    // Seed the catalog with off-plan rows the route no longer has.
    const store = (h.controller as unknown as { _catalog: { setConnected: (g: string, m: unknown[], r: unknown) => void } })._catalog
    store.setConnected('minimax', [
      { id: 'MiniMax-M4' }, { id: 'MiniMax-M3.1-Flash' }, { id: 'MiniMax-M3' }, { id: 'MiniMax-M2.7' },
    ], { at: Date.now(), models: [], dropped: [], skipped: [], upstreamDown: false })
    expect((await h.controller.getGroupState('minimax')).models).toHaveLength(4)

    await h.controller.pruneCatalogModels('minimax', ['MiniMax-M3', 'MiniMax-M2.7'])
    const after = await h.controller.getGroupState('minimax')
    expect(after.models.map((m) => m.id)).toEqual(['MiniMax-M4', 'MiniMax-M3.1-Flash'])
    // The route was already correct, so it must not be rewritten needlessly.
    expect(h.providers().minimax!.models!.map((m) => m.id)).toEqual(['MiniMax-M4', 'MiniMax-M3.1-Flash'])
    await h.controller.disposeAsync()
  })

  it('fills bare MiniMax rows and fills only missing limits on a tuned entry', async () => {
    const tuned = { id: 'MiniMax-M3.1-Flash', name: 'Flash (mine)', maxTokens: 999, reasoningEfforts: { high: 'high' } }
    const h = harness({
      minimax: { apiKeyEnv: 'MINIMAX_API_KEY', models: [{ id: 'MiniMax-M4' }, tuned] },
    }, MINIMAX_LIVE, { MINIMAX_API_KEY: 'K' })

    const before = await h.controller.getGroupState('minimax')
    expect(before.specFillPending).toBe(2)
    expect(before.models.find((m) => m.id === 'MiniMax-M4')?.contextWindow).toBeNull()
    expect(before.models.find((m) => m.id === 'MiniMax-M4')?.efforts).toEqual([])

    const after = await h.controller.fillCatalogSpecs('minimax')
    const m4 = after.models.find((m) => m.id === 'MiniMax-M4')!
    expect(m4.contextWindow).toBe(1_000_000)
    expect(m4.maxTokens).toBe(262_144)
    expect(m4.input).toEqual(['text', 'image'])
    expect(m4.efforts).toEqual(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
    expect(after.specFillPending).toBe(0)

    // The user-authored entry keeps its custom values and does NOT gain the source's ladder.
    const mine = after.models.find((m) => m.id === 'MiniMax-M3.1-Flash')!
    expect(mine.name).toBe('Flash (mine)')
    expect(mine.contextWindow).toBe((await snapshotSource().spec('minimax', tuned.id))!.contextWindow)
    expect(mine.maxTokens).toBe(999)
    expect(mine.efforts).toEqual(['high'])
    // A second run is a no-op.
    await h.controller.fillCatalogSpecs('minimax')
    expect((await h.controller.getGroupState('minimax')).models[0]).toEqual(m4)
    await h.controller.disposeAsync()
  })

  it('adds only the effort ladder to a row that already has metadata but no efforts', async () => {
    // glm-5.3 came from the user's earlier manual edit: it has name/context/output but no efforts.
    const userRow = { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1_000_000, maxTokens: 131_072, input: ['text'] }
    const h = harness({ zai: { apiKeyEnv: 'ZAI_API_KEY', models: [userRow] } }, ZAI_LIVE, { ZAI_API_KEY: 'K' })

    expect((await h.controller.getGroupState('zai')).specFillPending).toBe(1)
    const after = await h.controller.fillCatalogSpecs('zai')
    const row = after.models[0]!
    // Effort ladder added, including the measured xhigh step.
    expect(row.efforts).toEqual(['low', 'high', 'xhigh', 'max'])
    // Every other field is exactly what the user had.
    expect(h.providers().zai!.models![0]).toEqual({ ...userRow, reasoningEfforts: { low: 'low', high: 'high', xhigh: 'xhigh', max: 'max' } })
    expect((await h.controller.getGroupState('zai')).specFillPending).toBe(0)
    await h.controller.disposeAsync()
  })

  it('never overrides an effort list the user already declared', async () => {
    const userRow = { id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 42, maxTokens: 23, reasoningEfforts: { high: 'high' } }
    const h = harness({ zai: { apiKeyEnv: 'ZAI_API_KEY', models: [userRow] } }, ZAI_LIVE, { ZAI_API_KEY: 'K' })
    expect((await h.controller.getGroupState('zai')).specFillPending).toBe(0)
    await h.controller.fillCatalogSpecs('zai')
    expect(h.writes).toEqual([])
    expect(h.providers().zai!.models![0]).toEqual(userRow)
    await h.controller.disposeAsync()
  })

  it('preserves explicit opt-outs on scan and fill, and never adds a cap that contradicts an authored limit', async () => {
    const family = FAMILIES.zai
    const specs = snapshotSource()
    const disabled = { id: 'glm-5.3', reasoningEfforts: false as const, maxTokens: 45_000 }
    const narrow = { id: 'glm-5.4', contextWindow: 32_000, compat: { supportsReasoningEffort: false } }
    const plan = await planSpecFill(family, { models: [disabled, narrow] }, specs)
    expect(plan.value).toEqual([{ ...disabled, contextWindow: 1_000_000 }, narrow])
    expect(plan.filled).toEqual([disabled.id])
    expect(plan.effortFilled).toEqual([])

    const profile = { compat: { supportsReasoningEffort: false } }
    const scanned = await planCatalogModels(family, profile, ['glm-5.4'], specs)
    expect(scanned.value[0]).toMatchObject({ id: 'glm-5.4', contextWindow: 1_000_000 })
    expect(scanned.value[0]).not.toHaveProperty('reasoningEfforts')
    const filledBare = await planSpecFill(family, { ...profile, models: [{ id: 'glm-5.4' }] }, specs)
    expect(filledBare.value).toEqual(scanned.value)
  })

  it('never changes a user-set context window or output cap to match the source', async () => {
    // The user lowered the cap on purpose; only the ladder may be added.
    const userRow = { id: 'glm-5.3', contextWindow: 200_000, maxTokens: 8_192 }
    const h = harness({ zai: { apiKeyEnv: 'ZAI_API_KEY', models: [userRow] } }, ZAI_LIVE, { ZAI_API_KEY: 'K' })
    await h.controller.fillCatalogSpecs('zai')
    expect(h.providers().zai!.models![0]).toEqual({ ...userRow, reasoningEfforts: { low: 'low', high: 'high', xhigh: 'xhigh', max: 'max' } })
    await h.controller.disposeAsync()
  })

  it('does not fill a model the source does not know', async () => {
    // A vendor could add a model tomorrow; until a catalogue describes it, it stays bare.
    const h = harness({ 'qwen-plan': { apiKeyEnv: 'QWEN_TOKEN_PLAN_API_KEY', models: [{ id: 'qwen9-future' }] } },
      QWEN_LIVE, { QWEN_TOKEN_PLAN_API_KEY: 'K' })
    expect((await h.controller.getGroupState('qwen-plan')).specFillPending).toBe(0)
    await h.controller.fillCatalogSpecs('qwen-plan')
    expect(h.writes).toEqual([])
    expect(h.providers()['qwen-token-plan']!.models!).toEqual([{ id: 'qwen9-future' }])
    await h.controller.disposeAsync()
  })

  it('getGroupState never waits on the spec source, and reports the count once it has loaded', async () => {
    // A source whose fetch hangs until released, like a slow models.dev on a cold start.
    let release!: () => void
    const gate = new Promise<void>((resolve) => { release = resolve })
    let fetches = 0
    const slow = new ModelsDevSource({
      cachePath: null,
      snapshot: MODELS_DEV_SNAPSHOT,
      fetchImpl: (async () => {
        fetches += 1
        await gate
        return new Response('<html>', { status: 503 })
      }) as unknown as typeof fetch,
    })
    const h = harness({ zai: { apiKeyEnv: 'ZAI_API_KEY', models: [{ id: 'glm-5.3' }] } }, ZAI_LIVE, { ZAI_API_KEY: 'K' }, slow)
    const controller = h.controller

    // Resolves immediately although the fetch is still pending: the count is simply "not yet".
    const first = await Promise.race([
      controller.getGroupState('zai'),
      new Promise((r) => setTimeout(() => r('TIMED OUT'), 500)),
    ])
    expect(first).not.toBe('TIMED OUT')
    expect((first as { specFillPending?: number }).specFillPending).toBeUndefined()

    // The UI's fill action is the one place that may wait for the source.
    release()
    const after = await controller.fillCatalogSpecs('zai')
    expect(after.models[0]!.efforts).toEqual(['low', 'high', 'xhigh', 'max'])
    expect(h.providers().zai!.models![0]).toEqual({ id: 'glm-5.3', name: 'GLM-5.3', contextWindow: 1_000_000, maxTokens: 131_072, input: ['text'], reasoningEfforts: { low: 'low', high: 'high', xhigh: 'xhigh', max: 'max' } })
    expect(after.specFillPending).toBe(0)
    expect(fetches).toBe(1)
    await controller.disposeAsync()
  })

  it('never overrides the hand-tuned qwen4-max ladder with the source one', async () => {
    const h = harness({
      'qwen-plan': { apiKeyEnv: 'QWEN_TOKEN_PLAN_API_KEY', models: [TUNED_QWEN4![0]!, { id: 'qwen3.7-max' }] },
    }, QWEN_LIVE, { QWEN_TOKEN_PLAN_API_KEY: 'K' })
    // Only the bare row is fillable; the tuned entry is not counted.
    expect((await h.controller.getGroupState('qwen-plan')).specFillPending).toBe(1)
    const after = await h.controller.fillCatalogSpecs('qwen-plan')
    // The user's six-level ladder (minimal to low, up to max mapped to xhigh) is intact, exactly as authored.
    expect(after.models[0]).toMatchObject({ id: 'qwen4-max', maxTokens: 131_072 })
    expect(h.providers()['qwen-token-plan']!.models![0]).toEqual(TUNED_QWEN4![0])
    // The bare row got the source spec: text-only, and no level above xhigh.
    const bare = after.models[1]!
    expect(bare).toMatchObject({ id: 'qwen3.7-max', input: ['text'] })
    expect(bare.efforts ?? []).not.toContain('max')
    await h.controller.disposeAsync()
  })

  it('refuses to prune a model the plan actually supports', async () => {
    const h = harness({ minimax: { models: [{ id: 'MiniMax-M4' }] } }, MINIMAX_LIVE, { MINIMAX_API_KEY: 'K' })
    await h.controller.pruneCatalogModels('minimax', ['MiniMax-M4'])
    expect(h.providers().minimax!.models!.map((m) => m.id)).toEqual(['MiniMax-M4'])
    expect(h.writes).toEqual([])
    await h.controller.disposeAsync()
  })
})

describe('controller catalog scan', () => {
  it('appends MiniMax-M4 without disturbing the existing tuned rows', async () => {
    const tuned = {
      apiKeyEnv: 'MINIMAX_API_KEY',
      models: [
        { id: 'MiniMax-M3', name: 'MiniMax-M3', contextWindow: 1_000_000, maxTokens: 512_000, input: ['text', 'image'] },
      ],
    }
    const h = harness({ minimax: tuned }, MINIMAX_LIVE, { MINIMAX_API_KEY: 'K' })
    const before = JSON.stringify(h.providers().minimax!.models)

    await h.controller.startConnect('minimax')
    const state = await settle(h.controller, 'minimax')

    expect(state.job.phase).toBe('done')
    const after = h.providers().minimax!
    expect(JSON.stringify(after.models![0])).toBe(JSON.stringify(tuned.models[0]))
    expect(after.models!.slice(0, 1)).toEqual(tuned.models)
    expect(after.models!.map((m) => m.id)).toContain('MiniMax-M4')
    expect(after.models!.find((m) => m.id === 'MiniMax-M4')).toEqual({
      id: 'MiniMax-M4',
      name: 'MiniMax-M4',
      contextWindow: 1_000_000,
      maxTokens: 262_144,
      input: ['text', 'image'],
      reasoningEfforts: { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    })
    expect(after.apiKeyEnv).toBe('MINIMAX_API_KEY')
    expect(JSON.stringify(tuned.models)).toBe(before)
    await h.controller.disposeAsync()
  })

  it('does not write at all when the route already lists every scanned model', async () => {
    const h = harness({ zai: { apiKeyEnv: 'ZAI_API_KEY', models: ZAI_LIVE.data.map((m) => ({ id: m.id })) } },
      ZAI_LIVE, { ZAI_API_KEY: 'K' })
    await h.controller.startConnect('zai')
    const state = await settle(h.controller, 'zai')
    expect(state.job.phase).toBe('done')
    expect(state.job.detail).toBe('already up to date')
    expect(h.writes).toEqual([])
    await h.controller.disposeAsync()
  })

  it('fails cleanly when no key is stored', async () => {
    const h = harness({ zai: { models: [] } }, ZAI_LIVE, {})
    await h.controller.startConnect('zai')
    const state = await settle(h.controller, 'zai')
    expect(state.job.phase).toBe('failed')
    expect(state.job.error).toBe('NO_KEY')
    expect(h.writes).toEqual([])
    await h.controller.disposeAsync()
  })

  it('refuses removal and refuses to hide every model of a built-in provider', async () => {
    const h = harness({ zai: { apiKeyEnv: 'ZAI_API_KEY', models: [{ id: 'glm-5.4' }] } }, ZAI_LIVE, { ZAI_API_KEY: 'K' })
    await expect(h.controller.removeGroup('zai', true)).rejects.toThrow(/CATALOG_PROTECTED/)
    expect(h.providers().zai).toBeDefined()
    await h.controller.disposeAsync()
  })

  it('exposes the three groups in getAllStates with their provider ids', async () => {
    const h = harness({}, ZAI_LIVE, {})
    const all = await h.controller.getAllStates()
    expect(all.groups['qwen-plan'].providerId).toBe('qwen-token-plan')
    expect(all.groups.zai.providerId).toBe('zai')
    expect(all.groups.minimax.providerId).toBe('minimax')
    expect(GROUP_META['qwen-plan'].authKind).toBe('catalog-key')
    await h.controller.disposeAsync()
  })
})
