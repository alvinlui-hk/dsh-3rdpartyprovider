/**
 * `remote.starapi` Host Typert RPC Service.
 *
 * NOTE: Cordis Service methods are invoked through a Proxy, so member fields MUST
 * use TypeScript `private` rather than ES `#private`.
 */
import type { Context } from '@deepseek-ai/cordis'
import { TypertRemoteService } from '@deepseek-ai/dsh-typert-protocol'
import type { InvocationDescriptor } from '@deepseek-ai/dsh-typert-protocol'
import {
  PACKAGE_NAME,
  parseGroupRequest,
  parseReadUsageRequest,
  parsePlanSignInRequest,
  parsePlanUsageRequest,
  parsePruneCatalogRequest,
  parseRemoveGroupRequest,
  parseStartConnectRequest,
  parseTestModelRequest,
  REMOTE_SERVICE_NAME,
  STARAPI_REMOTE_INVOCATIONS,
} from '../shared/rpc-contract.js'
import type {
  AccountsResult,
  AllStatesResult,
  GroupStateView,
  InstallCliResult,
  ModelsResult,
  QuotaSnapshot,
  StorageStatsResult,
  TestModelResult,
  UsageSnapshot,
} from '../shared/rpc-contract.js'
import { StarapiError } from '../core/errors.js'
import type { ThirdPartyController } from '../core/controller.js'

interface TypertContribution {
  readonly package: string
  readonly face: 'host' | 'client'
  readonly schemas: readonly unknown[]
  readonly model: {
    readonly services: readonly unknown[]
    readonly events: readonly unknown[]
    readonly objects: readonly unknown[]
  }
  readonly invocations: readonly InvocationDescriptor[]
}

interface HostTypertRegistrar {
  register(contribution: TypertContribution): () => void | Promise<void>
}

function isRegistrar(value: unknown): value is HostTypertRegistrar {
  return typeof value === 'object' && value !== null && typeof (value as { register?: unknown }).register === 'function'
}

const REGISTER_RETRY_MS = 100
const REGISTER_RETRY_LIMIT = 300

function isAlreadyRegisteredError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /already registered/i.test(message)
}

export function registerStarapiRemote(ctx: Context): void {
  ctx.inject(['typert'], (scope) => {
    scope.effect(() => {
      const candidate: unknown = scope.get('typert')
      if (!isRegistrar(candidate)) {
        ctx.logger?.warn?.('starapi: typert service unavailable, remote.starapi not registered')
        return () => undefined
      }
      const registrar = candidate
      let disposed = false
      let registered: (() => void | Promise<void>) | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      let attempts = 0

      const tryRegister = (): void => {
        if (disposed || registered !== undefined) return
        try {
          registered = registrar.register({
            package: PACKAGE_NAME,
            face: 'host',
            schemas: [],
            model: { services: [], events: [], objects: [] },
            invocations: [...STARAPI_REMOTE_INVOCATIONS],
          })
          ctx.logger?.info?.(`starapi: registered remote.${REMOTE_SERVICE_NAME} (${STARAPI_REMOTE_INVOCATIONS.length} methods)`)
        } catch (error) {
          if (!isAlreadyRegisteredError(error)) {
            ctx.logger?.warn?.('starapi: remote.starapi registration failed', error)
            throw error
          }
          attempts += 1
          if (attempts >= REGISTER_RETRY_LIMIT) {
            ctx.logger?.warn?.('starapi: remote.starapi registration retry limit exhausted', error)
            return
          }
          timer = setTimeout(tryRegister, REGISTER_RETRY_MS)
          timer.unref?.()
        }
      }

      tryRegister()

      return () => {
        disposed = true
        if (timer !== undefined) clearTimeout(timer)
        const dispose = registered
        registered = undefined
        return dispose?.()
      }
    }, 'starapi: remote registration')
  })
}

export interface StarapiRemoteOptions {
  controller: ThirdPartyController
}

export class StarapiRemoteService extends TypertRemoteService {
  private readonly _controller: ThirdPartyController

  constructor(ctx: Context, options: StarapiRemoteOptions) {
    super(ctx, REMOTE_SERVICE_NAME)
    this._controller = options.controller
  }

  async getAllStates(): Promise<AllStatesResult> {
    return this._controller.getAllStates()
  }

  /** Run the hiddenModels/roots sync now and answer with fresh states (incl. per-group `lastSync`). */
  async syncVisibility(): Promise<AllStatesResult> {
    return this._controller.syncVisibility()
  }

  async getGroupState(request: unknown): Promise<GroupStateView> {
    const parsed = parseGroupRequest(request)
    return this._controller.getGroupState(parsed.group)
  }

  async startConnect(request: unknown): Promise<GroupStateView> {
    const parsed = parseStartConnectRequest(request)
    return this._controller.startConnect(parsed.group, parsed.key)
  }

  async removeGroup(request: unknown): Promise<GroupStateView> {
    const parsed = parseRemoveGroupRequest(request)
    return this._controller.removeGroup(parsed.group, parsed.forgetKey === true)
  }

  async pruneCatalogModels(request: unknown): Promise<GroupStateView> {
    const parsed = parsePruneCatalogRequest(request)
    return this._controller.pruneCatalogModels(parsed.group, parsed.ids)
  }

  async fillCatalogSpecs(request: unknown): Promise<GroupStateView> {
    const parsed = parseGroupRequest(request)
    return this._controller.fillCatalogSpecs(parsed.group)
  }

  async planUsage(request?: unknown): Promise<unknown> {
    const parsed = parsePlanUsageRequest(request)
    const plans = this._controller.plans
    if (!plans) return []
    if (parsed.provider) return [await plans.readUsage(parsed.provider, parsed.force === true)]
    return plans.readAll(parsed.force === true)
  }

  async planSignIn(request: unknown): Promise<unknown> {
    const parsed = parsePlanSignInRequest(request)
    const plans = this._controller.plans
    if (!plans) throw new Error('coding-plan support is unavailable')
    return plans.signIn(parsed.cookie)
  }

  async planSignOut(): Promise<unknown> {
    const plans = this._controller.plans
    if (!plans) throw new Error('coding-plan support is unavailable')
    return plans.signOut()
  }

  async planLogin(): Promise<unknown> {
    const plans = this._controller.plans
    if (!plans) throw new Error('coding-plan support is unavailable')
    return plans.startLogin()
  }

  async planCancel(): Promise<unknown> {
    const plans = this._controller.plans
    if (!plans) throw new Error('coding-plan support is unavailable')
    return plans.cancelLogin()
  }

  async readUsage(request?: unknown): Promise<UsageSnapshot> {
    const parsed = parseReadUsageRequest(request)
    return this._controller.readUsage(parsed)
  }

  async testModel(request: unknown): Promise<TestModelResult> {
    const parsed = parseTestModelRequest(request)
    return this._controller.testModel(parsed)
  }

  async startGrokSignIn(): Promise<GroupStateView> {
    return this._controller.startGrokSignIn()
  }

  async cancelGrokSignIn(): Promise<GroupStateView> {
    return this._controller.cancelGrokSignIn()
  }

  private requireAntigravity() {
    const agy = this._controller.antigravity
    if (!agy) {
      throw new StarapiError('AGY_UNAVAILABLE', 'antigravity-acp subsystem is not initialized')
    }
    return agy
  }

  async agyReadQuota(request?: unknown): Promise<QuotaSnapshot> {
    return this.requireAntigravity().readQuota(request)
  }

  async agyListModels(request?: unknown): Promise<ModelsResult> {
    return this.requireAntigravity().listModels(request)
  }

  async agyListAccounts(): Promise<AccountsResult> {
    return this.requireAntigravity().listAccounts()
  }

  async agyStartAccountLogin(request?: unknown): Promise<AccountsResult> {
    return this.requireAntigravity().startAccountLogin(request)
  }

  async agyImportAccountRefreshToken(request?: unknown): Promise<AccountsResult> {
    return this.requireAntigravity().importAccountRefreshToken(request)
  }

  async agySubmitAccountCallback(request?: unknown): Promise<AccountsResult> {
    return this.requireAntigravity().submitAccountCallback(request)
  }

  async agyCancelAccountLogin(): Promise<AccountsResult> {
    return this.requireAntigravity().cancelAccountLogin()
  }

  async agyActivateAccount(request?: unknown): Promise<AccountsResult> {
    return this.requireAntigravity().activateAccount(request)
  }

  async agyRemoveAccount(request?: unknown): Promise<AccountsResult> {
    return this.requireAntigravity().removeAccount(request)
  }

  async agyInstallCli(): Promise<InstallCliResult> {
    return this.requireAntigravity().installCli()
  }

  async agyGetStorageStats(): Promise<StorageStatsResult> {
    return this.requireAntigravity().getStorageStats()
  }

  async agyMaintainStorage(request?: unknown): Promise<StorageStatsResult> {
    return this.requireAntigravity().maintainStorage(request)
  }
}
