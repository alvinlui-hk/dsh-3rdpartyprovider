/**
 * 方案 A：按 `(accountId, revision)` 维度的共享 ACP 进程管理器。
 *
 * 核心保障：
 * - 同一账号下所有并发对话共享一条长生命周期官方 ACP 进程；
 * - 并发首轮启动通过按 `(accountId, revision)` 键控的 `#inflight` 去重，绝不双 spawn / 双弹授权；
 * - 并发等待者各自独立取消（引用计数）：单个调用方 abort 不会误杀其他正在等待同一启动的对话；
 * - 切换账号或重新登录后：若旧链路上仍有在途对话，将其转入 `#retired` 优雅排空（不中断在途回合），
 *   旧链路空闲后自动回收；同时为新账号立即冷启动独立进程；
 * - 负责 Windows Low 完整性诊断、凭据自动导入、进程异常回收与卸载清理闭环。
 */
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { LlmError } from '@deepseek-ai/dsh-llm'
import type { SubprocessHandle, SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { hasVerifiedIsolatedSignIn, isolationArgsForAccount } from '../accounts/isolation.js'
import type { OtelBridgeConfig } from '../bridge/otel-receiver.js'
import {
  AgentLink,
  agentStreamFromSubprocess,
  AGY_CLIENT_CAPABILITIES,
  AGY_CLIENT_INFO,
  AGY_LINK_ERROR,
  launchAcpAgent,
} from '../protocol/agent-link.js'
import type { AgentLinkHandlers } from '../protocol/agent-link.js'
import { agyLlmError, withAbort } from './abort.js'
import {
  AGY_BINARY_ERROR,
  createRuntimeDirectory,
  ensureAgentBinary,
  releaseRuntimeDirectory,
  resolveAgentArgs,
} from './binary.js'
import type { RuntimeDirectory } from './binary.js'
import { describeLowIntegrity, isLowIntegrityTarget } from './integrity.js'
import { ensureIsolatedCliSettings, readCliDirOverrides } from './isolated-cli-settings.js'
import { ProxyConfigError, resolveProxy } from './proxy.js'
import { redactSensitiveText } from './redact.js'
import type { AntigravityHostConfig } from '../settings.js'
import type { ResolvedAccount } from '../accounts/types.js'

export { AGY_CLIENT_CAPABILITIES }

export interface AcpRuntimeLog {
  info(message: string): void
  warn?(message: string, error?: unknown): void
}

export interface AcpRuntimeManagerOptions {
  subprocess: SubprocessRuntime
  readConfig: () => AntigravityHostConfig
  resolveAccount: () => ResolvedAccount
  /** 仅纯内存测试显式关闭 CLI 设置隔离（`--cli_dir_name`）时设为 true。 */
  disableIsolatedCliSettings?: boolean
  /** 判断指定链路是否仍有在途对话；切换账号时用于保护旧链路优雅排空。 */
  isLinkBusy?: (link: AgentLink) => boolean
  /** 启动受管 ACP 进程前准备本地 loopback OTel `/v1/traces` 接收端点（失败时降级省略，不阻塞启动）。 */
  resolveOtelConfig?: () => Promise<OtelBridgeConfig | undefined>
  onContextPolicyChanged?: () => void
  log?: AcpRuntimeLog
  /** 仅测试覆写：检查 Windows Low 完整性。 */
  checkLowIntegrity?: (executable: string) => Promise<boolean>
}

interface ManagedRuntime {
  readonly link: AgentLink
  readonly handle: SubprocessHandle
  readonly directory: RuntimeDirectory
  readonly accountId: string
  readonly accountRevision: number
  readonly proxyKey: string
  readonly binaryEpoch: number
  readonly extendedContext: boolean
}

interface InflightLaunch {
  readonly accountId: string
  readonly accountRevision: number
  readonly proxyKey: string
  readonly binaryEpoch: number
  readonly abort: AbortController
  readonly promise: Promise<ManagedRuntime>
  waiters: number
}

function hasExtendedContextContract(agentInfo: { name: string; version: string } | null | undefined): boolean {
  if (agentInfo?.name !== 'Antigravity ACP Server') return false
  // Pure stable 1.5.32+ or 1.6.x only; other release lines and previews are unverified.
  const version = typeof agentInfo.version === 'string' ? /^1\.(5|6)\.(0|[1-9]\d*)$/.exec(agentInfo.version) : null
  return version !== null && version[0] === agentInfo.version && Number.isSafeInteger(Number(version[2]))
    && (version[1] === '6' || Number(version[2]) >= 32)
}

export class AcpRuntimeManager {
  #current: ManagedRuntime | undefined
  readonly #retired = new Map<AgentLink, ManagedRuntime>()
  readonly #inflights = new Set<InflightLaunch>()
  #binaryKey: string | undefined
  #binaryEpoch = 0
  #disposed = false
  readonly #options: AcpRuntimeManagerOptions

  constructor(options: AcpRuntimeManagerOptions) {
    this.#options = options
  }

  get retiredCount(): number {
    return this.#retired.size
  }

  /** Never infer the compaction contract from nominal usage size, CLI catalog rows or disk cache. */
  get extendedContext(): boolean {
    const managed = this.#current
    if (!managed || managed.link.closed || !managed.extendedContext) return false
    const account = this.#options.resolveAccount()
    return managed.accountId === account.id && managed.accountRevision === account.revision
      && managed.proxyKey === this.#currentProxyKey() && managed.binaryEpoch === this.#currentBinaryEpoch()
  }

  /** 获取当前账号对应的可用 `AgentLink`（按需冷启动，同账号并发调用汇聚到同一次启动）。 */
  async getLink(handlers: AgentLinkHandlers, signal?: AbortSignal): Promise<AgentLink> {
    if (this.#disposed) throw agyLlmError('Antigravity ACP 插件已卸载', AGY_LINK_ERROR.LINK_CLOSED)
    signal?.throwIfAborted()

    const account = this.#options.resolveAccount()
    const proxyKey = this.#currentProxyKey()
    const binaryEpoch = this.#currentBinaryEpoch()

    // 1. 当前链路与账号、代理均一致且存活：直接复用并补齐调用方回调。
    if (
      this.#current
      && !this.#current.link.closed
      && this.#current.accountId === account.id
      && this.#current.accountRevision === account.revision
      && this.#current.proxyKey === proxyKey
      && this.#current.binaryEpoch === binaryEpoch
    ) {
      this.#current.link.setHandlers(handlers)
      return this.#current.link
    }

    // 2. 已有同一 `(accountId, revision, proxyKey)` 的在途启动：共享等待，单方取消不误伤他人。
    const existingInflight = this.#findInflight(account.id, account.revision, proxyKey, binaryEpoch)
    if (existingInflight) {
      const managed = await this.#awaitInflight(existingInflight, signal)
      managed.link.setHandlers(handlers)
      return managed.link
    }

    // 3. 若已有旧链路（已断连、属于旧账号或代理已变更）：先移入 retired（空闲立即回收，在途则等排空）。
    if (this.#current) {
      this.#retireCurrent()
    }

    // 4. 同步登记新的 `#inflights` 条目（在任何 await 之前完成，杜绝并发双 spawn 与切账号脱离管控）。
    const abort = new AbortController()
    const inflight: InflightLaunch = {
      accountId: account.id,
      accountRevision: account.revision,
      proxyKey,
      binaryEpoch,
      abort,
      waiters: 0,
      promise: Promise.resolve(undefined as unknown as ManagedRuntime),
    }
    const promise = this.#launch(handlers, account, proxyKey, binaryEpoch, abort.signal).then(
      (managed) => {
        if (this.#disposed) {
          void this.#recycleManaged(managed).catch(() => undefined)
          throw agyLlmError('Antigravity ACP 插件已卸载', AGY_LINK_ERROR.LINK_CLOSED)
        }
        const latest = this.#options.resolveAccount()
        const latestProxyKey = this.#currentProxyKey()
        if (latest.id === managed.accountId && latest.revision === managed.accountRevision
          && latestProxyKey === managed.proxyKey && managed.binaryEpoch === this.#currentBinaryEpoch()) {
          if (this.#current && this.#current !== managed) this.#retireCurrent()
          this.#current = managed
          if (managed.extendedContext) this.#options.onContextPolicyChanged?.()
        } else {
          // 启动期间账号或代理又切换了：先登记为 retired，让本次调用方用完后自然排空回收。
          this.#retired.set(managed.link, managed)
          if (inflight.waiters === 0) void this.drainRetired()
        }
        return managed
      },
    )
    ;(inflight as { promise: Promise<ManagedRuntime> }).promise = promise
    this.#inflights.add(inflight)
    // 避免所有等待者提前取消后底层 promise 变成 unhandledRejection，并在结算后从集合移除。
    promise.finally(() => {
      this.#inflights.delete(inflight)
    }).catch(() => undefined)

    const managed = await this.#awaitInflight(inflight, signal)
    return managed.link
  }

  /** 账号变更或重新登录后调用：立即将旧账号链路转入排空队列，空闲即回收。 */
  async retireIfAccountChanged(): Promise<void> {
    if (!this.#current) return
    const account = this.#options.resolveAccount()
    if (this.#current.accountId !== account.id || this.#current.accountRevision !== account.revision) {
      this.#retireCurrent()
      await this.drainRetired()
    }
  }

  /** 热修改 `proxyUrl` 后调用：将携带旧代理环境变量的共享进程优雅排空，新回合按新代理冷启动。 */
  async retireIfProxyChanged(): Promise<void> {
    if (!this.#current) return
    const proxyKey = this.#currentProxyKey()
    if (this.#current.proxyKey !== proxyKey) {
      this.#retireCurrent()
      await this.drainRetired()
    }
  }

  /** Re-evaluate selections even with no running process, so an older pending handshake cannot win. */
  async retireIfBinaryChanged(): Promise<void> {
    const epoch = this.#currentBinaryEpoch()
    if (this.#current && this.#current.binaryEpoch !== epoch) {
      this.#retireCurrent()
      await this.drainRetired()
    }
  }

  /**
   * 优雅退位指定链路（如检测到常驻 ACP 进程模型目录残缺时）：
   * - 仅当 `link` 仍是当前活跃链路时将其移入 `#retired`，不中断同一进程上其它在途并发对话；
   * - 对同一污染链路的并发调用天然幂等，后续 `getLink()` 共享单飞冷启新进程；
   * - 空闲时立即经 `drainRetired()` 回收，繁忙时待其它回合结束由 `onLinkIdle` 回收。
   */
  async retireLink(link: AgentLink): Promise<boolean> {
    if (this.#current?.link !== link) return false
    this.#retireCurrent()
    await this.drainRetired()
    return true
  }

  /** 排空已退位且不再繁忙的旧账号链路（在回合结束或切账号时触发）。 */
  async drainRetired(): Promise<void> {
    const targets: ManagedRuntime[] = []
    for (const [link, managed] of this.#retired) {
      if (link.closed || !this.#options.isLinkBusy?.(link)) {
        this.#retired.delete(link)
        targets.push(managed)
      }
    }
    if (targets.length === 0) return
    await Promise.allSettled(targets.map((managed) => this.#recycleManaged(managed)))
  }

  /** 回收指定链路及其受管进程；旧链接调用不能误伤后来者。 */
  async recycle(link: AgentLink): Promise<void> {
    let managed: ManagedRuntime | undefined
    if (this.#current?.link === link) {
      managed = this.#current
      this.#current = undefined
      if (managed.extendedContext) this.#options.onContextPolicyChanged?.()
    } else if (this.#retired.has(link)) {
      managed = this.#retired.get(link)
      this.#retired.delete(link)
    }
    if (managed) {
      await this.#recycleManaged(managed)
    } else {
      await link.close().catch(() => undefined)
    }
  }

  /** 插件卸载清理闭环：先切断链路/进程，再等待全部在途启动收尾，最后释放全部临时目录。 */
  async dispose(): Promise<void> {
    this.#disposed = true
    const inflights = [...this.#inflights]
    this.#inflights.clear()
    for (const inflight of inflights) {
      inflight.abort.abort(new Error('插件已卸载'))
    }

    const toRecycle: ManagedRuntime[] = []
    if (this.#current) {
      toRecycle.push(this.#current)
      this.#current = undefined
    }
    for (const managed of this.#retired.values()) toRecycle.push(managed)
    this.#retired.clear()

    await Promise.allSettled([
      ...toRecycle.map((managed) => this.#recycleManaged(managed)),
      ...inflights.map((inflight) => inflight.promise.then((managed) => this.#recycleManaged(managed), () => undefined)),
    ])
  }

  /* ── 内部方法 ────────────────────────────────────────────────────── */

  #findInflight(accountId: string, accountRevision: number, proxyKey: string, binaryEpoch: number): InflightLaunch | undefined {
    for (const entry of this.#inflights) {
      if (entry.accountId === accountId && entry.accountRevision === accountRevision && entry.proxyKey === proxyKey
        && entry.binaryEpoch === binaryEpoch) {
        return entry
      }
    }
    return undefined
  }

  #retireCurrent(): void {
    const prev = this.#current
    if (!prev) return
    this.#current = undefined
    this.#retired.set(prev.link, prev)
    if (prev.extendedContext) this.#options.onContextPolicyChanged?.()
    if (prev.link.closed || !this.#options.isLinkBusy?.(prev.link)) {
      void this.drainRetired()
    }
  }

  async #awaitInflight(inflight: InflightLaunch, signal?: AbortSignal): Promise<ManagedRuntime> {
    signal?.throwIfAborted()
    inflight.waiters += 1
    try {
      return await withAbort(inflight.promise, signal, '等待共享 Antigravity ACP 进程启动时被取消')
    } finally {
      inflight.waiters -= 1
      // 仅当所有等待者都取消（或插件卸载）时才中止底层启动，绝不因单方取消误杀同行者。
      if (inflight.waiters === 0 && signal?.aborted) {
        inflight.abort.abort(signal.reason ?? new Error('所有等待方已取消'))
      }
    }
  }

  async #recycleManaged(managed: ManagedRuntime): Promise<void> {
    managed.handle.terminate()
    await managed.link.close().catch(() => undefined)
    const exited = await managed.handle.waitForExit(AbortSignal.timeout(10_000)).catch(() => false)
    if (!exited) {
      throw agyLlmError('Antigravity ACP 受管进程未能在回收期限内退出', AGY_LINK_ERROR.LINK_CLOSED)
    }
    await releaseRuntimeDirectory(managed.directory).catch(() => undefined)
  }

  async #launch(
    handlers: AgentLinkHandlers,
    account: ResolvedAccount,
    proxyKey: string,
    binaryEpoch: number,
    launchSignal: AbortSignal,
  ): Promise<ManagedRuntime> {
    const config = this.#options.readConfig()

    let directory: RuntimeDirectory | undefined
    let handle: SubprocessHandle | undefined
    let link: AgentLink | undefined

    try {
      const proxy = this.#resolveProxyOrThrow(config)
      const binary = await ensureAgentBinary({
        cliPath: config.agyCliPath,
      })

      const lowIntegrity = this.#options.checkLowIntegrity
        ? await this.#options.checkLowIntegrity(binary.executablePath)
        : await isLowIntegrityTarget(binary.executablePath, (target) => this.#runIcacls(target))
      if (lowIntegrity) {
        throw agyLlmError(describeLowIntegrity(binary.executablePath), AGY_BINARY_ERROR.LOW_INTEGRITY)
      }

      if (account.dir && !hasVerifiedIsolatedSignIn(account.dir)) {
        throw agyLlmError(
          `隔离账号「${account.alias}」尚未完成有效登录或隔离校验未通过，请先在设置页重新登录`,
          AGY_LINK_ERROR.LAUNCH_FAILED,
        )
      }

      launchSignal.throwIfAborted()
      const otel = await this.#options.resolveOtelConfig?.().catch(() => undefined)
      launchSignal.throwIfAborted()
      directory = await createRuntimeDirectory()

      // 隔离 CLI 设置目录（`--cli_dir_name dsh-bridge`）：屏蔽 `agy 1.5.30+` 用户 settings.json
      // 中的 `permissions` / `toolPermission` 权限旁路；写入失败即 fail-closed 阻断启动。
      const isolationArgs = isolationArgsForAccount(account.dir)
      let isolatedCliDir: { readonly dirName: string } | undefined
      if (!this.#options.disableIsolatedCliSettings) {
        try {
          const overrides = readCliDirOverrides([...(config.extraArgs ?? []), ...isolationArgs])
          const isolated = await ensureIsolatedCliSettings({
            accountHome: account.home,
            ...(overrides.geminiDir ? { geminiDir: overrides.geminiDir } : {}),
            ...(overrides.appDataDir ? { appDataDir: overrides.appDataDir } : {}),
            ...(overrides.cliDirName ? { cliDirName: overrides.cliDirName } : {}),
          })
          isolatedCliDir = { dirName: isolated.cliDirName }
          if (isolated.strippedKeys.length > 0) {
            this.#options.log?.info(
              `antigravity-acp: 已隔离 CLI 设置并剔除权限字段 ${isolated.strippedKeys.join('/')}（账号=${account.id}）`,
            )
          }
        } catch (error) {
          const detail = redactSensitiveText(error instanceof Error ? error.message : String(error))
          throw agyLlmError(
            `隔离 CLI 设置失败（无法写入插件托管设置目录，已阻断启动以避免用户 permissions 规则绕过桥工具权限闸门）：${detail}`,
            AGY_LINK_ERROR.LAUNCH_FAILED,
          )
        }
      }
      launchSignal.throwIfAborted()

      const extraArgs = [
        ...resolveAgentArgs(config.extraArgs, isolatedCliDir ? { isolatedCliDir } : undefined),
        ...isolationArgs,
      ]
      const explicitlySelected = binary.source === 'config' || Boolean(process.env.AGY_CLI_BIN?.trim())
      const autoCompactOverride = process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE ?? (explicitlySelected ? undefined : '100%')
      handle = launchAcpAgent(this.#options.subprocess, {
        executable: binary.executablePath,
        extraArgs,
        tmpDir: directory.tmpDir,
        proxy,
        ...(autoCompactOverride !== undefined ? { autoCompactOverride } : {}),
        ...(otel ? { otel } : {}),
        ...(account.dir ? { homeDir: account.dir, forceFileTokenStorage: true } : {}),
      })
      const onLaunchAbort = (): void => {
        handle?.terminate()
        void link?.close().catch(() => undefined)
      }
      launchSignal.addEventListener('abort', onLaunchAbort, { once: true })
      if (launchSignal.aborted) {
        launchSignal.removeEventListener('abort', onLaunchAbort)
        onLaunchAbort()
        throw agyLlmError('等待共享 Antigravity ACP 进程启动时被取消', 'ABORTED')
      }

      link = new AgentLink({
        stream: agentStreamFromSubprocess(handle),
        clientInfo: AGY_CLIENT_INFO,
        requestTimeoutMs: config.requestTimeoutMs ?? 30_000,
        handshakeTimeoutMs: config.handshakeTimeoutMs ?? 120_000,
        handlers,
      })
      link.start()

      try {
        await link.initialize({ clientCapabilities: AGY_CLIENT_CAPABILITIES })
      } finally {
        launchSignal.removeEventListener('abort', onLaunchAbort)
      }

      if (launchSignal.aborted) {
        throw agyLlmError('等待共享 Antigravity ACP 进程启动时被取消', 'ABORTED')
      }
      if (this.#disposed) throw agyLlmError('Antigravity ACP 插件已卸载', AGY_LINK_ERROR.LINK_CLOSED)

      this.#options.log?.info(`antigravity-acp: 共享 ACP 进程就绪（账号=${account.id}，来源=${binary.source}）`)
      return {
        link,
        handle,
        directory,
        accountId: account.id,
        accountRevision: account.revision,
        proxyKey,
        binaryEpoch,
        extendedContext: autoCompactOverride === '100%' && hasExtendedContextContract(link.initializeResponse?.agentInfo),
      }
    } catch (error) {
      handle?.terminate()
      await link?.close().catch(() => undefined)
      if (directory) {
        if (!handle || await handle.waitForExit(AbortSignal.timeout(5_000)).catch(() => false)) {
          await releaseRuntimeDirectory(directory).catch(() => undefined)
        }
      }
      if (error instanceof LlmError) throw error
      if (launchSignal.aborted) {
        throw agyLlmError('等待共享 Antigravity ACP 进程启动时被取消', 'ABORTED')
      }
      const stderr = handle?.collected.stderr?.readFrom(0).text ?? ''
      const detail = redactSensitiveText(error instanceof Error ? error.message : String(error))
      const tail = stderr.trim() ? `（stderr: ${redactSensitiveText(stderr.trim()).slice(-240)}）` : ''
      throw agyLlmError(`启动 Antigravity ACP 失败：${detail}${tail}`, AGY_LINK_ERROR.LAUNCH_FAILED)
    }
  }

  #currentProxyKey(): string {
    return (this.#options.readConfig().proxyUrl ?? '').trim()
  }

  #currentBinaryEpoch(): number {
    const configuredPath = this.#options.readConfig().agyCliPath?.trim()
    const mode = [configuredPath || process.env.AGY_CLI_BIN, configuredPath ? undefined : process.env.PATH,
      process.env.AGY_CLI_AUTO_COMPACT_OVERRIDE]
    const key = JSON.stringify(mode)
    if (key !== this.#binaryKey) {
      this.#binaryKey = key
      this.#binaryEpoch += 1
    }
    return this.#binaryEpoch
  }

  #resolveProxyOrThrow(config: AntigravityHostConfig) {
    try {
      return resolveProxy(config.proxyUrl ? { url: config.proxyUrl } : undefined)
    } catch (error) {
      if (error instanceof ProxyConfigError) throw agyLlmError(error.message, 'AGY_PROXY_INVALID')
      throw error
    }
  }

  async #runIcacls(target: string): Promise<string | undefined> {
    try {
      const handle = this.#options.subprocess.spawn({
        argv: ['icacls', target],
        cwd: resolveSafeRuntimeCwd(),
        stdio: { stdin: 'ignore', stdout: { maxBytes: 32 * 1024 }, stderr: { maxBytes: 8 * 1024 } },
        graceMs: 3_000,
        signal: AbortSignal.timeout(5_000),
      })
      const outcome = await handle.done
      if (outcome.exitCode !== 0) return undefined
      return handle.collected.stdout?.readFrom(0).text
    } catch {
      return undefined
    }
  }
}

function resolveSafeRuntimeCwd(): string {
  try {
    const current = process.cwd()
    if (current && current !== '/' && existsSync(current)) return current
  } catch {
    // 工作目录已删除时回退至 homedir()
  }
  return homedir()
}
