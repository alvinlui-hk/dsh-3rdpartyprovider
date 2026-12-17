/**
 * Grok (xAI SuperGrok / X Premium subscription) OAuth, live model/capability discovery,
 * and subscription quota observability.
 *
 * Adapted and integrated with TypeScript types, `CatalogStore`, `hiddenModels`, and
 * `remote.starapi` Typert RPC from `TuDouPn/dsh-grok-xai` (MIT License, Copyright (c) 2026
 * dsh-grok-xai contributors).
 *
 * DSH's built-in `@deepseek-ai/dsh-llm-pi-ai` registers the `xai` catalog provider and a
 * device-code OAuth flow keyed by `llm-pi-ai/xai`. This module drives that flow, refreshes
 * near-expiry OAuth tokens atomically inside `credentials.modifyRecord`, reads live models
 * and per-model reasoning efforts from `api.x.ai/v1/models`, and queries subscription usage.
 */
import type {
  GrokProductUsageView,
  GrokSubscriptionUsageView,
  ModelPricingView,
} from '../shared/rpc-contract.js'
import type { HostContextLike } from './backend.js'
import { redact, StarapiError } from './errors.js'
import type { BuiltModelEntry } from './families.js'
import { mapLimit, PROBE_CONCURRENCY } from './probe.js'

export const GROK_CREDENTIAL_KEY = 'llm-pi-ai/xai'
export const GROK_PROVIDER_ID = 'xai'
export const GROK_BILLING_URL = 'https://cli-chat-proxy.grok.com/v1/billing?format=credits'
export const GROK_SETTINGS_URL = 'https://cli-chat-proxy.grok.com/v1/settings'
export const GROK_MODELS_URL = 'https://api.x.ai/v1/models'
export const GROK_TOKEN_URL = 'https://auth.x.ai/oauth2/token'
export const GROK_CLIENT_ID = 'b1a00492-073a-47ea-816f-4c329264a828'
export const GROK_REFRESH_SKEW_MS = 2 * 60 * 1000
export const GROK_HTTP_TIMEOUT_MS = 20_000

export const GROK_NON_CHAT_MODEL = /imagine|image|video|embed|tts|whisper/i

const GROK_CLI_HEADERS: Readonly<Record<string, string>> = {
  'x-xai-token-auth': 'xai-grok-cli',
  'x-grok-client-mode': 'cli',
  'x-grok-client-version': '1.0.4',
}

const KNOWN_GROK_NAMES: Readonly<Record<string, string>> = {
  'grok-4.3': 'Grok 4.3',
  'grok-4.5': 'Grok 4.5',
  'grok-4.6': 'Grok 4.6',
  'grok-4.7': 'Grok 4.7',
  'grok-4.20-0309-reasoning': 'Grok 4.20 (Reasoning)',
  'grok-4.20-0309-non-reasoning': 'Grok 4.20 (Non-reasoning)',
  'grok-4.20-multi-agent-0309': 'Grok 4.20 Multi-Agent',
  'grok-build-0.1': 'Grok Build 0.1',
}

export interface GrokOauthGrantPayload {
  type: 'oauth'
  access?: string
  refresh?: string
  expires?: number
  [key: string]: unknown
}

export interface CredentialGrantRecordLike {
  kind?: string
  configured?: boolean
  payload?: unknown
}

export interface AuthorizationMethodLike {
  id: string
  label?: string
}

export interface AuthorizationDescriptionLike {
  inFlight?: boolean
  methods?: readonly AuthorizationMethodLike[]
}

export interface AuthorizationNoticeLike {
  message?: string
  url?: string
  code?: string
}

export interface AuthorizationServiceLike {
  describe(key: string): AuthorizationDescriptionLike | undefined
  begin(options: {
    key: string
    method: string
    signal?: AbortSignal
    interaction: {
      notify(notice: AuthorizationNoticeLike): void
      prompt(): Promise<never>
    }
  }): Promise<{ status: string }>
  cancel(key: string): void
}

export interface GrokListedModel {
  id: string
  name: string
  contextWindow?: number
  maxTokens?: number
  input: readonly ('text' | 'image')[]
  pricing: ModelPricingView
  createdAt?: number
  /** `/v1/models` already embeds `capabilities`, so tiers are known before any detail call. */
  efforts?: readonly string[]
  defaultEffort?: string
}

export type GrokDetailedModel = GrokListedModel

const GROK_OUTPUT_LIMIT_FIELDS = ['max_completion_tokens', 'max_output_tokens', 'max_tokens'] as const

/**
 * xAI declares the output cap under any of these names. Without reading it every Grok row got
 * `maxTokens: 0`, so the field was omitted from the route and the picker showed no output cap.
 */
export function grokOutputTokenLimit(source: unknown): number | undefined {
  if (source === null || typeof source !== 'object') return undefined
  const rec = source as Record<string, unknown>
  for (const field of GROK_OUTPUT_LIMIT_FIELDS) {
    const value = Number(rec[field])
    if (Number.isInteger(value) && value > 0) return value
  }
  return undefined
}

/** Prefer the payload's declared modalities; fall back to the price-derived guess. */
export function grokInputModalities(
  payload: unknown,
  fallback: readonly ('text' | 'image')[],
): readonly ('text' | 'image')[] {
  const raw = (payload as { input_modalities?: unknown } | null)?.input_modalities
  if (!Array.isArray(raw)) return fallback
  const modalities = raw.filter((v): v is 'text' | 'image' => v === 'text' || v === 'image')
  return modalities.length > 0 ? modalities : fallback
}

export function resolveAuthorizationService(ctx: HostContextLike): AuthorizationServiceLike | undefined {
  // Soft `get()` only: Cordis throws `cannot get property "authorization" without inject` on a direct
  // property read from a fiber that has not declared the service, which would abort `getAllStates`.
  // Profiles without an authorization service must simply report Grok sign-in as unavailable.
  let fromGet: AuthorizationServiceLike | undefined
  try {
    fromGet = ctx.get?.('authorization') as AuthorizationServiceLike | undefined
  } catch {
    fromGet = undefined
  }
  if (fromGet && typeof fromGet.begin === 'function') return fromGet
  // Plain test doubles may expose the service as an own property instead of a `get()` accessor.
  if (typeof ctx.get !== 'function') {
    const direct = (ctx as { authorization?: AuthorizationServiceLike }).authorization
    if (direct && typeof direct.begin === 'function') return direct
  }
  return undefined
}

export async function isGrokSignedIn(ctx: HostContextLike): Promise<boolean> {
  try {
    if (typeof ctx.credentials.describeRecord === 'function') {
      const rec = await ctx.credentials.describeRecord(GROK_CREDENTIAL_KEY)
      return rec?.configured === true
    }
    if (typeof ctx.credentials.readRecord === 'function') {
      const rec = await ctx.credentials.readRecord(GROK_CREDENTIAL_KEY)
      return rec?.kind === 'grant'
    }
    return false
  } catch {
    return false
  }
}

export async function deleteGrokCredential(ctx: HostContextLike): Promise<void> {
  if (typeof ctx.credentials.deleteRecord === 'function') {
    await ctx.credentials.deleteRecord(GROK_CREDENTIAL_KEY)
  }
}

function extractOauthPayload(record: CredentialGrantRecordLike | undefined): GrokOauthGrantPayload | undefined {
  if (!record || record.kind !== 'grant') return undefined
  const payload = record.payload
  if (!payload || typeof payload !== 'object' || (payload as { type?: unknown }).type !== 'oauth') return undefined
  return payload as GrokOauthGrantPayload
}

/** True when the stored access token is missing, malformed, or at/near expiry. */
export function grokTokenNeedsRefresh(expires: unknown, now: number, skewMs: number): boolean {
  const value = Number(expires)
  return !Number.isFinite(value) || value <= now + skewMs
}

/** Exchange a refresh token for a fresh access token. Runs **inside** the credential-store lock. */
async function exchangeGrokRefreshToken(
  refreshToken: string,
  fetchImpl: typeof fetch,
): Promise<GrokOauthGrantPayload> {
  const body = new URLSearchParams({
    grant_type: 'refresh_token',
    client_id: GROK_CLIENT_ID,
    refresh_token: refreshToken,
  })
  let response: Response
  try {
    response = await fetchImpl(GROK_TOKEN_URL, {
      method: 'POST',
      headers: { accept: 'application/json', 'content-type': 'application/x-www-form-urlencoded' },
      body,
      signal: AbortSignal.timeout(GROK_HTTP_TIMEOUT_MS),
    })
  } catch (error) {
    throw new StarapiError('NETWORK', error instanceof Error ? error.message : String(error))
  }

  if (!response.ok) {
    throw new StarapiError(
      response.status === 401 || response.status === 403 ? 'GROK_SIGN_IN_REQUIRED' : 'GROK_TOKEN_REFRESH_FAILED',
      `xAI token refresh HTTP ${response.status}`,
    )
  }

  let fresh: Record<string, unknown>
  try {
    const parsed: unknown = await response.json()
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('non-object JSON')
    }
    fresh = parsed as Record<string, unknown>
  } catch {
    throw new StarapiError('GROK_TOKEN_REFRESH_FAILED', 'xAI token refresh returned non-JSON response')
  }
  if (typeof fresh.access_token !== 'string' || fresh.access_token.length === 0) {
    throw new StarapiError('GROK_TOKEN_REFRESH_FAILED', 'xAI token refresh returned no access token')
  }

  const expiresInSec =
    typeof fresh.expires_in === 'number' && Number.isFinite(fresh.expires_in) && fresh.expires_in > 0
      ? fresh.expires_in
      : 3600
  return {
    type: 'oauth',
    access: fresh.access_token,
    refresh:
      typeof fresh.refresh_token === 'string' && fresh.refresh_token.length > 0
        ? fresh.refresh_token
        : refreshToken,
    expires: Date.now() + expiresInSec * 1000 - 5 * 60 * 1000,
  }
}

/**
 * Return a usable xAI OAuth access token.
 *
 * The refresh HTTP exchange runs **inside** `credentials.modifyRecord`, which holds the
 * credential-store lock across the await. A second concurrent caller waits for that lock, then
 * sees the token the first caller just wrote and returns it **without spending the rotating
 * refresh token again**. Doing the POST outside the lock (the pre-2.2.1 behaviour, inherited from
 * upstream before `5bef5a8`) let two callers both redeem the same refresh token, which can
 * invalidate the grant and silently sign the user out.
 */
export async function resolveGrokAccessToken(
  ctx: HostContextLike,
  fetchImpl: typeof fetch = fetch,
): Promise<string> {
  if (typeof ctx.credentials.readRecord !== 'function') {
    throw new StarapiError('GROK_SIGN_IN_REQUIRED', 'credential record API is unavailable')
  }
  const initial = extractOauthPayload(await ctx.credentials.readRecord(GROK_CREDENTIAL_KEY))
  if (!initial) {
    throw new StarapiError('GROK_SIGN_IN_REQUIRED', 'no xAI OAuth record')
  }
  if (
    typeof initial.access === 'string'
    && initial.access.length > 0
    && !grokTokenNeedsRefresh(initial.expires, Date.now(), GROK_REFRESH_SKEW_MS)
  ) {
    return initial.access
  }
  if (typeof initial.refresh !== 'string' || initial.refresh.length === 0) {
    throw new StarapiError('GROK_SIGN_IN_REQUIRED', 'no xAI refresh token')
  }

  // No modifyRecord seam (older host / test double): fall back to a single unlocked exchange.
  if (typeof ctx.credentials.modifyRecord !== 'function') {
    const refreshed = await exchangeGrokRefreshToken(initial.refresh, fetchImpl)
    return refreshed.access!
  }

  let exchanged: GrokOauthGrantPayload | undefined
  const saved = await ctx.credentials.modifyRecord(GROK_CREDENTIAL_KEY, async (current) => {
    const currentPayload = extractOauthPayload(current) ?? initial
    // Another caller (or pi-ai) already refreshed while we waited for the lock.
    if (
      typeof currentPayload.access === 'string'
      && currentPayload.access.length > 0
      && !grokTokenNeedsRefresh(currentPayload.expires, Date.now(), GROK_REFRESH_SKEW_MS)
    ) {
      return current
    }
    const refreshToken =
      typeof currentPayload.refresh === 'string' && currentPayload.refresh.length > 0
        ? currentPayload.refresh
        : initial.refresh
    if (typeof refreshToken !== 'string' || refreshToken.length === 0) {
      throw new StarapiError('GROK_SIGN_IN_REQUIRED', 'no xAI refresh token')
    }
    exchanged = await exchangeGrokRefreshToken(refreshToken, fetchImpl)
    return { kind: 'grant', payload: exchanged }
  })

  const savedPayload = extractOauthPayload(saved)
  if (savedPayload && typeof savedPayload.access === 'string' && savedPayload.access.length > 0) {
    return savedPayload.access
  }
  if (exchanged?.access) return exchanged.access
  throw new StarapiError('GROK_TOKEN_REFRESH_FAILED', 'xAI token refresh did not persist an access token')
}

async function requestGrokJson(
  url: string,
  token: string,
  fetchImpl: typeof fetch,
  extraHeaders: Readonly<Record<string, string>> = {},
): Promise<unknown> {
  let response: Response
  try {
    response = await fetchImpl(url, {
      headers: {
        authorization: `Bearer ${token}`,
        accept: 'application/json',
        ...extraHeaders,
      },
      signal: AbortSignal.timeout(GROK_HTTP_TIMEOUT_MS),
    })
  } catch (error) {
    throw new StarapiError('NETWORK', error instanceof Error ? error.message : String(error))
  }
  if (!response.ok) {
    if (response.status === 401 || response.status === 403) {
      throw new StarapiError('GROK_SIGN_IN_REQUIRED', `xAI HTTP ${response.status}`)
    }
    throw new StarapiError('UPSTREAM', `xAI HTTP ${response.status}`)
  }
  try {
    return await response.json()
  } catch {
    throw new StarapiError('UPSTREAM', `xAI returned non-JSON HTTP ${response.status}`)
  }
}

export function grokDisplayName(id: string): string {
  const known = KNOWN_GROK_NAMES[id]
  if (known !== undefined) return known
  let rest = id
  if (rest.startsWith('grok-')) rest = rest.slice(5)
  rest = rest.replace(/-\d{4}(?=-|$)/g, '')
  rest = rest.replace(/-non-reasoning$/, ' (Non-reasoning)')
  rest = rest.replace(/-reasoning$/, ' (Reasoning)')
  rest = rest.replace(/-multi-agent$/, ' Multi-Agent')
  rest = rest.replace(/-/g, ' ')
  rest = rest.replace(/(^|\s)([a-z])/g, (_match, space: string, letter: string) => space + letter.toUpperCase())
  return `Grok ${rest}`.trim()
}

function pricePerMillion(value: unknown): number | undefined {
  if (value === undefined || value === null || value === '') return undefined
  const numeric = Number(value)
  return Number.isFinite(numeric) && numeric >= 0 ? numeric / 10_000 : undefined
}

export function parseGrokModels(payload: unknown): { models: GrokListedModel[]; skipped: string[] } {
  const rawList =
    payload !== null && typeof payload === 'object' && Array.isArray((payload as { data?: unknown }).data)
      ? ((payload as { data: unknown[] }).data)
      : []

  const models: GrokListedModel[] = []
  const skipped: string[] = []

  for (const item of rawList) {
    if (!item || typeof item !== 'object') continue
    const rec = item as Record<string, unknown>
    const id = typeof rec.id === 'string' ? rec.id.trim() : ''
    if (!id) continue

    const hasCompletionPrice =
      rec.completion_text_token_price !== undefined
      && rec.completion_text_token_price !== null
      && Number.isFinite(Number(rec.completion_text_token_price))

    if (!hasCompletionPrice || GROK_NON_CHAT_MODEL.test(id)) {
      skipped.push(id)
      continue
    }

    const ctxLen = Number(rec.context_length)
    const imgPrice = Number(rec.prompt_image_token_price)
    const longThreshold = Number(rec.long_context_threshold)
    const created = Number(rec.created)

    const pricing: ModelPricingView = {}
    const pIn = pricePerMillion(rec.prompt_text_token_price)
    const pOut = pricePerMillion(rec.completion_text_token_price)
    const pCached = pricePerMillion(rec.cached_prompt_text_token_price)
    const pLongIn = pricePerMillion(rec.prompt_text_token_price_long_context)
    const pLongOut = pricePerMillion(rec.completion_text_token_price_long_context)
    if (pIn !== undefined) pricing.input = pIn
    if (pOut !== undefined) pricing.output = pOut
    if (pCached !== undefined) pricing.cachedInput = pCached
    if (pLongIn !== undefined) pricing.longContextInput = pLongIn
    if (pLongOut !== undefined) pricing.longContextOutput = pLongOut
    if (Number.isFinite(longThreshold) && longThreshold > 0) pricing.longContextThreshold = longThreshold

    const maxTokens = grokOutputTokenLimit(rec)
    const priceGuess: readonly ('text' | 'image')[] =
      Number.isFinite(imgPrice) && imgPrice > 0 ? ['text', 'image'] : ['text']

    // The list payload embeds `capabilities` too (verified against api.x.ai on 2026-12-09), so we
    // know the tiers even if every per-model detail request later fails.
    const listCaps =
      rec.capabilities !== null && typeof rec.capabilities === 'object'
        ? (rec.capabilities as Record<string, unknown>)
        : undefined
    const listEfforts = Array.isArray(listCaps?.reasoning_effort)
      ? listCaps.reasoning_effort.filter((v): v is string => typeof v === 'string')
      : undefined
    const listDefault =
      typeof listCaps?.default_reasoning_effort === 'string' ? listCaps.default_reasoning_effort : undefined

    models.push({
      id,
      name: grokDisplayName(id),
      ...(Number.isFinite(ctxLen) && ctxLen > 0 ? { contextWindow: ctxLen } : {}),
      ...(maxTokens !== undefined ? { maxTokens } : {}),
      input: grokInputModalities(rec, priceGuess),
      pricing,
      ...(Number.isFinite(created) && created > 0 ? { createdAt: created } : {}),
      ...(listEfforts && listEfforts.length > 0 ? { efforts: listEfforts } : {}),
      ...(listDefault ? { defaultEffort: listDefault } : {}),
    })
  }

  return { models, skipped }
}

const VALID_GROK_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

export function grokReasoningEffortsFor(
  efforts: readonly string[] | undefined,
): Record<string, string | null> | false {
  if (!Array.isArray(efforts) || efforts.length === 0) return false
  const out: Record<string, string | null> = {}
  for (const value of efforts) {
    if (value === 'none') out.off = 'none'
    else if (VALID_GROK_EFFORTS.has(value)) out[value] = value
  }
  // `dsh-llm-pi-ai` rejects `reasoningEfforts` offering no thinking level beyond `off`.
  return Object.keys(out).some((k) => k !== 'off') ? out : false
}

export function buildGrokModelEntry(model: GrokDetailedModel): BuiltModelEntry {
  const hasPricing = Object.keys(model.pricing).length > 0
  return {
    id: model.id,
    name: model.name,
    input: [...model.input],
    ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
    ...(model.maxTokens !== undefined ? { maxTokens: model.maxTokens } : {}),
    reasoningEfforts: grokReasoningEffortsFor(model.efforts),
    ...(hasPricing ? { pricing: model.pricing } : {}),
  }
}

/**
 * Merge a detail payload onto a listed model without losing what we already knew.
 *
 * xAI sometimes omits `capabilities` (or the detail call fails). Previously that produced
 * `reasoningEfforts: false`, silently dropping tiers discovered on an earlier sync.
 */
export function mergeGrokModelDetail(
  listed: GrokListedModel,
  detailPayload: unknown,
  previous?: BuiltModelEntry,
): GrokDetailedModel {
  const detail =
    detailPayload !== null && typeof detailPayload === 'object'
      ? (detailPayload as Record<string, unknown>)
      : undefined
  const capabilities =
    detail && typeof detail.capabilities === 'object' && detail.capabilities !== null
      ? (detail.capabilities as Record<string, unknown>)
      : undefined

  const declared = Array.isArray(capabilities?.reasoning_effort)
    ? capabilities.reasoning_effort.filter((v): v is string => typeof v === 'string')
    : undefined
  const previousEfforts =
    previous?.reasoningEfforts && typeof previous.reasoningEfforts === 'object'
      ? Object.keys(previous.reasoningEfforts).map((k) => (k === 'off' ? 'none' : k))
      : undefined
  // detail > list payload > previously stored catalog.
  const efforts =
    declared && declared.length > 0
      ? declared
      : listed.efforts && listed.efforts.length > 0
        ? listed.efforts
        : previousEfforts

  const defaultEffort =
    typeof capabilities?.default_reasoning_effort === 'string'
      ? capabilities.default_reasoning_effort
      : listed.defaultEffort

  const detailLimit = grokOutputTokenLimit(detail) ?? grokOutputTokenLimit(capabilities)
  const maxTokens = detailLimit ?? listed.maxTokens ?? previous?.maxTokens
  const contextWindow = listed.contextWindow ?? previous?.contextWindow

  return {
    ...listed,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    input: grokInputModalities(detail, listed.input),
    ...(efforts && efforts.length > 0 ? { efforts } : {}),
    ...(defaultEffort ? { defaultEffort } : {}),
  }
}

export async function fetchGrokCatalog(
  token: string,
  fetchImpl: typeof fetch = fetch,
  logger?: HostContextLike['logger'],
  onProgress?: (done: number, total: number) => void,
  /** Previously stored entries, so a failed/sparse detail call cannot erase known tiers. */
  previousEntries?: readonly BuiltModelEntry[],
): Promise<{ entries: BuiltModelEntry[]; skipped: string[] }> {
  const listPayload = await requestGrokJson(GROK_MODELS_URL, token, fetchImpl)
  const { models, skipped } = parseGrokModels(listPayload)
  if (models.length === 0) {
    throw new StarapiError('NO_MODELS', 'xAI returned no usable Grok chat models')
  }

  let done = 0
  onProgress?.(0, models.length)

  const previousById = new Map((previousEntries ?? []).map((entry) => [entry.id, entry]))

  const detailed = await mapLimit(models, PROBE_CONCURRENCY, async (model): Promise<GrokDetailedModel> => {
    const previous = previousById.get(model.id)
    try {
      const detailPayload = await requestGrokJson(
        `${GROK_MODELS_URL}/${encodeURIComponent(model.id)}`,
        token,
        fetchImpl,
      )
      return mergeGrokModelDetail(model, detailPayload, previous)
    } catch (error) {
      logger?.warn?.(`starapi: could not read Grok model capabilities for "${model.id}": ${redact(error, [token])}`)
      // Keep whatever the previous sync established instead of downgrading to "no tiers".
      return mergeGrokModelDetail(model, undefined, previous)
    } finally {
      done += 1
      onProgress?.(done, models.length)
    }
  })

  return {
    entries: detailed.map(buildGrokModelEntry),
    skipped,
  }
}

function finiteGrokNumber(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return undefined
    const numeric = Number(trimmed)
    return Number.isFinite(numeric) ? numeric : undefined
  }
  return undefined
}

export function parseGrokBilling(payload: unknown): GrokSubscriptionUsageView {
  const root = payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>) : undefined
  const config = root?.config !== null && typeof root?.config === 'object' ? (root.config as Record<string, unknown>) : undefined
  if (!root || !config) {
    throw new StarapiError('UPSTREAM', 'xAI billing payload has no config')
  }

  const current =
    (config.currentPeriod !== null && typeof config.currentPeriod === 'object'
      ? (config.currentPeriod as Record<string, unknown>)
      : config.current_period !== null && typeof config.current_period === 'object'
        ? (config.current_period as Record<string, unknown>)
        : {})

  const directPercent = finiteGrokNumber(config.creditUsagePercent ?? config.credit_usage_percent)
  let percent = 0
  let hasPercent = false
  if (directPercent !== undefined) {
    percent = Math.round(Math.max(0, Math.min(100, directPercent)))
    hasPercent = true
  } else {
    const usedObj = config.used !== null && typeof config.used === 'object' ? (config.used as Record<string, unknown>) : undefined
    const limitObj =
      config.monthlyLimit !== null && typeof config.monthlyLimit === 'object'
        ? (config.monthlyLimit as Record<string, unknown>)
        : undefined
    const used = finiteGrokNumber(usedObj?.val)
    const limit = finiteGrokNumber(limitObj?.val)
    if (used !== undefined && limit !== undefined && limit > 0) {
      percent = Math.round(Math.max(0, Math.min(100, (used / limit) * 100)))
      hasPercent = true
    } else if (limit === 0 && used !== undefined && used > 0) {
      percent = 100
      hasPercent = true
    } else if (used === 0 && limit === 0) {
      percent = 100
      hasPercent = true
    }
  }
  if (!hasPercent && !Array.isArray(config.productUsage)) {
    throw new StarapiError('UPSTREAM', 'xAI billing payload reported no usage percentage or credit limits')
  }

  const products: GrokProductUsageView[] = Array.isArray(config.productUsage)
    ? config.productUsage
        .map((item) => {
          const rec = item !== null && typeof item === 'object' ? (item as Record<string, unknown>) : {}
          const itemPct = finiteGrokNumber(rec.usagePercent)
          return {
            product: typeof rec.product === 'string' ? rec.product : '',
            percent: itemPct !== undefined ? Math.round(Math.max(0, Math.min(100, itemPct))) : 0,
          }
        })
        .filter((item) => item.product.length > 0)
    : []

  const periodRaw = typeof current.type === 'string' ? current.type : ''
  const period: 'weekly' | 'monthly' | 'unknown' = periodRaw.endsWith('WEEKLY')
    ? 'weekly'
    : periodRaw.endsWith('MONTHLY')
      ? 'monthly'
      : 'unknown'

  const resetRaw = current.end ?? config.billingPeriodEnd ?? config.billing_period_end
  let resetAt: string | undefined
  if (typeof resetRaw === 'string') {
    const parsed = Date.parse(resetRaw)
    if (Number.isFinite(parsed)) resetAt = new Date(parsed).toISOString()
  }

  const prepaidRaw = config.prepaidBalance ?? config.prepaid_balance
  const prepaidObj = prepaidRaw !== null && typeof prepaidRaw === 'object' ? (prepaidRaw as Record<string, unknown>) : undefined
  const prepaidVal = finiteGrokNumber(prepaidObj?.val)
  const prepaidBalance = prepaidVal !== undefined ? prepaidVal / 100 : undefined

  const planRaw = root.subscription_tier ?? root.subscriptionTier
  const plan = typeof planRaw === 'string' && planRaw.trim().length > 0 ? planRaw.trim() : 'SuperGrok'

  return {
    plan,
    percent,
    period,
    ...(resetAt ? { resetAt } : {}),
    products,
    ...(prepaidBalance !== undefined ? { prepaidBalance } : {}),
  }
}

export function parseGrokSettings(payload: unknown): { plan?: string; defaultModel?: string } {
  const rec = payload !== null && typeof payload === 'object' ? (payload as Record<string, unknown>) : {}
  const plan =
    typeof rec.subscription_tier_display === 'string' && rec.subscription_tier_display.trim().length > 0
      ? rec.subscription_tier_display.trim()
      : undefined
  const defaultModel = typeof rec.default_model === 'string' && rec.default_model.trim().length > 0 ? rec.default_model.trim() : undefined
  return {
    ...(plan ? { plan } : {}),
    ...(defaultModel ? { defaultModel } : {}),
  }
}

export async function fetchGrokSubscriptionUsage(
  token: string,
  fetchImpl: typeof fetch = fetch,
): Promise<GrokSubscriptionUsageView> {
  const [billingRes, settingsRes] = await Promise.allSettled([
    requestGrokJson(GROK_BILLING_URL, token, fetchImpl, GROK_CLI_HEADERS).then(parseGrokBilling),
    requestGrokJson(GROK_SETTINGS_URL, token, fetchImpl, GROK_CLI_HEADERS).then(parseGrokSettings),
  ])

  if (billingRes.status === 'rejected') {
    throw billingRes.reason
  }

  const billing = billingRes.value
  const settings = settingsRes.status === 'fulfilled' ? settingsRes.value : undefined
  return {
    ...billing,
    ...(settings?.plan ? { plan: settings.plan } : {}),
    ...(settings?.defaultModel ? { defaultModel: settings.defaultModel } : {}),
  }
}
