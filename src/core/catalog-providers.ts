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
 * Safety: discovery yields **IDs only**. We never invent context/output/reasoning metadata, and we
 * never rewrite a model object the user already tuned. New IDs are appended as bare `{ id }` so
 * pi-ai keeps resolving their native metadata from its own catalog.
 */
import { StarapiError } from './errors.js'
import {
  applyVerifiedEfforts,
  applyVerifiedSpecs,
  isBareModelEntry,
  lacksEfforts,
  planSupports,
} from './families.js'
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
  /** Chat-capable IDs the endpoint currently advertises, in endpoint order. */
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
    const id =
      typeof row === 'string'
        ? row
        : row !== null && typeof row === 'object'
          ? String((row as Record<string, unknown>).id ?? (row as Record<string, unknown>).model_id ?? '')
          : ''
    const trimmed = id.trim()
    if (!trimmed || seen.has(trimmed)) continue
    seen.add(trimmed)
    out.push(trimmed)
  }
  return out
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
  const ids: string[] = []
  const skipped: string[] = []
  for (const id of all) {
    // The endpoint advertises the whole public catalogue; the plan only includes a subset.
    if (family.isModel(id) && planSupports(family.id, id)) ids.push(id)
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
): string[] {
  const raw = profile?.models
  if (!Array.isArray(raw)) return []
  return raw
    .map((m) => (typeof m?.id === 'string' ? m.id : ''))
    .filter((id) => id.length > 0 && !planSupports(family.id, id))
}

export interface CatalogMergePlan {
  /** IDs that would be appended (bare `{ id }`, no guessed metadata). */
  added: string[]
  /** The full list to write: every existing object verbatim, then the new bare IDs. */
  value: StoredModelLike[]
  /** Set when the profile is unsafe to touch; nothing is written in that case. */
  refusal?: 'model-overrides' | 'models-not-array'
}

/**
 * Append-only merge.
 *
 * DSH treats a non-empty `models` list as a whole-catalog replacement, so the existing entries must
 * be carried over **verbatim** — they may hold hand-tuned `reasoningEfforts`, `compat`,
 * `contextWindow` or `maxTokens` that a scan must never overwrite.
 */
export function planCatalogModels(
  family: FamilyDefinition,
  profile: StoredProviderProfile | undefined,
  scannedIds: readonly string[],
): CatalogMergePlan {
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
    appended.push({ id })
  }
  // New rows get vendor-verified specs where we have them; otherwise they stay bare `{ id }`.
  const withSpecs = applyVerifiedSpecs(family.id, appended)
  // Existing objects are passed through by reference so their bytes cannot change.
  return { added, value: [...existing, ...withSpecs.models] }
}

/**
 * Bring the route's rows up to what we can verify, in two non-overlapping cases:
 *
 * 1. a **bare `{ id }`** row gets its full verified spec (name, context, output cap, modalities,
 *    effort ladder);
 * 2. a row that already carries metadata but **no effort list** gets only the effort ladder added —
 *    every other field is the user's and stays as is.
 *
 * A row that already declares an effort list is never touched.
 */
export function planSpecFill(
  family: FamilyDefinition,
  profile: StoredProviderProfile | undefined,
): { value: StoredModelLike[]; filled: string[] } {
  const raw = Array.isArray(profile?.models) ? profile!.models! : []
  if (raw.length === 0) return { value: [...raw], filled: [] }
  const bare = raw.filter((m) => isBareModelEntry(m))
  const withoutEfforts = raw.filter((m) => !isBareModelEntry(m) && lacksEfforts(m))
  if (bare.length === 0 && withoutEfforts.length === 0) return { value: [...raw], filled: [] }

  const specById = new Map<string, StoredModelLike>()
  if (bare.length > 0) {
    const { models, filled } = applyVerifiedSpecs(family.id, bare)
    filled.forEach((id, i) => specById.set(id, models[i]!))
  }
  const effortById = new Map<string, StoredModelLike>()
  if (withoutEfforts.length > 0) {
    const { models, filled } = applyVerifiedEfforts(family.id, withoutEfforts)
    filled.forEach((id, i) => effortById.set(id, models[i]!))
  }
  const filled = [...specById.keys(), ...effortById.keys()]
  if (filled.length === 0) return { value: [...raw], filled: [] }

  const value = raw.map((m) => {
    const id = typeof m?.id === 'string' ? m.id : undefined
    if (!id) return m
    return specById.get(id) ?? effortById.get(id) ?? m
  })
  return { value, filled }
}
