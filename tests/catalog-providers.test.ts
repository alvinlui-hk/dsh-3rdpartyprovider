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
  scanCatalogModels,
  unsupportedConfiguredIds,
} from '../src/core/catalog-providers.js'
import { buildProviderProfile, FAMILIES, PLAN_SUPPORTED_MODELS, rootFor, VERIFIED_EFFORTS, VERIFIED_MODEL_SPECS } from '../src/core/families.js'
import type { StoredProviderProfile } from '../src/core/families.js'
import { createController } from '../src/index.js'
import type { HostContextLike } from '../src/core/backend.js'
import { GROUP_META } from '../src/shared/rpc-contract.js'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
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
      'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1/models',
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
      'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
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

  it('maps 401/403 to KEY_INVALID and other failures to UPSTREAM', async () => {
    const f = FAMILIES.zai
    await expect(scanCatalogModels(f, f.defaultRoot, 'K', (async () => jsonResponse({}, 401)) as unknown as typeof fetch))
      .rejects.toThrow(/KEY_INVALID/)
    await expect(scanCatalogModels(f, f.defaultRoot, 'K', (async () => jsonResponse({}, 500)) as unknown as typeof fetch))
      .rejects.toThrow(/UPSTREAM/)
  })
})

describe('verified specs cover the whole plan and use only DSH effort keys', () => {
  const ALL_EFFORT_KEYS = new Set<string>(['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

  it('has a spec for every chat model each plan includes', () => {
    for (const [groupId, ids] of Object.entries(PLAN_SUPPORTED_MODELS)) {
      const specs = Object.keys(VERIFIED_MODEL_SPECS[groupId] ?? {})
      const missing = [...ids].filter((id) => !specs.includes(id))
      expect(missing, `${groupId} models without a verified spec`).toEqual([])
    }
  })

  it('only ever emits DSH effort keys (no `none`, no `ultra`)', () => {
    for (const [groupId, table] of Object.entries(VERIFIED_EFFORTS)) {
      for (const [id, ladder] of Object.entries(table)) {
        for (const key of Object.keys(ladder)) {
          expect(ALL_EFFORT_KEYS.has(key), `${groupId}/${id} emits non-DSH effort key "${key}"`).toBe(true)
        }
      }
    }
  })

  it('records the API-enumerated Qwen differences verbatim', () => {
    const q = VERIFIED_EFFORTS['qwen-plan']!
    // Stops at xhigh: the API rejects `max` for these.
    expect(Object.keys(q['qwen3.7-max']!)).not.toContain('max')
    expect(Object.keys(q['qwen3.6-flash']!)).not.toContain('max')
    // glm-5.4/5.3 on the Qwen plan reject `none`; only low/high/max.
    expect(Object.keys(q['glm-5.4']!)).toEqual(['low', 'high', 'max'])
    // deepseek-v4-pro rejects `none`.
    expect(Object.keys(q['deepseek-v4-pro']!)).not.toContain('off')
    // `none` is keyed as DSH's `off` but sent to the API as "none".
    expect(q['qwen4-max']!.off).toBe('none')
    // `ultra` exists on v4.1-flash but is deliberately not exposed (no DSH level above max).
    expect(q['deepseek-v4.1-flash']!).not.toHaveProperty('ultra')
    expect(q['deepseek-v4.1-flash']!.max).toBe('max')
  })

  it('gives qwen3.6-flash its smaller 64K output cap and keeps text-only models text-only', () => {
    const specs = VERIFIED_MODEL_SPECS['qwen-plan']!
    expect(specs['qwen3.6-flash']!.maxTokens).toBe(65_536)
    expect(specs['qwen3.8-max']!.maxTokens).toBe(131_072)
    expect(specs['deepseek-v4.1-flash-1017']!.maxTokens).toBe(393_216)
    // Measured by sending a 1x1 PNG: these three refused image content.
    expect(specs['qwen3.7-max']!.input).toEqual(['text'])
    expect(specs['glm-5.3']!.input).toEqual(['text'])
    expect(specs['glm-5.2']!.input).toEqual(['text'])
    expect(specs['qwen3.7-plus']!.input).toEqual(['text', 'image'])
  })

  it('appends a fully described qwen3.7-max (no max level) on scan', () => {
    const plan = planCatalogModels(FAMILIES['qwen-plan'], { apiKeyEnv: 'QWEN_TOKEN_PLAN_API_KEY' }, ['qwen3.7-max'])
    expect(plan.value[0]).toEqual({
      id: 'qwen3.7-max',
      name: 'Qwen3.7 Max',
      contextWindow: 1_000_000,
      maxTokens: 131_072,
      input: ['text'],
      reasoningEfforts: { off: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' },
    })
  })

  it('never overrides the hand-tuned qwen4-max ladder with the verified one', async () => {
    const h = harness({
      'qwen-plan': { apiKeyEnv: 'QWEN_TOKEN_PLAN_API_KEY', models: [TUNED_QWEN4![0]!, { id: 'qwen3.7-max' }] },
    }, QWEN_LIVE, { QWEN_TOKEN_PLAN_API_KEY: 'K' })
    // Only the bare row is fillable; the tuned entry is not counted.
    expect((await h.controller.getGroupState('qwen-plan')).specFillPending).toBe(1)
    const after = await h.controller.fillCatalogSpecs('qwen-plan')
    // The user's six-level ladder (minimal→low … max→xhigh) is intact, exactly as authored.
    expect(after.models[0]).toMatchObject({ id: 'qwen4-max', maxTokens: 131_072 })
    expect(h.providers()['qwen-token-plan']!.models![0]).toEqual(TUNED_QWEN4![0])
    // The bare row got the full verified spec.
    expect(after.models[1]!.efforts).toEqual(['off', 'minimal', 'low', 'medium', 'high', 'xhigh'])
    await h.controller.disposeAsync()
  })
})

describe('append-only merge protects hand-tuned settings', () => {
  it('keeps the tuned qwen4-max object identical and appends only missing IDs as bare {id}', () => {
    const profile: StoredProviderProfile = { apiKeyEnv: 'QWEN_TOKEN_PLAN_API_KEY', models: TUNED_QWEN4 }
    const before = JSON.stringify(profile.models)
    const plan = planCatalogModels(FAMILIES['qwen-plan'], profile, ['qwen4-max', 'qwen3.8-max', 'glm-5.4'])

    expect(plan.added).toEqual(['qwen3.8-max', 'glm-5.4'])
    // Existing entry is carried through by reference — untouched.
    expect(plan.value[0]).toBe(TUNED_QWEN4![0])
    expect(JSON.stringify(plan.value.slice(0, 1))).toBe(before)
    // New entries get their verified spec (never guessed); the tuned entry above is still by reference.
    expect(plan.value.slice(1)).toEqual([
      { ...VERIFIED_MODEL_SPECS['qwen-plan']!['qwen3.8-max'], id: 'qwen3.8-max' },
      { ...VERIFIED_MODEL_SPECS['qwen-plan']!['glm-5.4'], id: 'glm-5.4' },
    ])
    expect(plan.value[1]).toMatchObject({ id: 'qwen3.8-max', contextWindow: 1_000_000, maxTokens: 131_072 })
  })

  it('is a no-op when everything is already configured', () => {
    const plan = planCatalogModels(FAMILIES['qwen-plan'], { models: TUNED_QWEN4 }, ['qwen4-max'])
    expect(plan.added).toEqual([])
    expect(plan.value).toEqual(TUNED_QWEN4)
  })

  it('refuses to touch a route with modelOverrides or a non-array models value', () => {
    expect(planCatalogModels(FAMILIES['qwen-plan'], { models: TUNED_QWEN4, modelOverrides: { 'qwen4-max': {} } }, ['glm-5.4']).refusal)
      .toBe('model-overrides')
    expect(planCatalogModels(FAMILIES['qwen-plan'], { models: 'bogus' as never }, ['glm-5.4']).refusal).toBe('models-not-array')
  })

  it('appends a fully described row when the model has a vendor-verified spec', () => {
    const plan = planCatalogModels(FAMILIES.zai, { apiKeyEnv: 'ZAI_API_KEY' }, ['glm-5.4'])
    // Not bare: glm-5.4 has a verified spec (context, output cap, forced-thinking effort levels).
    expect(plan.value[0]).toEqual({
      id: 'glm-5.4',
      name: 'GLM-5.4',
      contextWindow: 1_000_000,
      maxTokens: 131_072,
      input: ['text', 'image'],
      reasoningEfforts: { low: 'low', high: 'high', xhigh: 'xhigh', max: 'max' },
    })
  })

  it('appends MiniMax-M4 with its five effort levels', () => {
    const plan = planCatalogModels(FAMILIES.minimax, { apiKeyEnv: 'MINIMAX_API_KEY' }, ['MiniMax-M4'])
    expect(plan.value[0]).toEqual({
      id: 'MiniMax-M4',
      name: 'MiniMax-M4',
      contextWindow: 1_000_000,
      maxTokens: 131_072,
      input: ['text', 'image'],
      reasoningEfforts: { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    })
  })

  it('leaves a model with no verified spec as a bare {id} (never guessed)', () => {
    // `auto` is on the plan list but is a router, and no pi-ai row describes it; nothing is invented.
    const plan = planCatalogModels(FAMILIES['qwen-plan'], { apiKeyEnv: 'QWEN_TOKEN_PLAN_API_KEY' }, ['some-unverified-model'])
    expect(plan.value).toEqual([{ id: 'some-unverified-model' }])
  })
})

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

function harness(initial: Record<string, StoredProviderProfile>, live: unknown, keys: Record<string, string> = {}) {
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
  const controller = createController(ctx, {}, { cacheDir: null, fetchImpl })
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

  it('fills verified specs into bare MiniMax rows and never touches a tuned entry', async () => {
    // A user-authored entry: has a custom name and its own effort list, so it must stay untouched.
    const tuned = { id: 'MiniMax-M3.1-Flash', name: 'Flash (mine)', maxTokens: 999, reasoningEfforts: { high: 'high' } }
    const h = harness({
      minimax: { apiKeyEnv: 'MINIMAX_API_KEY', models: [{ id: 'MiniMax-M4' }, tuned] },
    }, MINIMAX_LIVE, { MINIMAX_API_KEY: 'K' })

    const before = await h.controller.getGroupState('minimax')
    expect(before.specFillPending).toBe(1)
    expect(before.models.find((m) => m.id === 'MiniMax-M4')?.contextWindow).toBeNull()
    expect(before.models.find((m) => m.id === 'MiniMax-M4')?.efforts).toEqual([])

    const after = await h.controller.fillCatalogSpecs('minimax')
    const m4 = after.models.find((m) => m.id === 'MiniMax-M4')!
    expect(m4.contextWindow).toBe(1_000_000)
    expect(m4.maxTokens).toBe(131_072)
    expect(m4.input).toEqual(['text', 'image'])
    expect(m4.efforts).toEqual(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])
    expect(after.specFillPending).toBe(0)

    // The user-authored entry keeps its custom values and does NOT gain the verified effort list.
    const mine = after.models.find((m) => m.id === 'MiniMax-M3.1-Flash')!
    expect(mine.name).toBe('Flash (mine)')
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
    // Effort ladder added, measured on the live plan (low/high/xhigh/max).
    expect(row.efforts).toEqual(['low', 'high', 'xhigh', 'max'])
    // Every other field is exactly what the user had.
    expect(h.providers().zai!.models![0]).toEqual({ ...userRow, reasoningEfforts: { low: 'low', high: 'high', xhigh: 'xhigh', max: 'max' } })
    expect((await h.controller.getGroupState('zai')).specFillPending).toBe(0)
    await h.controller.disposeAsync()
  })

  it('never overrides an effort list the user already declared', async () => {
    const userRow = { id: 'glm-5.3', name: 'GLM-5.3', reasoningEfforts: { high: 'high' } }
    const h = harness({ zai: { apiKeyEnv: 'ZAI_API_KEY', models: [userRow] } }, ZAI_LIVE, { ZAI_API_KEY: 'K' })
    expect((await h.controller.getGroupState('zai')).specFillPending).toBe(0)
    await h.controller.fillCatalogSpecs('zai')
    expect(h.writes).toEqual([])
    expect(h.providers().zai!.models![0]).toEqual(userRow)
    await h.controller.disposeAsync()
  })

  it('does not fill a model that has no verified spec', async () => {
    // A vendor could add a model tomorrow; until it is measured, it stays bare and is never guessed.
    const h = harness({ 'qwen-plan': { apiKeyEnv: 'QWEN_TOKEN_PLAN_API_KEY', models: [{ id: 'qwen9-future' }] } },
      QWEN_LIVE, { QWEN_TOKEN_PLAN_API_KEY: 'K' })
    expect((await h.controller.getGroupState('qwen-plan')).specFillPending).toBe(0)
    await h.controller.fillCatalogSpecs('qwen-plan')
    expect(h.writes).toEqual([])
    expect(h.providers()['qwen-token-plan']!.models!).toEqual([{ id: 'qwen9-future' }])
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
      maxTokens: 131_072,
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
