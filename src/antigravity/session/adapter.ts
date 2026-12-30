/**
 * 方案 A 薄外观 LlmAdapter（替代原 2,273 行 `antigravity-adapter.ts` + `conversation-workers.ts`）。
 *
 * 核心特征：
 * - 单一共享 ACP 进程（按账号由 `AcpRuntimeManager` 管理）+ 单一全局多作用域 `McpToolBridge`；
 * - 同一 DSH 对话串行排队，不同对话真正并发执行、各自隔离 `PromptTurn` / `ContinuationState` / `BridgeScope`；
 * - 取消宽限等待（`#pendingCancels`）：用户取消后立即续聊时，等待上轮 agent 确认 `cancelled` 再复用，
 *   彻底避免撞上 `wait for it to finish` 误报报废；
 * - 账号切换隔离：与 `SessionCoordinator` / `AcpRuntimeManager` 协作，在途回合不中断、空闲后自动排空旧链路、
 *   切账号后老对话平滑 `reset-fresh`（历史保留）；
 * - 所有入站 `session/update` 与 `session/request_permission` 按 `sessionId` 精准路由到对应回合；
 * - 空闲超时后回收进程，后续对话通过 `SessionCoordinator` 自动 `session/resume` 接回。
 */
import { randomUUID } from 'node:crypto'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import {
  EMPTY_RESPONSE_CODE,
  IMAGE_OFFLOAD_REQUIRED_CODE,
  LlmAdapter,
  LlmError,
  offloadedImageText,
  resolveRetryPolicy,
} from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock,
  GenerateOptions,
  ImageAttachmentAccess,
  ImageBlock,
  LlmImageRequestPricing,
  LlmModelInfo,
  LlmProviderInfo,
  LlmResolvedModelInfo,
  PreparedAdapterCall,
  RequestMessage,
  ResolvedRetryPolicy,
  StreamChunk,
} from '@deepseek-ai/dsh-llm'
import type { ImageAttachmentRef, ImageRequestTarget } from '@deepseek-ai/dsh-attachment'
import type {} from '@deepseek-ai/dsh-llm/types'

declare module '@deepseek-ai/dsh-llm/types' {
  interface LlmRequestPurposeMap {
    'session-title': true
    compaction: true
    'quick-test': true
  }
}
import type { AnyRequest, McpServer as AcpMcpServer, RequestPermissionRequest, SessionConfigOption, SessionNotification } from '@agentclientprotocol/sdk'
import { AGY_LINK_ERROR, AgentLinkError, isResourceNotFoundError } from '../protocol/agent-link.js'
import type { AgentLink, AgentLinkHandlers } from '../protocol/agent-link.js'
import { BRIDGE_MCP_SERVER_NAME, McpToolBridge } from '../bridge/mcp-bridge.js'
import type { BridgeToolResult, OtelBridgeConfig, OtelUsageSample } from '../bridge/mcp-bridge.js'
import { PROVIDER_ID } from '../shared/rpc-contract.js'
import { AGY_ABORTED_CODE, agyLlmError, throwIfAborted, withAbort } from '../runtime/abort.js'
import type { CatalogStore } from './catalog-store.js'
import { AGY_ROUTING_ERROR, applySessionSelection, enforceDefaultAgentMode, findModelSelector, selectionNeedsUpdate } from './model-router.js'
import { SessionCoordinator } from './session-coordinator.js'
import type { EvaluatedRecord, LiveSession, TurnDeliveryOutcome } from './session-coordinator.js'
import {
  ContinuationState,
  incrementalMessages,
  messageSourceKind,
  reusableSessionKey,
  rotateContinuation,
  routeBaseFingerprint,
  routeFingerprint,
  routeSystemFingerprint,
  systemMessagesDigest,
} from './session-reuse.js'
import type { SessionStore } from './session-store.js'
import {
  buildDeltaPrompt,
  buildFullPrompt,
  buildMidTurnHostContent,
  buildToolResultContent,
  hasPriorConversation,
  hasPriorProviderConversation,
  lastAssistantFromOtherProvider,
} from './transcript.js'
import type { ImageReader } from './transcript.js'
import { AGY_TURN_ERROR, isModelNotFoundErrorText, PromptTurn } from './turn-runner.js'
import type { PromptContent } from './turn-runner.js'
import { SessionUsageMemory } from './usage-accounting.js'

export const AGY_PROVIDER_ID = PROVIDER_ID

export const AGY_ADAPTER_ERROR = {
  SESSION_UNRECOVERABLE: 'AGY_SESSION_UNRECOVERABLE',
} as const

export interface AdapterLog {
  info(message: string): void
  warn(message: string, error?: unknown): void
}

export interface AdapterAccountRef {
  id: string
  revision?: number
  home?: string
  dir?: string
}

export interface AntigravityAdapterOptions {
  catalog: CatalogStore
  getLink: (handlers: AgentLinkHandlers, signal?: AbortSignal) => Promise<AgentLink>
  recycleLink: (link: AgentLink) => Promise<void>
  /** 优雅退位指定污染链路（不中断同进程其它在途并发对话），下一次 `getLink` 冷启新进程。 */
  retireLink?: (link: AgentLink) => Promise<boolean | void>
  /** 同一 `(account, model)` 触发进程退位自愈的最小冷却间隔（毫秒，默认 60s，防真下线模型死循环重启）。 */
  modelRecoveryCooldownMs?: number
  resolveAccount?: () => AdapterAccountRef
  /** 查询指定 DSH 会话是否为分叉/种子会话（`session.header.isSeeded === true`），用于首轮允许平滑 `reset-fresh`。 */
  isSeededSession?: (dshSessionId: string) => boolean
  /** 查询分叉/种子会话的父会话 ID（`session.header.parentSession`），用于首轮尝试标准 ACP `session/fork` 免冷重放。 */
  resolveParentSessionId?: (dshSessionId: string) => string | undefined
  /** 按 DSH 会话动态解析权威工作区目录（`workingDirectory.get(session)` / `session.header.cwd`，Issue #29）。 */
  resolveSessionCwd?: (dshSessionId?: string) => string | undefined
  /** 一次性辅助会话（`purpose !== undefined`）关闭后的磁盘清理回调（异步执行 `agy conversations clean --yes <id>`）。 */
  onEphemeralSessionClosed?: (sessionId: string, account?: AdapterAccountRef) => void
  /** 从 `session/new` 响应的 `_meta.antigravity.tier.name` 观察到当前账号订阅套餐名时的回调。 */
  onTierObserved?: (tierName: string, account?: AdapterAccountRef) => void
  onLinkIdle?: (link: AgentLink) => void
  sessionStore?: SessionStore
  cwd?: string
  readSettings: () => {
    resumeSessions?: boolean
    cancelGraceMs?: number
    idleRecycleMs?: number
    promptTimeoutMs?: number
    bridgeParkSettleMs?: number
  }
  readImage?: ImageReader
  resolveImageAccess?: (ref: ImageAttachmentRef) => ImageAttachmentAccess | undefined
  canReadImages?: () => boolean
  log?: AdapterLog
}

interface ActiveConversation {
  turn: PromptTurn
  link: AgentLink
  continuation: ContinuationState
  routeModel: string
  unsubBridge: () => void
}

interface PendingCancel {
  readonly turn: PromptTurn
  readonly link: AgentLink
  readonly sessionId: string
  readonly promise: Promise<void>
  readonly timer: ReturnType<typeof setTimeout> | undefined
}

interface InflightDiscovery {
  readonly accountKey: string
  readonly abort: AbortController
  readonly promise: Promise<readonly LlmModelInfo[]>
  waiters: number
}

export class AntigravityAcpAdapter extends LlmAdapter {
  readonly #bridge: McpToolBridge
  readonly #catalog: CatalogStore
  readonly #coordinator: SessionCoordinator
  readonly #options: AntigravityAdapterOptions
  readonly #cwd: string
  readonly #handlers: AgentLinkHandlers
  /** 按 ACP sessionId 索引当前活跃回合（支持多对话并发路由）。 */
  readonly #turnsBySession = new Map<string, ActiveConversation>()
  /** 按 DSH 对话 key 索引当前活跃回合（供工具续轮查找）。 */
  readonly #turnsByKey = new Map<string, ActiveConversation>()
  /** 按对话 key 串行化同一对话的请求，不同对话完全并发。 */
  readonly #locks = new Map<string, Promise<void>>()
  /** 按 ACP sessionId 跟踪等待取消确认的回合，阻止下一轮抢在 agent 确认前发新 prompt。 */
  readonly #pendingCancels = new Map<string, PendingCancel>()
  /** 按 ACP sessionId 跟踪 `releaseConversation` 等待取消落定与 `session/close` 完成的异步收尾。 */
  readonly #pendingReleases = new Map<string, Promise<void>>()
  /** 按链路统计正在运行的流数量，精确告知 AcpRuntimeManager 某条链路是否繁忙。 */
  readonly #streamsByLink = new Map<AgentLink, number>()
  /** 按 ACP sessionId 维护跨 Turn 上下文前缀水位与历史 OTel executionId（防晚到 span 串台）。 */
  readonly #usageMemory = new SessionUsageMemory()
  /** 按 `(account, model)` 记录最近一次触发进程退位自愈的污染链路与时间，防风暴且允许同污染链并发请求共享重试。 */
  readonly #recoveredBadLinkByKey = new Map<string, { readonly link: AgentLink; readonly at: number }>()
  /** 已被触发退位的污染链路集合，确保同链路并发兄弟请求可直接切到新进程重试而不误触冷却。 */
  readonly #retiredModelLinks = new WeakSet<AgentLink>()
  #discoverInflight: InflightDiscovery | undefined
  #currentLink: AgentLink | undefined
  #idleTimer: ReturnType<typeof setTimeout> | undefined
  #activeStreams = 0
  #disposed = false

  constructor(options: AntigravityAdapterOptions) {
    super()
    this.#options = options
    this.#catalog = options.catalog
    this.#cwd = options.cwd ?? resolveDefaultCwd()
    this.#bridge = new McpToolBridge({
      onToolsListed: (diag) => {
        if (diag.compacted || diag.routedTools > 0) {
          this.#options.log?.info(
            `antigravity-acp: MCP tools/list total=${diag.totalTools} exposed=${diag.exposedTools}`
            + ` routed=${diag.routedTools} bytes=${diag.rawBytes}→${diag.exposedBytes}B`
            + ` estAgy=${diag.estimatedAgyBytes}B (~${diag.estimatedAgyTokens} tok)`,
          )
        }
      },
      onError: (context, error) => {
        this.#options.log?.warn(`antigravity-acp: MCP 桥 ${context}`, error)
      },
    })
    this.#bridge.onOtelUsage((sample) => this.#handleOtelUsage(sample))
    this.#coordinator = new SessionCoordinator(this.#cwd, options.sessionStore)
    this.#handlers = {
      onSessionUpdate: (notification) => this.#dispatchUpdate(notification),
      onRequestPermission: (request) => this.#dispatchPermission(request),
      onUnexpectedAgentRequest: (_method, request) => this.#dispatchUnexpected(request),
    }
  }

  get busy(): boolean {
    return (
      this.#activeStreams > 0
      || this.#turnsBySession.size > 0
      || this.#pendingCancels.size > 0
      || this.#pendingReleases.size > 0
    )
  }

  /** 确保本地 loopback 桥已监听并返回 OTel `/v1/traces` 接收配置（供启动 `agy acp` 注入环境变量）。 */
  async ensureOtelConfig(): Promise<OtelBridgeConfig | undefined> {
    if (this.#disposed) return undefined
    if (!this.#bridge.listening) await this.#bridge.start()
    return this.#bridge.otelConfig
  }

  /** 指定 `AgentLink` 上是否仍有活跃流、挂起工具续轮或未确认取消。 */
  isLinkBusy(link: AgentLink): boolean {
    if ((this.#streamsByLink.get(link) ?? 0) > 0) return true
    for (const active of this.#turnsBySession.values()) {
      if (active.link === link) return true
    }
    for (const pending of this.#pendingCancels.values()) {
      if (pending.link === link) return true
    }
    return false
  }

  override providerInfo(provider: string): LlmProviderInfo {
    return { id: provider, name: 'Antigravity (ACP)' }
  }

  override providerRetryPolicy(_provider: string): ResolvedRetryPolicy {
    return AGY_RETRY_POLICY
  }

  override imageRequestTarget(_provider: string, _model: string, image: ImageAttachmentRef): ImageRequestTarget {
    const maxDim = Math.max(1, image.width, image.height)
    const scale = Math.min(1, AGY_IMAGE_MAX_DIMENSION / maxDim)
    return {
      width: Math.max(1, Math.round(image.width * scale)),
      height: Math.max(1, Math.round(image.height * scale)),
      maxImageBytes: AGY_MAX_SINGLE_IMAGE_BYTES,
      imageTargetBytes: AGY_TARGET_SINGLE_IMAGE_BYTES,
    }
  }

  override imageRequestPricing(provider: string, model: string): LlmImageRequestPricing {
    return {
      priceImages: (images: readonly ImageBlock[]) =>
        images.map((block) => {
          if (block.offloaded === true) {
            return {
              visualTokens: 0,
              text: offloadedImageText(block.attachment, this.#options.resolveImageAccess?.(block.attachment)),
            }
          }
          const target = this.imageRequestTarget(provider, model, block.attachment)
          return {
            visualTokens: estimateVisualTokensForModel(model, target.width, target.height),
            text: '',
          }
        }),
    }
  }

  override async listModels(provider: string): Promise<readonly LlmModelInfo[]> {
    return this.#catalog.listVisibleModels(provider)
  }

  override async resolveModel(provider: string, model: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    throwIfAborted(signal)
    return withAbort(this.#catalog.resolveModel(provider, model, signal), signal, '解析 Antigravity 模型元数据已取消')
  }

  override async prepareCall(provider: string, model: string, signal?: AbortSignal): Promise<PreparedAdapterCall> {
    if ((this.#options.canReadImages?.() ?? false) && this.#catalog.imageSupported === undefined) {
      const link = await this.#options.getLink(this.#handlers, signal)
      this.#observeLink(link)
      this.#notifyIdleIfUnused(link)
      this.#scheduleIdleTimer()
    }
    const resolved = await this.resolveModel(provider, model, signal)
    return {
      model: resolved,
      stream: (options: GenerateOptions) => this.stream(options),
    }
  }

  /** 热更新 `idleRecycleMs` 时重排空闲回收计时器。 */
  refreshIdleTimer(): void {
    this.#scheduleIdleTimer()
  }

  /** 显式拉取 ACP 模型目录（不发任何聊天 prompt）。 */
  async discoverModels(signal?: AbortSignal): Promise<readonly LlmModelInfo[]> {
    if (this.#disposed) throw agyLlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED')
    throwIfAborted(signal)
    const account = this.#options.resolveAccount?.()
    const epoch = this.#catalog.discoveryEpoch
    const accountKey = JSON.stringify([account?.id, account?.revision, epoch])
    let inflight = this.#discoverInflight?.accountKey === accountKey ? this.#discoverInflight : undefined
    if (!inflight) {
      const abort = new AbortController()
      let entry!: InflightDiscovery
      const promise = this.#runDiscoverModels(account, epoch, abort.signal).finally(() => {
        if (this.#discoverInflight === entry) this.#discoverInflight = undefined
      })
      // 防止所有调用方提前取消后底层 promise 产生 unhandledRejection。
      void promise.catch(() => undefined)
      entry = { accountKey, abort, promise, waiters: 0 }
      this.#discoverInflight = entry
      inflight = entry
    }
    inflight.waiters += 1
    try {
      return await withAbort(inflight.promise, signal, '拉取 ACP 模型目录已取消')
    } finally {
      inflight.waiters -= 1
      if (inflight.waiters === 0 && signal?.aborted) {
        inflight.abort.abort(signal.reason ?? new Error('所有等待方已取消'))
      }
    }
  }

  async #runDiscoverModels(
    account: AdapterAccountRef | undefined,
    epoch: number,
    signal: AbortSignal,
  ): Promise<readonly LlmModelInfo[]> {
    if (this.#disposed) throw agyLlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED')
    this.#clearIdleTimer()
    const link = await this.#options.getLink(this.#handlers, signal)
    this.#retainLinkStream(link)
    try {
      const assertCurrentDiscovery = () => {
        throwIfAborted(signal)
        if (this.#disposed) throw agyLlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED')
        const latest = this.#options.resolveAccount?.()
        if (epoch !== this.#catalog.discoveryEpoch || latest?.id !== account?.id || latest?.revision !== account?.revision) {
          throw agyLlmError('Antigravity ACP 模型探测期间账号或 CLI 已变更', AGY_ABORTED_CODE)
        }
      }
      assertCurrentDiscovery()
      this.#observeLink(link)
      const session = await link.newSession({
        cwd: this.#resolveSessionCwd(),
        mcpServers: [],
        _meta: { disableBuiltInTools: true },
      }, { signal })
      try {
        assertCurrentDiscovery()
        this.#observeSessionTier(session._meta, account)
        // 探针会话只为读模型清单：它的 currentValue 是 agent 自己的默认档位，
        // 不是用户的思考强度选择，绝不能写进 defaultEffort。
        this.#catalog.observeConfigOptions(session.configOptions, { authoritative: false })
        this.#catalog.observeAvailableModels(session)
        return await this.#catalog.listVisibleModels(AGY_PROVIDER_ID)
      } finally {
        void this.#closeSessionQuietly(link, session.sessionId)
      }
    } finally {
      this.#releaseLinkStream(link)
      this.#scheduleIdleTimer()
    }
  }

  /**
   * 宿主卸载内存活会话（如 `session/disposed`：进程关闭/重启或 live → cold 切换）时调用。
   *
   * 默认仅清理内存句柄、MCP 作用域并关闭 ACP 进程侧活跃会话，保留磁盘持久化映射以便
   * 重新打开或重启后通过 `session/resume` 接回；仅当显式传入 `deletePersisted: true` 时才删磁盘映射。
   */
  releaseConversation(dshSessionId: string, options?: { deletePersisted?: boolean }): void {
    if (this.#disposed) return
    const key = `${dshSessionId}::chat`
    const deletePersisted = options?.deletePersisted === true
    const active = this.#turnsByKey.get(key)
    if (active && !active.turn.terminated && !active.turn.promptSettled) {
      active.turn.abort('DSH 会话已卸载，取消未完成回合')
      this.#cleanupActive(key, active)
    }
    const liveBeforeDrop = this.#coordinator.getLive(key)
    const pendingCancel = liveBeforeDrop ? this.#pendingCancels.get(liveBeforeDrop.sessionId) : undefined
    if (
      liveBeforeDrop
      && !deletePersisted
      && !pendingCancel
      && (liveBeforeDrop.cancelled || liveBeforeDrop.inFlight)
    ) {
      delete liveBeforeDrop.inFlight
      liveBeforeDrop.cancelled = true
      this.#coordinator.persist(liveBeforeDrop)
    }
    const live = this.#coordinator.drop(key, deletePersisted)
    this.#bridge.releaseScope(key)
    if (live) {
      if (pendingCancel) {
        const settledTemplate: LiveSession = {
          ...live,
          cancelled: true,
        }
        delete settledTemplate.inFlight
        const releaseDone = pendingCancel.promise
          .then(async () => {
            if (!this.#disposed && !deletePersisted && pendingCancel.turn.promptResponded) {
              await this.#coordinator.finalizeReleasedCancel(key, live.sessionId, settledTemplate)
            }
          })
          .finally(async () => {
            try {
              if (
                !this.#turnsBySession.has(live.sessionId)
                && !this.#coordinator.findBySessionId(live.sessionId)
              ) {
                await this.#closeSessionQuietly(live.link, live.sessionId)
              }
            } finally {
              if (this.#pendingReleases.get(live.sessionId) === releaseDone) {
                this.#pendingReleases.delete(live.sessionId)
              }
              this.#scheduleIdleTimer()
            }
          })
        this.#pendingReleases.set(live.sessionId, releaseDone)
      } else {
        void this.#closeSessionQuietly(live.link, live.sessionId)
      }
    }
    this.#scheduleIdleTimer()
  }

  /**
   * 当宿主代理回合在工具执行或审批等待阶段提前停止并进入 `idle` / `disposed` 时，
   * 清理仍挂起等待工具回喂的 `ActiveConversation`，释放 `busy` 状态与空闲进程回收计时器。
   */
  cancelParkedConversation(
    dshSessionId: string,
    reason = 'DSH 回合已空闲或中止，清理挂起的工具等待',
  ): boolean {
    if (this.#disposed) return false
    const key = `${dshSessionId}::chat`
    if (this.#locks.has(key)) return false
    const active = this.#turnsByKey.get(key)
    if (!active || active.turn.terminated || active.turn.promptSettled) return false
    active.turn.abort(reason)
    this.#cleanupActive(key, active)
    this.#scheduleIdleTimer()
    return true
  }

  override async *stream(options: GenerateOptions): AsyncIterable<StreamChunk> {
    const unsupported: string[] = []
    if (options.temperature !== undefined) unsupported.push('temperature')
    if (options.stop !== undefined) unsupported.push('stop')
    if (unsupported.length > 0) {
      this.#options.log?.warn(`antigravity-acp: 忽略不支持的请求项 ${unsupported.join('、')}（ACP v1 无对应通道）`)
    }
    if (options.signal?.aborted) {
      yield {
        type: 'finish',
        reason: { kind: 'aborted', failure: { code: AGY_TURN_ERROR.ABORTED, message: 'Antigravity ACP 请求在发起前已取消' } },
      }
      return
    }

    const lockKey = reusableSessionKey(options) ?? `ephemeral:${randomUUID()}`
    const releaseLock = await this.#acquireConversationLock(lockKey, options.signal)
    this.#activeStreams += 1
    this.#clearIdleTimer()

    let handedOff = false
    try {
      for await (const chunk of this.#streamSerialized(lockKey, options)) {
        if (chunk.type === 'finish') handedOff = true
        yield chunk
      }
    } finally {
      if (!handedOff) {
        const active = this.#turnsByKey.get(lockKey)
        if (active && !active.turn.terminated && !active.turn.promptSettled) {
          active.turn.abort('消费者提前关闭流，取消未完成回合')
        }
      }
      this.#activeStreams -= 1
      this.#scheduleIdleTimer()
      releaseLock()
    }
  }

  async dispose(): Promise<void> {
    if (this.#disposed) return
    this.#disposed = true
    this.#clearIdleTimer()
    if (this.#discoverInflight) {
      this.#discoverInflight.abort.abort(new Error('adapter 已卸载'))
      this.#discoverInflight = undefined
    }
    for (const pending of this.#pendingCancels.values()) {
      if (pending.timer) clearTimeout(pending.timer)
    }
    this.#pendingCancels.clear()
    this.#pendingReleases.clear()
    for (const active of [...this.#turnsBySession.values()]) {
      active.turn.abort('adapter 已卸载')
      active.unsubBridge()
    }
    this.#turnsBySession.clear()
    this.#turnsByKey.clear()
    this.#streamsByLink.clear()
    this.#usageMemory.clear()
    this.#coordinator.clearMemory()
    await this.#bridge.close()
  }

  /* ── 核心回合编排 ────────────────────────────────────────────────── */

  async *#streamSerialized(lockKey: string, options: GenerateOptions): AsyncGenerator<StreamChunk> {
    if (this.#disposed) throw agyLlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED')

    // 1. 检查是否是正在等待工具回喂的续轮
    const existing = this.#turnsByKey.get(lockKey)
    if (existing) {
      if (!existing.turn.terminated && !existing.turn.promptSettled) {
        const tail = existing.continuation.extractTrailingToolBatch(options.messages).toolResults
        const acceptsContinuation = tail.length > 0 && existing.continuation.accepts(options, tail.length)
        if (acceptsContinuation && matchesParkedCalls(existing.turn, tail, this.#bridge)) {
          // 必须在 rotateContinuation 刷新 #knownIds 前提取步间新增的宿主消息，避免被静默吞掉（Issue #10）。
          const midTurnHostMessages = existing.continuation.collectMidTurnHostMessages(options, tail.length)
          rotateContinuation(existing, options)
          yield* this.#runContinuation(lockKey, existing, options, tail, midTurnHostMessages)
          return
        }
        if (acceptsContinuation && matchesCurrentStepParkedCalls(existing.turn, tail)) {
          // Issue #28：输入与当前步已交付工具调用一一匹配，只是上游 agy 在 180s MCP 超时后提前断开了 HTTP 通道
          // （模型未 end_turn 而在同 prompt 内继续推理或发出新工具进入 #deferred）。
          // 必须先 drop 内存 live（保留磁盘 inFlight: true 并授予同进程 reset-fresh 令牌）再 abort 旧回合：
          // 既避免 onTerminate 给 live 误标 cancelled=true 屏蔽迟到结果自愈，也跳过无意义的 cancelGraceMs 等待；
          // 旧回合后台 cancel settle 后由 onPromptSettled 自动静默关闭。
          const droppedCalls = existing.turn.parkedCalls
            .filter((call) => !this.#bridge.hasPending(call.callId))
            .map((call) => call.callId)
          this.#options.log?.info(
            `antigravity-acp: 已交付工具调用的 MCP 通道已提前断开 session=${existing.turn.sessionId}`
            + ` dropped=[${droppedCalls.join(',')}] deferred=${existing.turn.hasDeferredEvents}，将放弃分叉旧回合并 reset-fresh 续跑`,
          )
          const chatKey = reusableSessionKey(options)
          if (chatKey !== undefined) {
            this.#coordinator.drop(chatKey, false, { allowFreshRetry: true })
          }
          existing.turn.abort('MCP 工具等待已超时断连，放弃分叉旧回合')
        } else {
          // 不能续接：终止旧回合再开新轮
          existing.turn.abort('输入已偏离当前工具续轮，放弃旧回合')
        }
      }
      // 工具交付后 prompt 可能在宿主执行工具期间提前结束，旧 stream 的 finally 已先退出。
      // 新轮开始前移除该残留 turn 的 session 路由与桥监听，避免跨轮接收调用及 busy 泄漏。
      this.#cleanupActive(lockKey, existing)
    }

    // 2. 走新回合（可能复用内存会话 / 跨进程 resume / 新开会话）
    yield* this.#runNewRound(lockKey, options)
  }

  async *#runNewRound(lockKey: string, options: GenerateOptions): AsyncGenerator<StreamChunk> {
    const settings = this.#options.readSettings()
    const account = this.#options.resolveAccount?.()
    const sessionCwd = this.#resolveSessionCwd(options.sessionId)
    const chatKey = reusableSessionKey(options)
    const bridgeOwner = chatKey ?? lockKey
    const isAuxiliary = options.purpose !== undefined
    const tools = isAuxiliary ? [] : (options.tools ?? [])
    const priorHistory = options.purpose === undefined && hasPriorConversation(options.messages)
    const priorProviderHistory = options.purpose === undefined && hasPriorProviderConversation(options.messages, options.provider)
    const isSeededSession = options.purpose === undefined && options.sessionId !== undefined
      ? this.#options.isSeededSession?.(String(options.sessionId)) === true
      : false
    const parentSessionId = isSeededSession && options.sessionId !== undefined
      ? this.#options.resolveParentSessionId?.(String(options.sessionId))
      : undefined
    const parentKey = parentSessionId
      ? reusableSessionKey({ sessionId: parentSessionId as GenerateOptions['sessionId'], purpose: undefined })
      : undefined

    // 若该对话上一轮刚取消且 agent 尚未确认停止，先等宽限期收尾，
    // 绝不抢在确认前向同一 sessionId 发新 prompt（实测 agent 会直接拒成 wait for it to finish）。
    // 注意：若上一轮已因 180s MCP 超时由 #streamSerialized 主动 drop 内存 live 并准备 reset-fresh 开全新会话，
    // 新会话有全新 sessionId，无需为旧会话的后台 cancel 空等 cancelGraceMs。
    const waitPendingSessionSettle = async (targetKey: string, allowWhenLiveDropped: boolean): Promise<void> => {
      const hasLive = this.#coordinator.getLive(targetKey) !== undefined
      const targetSessionId = await this.#coordinator.peekSessionId(targetKey)
      if (!targetSessionId) return
      const pendingRelease = this.#pendingReleases.get(targetSessionId)
      if (pendingRelease) {
        await withAbort(pendingRelease, options.signal, 'Antigravity ACP 请求在等待上轮会话释放时被取消')
      }
      if (allowWhenLiveDropped || hasLive) {
        const pendingCancel = this.#pendingCancels.get(targetSessionId)
        if (pendingCancel) {
          await withAbort(pendingCancel.promise, options.signal, 'Antigravity ACP 请求在等待上轮取消确认时被取消')
        }
      }
    }
    if (chatKey !== undefined) await waitPendingSessionSettle(chatKey, false)
    if (parentKey !== undefined) await waitPendingSessionSettle(parentKey, true)

    let live: LiveSession | undefined
    let reused = false
    let configChanged = false
    let deltaStartIndex: number | undefined

    if (chatKey !== undefined) {
      const liveBeforeDecide = this.#coordinator.getLive(chatKey)
      const decision = await this.#coordinator.decide({
        key: chatKey,
        options,
        cwd: sessionCwd,
        hasPriorHistory: priorProviderHistory,
        isSeededSession,
        ...(parentKey ? { parentKey } : {}),
        lastAssistantForeign: options.purpose === undefined && lastAssistantFromOtherProvider(options.messages, options.provider),
        resumeEnabled: settings.resumeSessions !== false,
        hasValidBridgeScope: (k) => this.#bridge.hasScope(k),
        currentAccountId: account?.id,
        currentAccountRevision: account?.revision,
        log: this.#options.log,
      })
      if (decision.kind === 'unrecoverable') {
        throw agyLlmError(
          `无法接上原 ACP 会话（${decision.reason}）。请新开一个会话后再试。`,
          AGY_ADAPTER_ERROR.SESSION_UNRECOVERABLE,
        )
      }
      if (decision.kind === 'reuse') {
        live = decision.live
        reused = true
        deltaStartIndex = decision.deltaStartIndex
        const forceConfigSync = live.configDirty === true
        if (forceConfigSync || decision.needsConfigUpdate || selectionNeedsUpdate(live.configOptions, options.model, options.reasoningEffort)) {
          const liveRef = live
          try {
            const updated = await applySessionSelection({
              link: liveRef.link,
              sessionId: liveRef.sessionId,
              configOptions: liveRef.configOptions,
              model: options.model,
              effort: options.reasoningEffort,
              force: forceConfigSync,
              signal: options.signal,
              log: this.#options.log,
              onConfigOptions: (opts) => {
                liveRef.configOptions = opts
              },
            })
            if (updated) {
              configChanged = true
              liveRef.configOptions = updated
              // 单次会话的模型/档位切换只同步该模型的选项表，不改写全局默认档位。
              this.#catalog.observeConfigOptions(updated, { authoritative: false, modelId: options.model })
            }
            this.#clearModelRecoveryCooldown(options.model, account)
            this.#coordinator.updateLiveRoute(liveRef, options, updated ?? liveRef.configOptions)
            this.#options.log?.info(
              `antigravity-acp: ${forceConfigSync ? '强制校准' : '原位切换'}会话配置 session=${liveRef.sessionId} model=${options.model}`
              + ` effort=${options.reasoningEffort?.toString() ?? 'default'}（免重放复用）`,
            )
          } catch (error) {
            if (isResourceNotFoundError(error)) {
              this.#options.log?.warn(
                `antigravity-acp: 复用会话 session=${liveRef.sessionId} 在远端已不存在（-32002），已标记待重建并新建会话`,
              )
              this.#coordinator.markResetPending(chatKey, { live: liveRef, allowFreshRetry: true })
              await this.#coordinator.flushStore()
              this.#bridge.invalidateScope(bridgeOwner, '远端 ACP 会话已不存在（-32002）')
              live = undefined
              reused = false
              deltaStartIndex = undefined
            } else if (isModelNotFoundErrorText(error instanceof Error ? error.message : String(error))) {
              this.#coordinator.markLinkConfigDirty(liveRef.link)
              const entry = this.#coordinator.snapshotEntry(liveRef)
              if (
                entry
                && settings.resumeSessions !== false
                && await this.#tryRetireLinkForMissingModel(liveRef.link, options.model, account)
              ) {
                this.#options.log?.warn(
                  `antigravity-acp: 复用会话切换模型 ${options.model} 命中 Unknown model ID，已优雅退位旧进程并在新进程通过 session/resume 接续`,
                )
                this.#coordinator.persist(liveRef)
                this.#coordinator.drop(chatKey, false)
                this.#bridge.invalidateScope(bridgeOwner, '上游模型缺失，退位旧链路并恢复会话')
                live = await this.#resumeSession(chatKey, bridgeOwner, entry, options, settings, account, true, sessionCwd, 1, liveRef.link)
                configChanged = true
              } else {
                throw error
              }
            } else {
              throw error
            }
          }
        }
        if (live) {
          if (tools.length > 0) this.#bridge.activateRound(tools, bridgeOwner)
          else this.#bridge.resetPending('已切换 ACP 回合', bridgeOwner)
        }
      } else if (decision.kind === 'resume') {
        live = await this.#resumeSession(chatKey, bridgeOwner, decision.entry, options, settings, account, decision.needsConfigUpdate, sessionCwd)
        reused = true
        configChanged = decision.needsConfigUpdate
        deltaStartIndex = decision.deltaStartIndex
      } else if (decision.kind === 'fork') {
        live = await this.#forkSession(chatKey, bridgeOwner, decision.parentEntry, options, settings, account, decision.needsConfigUpdate, sessionCwd)
        reused = live !== undefined
        configChanged = decision.needsConfigUpdate
        if (reused) deltaStartIndex = decision.deltaStartIndex
        else if (priorHistory) {
          this.#options.log?.info('antigravity-acp: session/fork 不可用或未命中，将新建会话并重放当前历史')
        }
      } else {
        this.#bridge.invalidateScope(bridgeOwner, '重建 ACP 会话，作废旧工具作用域')
        if (liveBeforeDecide && !liveBeforeDecide.link.closed) {
          void this.#closeSessionQuietly(liveBeforeDecide.link, liveBeforeDecide.sessionId)
        }
        if (priorHistory) {
          this.#options.log?.info(`antigravity-acp: ${decision.reason}（将新建会话并重放当前历史）`)
        }
      }
    }

    let link: AgentLink
    let sessionId: string
    let systemViaMeta = false

    if (live) {
      link = live.link
      sessionId = live.sessionId
      systemViaMeta = live.systemViaMeta
    } else {
      let prepared: {
        link: AgentLink
        sessionId: string
        systemViaMeta: boolean
        configOptions?: readonly SessionConfigOption[]
      }
      try {
        prepared = await this.#openNewSession(bridgeOwner, options, settings, account, sessionCwd)
      } catch (error) {
        if (chatKey !== undefined) this.#coordinator.markAllowFreshRetry(chatKey)
        throw error
      }
      link = prepared.link
      sessionId = prepared.sessionId
      systemViaMeta = prepared.systemViaMeta
      if (chatKey !== undefined) {
        live = this.#coordinator.registerNew({
          key: chatKey,
          sessionId,
          link,
          cwd: sessionCwd,
          options,
          systemViaMeta,
          configOptions: prepared.configOptions,
          accountId: account?.id,
          accountRevision: account?.revision,
        })
      }
    }

    this.#retainLinkStream(link)
    const continuation = new ContinuationState(options)
    const turn = new PromptTurn(sessionId, {
      link,
      bridge: this.#bridge,
      bridgeOwner,
      promptTimeoutMs: purposeTimeoutMs(options.purpose, settings.promptTimeoutMs ?? 1_800_000),
      parkSettleMs: settings.bridgeParkSettleMs ?? 50,
      oneShot: options.purpose !== undefined,
      usage: {
        // 复用/恢复且未切换模型或思考档位时延续前缀缓存基线；切换模型/档位会令上游前缀缓存失效，当轮按冷启动估算。
        initialContextTokens: (reused && !configChanged)
          ? (this.#usageMemory.getContextTokens(sessionId) || live?.lastContextTokens || 0)
          : 0,
        isPriorExecution: (executionId) => this.#usageMemory.hasSeenExecution(sessionId, executionId),
        onContextObserved: (tokens) => {
          this.#usageMemory.recordContextTokens(sessionId, tokens)
          if (live) live.lastContextTokens = tokens
        },
        onExecutionBound: (executionId) => this.#usageMemory.markExecutionSeen(sessionId, executionId),
      },
      // 回合中收到的 `config_option_update` 反映的是当前会话所选档位（可能被用户覆写或由后台任务触发），
      // 仅用于同步该会话内存快照与模型选项表，绝不覆盖其它对话共享的全局默认思考档位。
      onConfigOptions: (opts) => {
        if (live) live.configOptions = opts
        this.#catalog.observeConfigOptions(opts, { authoritative: false, modelId: options.model })
      },
      onUsageUpdate: (size) => {
        if (typeof size === 'number' && size > 0) this.#catalog.noteContextWindow(options.model, size)
      },
      onPromptSettled: (settledTurn, response, error) => {
        this.#resolvePendingCancel(settledTurn)
        const own = this.#coordinator.findBySessionId(settledTurn.sessionId)
        if (own) delete own.inFlight
        if (response) {
          if (settledTurn.roundEnded && !settledTurn.terminated) {
            // 工具调用已交付宿主、回合正处于停泊等待态时，上游 `session/prompt` 提前结束（如 180s MCP 超时）：
            // 立即清理残留 parked turn 与挂起 MCP 调用（保留磁盘 `inFlight: true` 供崩溃自愈；
            // 内存 `own` 留待下一轮 `hasMatchingLateToolResults` 严格校验 `outputHash` 与 `toolCallId` 后走 `reset-fresh`）。
            const parkedActive = this.#turnsBySession.get(settledTurn.sessionId)
            if (parkedActive) this.#cleanupActive(lockKey, parkedActive)
            this.#bridge.resetPending('工具等待期间上游 ACP 回合已提前结束，将新建会话续跑', bridgeOwner)
          } else if (own === undefined && settledTurn.terminated && chatKey !== undefined) {
            void this.#closeSessionQuietly(link, settledTurn.sessionId)
          } else if (own?.cancelled) {
            this.#coordinator.persist(own)
          }
        } else {
          if (own) {
            if (isResourceNotFoundError(error)) {
              this.#coordinator.markResetPending(own.key, { live: own, allowFreshRetry: true })
              void this.#coordinator.flushStore()
            } else {
              this.#coordinator.drop(own.key, false, { allowFreshRetry: true })
            }
          } else if (chatKey !== undefined && isResourceNotFoundError(error)) {
            void this.#coordinator.finalizeReleasedCancel(chatKey, settledTurn.sessionId, {} as LiveSession, {
              deleteIfMissingOnPeer: true,
            })
          }
          if (settledTurn.terminated) {
            if (!link.closed && this.#hasSiblingSessionOnLink(link, settledTurn.sessionId)) {
              void this.#closeSessionQuietly(link, settledTurn.sessionId)
            } else if (link.closed || !this.isLinkBusy(link)) {
              void this.#recycleLinkQuietly(link)
            }
          }
        }
        this.#notifyIdleIfUnused(link)
        this.#scheduleIdleTimer()
      },
      onTerminate: (reason, info) => {
        if (isModelNotFoundErrorText(reason)) {
          const marked = this.#coordinator.markLinkConfigDirty(link)
          if (marked > 0) {
            this.#options.log?.warn(`antigravity-acp: 检测到上游模型缺失错误，已标记同链路 ${marked} 个会话下次复用前强制校准模型`)
          }
          void this.#tryRetireLinkForMissingModel(link, options.model, account).catch(() => undefined)
        }
        const active = this.#turnsBySession.get(sessionId)
        const cancelled = info?.aborted === true && turn.promptStarted
        if (cancelled) {
          this.#coordinator.markCancelled(sessionId, turn.promptSettled)
          this.#bridge.resetPending(reason, bridgeOwner)
          if (active) this.#cleanupActive(lockKey, active)
          if (!turn.promptSettled) {
            this.#trackPendingCancel(chatKey, sessionId, link, turn, Math.max(0, settings.cancelGraceMs ?? 30_000))
          }
          return
        }
        if (info?.clean === true) {
          this.#bridge.resetPending(reason, bridgeOwner)
          if (active) this.#cleanupActive(lockKey, active)
          return
        }
        this.#bridge.invalidateScope(bridgeOwner, reason)
        if (chatKey !== undefined) {
          if (info?.resourceNotFound === true) {
            this.#coordinator.markResetPending(chatKey, { allowFreshRetry: true })
            void this.#coordinator.flushStore()
          } else {
            this.#coordinator.drop(chatKey, false, { allowFreshRetry: true })
          }
        }
        if (active) this.#cleanupActive(lockKey, active)
        // 方案 A 故障隔离：若共享链路仍存活且有其它并发对话运行中，只关闭故障会话，不误杀其它会话。
        if (!link.closed && this.#hasSiblingSessionOnLink(link, sessionId)) {
          void this.#closeSessionQuietly(link, sessionId)
        } else {
          void this.#recycleLinkQuietly(link)
        }
      },
      onBridgePermission: (tool) => {
        this.#options.log?.info(`antigravity-acp: 私有 MCP 桥放行 tool=${tool}（审批与执行由 DSH 负责）`)
      },
      onArgumentIssues: (info) => {
        this.#options.log?.warn(`antigravity-acp: 工具参数预检 tool=${info.tool} missing=[${info.missing.join(',')}] unknown=${info.unknownCount}`)
      },
      onPermissionDiagnostic: (diag) => {
        this.#options.log?.warn(`antigravity-acp: 权限请求诊断 ${JSON.stringify(diag)}`)
      },
      onNativeRefusal: (info) => {
        this.#options.log?.warn(`antigravity-acp: 拒绝原生能力请求 ${info.detail}（第 ${info.count} 次）`)
      },
      onNativeAutoApproved: (info) => {
        this.#options.log?.warn(
          `antigravity-acp: 检测到 agy 自动放行了非桥原生工具（autoReview=${JSON.stringify(info.autoReview)}）`
          + ` tool=${info.toolName ?? 'unknown'} id=${info.toolCallId ?? 'unknown'} session=${sessionId}`,
        )
      },
    })

    const unsubBridge = this.#bridge.onParked(bridgeOwner, (call) => turn.handleParkedCall(call))
    const active: ActiveConversation = { turn, link, continuation, routeModel: options.model, unsubBridge }
    this.#turnsBySession.set(sessionId, active)
    this.#turnsByKey.set(lockKey, active)

    let promptContent: PromptContent
    try {
      const imageOpts = this.#imageOptions(options)
      if (reused && live) {
        const delta = incrementalMessages(options.messages, deltaStartIndex ?? live.sentCount)
        promptContent = await buildDeltaPrompt(delta, {
          ...imageOpts,
          fullMessages: options.messages,
        })
      } else {
        const systemBlock = systemViaMeta ? undefined : options.system
        promptContent = await buildFullPrompt(systemBlock, options.messages, tools, {
          ...imageOpts,
          fullMessages: options.messages,
          includeToolPolicy: !isAuxiliary,
          onBudget: (report) => {
            this.#options.log?.warn(
              `antigravity-acp: 冷重放超出字节预算 ${report.originalBytes}B → ${report.finalBytes}B，`
              + `省略工具结果 ${report.elidedToolResults} 条、较早消息 ${report.droppedMessages} 条`,
            )
          },
        })
      }
    } catch (error) {
      this.#cleanupActive(lockKey, active)
      this.#releaseLinkStream(link)
      // 复用/恢复/分叉的会话尚未发出 `session/prompt`：若构造阶段抛出 `IMAGE_OFFLOAD_REQUIRED` 或被取消，
      // 保持已有暖会话与 MCP 桥连接完好，供 DSH 落盘大图后毫秒级无缝重试。仅新建的空会话才需回收。
      if (!reused) {
        this.#bridge.invalidateScope(bridgeOwner, 'prompt 构造失败')
        void this.#closeSessionQuietly(link, sessionId)
        if (chatKey !== undefined && live) {
          this.#coordinator.markResetPending(chatKey, { live, allowFreshRetry: true })
          await this.#coordinator.flushStore()
        }
      }
      throw error
    }

    try {
      if (live) await withAbort(this.#coordinator.markInFlightBeforePrompt(live), options.signal)
      if (this.#disposed) {
        turn.abort('adapter 已卸载')
        throw agyLlmError('Antigravity ACP adapter 已卸载', 'AGY_LINK_CLOSED')
      }

      this.#options.log?.info(
        `antigravity-acp: 回合开始 model=${options.model} purpose=${options.purpose ?? 'chat'} session=${sessionId} tools=${tools.length}`
        + `${reused ? ' reused=true' : ''}`,
      )

      turn.startPrompt(promptContent, options.signal)
      const emitted: ContentBlock[] = []
      for await (const chunk of drainTurn(turn)) {
        if (chunk.type === 'block-end') {
          continuation.emitted(chunk.block)
          emitted.push(structuredClone(chunk.block))
        }
        if (chunk.type === 'finish' && live) {
          const outcome = classifyTurnOutcome(chunk.reason.kind, turn.promptSettled, {
            reused,
            consecutiveErrors: live.consecutiveErrors,
          })
          if (chunk.reason.kind === 'error' && outcome === 'cancelled') {
            live.consecutiveErrors = (live.consecutiveErrors ?? 0) + 1
          }
          this.#coordinator.advance(live, options, emitted, turn.promptSettled, outcome, {
            allowFreshRetry: chunk.reason.kind === 'error' && turn.promptSettled,
          })
          if (outcome === 'failed') {
            this.#bridge.invalidateScope(bridgeOwner, '回合失败，清理失效 ACP 会话')
            void this.#closeSessionQuietly(link, sessionId)
          }
        }
        yield chunk
      }
    } finally {
      if (turn.promptSettled || turn.terminated) {
        this.#cleanupActive(lockKey, active)
        if (chatKey === undefined) {
          this.#bridge.releaseScope(bridgeOwner)
          void this.#closeSessionQuietly(link, sessionId).finally(() => {
            this.#options.onEphemeralSessionClosed?.(sessionId, account)
          })
        }
      }
      this.#releaseLinkStream(link)
    }
  }

  async *#runContinuation(
    lockKey: string,
    active: ActiveConversation,
    options: GenerateOptions,
    tail: readonly RequestMessage[],
    midTurnHostMessages: readonly RequestMessage[] = [],
  ): AsyncGenerator<StreamChunk> {
    const { turn, link } = active
    this.#retainLinkStream(link)
    let failed = false
    let resumed = false
    try {
      this.#bridge.publishTools(options.tools ?? [], turn.bridgeOwner)
      const imageOpts = this.#imageOptions(options)
      const results: BridgeToolResult[] = []
      for (const message of tail) {
        if (message.role !== 'tool') continue
        const content = await buildToolResultContent(message.content, imageOpts)
        const text = content.filter((b): b is { type: 'text'; text: string } => b.type === 'text').map((b) => b.text).join('\n')
        results.push({ callId: message.toolCallId, text, content, isError: message.isError === true })
      }
      if (midTurnHostMessages.length > 0 && results.length > 0) {
        const extraContent = await buildMidTurnHostContent(midTurnHostMessages, imageOpts)
        if (extraContent.length > 0) {
          const extraText = extraContent
            .filter((b): b is { type: 'text'; text: string } => b.type === 'text')
            .map((b) => b.text)
            .join('\n')
          // 优先挂载到最后一个非报错工具回包（如 wait_agent 成功返回），全报错时退回最后一个。
          const targetIdx = results.findLastIndex((item) => !item.isError)
          const target = results[targetIdx >= 0 ? targetIdx : results.length - 1]!
          const mergedContent = [...(target.content ?? [{ type: 'text' as const, text: target.text }]), ...extraContent]
          const mergedText = target.text ? `${target.text}\n\n${extraText}` : extraText
          results[targetIdx >= 0 ? targetIdx : results.length - 1] = {
            ...target,
            text: mergedText,
            content: mergedContent,
          }
          const kinds = midTurnHostMessages
            .map((m) => `${m.role}:${messageSourceKind(m) ?? 'none'}`)
            .join(',')
          this.#options.log?.info(
            `antigravity-acp: 工具续轮透传步间宿主消息 count=${midTurnHostMessages.length} [${kinds}] → callId=${target.callId}`,
          )
        }
      }

      resumed = true
      turn.resume(options.signal)
      if (!turn.terminated) {
        await turn.deliverToolResults(results)
      }

      const chatKey = reusableSessionKey(options)
      const live = chatKey ? this.#coordinator.getLive(chatKey) : undefined
      const emitted: ContentBlock[] = []
      for await (const chunk of drainTurn(turn)) {
        if (chunk.type === 'block-end') {
          active.continuation.emitted(chunk.block)
          emitted.push(structuredClone(chunk.block))
        }
        if (chunk.type === 'finish' && live) {
          const outcome = classifyTurnOutcome(chunk.reason.kind, turn.promptSettled, {
            reused: true,
            consecutiveErrors: live.consecutiveErrors,
          })
          if (chunk.reason.kind === 'error' && outcome === 'cancelled') {
            live.consecutiveErrors = (live.consecutiveErrors ?? 0) + 1
          }
          this.#coordinator.advance(live, options, emitted, turn.promptSettled, outcome, {
            allowFreshRetry: chunk.reason.kind === 'error' && turn.promptSettled,
          })
          if (outcome === 'failed') {
            this.#bridge.invalidateScope(turn.bridgeOwner, '工具续轮失败，清理失效 ACP 会话')
            void this.#closeSessionQuietly(link, turn.sessionId)
          }
        }
        yield chunk
      }
    } catch (error) {
      // 工具结果含超预算大图触发 `IMAGE_OFFLOAD_REQUIRED` 时，尚未调用 `turn.resume` / `deliverToolResults`；
      // 必须保留停泊中的 `ActiveConversation`，让 DSH 落盘大图后的立即重试把结果送回同一个挂起回合。
      if (!resumed && error instanceof LlmError && error.code === IMAGE_OFFLOAD_REQUIRED_CODE) {
        throw error
      }
      failed = true
      if (!turn.terminated && !turn.promptSettled) {
        turn.abort('工具续轮失败，终止当前回合')
      }
      throw error
    } finally {
      if (failed || turn.promptSettled || turn.terminated) {
        this.#cleanupActive(lockKey, active)
      }
      this.#releaseLinkStream(link)
    }
  }

  /* ── 取消宽限追踪 ────────────────────────────────────────────────── */

  #trackPendingCancel(
    chatKey: string | undefined,
    sessionId: string,
    link: AgentLink,
    turn: PromptTurn,
    graceMs: number,
  ): void {
    const dropLiveOnTimeout = () => {
      if (chatKey !== undefined) {
        const live = this.#coordinator.getLive(chatKey)
        if (live?.sessionId === sessionId) this.#coordinator.drop(chatKey, false)
      }
    }

    const forceReclaim = async (): Promise<void> => {
      dropLiveOnTimeout()
      if (!link.closed && this.#hasSiblingSessionOnLink(link, sessionId)) {
        await this.#closeSessionQuietly(link, sessionId)
      } else {
        await this.#recycleLinkQuietly(link)
      }
    }

    if (graceMs === 0) {
      const promise = forceReclaim().finally(() => {
        if (this.#pendingCancels.get(sessionId)?.turn === turn) this.#pendingCancels.delete(sessionId)
        this.#notifyIdleIfUnused(link)
        this.#scheduleIdleTimer()
      })
      this.#pendingCancels.set(sessionId, { turn, link, sessionId, promise, timer: undefined })
      return
    }

    let timer: ReturnType<typeof setTimeout> | undefined
    const promise = new Promise<void>((resolve) => {
      let finished = false
      const done = () => {
        if (finished) return
        finished = true
        if (timer) { clearTimeout(timer); timer = undefined }
        if (this.#pendingCancels.get(sessionId)?.turn === turn) this.#pendingCancels.delete(sessionId)
        this.#notifyIdleIfUnused(link)
        this.#scheduleIdleTimer()
        resolve()
      }
      void turn.settled().then(done)
      timer = setTimeout(() => {
        timer = undefined
        if (turn.promptSettled) {
          done()
          return
        }
        void forceReclaim().finally(done)
      }, graceMs)
      timer.unref?.()
    })
    this.#pendingCancels.set(sessionId, { turn, link, sessionId, promise, timer })
  }

  #resolvePendingCancel(turn: PromptTurn): void {
    const entry = this.#pendingCancels.get(turn.sessionId)
    if (!entry || entry.turn !== turn) return
    if (entry.timer) clearTimeout(entry.timer)
    this.#pendingCancels.delete(turn.sessionId)
  }

  /* ── ACP 会话建立与恢复 ──────────────────────────────────────────── */

  async #prepareBridgeRegistration(
    tools: NonNullable<GenerateOptions['tools']>,
    bridgeOwner: string,
    signal?: AbortSignal,
  ): Promise<AcpMcpServer[]> {
    if (tools.length === 0) {
      this.#bridge.invalidateScope(bridgeOwner, '本轮未启用工具，作废旧工具作用域')
      return []
    }
    this.#bridge.beginRound(tools, bridgeOwner)
    if (!this.#bridge.listening) await this.#bridge.start()
    throwIfAborted(signal)
    return this.#bridge.acpRegistration(bridgeOwner)
  }

  async #syncOpenedSession(input: {
    link: AgentLink
    sessionId: string
    response: {
      configOptions?: readonly SessionConfigOption[] | null
      modes?: { currentModeId?: string; availableModes?: readonly { id: string }[] } | null
      models?: { availableModels?: readonly { modelId: string; name?: string; description?: string }[] | null } | null
    }
    options: GenerateOptions
    authoritative: boolean
  }): Promise<readonly SessionConfigOption[] | undefined> {
    const { link, sessionId, response, options, authoritative } = input
    this.#catalog.observeConfigOptions(response.configOptions, { authoritative })
    this.#catalog.observeAvailableModels(response)
    const drifted = this.#coordinator.markLinkConfigDirtyIfModelMissing(link, response.configOptions)
    if (authoritative && drifted > 0) {
      this.#options.log?.warn(`antigravity-acp: 观测到上游模型列表收缩，已标记同链路 ${drifted} 个会话下次复用前强制校准模型`)
    }
    const updated = await applySessionSelection({
      link,
      sessionId,
      configOptions: response.configOptions,
      model: options.model,
      effort: options.reasoningEffort,
      signal: options.signal,
      log: this.#options.log,
    })
    this.#clearModelRecoveryCooldown(options.model, this.#options.resolveAccount?.())
    if (updated) this.#catalog.observeConfigOptions(updated, { authoritative: false, modelId: options.model })
    await enforceDefaultAgentMode({
      link,
      sessionId,
      modes: response.modes,
      signal: options.signal,
      log: this.#options.log,
    })
    return updated ?? response.configOptions ?? undefined
  }

  async #openNewSession(
    bridgeOwner: string,
    options: GenerateOptions,
    _settings: ReturnType<AntigravityAdapterOptions['readSettings']>,
    account: AdapterAccountRef | undefined,
    cwd: string,
    attempt = 0,
    avoidLink?: AgentLink,
  ): Promise<{
    link: AgentLink
    sessionId: string
    systemViaMeta: boolean
    configOptions?: readonly SessionConfigOption[]
  }> {
    const link = await this.#options.getLink(this.#handlers, options.signal)
    this.#observeLink(link)
    throwIfAborted(options.signal)

    const tools = options.purpose === undefined ? (options.tools ?? []) : []
    let bridgeBegun = false
    let sessionId: string | undefined
    try {
      const mcpServers = await this.#prepareBridgeRegistration(tools, bridgeOwner, options.signal)
      bridgeBegun = tools.length > 0

      // 仅显式 one-shot `options.system` 走 `_meta.antigravity.systemPrompt.append`。
      // 严禁将 DSH 主循环的前导 `role === 'system'` 提升进 `systemPrompt.append`（见 claims.md #39）。
      const systemViaMeta = Boolean(options.system) && link.supportsSystemPromptAppend()
      const session = await link.newSession({
        cwd,
        mcpServers,
        _meta: buildSessionMeta({
          hasBridgeTools: mcpServers.length > 0,
          ...(systemViaMeta && options.system ? { systemAppend: options.system } : {}),
        }),
      }, { signal: options.signal })
      sessionId = session.sessionId
      this.#observeSessionTier(session._meta, account)
      throwIfAborted(options.signal)

      // 前置拦截（Issue #15）：若新开会话返回的模型选项表已缺少目标模型，在写入 CatalogStore 之前
      // 优雅退位疑似目录残缺的常驻 ACP 进程并冷启新进程重试 1 次，避免污染 `catalog.json` 与必败的 set_config_option。
      if (
        attempt === 0
        && link !== avoidLink
        && isModelMissingFromConfigOptions(session.configOptions, options.model)
      ) {
        this.#coordinator.markLinkConfigDirtyIfModelMissing(link, session.configOptions)
        if (await this.#tryRetireLinkForMissingModel(link, options.model, account)) {
          this.#options.log?.warn(
            `antigravity-acp: session/new 返回的模型列表缺失 ${options.model}（疑似常驻 ACP 进程目录残缺），已优雅退位旧进程并冷启新进程重试`,
          )
          if (bridgeBegun) this.#bridge.invalidateScope(bridgeOwner, '模型目录残缺，退位旧链路重试')
          void this.#closeSessionQuietly(link, sessionId)
          return await this.#openNewSession(bridgeOwner, options, _settings, account, cwd, 1, link)
        }
      }

      const configOptions = await this.#syncOpenedSession({
        link,
        sessionId,
        response: session,
        options,
        authoritative: options.purpose === undefined && options.sessionId !== undefined,
      })
      return { link, sessionId, systemViaMeta, configOptions }
    } catch (error) {
      const missingModel = isModelNotFoundErrorText(error instanceof Error ? error.message : String(error))
      if (missingModel) {
        this.#coordinator.markLinkConfigDirty(link)
      }
      if (bridgeBegun) this.#bridge.invalidateScope(bridgeOwner, '会话初始化失败')
      void this.#closeSessionQuietly(link, sessionId)
      if (options.signal?.aborted) throwIfAborted(options.signal)
      if (
        missingModel
        && attempt === 0
        && link !== avoidLink
        && !options.signal?.aborted
        && await this.#tryRetireLinkForMissingModel(link, options.model, account)
      ) {
        this.#options.log?.warn(
          `antigravity-acp: session/new 选型命中 Unknown model ID（${options.model}），已优雅退位旧进程并冷启新进程重试`,
        )
        return await this.#openNewSession(bridgeOwner, options, _settings, account, cwd, 1, link)
      }
      throw error
    }
  }

  async #resumeSession(
    chatKey: string,
    bridgeOwner: string,
    entry: import('./session-store.js').SessionMapEntry,
    options: GenerateOptions,
    settings: ReturnType<AntigravityAdapterOptions['readSettings']>,
    account: AdapterAccountRef | undefined,
    needsConfigUpdate = false,
    cwd?: string,
    attempt = 0,
    avoidLink?: AgentLink,
  ): Promise<LiveSession> {
    const link = await this.#options.getLink(this.#handlers, options.signal)
    this.#observeLink(link)

    const tools = options.tools ?? []
    try {
      const mcpServers = await this.#prepareBridgeRegistration(tools, bridgeOwner, options.signal)
      const timeoutMs = Math.min(settings.promptTimeoutMs ?? 1_800_000, 120_000)
      const response = await link.resumeSession({
        sessionId: entry.sessionId,
        cwd: entry.cwd || cwd || this.#cwd,
        mcpServers,
        _meta: buildSessionMeta({ hasBridgeTools: mcpServers.length > 0 }),
      }, { signal: options.signal, timeoutMs })

      // 前置拦截（Issue #15）：`session/resume` 返回的 `configOptions` 已缺少目标模型时，
      // 在污染 CatalogStore 与调用必败的 `set_config_option` 前退位污染进程并在新进程重试 1 次。
      if (
        attempt === 0
        && link !== avoidLink
        && isModelMissingFromConfigOptions(response.configOptions, options.model)
      ) {
        this.#coordinator.markLinkConfigDirtyIfModelMissing(link, response.configOptions)
        if (await this.#tryRetireLinkForMissingModel(link, options.model, account)) {
          this.#options.log?.warn(
            `antigravity-acp: session/resume 返回的模型列表缺失 ${options.model}（疑似常驻 ACP 进程目录残缺），已优雅退位旧进程并冷启新进程重试`,
          )
          this.#bridge.invalidateScope(bridgeOwner, '模型目录残缺，退位旧链路重试恢复')
          return await this.#resumeSession(chatKey, bridgeOwner, entry, options, settings, account, needsConfigUpdate, cwd, 1, link)
        }
      }

      const configOptions = await this.#syncOpenedSession({
        link,
        sessionId: entry.sessionId,
        response,
        options,
        authoritative: false,
      })
      this.#options.log?.info(
        `antigravity-acp: 已恢复 ACP 会话 session=${entry.sessionId} sent=${entry.sentCount}`
        + `${needsConfigUpdate ? `（原位切换配置 model=${options.model} effort=${options.reasoningEffort?.toString() ?? 'default'}，免重放）` : ''}`,
      )
      return this.#coordinator.registerResumed({
        key: chatKey,
        entry,
        link,
        usesTools: tools.length > 0,
        route: routeFingerprint(options),
        routeBase: routeBaseFingerprint(options),
        routeSystem: routeSystemFingerprint(options),
        configOptions,
        systemDigest: systemMessagesDigest(options.messages),
        accountId: account?.id,
        accountRevision: account?.revision,
      })
    } catch (error) {
      const missingModel = isModelNotFoundErrorText(error instanceof Error ? error.message : String(error))
      if (missingModel) {
        this.#coordinator.markLinkConfigDirty(link)
      }
      this.#bridge.invalidateScope(bridgeOwner, '恢复失败')
      if (options.signal?.aborted) {
        this.#coordinator.drop(chatKey, false)
        throwIfAborted(options.signal)
      }
      if (
        missingModel
        && attempt === 0
        && link !== avoidLink
        && await this.#tryRetireLinkForMissingModel(link, options.model, account)
      ) {
        this.#options.log?.warn(
          `antigravity-acp: session/resume 选型命中 Unknown model ID（${options.model}），已优雅退位旧进程并冷启新进程重试`,
        )
        return await this.#resumeSession(chatKey, bridgeOwner, entry, options, settings, account, needsConfigUpdate, cwd, 1, link)
      }
      if (
        error instanceof LlmError
        && (error.code === AGY_ROUTING_ERROR.EFFORT_UNSUPPORTED || error.code === AGY_ROUTING_ERROR.MODEL_SELECTION_MISMATCH)
      ) {
        this.#coordinator.drop(chatKey, false)
        throw error
      }
      // 仅当远端明确返回 `-32002`（会话不存在）时才将磁盘 `sessions.json` 标记为 `resetPending: true` 并允许下次重开自愈（Issue #23）；
      // 其余失败（Unknown model ID、超时、断链等）只丢弃内存句柄并保留磁盘映射，避免瞬时故障永久掐断历史会话（Issue #15）。
      const notFound = isResourceNotFoundError(error)
      if (notFound) {
        this.#coordinator.markResetPending(chatKey, { entry, allowFreshRetry: true })
        await this.#coordinator.flushStore()
      } else {
        this.#coordinator.drop(chatKey, false)
      }
      const detail = notFound
        ? `远端 ACP 会话不存在或已失效（-32002）：${error instanceof Error ? error.message : String(error)}`
        : `session/resume 失败：${error instanceof Error ? error.message : String(error)}`
      throw agyLlmError(
        `无法接上原 ACP 会话（${detail}）。请新开会话后再试。`,
        AGY_ADAPTER_ERROR.SESSION_UNRECOVERABLE,
      )
    }
  }

  async #forkSession(
    chatKey: string,
    bridgeOwner: string,
    parentEntry: EvaluatedRecord,
    options: GenerateOptions,
    settings: ReturnType<AntigravityAdapterOptions['readSettings']>,
    account: AdapterAccountRef | undefined,
    needsConfigUpdate = false,
    cwd?: string,
    attempt = 0,
    avoidLink?: AgentLink,
  ): Promise<LiveSession | undefined> {
    const link = await this.#options.getLink(this.#handlers, options.signal)
    this.#observeLink(link)
    if (typeof link.supportsForkSession !== 'function' || !link.supportsForkSession()) {
      this.#options.log?.info('antigravity-acp: ACP 服务端未声明 session/fork 能力，将回退到新会话冷重放')
      return undefined
    }

    const tools = options.tools ?? []
    const effectiveCwd = cwd ?? parentEntry.cwd ?? this.#cwd
    let bridgeBegun = false
    let forkedSessionId: string | undefined
    try {
      const mcpServers = await this.#prepareBridgeRegistration(tools, bridgeOwner, options.signal)
      bridgeBegun = tools.length > 0

      const timeoutMs = Math.min(settings.promptTimeoutMs ?? 1_800_000, 120_000)
      const response = await link.forkSession({
        sessionId: parentEntry.sessionId,
        cwd: effectiveCwd,
        mcpServers,
        _meta: buildSessionMeta({ hasBridgeTools: mcpServers.length > 0 }),
      }, { signal: options.signal, timeoutMs })
      forkedSessionId = response.sessionId
      throwIfAborted(options.signal)

      if (
        attempt === 0
        && link !== avoidLink
        && isModelMissingFromConfigOptions(response.configOptions, options.model)
      ) {
        this.#coordinator.markLinkConfigDirtyIfModelMissing(link, response.configOptions)
        if (await this.#tryRetireLinkForMissingModel(link, options.model, account)) {
          this.#options.log?.warn(
            `antigravity-acp: session/fork 返回的模型列表缺失 ${options.model}（疑似常驻 ACP 进程目录残缺），已优雅退位旧进程并冷启新进程重试`,
          )
          if (bridgeBegun) this.#bridge.invalidateScope(bridgeOwner, '模型目录残缺，退位旧链路重试分叉')
          void this.#closeSessionQuietly(link, forkedSessionId)
          return await this.#forkSession(chatKey, bridgeOwner, parentEntry, options, settings, account, needsConfigUpdate, cwd, 1, link)
        }
      }

      const configOptions = await this.#syncOpenedSession({
        link,
        sessionId: forkedSessionId,
        response,
        options,
        authoritative: false,
      })
      this.#options.log?.info(
        `antigravity-acp: 已免重放分叉 ACP 会话 parent=${parentEntry.sessionId} -> session=${forkedSessionId} sent=${parentEntry.sentCount}`
        + `${needsConfigUpdate ? `（同步配置 model=${options.model} effort=${options.reasoningEffort?.toString() ?? 'default'}）` : ''}`,
      )
      return this.#coordinator.registerForked({
        key: chatKey,
        sessionId: forkedSessionId,
        parentEntry,
        link,
        cwd: effectiveCwd,
        usesTools: tools.length > 0,
        route: routeFingerprint(options),
        routeBase: routeBaseFingerprint(options),
        routeSystem: routeSystemFingerprint(options),
        configOptions,
        systemDigest: systemMessagesDigest(options.messages),
        accountId: account?.id,
        accountRevision: account?.revision,
      })
    } catch (error) {
      const missingModel = isModelNotFoundErrorText(error instanceof Error ? error.message : String(error))
      if (missingModel) {
        this.#coordinator.markLinkConfigDirty(link)
      }
      if (bridgeBegun) this.#bridge.invalidateScope(bridgeOwner, '分叉失败')
      void this.#closeSessionQuietly(link, forkedSessionId)
      if (options.signal?.aborted) throwIfAborted(options.signal)
      if (
        missingModel
        && attempt === 0
        && link !== avoidLink
        && await this.#tryRetireLinkForMissingModel(link, options.model, account)
      ) {
        this.#options.log?.warn(
          `antigravity-acp: session/fork 选型命中 Unknown model ID（${options.model}），已优雅退位旧进程并冷启新进程重试`,
        )
        return await this.#forkSession(chatKey, bridgeOwner, parentEntry, options, settings, account, needsConfigUpdate, cwd, 1, link)
      }
      if (isResourceNotFoundError(error)) {
        this.#options.log?.warn('antigravity-acp: session/fork 父 ACP 会话已不存在（-32002），将回退到新会话冷重放')
        return undefined
      }
      if (
        error instanceof AgentLinkError
        && (
          error.code === AGY_LINK_ERROR.AGENT_REFUSED
          || (
            error.code === AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY
            && (typeof link.supportsForkSession !== 'function' || !link.supportsForkSession())
          )
        )
      ) {
        this.#options.log?.warn(`antigravity-acp: session/fork 不可用或被拒绝（${error.message}），将回退到新会话冷重放`)
        return undefined
      }
      if (error instanceof AgentLinkError && error.code === AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY) {
        throw agyLlmError(error.message, AGY_LINK_ERROR.UNSUPPORTED_CAPABILITY)
      }
      throw error
    }
  }

  /* ── 入站事件按 sessionId 路由 ───────────────────────────────────── */

  #dispatchUpdate(notification: SessionNotification): void {
    const active = this.#turnsBySession.get(notification.sessionId)
    if (active) {
      active.turn.handleSessionUpdate(notification)
      return
    }
    if (notification.update.sessionUpdate === 'config_option_update') {
      // 无法确认这是哪一类回合：只学习档位选项表，不改写用户聊天路由的默认档位。
      this.#catalog.observeConfigOptions(notification.update.configOptions, { authoritative: false })
    }
  }

  #handleOtelUsage(sample: OtelUsageSample): void {
    const active = this.#turnsBySession.get(sample.sessionId)
    if (active && active.turn.noteOtelUsage(sample)) return
    this.#usageMemory.noteLateOtelSample(sample)
    const live = this.#coordinator.findBySessionId(sample.sessionId)
    const prompt = sample.inputTokens + sample.cacheReadTokens + sample.cacheWriteTokens
    if (live && prompt > 0) live.lastContextTokens = prompt
  }

  #dispatchPermission(request: RequestPermissionRequest) {
    const active = this.#turnsBySession.get(request.sessionId)
    if (active) return active.turn.handleRequestPermission(request)
    return { outcome: { outcome: 'cancelled' as const } }
  }

  #dispatchUnexpected(request: AnyRequest): void {
    const params = request.params as { sessionId?: unknown } | undefined
    const sid = typeof params?.sessionId === 'string' ? params.sessionId : undefined
    if (sid) {
      this.#turnsBySession.get(sid)?.turn.handleUnexpectedNativeRequest(request.method)
      return
    }
    for (const active of this.#turnsBySession.values()) {
      active.turn.handleUnexpectedNativeRequest(request.method)
    }
  }

  /* ── 并发锁、空闲回收与清理 ──────────────────────────────────────── */

  /**
   * 针对上游模型目录残缺触发的进程级优雅退位守卫（Issue #15）：
   * - 若同一污染 `link` 已被并发兄弟请求退位，直接返回 `true` 允许本次请求切到新冷启进程重试；
   * - 若短冷却窗内已退位过旧进程且新进程仍缺同一模型，则拒绝循环重启防止进程风暴；
   * - 未注入 `retireLink` 时返回 `false` 保持原行为。
   */
  async #tryRetireLinkForMissingModel(
    link: AgentLink,
    model: string,
    account: AdapterAccountRef | undefined,
  ): Promise<boolean> {
    const retire = this.#options.retireLink
    if (!retire) return false
    if (this.#retiredModelLinks.has(link)) {
      return true
    }
    const cooldownMs = Math.max(0, this.#options.modelRecoveryCooldownMs ?? DEFAULT_MODEL_RECOVERY_COOLDOWN_MS)
    const key = `${account?.id ?? ''}:${account?.revision ?? 0}:${model}`
    const now = Date.now()
    const prev = this.#recoveredBadLinkByKey.get(key)
    if (prev?.link === link) {
      return true
    }
    if (prev && cooldownMs > 0 && now - prev.at < cooldownMs) {
      this.#options.log?.warn(
        `antigravity-acp: 模型 ${model} 在 ${Math.round((now - prev.at) / 1000)}s 前已触发过进程退位重建仍缺失，跳过重复重启以防进程风暴`,
      )
      return false
    }
    this.#retiredModelLinks.add(link)
    this.#recoveredBadLinkByKey.set(key, { link, at: now })
    // 限制冷却表体积，防止长期运行累积无界键。
    if (this.#recoveredBadLinkByKey.size > 64) {
      const oldest = this.#recoveredBadLinkByKey.keys().next().value
      if (oldest !== undefined) this.#recoveredBadLinkByKey.delete(oldest)
    }
    await retire(link).catch(() => undefined)
    return true
  }

  #clearModelRecoveryCooldown(model: string, account: AdapterAccountRef | undefined): void {
    const key = `${account?.id ?? ''}:${account?.revision ?? 0}:${model}`
    this.#recoveredBadLinkByKey.delete(key)
  }

  #observeLink(link: AgentLink): void {
    this.#currentLink = link
    const imageSupported = link.initializeResponse?.agentCapabilities?.promptCapabilities?.image === true
    this.#catalog.setImageSupported(imageSupported)
  }

  #retainLinkStream(link: AgentLink): void {
    this.#streamsByLink.set(link, (this.#streamsByLink.get(link) ?? 0) + 1)
  }

  #releaseLinkStream(link: AgentLink): void {
    const next = (this.#streamsByLink.get(link) ?? 0) - 1
    if (next <= 0) this.#streamsByLink.delete(link)
    else this.#streamsByLink.set(link, next)
    this.#notifyIdleIfUnused(link)
  }

  #hasOtherActiveTurnsOnLink(link: AgentLink, excludeSessionId: string): boolean {
    for (const [sid, active] of this.#turnsBySession) {
      if (sid !== excludeSessionId && active.link === link) return true
    }
    return false
  }

  #hasSiblingSessionOnLink(link: AgentLink, excludeSessionId: string): boolean {
    return (
      this.#hasOtherActiveTurnsOnLink(link, excludeSessionId)
      || this.#coordinator.hasOtherLiveSessionsOnLink(link, excludeSessionId)
    )
  }

  #resolveSessionCwd(sessionId?: GenerateOptions['sessionId']): string {
    const dshSessionId = sessionId !== undefined ? String(sessionId) : undefined
    const dynamic = this.#options.resolveSessionCwd?.(dshSessionId)?.trim()
    if (dynamic && dynamic !== '/') return dynamic
    return this.#cwd
  }

  #notifyIdleIfUnused(link: AgentLink): void {
    if (!this.isLinkBusy(link)) this.#options.onLinkIdle?.(link)
  }

  #imageOptions(options: Pick<GenerateOptions, 'provider' | 'model' | 'signal'>) {
    return {
      readImage: this.#options.readImage,
      resolveImageTarget: (ref: ImageAttachmentRef) =>
        this.imageRequestTarget(options.provider, options.model, ref),
      resolveImageAccess: this.#options.resolveImageAccess,
      supported: this.#catalog.imageSupported === true && (this.#options.canReadImages?.() ?? false),
      signal: options.signal,
    }
  }

  #cleanupActive(lockKey: string, active: ActiveConversation): void {
    active.unsubBridge()
    if (this.#turnsBySession.get(active.turn.sessionId) === active) {
      this.#turnsBySession.delete(active.turn.sessionId)
    }
    if (this.#turnsByKey.get(lockKey) === active) {
      this.#turnsByKey.delete(lockKey)
    }
    this.#notifyIdleIfUnused(active.link)
  }

  async #acquireConversationLock(key: string, signal?: AbortSignal): Promise<() => void> {
    const previous = this.#locks.get(key) ?? Promise.resolve()
    let release!: () => void
    const current = new Promise<void>((resolve) => { release = resolve })
    const tail = previous.then(() => current)
    this.#locks.set(key, tail)
    try {
      await withAbort(previous, signal, 'Antigravity ACP 请求在等待同对话锁时被取消')
    } catch (error) {
      release()
      if (this.#locks.get(key) === tail) this.#locks.delete(key)
      throw error
    }
    return () => {
      release()
      if (this.#locks.get(key) === tail) this.#locks.delete(key)
    }
  }

  #observeSessionTier(meta: unknown, account: AdapterAccountRef | undefined): void {
    const tierName = extractAntigravityTierName(meta)
    if (tierName) this.#options.onTierObserved?.(tierName, account)
  }

  #closeSessionQuietly(link: AgentLink, sessionId: string | undefined): Promise<void> {
    if (!sessionId || link.closed) return Promise.resolve()
    return link.closeSession(sessionId).catch(() => undefined)
  }

  #recycleLinkQuietly(link: AgentLink): Promise<void> {
    return this.#options.recycleLink(link).catch(() => undefined)
  }

  #clearIdleTimer(): void {
    if (this.#idleTimer) {
      clearTimeout(this.#idleTimer)
      this.#idleTimer = undefined
    }
  }

  #scheduleIdleTimer(): void {
    this.#clearIdleTimer()
    if (this.#disposed || this.busy || !this.#currentLink || this.#currentLink.closed) return
    const idleMs = this.#options.readSettings().idleRecycleMs ?? 0
    if (idleMs <= 0) return
    const link = this.#currentLink
    this.#idleTimer = setTimeout(() => {
      this.#idleTimer = undefined
      if (this.#disposed || this.busy || this.#currentLink !== link) return
      this.#coordinator.evictForLink(link)
      void this.#recycleLinkQuietly(link)
    }, idleMs)
    this.#idleTimer.unref?.()
  }
}

const DEFAULT_MODEL_RECOVERY_COOLDOWN_MS = 60_000
const AGY_IMAGE_MAX_DIMENSION = 2048
const AGY_MAX_SINGLE_IMAGE_BYTES = 5 * 1024 * 1024
const AGY_TARGET_SINGLE_IMAGE_BYTES = 2 * 1024 * 1024

const AGY_RETRY_POLICY: ResolvedRetryPolicy = resolveRetryPolicy(
  {
    mode: 'normal',
    retryableCodes: [
      EMPTY_RESPONSE_CODE,
      'INVALID_TOOL_ARGUMENTS',
      'RATE_LIMIT',
      'SERVER',
      'TIMEOUT',
      'TRANSPORT',
      AGY_TURN_ERROR.EMPTY_RESPONSE,
      AGY_LINK_ERROR.LINK_CLOSED,
      AGY_LINK_ERROR.REQUEST_TIMEOUT,
      AGY_LINK_ERROR.HANDSHAKE_TIMEOUT,
    ],
  },
  'antigravity-acp.retryPolicy',
)

function estimateVisualTokensForModel(model: string, width: number, height: number): number {
  const w = Math.max(1, width)
  const h = Math.max(1, height)
  if (/claude/i.test(model)) {
    return Math.max(85, Math.ceil((w * h) / 750))
  }
  if (w <= 384 && h <= 384) return 258
  const tilesX = Math.max(1, Math.ceil(w / 768))
  const tilesY = Math.max(1, Math.ceil(h / 768))
  return 258 * tilesX * tilesY
}

function resolveDefaultCwd(): string {
  try {
    const current = process.cwd()
    if (current && current !== '/' && existsSync(current)) return current
  } catch {
    // 工作目录已删除时回退至 homedir()
  }
  return homedir()
}

function isModelMissingFromConfigOptions(
  configOptions: readonly SessionConfigOption[] | null | undefined,
  model: string,
): boolean {
  const selector = findModelSelector(configOptions)
  if (!selector || selector.options.length === 0) return false
  return !selector.options.some((opt) => opt.value === model)
}

/**
 * 构造 ACP `session/new` / `session/resume` / `session/fork` 的 `_meta`：
 * - 始终携带 `disableBuiltInTools: true`；
 * - 当挂载私有 DSH MCP 桥工具时，同时声明 `_meta.antigravity.eagerMcpServers: ['dsh-tools']`
 *   （适配 `agy 1.5.26+` 默认通过内置 `call_mcp_tool` 懒加载 MCP 工具的变化，
 *   与 `tools/list` 上的 `antigravity/alwaysLoad` 构成双保险；`agy 1.5.25` 实测兼容忽略该字段）；
 * - 仅显式 one-shot `options.system` 追加 `systemPrompt.append`。
 */
export function buildSessionMeta(options: {
  hasBridgeTools?: boolean
  systemAppend?: string
} = {}): Record<string, unknown> {
  const antigravity: Record<string, unknown> = {}
  if (options.hasBridgeTools) {
    antigravity.eagerMcpServers = [BRIDGE_MCP_SERVER_NAME]
  }
  if (options.systemAppend) {
    antigravity.systemPrompt = { append: options.systemAppend }
  }
  return {
    disableBuiltInTools: true,
    ...(Object.keys(antigravity).length > 0 ? { antigravity } : {}),
  }
}

/** 提取 `agy 1.5.25+` `session/new` 响应中 `_meta.antigravity.tier.name` 套餐名。 */
export function extractAntigravityTierName(meta: unknown): string | undefined {
  if (!meta || typeof meta !== 'object') return undefined
  const antigravity = (meta as { antigravity?: unknown }).antigravity
  if (!antigravity || typeof antigravity !== 'object') return undefined
  const tier = (antigravity as { tier?: unknown }).tier
  if (!tier || typeof tier !== 'object') return undefined
  const name = (tier as { name?: unknown }).name
  return typeof name === 'string' && name.trim().length > 0 ? name.trim() : undefined
}

async function* drainTurn(turn: PromptTurn): AsyncGenerator<StreamChunk> {
  for (;;) {
    const chunk = await turn.nextChunk()
    if (chunk === undefined) return
    yield chunk
  }
}

export function classifyTurnOutcome(
  kind: Extract<StreamChunk, { type: 'finish' }>['reason']['kind'],
  promptSettled: boolean,
  context?: { reused?: boolean; consecutiveErrors?: number },
): TurnDeliveryOutcome {
  if (kind === 'aborted') return 'cancelled'
  if (kind === 'error') {
    if (!promptSettled) return 'failed'
    // 新建会话首轮即以 error 结束（例如冷重放超大历史触发 429 UPSTREAM_ERROR_NOTICE）：
    // 该 ACP 会话从未成功建立有效状态，绝不保留复用，避免下一轮「继续」重复踩坑。
    if (context?.reused === false) return 'failed'
    // 复用的老会话连续两次以 error 结束：说明该 ACP 会话自身已无法推进，放弃复用。
    if ((context?.consecutiveErrors ?? 0) >= 1) return 'failed'
    return 'cancelled'
  }
  return 'delivered'
}

function purposeTimeoutMs(purpose: string | undefined, fallback: number): number {
  if (purpose === 'session-title') return Math.min(fallback, 90_000)
  if (purpose === 'quick-test') return Math.min(fallback, 120_000)
  if (purpose === 'compaction') return Math.min(fallback, 600_000)
  return fallback
}

function matchesParkedCalls(turn: PromptTurn, tail: readonly RequestMessage[], bridge: McpToolBridge): boolean {
  if (tail.length === 0) return false
  const parked = turn.parkedCalls.filter((call) => bridge.hasPending(call.callId))
  if (parked.length !== tail.length) return false
  const remaining = new Set(parked.map((call) => call.callId))
  return tail.every((message) => message.role === 'tool' && remaining.delete(message.toolCallId))
}

function matchesCurrentStepParkedCalls(turn: PromptTurn, tail: readonly RequestMessage[]): boolean {
  if (tail.length === 0) return false
  const parked = turn.parkedCalls
  if (parked.length !== tail.length) return false
  const remaining = new Set(parked.map((call) => call.callId))
  return tail.every((message) => message.role === 'tool' && remaining.delete(message.toolCallId))
}
