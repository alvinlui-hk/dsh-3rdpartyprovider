/**
 * Web Client `remote.starapi` RPC mount, scoped usage SWR cache, and state pub/sub.
 * Never lists `remote.starapi` in `inject`; queries it dynamically after `$mount`.
 */
import {
  GROUP_META,
  PACKAGE_NAME,
  REMOTE_SERVICE_NAME,
  STARAPI_REMOTE_INVOCATIONS,
} from '../shared/rpc-contract.js'
import type {
  AccountIdRequest,
  AccountsResult,
  AllStatesResult,
  GatewayId,
  GroupId,
  GroupStateView,
  ImportRefreshTokenRequest,
  InstallCliResult,
  ListModelsRequest,
  PlanProvider,
  PlanUsageView,
  MaintainStorageRequest,
  ModelsResult,
  QuotaSnapshot,
  ReadQuotaRequest,
  ReadUsageRequest,
  RemoveGroupRequest,
  StartConnectRequest,
  StartLoginRequest,
  StorageMaintenanceAction,
  StorageStatsResult,
  SubmitCallbackRequest,
  TestModelRequest,
  TestModelResult,
  UsageSnapshot,
} from '../shared/rpc-contract.js'

export interface RemoteEnvelope<T> {
  ok: boolean
  value?: T
  error?: { message?: string }
}

export function unwrapEnvelope<T>(result: T | RemoteEnvelope<T>): T {
  if (result && typeof result === 'object' && 'ok' in result) {
    const env = result as RemoteEnvelope<T>
    if (env.ok) return env.value as T
    throw new Error(env.error?.message || '[FAILED] Unknown RPC failure')
  }
  return result as T
}

const CODED_ERROR = /^\[[A-Z0-9_]+\]/
const AUTH_STATUS = /\b(401|403)\b/
const AUTH_WORDS = /unauthori[sz]ed|forbidden/i

/**
 * Map an uncoded transport failure caused by the DSH session (HTTP 401/403: not signed in,
 * or a rejected page origin) to `[UNAUTHORIZED] <status>`, matching v1.3.3 behavior.
 * Already-coded host errors (e.g. `[KEY_INVALID]`, `[UPSTREAM] relay HTTP 401`) pass through
 * untouched so a relay refusing the key is never mistaken for a DSH sign-in problem.
 */
export function normalizeRemoteError(error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error)
  if (CODED_ERROR.test(message)) return error instanceof Error ? error : new Error(message)
  const rawStatus = (error as { status?: unknown } | null)?.status
  const status =
    rawStatus === 401 || rawStatus === 403 ? String(rawStatus) : AUTH_STATUS.exec(message)?.[1]
  if (status !== undefined || AUTH_WORDS.test(message)) {
    return new Error(`[UNAUTHORIZED] ${status ?? message}`)
  }
  return error instanceof Error ? error : new Error(message)
}

function withTimeout<T>(promise: Promise<T>, ms: number, message: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  return Promise.race([
    Promise.resolve(promise),
    new Promise<never>((_resolve, reject) => {
      timer = setTimeout(() => reject(new Error(message)), ms)
    }),
  ]).finally(() => {
    if (timer !== undefined) clearTimeout(timer)
  })
}

export interface ClientContextLike {
  get?(name: string): unknown
  remote?: {
    $mount?(spec: { package: string; descriptors: unknown[] }): Promise<() => void | Promise<void>> | (() => void | Promise<void>)
    $on?(event: string, listener: (ns?: string) => void): () => void
    settings?: {
      describe(): Promise<unknown>
      mutate(
        entryId: string,
        ops: Array<{ op: 'set'; path: string[]; value: unknown }>,
        revision: number,
      ): Promise<unknown>
    }
  }
}

interface RawStarapiRemoteFace {
  getAllStates?(): Promise<unknown>
  /** v2.0.1+; absent on 2.0.0 hosts. */
  syncVisibility?(): Promise<unknown>
  getGroupState?(req: { group: GroupId }): Promise<unknown>
  startConnect?(req: StartConnectRequest): Promise<unknown>
  removeGroup?(req: RemoveGroupRequest): Promise<unknown>
  pruneCatalogModels?(req: { group: GroupId; ids: readonly string[] }): Promise<unknown>
  fillCatalogSpecs?(req: { group: GroupId }): Promise<unknown>
  planUsage?(req: { provider?: PlanProvider; force?: boolean }): Promise<unknown>
  planSignIn?(req: { cookie: string }): Promise<unknown>
  planSignOut?(): Promise<unknown>
  planLogin?(): Promise<unknown>
  planCancel?(): Promise<unknown>
  readUsage?(req?: ReadUsageRequest): Promise<unknown>
  testModel?(req: TestModelRequest): Promise<unknown>
  /** v2.1.0+: Grok xAI device-code OAuth controls. */
  startGrokSignIn?(): Promise<unknown>
  cancelGrokSignIn?(): Promise<unknown>
  /** v2.2.0+: Google Antigravity (ACP) RPCs. */
  agyReadQuota?(req?: ReadQuotaRequest): Promise<unknown>
  agyListModels?(req?: ListModelsRequest): Promise<unknown>
  agyListAccounts?(): Promise<unknown>
  agyStartAccountLogin?(req: StartLoginRequest): Promise<unknown>
  agyImportAccountRefreshToken?(req: ImportRefreshTokenRequest): Promise<unknown>
  agySubmitAccountCallback?(req: SubmitCallbackRequest): Promise<unknown>
  agyCancelAccountLogin?(): Promise<unknown>
  agyActivateAccount?(req: AccountIdRequest): Promise<unknown>
  agyRemoveAccount?(req: AccountIdRequest): Promise<unknown>
  agyInstallCli?(): Promise<unknown>
  agyGetStorageStats?(): Promise<unknown>
  agyMaintainStorage?(req: MaintainStorageRequest): Promise<unknown>
}

export interface PillConfigSnapshot {
  enabled: boolean
  pollMinutes: number
}

export interface StarapiClientApi {
  getAllStates(): Promise<AllStatesResult>
  /** Sync hiddenModels into llm-pi-ai now; falls back to `getAllStates()` on pre-2.0.1 hosts. */
  syncVisibility(): Promise<AllStatesResult>
  getGroupState(group: GroupId): Promise<GroupStateView>
  startConnect(group: GroupId, key?: string): Promise<GroupStateView>
  removeGroup(group: GroupId, forgetKey?: boolean): Promise<GroupStateView>
  pruneCatalogModels(group: GroupId, ids: readonly string[]): Promise<GroupStateView>
  fillCatalogSpecs(group: GroupId): Promise<GroupStateView>
  planUsage(provider?: PlanProvider, force?: boolean): Promise<PlanUsageView[]>
  planSignIn(cookie: string): Promise<PlanUsageView>
  planSignOut(): Promise<PlanUsageView>
  planLogin(): Promise<PlanUsageView>
  planCancel(): Promise<PlanUsageView>
  testModel(req: TestModelRequest): Promise<TestModelResult>
  startGrokSignIn(): Promise<GroupStateView>
  cancelGrokSignIn(): Promise<GroupStateView>

  readGatewayUsage(gateway: GatewayId, options?: { group?: GroupId; force?: boolean }): Promise<UsageSnapshot>
  getCachedGatewayUsage(gateway: GatewayId, group?: GroupId): UsageSnapshot | null
  subscribeGatewayUsage(gateway: GatewayId, listener: (snapshot: UsageSnapshot | null) => void, group?: GroupId): () => void
  /** Clear mounted relay readers on an external credentials / settings change. */
  invalidateRelayUsage?(): void

  getPillConfig(): PillConfigSnapshot
  setPillConfig(next: PillConfigSnapshot): void
  subscribePillConfig(listener: (cfg: PillConfigSnapshot) => void): () => void

  notifyStatesChanged(options?: { invalidateGateway?: GatewayId | 'all' }): void
  subscribeStatesChanged(listener: () => void): () => void

  /** v2.2.0+: Google Antigravity (ACP) client methods (optional on test doubles). */
  agyReadCurrentQuota?(req?: Omit<ReadQuotaRequest, 'accountId'>): Promise<QuotaSnapshot>
  agyReadAccountQuota?(accountId: string, force?: boolean): Promise<QuotaSnapshot>
  agyGetCachedCurrentQuota?(): QuotaSnapshot | null
  agyGetCachedAccountQuota?(accountId: string): QuotaSnapshot | null
  agySubscribeCurrentQuota?(listener: (snapshot: QuotaSnapshot | null) => void): () => void
  agySubscribeAccountQuota?(accountId: string, listener: (snapshot: QuotaSnapshot) => void): () => void
  agyNotifyAccountChanged?(options?: { invalidate?: boolean }): void
  agySubscribeAccountChanged?(listener: () => void): () => void
  agyListModels?(force?: boolean): Promise<ModelsResult>
  agyListAccounts?(): Promise<AccountsResult>
  agyStartAccountLogin?(req: StartLoginRequest): Promise<AccountsResult>
  agyImportAccountRefreshToken?(req: ImportRefreshTokenRequest): Promise<AccountsResult>
  agySubmitAccountCallback?(callbackUrl: string): Promise<AccountsResult>
  agyCancelAccountLogin?(): Promise<AccountsResult>
  agyActivateAccount?(id: string): Promise<AccountsResult>
  agyRemoveAccount?(id: string): Promise<AccountsResult>
  agyInstallCli?(): Promise<InstallCliResult>
  agyGetStorageStats?(): Promise<StorageStatsResult>
  agyMaintainStorage?(action: StorageMaintenanceAction): Promise<StorageStatsResult>
}

const COLON_REMOTE_KEY = `remote:${REMOTE_SERVICE_NAME}`
const LEGACY_DOT_REMOTE_KEY = `remote.${REMOTE_SERVICE_NAME}`
const COLON_SETTINGS_REMOTE_KEY = 'remote:settings'
const LEGACY_DOT_SETTINGS_REMOTE_KEY = 'remote.settings'
const MOUNT_WAIT_MS = 20_000
const SETTINGS_WAIT_MS = 5_000
const CALL_TIMEOUT_MS = 45_000
const TEST_CALL_TIMEOUT_MS = 130_000

type SettingsRemoteFace = NonNullable<NonNullable<ClientContextLike['remote']>['settings']>

/**
 * Resolve `remote:starapi` (DSH 0.4+ / Cordis 4.3+ canonical colon key) with fallback to
 * `remote.starapi` (DSH 0.3.x legacy dot key), without relying on Cordis P19 shim normalization.
 */
export function readStarapiRemoteFace(ctx: ClientContextLike): RawStarapiRemoteFace | undefined {
  return (ctx.get?.(COLON_REMOTE_KEY) ?? ctx.get?.(LEGACY_DOT_REMOTE_KEY)) as RawStarapiRemoteFace | undefined
}

/**
 * Resolve `remote:settings` (DSH 0.4+) or `remote.settings` (DSH 0.3.x) via non-throwing `ctx.get()`.
 * Never reads `ctx.remote.settings` when `ctx.get` exists so Cordis never throws on un-injected access.
 */
export function readSettingsRemoteFace(ctx: ClientContextLike): SettingsRemoteFace | undefined {
  if (typeof ctx.get === 'function') {
    return (ctx.get(COLON_SETTINGS_REMOTE_KEY) ?? ctx.get(LEGACY_DOT_SETTINGS_REMOTE_KEY)) as
      | SettingsRemoteFace
      | undefined
  }
  return ctx.remote?.settings
}

async function waitForSettingsRemoteFace(ctx: ClientContextLike, timeoutMs = SETTINGS_WAIT_MS): Promise<SettingsRemoteFace> {
  const immediate = readSettingsRemoteFace(ctx)
  if (immediate && typeof immediate.describe === 'function') return immediate
  const deadline = Date.now() + timeoutMs
  for (;;) {
    const face = readSettingsRemoteFace(ctx)
    if (face && typeof face.describe === 'function') return face
    if (Date.now() >= deadline) {
      throw new Error(`[HOST] ${COLON_SETTINGS_REMOTE_KEY} not ready`)
    }
    await new Promise((resolve) => setTimeout(resolve, 50))
  }
}

/**
 * Build a version-neutral `ClientContextLike['remote']` facade for UI components so `clientPlugin`
 * only injects top-level `['slots', 'remote']` and works across both DSH 0.3.x and DSH 0.4.x+.
 */
export function createClientRemoteFacade(ctx: ClientContextLike): NonNullable<ClientContextLike['remote']> {
  return {
    $mount: (spec) => {
      if (typeof ctx.remote?.$mount !== 'function') return () => undefined
      return ctx.remote.$mount(spec)
    },
    $on: (event, listener) => {
      if (typeof ctx.remote?.$on !== 'function') return () => undefined
      return ctx.remote.$on(event, listener)
    },
    settings: {
      async describe(): Promise<unknown> {
        const face = await waitForSettingsRemoteFace(ctx)
        return face.describe()
      },
      async mutate(entryId, ops, revision): Promise<unknown> {
        const face = await waitForSettingsRemoteFace(ctx)
        return face.mutate(entryId, ops, revision)
      },
    },
  }
}

async function waitForRemoteFace(ctx: ClientContextLike): Promise<RawStarapiRemoteFace> {
  const deadline = Date.now() + MOUNT_WAIT_MS
  for (;;) {
    const face = readStarapiRemoteFace(ctx)
    if (face && typeof face.getAllStates === 'function') return face
    if (Date.now() >= deadline) {
      throw new Error(`[HOST] ${COLON_REMOTE_KEY} not ready`)
    }
    await new Promise((resolve) => setTimeout(resolve, 80))
  }
}

export async function mountStarapiRemote(ctx: ClientContextLike): Promise<() => void | Promise<void>> {
  if (typeof ctx.remote?.$mount !== 'function') return () => undefined
  const unmount = await ctx.remote.$mount({
    package: PACKAGE_NAME,
    descriptors: [...STARAPI_REMOTE_INVOCATIONS],
  })
  return typeof unmount === 'function' ? unmount : () => undefined
}

function isRelay(gateway: GatewayId): boolean {
  return gateway === 'starapi' || gateway === 'rc'
}

/** A gateway-only read never populates any named relay group. Subscriptions keep their gateway cache. */
function usageKey(gateway: GatewayId, group?: GroupId): string {
  return isRelay(gateway) && group ? `${gateway}:${group}` : gateway
}

/** Only a host-confirmed match can carry a relay balance across failures. */
export function mergeUsageSnapshot(prev: UsageSnapshot | null, next: UsageSnapshot): UsageSnapshot {
  if (next.status === 'ok') return next
  if (next.gateway === 'xai' && (next.error?.code === 'GROK_SIGN_IN_REQUIRED' || next.error?.code === 'NO_KEY')) {
    return next
  }
  if (isRelay(next.gateway) && (
    !next.scopeId || prev?.scopeId !== next.scopeId || prev.group !== next.group
    || !next.error || ['NO_KEY', 'KEY_INVALID', 'USAGE_SCOPE_CHANGED'].includes(next.error.code)
  )) return next
  if (
    prev
    && prev.status === 'ok'
    && prev.gateway === next.gateway
    && (prev.balance !== null || prev.subscription != null)
  ) {
    return {
      ...prev,
      ...(next.error ? { error: next.error } : {}),
    }
  }
  return next
}

export function createStarapiClientApi(ctx: ClientContextLike): StarapiClientApi {
  const usageCache = new Map<string, UsageSnapshot>()
  const usageListeners = new Map<string, Set<(snapshot: UsageSnapshot | null) => void>>()
  const inflightUsage = new Map<string, { force: boolean; task: Promise<UsageSnapshot> }>()
  const stateListeners = new Set<() => void>()
  const pillConfigListeners = new Set<(cfg: PillConfigSnapshot) => void>()
  let pillConfig: PillConfigSnapshot = { enabled: true, pollMinutes: 5 }
  let pillConfigRevision = 0

  // Antigravity ACP per-account & active-account quota SWR cache (with generation/epoch guards)
  let agyCurrentQuotaCache: QuotaSnapshot | null = null
  let agyActiveAccountIdCache: string | undefined
  let agyGlobalQuotaEpoch = 0
  let agyCurrentQuotaEpoch = 0
  const agyAccountQuotaCache = new Map<string, QuotaSnapshot>()
  const agyAccountQuotaEpochs = new Map<string, number>()
  const agyQuotaListeners = new Set<(snapshot: QuotaSnapshot | null) => void>()
  const agyAccountQuotaListeners = new Map<string, Set<(snapshot: QuotaSnapshot) => void>>()
  const agyAccountListeners = new Set<() => void>()
  const agyInflightCurrent = new Map<string, Promise<QuotaSnapshot>>()
  const agyInflightAccount = new Map<string, Promise<QuotaSnapshot>>()
  let agyInflightListAccounts: Promise<AccountsResult> | undefined

  const agyAccountEpochFor = (id: string): number => agyAccountQuotaEpochs.get(id) ?? 0

  const emitAgyCurrentQuota = (snapshot: QuotaSnapshot | null): void => {
    agyCurrentQuotaCache = snapshot
    for (const fn of agyQuotaListeners) fn(snapshot)
  }

  const emitAgyAccountQuota = (accountId: string, snapshot: QuotaSnapshot): void => {
    agyAccountQuotaCache.set(accountId, snapshot)
    const set = agyAccountQuotaListeners.get(accountId)
    if (set) {
      for (const fn of set) fn(snapshot)
    }
  }

  const clearAgyInflightForAccount = (accountId: string): void => {
    for (const key of agyInflightAccount.keys()) {
      if (key.startsWith(`${accountId}:`)) agyInflightAccount.delete(key)
    }
  }

  const observeAgyAccounts = (res: AccountsResult): AccountsResult => {
    const prevActive = agyActiveAccountIdCache
    agyActiveAccountIdCache = res.activeAccountId
    if (prevActive && prevActive !== res.activeAccountId) {
      agyCurrentQuotaEpoch += 1
      agyInflightCurrent.clear()
      const nextCached = agyAccountQuotaCache.get(res.activeAccountId) ?? null
      emitAgyCurrentQuota(nextCached)
    }
    return res
  }

  const emitUsage = (key: string, snap: UsageSnapshot | null): void => {
    if (snap) usageCache.set(key, snap)
    else usageCache.delete(key)
    const set = usageListeners.get(key)
    if (set) {
      for (const fn of set) fn(snap)
    }
  }

  const updatePillConfig = (next: PillConfigSnapshot): void => {
    if (pillConfig.enabled === next.enabled && pillConfig.pollMinutes === next.pollMinutes) return
    pillConfig = next
    for (const fn of pillConfigListeners) fn(pillConfig)
  }

  const call = async <T>(
    invoke: (face: RawStarapiRemoteFace) => Promise<unknown> | undefined,
    timeoutMs = CALL_TIMEOUT_MS,
  ): Promise<T> => {
    const face = await waitForRemoteFace(ctx)
    const raw = invoke(face)
    if (!raw) throw new Error('[HOST] Remote method unavailable')
    try {
      return unwrapEnvelope(await withTimeout(raw, timeoutMs, '[NETWORK] Host RPC timed out')) as T
    } catch (error) {
      throw normalizeRemoteError(error)
    }
  }

  const invalidateGateway = (target: GatewayId | 'all'): void => {
    const keys = new Set([...usageCache.keys(), ...inflightUsage.keys(), ...usageListeners.keys()])
    for (const key of keys) {
      if (target !== 'all' && key !== target && !key.startsWith(`${target}:`)) continue
      inflightUsage.delete(key)
      emitUsage(key, null)
    }
  }

  return {
    async getAllStates() {
      const revision = ++pillConfigRevision
      const res = await call<AllStatesResult>((face) => face.getAllStates?.())
      if (revision === pillConfigRevision) updatePillConfig({
        enabled: res.usagePillEnabled !== false,
        pollMinutes: res.usagePollMinutes,
      })
      return res
    },

    async syncVisibility() {
      const revision = ++pillConfigRevision
      const res = await call<AllStatesResult>((face) =>
        typeof face.syncVisibility === 'function' ? face.syncVisibility() : face.getAllStates?.(),
      )
      if (revision === pillConfigRevision) updatePillConfig({
        enabled: res.usagePillEnabled !== false,
        pollMinutes: res.usagePollMinutes,
      })
      return res
    },

    getGroupState(group) {
      return call<GroupStateView>((face) => face.getGroupState?.({ group }))
    },

    async startConnect(group, key) {
      const next = await call<GroupStateView>((face) =>
        face.startConnect?.({ group, ...(key !== undefined && key.length > 0 ? { key } : {}) }),
      )
      invalidateGateway(GROUP_META[group].gateway)
      for (const fn of stateListeners) fn()
      return next
    },

    async removeGroup(group, forgetKey = false) {
      const next = await call<GroupStateView>((face) =>
        face.removeGroup?.({ group, ...(forgetKey ? { forgetKey: true } : {}) }),
      )
      invalidateGateway(GROUP_META[group].gateway)
      for (const fn of stateListeners) fn()
      return next
    },

    async pruneCatalogModels(group, ids) {
      const next = await call<GroupStateView>((face) => face.pruneCatalogModels?.({ group, ids }))
      invalidateGateway(GROUP_META[group].gateway)
      for (const fn of stateListeners) fn()
      return next
    },

    async fillCatalogSpecs(group) {
      const next = await call<GroupStateView>((face) => face.fillCatalogSpecs?.({ group }))
      for (const fn of stateListeners) fn()
      return next
    },

    async planUsage(provider, force = false) {
      const rows = await call<PlanUsageView[]>((face) =>
        face.planUsage?.({ ...(provider ? { provider } : {}), ...(force ? { force: true } : {}) }),
      )
      const list = Array.isArray(rows) ? rows : []
      // If an async browser sign-in or key fill just transitioned a plan gateway from error to
      // healthy usage, clear the stale error in `usageCache` so the composer pill refreshes immediately.
      let wokeAny = false
      for (const row of list) {
        const gw = row?.provider as GatewayId | undefined
        if (gw && (gw === 'qwen' || gw === 'zai' || gw === 'minimax') && row.error === null && row.usage) {
          if (usageCache.get(gw)?.status === 'error') {
            invalidateGateway(gw)
            wokeAny = true
          }
        }
      }
      if (wokeAny) {
        for (const fn of stateListeners) fn()
      }
      return list
    },

    async planSignIn(cookie) {
      const view = await call<PlanUsageView>((face) => face.planSignIn?.({ cookie }))
      invalidateGateway('qwen')
      for (const fn of stateListeners) fn()
      return view
    },

    async planSignOut() {
      const view = await call<PlanUsageView>((face) => face.planSignOut?.())
      invalidateGateway('qwen')
      for (const fn of stateListeners) fn()
      return view
    },

    async planLogin() {
      const view = await call<PlanUsageView>((face) => face.planLogin?.())
      invalidateGateway('qwen')
      for (const fn of stateListeners) fn()
      return view
    },

    async planCancel() {
      const view = await call<PlanUsageView>((face) => face.planCancel?.())
      invalidateGateway('qwen')
      for (const fn of stateListeners) fn()
      return view
    },

    testModel(req) {
      return call<TestModelResult>((face) => face.testModel?.(req), TEST_CALL_TIMEOUT_MS)
    },

    async startGrokSignIn() {
      const next = await call<GroupStateView>((face) => face.startGrokSignIn?.())
      for (const fn of stateListeners) fn()
      return next
    },

    async cancelGrokSignIn() {
      const next = await call<GroupStateView>((face) => face.cancelGrokSignIn?.())
      for (const fn of stateListeners) fn()
      return next
    },

    readGatewayUsage(gateway, options) {
      const force = options?.force === true
      const group = options?.group
      const key = usageKey(gateway, group)
      const existing = inflightUsage.get(key)
      if (existing && (!force || existing.force)) return existing.task

      const task: Promise<UsageSnapshot> = call<UsageSnapshot>((face) =>
        face.readUsage?.({ gateway, ...(group ? { group } : {}), ...(force ? { force } : {}) }),
      ).then((snap) => {
        if (snap.gateway !== gateway || (group && snap.group !== group)) throw new Error('[USAGE_RPC]')
        return snap
      }).catch((error: unknown): UsageSnapshot => {
        if (!isRelay(gateway)) throw error
        if (!group) throw new Error('[USAGE_RPC]')
        // Transport errors can include raw server data. No scope proof => no last-good balance.
        return {
          status: 'error', gateway, group, updatedAt: new Date().toISOString(),
          balance: null, unit: null, todayRequests: null, todayTokens: null,
          error: { code: 'USAGE_RPC', detail: '' },
        }
      }).then((snap) => {
        // A forced refresh supersedes an ordinary read. A settings change drops the
        // request entirely. Neither may publish an old result, even to direct callers.
        const current = inflightUsage.get(key)
        if (current?.task !== task) {
          const replacement = current?.task ?? usageCache.get(key)
          if (replacement) return replacement
          throw new Error('[USAGE_SCOPE_CHANGED]')
        }
        const merged = mergeUsageSnapshot(usageCache.get(key) ?? null, snap)
        emitUsage(key, merged)
        return merged
      }).finally(() => {
        if (inflightUsage.get(key)?.task === task) inflightUsage.delete(key)
      })
      inflightUsage.set(key, { force, task })
      return task
    },

    invalidateRelayUsage() {
      invalidateGateway('starapi')
      invalidateGateway('rc')
    },

    getCachedGatewayUsage(gateway, group) {
      return usageCache.get(usageKey(gateway, group)) ?? null
    },

    subscribeGatewayUsage(gateway, listener, group) {
      const key = usageKey(gateway, group)
      let set = usageListeners.get(key)
      if (!set) {
        set = new Set()
        usageListeners.set(key, set)
      }
      set.add(listener)
      return () => {
        set?.delete(listener)
        if (set && set.size === 0) usageListeners.delete(key)
      }
    },

    getPillConfig() {
      return pillConfig
    },

    setPillConfig(next) {
      // A late bootstrap/settings read must not re-enable a pill the user just disabled.
      pillConfigRevision++
      updatePillConfig(next)
    },

    subscribePillConfig(listener) {
      pillConfigListeners.add(listener)
      return () => {
        pillConfigListeners.delete(listener)
      }
    },

    notifyStatesChanged(options) {
      if (options?.invalidateGateway) {
        invalidateGateway(options.invalidateGateway)
      }
      for (const fn of stateListeners) fn()
    },

    subscribeStatesChanged(listener) {
      stateListeners.add(listener)
      return () => {
        stateListeners.delete(listener)
      }
    },

    async agyReadCurrentQuota(req) {
      const force = req?.force === true
      const inflightKey = `${force ? '1' : '0'}:${req?.model ?? ''}`
      const existing = agyInflightCurrent.get(inflightKey)
      if (existing) return existing

      const startGlobalEpoch = agyGlobalQuotaEpoch
      const startCurrentEpoch = agyCurrentQuotaEpoch
      const activeAtStart = agyActiveAccountIdCache
      const startAccountEpoch = activeAtStart ? agyAccountEpochFor(activeAtStart) : 0

      const task = (async () => {
        const snapshot = await call<QuotaSnapshot>((face) =>
          face.agyReadQuota?.({
            ...(force ? { force: true } : {}),
            ...(req?.model ? { model: req.model } : {}),
          }),
        )
        const stillCurrent =
          startGlobalEpoch === agyGlobalQuotaEpoch && startCurrentEpoch === agyCurrentQuotaEpoch
        if (snapshot.status === 'ok' && stillCurrent) {
          emitAgyCurrentQuota(snapshot)
          if (activeAtStart && agyAccountEpochFor(activeAtStart) === startAccountEpoch) {
            emitAgyAccountQuota(activeAtStart, snapshot)
          }
        }
        return snapshot
      })().finally(() => {
        if (agyInflightCurrent.get(inflightKey) === task) agyInflightCurrent.delete(inflightKey)
      })
      agyInflightCurrent.set(inflightKey, task)
      return task
    },

    async agyReadAccountQuota(accountId, force = false) {
      const inflightKey = `${accountId}:${force ? '1' : '0'}`
      const existing = agyInflightAccount.get(inflightKey)
      if (existing) return existing

      const startGlobalEpoch = agyGlobalQuotaEpoch
      const startAccountEpoch = agyAccountEpochFor(accountId)
      const task = (async () => {
        const snapshot = await call<QuotaSnapshot>((face) =>
          face.agyReadQuota?.({ accountId, ...(force ? { force: true } : {}) }),
        )
        const stillValid =
          startGlobalEpoch === agyGlobalQuotaEpoch && agyAccountEpochFor(accountId) === startAccountEpoch
        if (snapshot.status === 'ok' && stillValid) {
          emitAgyAccountQuota(accountId, snapshot)
          if (agyActiveAccountIdCache === accountId) {
            emitAgyCurrentQuota(snapshot)
          }
        }
        return snapshot
      })().finally(() => {
        if (agyInflightAccount.get(inflightKey) === task) agyInflightAccount.delete(inflightKey)
      })
      agyInflightAccount.set(inflightKey, task)
      return task
    },

    agyGetCachedCurrentQuota() {
      return agyCurrentQuotaCache
    },

    agyGetCachedAccountQuota(accountId) {
      const direct = agyAccountQuotaCache.get(accountId)
      if (direct) return direct
      if (agyActiveAccountIdCache === accountId && agyCurrentQuotaCache) return agyCurrentQuotaCache
      return null
    },

    agySubscribeCurrentQuota(listener) {
      agyQuotaListeners.add(listener)
      return () => {
        agyQuotaListeners.delete(listener)
      }
    },

    agySubscribeAccountQuota(accountId, listener) {
      let set = agyAccountQuotaListeners.get(accountId)
      if (!set) {
        set = new Set()
        agyAccountQuotaListeners.set(accountId, set)
      }
      set.add(listener)
      return () => {
        set?.delete(listener)
        if (set && set.size === 0) agyAccountQuotaListeners.delete(accountId)
      }
    },

    agyNotifyAccountChanged(options) {
      agyInflightListAccounts = undefined
      if (options?.invalidate) {
        agyGlobalQuotaEpoch += 1
        agyCurrentQuotaEpoch += 1
        agyCurrentQuotaCache = null
        agyAccountQuotaCache.clear()
        agyInflightCurrent.clear()
        agyInflightAccount.clear()
      }
      for (const listener of agyAccountListeners) listener()
    },

    agySubscribeAccountChanged(listener) {
      agyAccountListeners.add(listener)
      return () => {
        agyAccountListeners.delete(listener)
      }
    },

    agyListModels(force = false) {
      return call<ModelsResult>((face) => face.agyListModels?.({ force }))
    },

    agyListAccounts() {
      if (agyInflightListAccounts) return agyInflightListAccounts
      const task = call<AccountsResult>((face) => face.agyListAccounts?.())
        .then(observeAgyAccounts)
        .finally(() => {
          if (agyInflightListAccounts === task) agyInflightListAccounts = undefined
        })
      agyInflightListAccounts = task
      return task
    },

    agyStartAccountLogin(req) {
      agyInflightListAccounts = undefined
      return call<AccountsResult>((face) => face.agyStartAccountLogin?.(req)).then(observeAgyAccounts)
    },

    agyImportAccountRefreshToken(req) {
      agyInflightListAccounts = undefined
      return call<AccountsResult>((face) => face.agyImportAccountRefreshToken?.(req)).then(observeAgyAccounts)
    },

    agySubmitAccountCallback(callbackUrl) {
      agyInflightListAccounts = undefined
      return call<AccountsResult>((face) => face.agySubmitAccountCallback?.({ callbackUrl })).then(
        observeAgyAccounts,
      )
    },

    agyCancelAccountLogin() {
      agyInflightListAccounts = undefined
      return call<AccountsResult>((face) => face.agyCancelAccountLogin?.()).then(observeAgyAccounts)
    },

    agyActivateAccount(id) {
      agyInflightListAccounts = undefined
      return call<AccountsResult>((face) => face.agyActivateAccount?.({ id })).then(observeAgyAccounts)
    },

    agyRemoveAccount(id) {
      agyInflightListAccounts = undefined
      agyAccountQuotaEpochs.set(id, agyAccountEpochFor(id) + 1)
      agyAccountQuotaCache.delete(id)
      clearAgyInflightForAccount(id)
      return call<AccountsResult>((face) => face.agyRemoveAccount?.({ id })).then((res) => {
        agyAccountQuotaEpochs.set(id, agyAccountEpochFor(id) + 1)
        agyAccountQuotaCache.delete(id)
        clearAgyInflightForAccount(id)
        return observeAgyAccounts(res)
      })
    },

    agyInstallCli() {
      return call<InstallCliResult>((face) => face.agyInstallCli?.(), 180_000)
    },

    agyGetStorageStats() {
      return call<StorageStatsResult>((face) => face.agyGetStorageStats?.())
    },

    agyMaintainStorage(action) {
      return call<StorageStatsResult>((face) => face.agyMaintainStorage?.({ action }), 130_000)
    },
  }
}
