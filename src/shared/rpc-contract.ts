/**
 * Shared Typert RPC contract & pure domain identifiers between Host and Web Client.
 * Must contain ZERO Node built-in (`node:*`) dependencies (`tsconfig.client.json` enforces this).
 */
import type { InvocationDescriptor, TypertCodec, TypertSchema } from '@deepseek-ai/dsh-typert-protocol'
import {
  AGY_PROVIDER_ID,
  parseAccountIdRequest,
  parseAccountsResult,
  parseImportRefreshTokenRequest,
  parseInstallCliResult,
  parseListModelsRequest,
  parseMaintainStorageRequest,
  parseModelsResult,
  parseQuotaSnapshot,
  parseReadQuotaRequest,
  parseStartLoginRequest,
  parseStorageStatsResult,
  parseSubmitCallbackRequest,
} from './agy-rpc.js'

export * from './agy-rpc.js'

export const PACKAGE_NAME = '@alvinlui-hk/dsh-starapi'
export const REMOTE_SERVICE_NAME = 'starapi'
export const SETTINGS_ENTRY_ID = 'starapi'

export const RELAY_GROUP_IDS = ['claude', 'codex', 'rc-claude', 'rc-codex'] as const
export type RelayGroupId = (typeof RELAY_GROUP_IDS)[number]

/** Built-in `llm-pi-ai` catalog providers authenticated with a plain API key (v2.3.0). */
export const CATALOG_GROUP_IDS = ['qwen-plan', 'zai', 'minimax'] as const
export type CatalogGroupId = (typeof CATALOG_GROUP_IDS)[number]

export const GROUP_IDS = ['claude', 'codex', 'rc-claude', 'rc-codex', 'grok-xai', ...CATALOG_GROUP_IDS] as const
export type GroupId = (typeof GROUP_IDS)[number]
export type TestGroupId = GroupId | typeof AGY_PROVIDER_ID

export const PROVIDER_IDS = [
  'starapi-claude',
  'starapi-codex',
  'rc-claude',
  'rc-codex',
  'xai',
  'qwen-token-plan',
  'zai',
  'minimax',
] as const
export type ProviderId = (typeof PROVIDER_IDS)[number]
export type TestProviderId = ProviderId | typeof AGY_PROVIDER_ID

export const GATEWAY_IDS = ['starapi', 'rc', 'xai', 'qwen', 'zai', 'minimax'] as const
export type GatewayId = (typeof GATEWAY_IDS)[number]

export const EFFORT_ORDER = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const
export type EffortLevel = (typeof EFFORT_ORDER)[number]

export interface GroupStaticMeta {
  readonly id: GroupId
  readonly providerId: ProviderId
  readonly gateway: GatewayId
  readonly relayLabel: 'StarAPI' | 'RC' | 'xAI' | 'Qwen' | 'Z.ai' | 'MiniMax'
  readonly displayName: string
  readonly defaultRoot: string
  /**
   * `api-key`     — we own the route (`api` + `baseURL` written by us).
   * `oauth`       — built-in catalog provider using a DSH OAuth grant (`xai`).
   * `catalog-key` — built-in catalog provider using a plain API key; we only manage `models`.
   */
  readonly authKind: 'api-key' | 'oauth' | 'catalog-key'
}

export const GROUP_META: Readonly<Record<GroupId, GroupStaticMeta>> = {
  claude: {
    id: 'claude',
    providerId: 'starapi-claude',
    gateway: 'starapi',
    relayLabel: 'StarAPI',
    displayName: 'StarAPI Claude',
    defaultRoot: 'https://www.starapi.io',
    authKind: 'api-key',
  },
  codex: {
    id: 'codex',
    providerId: 'starapi-codex',
    gateway: 'starapi',
    relayLabel: 'StarAPI',
    displayName: 'StarAPI Codex',
    defaultRoot: 'https://www.starapi.io',
    authKind: 'api-key',
  },
  'rc-claude': {
    id: 'rc-claude',
    providerId: 'rc-claude',
    gateway: 'rc',
    relayLabel: 'RC',
    displayName: 'RC Claude',
    defaultRoot: 'https://api.site',
    authKind: 'api-key',
  },
  'rc-codex': {
    id: 'rc-codex',
    providerId: 'rc-codex',
    gateway: 'rc',
    relayLabel: 'RC',
    displayName: 'RC Codex',
    defaultRoot: 'https://api.site',
    authKind: 'api-key',
  },
  'grok-xai': {
    id: 'grok-xai',
    providerId: 'xai',
    gateway: 'xai',
    relayLabel: 'xAI',
    displayName: 'xAI (Grok)',
    defaultRoot: 'https://api.x.ai',
    authKind: 'oauth',
  },
  'qwen-plan': {
    id: 'qwen-plan',
    providerId: 'qwen-token-plan',
    gateway: 'qwen',
    relayLabel: 'Qwen',
    displayName: 'Qwen Token Plan',
    defaultRoot: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
    authKind: 'catalog-key',
  },
  zai: {
    id: 'zai',
    providerId: 'zai',
    gateway: 'zai',
    relayLabel: 'Z.ai',
    displayName: 'Z.ai GLM Coding Plan',
    defaultRoot: 'https://api.z.ai/api/coding/paas/v4',
    authKind: 'catalog-key',
  },
  minimax: {
    id: 'minimax',
    providerId: 'minimax',
    gateway: 'minimax',
    relayLabel: 'MiniMax',
    displayName: 'MiniMax Coding Plan',
    defaultRoot: 'https://api.minimax.io/anthropic',
    authKind: 'catalog-key',
  },
}

export function isCatalogGroupId(value: unknown): value is CatalogGroupId {
  return typeof value === 'string' && (CATALOG_GROUP_IDS as readonly string[]).includes(value)
}

/**
 * Chat models each subscription plan actually includes, copied from the vendors' own plan pages
 * (verified 2026-12-16). Shared across Host and Web Client so `src/client/*` never imports `src/core/*`.
 *
 * - Qwen Token Plan Individual: https://docs.qwencloud.com/token-plan/personal/token-plan-personal-overview#tpp01-h-models
 * - Qwen Token Plan Team:       https://docs.qwencloud.com/token-plan/team/token-plan-team-overview
 * - Z.ai GLM Coding Plan:       https://docs.z.ai/devpack/overview ("All plans support GLM-5.4, GLM-5.3 and GLM-5.3-Flash")
 * - MiniMax M Plan:             https://platform.minimax.io/docs/m-plan/intro (LLM row: M4, M3.1 Flash, DeepSeek V4.1 Flash on every tier)
 */
export const PLAN_SUPPORTED_MODELS: Readonly<Record<string, ReadonlySet<string>>> = {
  'qwen-plan': new Set([
    'qwen4-max',
    'qwen3.8-max',
    'qwen3.8-flash',
    'qwen3.7-max',
    'qwen3.7-plus',
    'qwen3.6-plus',
    'qwen3.6-flash',
    'glm-5.4',
    'glm-5.3',
    'glm-5.2',
    'glm-5.1',
    'glm-5',
    'deepseek-v4-pro',
    'deepseek-v4-pro-0813',
    'deepseek-v4-flash-0731',
    'deepseek-v4.1-flash',
    'deepseek-v4.1-flash-1017',
    'deepseek-v4.1-flash-1214',
    'kimi-k3.1-pro',
    'kimi-k2.7-code',
    'kimi-k2.6',
    'kimi-k2.5',
    'MiniMax-M2.5',
  ]),
  zai: new Set(['glm-5.4', 'glm-5.3', 'glm-5.3-flash']),
  minimax: new Set(['MiniMax-M4', 'MiniMax-M3.1-Flash', 'DeepSeek-Flash']),
}

/** True when the plan documents this exact model ID as included. Unknown families allow everything. */
export function planSupports(groupId: string, modelId: string): boolean {
  const allow = PLAN_SUPPORTED_MODELS[groupId]
  return allow === undefined || allow.has(modelId)
}

/**
 * Qwen Token Plan serves `/models` from a dedicated `token-plan.*` gateway that already returns
 * ONLY the models included in the caller's Individual or Team subscription (unlike Z.ai and
 * MiniMax, whose `/models` endpoints advertise their full pay-as-you-go public catalogues).
 * Trusting chat models returned by a dedicated Token Plan host guarantees Day-0 discovery when
 * Qwen adds a new model before the next plugin release.
 */
export function isDedicatedPlanEndpoint(groupId: string, rootUrl: string): boolean {
  if (groupId !== 'qwen-plan') return false
  try {
    const hostname = new URL(rootUrl).hostname
    return /^token-plan\./i.test(hostname)
  } catch {
    return false
  }
}

/**
 * True when `modelId` is either in `PLAN_SUPPORTED_MODELS[groupId]` OR was confirmed present in
 * the latest live scan report (`liveReportIds`, e.g. a newly released model on Qwen's dedicated
 * `token-plan.*` endpoint).
 */
export function isCatalogModelSupported(
  groupId: string,
  modelId: string,
  liveReportIds?: ReadonlySet<string>,
): boolean {
  if (planSupports(groupId, modelId)) return true
  return liveReportIds?.has(modelId) === true
}

export function isRelayGroupId(value: unknown): value is RelayGroupId {
  return typeof value === 'string' && (RELAY_GROUP_IDS as readonly string[]).includes(value)
}

export function isGroupId(value: unknown): value is GroupId {
  return typeof value === 'string' && (GROUP_IDS as readonly string[]).includes(value)
}

export function isTestGroupId(value: unknown): value is TestGroupId {
  return isGroupId(value) || value === AGY_PROVIDER_ID
}

export function providerIdForTestGroup(group: TestGroupId): TestProviderId {
  return group === AGY_PROVIDER_ID ? AGY_PROVIDER_ID : GROUP_META[group].providerId
}

export function isGatewayId(value: unknown): value is GatewayId {
  return typeof value === 'string' && (GATEWAY_IDS as readonly string[]).includes(value)
}

export function groupForProviderId(providerId: string | undefined): GroupId | undefined {
  if (!providerId) return undefined
  for (const id of GROUP_IDS) {
    if (GROUP_META[id].providerId === providerId) return id
  }
  return undefined
}

export function gatewayForProviderId(providerId: string | undefined): GatewayId | undefined {
  const group = groupForProviderId(providerId)
  return group ? GROUP_META[group].gateway : undefined
}

/** Unique hide key distinguishing same-named models across relays (e.g. `starapi-claude/claude-opus-5-5` vs `rc-claude/claude-opus-5-5`). */
export function modelHideKey(providerId: string, modelId: string): string {
  return `${providerId}/${modelId}`
}

export function canonicalHiddenModels(input: unknown): string[] {
  if (!Array.isArray(input)) return []
  const unique = new Set<string>()
  for (const item of input) {
    if (typeof item !== 'string') continue
    const trimmed = item.trim()
    if (trimmed) unique.add(trimmed)
  }
  return [...unique].sort()
}

export function sameHiddenModels(a: readonly string[] | undefined, b: readonly string[] | undefined): boolean {
  const left = canonicalHiddenModels(a)
  const right = canonicalHiddenModels(b)
  if (left.length !== right.length) return false
  return left.every((value, idx) => value === right[idx])
}

export interface SettingsNamespaceLike {
  ns?: string
  revision?: number
  value?: Record<string, unknown>
}

/** Match exact `starapi` or prefixed `include:starapi` settings namespace. */
export function matchSettingsNamespace<T extends SettingsNamespaceLike>(
  namespaces: readonly T[] | undefined,
): T | undefined {
  if (!namespaces?.length) return undefined
  return (
    namespaces.find((item) => item?.ns === SETTINGS_ENTRY_ID)
    ?? namespaces.find((item) => typeof item?.ns === 'string' && item.ns.endsWith(`:${SETTINGS_ENTRY_ID}`))
  )
}

/* ── Coded Error Serialization across RPC ─────────────────────────── */

const CODED_ERROR_RE = /^\[([A-Z0-9_]+)\]\s*(.*)$/s

export function encodeCodedErrorMessage(code: string, detail?: string): string {
  const clean = (detail ?? '').trim()
  return clean ? `[${code}] ${clean}` : `[${code}]`
}

export function decodeCodedError(error: unknown): { code: string; detail: string } {
  if (error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string') {
    const rawCode = (error as { code: string }).code
    const rawMsg = error instanceof Error ? error.message : String((error as { detail?: unknown }).detail ?? '')
    const match = CODED_ERROR_RE.exec(rawMsg)
    if (match && match[1]) {
      return { code: match[1], detail: match[2] ?? '' }
    }
    return { code: rawCode, detail: match ? (match[2] ?? '') : rawMsg }
  }
  const message = error instanceof Error ? error.message : String(error ?? '')
  const match = CODED_ERROR_RE.exec(message)
  if (match && match[1]) {
    return { code: match[1], detail: match[2] ?? '' }
  }
  return { code: 'FAILED', detail: message }
}

/* ── Shared DTO Types ─────────────────────────────────────────────── */

export type JobPhase = 'idle' | 'starting' | 'key' | 'models' | 'saving' | 'done' | 'failed'

export interface GroupJobView {
  running: boolean
  phase: JobPhase
  done: number
  total: number
  error: string | null
  detail: string | null
  finishedAt: number | null
}

export interface ModelReportEntry {
  id: string
  verified: boolean
  maxTokens: number
  reason?: string
}

export interface ConnectReportView {
  at: number
  models: ModelReportEntry[]
  dropped: string[]
  skipped: string[]
  upstreamDown: boolean
}

export interface ModelPricingView {
  input?: number
  output?: number
  cachedInput?: number
  longContextInput?: number
  longContextOutput?: number
  longContextThreshold?: number
}

export interface GrokOauthNoticeView {
  message: string
  url?: string
  code?: string
}

export type GrokOauthStatus = 'idle' | 'pending' | 'authorized' | 'cancelled' | 'failed'

export interface GrokOauthStateView {
  authAvailable: boolean
  methodLabel: string | null
  status: GrokOauthStatus
  inFlight: boolean
  /** A saved grant can exist but require a new device authorization. Absent on older hosts. */
  reauthRequired?: boolean
  notices: GrokOauthNoticeView[]
  error: string | null
}

export interface GrokProductUsageView {
  product: string
  percent: number
}

export interface GrokSubscriptionUsageView {
  plan: string | null
  /** Account-wide percentage used; null when xAI only reports partial data. */
  percent: number | null
  period: 'weekly' | 'monthly' | 'unknown'
  resetAt?: string
  products: GrokProductUsageView[]
  prepaidBalance?: number
  defaultModel?: string
}

export interface GroupModelView {
  id: string
  /** Optional formatted display name (e.g. `Grok 4.7`). */
  name?: string
  hideKey: string
  providerId: ProviderId
  group: GroupId
  efforts: string[]
  /** Explicit `reasoningEfforts === false` (non-reasoning or fixed reasoning without effort knob). */
  effortsDisabled?: boolean
  maxTokens: number | null
  contextWindow: number | null
  /** Supported input modalities (`['text', 'image']` or `['text']`). */
  input?: string[]
  /** Per-1M-token USD pricing when provided by upstream (`/v1/models` on xAI). */
  pricing?: ModelPricingView
  hidden: boolean
  verified?: boolean
  reason?: string
}

/** What started a hiddenModels/roots sync run. */
export type SyncTrigger = 'startup' | 'volatile' | 'rpc'

/** Per-group result of the latest sync run (v2.0.1 diagnostics; no host log exists on Desktop). */
export type SyncOutcome =
  | 'written'
  | 'removed'
  | 'unchanged'
  | 'failed'
  | 'skipped:repair'
  | 'skipped:running'
  | 'skipped:no-editor'
  /** Built-in DSH provider: hiding every model would delete the user's own provider config. */
  | 'skipped:catalog-protected'

export interface GroupSyncRecord {
  /** Epoch milliseconds when the outcome was recorded. */
  at: number
  trigger: SyncTrigger
  outcome: SyncOutcome
  visible?: number
  total?: number
  /** Extra context, e.g. comma-separated repair reasons. */
  detail?: string
  /** Redacted error message for `failed`. */
  error?: string
}

export interface GroupStateView {
  group: GroupId
  providerId: ProviderId
  gateway: GatewayId
  baseURL: string
  keySet: boolean
  configured: boolean
  allHidden: boolean
  needsRepair: boolean
  repairReasons: string[]
  routeReady: boolean
  canEdit: boolean
  models: GroupModelView[]
  /** Built-in catalog providers: bare rows that have a vendor-verified spec waiting to be applied. */
  specFillPending?: number
  job: GroupJobView
  report: ConnectReportView | null
  /** Latest live-sync outcome; null until the first sync, absent from pre-2.0.1 hosts. */
  lastSync?: GroupSyncRecord | null
  /** Present for OAuth-backed groups (`group === 'grok-xai'`). */
  oauth?: GrokOauthStateView | null
}

export interface AllStatesResult {
  groups: Record<GroupId, GroupStateView>
  hiddenModels: string[]
  usagePillEnabled: boolean
  usagePollMinutes: number
}

export interface UsageSnapshot {
  status: 'ok' | 'error'
  /** Ephemeral Host cache identity, never a key, key hash or URL. Absent on older Hosts. */
  scopeId?: string
  gateway: GatewayId
  group: GroupId
  updatedAt: string
  balance: number | null
  unit: string | null
  todayRequests: number | null
  todayTokens: number | null
  /** Present for subscription-quota gateways (`gateway === 'xai'`). */
  subscription?: GrokSubscriptionUsageView | null
  /** Present for built-in coding-plan gateways (`gateway === 'qwen' | 'zai' | 'minimax'`). */
  planUsage?: Record<string, unknown> | null
  error?: { code: string; detail: string }
}

export interface TestModelResult {
  passed: boolean
  group: TestGroupId
  providerId: TestProviderId
  model: string
  effort: string | null
  text: string
  thought: boolean
  ms: number
  failure: { code: string; message: string } | null
}

/* ── Request Types ────────────────────────────────────────────────── */

export interface GroupRequest {
  group: GroupId
}

export interface StartConnectRequest {
  group: GroupId
  key?: string
}

export interface RemoveGroupRequest {
  group: GroupId
  forgetKey?: boolean
}

export interface ReadUsageRequest {
  group?: GroupId
  gateway?: GatewayId
  force?: boolean
}

export interface TestModelRequest {
  group: TestGroupId
  model: string
  effort?: string
}

/* ── Strict Runtime Validators & Codecs ───────────────────────────── */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

function strictCodec(typeSymbol: string, parse: (value: unknown) => unknown): TypertCodec {
  const schema: TypertSchema = { parse }
  return { mode: 'strict', typeSymbol, create: () => schema, decode: parse }
}

export function parseGroupRequest(value: unknown): GroupRequest {
  if (!isRecord(value) || !isGroupId(value.group)) {
    throw new TypeError('Invalid GroupRequest')
  }
  return { group: value.group }
}

export function parseStartConnectRequest(value: unknown): StartConnectRequest {
  if (!isRecord(value) || !isGroupId(value.group)) {
    throw new TypeError('Invalid StartConnectRequest')
  }
  if (value.key !== undefined && typeof value.key !== 'string') {
    throw new TypeError('Invalid StartConnectRequest.key')
  }
  return {
    group: value.group,
    ...(value.key !== undefined && value.key.length > 0 ? { key: value.key } : {}),
  }
}

// ---- coding-plan quota (merged from dsh-coding-plan-usage) ----

export const PLAN_PROVIDERS = ['qwen', 'zai', 'minimax'] as const
export type PlanProvider = (typeof PLAN_PROVIDERS)[number]

export interface PlanUsageView {
  provider: PlanProvider
  configured: boolean
  status: 'idle' | 'pending' | 'authorized'
  error: string | null
  usage: Record<string, unknown> | null
  fetchedAt: number
}

export interface PlanUsageRequest {
  provider?: PlanProvider
  force?: boolean
}

export function parsePlanUsageRequest(value: unknown): PlanUsageRequest {
  if (value === undefined || value === null) return {}
  if (!isRecord(value)) throw new TypeError('Invalid PlanUsageRequest')
  if (value.provider !== undefined && !(PLAN_PROVIDERS as readonly string[]).includes(String(value.provider))) {
    throw new TypeError('Invalid PlanUsageRequest.provider')
  }
  if (value.force !== undefined && typeof value.force !== 'boolean') {
    throw new TypeError('Invalid PlanUsageRequest.force')
  }
  return {
    ...(value.provider !== undefined ? { provider: value.provider as PlanProvider } : {}),
    ...(value.force === true ? { force: true } : {}),
  }
}

export function parsePlanUsageView(value: unknown): PlanUsageView {
  if (
    !isRecord(value)
    || !(PLAN_PROVIDERS as readonly string[]).includes(String(value.provider))
    || typeof value.configured !== 'boolean'
    || typeof value.fetchedAt !== 'number'
  ) {
    throw new TypeError('Invalid PlanUsageView')
  }
  const status = value.status
  if (status !== 'idle' && status !== 'pending' && status !== 'authorized') {
    throw new TypeError('Invalid PlanUsageView.status')
  }
  if (value.error !== null && typeof value.error !== 'string') throw new TypeError('Invalid PlanUsageView.error')
  if (value.usage !== null && !isRecord(value.usage)) throw new TypeError('Invalid PlanUsageView.usage')
  return {
    provider: value.provider as PlanProvider,
    configured: value.configured,
    status,
    error: (value.error as string | null) ?? null,
    usage: (value.usage as Record<string, unknown> | null) ?? null,
    fetchedAt: value.fetchedAt,
  }
}

export function parsePlanUsageList(value: unknown): PlanUsageView[] {
  if (!Array.isArray(value)) throw new TypeError('Invalid PlanUsageList')
  return value.map(parsePlanUsageView)
}

export interface PlanSignInRequest {
  cookie: string
}

export function parsePlanSignInRequest(value: unknown): PlanSignInRequest {
  if (!isRecord(value) || typeof value.cookie !== 'string' || value.cookie.length === 0) {
    throw new TypeError('Invalid PlanSignInRequest')
  }
  return { cookie: value.cookie }
}

export interface PruneCatalogRequest {
  group: GroupId
  ids: string[]
}

export function parsePruneCatalogRequest(value: unknown): PruneCatalogRequest {
  if (!isRecord(value) || !isGroupId(value.group) || !Array.isArray(value.ids)) {
    throw new TypeError('Invalid PruneCatalogRequest')
  }
  const ids = value.ids.filter((id): id is string => typeof id === 'string' && id.length > 0)
  if (ids.length !== value.ids.length || ids.length > 200) {
    throw new TypeError('Invalid PruneCatalogRequest.ids')
  }
  return { group: value.group, ids }
}

export function parseRemoveGroupRequest(value: unknown): RemoveGroupRequest {
  if (!isRecord(value) || !isGroupId(value.group)) {
    throw new TypeError('Invalid RemoveGroupRequest')
  }
  if (value.forgetKey !== undefined && typeof value.forgetKey !== 'boolean') {
    throw new TypeError('Invalid RemoveGroupRequest.forgetKey')
  }
  return {
    group: value.group,
    ...(value.forgetKey === true ? { forgetKey: true } : {}),
  }
}

export function parseReadUsageRequest(value: unknown): ReadUsageRequest | undefined {
  if (value === undefined || value === null) return undefined
  if (!isRecord(value)) throw new TypeError('Invalid ReadUsageRequest')
  if (value.group !== undefined && !isGroupId(value.group)) {
    throw new TypeError('Invalid ReadUsageRequest.group')
  }
  if (value.gateway !== undefined && !isGatewayId(value.gateway)) {
    throw new TypeError('Invalid ReadUsageRequest.gateway')
  }
  if (value.force !== undefined && typeof value.force !== 'boolean') {
    throw new TypeError('Invalid ReadUsageRequest.force')
  }
  return {
    ...(value.group ? { group: value.group } : {}),
    ...(value.gateway ? { gateway: value.gateway } : {}),
    ...(value.force !== undefined ? { force: value.force } : {}),
  }
}

export function parseTestModelRequest(value: unknown): TestModelRequest {
  if (!isRecord(value) || !isTestGroupId(value.group)) {
    throw new TypeError('Invalid TestModelRequest.group')
  }
  if (typeof value.model !== 'string' || !value.model.trim()) {
    throw new TypeError('Invalid TestModelRequest.model')
  }
  if (value.effort !== undefined && typeof value.effort !== 'string') {
    throw new TypeError('Invalid TestModelRequest.effort')
  }
  const effort = typeof value.effort === 'string' && value.effort.trim().length > 0 ? value.effort.trim() : undefined
  return {
    group: value.group,
    model: value.model.trim(),
    ...(effort ? { effort } : {}),
  }
}

export function parseGroupStateView(value: unknown): GroupStateView {
  if (!isRecord(value) || !isGroupId(value.group)) throw new TypeError('Invalid GroupStateView')
  if (typeof value.providerId !== 'string' || typeof value.baseURL !== 'string') {
    throw new TypeError('Invalid GroupStateView fields')
  }
  if (!Array.isArray(value.models) || !isRecord(value.job)) {
    throw new TypeError('Invalid GroupStateView models/job')
  }
  if (isRecord(value.oauth) && value.oauth.reauthRequired !== undefined && typeof value.oauth.reauthRequired !== 'boolean') {
    throw new TypeError('Invalid GroupStateView.oauth.reauthRequired')
  }
  if (
    value.lastSync !== undefined &&
    value.lastSync !== null &&
    (!isRecord(value.lastSync) || typeof value.lastSync.outcome !== 'string' || typeof value.lastSync.at !== 'number')
  ) {
    throw new TypeError('Invalid GroupStateView.lastSync')
  }
  return value as unknown as GroupStateView
}

function makeEmptyLegacyGroupState(id: GroupId): GroupStateView {
  const meta = GROUP_META[id]
  return {
    group: id,
    providerId: meta.providerId,
    gateway: meta.gateway,
    baseURL: meta.defaultRoot,
    keySet: false,
    configured: false,
    allHidden: false,
    needsRepair: false,
    repairReasons: [],
    routeReady: false,
    canEdit: false,
    models: [],
    job: { running: false, phase: 'idle', done: 0, total: 0, error: null, detail: null, finishedAt: null },
    report: null,
  }
}

export function parseAllStatesResult(value: unknown): AllStatesResult {
  if (!isRecord(value) || !isRecord(value.groups)) throw new TypeError('Invalid AllStatesResult')
  if (!Array.isArray(value.hiddenModels)) throw new TypeError('Invalid AllStatesResult.hiddenModels')
  const groups: Partial<Record<GroupId, GroupStateView>> = {}
  for (const id of GROUP_IDS) {
    // Graceful compatibility if a newer client talks to an un-restarted pre-2.1 / pre-2.3 host:
    // backfill an idle placeholder so `result.groups[id]` never crashes UI tabs expecting `Record<GroupId, GroupStateView>`.
    if ((id === 'grok-xai' || isCatalogGroupId(id)) && value.groups[id] === undefined) {
      groups[id] = makeEmptyLegacyGroupState(id)
      continue
    }
    groups[id] = parseGroupStateView(value.groups[id])
  }
  return {
    ...(value as unknown as AllStatesResult),
    groups: groups as Record<GroupId, GroupStateView>,
  }
}

export function parseUsageSnapshot(value: unknown): UsageSnapshot {
  if (!isRecord(value)) throw new TypeError('Invalid UsageSnapshot')
  if (value.status !== 'ok' && value.status !== 'error') throw new TypeError('Invalid UsageSnapshot.status')
  if (!isGatewayId(value.gateway) || !isGroupId(value.group)) throw new TypeError('Invalid UsageSnapshot gateway/group')
  if (value.scopeId !== undefined && (typeof value.scopeId !== 'string' || !value.scopeId)) {
    throw new TypeError('Invalid UsageSnapshot.scopeId')
  }
  return value as unknown as UsageSnapshot
}

export function parseTestModelResult(value: unknown): TestModelResult {
  if (!isRecord(value) || typeof value.passed !== 'boolean' || !isTestGroupId(value.group)) {
    throw new TypeError('Invalid TestModelResult')
  }
  return value as unknown as TestModelResult
}

const groupStateCodec = strictCodec(`${PACKAGE_NAME}#GroupStateView`, parseGroupStateView)
const agyAccountsCodec = strictCodec(`${PACKAGE_NAME}#AgyAccountsResult`, parseAccountsResult)
const agyStorageStatsCodec = strictCodec(`${PACKAGE_NAME}#AgyStorageStatsResult`, parseStorageStatsResult)

function directMethod(
  method: string,
  reqCodec: TypertCodec | undefined,
  resCodec: TypertCodec,
  acceptsUndefined = false,
): InvocationDescriptor {
  return {
    id: `${PACKAGE_NAME}#${REMOTE_SERVICE_NAME}/${method}`,
    service: REMOTE_SERVICE_NAME,
    namespace: REMOTE_SERVICE_NAME,
    method,
    invocation: { kind: 'direct' },
    parameters: reqCodec
      ? [
          {
            name: 'request',
            wire: 'request',
            source: 'json',
            ...(acceptsUndefined ? { acceptsUndefined: true as const } : {}),
            codec: reqCodec,
          },
        ]
      : [],
    result: resCodec,
  }
}

const allStatesCodec = strictCodec(`${PACKAGE_NAME}#AllStatesResult`, parseAllStatesResult)

export const STARAPI_REMOTE_INVOCATIONS: readonly InvocationDescriptor[] = [
  directMethod('getAllStates', undefined, allStatesCodec),
  // v2.0.1: explicit visibility sync the Settings card calls after saving hiddenModels.
  directMethod('syncVisibility', undefined, allStatesCodec),
  directMethod(
    'getGroupState',
    strictCodec(`${PACKAGE_NAME}#GroupRequest`, parseGroupRequest),
    groupStateCodec,
  ),
  directMethod(
    'startConnect',
    strictCodec(`${PACKAGE_NAME}#StartConnectRequest`, parseStartConnectRequest),
    groupStateCodec,
  ),
  directMethod(
    'removeGroup',
    strictCodec(`${PACKAGE_NAME}#RemoveGroupRequest`, parseRemoveGroupRequest),
    groupStateCodec,
  ),
  directMethod(
    'pruneCatalogModels',
    strictCodec(`${PACKAGE_NAME}#PruneCatalogRequest`, parsePruneCatalogRequest),
    groupStateCodec,
  ),
  directMethod(
    'fillCatalogSpecs',
    strictCodec(`${PACKAGE_NAME}#GroupRequest`, parseGroupRequest),
    groupStateCodec,
  ),
  directMethod(
    'planUsage',
    strictCodec(`${PACKAGE_NAME}#PlanUsageRequest`, parsePlanUsageRequest),
    strictCodec(`${PACKAGE_NAME}#PlanUsageList`, parsePlanUsageList),
    true,
  ),
  directMethod(
    'planSignIn',
    strictCodec(`${PACKAGE_NAME}#PlanSignInRequest`, parsePlanSignInRequest),
    strictCodec(`${PACKAGE_NAME}#PlanUsageView`, parsePlanUsageView),
  ),
  directMethod(
    'planSignOut',
    undefined,
    strictCodec(`${PACKAGE_NAME}#PlanUsageView`, parsePlanUsageView),
  ),
  directMethod(
    'planLogin',
    undefined,
    strictCodec(`${PACKAGE_NAME}#PlanUsageView`, parsePlanUsageView),
  ),
  directMethod(
    'planCancel',
    undefined,
    strictCodec(`${PACKAGE_NAME}#PlanUsageView`, parsePlanUsageView),
  ),
  directMethod(
    'readUsage',
    strictCodec(`${PACKAGE_NAME}#ReadUsageRequest`, parseReadUsageRequest),
    strictCodec(`${PACKAGE_NAME}#UsageSnapshot`, parseUsageSnapshot),
    true,
  ),
  directMethod(
    'testModel',
    strictCodec(`${PACKAGE_NAME}#TestModelRequest`, parseTestModelRequest),
    strictCodec(`${PACKAGE_NAME}#TestModelResult`, parseTestModelResult),
  ),
  directMethod('startGrokSignIn', undefined, groupStateCodec),
  directMethod('cancelGrokSignIn', undefined, groupStateCodec),
  // v2.2.0: Google Antigravity (ACP) management, quota, model catalog, and session storage RPCs.
  directMethod(
    'agyReadQuota',
    strictCodec(`${PACKAGE_NAME}#AgyReadQuotaRequest`, parseReadQuotaRequest),
    strictCodec(`${PACKAGE_NAME}#AgyQuotaSnapshot`, parseQuotaSnapshot),
    true,
  ),
  directMethod(
    'agyListModels',
    strictCodec(`${PACKAGE_NAME}#AgyListModelsRequest`, parseListModelsRequest),
    strictCodec(`${PACKAGE_NAME}#AgyModelsResult`, parseModelsResult),
    true,
  ),
  directMethod('agyListAccounts', undefined, agyAccountsCodec),
  directMethod(
    'agyStartAccountLogin',
    strictCodec(`${PACKAGE_NAME}#AgyStartLoginRequest`, parseStartLoginRequest),
    agyAccountsCodec,
  ),
  directMethod(
    'agyImportAccountRefreshToken',
    strictCodec(`${PACKAGE_NAME}#AgyImportRefreshTokenRequest`, parseImportRefreshTokenRequest),
    agyAccountsCodec,
  ),
  directMethod(
    'agySubmitAccountCallback',
    strictCodec(`${PACKAGE_NAME}#AgySubmitCallbackRequest`, parseSubmitCallbackRequest),
    agyAccountsCodec,
  ),
  directMethod('agyCancelAccountLogin', undefined, agyAccountsCodec),
  directMethod(
    'agyActivateAccount',
    strictCodec(`${PACKAGE_NAME}#AgyActivateAccountRequest`, parseAccountIdRequest),
    agyAccountsCodec,
  ),
  directMethod(
    'agyRemoveAccount',
    strictCodec(`${PACKAGE_NAME}#AgyRemoveAccountRequest`, parseAccountIdRequest),
    agyAccountsCodec,
  ),
  directMethod(
    'agyInstallCli',
    undefined,
    strictCodec(`${PACKAGE_NAME}#AgyInstallCliResult`, parseInstallCliResult),
  ),
  directMethod('agyGetStorageStats', undefined, agyStorageStatsCodec),
  directMethod(
    'agyMaintainStorage',
    strictCodec(`${PACKAGE_NAME}#AgyMaintainStorageRequest`, parseMaintainStorageRequest),
    agyStorageStatsCodec,
  ),
]
