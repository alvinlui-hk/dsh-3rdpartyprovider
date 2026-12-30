/**
 * Live model discovery for built-in `llm-pi-ai` catalog providers that use a plain API key
 * (`qwen-token-plan`, `zai`, `minimax`).
 *
 * Why this exists: DSH's own `discoverModels` answers a **built-in** route from the catalog bundled
 * with the installed pi-ai package, never from the provider endpoint. That bundled catalog lags the
 * provider, so newly released models (`qwen4-max`, `MiniMax-M4`, `glm-5.4`) never appear. All three
 * endpoints do expose a live list (verified 2026-12-09), so we query them directly with the key DSH
 * already holds — the same approach we use for the StarAPI / RC relays.
 *
 * Safety: we never invent context/output/reasoning metadata and never rewrite a model object the
 * user already tuned. New IDs get their spec from `./model-specs.ts` when it is known there, and are
 * appended as bare `{ id }` otherwise, so pi-ai keeps resolving their native metadata by ID.
 */
import { StarapiError } from './errors.js'
import { entryFromSpec, isBareModelEntry, lacksEfforts, ModelsDevSource } from './model-specs.js'
import type { ModelSpec, ModelSpecSource, SpecGroupId } from './model-specs.js'
import { isCatalogModelSupported, planSupports } from './families.js'
import type { FamilyDefinition, StoredModelLike, StoredProviderProfile } from './families.js'

export const CATALOG_LIST_TIMEOUT_MS = 25_000

/** Where each built-in provider exposes its live model list. */
export function catalogModelsUrl(family: FamilyDefinition, root: string): string {
  const base = root.replace(/\/+$/, '')
  // MiniMax's built-in route is the Anthropic-compatible surface: /anthropic + /v1/models.
  if (family.id === 'minimax') return `${base}/v1/models`
  // Qwen compatible-mode and Z.ai paas v4 are OpenAI-shaped: /models directly under the base.
  return `${base}/models`
}

/** Auth headers matching the provider's wire protocol. */
export function catalogAuthHeaders(family: FamilyDefinition, key: string): Record<string, string> {
  if (family.api === 'anthropic-messages') {
    return { 'x-api-key': key, 'anthropic-version': '2023-06-01', accept: 'application/json' }
  }
  return { authorization: `Bearer ${key}`, accept: 'application/json' }
}

export interface CatalogScanResult {
  /** Plausible chat IDs the endpoint advertises within the entitlement filter, in endpoint order. */
  ids: string[]
  /** IDs filtered out as non-chat (image/video/audio/embedding) or router/meta entries. */
  skipped: string[]
}

/** Extract IDs from either the OpenAI `{data:[…]}` or a bare array / `{models:[…]}` shape. */
export function parseCatalogModelIds(payload: unknown): string[] {
  const root = payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>) : undefined
  const rows = Array.isArray(payload)
    ? payload
    : Array.isArray(root?.data)
      ? (root!.data as unknown[])
      : Array.isArray(root?.models)
        ? (root!.models as unknown[])
        : []
  const out: string[] = []
  const seen = new Set<string>()
  for (const row of rows) {
    const entry = row !== null && typeof row === 'object' ? row as Record<string, unknown> : undefined
    const id =
      typeof row === 'string'
        ? row
        : typeof entry?.id === 'string'
          ? entry.id
          : typeof entry?.model_id === 'string' ? entry.model_id : ''
    const trimmed = id.trim()
    if (!trimmed || /[\s\x00-\x1f\x7f]/.test(trimmed) || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
}

/** Only known HTTPS Token Plan list endpoints may bypass the documented entitlement allowlist. */
function isTrustedPlanList(family: FamilyDefinition, root: string): boolean {
  if (family.id !== 'qwen-plan') return false
  try {
    const url = new URL(root)
    if (url.protocol !== 'https:' || url.port || url.username || url.password || url.search || url.hash) return false
    const path = url.pathname.replace(/\/+$/, '')
    switch (url.hostname) {
      case 'token-plan.maas.qwencloudapi.com':
      case 'token-plan.maas.qianwenaiapi.com':
        return path === '/compatible-mode/v1'
      case 'token-plan.dashscope.aliyuncs.com':
        return path === '/v1'
      default:
        return false
    }
  } catch {
    return false
  }
}

export async function scanCatalogModels(
  family: FamilyDefinition,
  root: string,
  key: string,
  fetchImpl: typeof fetch = fetch,
): Promise<CatalogScanResult> {
  const url = catalogModelsUrl(family, root)
  let response: Response
  try {
    response = await fetchImpl(url, {
      headers: catalogAuthHeaders(family, key),
      signal: AbortSignal.timeout(CATALOG_LIST_TIMEOUT_MS),
      redirect: 'manual',
    })
  } catch (error) {
    throw new StarapiError('NETWORK', error instanceof Error ? error.message : String(error))
  }
  if (response.status === 401 || response.status === 403) {
    throw new StarapiError('KEY_INVALID', `${family.displayName} rejected the stored key (HTTP ${response.status})`)
  }
  if (!response.ok) {
    throw new StarapiError('UPSTREAM', `${family.displayName} model list HTTP ${response.status}`)
  }
  let payload: unknown
  try {
    payload = await response.json()
  } catch {
    throw new StarapiError('UPSTREAM', `${family.displayName} model list was not JSON`)
  }
  const all = parseCatalogModelIds(payload)
  const trustEndpointPlanFilter = isTrustedPlanList(family, root)
  const ids: string[] = []
  const skipped: string[] = []
  for (const id of all) {
    // Z.ai and MiniMax advertise their whole public catalogue on `/models`, so we intersect with
    // the plan allowlist. Only known dedicated Qwen Token Plan URLs may establish additional IDs.
    if (family.isModel(id) && (trustEndpointPlanFilter || planSupports(family.id, id))) ids.push(id)
    else skipped.push(id)
  }
  if (ids.length === 0) {
    throw new StarapiError('NO_MODELS', `${family.displayName} returned no usable chat models`)
  }
  return { ids, skipped }
}

/**
 * IDs currently configured that the plan does not include. Pruning is a **separate, explicit**
 * action — a scan never removes anything, so the append-only guarantee still holds.
 */
export function unsupportedConfiguredIds(
  family: FamilyDefinition,
  profile: StoredProviderProfile | undefined,
  liveReportIds?: ReadonlySet<string>,
): string[] {
  const raw = profile?.models
  if (!Array.isArray(raw)) return []
  return raw
    .map((m) => (typeof m?.id === 'string' ? m.id : ''))
    .filter((id) => id.length > 0 && !isCatalogModelSupported(family.id, id, liveReportIds))
}

export interface CatalogMergePlan {
  /** IDs that would be appended. */
  added: string[]
  /** The full list to write: every existing object verbatim, then the new rows. */
  value: StoredModelLike[]
  /** Set when the profile is unsafe to touch; nothing is written in that case. */
  refusal?: 'model-overrides' | 'models-not-array'
}

function permitsEfforts(model: StoredModelLike, profile: StoredProviderProfile | undefined): boolean {
  return (model.compat?.supportsReasoningEffort ?? profile?.compat?.supportsReasoningEffort) !== false
}

function entryWithEffortPolicy(model: StoredModelLike & { id: string }, spec: ModelSpec, profile: StoredProviderProfile | undefined): StoredModelLike {
  const entry = entryFromSpec(model.id, spec)
  if (!permitsEfforts(model, profile)) delete entry.reasoningEfforts
  return entry
}

/**
 * Append-only merge.
 *
 * DSH treats a non-empty `models` list as a whole-catalog replacement, so the existing entries must
 * be carried over **verbatim** — they may hold hand-tuned `reasoningEfforts`, `compat`,
 * `contextWindow` or `maxTokens` that a scan must never overwrite. New IDs get their spec from the
 * model-spec source when it knows them and stay bare `{ id }` when it does not (never guessed).
 */
export async function planCatalogModels(
  family: FamilyDefinition,
  profile: StoredProviderProfile | undefined,
  scannedIds: readonly string[],
  specs: ModelSpecSource,
): Promise<CatalogMergePlan> {
  const raw = profile?.models
  if (raw !== undefined && !Array.isArray(raw)) {
    return { added: [], value: [], refusal: 'models-not-array' }
  }
  const existing: StoredModelLike[] = Array.isArray(raw) ? raw : []
  if (profile?.modelOverrides && Object.keys(profile.modelOverrides).length > 0) {
    return { added: [], value: existing, refusal: 'model-overrides' }
  }
  const configured = new Set(
    existing.map((m) => (typeof m?.id === 'string' ? m.id : '')).filter((id) => id.length > 0),
  )
  const added: string[] = []
  const appended: StoredModelLike[] = []
  for (const id of scannedIds) {
    if (configured.has(id)) continue
    configured.add(id)
    added.push(id)
    const model = { id }
    const spec = await specs.spec(family.id as SpecGroupId, id)
    appended.push(spec ? entryWithEffortPolicy(model, spec, profile) : model)
  }
  // Existing objects are passed through by reference so their bytes cannot change.
  return { added, value: [...existing, ...appended] }
}

/** Keep the count and persisted fill on the same decision path; never replace explicit fields. */
function fillEntry(model: StoredModelLike & { id: string }, spec: ModelSpec, profile: StoredProviderProfile | undefined):
  { value: StoredModelLike; kind: 'metadata' | 'effort' } | undefined {
  if (isBareModelEntry(model)) {
    const value = entryWithEffortPolicy(model, spec, profile)
    return isBareModelEntry(value) ? undefined : { value, kind: 'metadata' }
  }
  const patch: StoredModelLike = {}
  if (model.contextWindow === undefined && spec.contextWindow !== undefined && (model.maxTokens ?? 0) <= spec.contextWindow) {
    patch.contextWindow = spec.contextWindow
  }
  if (model.maxTokens === undefined && spec.maxTokens !== undefined &&
      spec.maxTokens <= (model.contextWindow ?? patch.contextWindow ?? Infinity)) {
    patch.maxTokens = spec.maxTokens
  }
  if (lacksEfforts(model) && permitsEfforts(model, profile) && spec.reasoningEfforts !== undefined) {
    patch.reasoningEfforts = { ...spec.reasoningEfforts }
  }
  if (Object.keys(patch).length === 0) return undefined
  return { value: { ...model, ...patch }, kind: patch.maxTokens !== undefined || patch.contextWindow !== undefined ? 'metadata' : 'effort' }
}

/**
 * An explicit fill gives a bare row its spec; on other rows it supplies only absent limits and
 * effort mappings. A user-authored value always wins, including a disabled effort selector.
 */
export async function planSpecFill(
  family: FamilyDefinition,
  profile: StoredProviderProfile | undefined,
  specs: ModelSpecSource,
): Promise<{ value: StoredModelLike[]; filled: string[]; effortFilled: string[] }> {
  const raw = Array.isArray(profile?.models) ? profile!.models! : []
  if (profile?.modelOverrides && Object.keys(profile.modelOverrides).length > 0) return { value: [...raw], filled: [], effortFilled: [] }
  const filled: string[] = []
  const effortFilled: string[] = []
  const value: StoredModelLike[] = []
  for (const model of raw) {
    if (typeof model?.id !== 'string') {
      value.push(model)
      continue
    }
    const spec = await specs.spec(family.id as SpecGroupId, model.id)
    const result = spec && fillEntry({ ...model, id: model.id }, spec, profile)
    if (result) (result.kind === 'metadata' ? filled : effortFilled).push(model.id)
    value.push(result?.value ?? model)
  }
  return { value, filled, effortFilled }
}

/**
 * How many rows `planSpecFill` would change — without ever waiting for the spec source to load.
 *
 * The settings page calls this on every state refresh, so it must not block on a network fetch.
 * Returns `undefined` while the source is still loading; the page then simply shows no count until
 * the next refresh, instead of a wrong "nothing to fill".
 */
export function countSpecFillNow(
  family: FamilyDefinition,
  profile: StoredProviderProfile | undefined,
  source: ModelSpecSource,
): number | undefined {
  if (profile?.modelOverrides && Object.keys(profile.modelOverrides).length > 0) return 0
  if (!isModelsDevSource(source)) return undefined
  source.warm()
  if (!source.loaded) return undefined
  const raw = Array.isArray(profile?.models) ? profile!.models! : []
  if (raw.length === 0) return 0
  let n = 0
  for (const m of raw) {
    const id = typeof m?.id === 'string' ? m.id : undefined
    if (!id) continue
    const spec = source.specNow(family.id as SpecGroupId, id)
    if (spec === 'not-loaded') return undefined
    if (spec === undefined) continue
    if (fillEntry({ ...m, id }, spec, profile)) n += 1
  }
  return n
}

function isModelsDevSource(source: ModelSpecSource): source is ModelsDevSource {
  return source instanceof ModelsDevSource
}
