/**
 * Host controller for the three coding-plan quota cards.
 *
 * Z.ai and MiniMax read quota with the provider API key DSH already holds (`ZAI_API_KEY` /
 * `MINIMAX_API_KEY`), so there is nothing extra to sign in to. Qwen cannot use its inference key for
 * quota and needs a qwencloud.com browser cookie session.
 *
 * Credential records keep the standalone plugin's addresses so an existing install is picked up
 * without re-login.
 */
import type { HostContextLike, HostCredentialGrantRecord } from './backend.js'
import { StarapiError } from './errors.js'
import {
  LEGACY_QWEN_KEY,
  MINIMAX_KEY_RECORD,
  PLAN_CACHE_TTL_MS,
  QWEN_SESSION_KEY,
  ZAI_KEY_RECORD,
  fetchMinimaxPlan,
  fetchQwenPlan,
  fetchZaiPlan,
  normalizeCookie,
  planErrorCode,
  redactPlanMessage,
  type MinimaxPlanUsage,
  type PlanProviderId,
  type QwenPlanUsage,
  type ZaiPlanUsage,
} from './plans.js'
import { openQwenLogin } from './qwen-login.js'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'

export type PlanUsagePayload = QwenPlanUsage | ZaiPlanUsage | MinimaxPlanUsage

export interface PlanUsageView {
  provider: PlanProviderId
  configured: boolean
  status: 'idle' | 'pending' | 'authorized'
  error: string | null
  usage: PlanUsagePayload | null
  fetchedAt: number
}

export const PLAN_PROVIDER_IDS: readonly PlanProviderId[] = ['qwen', 'zai', 'minimax']

export function isPlanProviderId(value: unknown): value is PlanProviderId {
  return typeof value === 'string' && (PLAN_PROVIDER_IDS as readonly string[]).includes(value)
}

const KEY_REF: Record<'zai' | 'minimax', { ref: string; record: string }> = {
  zai: { ref: 'ZAI_API_KEY', record: ZAI_KEY_RECORD },
  minimax: { ref: 'MINIMAX_API_KEY', record: MINIMAX_KEY_RECORD },
}

interface CacheEntry {
  at: number
  view: PlanUsageView
}

export interface PlanControllerOptions {
  fetchImpl?: typeof fetch
  subprocess?: SubprocessRuntime
  /** Test seam for the browser sign-in flow. */
  login?: (signal: AbortSignal) => Promise<string>
}

export class PlanController {
  private readonly _ctx: HostContextLike
  private readonly _fetch: typeof fetch
  private readonly _options: PlanControllerOptions
  private readonly _cache = new Map<PlanProviderId, CacheEntry>()
  private readonly _inflight = new Map<PlanProviderId, { promise: Promise<PlanUsageView>; forced: boolean }>()
  private readonly _epochs = new Map<PlanProviderId, number>()
  private _disposed = false
  private _login: { status: 'idle' | 'pending'; error: string | null; controller: AbortController | null } = {
    status: 'idle',
    error: null,
    controller: null,
  }

  constructor(ctx: HostContextLike, options: PlanControllerOptions = {}) {
    this._ctx = ctx
    this._fetch = options.fetchImpl ?? fetch
    this._options = options
  }

  private _epochFor(provider: PlanProviderId): number {
    return this._epochs.get(provider) ?? 0
  }

  private _bumpEpoch(provider?: PlanProviderId): void {
    if (provider) {
      this._epochs.set(provider, this._epochFor(provider) + 1)
    } else {
      for (const id of PLAN_PROVIDER_IDS) {
        this._epochs.set(id, this._epochFor(id) + 1)
      }
    }
  }

  invalidate(provider?: PlanProviderId): void {
    this._bumpEpoch(provider)
    if (provider) {
      this._cache.delete(provider)
      this._inflight.delete(provider)
    } else {
      this._cache.clear()
      this._inflight.clear()
    }
  }

  get loginStatus(): 'idle' | 'pending' {
    return this._login.status
  }

  private async grantPayload(key: string, type: string): Promise<Record<string, unknown> | undefined> {
    if (typeof this._ctx.credentials.readRecord !== 'function') return undefined
    const record = await this._ctx.credentials.readRecord(key)
    const payload = record?.kind === 'grant' ? (record.payload as Record<string, unknown> | undefined) : undefined
    if (!payload || typeof payload !== 'object' || payload.type !== type) return undefined
    return payload
  }

  private async saveGrant(key: string, payload: unknown): Promise<void> {
    const record: HostCredentialGrantRecord = { kind: 'grant', payload }
    if (typeof this._ctx.credentials.modifyRecord === 'function') {
      await this._ctx.credentials.modifyRecord(key, async () => record)
      return
    }
    throw new StarapiError('PLAN_UPSTREAM_FAILED', 'credential store cannot persist records')
  }

  private async recordConfigured(key: string): Promise<boolean> {
    try {
      return (await this._ctx.credentials.describeRecord?.(key))?.configured === true
    } catch {
      return false
    }
  }

  /** Qwen cookie, preferring the current record and falling back to the legacy address. */
  private async qwenCookie(): Promise<string | undefined> {
    for (const key of [QWEN_SESSION_KEY, LEGACY_QWEN_KEY]) {
      const payload = await this.grantPayload(key, 'cookie')
      const cookie = payload?.cookie
      if (typeof cookie === 'string' && cookie.length > 0) return cookie
    }
    return undefined
  }

  /** Provider key: DSH's own ref first, then the standalone plugin's record. */
  private async providerKey(provider: 'zai' | 'minimax'): Promise<string | undefined> {
    const { ref, record } = KEY_REF[provider]
    try {
      const hit = await this._ctx.credentials.resolve(ref)
      if (typeof hit?.value === 'string' && hit.value.length > 0) return hit.value
    } catch {
      /* fall through to the record */
    }
    const payload = await this.grantPayload(record, 'api-key')
    const key = payload?.key
    return typeof key === 'string' && key.length > 0 ? key : undefined
  }

  async readUsage(provider: PlanProviderId, force = false): Promise<PlanUsageView> {
    while (this._inflight.has(provider)) {
      const active = this._inflight.get(provider)!
      if (!force || active.forced) {
        return active.promise
      }
      await active.promise.catch(() => undefined)
    }
    if (!force) {
      const hit = this._cache.get(provider)
      if (hit && Date.now() - hit.at < PLAN_CACHE_TTL_MS) return hit.view
    }
    const startEpoch = this._epochFor(provider)
    const run = this._readUsageUncached(provider).then((view) => {
      // Only cache a successful read; an error must be retryable immediately.
      // Skip caching if invalidated (e.g. signOut/signIn) or disposed while in flight.
      if (!this._disposed && this._epochFor(provider) === startEpoch && view.error === null && view.usage) {
        this._cache.set(provider, { at: Date.now(), view })
      }
      return view
    })
    this._inflight.set(provider, { promise: run, forced: force })
    try {
      return await run
    } finally {
      if (this._inflight.get(provider)?.promise === run) {
        this._inflight.delete(provider)
      }
    }
  }

  private async _readUsageUncached(provider: PlanProviderId): Promise<PlanUsageView> {
    const now = Date.now()
    if (provider === 'qwen') {
      const cookie = await this.qwenCookie()
      if (!cookie) {
        return {
          provider,
          configured: false,
          status: this._login.status === 'pending' ? 'pending' : 'idle',
          error: this._login.error ?? 'PLAN_SIGN_IN_REQUIRED',
          usage: null,
          fetchedAt: now,
        }
      }
      try {
        const usage = await fetchQwenPlan(cookie, this._fetch)
        return { provider, configured: true, status: 'authorized', error: null, usage, fetchedAt: now }
      } catch (error) {
        return { provider, configured: true, status: 'authorized', error: planErrorCode(error), usage: null, fetchedAt: now }
      }
    }

    const key = await this.providerKey(provider)
    if (!key) {
      return { provider, configured: false, status: 'idle', error: 'PLAN_NO_KEY', usage: null, fetchedAt: now }
    }
    try {
      const usage = provider === 'zai'
        ? await fetchZaiPlan(key, this._fetch)
        : await fetchMinimaxPlan(key, this._fetch)
      return { provider, configured: true, status: 'authorized', error: null, usage, fetchedAt: now }
    } catch (error) {
      return { provider, configured: true, status: 'authorized', error: planErrorCode(error), usage: null, fetchedAt: now }
    }
  }

  async readAll(force = false): Promise<PlanUsageView[]> {
    return Promise.all(PLAN_PROVIDER_IDS.map((p) => this.readUsage(p, force)))
  }

  /** Store a pasted cookie (the manual path, kept from upstream). */
  async signIn(cookieRaw: unknown): Promise<PlanUsageView> {
    const cookie = normalizeCookie(cookieRaw)
    await this.saveGrant(QWEN_SESSION_KEY, { type: 'cookie', cookie })
    this.invalidate('qwen')
    return this.readUsage('qwen', true)
  }

  async signOut(): Promise<PlanUsageView> {
    this.cancelLogin()
    for (const key of [QWEN_SESSION_KEY, LEGACY_QWEN_KEY]) {
      try {
        await this._ctx.credentials.deleteRecord?.(key)
      } catch {
        /* best effort */
      }
    }
    this.invalidate('qwen')
    return this.readUsage('qwen', true)
  }

  /** Open the dedicated browser window and store the resulting cookie. */
  startLogin(): PlanUsageView {
    if (this._login.status === 'pending') {
      return { provider: 'qwen', configured: false, status: 'pending', error: null, usage: null, fetchedAt: Date.now() }
    }
    const controller = new AbortController()
    this._login = { status: 'pending', error: null, controller }
    const run = this._options.login
      ? this._options.login(controller.signal)
      : this._browserLogin(controller.signal)
    void run
      .then(async (cookie) => {
        if (controller.signal.aborted || this._login.controller !== controller) return
        await this.saveGrant(QWEN_SESSION_KEY, { type: 'cookie', cookie: normalizeCookie(cookie) })
        if (controller.signal.aborted || this._login.controller !== controller) return
        this.invalidate('qwen')
        this._login = { status: 'idle', error: null, controller: null }
      })
      .catch((error: unknown) => {
        if (this._login.controller !== controller) return
        const code = controller.signal.aborted ? 'PLAN_CANCELLED' : planErrorCode(error)
        this._login = {
          status: 'idle',
          error: code === 'PLAN_CANCELLED' ? null : code,
          controller: null,
        }
        if (code !== 'PLAN_CANCELLED') {
          this._ctx.logger?.warn?.(`starapi: Qwen plan sign-in failed: ${redactPlanMessage(error)}`)
        }
      })
    return { provider: 'qwen', configured: false, status: 'pending', error: null, usage: null, fetchedAt: Date.now() }
  }

  private async _browserLogin(signal: AbortSignal): Promise<string> {
    // Soft service lookup only: reading `ctx.subprocess` from a fiber that has not declared it in
    // `inject` throws in Cordis. `get()` is the safe accessor.
    const subprocess = this._options.subprocess ?? (this._ctx.get?.('subprocess') as SubprocessRuntime | undefined)
    if (!subprocess) {
      throw new StarapiError('PLAN_BROWSER_MISSING', 'DSH subprocess service is unavailable')
    }
    return openQwenLogin({ subprocess, signal, fetchImpl: this._fetch })
  }

  cancelLogin(): PlanUsageView {
    this._login.controller?.abort()
    this._login = { status: 'idle', error: null, controller: null }
    return { provider: 'qwen', configured: false, status: 'idle', error: null, usage: null, fetchedAt: Date.now() }
  }

  async disposeAsync(): Promise<void> {
    this._disposed = true
    this._bumpEpoch()
    this.cancelLogin()
    this._cache.clear()
    this._inflight.clear()
  }
}
