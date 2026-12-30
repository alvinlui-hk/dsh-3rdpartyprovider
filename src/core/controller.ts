/**
 * Host domain controller: coordinates probing, `ProviderBackend` profile synchronization,
 * `hiddenModels` filtering, scope-deduplicated `/v1/usage` caching, and `testModel` calls.
 */
import { createHmac, randomBytes, randomUUID } from 'node:crypto'
import {
  AGY_PROVIDER_ID,
  CATALOG_GROUP_IDS,
  canonicalHiddenModels,
  GROUP_IDS,
  GROUP_META,
  isCatalogGroupId,
  modelHideKey,
} from '../shared/rpc-contract.js'
import type { AntigravityHostController } from '../antigravity/host.js'
import type {
  AllStatesResult,
  CatalogGroupId,
  ConnectReportView,
  GatewayId,
  GrokSubscriptionUsageView,
  GrokOauthNoticeView,
  GrokOauthStateView,
  GrokOauthStatus,
  GroupId,
  GroupJobView,
  GroupModelView,
  GroupStateView,
  GroupSyncRecord,
  ReadUsageRequest,
  SyncOutcome,
  SyncTrigger,
  TestModelRequest,
  TestModelResult,
  UsageSnapshot,
} from '../shared/rpc-contract.js'
import type { ThirdPartyHostConfig } from '../settings.js'
import type { HostContextLike, LlmServiceLike, ProviderBackend } from './backend.js'
import type { CatalogStore } from './catalog-store.js'
import { normalizeKey, redact, StarapiError } from './errors.js'
import { buildRelayModelEntry, FAMILIES, rootFor } from './families.js'
import type { BuiltModelEntry, FamilyDefinition, StoredModelLike, StoredProviderProfile } from './families.js'
import { MODELS_DEV_SNAPSHOT } from './models-dev-snapshot.js'
import { ModelsDevSource } from './model-specs.js'
import type { ModelSpecSource } from './model-specs.js'
import { countSpecFillNow, planCatalogModels, planSpecFill, scanCatalogModels, unsupportedConfiguredIds } from './catalog-providers.js'
import { isCatalogModelSupported } from './families.js'
import { PlanController } from './plan-controller.js'
import {
  deleteGrokCredential,
  fetchGrokCatalog,
  fetchGrokSubscriptionUsage,
  getGrokCredentialState,
  GROK_CREDENTIAL_KEY,
  GrokCredentialHealth,
  isGrokSignInRequired,
  resolveAuthorizationService,
  resolveGrokAccessToken,
} from './grok.js'
import type { AuthorizationServiceLike } from './grok.js'
import {
  DEFAULT_PROBE_BUDGET_MS,
  DEFAULT_PROBE_TIMEOUT_MS,
  fetchRelayUsage,
  listModels,
  mapLimit,
  PROBE_CONCURRENCY,
  probeFamilyModel,
} from './probe.js'

export const USAGE_CACHE_MS = 60_000
/**
 * `loader/volatile-update` fires while the Settings save still holds the profile writer
 * lock inside `configEditor.edit`; writing `llm-pi-ai` synchronously would wait on that
 * lock (2 s cap) and fail. Deferring lets the outer edit release first and coalesces bursts.
 */
export const VOLATILE_SYNC_DELAY_MS = 400
export const TEST_TIMEOUT_MS = 120_000
/** Cap for error text kept in `lastSync` (it is shown in the Settings card). */
export const SYNC_ERROR_MAX_CHARS = 500

const SECRET_PATTERN = /sk[-_][A-Za-z0-9._-]{6,}/g

/** Belt-and-braces scrub on top of `redact()` before an error reaches `lastSync`. */
function syncErrorText(error: unknown): string {
  return String(redact(error)).replace(SECRET_PATTERN, 'sk-[REDACTED]').slice(0, SYNC_ERROR_MAX_CHARS)
}

type SyncRecordExtra = Partial<Pick<GroupSyncRecord, 'visible' | 'total' | 'detail' | 'error'>>

const idleJob = (): GroupJobView => ({
  running: false,
  phase: 'idle',
  done: 0,
  total: 0,
  error: null,
  detail: null,
  finishedAt: null,
})

interface UsageCacheEntry {
  snapshot?: UsageSnapshot
  fetchedAt?: number
  inflight?: Promise<UsageSnapshot>
  inflightForced?: boolean
}

interface RelayUsageEntry extends UsageCacheEntry {
  /** Host-local equality tag, never exported to clients or persisted. */
  readonly identity: string
  readonly scopeId: string
}

interface RelayUsageSlot {
  issued: number
  resolved: number
  entry?: RelayUsageEntry
}

function relayFailure(family: FamilyDefinition, code: string, detail: string, scopeId?: string): UsageSnapshot {
  return {
    status: 'error', gateway: family.gateway, group: family.id, updatedAt: new Date().toISOString(),
    ...(scopeId ? { scopeId } : {}),
    balance: null, unit: null, todayRequests: null, todayTokens: null, error: { code, detail },
  }
}

export interface ControllerOptions {
  ctx: HostContextLike
  backend: ProviderBackend
  catalog: CatalogStore
  config: ThirdPartyHostConfig
  fetchImpl?: typeof fetch
  antigravity?: AntigravityHostController
  /** Model capability specs; defaults to the models.dev-backed source. */
  specs?: ModelSpecSource
}

interface GrokAttemptState {
  status: GrokOauthStatus
  notices: GrokOauthNoticeView[]
  error: string | null
  controller: AbortController
}

function describeGrokAuthorization(auth: AuthorizationServiceLike | undefined) {
  try {
    return auth?.describe(GROK_CREDENTIAL_KEY)
  } catch {
    return undefined
  }
}

export class ThirdPartyController {
  private readonly _ctx: HostContextLike
  private readonly _backend: ProviderBackend
  private readonly _catalog: CatalogStore
  private readonly _config: ThirdPartyHostConfig
  private readonly _fetchImpl: typeof fetch
  private readonly _antigravity: AntigravityHostController | undefined
  private readonly _specs: ModelSpecSource
  private readonly _jobs: Record<GroupId, GroupJobView> = {
    claude: idleJob(),
    codex: idleJob(),
    'rc-claude': idleJob(),
    'rc-codex': idleJob(),
    'grok-xai': idleJob(),
    'qwen-plan': idleJob(),
    zai: idleJob(),
    minimax: idleJob(),
  }
  private _grokAttempt: GrokAttemptState | undefined
  private _grokConnectTask: Promise<void> | undefined
  private readonly _grokCredentialHealth = new GrokCredentialHealth()
  private readonly _usageCache = new Map<GatewayId, UsageCacheEntry>()
  private readonly _relayUsage = new Map<GroupId, RelayUsageSlot>()
  private readonly _usageSalt = randomBytes(32)
  private _syncTail: Promise<void> = Promise.resolve()
  private _syncTimer: ReturnType<typeof setTimeout> | undefined
  private _syncTrigger: SyncTrigger = 'volatile'
  private readonly _lastSync: Partial<Record<GroupId, GroupSyncRecord>> = {}
  private readonly _jobControllers: Partial<Record<GroupId, AbortController>> = {}
  private readonly _volatileDeferredGroups = new Set<GroupId>()
  private _disposed = false

  constructor(options: ControllerOptions) {
    this._ctx = options.ctx
    this._backend = options.backend
    this._catalog = options.catalog
    this._config = options.config
    this._fetchImpl = options.fetchImpl ?? fetch
    this._antigravity = options.antigravity
    this._specs = options.specs ?? new ModelsDevSource({ cachePath: null, offline: true, snapshot: MODELS_DEV_SNAPSHOT })
  }

  get antigravity(): AntigravityHostController | undefined {
    return this._antigravity
  }

  /** Coding-plan quota readers (Qwen / Z.ai / MiniMax), merged from dsh-coding-plan-usage. */
  get plans(): PlanController {
    if (!this._plans) {
      this._plans = new PlanController(this._ctx, { fetchImpl: this._fetchImpl })
    }
    return this._plans
  }

  private _plans?: PlanController

  private resolveRoot(family: FamilyDefinition, profile?: StoredProviderProfile): string {
    return rootFor(family, this._config, profile?.baseURL)
  }

  /**
   * Build a synthetic profile view combining `liveProfile` metadata with `CatalogStore` (which
   * retains hidden models omitted from `llm-pi-ai`). Prevents scans, spec-fills, and prunes on
   * `catalog-key` providers from losing or re-adding hidden user-tuned models.
   */
  private hydratedCatalogProfile(
    group: GroupId,
    liveProfile: StoredProviderProfile | undefined,
  ): StoredProviderProfile | undefined {
    const allModels = this._catalog.hydrateFromProfile(group, liveProfile)
    if (!liveProfile && allModels.length === 0) return undefined
    if (liveProfile?.modelOverrides && Object.keys(liveProfile.modelOverrides).length > 0) {
      return liveProfile
    }
    if (liveProfile && liveProfile.models !== undefined && !Array.isArray(liveProfile.models)) {
      return liveProfile
    }
    return { ...(liveProfile ?? {}), models: allModels }
  }

  /** Serialize backend/catalog mutations behind the same FIFO tail as `syncVolatileConfig`. */
  private enqueueMutation<T>(fn: () => Promise<T>): Promise<T> {
    const next = this._syncTail.then(fn)
    this._syncTail = next.then(
      () => undefined,
      () => undefined,
    )
    return next
  }

  private flushDeferredVolatileIfNeeded(group: GroupId): void {
    if (this._volatileDeferredGroups.delete(group) && !this._disposed) {
      this.scheduleVolatileSync(0, 'volatile')
    }
  }

  private hiddenSet(): Set<string> {
    return new Set(canonicalHiddenModels(this._config.hiddenModels))
  }

  private async keyConfigured(family: FamilyDefinition): Promise<boolean> {
    if (!family.keyRef) return false
    try {
      return (await this._ctx.credentials.describe(family.keyRef))?.configured === true
    } catch {
      return false
    }
  }

  private async storedKey(family: FamilyDefinition): Promise<string | undefined> {
    if (!family.keyRef) return undefined
    const hit = await this._ctx.credentials.resolve(family.keyRef)
    return typeof hit?.value === 'string' && hit.value.length > 0 ? hit.value : undefined
  }

  private getGrokOauthStateView(reauthRequired: boolean): GrokOauthStateView {
    const desc = describeGrokAuthorization(resolveAuthorizationService(this._ctx))
    const oauthMethod = desc?.methods?.find((m) => m.id === 'oauth')
    const current = this._grokAttempt
    return {
      authAvailable: oauthMethod !== undefined,
      methodLabel: typeof oauthMethod?.label === 'string' ? oauthMethod.label : null,
      status: current?.status ?? 'idle',
      inFlight: desc?.inFlight === true || current?.status === 'pending',
      notices: current ? current.notices.map((n) => ({ ...n })) : [],
      error: current?.error ?? null,
      reauthRequired,
    }
  }

  async getGroupState(group: GroupId): Promise<GroupStateView> {
    const family = FAMILIES[group]
    const profile = this._backend.readProfile(family)
    let root: string
    try {
      root = this.resolveRoot(family, profile)
    } catch {
      // Never let a malformed custom URL in volatile settings crash getAllStates() and lock out Settings UI.
      root = family.defaultRoot
    }
    const allCatalogModels = this._catalog.hydrateFromProfile(group, profile)
    const savedCatalog = this._catalog.get(group)
    const hidden = this.hiddenSet()

    const configured = profile !== undefined || (savedCatalog !== undefined && savedCatalog.models.length > 0)
    const repairReasons = profile === undefined ? [] : family.repairReasons(profile)
    const report = savedCatalog?.report ?? null
    const reportById = new Map((report?.models ?? []).map((item) => [item.id, item]))

    const models: GroupModelView[] = allCatalogModels
      .filter((m): m is StoredModelLike & { id: string } => typeof m?.id === 'string' && m.id.length > 0)
      .map((m) => {
        const hideKey = modelHideKey(family.providerId, m.id)
        const rep = reportById.get(m.id)
        const efforts =
          m.reasoningEfforts !== null && m.reasoningEfforts !== false && typeof m.reasoningEfforts === 'object'
            ? Object.keys(m.reasoningEfforts)
            : []
        return {
          id: m.id,
          ...(typeof m.name === 'string' && m.name.length > 0 && m.name !== m.id ? { name: m.name } : {}),
          hideKey,
          providerId: family.providerId,
          group: family.id,
          efforts,
          ...(m.reasoningEfforts === false ? { effortsDisabled: true } : {}),
          maxTokens: typeof m.maxTokens === 'number' ? m.maxTokens : null,
          contextWindow: typeof m.contextWindow === 'number' ? m.contextWindow : null,
          ...(Array.isArray(m.input) ? { input: [...m.input] } : {}),
          ...(m.pricing ? { pricing: { ...m.pricing } } : {}),
          hidden: hidden.has(hideKey),
          ...(rep ? { verified: rep.verified } : {}),
          ...(rep?.reason ? { reason: rep.reason } : {}),
        }
      })

    const allHidden = configured && models.length > 0 && models.every((m) => m.hidden)
    const routeReady = allHidden ? true : await this._backend.isRouteReady(family, profile)
    // Rows that are bare, or that have metadata but no thinking ladder, and that the spec source
    // can describe. Counted from memory only: this runs on every state refresh and must never
    // wait on a models.dev fetch (undefined = source still loading, the UI shows no button yet).
    const specFillPending = family.authKind === 'catalog-key'
      ? countSpecFillNow(family, { ...(profile ?? {}), models: allCatalogModels }, this._specs)
      : 0
    const grok = family.authKind === 'oauth' ? await getGrokCredentialState(this._ctx, this._grokCredentialHealth) : undefined

    return {
      group: family.id,
      providerId: family.providerId,
      gateway: family.gateway,
      baseURL: family.baseFor(root),
      keySet: grok?.keySet ?? await this.keyConfigured(family),
      configured,
      allHidden,
      needsRepair: repairReasons.length > 0,
      repairReasons,
      routeReady,
      canEdit: this._backend.canEdit(),
      models,
      specFillPending,
      job: { ...this._jobs[group] },
      report,
      lastSync: this._lastSync[group] ?? null,
      ...(grok ? { oauth: this.getGrokOauthStateView(grok.reauthRequired) } : {}),
    }
  }

  private recordSync(group: GroupId, trigger: SyncTrigger, outcome: SyncOutcome, extra: SyncRecordExtra = {}): void {
    this._lastSync[group] = { at: Date.now(), trigger, outcome, ...extra }
  }

  async getAllStates(): Promise<AllStatesResult> {
    const entries = await Promise.all(GROUP_IDS.map(async (id) => [id, await this.getGroupState(id)] as const))
    const groups = Object.fromEntries(entries) as Record<GroupId, GroupStateView>
    return {
      groups,
      hiddenModels: canonicalHiddenModels(this._config.hiddenModels),
      usagePillEnabled: this._config.usagePillEnabled !== false,
      usagePollMinutes:
        typeof this._config.usagePollMinutes === 'number' && Number.isFinite(this._config.usagePollMinutes)
          ? Math.max(0, Math.min(60, Math.trunc(this._config.usagePollMinutes)))
          : 5,
    }
  }

  async startGrokSignIn(): Promise<GroupStateView> {
    if (this._disposed) throw new StarapiError('BUSY', 'controller is disposed')
    const auth = resolveAuthorizationService(this._ctx)
    const desc = describeGrokAuthorization(auth)
    if (!auth || !desc?.methods?.some((method) => method.id === 'oauth')) {
      throw new StarapiError('GROK_AUTH_UNAVAILABLE', 'xAI device authorization is not registered in this profile')
    }
    if (this._grokAttempt?.status === 'pending' || desc.inFlight) {
      return this.getGroupState('grok-xai')
    }

    const next: GrokAttemptState = {
      status: 'pending',
      notices: [],
      error: null,
      controller: new AbortController(),
    }
    this._grokAttempt = next

    // DSH commits the replacement only after authorization. Keep any stale grant until then.
    void Promise.resolve()
      .then(() => auth.begin({
        key: GROK_CREDENTIAL_KEY,
        method: 'oauth',
        signal: next.controller.signal,
        interaction: {
          notify(notice) {
            next.notices.push({
              message: typeof notice?.message === 'string' ? notice.message : '',
              ...(typeof notice?.url === 'string' && notice.url.length > 0 ? { url: notice.url } : {}),
              ...(typeof notice?.code === 'string' && notice.code.length > 0 ? { code: notice.code } : {}),
            })
            if (next.notices.length > 20) {
              next.notices.splice(0, next.notices.length - 20)
            }
          },
          prompt() {
            return Promise.reject(new Error('Grok device sign-in does not accept manual prompts'))
          },
        },
      }))
      .then(async (outcome) => {
        if (this._disposed || this._grokAttempt !== next) return
        if (outcome.status !== 'authorized') {
          next.status = outcome.status === 'cancelled' ? 'cancelled' : 'failed'
          return
        }
        next.status = 'authorized'
        this.invalidateUsageCache('xai')
        // A pre-login sync may be finishing with the previous grant. After it settles, resync
        // with the newly committed grant instead of leaving its failure as the last job.
        if (this._jobs['grok-xai'].running) await this._grokConnectTask
        if (!this._disposed && this._grokAttempt === next && !this._jobs['grok-xai'].running) {
          try {
            await this.startConnect('grok-xai')
          } catch (err) {
            this._ctx.logger?.warn?.(`starapi: grok-xai post-login model sync failed: ${syncErrorText(err)}`)
          }
        }
      })
      .catch(() => {
        if (this._grokAttempt !== next) return
        if (next.controller.signal.aborted) {
          next.status = 'cancelled'
          next.error = null
        } else {
          next.status = 'failed'
          // The provider's error can contain OAuth response content. Never send it over RPC.
          next.error = 'xAI device sign-in failed; start a new attempt'
        }
      })

    return this.getGroupState('grok-xai')
  }

  async cancelGrokSignIn(): Promise<GroupStateView> {
    if (this._grokAttempt && this._grokAttempt.status === 'pending') {
      // Abort only our attempt, not a Device OAuth attempt opened from another DSH surface.
      this._grokAttempt.controller.abort()
      this._grokAttempt = { ...this._grokAttempt, status: 'cancelled', error: null }
    }
    return this.getGroupState('grok-xai')
  }

  async startConnect(group: GroupId, rawKey?: string): Promise<GroupStateView> {
    if (this._disposed) throw new StarapiError('BUSY', 'controller is disposed')
    const family = FAMILIES[group]
    if (this._jobs[group].running) {
      throw new StarapiError('BUSY', 'a connect run is already in progress')
    }
    const jobController = new AbortController()
    this._jobControllers[group] = jobController
    if (family.authKind === 'oauth') {
      this._jobs[group] = { ...idleJob(), running: true, phase: 'starting' }
      this.invalidateUsageCache(family.gateway)
      this._grokConnectTask = this.runGrokConnectJob(family, jobController.signal)
      return this.getGroupState(group)
    }
    if (family.authKind === 'catalog-key') {
      this._jobs[group] = { ...idleJob(), running: true, phase: 'starting' }
      // Keep the last successful scan report: it is the trusted live-ID set used by the
      // supported-model check and the prune allow-list. Clearing it up-front meant a failed scan
      // (network / no key / timeout) left `report = null`, so every Day-0 model outside the static
      // plan list looked unsupported and became prunable. `setConnected` replaces it on success.
      this.invalidateUsageCache(family.gateway)
      void this.runCatalogConnectJob(family, jobController.signal)
      return this.getGroupState(group)
    }
    const typedKey = rawKey === undefined || rawKey === null || rawKey === '' ? undefined : normalizeKey(rawKey)
    this._jobs[group] = { ...idleJob(), running: true, phase: 'starting' }
    this.invalidateUsageCache(family.gateway)
    void this.runConnectJob(family, typedKey, jobController.signal)
    return this.getGroupState(group)
  }

  /**
   * Built-in catalog provider (`qwen-token-plan` / `zai` / `minimax`): scan the live endpoint and
   * **append** only the IDs the route does not already declare. Existing model objects — which may
   * carry the user's hand-tuned `reasoningEfforts` / `compat` — are never rewritten.
   */
  private async runCatalogConnectJob(family: FamilyDefinition, signal: AbortSignal): Promise<void> {
    const update = (patch: Partial<GroupJobView>): void => {
      this._jobs[family.id] = { ...this._jobs[family.id], ...patch }
    }
    let keyForRedaction: string | undefined
    try {
      this._backend.assertAvailable()
      update({ phase: 'key' })
      const key = await this.storedKey(family)
      if (!key) {
        throw new StarapiError('NO_KEY', `no ${family.keyRef} is stored; add the provider key in DSH first`)
      }
      keyForRedaction = key
      if (this._disposed || signal.aborted) return

      update({ phase: 'models', done: 0, total: 0 })
      const initialProfile = this._backend.readProfile(family)
      const root = this.resolveRoot(family, initialProfile)
      const { ids, skipped } = await scanCatalogModels(family, root, key, this._fetchImpl)
      if (this._disposed || signal.aborted) return
      update({ done: ids.length, total: ids.length })

      update({ phase: 'saving' })
      const added = await this.enqueueMutation(async () => {
        if (this._disposed || signal.aborted) return [] as string[]
        const liveProfile = this._backend.readProfile(family)
        const hydrated = this.hydratedCatalogProfile(family.id, liveProfile)
        const plan = await planCatalogModels(family, hydrated, ids, this._specs)
        if (plan.refusal) {
          throw new StarapiError(
            'CATALOG_UNSAFE',
            plan.refusal === 'model-overrides'
              ? 'this route has modelOverrides; review them in DSH before scanning'
              : 'this route has a non-array models value; nothing was changed',
          )
        }
        const report: ConnectReportView = {
          at: Date.now(),
          models: ids.map((id) => ({ id, verified: true, maxTokens: 0 })),
          dropped: [],
          skipped,
          upstreamDown: false,
        }
        const catalogModels = plan.value as BuiltModelEntry[]

        if (plan.added.length > 0) {
          const hidden = this.hiddenSet()
          const visible = plan.value.filter(
            (m) => typeof m?.id === 'string' && !hidden.has(modelHideKey(family.providerId, m.id)),
          )
          if (visible.length === 0) {
            this.recordSync(family.id, 'rpc', 'skipped:catalog-protected', {
              visible: 0,
              total: plan.value.length,
            })
          } else {
            await this._backend.writeModels(family, this.resolveRoot(family, liveProfile), visible, liveProfile)
          }
        }
        // A failed settings write must not mark newly found IDs as installed. The next
        // scan would otherwise hydrate from this cache and incorrectly skip the retry.
        this._catalog.setConnected(family.id, catalogModels, report, liveProfile)
        return plan.added
      })

      this.invalidateUsageCache(family.gateway)
      update({
        running: false,
        phase: 'done',
        error: null,
        detail: added.length > 0 ? `added: ${added.join(', ')}` : 'already up to date',
        finishedAt: Date.now(),
      })
    } catch (error) {
      if (this._disposed || signal.aborted) {
        update({ running: false, phase: 'idle', error: null, detail: null, finishedAt: Date.now() })
        return
      }
      const secrets = keyForRedaction ? [keyForRedaction] : []
      const detail = error instanceof StarapiError ? redact(error.detail, secrets) : redact(error, secrets)
      this._ctx.logger?.warn?.(`starapi: ${family.id} catalog scan failed: ${detail}`)
      update({
        running: false,
        phase: 'failed',
        error: error instanceof StarapiError ? error.code : 'FAILED',
        detail,
        finishedAt: Date.now(),
      })
    } finally {
      if (this._jobControllers[family.id]?.signal === signal) {
        delete this._jobControllers[family.id]
      }
      this.flushDeferredVolatileIfNeeded(family.id)
    }
  }

  private async runGrokConnectJob(family: FamilyDefinition, signal: AbortSignal): Promise<void> {
    const update = (patch: Partial<GroupJobView>): void => {
      this._jobs[family.id] = { ...this._jobs[family.id], ...patch }
    }
    let tokenForRedaction: string | undefined
    try {
      this._backend.assertAvailable()
      update({ phase: 'key' })
      const token = await resolveGrokAccessToken(this._ctx, this._fetchImpl, this._grokCredentialHealth)
      tokenForRedaction = token
      if (this._disposed || signal.aborted) return

      update({ phase: 'models', done: 0, total: 0 })
      // Seed from the stored catalog so a sparse/failed detail call cannot erase known tiers.
      const previousEntries = (this._catalog.get(family.id)?.models ?? []) as BuiltModelEntry[]
      const { entries, skipped } = await fetchGrokCatalog(
        token,
        this._fetchImpl,
        this._ctx.logger,
        (done, total) => update({ done, total }),
        previousEntries,
      )
      if (this._disposed || signal.aborted) return

      update({ phase: 'saving' })
      const report: ConnectReportView = {
        at: Date.now(),
        models: entries.map((entry) => ({
          id: entry.id,
          verified: true,
          maxTokens: entry.maxTokens ?? 0,
        })),
        dropped: [],
        skipped,
        upstreamDown: false,
      }

      await this.enqueueMutation(async () => {
        if (this._disposed || signal.aborted) return
        const existingProfile = this._backend.readProfile(family)
        const root = this.resolveRoot(family, existingProfile)
        const hidden = this.hiddenSet()
        const visible = entries.filter((entry) => !hidden.has(modelHideKey(family.providerId, entry.id)))
        const preserved = existingProfile ?? this._catalog.get(family.id)?.preservedProfile
        await this._backend.writeModels(family, root, visible, preserved)
        this._catalog.setConnected(family.id, entries, report, existingProfile)
      })

      this.invalidateUsageCache(family.gateway)
      update({ running: false, phase: 'done', error: null, detail: null, finishedAt: Date.now() })
    } catch (error) {
      if (this._disposed || signal.aborted) {
        update({ running: false, phase: 'idle', error: null, detail: null, finishedAt: Date.now() })
        return
      }
      if (tokenForRedaction && isGrokSignInRequired(error)) {
        this._grokCredentialHealth.rejectAccess(tokenForRedaction)
        this.invalidateUsageCache(family.gateway)
      }
      const secrets = tokenForRedaction ? [tokenForRedaction] : []
      const detail = error instanceof StarapiError ? redact(error.detail, secrets) : redact(error, secrets)
      this._ctx.logger?.warn?.(`starapi: ${family.id} sync failed: ${detail}`)
      update({
        running: false,
        phase: 'failed',
        error: error instanceof StarapiError ? error.code : 'FAILED',
        detail,
        finishedAt: Date.now(),
      })
    } finally {
      if (this._jobControllers[family.id]?.signal === signal) {
        delete this._jobControllers[family.id]
      }
      this.flushDeferredVolatileIfNeeded(family.id)
    }
  }

  private async runConnectJob(family: FamilyDefinition, typedKey: string | undefined, signal: AbortSignal): Promise<void> {
    const update = (patch: Partial<GroupJobView>): void => {
      this._jobs[family.id] = { ...this._jobs[family.id], ...patch }
    }
    let keyForRedaction: string | undefined = typedKey
    try {
      this._backend.assertAvailable()
      const storedKey = await this.storedKey(family).catch((error: unknown) => {
        if (typedKey === undefined) throw error
        return undefined
      })
      const key = typedKey ?? storedKey
      keyForRedaction = key
      if (key === undefined) throw new StarapiError('NO_KEY', 'no key was given and none is stored')
      if (this._disposed || signal.aborted) return

      const root = this.resolveRoot(family)
      update({ phase: 'key' })
      const listed = await listModels(family, root, key, this._fetchImpl, signal)
      if (this._disposed || signal.aborted) return
      if (typedKey !== undefined) {
        await this._ctx.credentials.set(family.keyRef, typedKey)
        this._relayUsage.delete(family.id)
      }

      update({ phase: 'models', total: listed.ids.length, done: 0 })
      const budgetMs =
        typeof this._config.probeBudgetMs === 'number' && this._config.probeBudgetMs >= 5_000
          ? this._config.probeBudgetMs
          : DEFAULT_PROBE_BUDGET_MS
      const probeTimeoutMs =
        typeof this._config.probeTimeoutMs === 'number' && this._config.probeTimeoutMs >= 2_000
          ? this._config.probeTimeoutMs
          : DEFAULT_PROBE_TIMEOUT_MS
      const deadline = Date.now() + budgetMs

      const probes = await mapLimit(listed.ids, PROBE_CONCURRENCY, async (id) => {
        const outcome = await probeFamilyModel(family, root, key, id, deadline, probeTimeoutMs, this._fetchImpl, signal)
        update({ done: this._jobs[family.id].done + 1 })
        return outcome
      })
      if (this._disposed || signal.aborted) return

      if (probes.some((probe) => probe.state === 'auth')) {
        throw new StarapiError('KEY_INVALID', `${family.displayName} refused the key on a model call`)
      }
      const kept = probes.filter((probe) => probe.state !== 'missing')
      if (kept.length === 0) {
        throw new StarapiError('NO_USABLE_MODELS', 'the account cannot call any listed model')
      }

      update({ phase: 'saving' })
      // Merge only from the catalog attached to the same route. Do not carry cached route
      // observations across a known mirror or manually entered key change.
      const previous = this._catalog.get(family.id)
      const sameScope = (typedKey === undefined || typedKey === storedKey)
        && previous?.preservedProfile?.baseURL === family.managedBaseUrl(root)
      const previousById = new Map(
        (sameScope ? previous?.models ?? [] : []).map((entry) => [entry.id, entry]),
      )
      const entries = kept.map((probe) => buildRelayModelEntry(family, probe, listed.specs.get(probe.id), previousById.get(probe.id)))
      const report: ConnectReportView = {
        at: Date.now(),
        models: kept.map((probe, idx) => ({
          id: probe.id,
          verified: probe.verified === true,
          maxTokens: entries[idx]!.maxTokens ?? 0,
          ...(probe.reason === undefined ? {} : { reason: probe.reason }),
        })),
        dropped: probes.filter((probe) => probe.state === 'missing').map((probe) => probe.id),
        skipped: listed.skipped,
        upstreamDown: kept.every((probe) => probe.state === 'unknown'),
      }

      await this.enqueueMutation(async () => {
        if (this._disposed || signal.aborted) return
        const existingProfile = this._backend.readProfile(family)
        const hidden = this.hiddenSet()
        const visible = entries.filter((entry) => !hidden.has(modelHideKey(family.providerId, entry.id)))
        const preserved = existingProfile ?? previous?.preservedProfile
        await this._backend.writeModels(family, root, visible, preserved)
        this._catalog.setConnected(family.id, entries, report, { ...preserved, baseURL: family.managedBaseUrl(root) })
      })

      this.invalidateUsageCache(family.gateway)
      update({ running: false, phase: 'done', error: null, detail: null, finishedAt: Date.now() })
    } catch (error) {
      if (this._disposed || signal.aborted) {
        update({ running: false, phase: 'idle', error: null, detail: null, finishedAt: Date.now() })
        return
      }
      const secrets = keyForRedaction ? [keyForRedaction] : []
      const detail = error instanceof StarapiError ? redact(error.detail, secrets) : redact(error, secrets)
      this._ctx.logger?.warn?.(`starapi: ${family.id} connect failed: ${detail}`)
      update({
        running: false,
        phase: 'failed',
        error: error instanceof StarapiError ? error.code : 'FAILED',
        detail,
        finishedAt: Date.now(),
      })
    } finally {
      if (this._jobControllers[family.id]?.signal === signal) {
        delete this._jobControllers[family.id]
      }
      this.flushDeferredVolatileIfNeeded(family.id)
    }
  }

  /**
   * Adapt a coding-plan quota read into the shared `UsageSnapshot` the composer pill consumes.
   * `balance` carries the remaining percentage of the tightest window so the existing pill tone
   * logic works unchanged; the raw plan payload rides along in `subscription` for the popover.
   */
  private async readPlanUsage(group: CatalogGroupId, force: boolean): Promise<UsageSnapshot> {
    const family = FAMILIES[group]
    const provider = group === 'qwen-plan' ? 'qwen' : group === 'zai' ? 'zai' : 'minimax'
    const view = await this.plans.readUsage(provider, force)
    const usage = (view.usage ?? {}) as Record<string, unknown>
    const percents = [
      usage.monthPercent, usage.fiveHourPercent, usage.weekPercent,
      usage.sessionPercent,
    ].filter((v): v is number => typeof v === 'number' && Number.isFinite(v))
    const worst = percents.length > 0 ? Math.max(...percents) : undefined
    const base = {
      gateway: family.gateway,
      group: family.id,
      updatedAt: new Date(view.fetchedAt).toISOString(),
      balance: worst === undefined ? null : Math.max(0, 100 - worst),
      unit: worst === undefined ? null : '%',
      todayRequests: null,
      todayTokens: null,
    }
    if (view.error || !view.usage) {
      return {
        ...base,
        status: 'error',
        planUsage: null,
        error: { code: view.error ?? 'PLAN_NO_USAGE', detail: view.error ?? 'no quota returned' },
      }
    }
    return {
      ...base,
      status: 'ok',
      planUsage: usage,
      subscription: usage as unknown as GrokSubscriptionUsageView,
    }
  }

  /**
   * Fill vendor-verified specs into bare `{ id }` rows. Never touches an entry the user authored,
   * so this is safe to run at any time and is idempotent (a second run finds nothing to fill).
   */
  async fillCatalogSpecs(group: GroupId): Promise<GroupStateView> {
    const family = FAMILIES[group]
    if (family.authKind !== 'catalog-key') {
      throw new StarapiError('CATALOG_PROTECTED', 'only built-in catalog providers support spec filling')
    }
    if (this._jobs[group].running) throw new StarapiError('BUSY', 'a connect run is in progress')
    this._jobs[group] = { ...this._jobs[group], running: true, phase: 'saving' }
    try {
      await this.enqueueMutation(async () => {
        const profile = this._backend.readProfile(family)
        const hydrated = this.hydratedCatalogProfile(group, profile)
        if (this._disposed) return
        const { value, filled, effortFilled } = await planSpecFill(family, hydrated, this._specs)
        if (this._disposed || (filled.length === 0 && effortFilled.length === 0)) return

        const hidden = this.hiddenSet()
        const visible = value.filter(
          (m) => typeof m?.id === 'string' && !hidden.has(modelHideKey(family.providerId, m.id)),
        )
        if (visible.length === 0) {
          throw new StarapiError(
            'CATALOG_PROTECTED',
            `${family.displayName} is a built-in DSH provider; unhide at least one model before updating its route`,
          )
        }
        await this._backend.writeModels(family, this.resolveRoot(family, profile), visible, profile)
        // Refresh the cached rows too (including hidden ones), otherwise unhiding later restores bare rows.
        const current = this._catalog.get(group)
        if (current || value.length > visible.length) {
          this._catalog.setConnected(
            group,
            value as BuiltModelEntry[],
            current?.report ?? { at: Date.now(), models: [], dropped: [], skipped: [], upstreamDown: false },
            profile,
          )
        }
        this._ctx.logger?.info?.(`starapi: filled specs for ${filled.length} model(s), effort ladders for ${effortFilled.length} on ${family.providerId}`)
      })
    } finally {
      this._jobs[group] = { ...this._jobs[group], running: false, phase: this._jobs[group].phase === 'saving' ? 'idle' : this._jobs[group].phase }
      this.flushDeferredVolatileIfNeeded(group)
    }
    return this.getGroupState(group)
  }

  /**
   * Remove configured models the subscription plan does not include. Explicit and opt-in: the
   * caller passes the exact IDs it showed the user, and anything not in that list is preserved
   * byte-for-byte. Never touches `apiKeyEnv`, `compat`, `modelOverrides` or any other profile field.
   */
  async pruneCatalogModels(group: GroupId, ids: readonly string[]): Promise<GroupStateView> {
    const family = FAMILIES[group]
    if (family.authKind !== 'catalog-key') {
      throw new StarapiError('CATALOG_PROTECTED', 'only built-in catalog providers support pruning')
    }
    if (this._jobs[group].running) throw new StarapiError('BUSY', 'a connect run is in progress')
    this._jobs[group] = { ...this._jobs[group], running: true, phase: 'saving' }
    try {
      await this.enqueueMutation(async () => {
        if (this._disposed) return
        const profile = this._backend.readProfile(family)
        const raw = Array.isArray(profile?.models) ? profile!.models! : []
        const allModels = this._catalog.hydrateFromProfile(group, profile)
        const liveReportIds = new Set(
          (this._catalog.get(group)?.report?.models ?? []).map((m) => m.id),
        )

        // The route may already be correct while the catalog still holds stale rows (an earlier prune
        // removed them from the route only). Considering the profile alone would make such leftovers
        // impossible to clear, so the allow-list spans both sources.
        const allowed = new Set<string>([
          ...unsupportedConfiguredIds(family, profile, liveReportIds),
          ...allModels
            .map((m) => (typeof m?.id === 'string' ? m.id : ''))
            .filter((id) => id.length > 0 && !isCatalogModelSupported(family.id, id, liveReportIds)),
        ])
        const target = new Set(ids.filter((id) => allowed.has(id)))
        if (target.size === 0) return

        const keptProfileRows = raw.filter((m) => !(typeof m?.id === 'string' && target.has(m.id)))
        const keptAllRows = allModels.filter((m) => !(typeof m?.id === 'string' && target.has(m.id)))
        const hidden = this.hiddenSet()
        const visible = keptAllRows.filter(
          (m) => typeof m?.id === 'string' && !hidden.has(modelHideKey(family.providerId, m.id)),
        )
        // Guard before mutating catalog or profile: if supported models still exist (e.g. hidden in
        // CatalogStore) but none are visible, refuse rather than clearing `profile.models` and
        // accidentally exposing DSH's entire unhidden built-in catalog.
        if (keptProfileRows.length !== raw.length && keptAllRows.length > 0 && visible.length === 0) {
          throw new StarapiError(
            'CATALOG_PROTECTED',
            `${family.displayName} is a built-in DSH provider; unhide at least one supported model before pruning`,
          )
        }
        // Only rewrite the route when it actually still contains a targeted row.
        if (keptProfileRows.length !== raw.length) {
          if (keptAllRows.length === 0) {
            // Every custom model was off-plan: drop only `profile.models` so DSH falls back to its built-in
            // catalog while keeping the user's `apiKeyEnv`, `compat`, and `headers` untouched.
            if (typeof this._backend.clearProfileModels === 'function') {
              await this._backend.clearProfileModels(family)
            } else {
              throw new StarapiError(
                'CATALOG_PROTECTED',
                `${family.displayName} is a built-in DSH provider; cannot remove its route entry`,
              )
            }
          } else {
            await this._backend.writeModels(family, this.resolveRoot(family, profile), visible, profile)
          }
        }
        // Drop them from the catalog too: hydrateFromProfile deliberately retains hidden models so they
        // can be re-shown, which would otherwise resurrect the pruned rows in the card forever.
        this._catalog.removeModels(group, [...target])
        const catalogKept = (this._catalog.get(group)?.models ?? keptAllRows) as BuiltModelEntry[]
        if (catalogKept.length === 0) {
          this._catalog.remove(group)
        } else {
          this._catalog.setConnected(group, catalogKept, this._catalog.get(group)?.report ?? {
            at: Date.now(), models: [], dropped: [], skipped: [], upstreamDown: false,
          }, this._backend.readProfile(family) ?? profile)
        }
        this._ctx.logger?.info?.(`starapi: pruned ${target.size} unsupported model(s) from ${family.providerId}`)
      })
    } finally {
      this._jobs[group] = { ...this._jobs[group], running: false, phase: this._jobs[group].phase === 'saving' ? 'idle' : this._jobs[group].phase }
      this.flushDeferredVolatileIfNeeded(group)
    }
    return this.getGroupState(group)
  }

  async removeGroup(group: GroupId, forgetKey = false): Promise<GroupStateView> {
    const family = FAMILIES[group]
    if (this._jobs[group].running) {
      throw new StarapiError('BUSY', 'a connect run is in progress')
    }
    if (family.authKind === 'catalog-key') {
      // This provider belongs to DSH's own Models settings, not to us. Deleting it here would take
      // the user's apiKeyEnv and tuned model list with it.
      throw new StarapiError(
        'CATALOG_PROTECTED',
        `${family.displayName} is a built-in DSH provider; remove it in DSH Models settings instead`,
      )
    }
    // Claim the group before queueing: without this, a `startConnect` arriving while we wait on
    // `_syncTail` would pass its BUSY check and then have its fresh job/profile wiped by us.
    this._jobs[group] = { ...this._jobs[group], running: true, phase: 'saving' }
    let removed = false
    try {
      await this.enqueueMutation(async () => {
        if (this._disposed) return
        await this._backend.removeProfile(family)
        this._catalog.remove(group)
        if (forgetKey) {
          if (family.authKind === 'oauth') {
            if (this._grokAttempt?.status === 'pending') {
              await this.cancelGrokSignIn()
            }
            this._grokAttempt = undefined
            await deleteGrokCredential(this._ctx)
          } else if (family.keyRef) {
            await this._ctx.credentials.unset(family.keyRef)
          }
        }
        this.invalidateUsageCache(family.gateway)
        this._jobs[group] = idleJob()
        this._volatileDeferredGroups.delete(group)
        removed = true
      })
    } finally {
      if (!removed) {
        this._jobs[group] = { ...this._jobs[group], running: false, phase: this._jobs[group].phase === 'saving' ? 'idle' : this._jobs[group].phase }
        this.flushDeferredVolatileIfNeeded(group)
      }
    }
    return this.getGroupState(group)
  }

  /**
   * Synchronize live `.volatile()` changes (`hiddenModels`, `roots`, `baseURL`)
   * into configured provider profiles without re-probing.
   */
  syncVolatileConfig(trigger: SyncTrigger = 'volatile'): Promise<void> {
    const run = this._syncTail.then(async () => {
      if (this._disposed) return
      const editable = this._backend.canEdit()
      const hidden = this.hiddenSet()
      for (const id of GROUP_IDS) {
        if (this._disposed) return
        if (!editable) {
          this.recordSync(id, trigger, 'skipped:no-editor', { detail: 'configEditor unavailable' })
          continue
        }
        if (this._jobs[id].running) {
          this._volatileDeferredGroups.add(id)
          this.recordSync(id, trigger, 'skipped:running')
          continue
        }
        const family = FAMILIES[id]
        const liveProfile = this._backend.readProfile(family)
        if (liveProfile) {
          this._catalog.preserveProfile(id, liveProfile)
        }
        const allModels = this._catalog.hydrateFromProfile(id, liveProfile)
        const saved = this._catalog.get(id)
        if (!liveProfile && (!saved || saved.models.length === 0)) continue

        // Skip touching unmigrated broken hand-made profiles until user explicitly clicks Repair,
        // but record why so the Models tab can say hiddenModels is not applied to this group.
        const repairReasons = liveProfile ? family.repairReasons(liveProfile) : []
        if (repairReasons.length > 0) {
          this.recordSync(id, trigger, 'skipped:repair', { detail: repairReasons.join(',') })
          this._ctx.logger?.info?.(`starapi: ${id} sync skipped; needs repair (${repairReasons.join(', ')})`)
          continue
        }

        const visible = allModels.filter(
          (m): m is StoredModelLike & { id: string } =>
            typeof m?.id === 'string' && !hidden.has(modelHideKey(family.providerId, m.id)),
        )
        const currentIds = (liveProfile?.models ?? []).map((m) => m.id).join('\0')
        const nextIds = visible.map((m) => m.id).join('\0')

        const counts = { visible: visible.length, total: allModels.length }

        // Per-group isolation: one failing route (including a malformed custom root URL) must not block the others.
        try {
          const root = this.resolveRoot(family, liveProfile)
          const expectedBaseUrl = family.managedBaseUrl(root)
          if (visible.length === 0 && family.authKind === 'catalog-key') {
            // Removing the route would delete a provider the user configured in DSH itself
            // (its apiKeyEnv and hand-tuned models). Refuse instead of destroying it.
            this.recordSync(id, trigger, 'skipped:catalog-protected', counts)
            continue
          }
          if (visible.length === 0) {
            if (liveProfile !== undefined) {
              await this._backend.removeProfile(family)
              this.recordSync(id, trigger, 'removed', counts)
              this._ctx.logger?.info?.(`starapi: ${id} all models hidden; route removed from llm-pi-ai`)
            } else {
              this.recordSync(id, trigger, 'unchanged', counts)
            }
          } else if (
            liveProfile === undefined
            || currentIds !== nextIds
            // `catalog-key` routes deliberately keep the user's own `baseURL` (e.g. MiniMax CN) and
            // `managedBaseUrl()` is undefined for them, so a drift check would rewrite dsh.yml on every pass.
            || (family.authKind !== 'catalog-key' && liveProfile.baseURL !== expectedBaseUrl)
          ) {
            await this._backend.writeModels(family, root, visible, saved?.preservedProfile)
            this.recordSync(id, trigger, 'written', counts)
            this._ctx.logger?.info?.(`starapi: ${id} synced ${visible.length}/${allModels.length} visible models`)
          } else {
            this.recordSync(id, trigger, 'unchanged', counts)
          }
        } catch (error) {
          const message = syncErrorText(error)
          this.recordSync(id, trigger, 'failed', { ...counts, error: message })
          this._ctx.logger?.warn?.(`starapi: ${id} hiddenModels sync failed: ${message}`)
        }
      }
    }).catch((error) => {
      this._ctx.logger?.warn?.(`starapi: volatile config sync failed: ${redact(error)}`)
    })
    this._syncTail = run
    return run
  }

  /** Debounced `syncVolatileConfig()`; see {@link VOLATILE_SYNC_DELAY_MS}. */
  scheduleVolatileSync(delayMs: number = VOLATILE_SYNC_DELAY_MS, trigger: SyncTrigger = 'volatile'): void {
    if (this._disposed) return
    if (this._syncTimer !== undefined) clearTimeout(this._syncTimer)
    // Coalesced bursts keep the latest trigger.
    this._syncTrigger = trigger
    this._syncTimer = setTimeout(() => {
      this._syncTimer = undefined
      void this.syncVolatileConfig(this._syncTrigger)
    }, delayMs)
  }

  /**
   * Explicit sync the Settings card calls right after saving `hiddenModels`, so visibility no
   * longer depends only on `loader/volatile-update`. Cancels any pending debounced run.
   */
  async syncVisibility(): Promise<AllStatesResult> {
    if (this._syncTimer !== undefined) {
      clearTimeout(this._syncTimer)
      this._syncTimer = undefined
    }
    this._antigravity?.syncLiveSettings()
    await this.syncVolatileConfig('rpc')
    return this.getAllStates()
  }

  private teardownLocalState(): void {
    this._disposed = true
    this._relayUsage.clear()
    if (this._syncTimer !== undefined) clearTimeout(this._syncTimer)
    this._syncTimer = undefined
    this._volatileDeferredGroups.clear()
    try {
      this._grokAttempt?.controller.abort()
    } catch {
      /* already settled */
    }
    this._grokAttempt = undefined
    for (const id of GROUP_IDS) {
      try {
        this._jobControllers[id]?.abort()
      } catch {
        /* ignore */
      }
      delete this._jobControllers[id]
    }
  }

  /** Cancel any pending debounced sync (plugin dispose). */
  dispose(): void {
    this.teardownLocalState()
    void this._antigravity?.dispose().catch(() => undefined)
    void this._plans?.disposeAsync().catch(() => undefined)
  }

  async disposeAsync(): Promise<void> {
    this.teardownLocalState()
    try {
      await this._antigravity?.dispose()
    } finally {
      await this._plans?.disposeAsync()
    }
  }

  invalidateUsageCache(gateway?: GatewayId): void {
    if (!gateway) {
      this._usageCache.clear()
      this._relayUsage.clear()
      this._plans?.invalidate()
      return
    }
    this._usageCache.delete(gateway)
    for (const group of this._relayUsage.keys()) {
      if (GROUP_META[group].gateway === gateway) this._relayUsage.delete(group)
    }
    if (gateway === 'qwen' || gateway === 'zai' || gateway === 'minimax') {
      this._plans?.invalidate(gateway)
    }
  }

  private async readGrokUsage(force: boolean): Promise<UsageSnapshot> {
    const gateway: GatewayId = 'xai'
    const group: GroupId = 'grok-xai'
    let entry = this._usageCache.get(gateway)
    if (!entry) {
      entry = {}
      this._usageCache.set(gateway, entry)
    }

    while (entry.inflight) {
      const existing = entry.inflight
      if (!force || entry.inflightForced) {
        return existing
      }
      await existing.catch(() => undefined)
    }

    const now = Date.now()
    if (!force && entry.snapshot?.status === 'ok' && entry.fetchedAt !== undefined && now - entry.fetchedAt < USAGE_CACHE_MS) {
      return entry.snapshot
    }

    const run = (async (): Promise<UsageSnapshot> => {
      let tokenForRedaction: string | undefined
      try {
        const token = await resolveGrokAccessToken(this._ctx, this._fetchImpl, this._grokCredentialHealth)
        tokenForRedaction = token
        const subscription = await fetchGrokSubscriptionUsage(token, this._fetchImpl)
        const snap: UsageSnapshot = {
          status: 'ok',
          gateway,
          group,
          updatedAt: new Date().toISOString(),
          balance: subscription.prepaidBalance ?? null,
          unit: subscription.prepaidBalance !== undefined ? 'USD' : null,
          todayRequests: null,
          todayTokens: null,
          subscription,
        }
        entry.snapshot = snap
        entry.fetchedAt = Date.now()
        return snap
      } catch (error) {
        if (isGrokSignInRequired(error)) {
          if (tokenForRedaction) this._grokCredentialHealth.rejectAccess(tokenForRedaction)
          entry.snapshot = undefined
        }
        const secrets = tokenForRedaction ? [tokenForRedaction] : []
        const code = error instanceof StarapiError ? error.code : 'UPSTREAM'
        const detail = error instanceof StarapiError ? redact(error.detail, secrets) : redact(error, secrets)
        return {
          status: 'error',
          gateway,
          group,
          updatedAt: new Date().toISOString(),
          balance: null,
          unit: null,
          todayRequests: null,
          todayTokens: null,
          subscription: null,
          error: { code, detail },
        }
      }
    })()

    entry.inflight = run
    entry.inflightForced = force
    try {
      return await run
    } finally {
      if (entry.inflight === run) {
        entry.inflight = undefined
        entry.inflightForced = false
      }
    }
  }

  async readUsage(req?: ReadUsageRequest): Promise<UsageSnapshot> {
    if (req?.gateway === 'xai' || req?.group === 'grok-xai') {
      return this.readGrokUsage(req?.force === true)
    }
    // Built-in catalog providers report subscription quota, not a relay balance. Reuse the merged
    // coding-plan readers so the composer pill works without any client-side special case.
    const planGroup = req?.group && isCatalogGroupId(req.group)
      ? req.group
      : req?.gateway === 'qwen' || req?.gateway === 'zai' || req?.gateway === 'minimax'
        ? (CATALOG_GROUP_IDS.find((id) => FAMILIES[id].gateway === req.gateway) ?? undefined)
        : undefined
    if (planGroup) {
      return this.readPlanUsage(planGroup, req?.force === true)
    }
    const force = req?.force === true
    // Only a gateway-only request may choose the first configured group. Never fall
    // through to a sibling after an explicit group selection or an upstream refusal.
    if (req?.group) return this.readRelayUsage(FAMILIES[req.group], force)
    const gateway = req?.gateway ?? 'starapi'
    const candidates = GROUP_IDS.filter((id) => GROUP_META[id].gateway === gateway)
    for (const id of candidates) {
      const result = await this.readRelayUsage(FAMILIES[id], force)
      if (result.error?.code !== 'NO_KEY') return result
    }
    return relayFailure(FAMILIES[candidates[0]!], 'NO_KEY', 'no key is stored')
  }

  /** Treat both dependency failures as unscoped: exception text can contain credentials or a private URL. */
  private async relayTarget(family: FamilyDefinition): Promise<{ key: string; root: string } | UsageSnapshot> {
    let key: string | undefined
    try {
      key = await this.storedKey(family)
    } catch {
      return relayFailure(family, 'USAGE_RPC', 'credential lookup failed')
    }
    if (!key) return relayFailure(family, 'NO_KEY', 'no key is stored')
    try {
      return { key, root: this.resolveRoot(family) }
    } catch {
      return relayFailure(family, 'BAD_BASE_URL', 'invalid relay root')
    }
  }

  private async readRelayUsage(family: FamilyDefinition, force: boolean): Promise<UsageSnapshot> {
    const group = family.id
    const changed = () => relayFailure(family, 'USAGE_SCOPE_CHANGED', 'usage scope changed during refresh')
    if (this._disposed) return changed()
    let slot = this._relayUsage.get(group)
    if (!slot) {
      slot = { issued: 0, resolved: 0 }
      this._relayUsage.set(group, slot)
    }
    // Resolve on every operation, including cache hits: credentials can rotate outside
    // this plugin. Neither a raw key nor a mirror URL is retained in the cache.
    const sequence = ++slot.issued
    const target = await this.relayTarget(family)
    if (this._relayUsage.get(group) !== slot) return changed()
    if ('status' in target) {
      if (sequence < slot.resolved) return changed()
      slot.resolved = sequence
      slot.entry = undefined
      return target
    }
    const { key, root } = target
    const identity = createHmac('sha256', this._usageSalt).update(root).update('\0').update(key).digest('hex')
    // An older credential lookup may complete after the new account has already loaded.
    if (sequence < slot.resolved && identity !== slot.entry?.identity) return changed()
    slot.resolved = Math.max(slot.resolved, sequence)
    if (slot.entry?.identity !== identity) slot.entry = { identity, scopeId: randomUUID() }
    const entry = slot.entry
    // Forced refresh bypasses a saved value, not an already executing live fetch.
    if (entry.inflight) return entry.inflight
    if (!force && entry.snapshot && entry.fetchedAt !== undefined && Date.now() - entry.fetchedAt < USAGE_CACHE_MS) {
      return entry.snapshot
    }

    const run = (async (): Promise<UsageSnapshot> => {
      let snap: UsageSnapshot
      try {
        const raw = await fetchRelayUsage(root, key, this._fetchImpl)
        snap = {
          status: 'ok', gateway: family.gateway, group, scopeId: entry.scopeId,
          updatedAt: new Date().toISOString(), ...raw,
        }
      } catch (error) {
        const code = error instanceof StarapiError ? error.code : 'UPSTREAM'
        const detail = error instanceof StarapiError ? redact(error.detail, [key]) : 'usage request failed'
        snap = relayFailure(family, code, detail, entry.scopeId)
      }
      // Do not deliver the previous account's late result, even to the original caller.
      if (this._relayUsage.get(group)?.entry !== entry) return changed()
      const current = await this.relayTarget(family)
      if (this._relayUsage.get(group)?.entry !== entry) return changed()
      if ('status' in current || current.key !== key || current.root !== root) {
        this._relayUsage.delete(group)
        // Never signal NO_KEY after an HTTP request: gateway-only callers must not retry a sibling.
        return 'status' in current && current.error?.code !== 'NO_KEY' ? current : changed()
      }
      // Don't restore a previous balance on failure. Cool down automatic retries for
      // one TTL after an explicit denial; a manual retry always bypasses this.
      entry.snapshot = snap.status === 'ok' || snap.error?.code === 'USAGE_FORBIDDEN' ? snap : undefined
      entry.fetchedAt = Date.now()
      return snap
    })()

    entry.inflight = run
    try {
      return await run
    } finally {
      entry.inflight = undefined
    }
  }

  async testModel(req: TestModelRequest): Promise<TestModelResult> {
    if (req.group === AGY_PROVIDER_ID) {
      if (!this._antigravity) {
        throw new StarapiError('LLM_UNAVAILABLE', 'the antigravity-acp host is not mounted')
      }
      return this._antigravity.testModel({
        model: req.model,
        ...(req.effort !== undefined ? { effort: req.effort } : {}),
      })
    }
    const family = FAMILIES[req.group]
    const llm = this._ctx.get?.('llm') as LlmServiceLike | undefined
    if (llm === undefined) {
      throw new StarapiError('LLM_UNAVAILABLE', 'the llm service is not mounted')
    }
    const profile = this._backend.readProfile(family)
    const entry = Array.isArray(profile?.models)
      ? profile!.models!.find((candidate) => candidate?.id === req.model)
      : undefined
    if (entry === undefined) {
      throw new StarapiError('UNKNOWN_MODEL', `that model is not active on the ${family.providerId} route`)
    }
    const efforts =
      entry.reasoningEfforts !== null && entry.reasoningEfforts !== false && typeof entry.reasoningEfforts === 'object'
        ? entry.reasoningEfforts
        : {}
    if (req.effort !== undefined && !Object.hasOwn(efforts, req.effort)) {
      throw new StarapiError('UNKNOWN_EFFORT', 'that model does not offer this thinking level')
    }

    const key = await this.storedKey(family)
    const secrets = key ? [key] : []
    if (family.authKind === 'oauth' && typeof this._ctx.credentials.readRecord === 'function') {
      try {
        const rec = await this._ctx.credentials.readRecord(GROK_CREDENTIAL_KEY)
        const payload = rec?.kind === 'grant' && rec.payload && typeof rec.payload === 'object'
          ? (rec.payload as { access?: unknown; refresh?: unknown })
          : undefined
        if (typeof payload?.access === 'string' && payload.access) secrets.push(payload.access)
        if (typeof payload?.refresh === 'string' && payload.refresh) secrets.push(payload.refresh)
      } catch {
        /* best-effort redaction lookup */
      }
    }
    const started = Date.now()
    let text = ''
    let thought = false
    let finish: { kind?: string; failure?: { code?: string; message?: string } } | undefined

    try {
      if (family.authKind === 'oauth') {
        secrets.push(await resolveGrokAccessToken(this._ctx, this._fetchImpl, this._grokCredentialHealth))
      }
      for await (const chunk of llm.stream({
        provider: family.providerId,
        model: req.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with the single word: pong' }] }],
        maxTokens: 2_048,
        ...(req.effort === undefined ? {} : { reasoningEffort: req.effort }),
        signal: AbortSignal.timeout(TEST_TIMEOUT_MS),
      })) {
        if (chunk.type === 'text-delta' && typeof chunk.text === 'string') text += chunk.text
        else if (chunk.type === 'reasoning-delta') thought = true
        else if (chunk.type === 'finish') finish = chunk.reason
      }
    } catch (error) {
      const code =
        error && typeof error === 'object' && 'code' in error && typeof (error as { code?: unknown }).code === 'string'
          ? (error as { code: string }).code
          : 'STREAM_ERROR'
      finish = {
        kind: 'error',
        failure: {
          code,
          message: redact(error instanceof StarapiError ? error.detail : error, secrets),
        },
      }
    }

    const failed = finish === undefined || finish.kind === 'error' || finish.kind === 'aborted'
    return {
      passed: !failed,
      group: family.id,
      providerId: family.providerId,
      model: req.model,
      effort: req.effort ?? (typeof profile?.reasoning === 'string' ? profile.reasoning : null),
      text: redact(text, secrets).trim().slice(0, 200),
      thought,
      ms: Date.now() - started,
      failure: failed
        ? {
            code: finish?.failure?.code ?? 'NO_FINISH',
            message: redact(finish?.failure?.message ?? 'the stream ended without a finish chunk', secrets),
          }
        : null,
    }
  }
}
