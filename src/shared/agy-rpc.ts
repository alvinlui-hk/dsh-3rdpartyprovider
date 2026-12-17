/**
 * Shared Antigravity ACP RPC DTOs, hidden-model prefix helpers, and runtime validation codecs.
 * Must contain ZERO Node built-in (`node:*`) dependencies (`tsconfig.client.json` enforces this).
 */

export const AGY_PROVIDER_ID = 'antigravity-acp'
export const AGY_HIDDEN_PREFIX = `${AGY_PROVIDER_ID}/`

/** Build the unified `starapi` hiddenModels key (`antigravity-acp/<modelId>`). */
export function agyModelHideKey(modelId: string): string {
  const trimmed = modelId.trim()
  return trimmed.startsWith(AGY_HIDDEN_PREFIX) ? trimmed : `${AGY_HIDDEN_PREFIX}${trimmed}`
}

/**
 * Extract bare Antigravity model IDs from `starapi`'s shared `hiddenModels` list
 * (`antigravity-acp/<modelId>` -> `<modelId>`), preventing collisions with same-named
 * relay models such as `starapi-claude/claude-opus-5-5` or `rc-claude/claude-opus-5-5`.
 */
export function extractAgyHiddenModelIds(hiddenModels: readonly string[] | undefined): string[] {
  if (!Array.isArray(hiddenModels)) return []
  const unique = new Set<string>()
  for (const raw of hiddenModels) {
    if (typeof raw !== 'string') continue
    const trimmed = raw.trim()
    if (!trimmed.startsWith(AGY_HIDDEN_PREFIX)) continue
    const bare = trimmed.slice(AGY_HIDDEN_PREFIX.length).trim()
    if (bare) unique.add(bare)
  }
  return [...unique].sort()
}

/* ── Shared DTO Types ──────────────────────────────────────────────── */

export type QuotaErrorCode =
  | 'cli-missing'
  | 'token-missing'
  | 'verification-required'
  | 'request-failed'
  | 'bad-response'

export interface QuotaBucket {
  name: string
  description?: string
  window?: string
  remainingFraction?: number
  remainingPct?: number
  remainingAmount?: number
  resetTime?: string
  disabled: boolean
}

export interface QuotaGroup {
  id?: string
  name: string
  description?: string
  models?: string[]
  buckets: QuotaBucket[]
}

export interface QuotaSnapshot {
  status: 'ok' | 'error'
  updatedAt: string
  plan?: string
  groups: QuotaGroup[]
  requestedModel?: string
  error?: { code: QuotaErrorCode; message: string; verificationUrl?: string }
}

export interface AccountView {
  id: string
  alias: string
  email?: string
  system: boolean
  active: boolean
  ready: boolean
  createdAt: number
}

export type AccountAuthPhase = 'idle' | 'preparing' | 'waiting' | 'exchanging' | 'done' | 'failed' | 'cancelled'

export interface AccountAuthView {
  phase: AccountAuthPhase
  message?: string
  authUrl?: string
  accountId?: string
  startedAt?: number
}

export interface AccountsResult {
  accounts: AccountView[]
  activeAccountId: string
  auth: AccountAuthView
  cliInstalled: boolean
  adapterConflict?: boolean
  adapterConflictMessage?: string
  message?: string
}

export interface ModelRowView {
  id: string
  name: string
  hideKey?: string
  contextWindow?: number | null
  efforts?: string[]
  defaultEffort?: string | null
  effortsDisabled?: boolean
}

export interface ModelsResult {
  status: 'ok' | 'error'
  models: ModelRowView[]
  registered?: boolean
  adapterConflict?: boolean
  message?: string
}

export interface InstallCliResult {
  installed: boolean
  message: string
}

export type StorageMaintenanceAction = 'compact' | 'clean-old'

export interface MaintainStorageRequest {
  action: StorageMaintenanceAction
}

export interface StorageStatsResult {
  status: 'ok' | 'error'
  count: number
  totalSize: string
  backupsSize?: string
  message?: string
}

/* ── Request Types ─────────────────────────────────────────────────── */

export interface ReadQuotaRequest {
  force?: boolean
  model?: string
  accountId?: string
}

export interface ListModelsRequest {
  force?: boolean
}

export interface StartLoginRequest {
  mode: 'add' | 'relogin'
  id?: string
  alias?: string
}

export interface ImportRefreshTokenRequest {
  mode?: 'add' | 'relogin'
  id?: string
  alias?: string
  refreshToken: string
}

export interface SubmitCallbackRequest {
  callbackUrl: string
}

export interface AccountIdRequest {
  id: string
}

/* ── Strict Runtime Codecs ─────────────────────────────────────────── */

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

export function parseReadQuotaRequest(value: unknown): ReadQuotaRequest | undefined {
  if (value === undefined || value === null) return undefined
  if (!isRecord(value)) throw new TypeError('Invalid ReadQuotaRequest')
  const { force, model, accountId } = value
  if (force !== undefined && typeof force !== 'boolean') throw new TypeError('Invalid ReadQuotaRequest.force')
  if (model !== undefined && (typeof model !== 'string' || !model.trim())) throw new TypeError('Invalid ReadQuotaRequest.model')
  if (accountId !== undefined && (typeof accountId !== 'string' || !accountId.trim())) throw new TypeError('Invalid ReadQuotaRequest.accountId')
  return {
    ...(force === undefined ? {} : { force }),
    ...(model === undefined ? {} : { model: model.trim() }),
    ...(accountId === undefined ? {} : { accountId: accountId.trim() }),
  }
}

export function parseQuotaSnapshot(value: unknown): QuotaSnapshot {
  if (!isRecord(value)) throw new TypeError('Invalid QuotaSnapshot')
  if (value.status !== 'ok' && value.status !== 'error') throw new TypeError('Invalid QuotaSnapshot.status')
  if (typeof value.updatedAt !== 'string') throw new TypeError('Invalid QuotaSnapshot.updatedAt')
  if (!Array.isArray(value.groups)) throw new TypeError('Invalid QuotaSnapshot.groups')
  return value as unknown as QuotaSnapshot
}

export function parseListModelsRequest(value: unknown): ListModelsRequest | undefined {
  if (value === undefined || value === null) return undefined
  if (!isRecord(value)) throw new TypeError('Invalid ListModelsRequest')
  if (value.force !== undefined && typeof value.force !== 'boolean') throw new TypeError('Invalid ListModelsRequest.force')
  return value.force === undefined ? {} : { force: value.force }
}

export function parseModelsResult(value: unknown): ModelsResult {
  if (!isRecord(value)) throw new TypeError('Invalid ModelsResult')
  if (value.status !== 'ok' && value.status !== 'error') throw new TypeError('Invalid ModelsResult.status')
  if (!Array.isArray(value.models)) throw new TypeError('Invalid ModelsResult.models')
  return value as unknown as ModelsResult
}

export function parseStartLoginRequest(value: unknown): StartLoginRequest {
  if (!isRecord(value)) throw new TypeError('Invalid StartLoginRequest')
  if (value.mode !== 'add' && value.mode !== 'relogin') throw new TypeError('Invalid StartLoginRequest.mode')
  const { id, alias } = value
  if (id !== undefined && (typeof id !== 'string' || !id.trim())) throw new TypeError('Invalid StartLoginRequest.id')
  if (alias !== undefined && typeof alias !== 'string') throw new TypeError('Invalid StartLoginRequest.alias')
  if (value.mode === 'relogin' && !id) throw new TypeError('StartLoginRequest.id is required for relogin')
  return {
    mode: value.mode,
    ...(id === undefined ? {} : { id: id.trim() }),
    ...(alias === undefined ? {} : { alias: alias.slice(0, 80) }),
  }
}

export function parseImportRefreshTokenRequest(value: unknown): ImportRefreshTokenRequest {
  if (!isRecord(value)) throw new TypeError('Invalid ImportRefreshTokenRequest')
  const mode = value.mode === undefined ? 'add' : value.mode
  if (mode !== 'add' && mode !== 'relogin') throw new TypeError('Invalid ImportRefreshTokenRequest.mode')
  const { id, alias, refreshToken } = value
  if (id !== undefined && (typeof id !== 'string' || !id.trim())) throw new TypeError('Invalid ImportRefreshTokenRequest.id')
  if (alias !== undefined && typeof alias !== 'string') throw new TypeError('Invalid ImportRefreshTokenRequest.alias')
  if (mode === 'relogin' && !id) throw new TypeError('ImportRefreshTokenRequest.id is required for relogin')
  if (typeof refreshToken !== 'string' || !refreshToken.trim()) {
    throw new TypeError('Invalid ImportRefreshTokenRequest.refreshToken')
  }
  return {
    mode,
    ...(id === undefined ? {} : { id: id.trim() }),
    ...(alias === undefined ? {} : { alias: alias.slice(0, 80) }),
    refreshToken: refreshToken.slice(0, 8192),
  }
}

export function parseSubmitCallbackRequest(value: unknown): SubmitCallbackRequest {
  if (!isRecord(value) || typeof value.callbackUrl !== 'string') throw new TypeError('Invalid SubmitCallbackRequest')
  return { callbackUrl: value.callbackUrl.slice(0, 4096) }
}

export function parseAccountIdRequest(value: unknown): AccountIdRequest {
  if (!isRecord(value) || typeof value.id !== 'string' || !value.id.trim()) throw new TypeError('Invalid AccountIdRequest')
  return { id: value.id.trim() }
}

export function parseAccountsResult(value: unknown): AccountsResult {
  if (!isRecord(value)) throw new TypeError('Invalid AccountsResult')
  if (!Array.isArray(value.accounts)) throw new TypeError('Invalid AccountsResult.accounts')
  if (typeof value.activeAccountId !== 'string') throw new TypeError('Invalid AccountsResult.activeAccountId')
  if (!isRecord(value.auth) || typeof value.auth.phase !== 'string') throw new TypeError('Invalid AccountsResult.auth')
  if (typeof value.cliInstalled !== 'boolean') throw new TypeError('Invalid AccountsResult.cliInstalled')
  return value as unknown as AccountsResult
}

export function parseInstallCliResult(value: unknown): InstallCliResult {
  if (!isRecord(value) || typeof value.installed !== 'boolean' || typeof value.message !== 'string') {
    throw new TypeError('Invalid InstallCliResult')
  }
  return value as unknown as InstallCliResult
}

export function parseMaintainStorageRequest(value: unknown): MaintainStorageRequest {
  if (!isRecord(value) || (value.action !== 'compact' && value.action !== 'clean-old')) {
    throw new TypeError('Invalid MaintainStorageRequest')
  }
  return { action: value.action }
}

export function parseStorageStatsResult(value: unknown): StorageStatsResult {
  if (!isRecord(value)) throw new TypeError('Invalid StorageStatsResult')
  if (value.status !== 'ok' && value.status !== 'error') throw new TypeError('Invalid StorageStatsResult.status')
  if (typeof value.count !== 'number' || !Number.isFinite(value.count)) throw new TypeError('Invalid StorageStatsResult.count')
  if (typeof value.totalSize !== 'string') throw new TypeError('Invalid StorageStatsResult.totalSize')
  return value as unknown as StorageStatsResult
}
