/**
 * Antigravity ACP Host Coordinator integrated into 3rdPartyProvider (`@alvinlui-hk/dsh-starapi`).
 *
 * Bridges:
 * - Multi-account `AccountsManager` (`~/.antigravity-acp-accounts`)
 * - Shared per-account `AcpRuntimeManager` + `AntigravityAcpAdapter` (`antigravity-acp`)
 * - `CatalogStore` (`$DSH_HOME/cache/antigravity-acp/catalog.json`, mapping `antigravity-acp/<id>` hiddenModels)
 * - `SessionStore` (`$DSH_HOME/cache/antigravity-acp/sessions.json`)
 * - `DUPLICATE_ADAPTER` graceful conflict detection when standalone `dsh-bundle-antigravity-acp` is still active
 * - RPC handlers for `StarapiRemoteService` (`agy*` methods) and QuickTest (`testModel`)
 */
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import type { Context } from '@deepseek-ai/cordis'
import { resolveImageAttachmentAccess } from '@deepseek-ai/dsh-llm'
import { agyLlmError } from './runtime/abort.js'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { AttachmentStore } from '@deepseek-ai/dsh-attachment'
import { createAgyAuthDriver } from './accounts/agy-auth-driver.js'
import { AccountsManager } from './accounts/manager.js'
import { ACCOUNTS_DIR_ENV, resolveAccountsDir } from './accounts/paths.js'
import { AcpRuntimeManager } from './runtime/acp-runtime.js'
import { installAgyCli } from './runtime/agy-cli-install.js'
import {
  agyCliCandidates,
  createEphemeralConversationCleaner,
  createSubprocessCliRun,
  fetchAgyConversationsSummary,
  fetchAgyModels,
  fetchAgyUsage,
  maintainAgyConversations,
  QUOTA_CACHE_MS,
} from './runtime/agy-cli.js'
import type { CliRun } from './runtime/agy-cli.js'
import { resolveCacheDir } from './runtime/binary.js'
import { createLiveProxiedFetch, resolveHttpsProxy } from './runtime/proxy.js'
import { redactSensitiveText } from './runtime/redact.js'
import { AGY_PROVIDER_ID, AntigravityAcpAdapter } from './session/adapter.js'
import { CatalogStore } from './session/catalog-store.js'
import { createFileSessionStore, SessionStore } from './session/session-store.js'
import type { AntigravityHostConfig } from './settings.js'
import { StarapiError } from '../core/errors.js'
import {
  agyModelHideKey,
  extractAgyHiddenModelIds,
  parseAccountIdRequest,
  parseImportRefreshTokenRequest,
  parseListModelsRequest,
  parseMaintainStorageRequest,
  parseReadQuotaRequest,
  parseStartLoginRequest,
  parseSubmitCallbackRequest,
} from '../shared/agy-rpc.js'
import type {
  AccountIdRequest,
  AccountsResult,
  ImportRefreshTokenRequest,
  InstallCliResult,
  ListModelsRequest,
  MaintainStorageRequest,
  ModelsResult,
  QuotaSnapshot,
  ReadQuotaRequest,
  StartLoginRequest,
  StorageStatsResult,
  SubmitCallbackRequest,
} from '../shared/agy-rpc.js'

export interface AntigravityQuickTestResult {
  passed: boolean
  group: 'antigravity-acp'
  providerId: 'antigravity-acp'
  model: string
  effort: string | null
  text: string
  thought: boolean
  ms: number
  failure: { code: string; message: string } | null
}

export interface AntigravityHostOptions {
  ctx: unknown
  readHiddenModels: () => readonly string[] | undefined
  readAgyConfig: () => AntigravityHostConfig
  /** Override Antigravity cache dir (`null` forces pure in-memory catalog & session map). */
  cacheDir?: string | null
  /** Override Antigravity accounts dir (`null` creates an isolated ephemeral temp dir). */
  accountsDir?: string | null
  /** Optional custom `fetch` implementation for CLI installer tests. */
  fetchImpl?: typeof fetch
  /** Optional CLI locator override for unit tests. */
  findCli?: () => string | undefined
}

interface QuotaCacheEntry {
  revision?: number
  quota?: QuotaSnapshot
  quotaAt?: number
  inflight?: Promise<QuotaSnapshot>
  inflightForced?: boolean
}

interface StorageLockEntry {
  statsInflight?: Promise<StorageStatsResult>
  maintenanceTail: Promise<void>
  maintenanceCount: number
}

interface LlmRegistryLike {
  registerAdapter?(
    providers: string[],
    adapter: AntigravityAcpAdapter,
  ): (() => void) | { dispose?(): void }
  stream?(request: {
    provider: string
    model: string
    messages: Array<{ role: 'user'; content: Array<{ type: 'text'; text: string }> }>
    maxTokens?: number
    reasoningEffort?: string
    purpose?: string
    signal?: AbortSignal
  }): AsyncIterable<{
    type: string
    text?: string
    reason?: { kind?: string; failure?: { code?: string; message?: string } }
  }>
}

const TEST_TIMEOUT_MS = 120_000

const DUPLICATE_ADAPTER_CONFLICT_MESSAGE =
  '偵測到獨立版 dsh-bundle-antigravity-acp 仍在運行並佔用 antigravity-acp 路由；請先在插件頁停用或移除舊插件並重啟 DSH。'

export function openExternalUrl(
  subprocess: SubprocessRuntime,
  url: string,
  platform: NodeJS.Platform = process.platform,
): Promise<boolean> {
  try {
    const parsed = new URL(url)
    if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
      return Promise.resolve(false)
    }
  } catch {
    return Promise.resolve(false)
  }
  // On Windows, `rundll32.exe url.dll,FileProtocolHandler <url>` invokes ShellExecute directly
  // without spawning `cmd.exe`, preventing `&` query-parameter truncation and shell metacharacter hazards.
  const argv =
    platform === 'darwin'
      ? ['open', url]
      : platform === 'win32'
        ? ['rundll32.exe', 'url.dll,FileProtocolHandler', url]
        : ['xdg-open', url]
  return new Promise((resolve) => {
    try {
      const handle = subprocess.spawn({
        argv,
        cwd: homedir(),
        stdio: { stdin: 'ignore', stdout: { maxBytes: 1024 }, stderr: { maxBytes: 1024 } },
        graceMs: 2_000,
        signal: AbortSignal.timeout(5_000),
      })
      void handle.done.then(
        (outcome) => resolve(outcome.exitCode === 0),
        () => resolve(false),
      )
    } catch {
      resolve(false)
    }
  })
}

function isDuplicateAdapterError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code
  if (code === 'DUPLICATE_ADAPTER') return true
  const msg = error instanceof Error ? error.message : String(error)
  return /DUPLICATE_ADAPTER|duplicate.*adapter|already registered/i.test(msg)
}

function createMemorySessionStore(): SessionStore {
  let mem: Record<string, never> = {}
  return new SessionStore({
    load: async () => ({ ...mem }),
    save: async (entries) => {
      mem = { ...(entries as Record<string, never>) }
    },
  })
}

export class AntigravityHostController {
  private readonly _rawCtx: Record<string, unknown>
  private readonly _readHiddenModels: () => readonly string[] | undefined
  private readonly _readAgyConfig: () => AntigravityHostConfig
  private readonly _fetchOverride: typeof fetch | undefined
  private readonly _findCliOverride: (() => string | undefined) | undefined
  private readonly _log: { info(message: string): void; warn(message: string, error?: unknown): void }

  private readonly _cacheDir: string | undefined
  private readonly _accountsDir: string
  private readonly _ephemeralAccountsDir: string | undefined

  private _pluginFetch: ReturnType<typeof createLiveProxiedFetch> | undefined
  private _accounts: AccountsManager | undefined
  private _catalog: CatalogStore
  private _sessionStore: SessionStore
  private _runtime: AcpRuntimeManager | undefined
  private _adapter: AntigravityAcpAdapter | undefined
  private _cliRun: CliRun | undefined
  private _ephemeralCleaner: ReturnType<typeof createEphemeralConversationCleaner> | undefined
  private _attachmentStore: AttachmentStore | undefined

  private _unregisterAdapter: (() => void) | { dispose?(): void } | undefined
  private _unsubAccountTiers: (() => void) | undefined
  private _unsubAccountQuota: (() => void) | undefined
  private _scopeEventDisposers: Array<() => void> = []
  private readonly _accountTierNames = new Map<string, string>()
  private readonly _quotaEntries = new Map<string, QuotaCacheEntry>()
  private readonly _storageLocks = new Map<string, StorageLockEntry>()
  private _installInflight: Promise<InstallCliResult> | undefined

  private _mounted = false
  private _mountRequested = false
  private _disposed = false
  private _accountsHasSubprocess = false
  private _lastActiveAccountId: string | undefined
  private _deactivating: Promise<void> | undefined
  private _adapterConflict = false
  private _adapterConflictMessage: string | undefined

  private _lastHiddenJson = ''
  private _lastCliPath = ''
  private _lastProxyUrl = ''
  private _lastIdleRecycleMs: number | undefined

  constructor(options: AntigravityHostOptions) {
    this._rawCtx = (options.ctx ?? {}) as Record<string, unknown>
    this._readHiddenModels = options.readHiddenModels
    this._readAgyConfig = options.readAgyConfig
    this._fetchOverride = options.fetchImpl
    this._findCliOverride = options.findCli

    const logger = this._rawCtx.logger as { info?: (m: string) => void; warn?: (m: string) => void } | undefined
    this._log = {
      info: (message: string) => logger?.info?.(message),
      warn: (message: string, error?: unknown) => {
        const detail = error ? `: ${error instanceof Error ? error.message : String(error)}` : ''
        logger?.warn?.(redactSensitiveText(`${message}${detail}`))
      },
    }

    const inMemoryDefault = process.env.DSH_STARAPI_CACHE_DIR === 'memory'
    this._cacheDir =
      options.cacheDir === null
        ? undefined
        : options.cacheDir !== undefined
          ? options.cacheDir
          : inMemoryDefault
            ? undefined
            : resolveCacheDir()

    if (options.accountsDir === null || (options.accountsDir === undefined && inMemoryDefault && !process.env[ACCOUNTS_DIR_ENV]?.trim())) {
      const tmp = mkdtempSync(join(tmpdir(), 'dsh-starapi-agy-acc-'))
      this._ephemeralAccountsDir = tmp
      this._accountsDir = tmp
    } else {
      this._accountsDir = options.accountsDir ?? resolveAccountsDir()
    }

    this._catalog = new CatalogStore({
      cacheDir: this._cacheDir,
      readHiddenModels: () => extractAgyHiddenModelIds(this._readHiddenModels()),
      canReadImages: () => this._attachmentStore !== undefined,
      hasExtendedContext: () => this._runtime?.extendedContext === true,
      loadCliModels: async () => {
        const cliPath = this.findCli()
        if (!cliPath || !this._cliRun || !this._accounts) return []
        const account = this._accounts.active()
        return fetchAgyModels(this._cliRun, cliPath, account.dir)
      },
      onCatalogChanged: () => this.notifyCatalogChanged(),
      log: this._log,
    })

    this._sessionStore = this._cacheDir
      ? createFileSessionStore(this._cacheDir, () => {
          this._log.warn('antigravity-acp: 會話映射讀寫失敗（恢復能力已降級）')
        })
      : createMemorySessionStore()

    this.captureLiveSnapshot()
  }

  get adapterConflict(): boolean {
    return this._adapterConflict
  }

  get adapterConflictMessage(): string | undefined {
    return this._adapterConflictMessage
  }

  get isAdapterRegistered(): boolean {
    return this._mounted && !this._adapterConflict && this._unregisterAdapter !== undefined
  }

  private effectiveConfig(): AntigravityHostConfig {
    const raw = this._readAgyConfig()
    return {
      ...raw,
      hiddenModels: extractAgyHiddenModelIds(this._readHiddenModels()),
      resumeSessions: raw.resumeSessions ?? true,
      cancelGraceMs: raw.cancelGraceMs ?? 30_000,
      idleRecycleMs: raw.idleRecycleMs ?? 900_000,
      requestTimeoutMs: raw.requestTimeoutMs ?? 30_000,
      handshakeTimeoutMs: raw.handshakeTimeoutMs ?? 120_000,
      promptTimeoutMs: raw.promptTimeoutMs ?? 1_800_000,
      bridgeParkSettleMs: raw.bridgeParkSettleMs ?? 50,
    }
  }

  private captureLiveSnapshot(): void {
    const cfg = this.effectiveConfig()
    this._lastHiddenJson = JSON.stringify(cfg.hiddenModels ?? [])
    this._lastCliPath = (cfg.agyCliPath ?? '').trim()
    this._lastProxyUrl = (cfg.proxyUrl ?? '').trim()
    this._lastIdleRecycleMs = cfg.idleRecycleMs
  }

  findCli(): string | undefined {
    if (this._findCliOverride) return this._findCliOverride()
    const cfg = this.effectiveConfig()
    return agyCliCandidates(process.env, homedir(), cfg.agyCliPath).find((candidate) => existsSync(candidate))
  }

  notifyCatalogChanged(): void {
    const emitter = this._rawCtx as { emit?: (event: string, ...args: unknown[]) => void }
    emitter.emit?.('llm/models-updated', AGY_PROVIDER_ID)
  }

  /**
   * Read a host service **only** through the soft `get()` accessor.
   *
   * Cordis rejects direct service property reads (`ctx.llm`) from a fiber that has not declared the
   * service in `inject`, throwing `cannot get property "llm" without inject`. That would abort the
   * whole `starapi` fiber and 404 every group's RPC, so property access is never used on a real
   * Context. Plain test doubles without `get()` fall back to their own property.
   */
  private readService<T>(target: Record<string, unknown> | undefined, name: string): T | undefined {
    if (!target) return undefined
    const getter = target.get as ((key: string) => unknown) | undefined
    if (typeof getter === 'function') {
      try {
        return getter.call(target, name) as T | undefined
      } catch {
        return undefined
      }
    }
    try {
      return target[name] as T | undefined
    } catch {
      return undefined
    }
  }

  private resolveLlm(scope?: Record<string, unknown>): LlmRegistryLike | undefined {
    return (
      this.readService<LlmRegistryLike>(scope, 'llm')
      ?? this.readService<LlmRegistryLike>(this._rawCtx, 'llm')
    )
  }

  private resolveSubprocess(scope?: Record<string, unknown>): SubprocessRuntime | undefined {
    const pick = (target: Record<string, unknown> | undefined): SubprocessRuntime | undefined => {
      const hit = this.readService<SubprocessRuntime>(target, 'subprocess')
      return hit && typeof hit.spawn === 'function' ? hit : undefined
    }
    return pick(scope) ?? pick(this._rawCtx)
  }

  private ensureAccounts(subprocess?: SubprocessRuntime): AccountsManager {
    if (this._accounts) return this._accounts
    const authDriver = subprocess
      ? createAgyAuthDriver({
          subprocess,
          resolveCliPath: () => this.findCli(),
          readProxy: () => {
            const url = this.effectiveConfig().proxyUrl?.trim()
            return url ? { url } : undefined
          },
          log: this._log,
        })
      : undefined

    const accounts = new AccountsManager({
      baseDir: this._accountsDir,
      ...(authDriver ? { authDriver } : {}),
      ...(subprocess ? { openBrowser: (url: string) => openExternalUrl(subprocess, url) } : {}),
      onChange: () => {
        this._catalog.clearCliModels()
        this.notifyCatalogChanged()
        void this._runtime?.retireIfAccountChanged().catch(() => undefined)
      },
      log: this._log,
    })

    this._unsubAccountQuota = accounts.subscribe((event) => {
      if (event.kind === 'remove' || event.kind === 'login') {
        this.invalidateQuotaCache(event.accountId)
        this._accountTierNames.delete(event.accountId)
      }
      const activeId = accounts.active().id
      if (this._lastActiveAccountId !== undefined && activeId !== this._lastActiveAccountId) {
        this._lastActiveAccountId = activeId
        this._catalog.resetForAccountChange()
        this.notifyCatalogChanged()
      }
    })
    this._accountsHasSubprocess = subprocess !== undefined
    this._lastActiveAccountId = accounts.active().id
    this._accounts = accounts
    return accounts
  }

  /**
   * Bind to Cordis `llm` + `subprocess`.
   *
   * On a real Cordis context this always goes through `ctx.inject(['llm','subprocess'], …)` so the
   * services are declared for the scope that uses them and the runtime is torn down with that scope.
   * Antigravity stays optional: if either service is missing, the other five groups keep working.
   * Plain test doubles (no `inject`) activate directly.
   */
  mount(cordisCtx?: Context): void {
    // `createController()` and `apply()` both mount; bind exactly one inject scope so the runtime is
    // not registered/torn down twice.
    if (this._mountRequested || this._disposed) return
    this._mountRequested = true
    const targetCtx = (cordisCtx ?? this._rawCtx) as unknown as Record<string, unknown>
    const injectFn = targetCtx.inject as
      | ((deps: string[], cb: (scope: Record<string, unknown>) => void) => void)
      | undefined

    if (typeof injectFn === 'function') {
      injectFn.call(targetCtx, ['llm', 'subprocess'], (scope) => {
        const llm = this.resolveLlm(scope)
        const subprocess = this.resolveSubprocess(scope)
        if (!llm || !subprocess) return
        this.activateRuntime(scope, llm, subprocess)
        const effectFn = scope.effect as
          | ((fn: () => () => Promise<void> | void, label?: string) => void)
          | undefined
        if (typeof effectFn === 'function') {
          effectFn.call(
            scope,
            () => () => this.deactivateRuntime(),
            'starapi: antigravity-acp runtime scope',
          )
        }
      })
      return
    }

    const llm = this.resolveLlm(targetCtx)
    const subprocess = this.resolveSubprocess(targetCtx)
    if (llm && subprocess) this.activateRuntime(targetCtx, llm, subprocess)
  }

  private activateRuntime(
    scope: Record<string, unknown>,
    llm: LlmRegistryLike,
    subprocess: SubprocessRuntime,
  ): void {
    if (this._disposed || this._mounted) return
    this._mounted = true

    if (this._accounts && !this._accountsHasSubprocess) {
      // Upgrade dormant accounts manager with real subprocess authDriver without interrupting an already-live driver.
      this._unsubAccountQuota?.()
      this._unsubAccountQuota = undefined
      void this._accounts.dispose().catch(() => undefined)
      this._accounts = undefined
    }
    const accounts = this.ensureAccounts(subprocess)

    this._pluginFetch = createLiveProxiedFetch(() => {
      const url = this.effectiveConfig().proxyUrl?.trim()
      return resolveHttpsProxy(url ? { url } : undefined)
    })

    this._cliRun = createSubprocessCliRun(subprocess, () => {
      const url = this.effectiveConfig().proxyUrl?.trim()
      return url ? { url } : undefined
    })

    this._ephemeralCleaner = createEphemeralConversationCleaner({
      run: this._cliRun,
      resolveCliPath: () => this.findCli(),
    })

    const runtime = new AcpRuntimeManager({
      subprocess,
      readConfig: () => this.effectiveConfig(),
      resolveAccount: () => accounts.active(),
      isLinkBusy: (link) => this._adapter?.isLinkBusy(link) ?? false,
      resolveOtelConfig: () => this._adapter?.ensureOtelConfig() ?? Promise.resolve(undefined),
      onContextPolicyChanged: () => this.notifyCatalogChanged(),
      disableIsolatedCliSettings: this._cacheDir === undefined,
      log: this._log,
    })
    this._runtime = runtime

    const getService = (name: string): unknown =>
      this.readService(scope, name) ?? this.readService(this._rawCtx, name)

    const isUsableWorkspaceDir = (dir: unknown): dir is string => {
      if (typeof dir !== 'string') return false
      const trimmed = dir.trim()
      if (!trimmed || trimmed === '/') return false
      try {
        return existsSync(trimmed)
      } catch {
        return false
      }
    }

    const adapter = new AntigravityAcpAdapter({
      catalog: this._catalog,
      getLink: (handlers, signal) => runtime.getLink(handlers, signal),
      recycleLink: (link) => runtime.recycle(link),
      retireLink: (link) => runtime.retireLink(link),
      resolveAccount: () => accounts.active(),
      onTierObserved: (tierName, acc) => {
        if (acc?.id) this._accountTierNames.set(acc.id, tierName)
      },
      resolveSessionCwd: (dshSessionId) => {
        const workingDirectory = getService('workingDirectory') as
          | {
              get?(session: unknown): string | undefined
              defaultDirectory?: string
            }
          | undefined
        if (dshSessionId) {
          const sessions = getService('sessions') as
            | { get?(id: string): { header?: { cwd?: string } } | undefined }
            | undefined
          const session = sessions?.get?.(dshSessionId)
          if (session) {
            try {
              const fromWd = workingDirectory?.get?.(session)
              if (isUsableWorkspaceDir(fromWd)) return fromWd.trim()
            } catch {
              /* ignore workingDirectory.get failure and fall back to header.cwd */
            }
            if (isUsableWorkspaceDir(session.header?.cwd)) return session.header!.cwd!.trim()
          }
        }
        if (isUsableWorkspaceDir(workingDirectory?.defaultDirectory)) {
          return workingDirectory!.defaultDirectory!.trim()
        }
        return undefined
      },
      isSeededSession: (dshSessionId) => {
        const sessions = getService('sessions') as
          | { get?(id: string): { header?: { isSeeded?: boolean } } | undefined }
          | undefined
        return sessions?.get?.(dshSessionId)?.header?.isSeeded === true
      },
      resolveParentSessionId: (dshSessionId) => {
        const sessions = getService('sessions') as
          | { get?(id: string): { header?: { isSeeded?: boolean; parentSession?: string } } | undefined }
          | undefined
        const header = sessions?.get?.(dshSessionId)?.header
        if (header?.isSeeded !== true || !header.parentSession) return undefined
        return String(header.parentSession)
      },
      onEphemeralSessionClosed: (ephemeralSessionId, acc) => {
        this._ephemeralCleaner?.enqueue(ephemeralSessionId, acc?.dir)
      },
      onLinkIdle: () => {
        void runtime.drainRetired().catch(() => undefined)
      },
      sessionStore: this._sessionStore,
      readSettings: () => {
        const cfg = this.effectiveConfig()
        return {
          resumeSessions: cfg.resumeSessions,
          cancelGraceMs: cfg.cancelGraceMs,
          idleRecycleMs: cfg.idleRecycleMs,
          promptTimeoutMs: cfg.promptTimeoutMs,
          bridgeParkSettleMs: cfg.bridgeParkSettleMs,
        }
      },
      canReadImages: () => this._attachmentStore !== undefined,
      readImage: (ref, signal, target) => {
        const store = this._attachmentStore
        if (!store) {
          throw agyLlmError('宿主附件服務不可用，無法讀取圖片', 'AGY_IMAGE_UNAVAILABLE')
        }
        if (target && typeof store.readImageRequest === 'function') {
          return store.readImageRequest(ref, target, signal)
        }
        return store.readImage(ref, signal)
      },
      resolveImageAccess: (ref) => {
        const store = this._attachmentStore
        if (!store || typeof store.imageHostPath !== 'function') return undefined
        const fsService = getService('fs') as
          | { processPathFromHostPath?: (hostPath: string) => string | undefined }
          | undefined
        if (!fsService || typeof fsService.processPathFromHostPath !== 'function') return undefined
        try {
          return resolveImageAttachmentAccess(
            store,
            (hostPath) => fsService.processPathFromHostPath!(hostPath),
            ref,
          )
        } catch {
          return undefined
        }
      },
      log: this._log,
    })
    this._adapter = adapter

    // Optional attachments service for multimodal image inputs.
    const injectFn = scope.inject as
      | ((deps: string[], cb: (attScope: Record<string, unknown>) => void) => void)
      | undefined
    if (typeof injectFn === 'function') {
      injectFn.call(scope, ['attachments'], (attScope) => {
        const store = (attScope.attachments ??
          (typeof attScope.get === 'function'
            ? (attScope.get as (k: string) => unknown)('attachments')
            : undefined)) as AttachmentStore | undefined
        if (!store) return
        this._attachmentStore = store
        this.notifyCatalogChanged()
        const effectFn = attScope.effect as ((fn: () => () => void) => void) | undefined
        effectFn?.call(attScope, () => () => {
          if (this._attachmentStore === store) {
            this._attachmentStore = undefined
            this.notifyCatalogChanged()
          }
        })
      })
    }

    // Release live MCP bridge scopes when DSH unloads a session from memory while keeping sessions.json.
    const onFn = scope.on as ((event: string, listener: (payload: Record<string, unknown>) => void) => unknown) | undefined
    const trackScopeOn = (event: string, listener: (payload: Record<string, unknown>) => void): void => {
      const off = onFn?.call(scope, event, listener)
      if (typeof off === 'function') {
        this._scopeEventDisposers.push(() => {
          try {
            ;(off as () => unknown)()
          } catch {
            /* ignore */
          }
        })
      }
    }
    trackScopeOn('session/disposed', (session) => {
      try {
        if (session && typeof session.id === 'string') {
          adapter.releaseConversation(String(session.id))
        }
      } catch (error) {
        this._log.warn('antigravity-acp: 釋放已卸載會話失敗', error)
      }
    })
    trackScopeOn('agent/status', (payload) => {
      try {
        if (payload?.status !== 'idle') return
        const agent = payload.agent as { id?: unknown } | undefined
        if (agent && typeof agent.id === 'string') {
          adapter.cancelParkedConversation(String(agent.id))
        }
      } catch (error) {
        this._log.warn('antigravity-acp: 清理空閒代理掛起回合失敗', error)
      }
    })
    trackScopeOn('agent/disposed', (payload) => {
      try {
        const agent = payload?.agent as { id?: unknown } | undefined
        if (agent && typeof agent.id === 'string') {
          adapter.cancelParkedConversation(String(agent.id), 'DSH 代理已卸載，取消掛起的工具等待')
        }
      } catch (error) {
        this._log.warn('antigravity-acp: 清理已卸載代理掛起回合失敗', error)
      }
    })

    if (typeof llm.registerAdapter === 'function') {
      try {
        this._unregisterAdapter = llm.registerAdapter([AGY_PROVIDER_ID], adapter)
        this._adapterConflict = false
        this._adapterConflictMessage = undefined
      } catch (error) {
        if (isDuplicateAdapterError(error)) {
          this._adapterConflict = true
          this._adapterConflictMessage = DUPLICATE_ADAPTER_CONFLICT_MESSAGE
          this._log.warn(`starapi: ${DUPLICATE_ADAPTER_CONFLICT_MESSAGE}`)
        } else {
          throw error
        }
      }
    }
  }

  /**
   * Apply live `.volatile()` changes to `hiddenModels` and `antigravity.*` immediately.
   * Safe and idempotent when called from both `loader/volatile-update` and `syncVisibility` RPC.
   */
  syncLiveSettings(): void {
    const cfg = this.effectiveConfig()
    const nextHiddenJson = JSON.stringify(cfg.hiddenModels ?? [])
    const nextCliPath = (cfg.agyCliPath ?? '').trim()
    const nextProxyUrl = (cfg.proxyUrl ?? '').trim()
    const nextIdleMs = cfg.idleRecycleMs

    const hiddenChanged = nextHiddenJson !== this._lastHiddenJson
    const cliChanged = nextCliPath !== this._lastCliPath
    const proxyChanged = nextProxyUrl !== this._lastProxyUrl
    const idleChanged = nextIdleMs !== this._lastIdleRecycleMs

    this._lastHiddenJson = nextHiddenJson
    this._lastCliPath = nextCliPath
    this._lastProxyUrl = nextProxyUrl
    this._lastIdleRecycleMs = nextIdleMs

    if (cliChanged) {
      this._catalog.resetForAccountChange()
      void this._runtime?.retireIfBinaryChanged().catch(() => undefined)
    }
    if (hiddenChanged || cliChanged) {
      this.notifyCatalogChanged()
    }
    if (proxyChanged) {
      void this._runtime?.retireIfProxyChanged().catch(() => undefined)
    }
    if (idleChanged) {
      this._adapter?.refreshIdleTimer()
    }
  }

  invalidateQuotaCache(accountId?: string): void {
    if (accountId === undefined) {
      this._quotaEntries.clear()
      return
    }
    this._quotaEntries.delete(accountId)
  }

  /* ── Account Management RPCs ──────────────────────────────────────── */

  private buildAccountsResult(message?: string): AccountsResult {
    const accounts = this.ensureAccounts(this.resolveSubprocess())
    const snap = accounts.snapshot()
    return {
      ...snap,
      cliInstalled: this.findCli() !== undefined,
      ...(this._adapterConflict
        ? {
            adapterConflict: true,
            adapterConflictMessage: this._adapterConflictMessage ?? DUPLICATE_ADAPTER_CONFLICT_MESSAGE,
          }
        : {}),
      ...(message ? { message } : {}),
    }
  }

  async listAccounts(): Promise<AccountsResult> {
    const accounts = this.ensureAccounts(this.resolveSubprocess())
    await accounts.refreshSystemReady()
    return this.buildAccountsResult()
  }

  async startAccountLogin(request?: unknown): Promise<AccountsResult> {
    const parsed: StartLoginRequest = parseStartLoginRequest(request)
    const accounts = this.ensureAccounts(this.resolveSubprocess())
    const outcome = await accounts.startLogin(parsed)
    return this.withConflictMeta(outcome.snapshot, outcome.message)
  }

  async importAccountRefreshToken(request?: unknown): Promise<AccountsResult> {
    const parsed: ImportRefreshTokenRequest = parseImportRefreshTokenRequest(request)
    const accounts = this.ensureAccounts(this.resolveSubprocess())
    const outcome = await accounts.importRefreshToken(parsed)
    return this.withConflictMeta(outcome.snapshot, outcome.message)
  }

  async submitAccountCallback(request?: unknown): Promise<AccountsResult> {
    const parsed: SubmitCallbackRequest = parseSubmitCallbackRequest(request)
    const accounts = this.ensureAccounts(this.resolveSubprocess())
    const outcome = accounts.submitCallback(parsed.callbackUrl)
    return this.withConflictMeta(outcome.snapshot, outcome.message)
  }

  async cancelAccountLogin(): Promise<AccountsResult> {
    const accounts = this.ensureAccounts(this.resolveSubprocess())
    const outcome = await accounts.cancelLogin()
    return this.withConflictMeta(outcome.snapshot, outcome.message)
  }

  async activateAccount(request?: unknown): Promise<AccountsResult> {
    const parsed: AccountIdRequest = parseAccountIdRequest(request)
    const accounts = this.ensureAccounts(this.resolveSubprocess())
    const outcome = accounts.activate(parsed.id)
    return this.withConflictMeta(outcome.snapshot, outcome.message)
  }

  async removeAccount(request?: unknown): Promise<AccountsResult> {
    const parsed: AccountIdRequest = parseAccountIdRequest(request)
    const accounts = this.ensureAccounts(this.resolveSubprocess())
    const outcome = await accounts.remove(parsed.id)
    this.invalidateQuotaCache(parsed.id)
    return this.withConflictMeta(outcome.snapshot, outcome.message)
  }

  private withConflictMeta(
    snapshot: Pick<AccountsResult, 'accounts' | 'activeAccountId' | 'auth'>,
    message?: string,
  ): AccountsResult {
    return {
      ...snapshot,
      cliInstalled: this.findCli() !== undefined,
      ...(this._adapterConflict
        ? {
            adapterConflict: true,
            adapterConflictMessage: this._adapterConflictMessage ?? DUPLICATE_ADAPTER_CONFLICT_MESSAGE,
          }
        : {}),
      ...(message ? { message } : {}),
    }
  }

  /* ── Models & CLI Install RPCs ────────────────────────────────────── */

  /** Seed catalog directly in unit tests without spawning `agy`. */
  get catalog(): CatalogStore {
    return this._catalog
  }

  async listModels(request?: unknown): Promise<ModelsResult> {
    const parsed: ListModelsRequest | undefined = parseListModelsRequest(request)
    const force = parsed?.force === true
    try {
      if (this.findCli() && this._cliRun) {
        await this._catalog.refreshCliModels(force)
      } else if (force && this._adapter) {
        await this._adapter.discoverModels()
      }
      const models = await this._catalog.listAllModels(AGY_PROVIDER_ID)
      const rows = await Promise.all(
        models.map(async ({ id, name: modelName }) => {
          const resolved = await this._catalog.resolveModel(AGY_PROVIDER_ID, id)
          const efforts = resolved.reasoning?.efforts.map((e) => String(e.id)) ?? []
          const defaultEffort = resolved.reasoning?.defaultEffort
            ? String(resolved.reasoning.defaultEffort)
            : null
          return {
            id,
            name: modelName,
            hideKey: agyModelHideKey(id),
            contextWindow: resolved.context?.contextWindow ?? null,
            efforts,
            defaultEffort,
            effortsDisabled: efforts.length === 0,
          }
        }),
      )
      return {
        status: 'ok',
        models: rows,
        registered: this.isAdapterRegistered,
        ...(this._adapterConflict
          ? {
              adapterConflict: true,
              message: this._adapterConflictMessage ?? DUPLICATE_ADAPTER_CONFLICT_MESSAGE,
            }
          : {}),
      }
    } catch (error) {
      return {
        status: 'error',
        models: [],
        registered: this.isAdapterRegistered,
        ...(this._adapterConflict ? { adapterConflict: true } : {}),
        message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
      }
    }
  }

  async installCli(): Promise<InstallCliResult> {
    if (this._installInflight) return this._installInflight
    const run = (async (): Promise<InstallCliResult> => {
      const existing = this.findCli()
      if (existing) return { installed: false, message: `官方 CLI 已存在：${existing}` }
      const fetchFn =
        this._fetchOverride ?? (this._pluginFetch as unknown as typeof fetch | undefined) ?? fetch
      try {
        const outcome = await installAgyCli({
          targetDir: join(homedir(), '.local', 'bin'),
          fetchImpl: fetchFn,
        })
        this._log.info(`antigravity-acp: 已安裝官方 CLI ${outcome.version} → ${outcome.path}`)
        this._catalog.clearCliModels()
        this.notifyCatalogChanged()
        const overridePath =
          this.effectiveConfig().agyCliPath?.trim() || process.env.AGY_CLI_BIN?.trim()
        if (overridePath && !this.findCli()) {
          const hint = `已安裝官方 CLI ${outcome.version}（${outcome.path}），但目前設定嘅 agyCliPath / AGY_CLI_BIN（${overridePath}）指向唔存在嘅路徑；請喺「連接與高級」清空或改為 ${outcome.path}`
          this._log.warn(`antigravity-acp: ${hint}`)
          return { installed: true, message: hint }
        }
        return { installed: true, message: `已安裝官方 CLI ${outcome.version}（${outcome.path}）` }
      } catch (error) {
        const detail = redactSensitiveText(error instanceof Error ? error.message : String(error))
        this._log.warn('antigravity-acp: 安裝官方 CLI 失敗', detail)
        return { installed: false, message: detail }
      }
    })()
    this._installInflight = run
    try {
      return await run
    } finally {
      if (this._installInflight === run) this._installInflight = undefined
    }
  }

  /* ── CLI Conversation Storage Stats & Maintenance RPCs ────────────── */

  private resolveCliRunner(): { run: CliRun; cliPath: string } | undefined {
    const cliPath = this.findCli()
    if (!cliPath) return undefined
    if (!this._cliRun) {
      const subprocess = this.resolveSubprocess()
      if (!subprocess) return undefined
      this._cliRun = createSubprocessCliRun(subprocess, () => {
        const url = this.effectiveConfig().proxyUrl?.trim()
        return url ? { url } : undefined
      })
    }
    return { run: this._cliRun, cliPath }
  }

  private resolveAccount(id?: string): { id: string; home: string; system: boolean; revision: number } {
    const accounts = this.ensureAccounts(this.resolveSubprocess())
    const found = id ? accounts.resolve(id) : accounts.active()
    if (!found) throw new Error('帳號不存在或已刪除')
    return { id: found.id, home: found.home, system: found.system, revision: found.revision }
  }

  private storageLockFor(accountId: string): StorageLockEntry {
    let lock = this._storageLocks.get(accountId)
    if (!lock) {
      lock = { maintenanceTail: Promise.resolve(), maintenanceCount: 0 }
      this._storageLocks.set(accountId, lock)
    }
    return lock
  }

  private pruneStorageLock(accountId: string, lock: StorageLockEntry): void {
    if (lock.maintenanceCount === 0 && !lock.statsInflight && this._storageLocks.get(accountId) === lock) {
      this._storageLocks.delete(accountId)
    }
  }

  async getStorageStats(): Promise<StorageStatsResult> {
    const cli = this.resolveCliRunner()
    if (!cli) {
      return { status: 'error', count: 0, totalSize: '0 B', message: '未搵到官方 agy CLI' }
    }
    let account: { id: string; home: string; system: boolean; revision: number }
    try {
      account = this.resolveAccount()
    } catch (error) {
      return {
        status: 'error',
        count: 0,
        totalSize: '0 B',
        message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
      }
    }
    let lock = this.storageLockFor(account.id)
    while (lock.maintenanceCount > 0) {
      await lock.maintenanceTail
      lock = this.storageLockFor(account.id)
    }
    if (lock.statsInflight) return lock.statsInflight
    const run = (async (): Promise<StorageStatsResult> => {
      try {
        const cliHome = account.system ? undefined : account.home
        const summary = await fetchAgyConversationsSummary(cli.run, cli.cliPath, cliHome)
        return {
          status: 'ok',
          count: summary.count,
          totalSize: summary.totalSize,
          ...(summary.backupsSize ? { backupsSize: summary.backupsSize } : {}),
        }
      } catch (error) {
        return {
          status: 'error',
          count: 0,
          totalSize: '0 B',
          message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
        }
      }
    })()
    lock.statsInflight = run
    try {
      return await run
    } finally {
      if (lock.statsInflight === run) lock.statsInflight = undefined
      this.pruneStorageLock(account.id, lock)
    }
  }

  async maintainStorage(request?: unknown): Promise<StorageStatsResult> {
    const parsed: MaintainStorageRequest = parseMaintainStorageRequest(request)
    const cli = this.resolveCliRunner()
    if (!cli) {
      return { status: 'error', count: 0, totalSize: '0 B', message: '未搵到官方 agy CLI' }
    }
    let account: { id: string; home: string; system: boolean; revision: number }
    try {
      account = this.resolveAccount()
    } catch (error) {
      return {
        status: 'error',
        count: 0,
        totalSize: '0 B',
        message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
      }
    }
    const lock = this.storageLockFor(account.id)
    const previous = lock.maintenanceTail
    let release!: () => void
    const current = new Promise<void>((resolve) => {
      release = resolve
    })
    const nextTail = previous.then(() => current)
    lock.maintenanceTail = nextTail
    lock.maintenanceCount += 1
    try {
      await previous
      if (lock.statsInflight) await lock.statsInflight.catch(() => undefined)
      const cliHome = account.system ? undefined : account.home
      const outcome = await maintainAgyConversations(cli.run, cli.cliPath, parsed.action, cliHome)
      this._log.info(
        `antigravity-acp: 會話磁碟維護完成（action=${parsed.action}，帳號=${account.id}，剩餘=${outcome.summary.count}/${outcome.summary.totalSize}）`,
      )
      return {
        status: 'ok',
        count: outcome.summary.count,
        totalSize: outcome.summary.totalSize,
        ...(outcome.summary.backupsSize ? { backupsSize: outcome.summary.backupsSize } : {}),
        message: outcome.detail,
      }
    } catch (error) {
      return {
        status: 'error',
        count: 0,
        totalSize: '0 B',
        message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
      }
    } finally {
      lock.maintenanceCount -= 1
      release()
      this.pruneStorageLock(account.id, lock)
    }
  }

  /* ── Subscription Quota RPC ───────────────────────────────────────── */

  private entryFor(key: string): QuotaCacheEntry {
    let entry = this._quotaEntries.get(key)
    if (!entry) {
      entry = {}
      this._quotaEntries.set(key, entry)
    }
    return entry
  }

  private async finalizeQuota(
    result: QuotaSnapshot,
    request: ReadQuotaRequest | undefined,
    requestedId: string | undefined,
    accountId: string,
    redirectDepth = 0,
  ): Promise<QuotaSnapshot> {
    const accounts = this.ensureAccounts(this.resolveSubprocess())
    if (requestedId === undefined && redirectDepth < 2 && accounts.active().id !== accountId) {
      return this.readQuota(request, redirectDepth + 1)
    }
    const plan =
      result.status === 'ok' && !result.plan ? this._accountTierNames.get(accountId) : undefined
    const withPlan = plan ? { ...result, plan } : result
    return request?.model ? { ...withPlan, requestedModel: request.model } : withPlan
  }

  private async fetchQuotaForAccount(
    account: { id: string; home: string; system: boolean; revision: number },
    entry: QuotaCacheEntry,
    force: boolean,
  ): Promise<QuotaSnapshot> {
    const cli = this.resolveCliRunner()
    this._log.info(
      `antigravity-acp: 額度取數（帳號=${account.id}，force=${force}，cli=${cli ? 'ready' : 'missing'}）`,
    )
    try {
      if (!cli) {
        return {
          status: 'error',
          updatedAt: new Date().toISOString(),
          groups: [],
          error: {
            code: 'cli-missing',
            message: '未搵到官方 agy CLI：請先喺 Antigravity 分頁安裝 CLI 或喺「連接與高級」設定 agyCliPath',
          },
        }
      }
      const now = Date.now()
      const sameRevision = entry.revision === account.revision
      const quotaCached =
        !force &&
        sameRevision &&
        entry.quota !== undefined &&
        entry.quotaAt !== undefined &&
        now - entry.quotaAt < QUOTA_CACHE_MS &&
        entry.quota.status === 'ok'

      if (quotaCached) {
        return entry.quota!
      }

      const cliHome = account.system ? undefined : account.home
      const freshQuota = await fetchAgyUsage(cli.run, cli.cliPath, cliHome)

      entry.revision = account.revision
      if (freshQuota.status === 'ok') {
        entry.quota = freshQuota
        entry.quotaAt = now
      } else if (!sameRevision || !entry.quota || entry.quota.status !== 'ok') {
        entry.quota = freshQuota
        delete entry.quotaAt
      }

      return freshQuota
    } catch (error) {
      const message = redactSensitiveText(error instanceof Error ? error.message : String(error))
      this._log.warn(`antigravity-acp: 額度取數失敗（帳號=${account.id}）：${message}`)
      return {
        status: 'error',
        updatedAt: new Date().toISOString(),
        groups: [],
        error: { code: 'request-failed', message },
      }
    }
  }

  async readQuota(request?: unknown, redirectDepth = 0): Promise<QuotaSnapshot> {
    const parsed: ReadQuotaRequest | undefined = parseReadQuotaRequest(request)
    const requestedId = parsed?.accountId
    const account = this.resolveAccount(requestedId)
    const force = parsed?.force === true
    const entry = this.entryFor(account.id)

    while (entry.inflight) {
      const existing = entry.inflight
      if (!force || entry.inflightForced) {
        const result = await existing
        return this.finalizeQuota(result, parsed, requestedId, account.id, redirectDepth)
      }
      await existing.catch(() => undefined)
    }

    let run!: Promise<QuotaSnapshot>
    run = this.fetchQuotaForAccount(account, entry, force).finally(() => {
      if (entry.inflight === run) {
        entry.inflight = undefined
        entry.inflightForced = false
      }
    })
    entry.inflight = run
    entry.inflightForced = force
    const result = await run
    return this.finalizeQuota(result, parsed, requestedId, account.id, redirectDepth)
  }

  /* ── QuickTest (`pong`) via Host `llm.stream` ─────────────────────── */

  async testModel(req: { model: string; effort?: string }): Promise<AntigravityQuickTestResult> {
    const llm = this.resolveLlm()
    if (!llm || typeof llm.stream !== 'function') {
      throw new StarapiError('LLM_UNAVAILABLE', 'the llm service is not mounted')
    }
    const visible = await this._catalog.listVisibleModels(AGY_PROVIDER_ID)
    if (!visible.some((candidate) => candidate.id === req.model)) {
      throw new StarapiError('UNKNOWN_MODEL', `that model is not active on the ${AGY_PROVIDER_ID} route`)
    }
    const resolved = await this._catalog.resolveModel(AGY_PROVIDER_ID, req.model)
    const declaredEfforts = resolved.reasoning?.efforts.map((e) => String(e.id)) ?? []
    const defaultEffort = resolved.reasoning?.defaultEffort
      ? String(resolved.reasoning.defaultEffort)
      : undefined
    if (req.effort !== undefined && !declaredEfforts.includes(req.effort)) {
      throw new StarapiError('UNKNOWN_EFFORT', 'that model does not offer this thinking level')
    }
    const effectiveEffort = req.effort ?? defaultEffort

    const started = Date.now()
    let text = ''
    let thought = false
    let finish: { kind?: string; failure?: { code?: string; message?: string } } | undefined

    try {
      for await (const chunk of llm.stream({
        provider: AGY_PROVIDER_ID,
        model: req.model,
        messages: [{ role: 'user', content: [{ type: 'text', text: 'Reply with the single word: pong' }] }],
        maxTokens: 2_048,
        ...(effectiveEffort === undefined ? {} : { reasoningEffort: effectiveEffort }),
        purpose: 'quick-test',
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
          message: redactSensitiveText(error instanceof Error ? error.message : String(error)),
        },
      }
    }

    const failed = finish === undefined || finish.kind === 'error' || finish.kind === 'aborted'
    return {
      passed: !failed,
      group: 'antigravity-acp',
      providerId: 'antigravity-acp',
      model: req.model,
      effort: effectiveEffort ?? null,
      text: redactSensitiveText(text).trim().slice(0, 200),
      thought,
      ms: Date.now() - started,
      failure: failed
        ? {
            code: finish?.failure?.code ?? 'NO_FINISH',
            message: redactSensitiveText(
              finish?.failure?.message ?? 'the stream ended without a finish chunk',
            ),
          }
        : null,
    }
  }

  /* ── Reverse Teardown ─────────────────────────────────────────────── */

  private async deactivateRuntime(): Promise<void> {
    if (this._deactivating) return this._deactivating
    if (!this._mounted) return
    this._mounted = false

    // Snapshot and detach every runtime-owned resource synchronously, BEFORE the first `await`.
    // Cordis may re-run `activateRuntime()` (e.g. a `subprocess` restart) while the bounded
    // `cleaner.flush()` below is pending; reading `this._adapter` / `this._runtime` after that await
    // would dispose the freshly activated instances, and a still-registered old adapter would make
    // the new `registerAdapter` call report a provider conflict.
    const cleaner = this._ephemeralCleaner
    this._ephemeralCleaner = undefined
    for (const off of this._scopeEventDisposers.splice(0)) {
      off()
    }
    this._unsubAccountTiers?.()
    this._unsubAccountTiers = undefined
    this._accountTierNames.clear()
    const unreg = this._unregisterAdapter
    this._unregisterAdapter = undefined
    if (typeof unreg === 'function') {
      try {
        unreg()
      } catch {
        /* ignore already-disposed registry */
      }
    } else {
      try {
        unreg?.dispose?.()
      } catch {
        /* ignore */
      }
    }
    const adapter = this._adapter
    this._adapter = undefined
    const runtime = this._runtime
    this._runtime = undefined
    const pFetch = this._pluginFetch
    this._pluginFetch = undefined

    const run = (async (): Promise<void> => {
      if (cleaner) {
        await Promise.race([
          cleaner.flush().catch(() => undefined),
          new Promise<void>((resolve) => {
            const timer = setTimeout(resolve, 3_000)
            timer.unref?.()
          }),
        ])
        cleaner.dispose()
      }

      try {
        await adapter?.dispose()
      } finally {
        try {
          await runtime?.dispose()
        } finally {
          await pFetch?.close()
        }
      }
    })().finally(() => {
      if (this._deactivating === run) this._deactivating = undefined
    })

    this._deactivating = run
    return run
  }

  async dispose(): Promise<void> {
    if (this._disposed) return
    this._disposed = true
    this._unsubAccountQuota?.()
    this._unsubAccountQuota = undefined
    try {
      await this.deactivateRuntime()
    } finally {
      try {
        await this._accounts?.dispose()
      } finally {
        try {
          await this._sessionStore.close()
        } finally {
          if (this._ephemeralAccountsDir) {
            try {
              rmSync(this._ephemeralAccountsDir, { recursive: true, force: true })
            } catch {
              /* ignore Windows temp cleanup race */
            }
          }
        }
      }
    }
  }
}
