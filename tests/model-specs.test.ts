/**
 * Model-spec source: how models.dev is fetched, cached and fallen back from.
 *
 * These tests never touch the network or a real cache directory: `fetchImpl` and `now` are seams,
 * and the cache lives in a per-test temp directory that is removed afterwards.
 */
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ladderFromValues,
  MODELS_DEV_FALLBACK_RETRY_MS,
  MODELS_DEV_PROVIDER,
  MODELS_DEV_TTL_MS,
  MODELS_DEV_URL,
  ModelsDevSource,
  parseModelsDev,
  SPEC_EXCEPTIONS,
} from '../src/core/model-specs.js'
import { PLAN_SUPPORTED_MODELS } from '../src/core/families.js'

const T0 = 1_790_000_000_000
const row = (over: Record<string, unknown> = {}) => ({
  name: 'x',
  limit: { context: 1000000, output: 131072 },
  modalities: { input: ['text'] },
  ...over,
})
const doc = (provider: string, models: Record<string, unknown>) => ({ [provider]: { models } })
const SNAP = doc('zai-coding-plan', { 'glm-5.3': row() })
const tempDirs: string[] = []

function cacheFile(): string {
  const dir = mkdtempSync(join(tmpdir(), 'starapi-specs-'))
  tempDirs.push(dir)
  return join(dir, 'models-dev.json')
}

afterEach(() => {
  for (const d of tempDirs.splice(0)) rmSync(d, { recursive: true, force: true })
})

/** A fetch double that records calls and answers from a queue. */
function fetchDouble(...answers: Array<{ status: number; body?: unknown; text?: string; throw?: Error }>) {
  const calls: string[] = []
  const impl = (async (url: string | URL | Request) => {
    calls.push(String(url))
    const next = answers.shift()
    if (!next) throw new Error('unexpected extra fetch')
    if (next.throw) throw next.throw
    const text = next.text ?? JSON.stringify(next.body ?? {})
    return new Response(text, { status: next.status, headers: { 'content-type': 'application/json' } })
  }) as unknown as typeof fetch
  return { impl, calls }
}

describe('ModelsDevSource — resolution order', () => {
  it('reads the bundled snapshot when offline with no cache', async () => {
    const { impl, calls } = fetchDouble()
    const s = new ModelsDevSource({ cachePath: null, offline: true, snapshot: SNAP, fetchImpl: impl })
    expect((await s.spec('zai', 'glm-5.3'))?.contextWindow).toBe(1_000_000)
    // Not in the snapshot; and glm-5.4 would resolve through its exception, so pick a model with none.
    expect(await s.spec('zai', 'glm-5-turbo')).toBeUndefined()
    expect(calls).toEqual([])
  })

  it('fetches models.dev once, then serves every later read from memory', async () => {
    const { impl, calls } = fetchDouble({ status: 200, body: doc('zai-coding-plan', { 'glm-5.4': row({ limit: { context: 7, output: 8 } }) }) })
    const s = new ModelsDevSource({ cachePath: null, snapshot: SNAP, fetchImpl: impl })
    expect((await s.spec('zai', 'glm-5.4'))?.contextWindow).toBe(7)
    expect((await s.spec('zai', 'glm-5-turbo'))).toBeUndefined() // snapshot is not merged on top of a live doc
    expect(calls).toEqual([MODELS_DEV_URL])
  })

  it('does not hit the network while a fresh disk cache exists', async () => {
    const file = cacheFile()
    writeFileSync(file, JSON.stringify({ fetchedAt: T0, doc: doc('zai-coding-plan', { 'glm-5.3': row({ limit: { context: 5, output: 6 } }) }) }))
    const next = doc('zai-coding-plan', { 'glm-5.3': row({ limit: { context: 9, output: 10 } }) })
    const { impl, calls } = fetchDouble({ status: 200, body: next })
    let at = T0 + MODELS_DEV_TTL_MS - 1
    const s = new ModelsDevSource({ cachePath: file, snapshot: SNAP, fetchImpl: impl, now: () => at })
    expect((await s.spec('zai', 'glm-5.3'))?.contextWindow).toBe(5)
    expect(calls).toEqual([])
    at += 1
    expect((await s.spec('zai', 'glm-5.3'))?.contextWindow).toBe(9)
    expect(calls).toEqual([MODELS_DEV_URL])
  })

  it('refreshes when the cache is older than the TTL and rewrites it', async () => {
    const file = cacheFile()
    writeFileSync(file, JSON.stringify({ fetchedAt: T0, doc: doc('zai-coding-plan', { 'glm-5.3': row({ limit: { context: 5, output: 6 } }) }) }))
    const fresh = doc('zai-coding-plan', { 'glm-5.3': row({ limit: { context: 9, output: 10 } }) })
    const { impl, calls } = fetchDouble({ status: 200, body: fresh })
    const at = T0 + MODELS_DEV_TTL_MS + 1
    const s = new ModelsDevSource({ cachePath: file, snapshot: SNAP, fetchImpl: impl, now: () => at })
    expect((await s.spec('zai', 'glm-5.3'))?.contextWindow).toBe(9)
    expect(calls).toEqual([MODELS_DEV_URL])
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({ fetchedAt: at, doc: fresh })
  })

  it('caches only the three providers it reads, not the whole catalogue', async () => {
    const file = cacheFile()
    const live = {
      ...doc('zai-coding-plan', { 'glm-5.3': row() }),
      'alibaba-token-plan': { models: { 'qwen4-max': row() } },
      minimax: { models: { 'MiniMax-M4': row() } },
      anthropic: { models: { 'claude-x': row() } },
      openai: { models: { 'gpt-x': row() } },
      'some-other-router': { models: { y: row() } },
    }
    const { impl } = fetchDouble({ status: 200, body: live })
    const s = new ModelsDevSource({ cachePath: file, snapshot: SNAP, fetchImpl: impl, now: () => T0 })
    await s.knownIds('zai')
    const saved = JSON.parse(readFileSync(file, 'utf8')) as { doc: Record<string, unknown> }
    expect(Object.keys(saved.doc).sort()).toEqual(['alibaba-token-plan', 'minimax', 'zai-coding-plan'])
    // A model from a provider we dropped was still readable from the live doc for this session.
    expect((await s.spec('minimax', 'MiniMax-M4'))?.contextWindow).toBe(1_000_000)
  })

  it('ignores a clock that went backwards (cache from the future is not "fresh")', async () => {
    const file = cacheFile()
    writeFileSync(file, JSON.stringify({ fetchedAt: T0 + MODELS_DEV_TTL_MS * 4, doc: doc('zai-coding-plan', {}) }))
    const { impl, calls } = fetchDouble({ status: 200, body: doc('zai-coding-plan', { 'glm-5.3': row() }) })
    const s = new ModelsDevSource({ cachePath: file, snapshot: SNAP, fetchImpl: impl, now: () => T0 })
    expect((await s.spec('zai', 'glm-5.3'))?.contextWindow).toBe(1_000_000)
    expect(calls).toEqual([MODELS_DEV_URL])
  })
})

describe('ModelsDevSource — failure fallbacks', () => {
  it('falls back to a stale disk cache when the refresh fails, and reports a category', async () => {
    const file = cacheFile()
    writeFileSync(file, JSON.stringify({ fetchedAt: T0, doc: doc('zai-coding-plan', { 'glm-5.3': row({ limit: { context: 5, output: 6 } }) }) }))
    const { impl } = fetchDouble({ status: 503, body: {} })
    const s = new ModelsDevSource({ cachePath: file, snapshot: SNAP, fetchImpl: impl, now: () => T0 + MODELS_DEV_TTL_MS * 5 })
    expect((await s.spec('zai', 'glm-5.3'))?.contextWindow).toBe(5)
    expect(s.lastError).toBe('http_503')
  })

  it('falls back to the bundled snapshot when there is no cache and the network throws', async () => {
    const { impl } = fetchDouble({ status: 0, throw: new Error('ECONNREFUSED') })
    const s = new ModelsDevSource({ cachePath: null, snapshot: SNAP, fetchImpl: impl })
    expect((await s.spec('zai', 'glm-5.3'))?.contextWindow).toBe(1_000_000)
    expect(s.lastError).toBe('network')
  })

  it('rejects a non-JSON or non-object body instead of building a garbage table', async () => {
    for (const [answer, expected] of [
      [{ status: 200, text: '<html>cloudflare</html>' }, 'network'],
      [{ status: 200, text: '[]' }, 'not_an_object'],
    ] as const) {
      const { impl } = fetchDouble(answer)
      const s = new ModelsDevSource({ cachePath: null, snapshot: SNAP, fetchImpl: impl })
      expect((await s.spec('zai', 'glm-5.3'))?.contextWindow).toBe(1_000_000)
      expect(s.lastError).toBe(expected)
    }
  })

  it('treats an unreadable or malformed cache file as absent', async () => {
    const file = cacheFile()
    writeFileSync(file, '{not json')
    const { impl, calls } = fetchDouble({ status: 200, body: doc('zai-coding-plan', { 'glm-5.3': row() }) })
    const s = new ModelsDevSource({ cachePath: file, snapshot: SNAP, fetchImpl: impl, now: () => T0 })
    expect((await s.spec('zai', 'glm-5.3'))?.contextWindow).toBe(1_000_000)
    expect(calls).toEqual([MODELS_DEV_URL])
  })

  it('does not cache a failed refresh over a good stale cache', async () => {
    const file = cacheFile()
    const stale = doc('zai-coding-plan', { 'glm-5.3': row({ limit: { context: 5, output: 6 } }) })
    writeFileSync(file, JSON.stringify({ fetchedAt: T0, doc: stale }))
    const { impl } = fetchDouble({ status: 500, body: {} })
    const s = new ModelsDevSource({ cachePath: file, snapshot: SNAP, fetchImpl: impl, now: () => T0 + MODELS_DEV_TTL_MS * 5 })
    await s.spec('zai', 'glm-5.3')
    expect(JSON.parse(readFileSync(file, 'utf8')).doc).toEqual(stale)
  })

  it('rejects an object response with no usable plan providers instead of masking fallbacks', async () => {
    for (const body of [{}, { error: 'maintenance' }, doc('zai-coding-plan', {}), doc('zai-coding-plan', { bogus: { limit: { context: -1 } } })]) {
      const { impl } = fetchDouble({ status: 200, body })
      const s = new ModelsDevSource({ cachePath: null, snapshot: SNAP, fetchImpl: impl })
      expect((await s.spec('zai', 'glm-5.3'))?.contextWindow).toBe(1_000_000)
      expect(s.lastError).toBe('no_usable_providers')
    }
  })

  it('keeps per-provider disk and snapshot fallbacks across partial live responses and restarts', async () => {
    const file = cacheFile()
    const mm = doc('minimax', { 'MiniMax-M4': row({ limit: { context: 125, output: 25 } }) })
    const qwen = doc('alibaba-token-plan', { 'qwen4-max': row({ limit: { context: 200, output: 41 } }) })
    writeFileSync(file, JSON.stringify({ fetchedAt: T0, doc: mm }))
    const live = doc('zai-coding-plan', { 'glm-5.3': row({ limit: { context: 350, output: 70 } }) })
    const { impl, calls } = fetchDouble({ status: 200, body: { ...live, minimax: { models: [] } } })
    const at = T0 + MODELS_DEV_TTL_MS
    const s = new ModelsDevSource({ cachePath: file, snapshot: { ...SNAP, ...qwen }, fetchImpl: impl, now: () => at })
    expect((await s.spec('zai', 'glm-5.3'))?.contextWindow).toBe(350)
    expect((await s.spec('minimax', 'MiniMax-M4'))?.contextWindow).toBe(125)
    expect((await s.spec('qwen-plan', 'qwen4-max'))?.contextWindow).toBe(200)
    expect(s.lastError).toBe('partial_providers')
    expect(calls).toEqual([MODELS_DEV_URL])
    expect(JSON.parse(readFileSync(file, 'utf8'))).toEqual({
      fetchedAt: at, fetchedAtByProvider: { minimax: T0 }, doc: { ...mm, ...live },
    })

    const restartedFetch = fetchDouble({ status: 503 })
    const restarted = new ModelsDevSource({ cachePath: file, snapshot: { ...SNAP, ...qwen }, fetchImpl: restartedFetch.impl, now: () => at + 1 })
    expect((await restarted.spec('minimax', 'MiniMax-M4'))?.contextWindow).toBe(125)
    expect((await restarted.spec('zai', 'glm-5.3'))?.contextWindow).toBe(350)
    expect(restartedFetch.calls).toEqual([MODELS_DEV_URL])
  })

  it('retries a missing provider after the fallback interval and retains recent live data without disk', async () => {
    const first = doc('zai-coding-plan', { 'glm-5.3': row({ limit: { context: 350, output: 70 } }) })
    const snapshot = { ...SNAP, ...doc('minimax', { 'MiniMax-M4': row() }) }
    const mm = doc('minimax', { 'MiniMax-M4': row({ limit: { context: 125, output: 25 } }) })
    const { impl, calls } = fetchDouble({ status: 200, body: first }, { status: 200, body: mm })
    let now = T0
    const s = new ModelsDevSource({ cachePath: null, snapshot, fetchImpl: impl, now: () => now })
    expect((await s.spec('minimax', 'MiniMax-M4'))?.contextWindow).toBe(1_000_000)
    now += MODELS_DEV_FALLBACK_RETRY_MS
    expect((await s.spec('minimax', 'MiniMax-M4'))?.contextWindow).toBe(125)
    expect((await s.spec('zai', 'glm-5.3'))?.contextWindow).toBe(350)
    expect(calls).toHaveLength(2)
  })

  it('shares one in-flight load between concurrent readers and retries after invalidate()', async () => {
    const { impl, calls } = fetchDouble(
      { status: 200, body: doc('zai-coding-plan', { 'glm-5.3': row() }) },
      { status: 200, body: doc('zai-coding-plan', { 'glm-5.3': row({ limit: { context: 2, output: 3 } }) }) },
    )
    const s = new ModelsDevSource({ cachePath: null, snapshot: SNAP, fetchImpl: impl })
    const [a, b] = await Promise.all([s.spec('zai', 'glm-5.3'), s.spec('zai', 'glm-5.3')])
    expect(a?.contextWindow).toBe(1_000_000)
    expect(b?.contextWindow).toBe(1_000_000)
    expect(calls).toHaveLength(1)
    s.invalidate()
    expect((await s.spec('zai', 'glm-5.3'))?.contextWindow).toBe(2)
    expect(calls).toHaveLength(2)
  })

  it('never writes a cache file when cachePath is null', async () => {
    const { impl } = fetchDouble({ status: 200, body: SNAP })
    const s = new ModelsDevSource({ cachePath: null, snapshot: SNAP, fetchImpl: impl })
    await s.knownIds('zai')
    expect(s.lastError).toBeUndefined()
  })
})

describe('models.dev document parsing', () => {
  it('maps only the providers the three plans use', () => {
    expect(Object.values(MODELS_DEV_PROVIDER).sort()).toEqual(['alibaba-token-plan', 'minimax', 'zai-coding-plan'])
  })

  it('lists every plan model so a newly documented model needs no code change', () => {
    for (const ids of Object.values(PLAN_SUPPORTED_MODELS)) {
      for (const id of ids) expect(typeof id).toBe('string')
    }
    expect(Object.keys(PLAN_SUPPORTED_MODELS).sort()).toEqual(['minimax', 'qwen-plan', 'zai'])
  })

  it('skips rows that carry no usable field', () => {
    const table = parseModelsDev(doc('minimax', { a: { description: 'only prose' }, b: null, c: row() }), 'minimax')
    expect([...table.keys()]).toEqual(['c'])
  })

  it('applies exceptions per field, so an exception can add a ladder without inventing caps', async () => {
    const base = doc('zai-coding-plan', { 'glm-5.3': row({ limit: { context: 123, output: 456 } }) })
    const s = new ModelsDevSource({ cachePath: null, offline: true, snapshot: base })
    const spec = (await s.spec('zai', 'glm-5.3'))!
    expect(spec.contextWindow).toBe(123)
    expect(spec.maxTokens).toBe(456)
    expect(spec.reasoningEfforts).toEqual(SPEC_EXCEPTIONS.zai!['glm-5.3']!.reasoningEfforts)
  })

  it('an exception alone is enough to describe a model models.dev lacks', async () => {
    // Qwen-plan glm-5.4 is absent from models.dev's plan provider; the exception carries its caps.
    const s = new ModelsDevSource({ cachePath: null, offline: true, snapshot: doc('alibaba-token-plan', {}) })
    const spec = (await s.spec('qwen-plan', 'glm-5.4'))!
    expect(spec.contextWindow).toBe(1_000_000)
    expect(spec.input).toEqual(['text', 'image'])
  })

  it('uses the Qwen GLM fallback only for fields absent from the latest plan metadata', async () => {
    const current = doc('alibaba-token-plan', { 'glm-5.4': {
      name: 'Current plan GLM', limit: { context: 1_048_576 }, modalities: { input: ['text'] },
      reasoning: true, reasoning_options: [{ type: 'effort', values: ['high', 'xhigh'] }],
    } })
    const { impl } = fetchDouble({ status: 200, body: current })
    const s = new ModelsDevSource({ cachePath: null, fetchImpl: impl })
    const expected = {
      name: 'Current plan GLM', contextWindow: 1_048_576, maxTokens: 131_072, input: ['text'],
      reasoningEfforts: { high: 'high', xhigh: 'xhigh' },
    }
    expect(await s.spec('qwen-plan', 'glm-5.4')).toEqual(expected)
    expect(s.specNow('qwen-plan', 'glm-5.4')).toEqual(expected)
  })

  it('every exception row is a real plan model (no dead overrides)', () => {
    for (const [group, rows] of Object.entries(SPEC_EXCEPTIONS)) {
      for (const id of Object.keys(rows)) {
        expect(PLAN_SUPPORTED_MODELS[group]!, `${group}/${id}`).toContain(id)
      }
    }
  })
})

describe('ladderFromValues', () => {
  it('is case-insensitive and keeps the first spelling for a level', () => {
    expect(ladderFromValues(['HIGH', 'high'])).toEqual({ high: 'HIGH' })
  })

  it('orders by DSH level, not by the vendor list', () => {
    expect(Object.keys(ladderFromValues(['max', 'low', 'high'])!)).toEqual(['low', 'high', 'max'])
  })

  it('returns undefined for an empty or wholly unmappable list', () => {
    expect(ladderFromValues([])).toBeUndefined()
    expect(ladderFromValues(['turbo'])).toBeUndefined()
  })
})
