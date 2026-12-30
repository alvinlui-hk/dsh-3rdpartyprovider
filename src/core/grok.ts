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
import { createHash } from 'node:crypto'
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

export const GROK_NON_CHAT_MODEL = /imagine|image|video|embed|tts|whisper|(?:^|[-_.])(?:voice|audio|speech|stt|transcribe|rerank)(?:[-_.]|$)/i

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
const VALID_GROK_EFFORTS = new Set(['minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

function grokRecord(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown>
    : undefined
}

function positiveGrokInteger(value: unknown): number | undefined {
  const number = finiteGrokNumber(value)
  return number !== undefined && Number.isSafeInteger(number) && number > 0 ? number : undefined
}

/**
 * xAI declares the output cap under any of these names. Without reading it every Grok row got
 * `maxTokens: 0`, so the field was omitted from the route and the picker showed no output cap.
 */
export function grokOutputTokenLimit(source: unknown): number | undefined {
  const rec = grokRecord(source)
  for (const field of GROK_OUTPUT_LIMIT_FIELDS) {
    const value = positiveGrokInteger(rec?.[field])
    if (value !== undefined) return value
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

function tokenValue(value: unknown): string | undefined {
  return typeof value === 'string' && value.trim().length > 0 ? value : undefined
}

/** True when the stored access token is missing, malformed, or at/near expiry. */
export function grokTokenNeedsRefresh(expires: unknown, now: number, skewMs: number): boolean {
  const value = typeof expires === 'number' || typeof expires === 'string' ? Number(expires) : NaN
  return !Number.isFinite(value) || value <= now + skewMs
}

function usableGrokAccess(payload: GrokOauthGrantPayload): string | undefined {
  const skew = tokenValue(payload.refresh) ? GROK_REFRESH_SKEW_MS : 0
  return grokTokenNeedsRefresh(payload.expires, Date.now(), skew) ? undefined : tokenValue(payload.access)
}

export function isGrokSignInRequired(error: unknown): error is StarapiError {
  return error instanceof StarapiError && error.code === 'GROK_SIGN_IN_REQUIRED'
}

/** Remember definitive rejections by credential identity, never by account or request order. */
export class GrokCredentialHealth {
  private readonly rejected = new Set<string>()

  private fingerprint(kind: 'access' | 'grant', ...parts: (string | undefined)[]): string {
    return createHash('sha256').update(JSON.stringify([kind, ...parts])).digest('hex')
  }

  private grantFingerprint(payload: GrokOauthGrantPayload): string {
    return this.fingerprint('grant', tokenValue(payload.access), tokenValue(payload.refresh))
  }

  private remember(fingerprint: string): void {
    // Bound memory; a late response for old credentials cannot invalidate a newer grant.
    this.rejected.delete(fingerprint)
    this.rejected.add(fingerprint)
    if (this.rejected.size > 8) this.rejected.delete(this.rejected.values().next().value!)
  }

  rejectAccess(access: string): void {
    this.remember(this.fingerprint('access', access))
  }

  rejectRefresh(payload: GrokOauthGrantPayload): void {
    this.remember(this.grantFingerprint(payload))
  }

  requiresSignIn(payload: GrokOauthGrantPayload): boolean {
    const access = tokenValue(payload.access)
    return this.rejected.has(this.grantFingerprint(payload))
      || (access !== undefined && this.rejected.has(this.fingerprint('access', access)))
      || (!usableGrokAccess(payload) && tokenValue(payload.refresh) === undefined)
  }
}

/** Local-only check: Settings polling must not redeem a refresh token or expose payload fields. */
export async function getGrokCredentialState(
  ctx: HostContextLike,
  health: GrokCredentialHealth,
): Promise<{ keySet: boolean; reauthRequired: boolean }> {
  if (typeof ctx.credentials.readRecord === 'function') {
    try {
      const record = await ctx.credentials.readRecord(GROK_CREDENTIAL_KEY)
      const payload = extractOauthPayload(record)
      return { keySet: record !== undefined, reauthRequired: record !== undefined && (!payload || health.requiresSignIn(payload)) }
    } catch {
      // A transient read error is not evidence that the grant is unusable.
    }
  }
  return { keySet: await isGrokSignedIn(ctx), reauthRequired: false }
}

async function rejectedGrokRefresh(response: Response): Promise<boolean> {
  if (response.status !== 400 && response.status !== 401 && response.status !== 403) return false
  // OAuth token endpoints commonly use HTTP 400 for an expired/revoked rotating grant.
  // Inspect only the machine-readable code; never forward the upstream body or description.
  const payload = await response.json().catch(() => undefined) as { error?: unknown } | undefined
  const code = typeof payload?.error === 'string' ? payload.error.toLowerCase() : undefined
  if (code !== undefined) {
    return ['invalid_grant', 'invalid_token', 'invalid_refresh_token', 'expired_token', 'token_expired'].includes(code)
  }
  return response.status === 401 || response.status === 403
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
  } catch {
    throw new StarapiError('NETWORK', 'xAI token refresh request failed')
  }

  if (!response.ok) {
    const rejected = await rejectedGrokRefresh(response)
    throw new StarapiError(
      rejected ? 'GROK_SIGN_IN_REQUIRED' : 'GROK_TOKEN_REFRESH_FAILED',
      rejected ? 'xAI rejected the saved OAuth grant; sign in again' : `xAI token refresh HTTP ${response.status}`,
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
  health = new GrokCredentialHealth(),
): Promise<string> {
  if (typeof ctx.credentials.readRecord !== 'function') {
    throw new StarapiError('GROK_SIGN_IN_REQUIRED', 'credential record API is unavailable')
  }
  const initial = extractOauthPayload(await ctx.credentials.readRecord(GROK_CREDENTIAL_KEY))
  if (!initial) {
    throw new StarapiError('GROK_SIGN_IN_REQUIRED', 'no xAI OAuth record')
  }
  const signInRequired = () => new StarapiError('GROK_SIGN_IN_REQUIRED', 'the saved xAI OAuth grant cannot be used; sign in again')
  if (health.requiresSignIn(initial)) throw signInRequired()
  const initialAccess = usableGrokAccess(initial)
  if (initialAccess) return initialAccess

  if (typeof ctx.credentials.modifyRecord !== 'function') {
    // Never redeem a rotating token when there is no way to persist its replacement.
    throw new StarapiError('GROK_TOKEN_REFRESH_FAILED', 'credential record update API is unavailable')
  }

  let usableAccess: string | undefined
  const saved = await ctx.credentials.modifyRecord(GROK_CREDENTIAL_KEY, async (current) => {
    const currentPayload = extractOauthPayload(current)
    // Never revive a deleted grant or borrow a refresh token from a record that was replaced.
    if (!currentPayload || health.requiresSignIn(currentPayload)) throw signInRequired()
    // Another caller (or pi-ai) already refreshed while we waited for the lock.
    usableAccess = usableGrokAccess(currentPayload)
    if (usableAccess) return undefined // DSH: undefined means no write.

    const refreshToken = tokenValue(currentPayload.refresh)
    if (!refreshToken) throw signInRequired()
    try {
      const exchanged = await exchangeGrokRefreshToken(refreshToken, fetchImpl)
      return { kind: 'grant', payload: { ...currentPayload, ...exchanged } }
    } catch (error) {
      if (isGrokSignInRequired(error)) health.rejectRefresh(currentPayload)
      throw error
    }
  })

  const access = tokenValue(extractOauthPayload(saved)?.access) ?? usableAccess
  if (access) return access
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
    // A 403 can mean missing entitlement, not an invalid bearer token.
    if (response.status === 401) {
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
  const numeric = finiteGrokNumber(value)
  return numeric !== undefined && numeric >= 0 ? numeric / 10_000 : undefined
}

/** Missing/unknown-only fields are sparse metadata; false or [] explicitly remove old tiers. */
function declaredGrokEfforts(value: unknown): readonly string[] | undefined {
  if (value === false) return []
  if (!Array.isArray(value)) return undefined
  if (value.length === 0) return []
  const known = value.filter((v): v is string => typeof v === 'string' && (v === 'none' || VALID_GROK_EFFORTS.has(v)))
  return known.length > 0 ? known : undefined
}

function grokPricing(rec: Record<string, unknown> | undefined): ModelPricingView {
  const pricing: ModelPricingView = {}
  const pIn = pricePerMillion(rec?.prompt_text_token_price)
  const pOut = pricePerMillion(rec?.completion_text_token_price)
  const pCached = pricePerMillion(rec?.cached_prompt_text_token_price)
  const pLongIn = pricePerMillion(rec?.prompt_text_token_price_long_context)
  const pLongOut = pricePerMillion(rec?.completion_text_token_price_long_context)
  const longThreshold = positiveGrokInteger(rec?.long_context_threshold)
  if (pIn !== undefined) pricing.input = pIn
  if (pOut !== undefined) pricing.output = pOut
  if (pCached !== undefined) pricing.cachedInput = pCached
  if (pLongIn !== undefined) pricing.longContextInput = pLongIn
  if (pLongOut !== undefined) pricing.longContextOutput = pLongOut
  if (longThreshold !== undefined) pricing.longContextThreshold = longThreshold
  return pricing
}

type GrokModelKind = 'chat' | 'non-chat' | 'unclassified'

function grokModelKind(id: string, rec: Record<string, unknown> | undefined): GrokModelKind {
  if (GROK_NON_CHAT_MODEL.test(id)) return 'non-chat'
  const inputs = rec?.input_modalities
  if (Array.isArray(inputs) && inputs.length > 0 && !inputs.includes('text') && !inputs.includes('image')) {
    return 'non-chat'
  }
  const outputs = rec?.output_modalities
  if (Array.isArray(outputs) && outputs.length > 0 && !outputs.includes('text')) return 'non-chat'
  // A text-specific completion price remains evidence, but price is optional. Neither an ID
  // prefix nor text input alone proves a language model (embeddings and image generation take text).
  const efforts = declaredGrokEfforts(grokRecord(rec?.capabilities)?.reasoning_effort)
  if ((Array.isArray(outputs) && outputs.includes('text'))
    || pricePerMillion(rec?.completion_text_token_price) !== undefined
    || efforts?.some((effort) => effort !== 'none')) return 'chat'
  return 'unclassified'
}

function grokListedModel(id: string, rec: Record<string, unknown>): GrokListedModel {
  const contextWindow = positiveGrokInteger(rec.context_length)
  const imgPrice = pricePerMillion(rec.prompt_image_token_price)
  const createdAt = positiveGrokInteger(rec.created)
  // The list can also embed capabilities; detail is not required to retain known tiers or limits.
  const caps = grokRecord(rec.capabilities)
  const maxTokens = grokOutputTokenLimit(rec) ?? grokOutputTokenLimit(caps)
  const efforts = declaredGrokEfforts(caps?.reasoning_effort)
  const defaultEffort = typeof caps?.default_reasoning_effort === 'string' ? caps.default_reasoning_effort : undefined
  return {
    id,
    name: grokDisplayName(id),
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    input: grokInputModalities(rec, imgPrice !== undefined && imgPrice > 0 ? ['text', 'image'] : ['text']),
    pricing: grokPricing(rec),
    ...(createdAt !== undefined ? { createdAt } : {}),
    ...(efforts !== undefined ? { efforts } : {}),
    ...(defaultEffort && efforts?.length !== 0 ? { defaultEffort } : {}),
  }
}

interface GrokCatalogRow {
  model: GrokListedModel
  kind: GrokModelKind
  aliases: readonly string[]
}

function grokCatalogRows(payload: unknown): GrokCatalogRow[] {
  const data = grokRecord(payload)?.data
  if (!Array.isArray(data)) return []
  const rows = new Map<string, Record<string, unknown>>()
  for (const item of data) {
    const rec = grokRecord(item)
    const id = typeof rec?.id === 'string' ? rec.id.trim() : ''
    if (id && rec && !rows.has(id)) rows.set(id, rec)
  }
  return [...rows].map(([id, rec]) => ({
    model: grokListedModel(id, rec),
    kind: grokModelKind(id, rec),
    aliases: Array.isArray(rec.aliases) ? rec.aliases.filter((value): value is string => typeof value === 'string') : [],
  }))
}

function grokCatalogDuplicates(
  rows: readonly GrokCatalogRow[],
  confirmedChatIds: ReadonlySet<string>,
  previouslySynced?: ReadonlySet<string>,
): ReadonlySet<string> {
  const duplicates = new Set<string>()
  const byId = new Map(rows.map((row) => [row.model.id, row]))
  for (const { model: { id }, aliases } of rows) {
    if (!confirmedChatIds.has(id)) continue
    for (const alias of aliases) {
      if (alias === id || previouslySynced?.has(alias)) continue
      const listedAlias = byId.get(alias)
      // Don't erase independently listed choices if aliases are reciprocal.
      if (listedAlias && !listedAlias.aliases.includes(id)) duplicates.add(alias)
    }
  }
  return duplicates
}

export function parseGrokModels(payload: unknown): { models: GrokListedModel[]; skipped: string[] } {
  const rows = grokCatalogRows(payload)
  const chatIds = new Set(rows.filter(({ kind }) => kind === 'chat').map(({ model }) => model.id))
  const duplicates = grokCatalogDuplicates(rows, chatIds)
  return {
    models: rows.filter(({ kind, model }) => kind === 'chat' && !duplicates.has(model.id)).map(({ model }) => model),
    skipped: rows.filter(({ kind, model }) => kind !== 'chat' && !duplicates.has(model.id)).map(({ model }) => model.id),
  }
}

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
  const efforts = declaredGrokEfforts(model.efforts)
  return {
    id: model.id,
    name: model.name,
    input: [...model.input],
    ...(model.contextWindow !== undefined ? { contextWindow: model.contextWindow } : {}),
    ...(model.maxTokens !== undefined ? { maxTokens: model.maxTokens } : {}),
    // Let DSH inherit its installed catalog's capability if xAI did not declare one.
    ...(efforts !== undefined ? { reasoningEfforts: grokReasoningEffortsFor(efforts) } : {}),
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
  const detail = grokRecord(detailPayload)
  const capabilities = grokRecord(detail?.capabilities)
  const declared = declaredGrokEfforts(capabilities?.reasoning_effort)
  const previousReasoning = previous?.reasoningEfforts
  const previousTiers = previousReasoning ? Object.keys(previousReasoning).map((k) => (k === 'off' ? 'none' : k)) : []
  const previousEfforts = previousReasoning === false
    ? []
    : previousTiers.length > 0 ? declaredGrokEfforts(previousTiers) : undefined
  // detail > list payload > previously stored catalog.
  const efforts = declared ?? declaredGrokEfforts(listed.efforts) ?? previousEfforts

  const defaultEffort =
    typeof capabilities?.default_reasoning_effort === 'string'
      ? capabilities.default_reasoning_effort
      : listed.defaultEffort

  const maxTokens = grokOutputTokenLimit(detail) ?? grokOutputTokenLimit(capabilities)
    ?? positiveGrokInteger(listed.maxTokens) ?? positiveGrokInteger(previous?.maxTokens)
  const contextWindow = positiveGrokInteger(detail?.context_length)
    ?? positiveGrokInteger(listed.contextWindow) ?? positiveGrokInteger(previous?.contextWindow)
  // Replace optional fields below; explicitly disabled reasoning must also clear the old default.
  const { efforts: _efforts, defaultEffort: _default, contextWindow: _context, maxTokens: _max, ...base } = listed

  return {
    ...base,
    ...(contextWindow !== undefined ? { contextWindow } : {}),
    ...(maxTokens !== undefined ? { maxTokens } : {}),
    input: grokInputModalities(detail, listed.input),
    pricing: { ...listed.pricing, ...grokPricing(detail) },
    ...(efforts !== undefined ? { efforts } : {}),
    ...(defaultEffort && efforts?.length !== 0 ? { defaultEffort } : {}),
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
  const rows = grokCatalogRows(listPayload)
  const candidates = rows.filter(({ kind }) => kind === 'chat' || kind === 'unclassified')

  let done = 0
  if (candidates.length > 0) onProgress?.(0, candidates.length)

  const previousById = new Map((previousEntries ?? []).map((entry) => [entry.id, entry]))

  const detailed = await mapLimit(candidates, PROBE_CONCURRENCY, async ({ model, kind }) => {
    const previous = previousById.get(model.id)
    // A sparse new row can be confirmed by the same catalog's detail endpoint, not by guessing
    // model IDs or using an API-key catalog with different entitlements.
    const previouslyKnown = kind === 'chat' || previous !== undefined
    try {
      const detailPayload = await requestGrokJson(
        `${GROK_MODELS_URL}/${encodeURIComponent(model.id)}`,
        token,
        fetchImpl,
      )
      const detailKind = grokModelKind(model.id, grokRecord(detailPayload))
      if (detailKind !== 'non-chat' && (previouslyKnown || detailKind === 'chat')) {
        return {
          model: mergeGrokModelDetail(model, detailPayload, previous),
          confirmed: kind === 'chat' || detailKind === 'chat',
        }
      }
    } catch (error) {
      logger?.warn?.(`starapi: could not read Grok model capabilities for "${model.id}": ${redact(error, [token])}`)
      // Keep whatever the previous sync established instead of downgrading to "no tiers".
      if (previouslyKnown) return { model: mergeGrokModelDetail(model, undefined, previous), confirmed: kind === 'chat' }
    } finally {
      done += 1
      onProgress?.(done, candidates.length)
    }
    return undefined
  })

  const available = detailed.filter((model) => model !== undefined)
  const confirmed = new Set(available.filter((result) => result.confirmed).map(({ model }) => model.id))
  const duplicates = grokCatalogDuplicates(rows, confirmed, new Set(previousById.keys()))
  const entries = available.filter(({ model }) => !duplicates.has(model.id)).map(({ model }) => buildGrokModelEntry(model))
  if (entries.length === 0) {
    throw new StarapiError('NO_MODELS', 'xAI returned no usable Grok chat models')
  }
  const usable = new Set(entries.map(({ id }) => id))
  const skipped = rows.filter(({ model }) => !duplicates.has(model.id) && !usable.has(model.id)).map(({ model }) => model.id)
  return { entries, skipped }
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
  const root = grokRecord(payload)
  const config = grokRecord(root?.config)
  if (root?.error) throw new StarapiError('UPSTREAM', 'xAI billing returned an error response')
  if (!root || !config) {
    throw new StarapiError('UPSTREAM', 'xAI billing payload has no config')
  }

  const current = grokRecord(config.currentPeriod) ?? grokRecord(config.current_period)
  const toPercent = (value: unknown): number | undefined => {
    const number = finiteGrokNumber(value)
    return number !== undefined && number >= 0 ? Math.round(Math.min(100, number)) : undefined
  }
  let percent = toPercent(config.creditUsagePercent) ?? toPercent(config.credit_usage_percent)
  if (percent === undefined) {
    const used = finiteGrokNumber(grokRecord(config.used)?.val)
    const limit = finiteGrokNumber(grokRecord(config.monthlyLimit)?.val)
      ?? finiteGrokNumber(grokRecord(config.monthly_limit)?.val)
    if (used !== undefined && used >= 0 && limit !== undefined && limit > 0) {
      percent = Math.round(Math.min(1, used / limit) * 100)
    } else if (limit === 0 && used !== undefined && used > 0) {
      percent = 100
    }
  }
  // Products can use different meters; never use them to invent the account total.
  const productUsage = Array.isArray(config.productUsage) ? config.productUsage : config.product_usage
  const products: GrokProductUsageView[] = []
  if (Array.isArray(productUsage)) {
    for (const item of productUsage) {
      const row = grokRecord(item)
      const product = typeof row?.product === 'string' ? row.product.trim() : ''
      const itemPercent = toPercent(row?.usagePercent) ?? toPercent(row?.usage_percent)
      if (product && itemPercent !== undefined) products.push({ product, percent: itemPercent })
    }
  }

  const periodRaw = typeof current?.type === 'string' ? current.type : ''
  const period: 'weekly' | 'monthly' | 'unknown' = periodRaw.endsWith('WEEKLY')
    ? 'weekly'
    : periodRaw.endsWith('MONTHLY')
      ? 'monthly'
      : 'unknown'

  const resetRaw = current?.end ?? config.billingPeriodEnd ?? config.billing_period_end
  let resetAt: string | undefined
  if (typeof resetRaw === 'string') {
    const parsed = Date.parse(resetRaw)
    if (Number.isFinite(parsed)) resetAt = new Date(parsed).toISOString()
  }

  const prepaidVal = finiteGrokNumber(grokRecord(config.prepaidBalance)?.val)
    ?? finiteGrokNumber(grokRecord(config.prepaid_balance)?.val)
  const prepaidBalance = prepaidVal !== undefined ? prepaidVal / 100 : undefined

  const plan = [config.subscriptionTier, config.subscription_tier, root.subscription_tier, root.subscriptionTier]
    .find((value): value is string => typeof value === 'string' && value.trim().length > 0)?.trim() ?? null

  return {
    plan,
    percent: percent ?? null,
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
