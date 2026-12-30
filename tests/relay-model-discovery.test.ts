import { describe, expect, it, vi } from 'vitest'
import { PiAiProviderBackend } from '../src/core/backend.js'
import type { HostContextLike } from '../src/core/backend.js'
import { CatalogStore } from '../src/core/catalog-store.js'
import { ThirdPartyController } from '../src/core/controller.js'
import { buildRelayModelEntry, classifyEffort, classifyOff, FAMILIES } from '../src/core/families.js'
import type { StoredProviderProfile } from '../src/core/families.js'
import { listModels, probeClaude } from '../src/core/probe.js'
import { liveHostConfig } from '../src/settings.js'

const root = 'https://relay.example'
const key = 'sk-fixture-only'
const relayFamilies = ['claude', 'codex', 'rc-claude', 'rc-codex'] as const

describe('relay model capability discovery', () => {
  it.each(relayFamilies)('learns new %s model IDs and validated dimensions without extra requests', async (group) => {
    const family = FAMILIES[group]
    const claude = group.endsWith('claude')
    const id = claude ? 'claude-future-7' : 'gpt-future-7'
    const image = claude ? 'claude-future-paint' : 'gpt-image-future'
    const fetchImpl = vi.fn<typeof fetch>(async () => Response.json({
      data: [
        { id, output_modalities: ['text'], context_length: '640000', limit: { output: 96_000 }, reasoning_efforts: ['max', 'low', 'none', 'unknown-tier'] },
        { id: ` ${id} `, context_length: 1 },
        { id: image, output_modalities: ['image'], context_length: 400_000 },
        { id: claude ? 'claude-limits-malformed' : 'gpt-limits-malformed', output_modalities: [123], context_length: true, max_output_tokens: '1.2', reasoning_efforts: ['unknown-tier'] },
      ],
    }))
    const result = await listModels(family, root, key, fetchImpl)
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(fetchImpl.mock.calls[0]?.[0]).toBe(`${root}/v1/models`)
    expect(result.ids).toHaveLength(2)
    expect(result.skipped).toEqual([image])
    expect(result.specs.get(result.ids[1]!)).toEqual({})
    const entry = buildRelayModelEntry(family, { id, state: 'unknown', verified: false }, result.specs.get(id), undefined)
    expect(entry).toMatchObject({ id, contextWindow: 640_000, maxTokens: 96_000, reasoningEfforts: { low: 'low', max: 'max' } })
    expect(entry.reasoningEfforts).not.toHaveProperty('off')
    expect(entry.relayProbe).toBeUndefined()
    expect(family.repairReasons({ api: family.api, compat: family.compat, models: [entry] })).toEqual([])
  })

  it('does not confirm a silent response or Off that still consumed reasoning tokens', () => {
    const accepted = { status: 200, message: '', json: { id: 'response' } }
    expect(classifyEffort(accepted, 'max')).toBeUndefined()
    expect(classifyEffort({ status: 400, message: 'unrelated invalid request' }, 'max')).toBeUndefined()
    expect(classifyOff(accepted)).toBeUndefined()
    expect(classifyOff({
      ...accepted,
      json: { reasoning: { effort: 'none' }, usage: { output_tokens_details: { reasoning_tokens: 22 } } },
    })).toBe(false)
  })

  it('does not label a generic 503 on a cap sample as proof that the cap is smaller', async () => {
    const calls: number[] = []
    const fetchImpl: typeof fetch = async (_url, init) => {
      const body = JSON.parse(String(init?.body)) as { max_tokens: number }
      calls.push(body.max_tokens)
      if (body.max_tokens === 128_000) return Response.json({ error: { message: 'busy', code: 'overloaded' } }, { status: 503 })
      return Response.json({ id: 'message' })
    }
    // Avoid the normal retry delay; this fixture still probes availability and then the first cap.
    const outcome = await probeClaude(root, key, 'claude-future-7', Date.now() + 2_900, 2_000, fetchImpl)
    expect(calls).toEqual([16, 128_000])
    expect(outcome).toMatchObject({ state: 'ok', verified: false, reason: 'output cap unconfirmed' })
    expect(outcome.cap).toBeUndefined()
  })

  it('allows an explicitly non-reasoning model without flagging the resulting route for repair', () => {
    const family = FAMILIES.codex
    const model = buildRelayModelEntry(family, { id: 'gpt-future-flat', state: 'ok' }, { reasoningEfforts: false }, undefined)
    expect(model.reasoningEfforts).toBe(false)
    expect(family.repairReasons({ api: family.api, models: [model] })).toEqual([])
  })

  it('does not carry forward the old incorrect Claude 4.5 1M default', () => {
    const family = FAMILIES.claude
    const id = 'claude-sonnet-4-5'
    const model = buildRelayModelEntry(family, { id, state: 'unknown' }, undefined, { id, contextWindow: 1_000_000 })
    expect(model.contextWindow).toBe(200_000)
    expect(family.repairReasons({ api: family.api, compat: family.compat, models: [model] })).toEqual([])
  })

  it('keeps measured fields through a partial resync, removes explicit downgrades, and hides provenance in both routes and RPC', async () => {
    const group = 'rc-codex'
    const family = FAMILIES[group]
    const id = 'gpt-6.8-future'
    let pass: 'full' | 'partial' | 'replaced-key' = 'full'
    let storedKey = key
    const entry = { options: { id: 'llm-pi-ai', config: { providers: {} as Record<string, StoredProviderProfile> } } }
    const volatile = { roots: { [group]: root }, hiddenModels: [] as string[] }
    const config = liveHostConfig(volatile)
    const catalog = new CatalogStore(null)
    const editor = {
      entries: () => [entry],
      edit: async (_target: unknown, mutate: (input: Record<string, unknown>) => Record<string, unknown>) => {
        entry.options.config = mutate(entry.options.config) as typeof entry.options.config
      },
    }
    const ctx: HostContextLike = {
      get: (name) => name === 'configEditor' ? editor : undefined,
      credentials: {
        describe: async () => ({ configured: true }),
        resolve: async () => ({ value: storedKey }),
        set: async (_ref, value) => { storedKey = value },
        unset: async () => {},
      },
    }
    const fetchImpl: typeof fetch = async (input, init) => {
      if (String(input) === `${root}/v1/models`) {
        return Response.json({ data: [pass === 'full' ? { id, context_length: 520_000 } : { id }] })
      }
      const body = JSON.parse(String(init?.body)) as { max_output_tokens: number; reasoning: { effort: string } }
      if (body.max_output_tokens > 16) {
        if (pass !== 'full') return Response.json({ error: 'provider is busy' }, { status: 403 })
        if (body.max_output_tokens > 32_000) return Response.json({ error: { message: 'max_output_tokens is too large' } }, { status: 400 })
      }
      const effort = body.reasoning.effort
      const echoed = pass === 'full' || effort === 'low' ? effort : effort === 'max' ? 'high' : undefined
      return Response.json({ id: 'response', ...(echoed === undefined ? {} : { reasoning: { effort: echoed } }) })
    }
    const controller = new ThirdPartyController({ ctx, backend: new PiAiProviderBackend(ctx), config, catalog, fetchImpl })
    const model = () => entry.options.config.providers[family.providerId]?.models?.[0]
    const sync = async (typedKey?: string) => {
      await controller.startConnect(group, typedKey)
      await vi.waitFor(async () => expect((await controller.getGroupState(group)).job.phase).toBe('done'))
      return controller.getGroupState(group)
    }
    try {
      const initial = await sync()
      expect(initial.models[0]).toMatchObject({ contextWindow: 520_000, maxTokens: 32_000, verified: true })
      expect(model()?.reasoningEfforts).toHaveProperty('max', 'max')
      expect(catalog.get(group)?.models[0]?.relayProbe).toMatchObject({ cap: 32_000, off: true, xhigh: true, max: true })

      pass = 'partial'
      const degraded = await sync()
      expect(degraded.models[0]).toMatchObject({ contextWindow: 520_000, maxTokens: 32_000, verified: false })
      expect(degraded.models[0]?.efforts).toEqual(['off', 'low', 'medium', 'high', 'xhigh'])
      expect(model()).not.toHaveProperty('relayProbe')
      expect(degraded.models[0]).not.toHaveProperty('relayProbe')

      volatile.hiddenModels = [`${family.providerId}/${id}`]
      await controller.syncVolatileConfig()
      expect(model()).toBeUndefined()
      volatile.hiddenModels = []
      await controller.syncVolatileConfig()
      expect(model()).toMatchObject({ contextWindow: 520_000, maxTokens: 32_000 })
      expect(model()).not.toHaveProperty('relayProbe')

      pass = 'replaced-key'
      const changed = await sync('sk-other-fixture-key')
      expect(changed.models[0]?.contextWindow).toBe(272_000)
      expect(changed.models[0]?.efforts).not.toContain('off')
      expect(changed.models[0]?.efforts).not.toContain('xhigh')
    } finally {
      await controller.disposeAsync()
    }
  })
})
