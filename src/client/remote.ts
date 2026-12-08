/**
 * Web Client `remote.starapi` RPC mount, gateway-shared usage SWR cache, and state pub/sub.
 * Never lists `remote.starapi` in `inject`; queries it dynamically after `$mount`.
 */
import {
  GATEWAY_IDS,
  GROUP_META,
  PACKAGE_NAME,
  REMOTE_SERVICE_NAME,
  STARAPI_REMOTE_INVOCATIONS,
} from '../shared/rpc-contract.js'
import type {
  AllStatesResult,
  GatewayId,
  GroupId,
  GroupStateView,
  ReadUsageRequest,
  RemoveGroupRequest,
  StartConnectRequest,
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
  readUsage?(req?: ReadUsageRequest): Promise<unknown>
  testModel?(req: TestModelRequest): Promise<unknown>
  /** v2.1.0+: Grok xAI device-code OAuth controls. */
  startGrokSignIn?(): Promise<unknown>
  cancelGrokSignIn?(): Promise<unknown>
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
  testModel(req: TestModelRequest): Promise<TestModelResult>
  startGrokSignIn(): Promise<GroupStateView>
  cancelGrokSignIn(): Promise<GroupStateView>

  readGatewayUsage(gateway: GatewayId, options?: { group?: GroupId; force?: boolean }): Promise<UsageSnapshot>
  getCachedGatewayUsage(gateway: GatewayId): UsageSnapshot | null
  subscribeGatewayUsage(gateway: GatewayId, listener: (snapshot: UsageSnapshot | null) => void): () => void

  getPillConfig(): PillConfigSnapshot
  setPillConfig(next: PillConfigSnapshot): void
  subscribePillConfig(listener: (cfg: PillConfigSnapshot) => void): () => void

  notifyStatesChanged(options?: { invalidateGateway?: GatewayId | 'all' }): void
  subscribeStatesChanged(listener: () => void): () => void
}

const REMOTE_KEY = `remote.${REMOTE_SERVICE_NAME}`
const MOUNT_WAIT_MS = 20_000
const CALL_TIMEOUT_MS = 45_000
const TEST_CALL_TIMEOUT_MS = 130_000

async function waitForRemoteFace(ctx: ClientContextLike): Promise<RawStarapiRemoteFace> {
  const deadline = Date.now() + MOUNT_WAIT_MS
  for (;;) {
    const face = ctx.get?.(REMOTE_KEY) as RawStarapiRemoteFace | undefined
    if (face && typeof face.getAllStates === 'function') return face
    if (Date.now() >= deadline) {
      throw new Error(`[HOST] ${REMOTE_KEY} not ready`)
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

/** SWR merge: retain previous valid balance or subscription quota if a background refresh hits a transient blip. */
export function mergeUsageSnapshot(prev: UsageSnapshot | null, next: UsageSnapshot): UsageSnapshot {
  if (next.status === 'ok') return next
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
  const usageCache = new Map<GatewayId, UsageSnapshot>()
  const usageListeners = new Map<GatewayId, Set<(snapshot: UsageSnapshot | null) => void>>()
  const usageEpochs = new Map<GatewayId, number>()
  const inflightUsage = new Map<string, Promise<UsageSnapshot>>()
  const stateListeners = new Set<() => void>()
  const pillConfigListeners = new Set<(cfg: PillConfigSnapshot) => void>()
  let pillConfig: PillConfigSnapshot = { enabled: true, pollMinutes: 5 }

  const epochFor = (gw: GatewayId): number => usageEpochs.get(gw) ?? 0

  const emitUsage = (gw: GatewayId, snap: UsageSnapshot | null): void => {
    if (snap) usageCache.set(gw, snap)
    else usageCache.delete(gw)
    const set = usageListeners.get(gw)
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
    const targets: GatewayId[] = target === 'all' ? [...GATEWAY_IDS] : [target]
    for (const gw of targets) {
      usageEpochs.set(gw, epochFor(gw) + 1)
      for (const key of inflightUsage.keys()) {
        if (key.startsWith(`${gw}:`)) inflightUsage.delete(key)
      }
      emitUsage(gw, null)
    }
  }

  return {
    async getAllStates() {
      const res = await call<AllStatesResult>((face) => face.getAllStates?.())
      updatePillConfig({
        enabled: res.usagePillEnabled !== false,
        pollMinutes: res.usagePollMinutes,
      })
      return res
    },

    async syncVisibility() {
      const res = await call<AllStatesResult>((face) =>
        typeof face.syncVisibility === 'function' ? face.syncVisibility() : face.getAllStates?.(),
      )
      updatePillConfig({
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
      const inflightKey = `${gateway}:${force ? '1' : '0'}`
      const existing = inflightUsage.get(inflightKey)
      if (existing) return existing

      const startEpoch = epochFor(gateway)
      const task = (async () => {
        const snap = await call<UsageSnapshot>((face) =>
          face.readUsage?.({
            gateway,
            ...(options?.group ? { group: options.group } : {}),
            ...(force ? { force: true } : {}),
          }),
        )
        if (epochFor(gateway) === startEpoch) {
          const merged = mergeUsageSnapshot(usageCache.get(gateway) ?? null, snap)
          emitUsage(gateway, merged)
          return merged
        }
        return snap
      })().finally(() => {
        if (inflightUsage.get(inflightKey) === task) inflightUsage.delete(inflightKey)
      })

      inflightUsage.set(inflightKey, task)
      return task
    },

    getCachedGatewayUsage(gateway) {
      return usageCache.get(gateway) ?? null
    },

    subscribeGatewayUsage(gateway, listener) {
      let set = usageListeners.get(gateway)
      if (!set) {
        set = new Set()
        usageListeners.set(gateway, set)
      }
      set.add(listener)
      return () => {
        set?.delete(listener)
        if (set && set.size === 0) usageListeners.delete(gateway)
      }
    },

    getPillConfig() {
      return pillConfig
    },

    setPillConfig(next) {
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
  }
}
