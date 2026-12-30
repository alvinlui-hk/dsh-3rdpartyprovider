import { describe, expect, it } from 'vitest'
import {
  GROK_MODELS_URL,
  buildGrokModelEntry,
  fetchGrokCatalog,
  mergeGrokModelDetail,
  parseGrokModels,
} from '../src/core/grok.js'

describe('Grok catalog discovery', () => {
  // A hypothetical future ID, not a claim that xAI currently serves it.
  const future = 'grok-4.8'
  const futureAlias = `${future}-latest`

  it('accepts explicit text outputs/capabilities without pricing and does not register aliases twice', () => {
    const { models, skipped } = parseGrokModels({ data: [
      { id: futureAlias, completion_text_token_price: 10_000 },
      {
        id: future, aliases: [future, futureAlias], completion_text_token_price: null,
        input_modalities: ['text', 'image'], output_modalities: ['text'],
      },
      { id: future, completion_text_token_price: 20_000 },
      { id: 'grok-preview', capabilities: { reasoning_effort: ['high'] } },
      { id: 'grok-nonlanguage', output_modalities: ['audio'], completion_text_token_price: 10_000 },
      { id: 'grok-unsupported-input', input_modalities: ['audio'], output_modalities: ['text'] },
      { id: 'grok-voice-new', completion_text_token_price: 10_000 },
      { id: 'grok-metadata-only', input_modalities: ['text'], completion_text_token_price: false },
    ] })

    expect(models.map(({ id }) => id)).toEqual([future, 'grok-preview'])
    expect(models[0]).toMatchObject({ name: 'Grok 4.8', input: ['text', 'image'], pricing: {} })
    expect(skipped).toEqual(['grok-nonlanguage', 'grok-unsupported-input', 'grok-voice-new', 'grok-metadata-only'])
  })

  it('uses same-catalog details to confirm sparse advertised IDs and excludes non-chat or unconfirmed IDs', async () => {
    const calls: string[] = []
    const fetchImpl: typeof fetch = async (url, options) => {
      const uri = String(url)
      calls.push(uri)
      expect(new Headers(options?.headers).get('authorization')).toBe('Bearer test-grant')
      if (uri === GROK_MODELS_URL) return Response.json({ data: [
        { id: future, completion_text_token_price: null },
        { id: 'grok-4.7', completion_text_token_price: 60_000 },
        { id: 'grok-imagine-preview' },
        { id: 'unknown', context_length: 123_000, input_modalities: ['text'] },
        { id: 'unexpected-output', completion_text_token_price: 10_000 },
      ] })
      if (uri === `${GROK_MODELS_URL}/${future}`) return Response.json({
        context_length: 777_777,
        output_modalities: ['text'], input_modalities: ['text', 'image'],
        prompt_text_token_price: 20_000,
        capabilities: { max_output_tokens: 50_000, reasoning_effort: ['low', 'xhigh', 'future-tier'] },
      })
      if (uri === `${GROK_MODELS_URL}/unexpected-output`) return Response.json({ output_modalities: ['image'] })
      return new Response(null, { status: 503 })
    }

    const { entries, skipped } = await fetchGrokCatalog('test-grant', fetchImpl)
    expect(entries).toEqual([
      {
        id: future, name: 'Grok 4.8', contextWindow: 777_777, maxTokens: 50_000,
        input: ['text', 'image'], reasoningEfforts: { low: 'low', xhigh: 'xhigh' }, pricing: { input: 2 },
      },
      { id: 'grok-4.7', name: 'Grok 4.7', input: ['text'], pricing: { output: 6 } },
    ])
    expect(skipped).toEqual(['grok-imagine-preview', 'unknown', 'unexpected-output'])
    expect(calls).toHaveLength(5)
    expect(calls).not.toContain(`${GROK_MODELS_URL}/grok-imagine-preview`)
  })

  it('does not probe or reinsert an absent model even if it appeared on a prior sync', async () => {
    const previous = [buildGrokModelEntry({ id: future, name: 'old', input: ['text'], pricing: {} })]
    const calls: string[] = []
    const fetchImpl: typeof fetch = async (url) => {
      const uri = String(url)
      calls.push(uri)
      if (uri === GROK_MODELS_URL) return Response.json({ data: [
        { id: 'grok-4.7', aliases: ['grok-4.7-latest'], completion_text_token_price: 60_000 },
      ] })
      return Response.json({})
    }

    const { entries } = await fetchGrokCatalog('test-grant', fetchImpl, undefined, undefined, previous)
    expect(entries.map(({ id }) => id)).toEqual(['grok-4.7'])
    expect(calls).toEqual([GROK_MODELS_URL, `${GROK_MODELS_URL}/grok-4.7`])
  })

  it('preserves previously synced aliases and only deduplicates using confirmed canonical chat models', async () => {
    const thirdAlias = 'another-latest'
    const payload = { data: [
      { id: future, output_modalities: ['text'], aliases: [futureAlias, thirdAlias] },
      { id: futureAlias, completion_text_token_price: 10_000 },
      { id: thirdAlias, completion_text_token_price: 10_000 },
      { id: 'independent', completion_text_token_price: 10_000 },
      { id: 'grok-voice', aliases: ['independent'], output_modalities: ['audio'] },
      { id: 'ambiguous', aliases: ['independent'] },
    ] }
    const previous = [futureAlias, 'ambiguous'].map((id) => buildGrokModelEntry({
      id, name: id, input: ['text'], pricing: {},
    }))
    const fetchImpl: typeof fetch = async (url) => Response.json(String(url) === GROK_MODELS_URL ? payload : {})

    expect(parseGrokModels(payload).models.map(({ id }) => id)).toEqual([future, 'independent'])
    const { entries, skipped } = await fetchGrokCatalog('test-grant', fetchImpl, undefined, undefined, previous)
    expect(entries.map(({ id }) => id)).toEqual([future, futureAlias, 'independent', 'ambiguous'])
    expect(skipped).toEqual(['grok-voice'])
  })

  it('uses positive detail context and output limits, then list, then stored metadata', () => {
    const listed = parseGrokModels({ data: [{
      id: future, output_modalities: ['text'], context_length: 500_000,
      capabilities: { max_output_tokens: 40_000, reasoning_effort: ['low', 'high'] },
    }] }).models[0]!
    const previous = buildGrokModelEntry({
      ...listed, contextWindow: 400_000, maxTokens: 30_000, efforts: ['low', 'medium'],
    })

    expect(mergeGrokModelDetail(listed, { context_length: '600000', max_tokens: 50_000 }, previous))
      .toMatchObject({ contextWindow: 600_000, maxTokens: 50_000 })
    expect(mergeGrokModelDetail(listed, { context_length: true, max_tokens: '0' }, previous))
      .toMatchObject({ contextWindow: 500_000, maxTokens: 40_000 })
    const sparse = parseGrokModels({ data: [{ id: future, output_modalities: ['text'] }] }).models[0]!
    expect(mergeGrokModelDetail(sparse, undefined, previous)).toMatchObject({
      contextWindow: 400_000, maxTokens: 30_000, efforts: ['low', 'medium'],
    })
  })

  it('preserves supported tiers on sparse/unknown metadata, while respecting explicit disablement', () => {
    const listed = parseGrokModels({ data: [{
      id: future, output_modalities: ['text'],
      capabilities: { reasoning_effort: ['low', 'high'], default_reasoning_effort: 'high' },
    }] }).models[0]!
    const previous = buildGrokModelEntry({ ...listed, efforts: ['none', 'low', 'high'] })
    const unknown = { capabilities: { reasoning_effort: ['future-tier', null] } }
    const sparse = parseGrokModels({ data: [{
      id: future, output_modalities: ['text'], capabilities: { reasoning_effort: ['future-tier'] },
    }] }).models[0]!

    expect(buildGrokModelEntry(mergeGrokModelDetail(listed, unknown, previous)).reasoningEfforts)
      .toEqual({ low: 'low', high: 'high' })
    expect(buildGrokModelEntry(mergeGrokModelDetail(sparse, unknown, previous)).reasoningEfforts)
      .toEqual({ off: 'none', low: 'low', high: 'high' })
    for (const value of [false, []]) {
      const disabled = mergeGrokModelDetail(listed, { capabilities: { reasoning_effort: value } }, previous)
      expect(disabled.efforts).toEqual([])
      expect(disabled.defaultEffort).toBeUndefined()
      expect(buildGrokModelEntry(disabled).reasoningEfforts).toBe(false)
      const disabledList = parseGrokModels({ data: [{
        id: future, output_modalities: ['text'], capabilities: { reasoning_effort: value },
      }] }).models[0]!
      expect(buildGrokModelEntry(mergeGrokModelDetail(disabledList, unknown, previous)).reasoningEfforts).toBe(false)
    }
  })

  it('omits unknown effort metadata but keeps an explicit disablement across a sparse re-sync', () => {
    const sparse = parseGrokModels({ data: [{ id: future, output_modalities: ['text'] }] }).models[0]!
    const unknown = { capabilities: { reasoning_effort: ['future-tier'] } }
    expect(buildGrokModelEntry(mergeGrokModelDetail(sparse, unknown))).not.toHaveProperty('reasoningEfforts')
    expect(buildGrokModelEntry({ ...sparse, efforts: ['future-tier'] })).not.toHaveProperty('reasoningEfforts')
    const unverifiedCache = { ...buildGrokModelEntry(sparse), reasoningEfforts: {} }
    expect(buildGrokModelEntry(mergeGrokModelDetail(sparse, unknown, unverifiedCache)))
      .not.toHaveProperty('reasoningEfforts')

    const disabled = buildGrokModelEntry(mergeGrokModelDetail(sparse, { capabilities: { reasoning_effort: false } }))
    expect(disabled.reasoningEfforts).toBe(false)
    expect(buildGrokModelEntry(mergeGrokModelDetail(sparse, unknown, disabled)).reasoningEfforts).toBe(false)
    const updated = mergeGrokModelDetail(sparse, { capabilities: { reasoning_effort: ['low'] } }, disabled)
    expect(buildGrokModelEntry(updated).reasoningEfforts).toEqual({ low: 'low' })
  })
})
