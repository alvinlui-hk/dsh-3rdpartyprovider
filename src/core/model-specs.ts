/**
 * Model capability specs (context window, max output, input modalities, thinking-level ladder).
 *
 * Where a spec comes from, in priority order — a higher layer wins and a lower one never overrides:
 *
 * 1. **The user's own route entry.** Anything they authored (or that pi-ai already describes) is
 *    never touched. That is the same append-only promise the scan itself keeps.
 * 2. **Measured exceptions** (`SPEC_EXCEPTIONS`). A handful of rows where a live probe proved the
 *    community data wrong or incomplete.
 * 3. **models.dev** (https://models.dev/api.json) — a public, daily-updated catalogue that already
 *    carries the three coding-plan providers, with `reasoning_options.effort` per model. Read online
 *    with a 24h disk cache, and shipped as a snapshot so an offline install still gets specs.
 * 4. Nothing. A model no layer knows stays a bare `{ id }`; specs are never guessed.
 *
 * Why models.dev and not the bundled pi-ai catalogue: DSH ships pi-ai as a fixed dependency, so we
 * cannot update it, and on 2026-12-09 the installed copy (1.3.0) did not even list `qwen4-max`,
 * `MiniMax-M4` or `glm-5.4`. models.dev lists all three. Where both catalogues have a row, their
 * context/output values agree, so nothing is lost by preferring the one we can refresh.
 *
 * Effort ladders list only levels that behave **differently** (the models.dev convention), not every
 * value an API merely accepts: several vendors return 200 for anything and silently map it.
 */
import { readFile } from 'node:fs/promises'
import { writeAtomicText } from '../storage/atomic-json.js'
import { PLAN_SUPPORTED_MODELS } from './families.js'
import type { StoredModelLike } from './families.js'

/* ── public types ─────────────────────────────────────────────────────────────── */

export type SpecGroupId = 'qwen-plan' | 'zai' | 'minimax'

/** The models.dev provider id that describes each plan. */
export const MODELS_DEV_PROVIDER: Readonly<Record<SpecGroupId, string>> = {
  'qwen-plan': 'alibaba-token-plan',
  zai: 'zai-coding-plan',
  minimax: 'minimax',
}

export type EffortLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max'

/** A resolved spec, before it is shaped into a route entry. */
export interface ModelSpec {
  name?: string
  contextWindow?: number
  maxTokens?: number
  input?: Array<'text' | 'image'>
  /** DSH effort level → value sent to the API. */
  reasoningEfforts?: Partial<Record<EffortLevel, string>>
}

export interface ModelSpecSource {
  /** ids this source can describe right now; used for "fill N models" counts and by tests. */
  knownIds(groupId: SpecGroupId): Promise<readonly string[]>
  spec(groupId: SpecGroupId, modelId: string): Promise<ModelSpec | undefined>
}

/* ── shaping helpers ──────────────────────────────────────────────────────────── */

const LEVELS: readonly EffortLevel[] = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max']

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** `ultra` and friends are real API values but DSH's picker has no level above `max`. */
function toLevel(value: unknown): EffortLevel | undefined {
  if (typeof value !== 'string') return undefined
  const v = value.toLowerCase()
  if (v === 'none' || v === 'off') return 'off'
  return (LEVELS as readonly string[]).includes(v) ? (v as EffortLevel) : undefined
}

/**
 * Turn a vendor's list of effort values into a DSH ladder.
 *
 * Levels keep their order (off, minimal, low … max) rather than the vendor's, and an unmappable
 * value is dropped. `none`/`off` is exposed as the `off` level and sent back as the vendor's own
 * spelling.
 */
export function ladderFromValues(values: readonly unknown[]): NonNullable<ModelSpec['reasoningEfforts']> | undefined {
  // Insert in DSH order regardless of how the vendor lists them, so the picker is always sorted.
  const picked = new Map<EffortLevel, string>()
  for (const raw of values) {
    const level = toLevel(raw)
    if (level === undefined || picked.has(level)) continue
    picked.set(level, typeof raw === 'string' ? raw : String(raw))
  }
  // `dsh-llm-pi-ai` rejects `reasoningEfforts` offering no thinking level beyond `off`.
  if (![...picked.keys()].some((k) => k !== 'off')) return undefined
  const out: Partial<Record<EffortLevel, string>> = {}
  for (const level of LEVELS) {
    const v = picked.get(level)
    if (v !== undefined) out[level] = v
  }
  return out
}

function positiveInt(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function modalities(value: unknown): Array<'text' | 'image'> | undefined {
  if (!Array.isArray(value)) return undefined
  const out: Array<'text' | 'image'> = []
  for (const m of value) {
    // DSH route entries only model text/image; video/pdf are not something a chat request can use here.
    if ((m === 'text' || m === 'image') && !out.includes(m)) out.push(m)
  }
  return out.length > 0 ? out : undefined
}

/**
 * Build the route entry for a bare `{ id }` row. `id` always comes from the row, never from the
 * data, so a bad catalogue row cannot re-key a model.
 */
export function entryFromSpec(modelId: string, spec: ModelSpec): StoredModelLike {
  return {
    ...(typeof spec.name === 'string' && spec.name.length > 0 ? { name: spec.name } : {}),
    ...(spec.contextWindow !== undefined ? { contextWindow: spec.contextWindow } : {}),
    ...(spec.maxTokens !== undefined ? { maxTokens: spec.maxTokens } : {}),
    ...(spec.input !== undefined ? { input: [...spec.input] } : {}),
    ...(spec.reasoningEfforts !== undefined ? { reasoningEfforts: { ...spec.reasoningEfforts } } : {}),
    id: modelId,
  }
}

/* ── models.dev document ──────────────────────────────────────────────────────── */

interface ModelsDevModel {
  name?: unknown
  limit?: { context?: unknown; output?: unknown }
  modalities?: { input?: unknown }
  reasoning?: unknown
  reasoning_options?: unknown
  status?: unknown
}

/** Parse one models.dev model row. Returns undefined when the row carries nothing usable. */
export function specFromModelsDev(row: unknown): ModelSpec | undefined {
  if (row === null || typeof row !== 'object') return undefined
  const m = row as ModelsDevModel
  const contextWindow = positiveInt(m.limit?.context)
  const maxTokens = positiveInt(m.limit?.output)
  const input = modalities(m.modalities?.input)
  // Only a reasoning model gets a ladder; a non-reasoning row with a stale options blob must not.
  // Match `type === 'effort'` explicitly (like scripts/update-model-specs.mjs) so non-effort option
  // descriptors (e.g. budget/format) in live models.dev responses are never mistaken for effort tiers.
  const options = m.reasoning === true && Array.isArray(m.reasoning_options) ? m.reasoning_options : []
  const optionObjects = options.filter(
    (o): o is { type?: unknown; values?: unknown } => o !== null && typeof o === 'object',
  )
  const effortDescriptor =
    optionObjects.find((o) => o.type === 'effort' && Array.isArray(o.values) && o.values.length > 0)
    ?? optionObjects.find((o) => o.type === undefined && Array.isArray(o.values) && o.values.length > 0)
  const effort = effortDescriptor?.values
  const reasoningEfforts = Array.isArray(effort) ? ladderFromValues(effort) : undefined
  if (contextWindow === undefined && maxTokens === undefined && input === undefined && reasoningEfforts === undefined) {
    return undefined
  }
  return {
    ...(typeof m.name === 'string' && m.name.length > 0 ? { name: m.name } : {}),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    ...(input !== undefined ? { input } : {}),
    ...(reasoningEfforts !== undefined ? { reasoningEfforts } : {}),
  }
}

/** Read the `{ providerId: { models: { id: row } } }` document; tolerant of a missing provider. */
export function parseModelsDev(
  doc: unknown,
  providerId: string,
): ReadonlyMap<string, ModelSpec> {
  const out = new Map<string, ModelSpec>()
  if (!isRecord(doc)) return out
  const provider = doc[providerId]
  const models = isRecord(provider) ? provider.models : undefined
  if (!isRecord(models)) return out
  for (const [id, row] of Object.entries(models)) {
    const spec = specFromModelsDev(row)
    if (spec) out.set(id, spec)
  }
  return out
}

/* ── measured exceptions ──────────────────────────────────────────────────────── */

/**
 * Rows where a live probe on 2026-12-09 proved models.dev wrong or incomplete. Field-level: an
 * exception may override one field and leave the rest to models.dev.
 *
 * - **Z.ai `xhigh`** — models.dev lists low/high/max. On glm-5.4, reasoning tokens were 18 (high),
 *   25 (xhigh), 40 (max): `xhigh` is a real, distinct step and is added.
 * - **MiniMax `minimal`** — models.dev starts at low. A probe returned HTTP 400 for `none` but a
 *   thinking block for `minimal`, with tokens rising minimal → max (49 → 73 on M4).
 * - **Qwen plan `glm-5.4`** — absent from models.dev's plan provider, but present on the plan and
 *   on QwenCloud; its caps are the same as every other GLM row (1M / 131072, vision).
 *
 * NOT exceptions: the API's *accepted* set. Qwen lists up to eight values per model, but accepting
 * a value is not the same as behaving differently for it, so those rows follow models.dev.
 */
export const SPEC_EXCEPTIONS: Readonly<Record<SpecGroupId, Readonly<Record<string, Partial<ModelSpec>>>>> = {
  zai: {
    'glm-5.4': { reasoningEfforts: { low: 'low', high: 'high', xhigh: 'xhigh', max: 'max' } },
    'glm-5.3': { reasoningEfforts: { low: 'low', high: 'high', xhigh: 'xhigh', max: 'max' } },
    'glm-5.3-flash': { reasoningEfforts: { low: 'low', high: 'high', xhigh: 'xhigh', max: 'max' } },
  },
  minimax: {
    'MiniMax-M4': { reasoningEfforts: { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } },
    'MiniMax-M3.1-Flash': { reasoningEfforts: { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' } },
  },
  'qwen-plan': {
    'glm-5.4': { name: 'GLM-5.4', contextWindow: 1_000_000, maxTokens: 131_072, input: ['text', 'image'], reasoningEfforts: { low: 'low', high: 'high', max: 'max' } },
  },
}

/* ── the source ───────────────────────────────────────────────────────────────── */

export const MODELS_DEV_URL = 'https://models.dev/api.json'
export const MODELS_DEV_TTL_MS = 24 * 60 * 60 * 1000
export const MODELS_DEV_FALLBACK_RETRY_MS = 5 * 60 * 1000
export const MODELS_DEV_TIMEOUT_MS = 15_000
export const MODELS_DEV_MAX_BYTES = 32 * 1024 * 1024

interface CacheEnvelope {
  fetchedAt: number
  doc: unknown
}

/** Keep only the providers any plan reads, so the disk cache stays a few KB instead of ~7 MB. */
function pickProviders(doc: unknown): unknown {
  if (!isRecord(doc)) return doc
  const out: Record<string, unknown> = {}
  for (const providerId of new Set(Object.values(MODELS_DEV_PROVIDER))) {
    if (Object.hasOwn(doc, providerId)) out[providerId] = doc[providerId]
  }
  return out
}

export interface ModelsDevSourceOptions {
  /** Null disables the disk cache. */
  cachePath?: string | null
  /**
   * Never touch the network: resolve from a fresh disk cache if there is one, else the bundled
   * snapshot. Tests use this so an assertion can never depend on what models.dev serves today.
   */
  offline?: boolean
  fetchImpl?: typeof fetch
  /** Test seam. */
  now?: () => number
  /** Bundled snapshot, `{ [providerId]: { models: {…} } }`. */
  snapshot?: unknown
}

/**
 * models.dev-backed source. Resolution never throws for a missing row: a model the catalogue does
 * not know is simply "unknown", and the caller leaves the route entry bare.
 */
function hasCoreMetadata(spec: Partial<ModelSpec> | undefined): boolean {
  if (!spec) return false
  return spec.contextWindow !== undefined || spec.maxTokens !== undefined || spec.input !== undefined
}

export class ModelsDevSource implements ModelSpecSource {
  private readonly _options: ModelsDevSourceOptions
  private _tables: ReadonlyMap<SpecGroupId, ReadonlyMap<string, ModelSpec>> | undefined
  private _loading: Promise<void> | undefined
  private _lastError: string | undefined
  private _loadedAt: number | undefined
  private _fromFallback = false

  constructor(options: ModelsDevSourceOptions = {}) {
    this._options = options
  }

  /** Last refresh failure (redacted to a category), for diagnostics. Never contains response bodies. */
  get lastError(): string | undefined {
    return this._lastError
  }

  /** Drop the in-memory tables so the next read re-resolves the cache/snapshot. */
  invalidate(): void {
    this._tables = undefined
    this._loading = undefined
    this._loadedAt = undefined
    this._fromFallback = false
  }

  /** True once a table (live, cached or snapshot) is in memory and reads answer synchronously. */
  get loaded(): boolean {
    return this._tables !== undefined
  }

  private _needsRefresh(): boolean {
    if (!this._tables) return true
    if (this._options.offline || this._loadedAt === undefined) return false
    const now = (this._options.now ?? Date.now)()
    const ttl = this._fromFallback ? MODELS_DEV_FALLBACK_RETRY_MS : MODELS_DEV_TTL_MS
    return now - this._loadedAt >= ttl || now < this._loadedAt
  }

  /**
   * Start loading without waiting. Used by read paths that must never block on the network (the
   * settings page counts fillable rows on every refresh): they answer from whatever is loaded and
   * pick the real numbers up on the next refresh.
   */
  warm(): void {
    if (!this._needsRefresh()) return
    void this._ensureLoaded().catch(() => undefined)
  }

  /**
   * Answer only from memory. Returns `undefined` when nothing is loaded yet, so a caller can tell
   * "not known yet" apart from "known to be absent" and avoid reporting a false zero.
   */
  specNow(groupId: SpecGroupId, modelId: string): ModelSpec | undefined | 'not-loaded' {
    if (!this._tables) return 'not-loaded'
    const base = this._tables.get(groupId)?.get(modelId)
    const ex = SPEC_EXCEPTIONS[groupId]?.[modelId]
    if (!base && !ex) return undefined
    if (!base && !hasCoreMetadata(ex)) return undefined
    return { ...base, ...ex }
  }

  async knownIds(groupId: SpecGroupId): Promise<readonly string[]> {
    const table = await this._table(groupId)
    const ids = new Set<string>(table.keys())
    for (const [id, ex] of Object.entries(SPEC_EXCEPTIONS[groupId] ?? {})) {
      if (table.has(id) || hasCoreMetadata(ex)) ids.add(id)
    }
    return [...ids]
  }

  async spec(groupId: SpecGroupId, modelId: string): Promise<ModelSpec | undefined> {
    const table = await this._table(groupId)
    const base = table.get(modelId)
    const ex = SPEC_EXCEPTIONS[groupId]?.[modelId]
    if (!base && !ex) return undefined
    if (!base && !hasCoreMetadata(ex)) return undefined
    return { ...base, ...ex }
  }

  private async _table(groupId: SpecGroupId): Promise<ReadonlyMap<string, ModelSpec>> {
    await this._ensureLoaded()
    return this._tables!.get(groupId) ?? new Map<string, ModelSpec>()
  }

  private async _ensureLoaded(): Promise<void> {
    if (!this._needsRefresh()) return
    this._loading ??= this._load().finally(() => {
      this._loading = undefined
    })
    await this._loading
  }

  private _build(doc: unknown, fromFallback = false): void {
    this._tables = new Map<SpecGroupId, ReadonlyMap<string, ModelSpec>>(
      (Object.keys(MODELS_DEV_PROVIDER) as SpecGroupId[]).map((g) => [g, parseModelsDev(doc, MODELS_DEV_PROVIDER[g])]),
    )
    this._loadedAt = (this._options.now ?? Date.now)()
    this._fromFallback = fromFallback
  }

  private async _load(): Promise<void> {
    const now = this._options.now ?? Date.now
    const { cachePath } = this._options
    // 1. A fresh enough disk cache wins: no network at all.
    if (cachePath) {
      const cached = await this._readCache(cachePath, now())
      if (cached) {
        this._build(cached, false)
        return
      }
    }
    // 2. Refresh from models.dev (skipped when offline).
    if (!this._options.offline) {
      const doc = await this._fetchDoc()
      if (doc !== undefined) {
        this._build(doc, false)
        // Cache only the three providers we read, not the whole ~7 MB catalogue.
        if (cachePath) await this._writeCache(cachePath, pickProviders(doc)).catch(() => undefined)
        return
      }
    }
    // 3. Fall back to anything we have: a stale disk cache, else the bundled snapshot.
    if (cachePath) {
      const stale = await this._readCache(cachePath, undefined)
      if (stale) {
        this._build(stale, !this._options.offline)
        return
      }
    }
    this._build(this._options.snapshot ?? null, !this._options.offline)
  }

  private async _fetchDoc(): Promise<unknown> {
    const fetchImpl = this._options.fetchImpl ?? fetch
    try {
      const response = await fetchImpl(MODELS_DEV_URL, {
        headers: { accept: 'application/json' },
        signal: AbortSignal.timeout(MODELS_DEV_TIMEOUT_MS),
        redirect: 'error',
      })
      if (!response.ok) {
        this._lastError = `http_${response.status}`
        return undefined
      }
      const declaredBytes = Number.parseInt(response.headers?.get?.('content-length') ?? '', 10)
      if (Number.isSafeInteger(declaredBytes) && declaredBytes > MODELS_DEV_MAX_BYTES) {
        await response.body?.cancel?.().catch(() => undefined)
        this._lastError = 'too_large'
        return undefined
      }
      const text = await response.text()
      if (Buffer.byteLength(text, 'utf8') > MODELS_DEV_MAX_BYTES) {
        this._lastError = 'too_large'
        return undefined
      }
      const doc: unknown = JSON.parse(text)
      // `typeof [] === 'object'`, so an array (or null) must be rejected explicitly; otherwise an
      // empty table would be built and "succeed", hiding the bundled snapshot.
      if (!isRecord(doc)) {
        this._lastError = 'not_an_object'
        return undefined
      }
      this._lastError = undefined
      return doc
    } catch {
      this._lastError = 'network'
      return undefined
    }
  }

  private async _readCache(cachePath: string, freshBefore: number | undefined): Promise<unknown> {
    try {
      const raw = await readFile(cachePath, 'utf8')
      const parsed: unknown = JSON.parse(raw)
      if (!isRecord(parsed) || typeof parsed.fetchedAt !== 'number' || !isRecord(parsed.doc)) return undefined
      if (freshBefore !== undefined && !(parsed.fetchedAt <= freshBefore && parsed.fetchedAt > freshBefore - MODELS_DEV_TTL_MS)) {
        return undefined
      }
      return parsed.doc
    } catch {
      return undefined
    }
  }

  private async _writeCache(cachePath: string, doc: unknown): Promise<void> {
    const envelope: CacheEnvelope = { fetchedAt: (this._options.now ?? Date.now)(), doc }
    await writeAtomicText(cachePath, JSON.stringify(envelope))
  }
}

/* ── applying specs to route entries ──────────────────────────────────────────── */

export function isBareModelEntry(model: StoredModelLike | undefined): boolean {
  if (!model || typeof model !== 'object') return false
  return Object.keys(model).every((key) => key === 'id')
}

/** True when the entry declares no reasoning-effort list at all. */
export function lacksEfforts(model: StoredModelLike | undefined): boolean {
  if (!model || typeof model !== 'object') return false
  return model.reasoningEfforts === undefined || model.reasoningEfforts === null
}

export interface SpecFillResult {
  models: StoredModelLike[]
  /** ids that received a full spec. */
  filled: string[]
  /** ids that received only an effort ladder (they already carried other metadata). */
  effortFilled: string[]
}

/**
 * Apply specs to bare `{ id }` rows: the full spec replaces the row.
 * Rows that already carry any other field are returned by reference, untouched.
 */
export async function applySpecsToBare(
  source: ModelSpecSource,
  groupId: SpecGroupId,
  models: readonly StoredModelLike[],
): Promise<SpecFillResult> {
  const out: StoredModelLike[] = []
  const filled: string[] = []
  for (const m of models) {
    if (!isBareModelEntry(m) || typeof m.id !== 'string') {
      out.push(m)
      continue
    }
    const spec = await source.spec(groupId, m.id)
    if (!spec) {
      out.push(m)
      continue
    }
    filled.push(m.id)
    out.push(entryFromSpec(m.id, spec))
  }
  return { models: out, filled, effortFilled: [] }
}

/**
 * Add an effort ladder to rows that have metadata but **no** ladder. Only `reasoningEfforts` is
 * added; every other field is the user's and stays byte-identical. A row that already declares a
 * ladder — however sparse — is never touched.
 */
export async function applyEffortsToUnladdered(
  source: ModelSpecSource,
  groupId: SpecGroupId,
  models: readonly StoredModelLike[],
): Promise<SpecFillResult> {
  const out: StoredModelLike[] = []
  const effortFilled: string[] = []
  for (const m of models) {
    if (isBareModelEntry(m) || !lacksEfforts(m) || typeof m.id !== 'string') {
      out.push(m)
      continue
    }
    const spec = await source.spec(groupId, m.id)
    if (!spec?.reasoningEfforts) {
      out.push(m)
      continue
    }
    effortFilled.push(m.id)
    out.push({ ...m, reasoningEfforts: { ...spec.reasoningEfforts } } as StoredModelLike)
  }
  return { models: out, filled: [], effortFilled }
}

/** Every plan model the source can currently describe. Used by tests and diagnostics. */
export async function coverage(source: ModelSpecSource, groupId: SpecGroupId): Promise<{ known: string[]; unknown: string[] }> {
  const ids = [...(PLAN_SUPPORTED_MODELS[groupId] ?? [])]
  const known: string[] = []
  const unknown: string[] = []
  for (const id of ids) (await source.spec(groupId, id) ? known : unknown).push(id)
  return { known, unknown }
}
