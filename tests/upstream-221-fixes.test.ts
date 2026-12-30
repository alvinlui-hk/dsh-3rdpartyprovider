/**
 * 2.2.1 regressions for the three upstream fixes merged from
 * TuDouPn/dsh-grok-xai `5bef5a8` and AlaIchhe/dsh-antigravity-acp v1.3.14.
 *
 * 1. Grok refresh exchange must run INSIDE the credential-store lock (no double spend).
 * 2. Antigravity catalog must union the official CLI list on cold start even with a warm disk cache.
 * 3. Grok output-token limits are read, and a sparse/failed detail call must not erase known tiers.
 */
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  buildGrokModelEntry,
  fetchGrokCatalog,
  GROK_CREDENTIAL_KEY,
  GROK_MODELS_URL,
  GROK_TOKEN_URL,
  grokInputModalities,
  grokOutputTokenLimit,
  grokTokenNeedsRefresh,
  mergeGrokModelDetail,
  parseGrokModels,
  resolveGrokAccessToken,
} from '../src/core/grok.js'
import type { HostContextLike, HostCredentialGrantRecord } from '../src/core/backend.js'
import { CatalogStore } from '../src/antigravity/session/catalog-store.js'
import type { CliModelEntry } from '../src/antigravity/runtime/agy-cli.js'

const tempDirs: string[] = []
afterEach(() => {
  for (const dir of tempDirs.splice(0)) rmSync(dir, { recursive: true, force: true })
})

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  })
}

/** Credential double whose modifyRecord serialises callers, like the real store lock. */
function createLockedCredentials(initial: HostCredentialGrantRecord | undefined) {
  let record = initial
  let tail: Promise<unknown> = Promise.resolve()
  let modifyCalls = 0
  return {
    get record() {
      return record
    },
    get modifyCalls() {
      return modifyCalls
    },
    credentials: {
      describe: async () => undefined,
      resolve: async () => undefined,
      set: async () => {},
      unset: async () => {},
      readRecord: async (key: string) => (key === GROK_CREDENTIAL_KEY ? record : undefined),
      describeRecord: async (key: string) =>
        key === GROK_CREDENTIAL_KEY && record ? { configured: true } : undefined,
      modifyRecord: async (
        key: string,
        updater: (
          current: HostCredentialGrantRecord | undefined,
        ) => Promise<HostCredentialGrantRecord | undefined>,
      ) => {
        if (key !== GROK_CREDENTIAL_KEY) return undefined
        modifyCalls += 1
        const run = tail.then(async () => {
          record = (await updater(record)) ?? record
          return record
        })
        tail = run.catch(() => undefined)
        return run
      },
      deleteRecord: async () => {
        record = undefined
      },
    },
  }
}

describe('2.2.1 #1 — Grok token refresh runs inside the credential-store lock', () => {
  it('spends the rotating refresh token once when two callers race', async () => {
    const store = createLockedCredentials({
      kind: 'grant',
      configured: true,
      payload: {
        type: 'oauth',
        access: 'stale-access',
        refresh: 'refresh-1',
        expires: Date.now() + 1_000, // inside the 2-minute skew => needs refresh
      },
    })

    let refreshPosts = 0
    const seenRefreshTokens: string[] = []
    const fetchImpl = (async (_url: RequestInfo | URL, init?: RequestInit) => {
      refreshPosts += 1
      const body = String(init?.body ?? '')
      seenRefreshTokens.push(new URLSearchParams(body).get('refresh_token') ?? '')
      // Simulate network latency so the second caller really overlaps.
      await new Promise((resolve) => setTimeout(resolve, 25))
      return jsonResponse({
        access_token: 'fresh-access',
        refresh_token: 'refresh-2',
        expires_in: 3600,
      })
    }) as unknown as typeof fetch

    const ctx = { credentials: store.credentials } as unknown as HostContextLike
    const [a, b] = await Promise.all([
      resolveGrokAccessToken(ctx, fetchImpl),
      resolveGrokAccessToken(ctx, fetchImpl),
    ])

    expect(a).toBe('fresh-access')
    expect(b).toBe('fresh-access')
    // The whole point: exactly one redemption, not two.
    expect(refreshPosts).toBe(1)
    expect(seenRefreshTokens).toEqual(['refresh-1'])
    const payload = store.record?.payload as { refresh?: string; access?: string }
    expect(payload.access).toBe('fresh-access')
    expect(payload.refresh).toBe('refresh-2')
  })

  it('returns a still-valid token without any HTTP call', async () => {
    const store = createLockedCredentials({
      kind: 'grant',
      configured: true,
      payload: {
        type: 'oauth',
        access: 'good-access',
        refresh: 'refresh-1',
        expires: Date.now() + 30 * 60 * 1000,
      },
    })
    let posts = 0
    const fetchImpl = (async () => {
      posts += 1
      return jsonResponse({})
    }) as unknown as typeof fetch

    const ctx = { credentials: store.credentials } as unknown as HostContextLike
    expect(await resolveGrokAccessToken(ctx, fetchImpl)).toBe('good-access')
    expect(posts).toBe(0)
    expect(store.modifyCalls).toBe(0)
  })

  it('treats missing/invalid expiry as needing refresh', () => {
    const now = 1_000_000
    expect(grokTokenNeedsRefresh(undefined, now, 120_000)).toBe(true)
    expect(grokTokenNeedsRefresh('nonsense', now, 120_000)).toBe(true)
    expect(grokTokenNeedsRefresh(now + 119_000, now, 120_000)).toBe(true)
    expect(grokTokenNeedsRefresh(now + 121_000, now, 120_000)).toBe(false)
  })
})

describe('2.2.1 #2 — Antigravity cold-start CLI union with a warm disk cache', () => {
  const cliModels: CliModelEntry[] = [
    { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', tiers: ['low', 'medium', 'high', 'xhigh'] },
    { id: 'gemini-4-carbon', name: 'Gemini 4 Carbon', tiers: ['low', 'medium', 'high'] },
    { id: 'claude-opus-5-5', name: 'Claude Opus 5.5', tiers: ['low', 'medium', 'high'] },
  ]

  it('unions the CLI list on cold start when ACP models were observed but nothing was cached', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-cold-start-'))
    tempDirs.push(dir)
    mkdirSync(dir, { recursive: true }) // no catalog.json on disk

    let cliCalls = 0
    const catalog = new CatalogStore({
      cacheDir: dir,
      loadCliModels: async () => {
        cliCalls += 1
        return cliModels
      },
    })
    // A session already revealed one model, so #acpModels is non-empty. Before the fix this
    // suppressed the CLI union entirely and the picker stayed at one model.
    catalog.observeConfigOptions([
      {
        id: 'model',
        name: 'Model',
        category: 'model',
        type: 'select',
        currentValue: 'gemini-4-hydrogen',
        options: [{ value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
      },
    ])

    const first = await catalog.listAllModels('antigravity-acp')
    expect(cliCalls).toBe(1)
    expect(first.map((m) => m.id).sort()).toEqual([
      'claude-opus-5-5',
      'gemini-4-carbon',
      'gemini-4-hydrogen',
    ])

    // Union happens once, not on every listing.
    await catalog.listAllModels('antigravity-acp')
    expect(cliCalls).toBe(1)

    // Switching account resets the guard so the new account's list is unioned too.
    catalog.clearCliModels()
    await catalog.listAllModels('antigravity-acp')
    expect(cliCalls).toBe(2)
  })

  it('does not force a union when a disk cache already exists (upstream behaviour)', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-warm-cache-'))
    tempDirs.push(dir)
    writeFileSync(
      join(dir, 'catalog.json'),
      JSON.stringify({
        format: 3,
        models: [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', contextWindow: 1_048_576 }],
      }),
      'utf8',
    )
    let cliCalls = 0
    const catalog = new CatalogStore({
      cacheDir: dir,
      loadCliModels: async () => {
        cliCalls += 1
        return cliModels
      },
    })
    const listed = await catalog.listAllModels('antigravity-acp')
    // Documents the remaining limitation: a partial warm cache is served as-is until an explicit
    // refresh or a detected shrink. This is why a machine can show fewer models than the account has.
    expect(cliCalls).toBe(0)
    expect(listed.map((m) => m.id)).toEqual(['gemini-4-hydrogen'])

    // An explicit refresh still unions everything.
    await catalog.refreshCliModels(true)
    const after = await catalog.listAllModels('antigravity-acp')
    expect(after).toHaveLength(3)
  })

  it('does not force a CLI call when there is no disk cache and no loader', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'agy-no-loader-'))
    tempDirs.push(dir)
    mkdirSync(dir, { recursive: true })
    const catalog = new CatalogStore({ cacheDir: dir })
    expect(await catalog.listAllModels('antigravity-acp')).toEqual([])
    expect(catalog.shrinkDetected).toBe(false)
  })
})

describe('2.2.1 #3 — Grok output limits and effort preservation', () => {
  it('reads the output cap from any of the three field names', () => {
    expect(grokOutputTokenLimit({ max_completion_tokens: 32_768 })).toBe(32_768)
    expect(grokOutputTokenLimit({ max_output_tokens: 16_384 })).toBe(16_384)
    expect(grokOutputTokenLimit({ max_tokens: 8_192 })).toBe(8_192)
    expect(grokOutputTokenLimit({ max_tokens: 0 })).toBeUndefined()
    expect(grokOutputTokenLimit({ max_tokens: -5 })).toBeUndefined()
    expect(grokOutputTokenLimit(null)).toBeUndefined()
  })

  it('prefers declared input modalities over the price-derived guess', () => {
    expect(grokInputModalities({ input_modalities: ['text'] }, ['text', 'image'])).toEqual(['text'])
    expect(grokInputModalities({ input_modalities: ['text', 'image'] }, ['text'])).toEqual(['text', 'image'])
    expect(grokInputModalities({}, ['text'])).toEqual(['text'])
    expect(grokInputModalities({ input_modalities: ['audio'] }, ['text'])).toEqual(['text'])
  })

  it('carries maxTokens from the list payload into the built entry', () => {
    const { models } = parseGrokModels({
      data: [
        {
          id: 'grok-4.7',
          context_length: 500_000,
          prompt_text_token_price: 20_000,
          completion_text_token_price: 100_000,
          max_completion_tokens: 65_536,
          input_modalities: ['text', 'image'],
        },
      ],
    })
    expect(models[0]?.maxTokens).toBe(65_536)
    const entry = buildGrokModelEntry(mergeGrokModelDetail(models[0]!, undefined))
    expect(entry.maxTokens).toBe(65_536)
  })

  it('keeps previously discovered tiers when the detail call returns no capabilities', () => {
    const listed = parseGrokModels({
      data: [
        {
          id: 'grok-4.7',
          prompt_text_token_price: 20_000,
          completion_text_token_price: 100_000,
        },
      ],
    }).models[0]!
    const previous = buildGrokModelEntry({
      ...listed,
      efforts: ['low', 'medium', 'high', 'xhigh'],
      maxTokens: 65_536,
    })

    // Sparse detail (no capabilities) must not downgrade to reasoningEfforts:false.
    const merged = mergeGrokModelDetail(listed, {}, previous)
    expect(merged.efforts).toEqual(['low', 'medium', 'high', 'xhigh'])
    expect(merged.maxTokens).toBe(65_536)
    expect(buildGrokModelEntry(merged).reasoningEfforts).toEqual({
      low: 'low',
      medium: 'medium',
      high: 'high',
      xhigh: 'xhigh',
    })

    // A failed detail call (undefined payload) behaves the same.
    const failed = mergeGrokModelDetail(listed, undefined, previous)
    expect(failed.efforts).toEqual(['low', 'medium', 'high', 'xhigh'])
  })

  it('preserves an "off" tier across a sparse re-sync', () => {
    const listed = parseGrokModels({
      data: [{ id: 'grok-4.3', prompt_text_token_price: 1, completion_text_token_price: 1 }],
    }).models[0]!
    const previous = buildGrokModelEntry({ ...listed, efforts: ['none', 'low', 'high'] })
    const merged = mergeGrokModelDetail(listed, {}, previous)
    expect(merged.efforts).toContain('none')
    expect(buildGrokModelEntry(merged).reasoningEfforts).toEqual({ off: 'none', low: 'low', high: 'high' })
  })

  it('fetchGrokCatalog keeps tiers when every detail request fails', async () => {
    const previous = [
      buildGrokModelEntry({
        id: 'grok-4.7',
        name: 'Grok 4.7',
        input: ['text', 'image'],
        pricing: {},
        efforts: ['low', 'high'],
        maxTokens: 4096,
      }),
    ]
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === GROK_MODELS_URL) {
        return jsonResponse({
          data: [
            {
              id: 'grok-4.7',
              prompt_text_token_price: 20_000,
              completion_text_token_price: 100_000,
            },
          ],
        })
      }
      return jsonResponse({ error: 'boom' }, 500)
    }) as unknown as typeof fetch

    const { entries } = await fetchGrokCatalog(
      'token',
      fetchImpl,
      undefined,
      undefined,
      previous,
    )
    expect(entries[0]?.reasoningEfforts).toEqual({ low: 'low', high: 'high' })
    expect(entries[0]?.maxTokens).toBe(4096)
  })

  it('keeps tiers from the LIST payload when every detail call fails (api.x.ai embeds capabilities)', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === GROK_MODELS_URL) {
        return jsonResponse({
          data: [
            {
              id: 'grok-4.7',
              prompt_text_token_price: 20_000,
              completion_text_token_price: 100_000,
              capabilities: {
                reasoning_effort: ['low', 'medium', 'high', 'xhigh'],
                default_reasoning_effort: 'high',
              },
            },
          ],
        })
      }
      return jsonResponse({ error: 'boom' }, 500)
    }) as unknown as typeof fetch

    // No previous catalog at all: the list payload alone must be enough.
    const { entries } = await fetchGrokCatalog('token', fetchImpl)
    expect(entries[0]?.reasoningEfforts).toEqual({
      low: 'low',
      medium: 'medium',
      high: 'high',
      xhigh: 'xhigh',
    })
  })

  it('documents that api.x.ai declares no output-token cap (so maxTokens is legitimately absent)', () => {
    // Field survey against api.x.ai on 2026-12-09: neither /v1/models nor /v1/models/{id} nor
    // capabilities carries max_completion_tokens / max_output_tokens / max_tokens.
    const realShapeRow = {
      id: 'grok-4.7',
      context_length: 500_000,
      prompt_text_token_price: 20_000,
      completion_text_token_price: 100_000,
      capabilities: { reasoning_effort: ['low', 'medium', 'high', 'xhigh'] },
    }
    const { models } = parseGrokModels({ data: [realShapeRow] })
    expect(models[0]?.maxTokens).toBeUndefined()
    expect(buildGrokModelEntry(models[0]!).maxTokens).toBeUndefined()
    expect(models[0]?.efforts).toEqual(['low', 'medium', 'high', 'xhigh'])
  })

  it('uses fresh capabilities when the detail call succeeds', async () => {
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input)
      if (url === GROK_MODELS_URL) {
        return jsonResponse({
          data: [
            { id: 'grok-4.7', prompt_text_token_price: 1, completion_text_token_price: 1 },
          ],
        })
      }
      return jsonResponse({
        max_output_tokens: 12_345,
        capabilities: { reasoning_effort: ['low', 'medium'], default_reasoning_effort: 'medium' },
      })
    }) as unknown as typeof fetch

    const { entries } = await fetchGrokCatalog('token', fetchImpl, undefined, undefined, [
      buildGrokModelEntry({
        id: 'grok-4.7',
        name: 'Grok 4.7',
        input: ['text'],
        pricing: {},
        efforts: ['low', 'high', 'xhigh'],
      }),
    ])
    expect(entries[0]?.reasoningEfforts).toEqual({ low: 'low', medium: 'medium' })
    expect(entries[0]?.maxTokens).toBe(12_345)
  })
})
