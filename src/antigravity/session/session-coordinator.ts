/**
 * 单一权威的 ACP 会话协调器：统一内存句柄与持久化映射的复用/恢复决策。
 *
 * 彻底消除旧版 `#findReusableSession` 与 `#resumeSession` 两份平行且微妙分叉的校验逻辑，
 * 所有决策走同一个纯函数 `evaluateRecordContinuity`，结果显式分为四种：
 * - `reuse`：当前内存连接、账号与桥作用域均有效，直接增量发送（模型或思考档位变化时先原位 `session/set_config_option`，免重放）；
 * - `resume`：历史合法，走 `session/resume` 接回原 ACP 会话并同步当前模型/档位（免重放）；
 * - `reset-fresh`：账号切换 / 无工具切有工具 / 有工具切无工具 / 前缀压缩 / 异常中断 / 迟到工具结果 / 待重建标记 / 上轮失效会话清理后重试，
 *   丢弃旧映射并明确重开新会话（保留历史）；
 * - `unrecoverable`：系统提示变化、历史不合法或映射缺失，直接报 `AGY_SESSION_UNRECOVERABLE`。
 */
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import type { ContentBlock, GenerateOptions, RequestMessage } from '@deepseek-ai/dsh-llm'
import type { AgentLink } from '../protocol/agent-link.js'
import { findModelSelector } from './model-router.js'
import {
  coreMessages,
  corePrefixHash,
  coreSkeletonPrefixHash,
  developerMessageDigests,
  hasCompactionCheckpoint,
  hasMatchingLateToolResults,
  hasMatchingTailOutputWithNewInput,
  incrementalMessages,
  lastAssistantFromOtherProvider,
  looksLikeInterruptedTurn,
  outputHash,
  outputMatches,
  prefixHash,
  prefixMatches,
  resolveAlignedPrefixOffset,
  ROUTE_FINGERPRINT_VERSION,
  routeBaseFingerprint,
  routeFingerprint,
  routeSystemFingerprint,
  systemMessagesDigest,
  toolsDigest,
} from './session-reuse.js'
import { sessionStatusOf } from './session-store.js'
import type { SessionMapEntry, SessionStatus, SessionStore } from './session-store.js'

export interface LiveSession {
  key: string
  sessionId: string
  link: AgentLink
  cwd: string
  sentCount: number
  sentHash: string
  coreSentCount?: number
  coreSentHash?: string
  coreSkeletonHash?: string
  sentDeveloperDigests?: readonly string[]
  /** 仅内存态：上一步发送给 ACP 的消息引用快照（用于精确识别工具结果裁剪与图片 offload）。 */
  sentMessages?: readonly RequestMessage[]
  outputHash?: string
  route: string
  routeBase?: string
  routeSystem?: string
  routeVersion: number
  accountId?: string
  accountRevision?: number
  usesTools: boolean
  toolsDigest?: string
  systemDigest?: string
  systemViaMeta: boolean
  cancelled?: boolean
  /** 仅内存态：当前 ACP 会话最近一次观测到的 `configOptions`（供复用轮原位切换模型/思考档位）。 */
  configOptions?: readonly SessionConfigOption[]
  /** 仅内存态：上游模型目录短暂收缩或报错后置位，下次复用前强制重发 `session/set_config_option` 防止静默漂移。 */
  configDirty?: boolean
  /** 仅内存态：该 ACP 会话连续以 error 结束的次数，达到阈值后放弃复用。 */
  consecutiveErrors?: number
  /** 最近一次观测到的上下文前缀 token 水位（落盘至 sessions.json 供跨进程 resume/fork 延续缓存基线）。 */
  lastContextTokens?: number
  /** 仅内存态 + 磁盘态：当前是否有尚未 settle 的 `session/prompt`，为 true 时禁止并发子会话直接 `session/fork`。 */
  inFlight?: boolean
}

/** 磁盘落盘的 `lastContextTokens` 仅在该热缓存时间窗内视为有效（超出则按冷启动保守估计）。 */
export const PERSISTED_CACHE_WARM_TTL_MS = 10 * 60 * 1000

function warmContextTokensFromRecord(
  record: { lastContextTokens?: number; updatedAt?: number },
  now = Date.now(),
): number | undefined {
  const tokens = record.lastContextTokens
  if (typeof tokens !== 'number' || !Number.isSafeInteger(tokens) || tokens <= 0) return undefined
  if (record.updatedAt === undefined) return tokens
  if (record.updatedAt <= 0 || now - record.updatedAt > PERSISTED_CACHE_WARM_TTL_MS) return undefined
  return tokens
}

export type SessionDecision =
  | { kind: 'reuse'; live: LiveSession; needsConfigUpdate: boolean; deltaStartIndex?: number }
  | { kind: 'resume'; entry: SessionMapEntry; needsConfigUpdate: boolean; deltaStartIndex?: number }
  | { kind: 'fork'; parentKey: string; parentEntry: EvaluatedRecord; needsConfigUpdate: boolean; deltaStartIndex?: number }
  | { kind: 'reset-fresh'; reason: string }
  | { kind: 'unrecoverable'; reason: string }

export type TurnDeliveryOutcome = 'delivered' | 'cancelled' | 'failed'

export interface EvaluatedRecord {
  sessionId: string
  cwd: string
  sentCount: number
  sentHash: string
  coreSentCount?: number
  coreSentHash?: string
  coreSkeletonHash?: string
  sentDeveloperDigests?: readonly string[]
  sentMessages?: readonly RequestMessage[]
  outputHash?: string
  route: string
  routeBase?: string
  routeSystem?: string
  routeVersion: number
  accountId?: string
  updatedAt?: number
  lastContextTokens?: number
  cancelled?: boolean
  inFlight?: boolean
  resetPending?: boolean
}

/**
 * 内存与磁盘共用的纯校验函数。
 */
export function evaluateRecordContinuity(
  record: EvaluatedRecord,
  options: GenerateOptions,
  cwd: string,
  currentAccountId?: string,
):
  | { ok: true; needsConfigUpdate: boolean; deltaStartIndex?: number }
  | { ok: false; kind: 'reset-fresh' | 'unrecoverable'; reason: string } {
  const status: SessionStatus = sessionStatusOf(record)
  if (status === 'reset-pending') {
    return {
      ok: false,
      kind: 'reset-fresh',
      reason: '会话已标记待重建（上一轮重建未完成或远端会话已失效），按新会话继续（历史保留）',
    }
  }
  if (status === 'in-flight') {
    return { ok: false, kind: 'reset-fresh', reason: '上一轮在途时进程中断或未正常收尾，按新会话继续（历史保留）' }
  }
  if (record.cwd !== cwd) {
    return { ok: false, kind: 'reset-fresh', reason: '会话工作目录已变化，按新会话继续（历史保留）' }
  }
  if (record.routeVersion !== ROUTE_FINGERPRINT_VERSION) {
    return { ok: false, kind: 'reset-fresh', reason: '会话映射来自旧的路由指纹版本，按新会话重新开始' }
  }
  if (currentAccountId !== undefined && record.accountId !== undefined && record.accountId !== currentAccountId) {
    return { ok: false, kind: 'reset-fresh', reason: '当前账号已切换，按新会话继续（历史保留）' }
  }
  let needsConfigUpdate = false
  if (record.route !== routeFingerprint(options)) {
    const sameBase = record.routeBase !== undefined && record.routeBase === routeBaseFingerprint(options)
    const sameSystem = record.routeSystem !== undefined && record.routeSystem === routeSystemFingerprint(options)
    if (!sameBase && !sameSystem) {
      return { ok: false, kind: 'unrecoverable', reason: '模型、思考档位或系统提示已变化' }
    }
    needsConfigUpdate = true
  }

  let deltaStartIndex: number | undefined
  let adjustedByPrefixAlignment = false
  const aligned = resolveAlignedPrefixOffset(options.messages, record)
  if (aligned !== undefined && aligned.offset < options.messages.length) {
    deltaStartIndex = aligned.offset
    adjustedByPrefixAlignment = aligned.adjusted
  }

  if (deltaStartIndex === undefined) {
    if (hasCompactionCheckpoint(options.messages)) {
      return { ok: false, kind: 'reset-fresh', reason: '会话已触发上下文压缩，按新会话开始' }
    }
    if (options.messages.length <= record.sentCount) {
      const exactSamePrefix = options.messages.length === record.sentCount
        && prefixMatches(options.messages, record.sentCount, record.sentHash)
      if (!exactSamePrefix && (
        hasMatchingTailOutputWithNewInput(options.messages, record.outputHash)
        || lastAssistantFromOtherProvider(options.messages, options.provider)
      )) {
        return { ok: false, kind: 'reset-fresh', reason: '历史注入消息已缩减或期间曾切换提供方，按新会话继续（历史保留）' }
      }
      return { ok: false, kind: 'unrecoverable', reason: '没有严格追加的新输入' }
    }
    return { ok: false, kind: 'reset-fresh', reason: '历史前缀已变化（如触发上下文压缩），按新会话开始' }
  }

  const fresh = options.messages.slice(deltaStartIndex)
  if (lastAssistantFromOtherProvider(fresh, options.provider)) {
    return {
      ok: false,
      kind: 'reset-fresh',
      reason: '期间曾切换至其它模型提供方，按新会话继续（历史保留）',
    }
  }
  if (record.cancelled !== true && fresh.some((message) => message.role === 'tool')) {
    // 已结束的 prompt 无法再通过 MCP 续轮：严格校验 outputHash 与 toolCallId 一一对应后再走 reset-fresh，
    // 不允许孤儿/重复/跨轮结果落入下方「疑似异常中断」的宽松分支。
    if (hasMatchingLateToolResults(fresh, record.outputHash)) {
      return {
        ok: false,
        kind: 'reset-fresh',
        reason: '检测到上一轮已结束但存在匹配的迟到工具结果，按新会话继续（历史保留）',
      }
    }
    return { ok: false, kind: 'unrecoverable', reason: '新增消息包含未匹配的工具结果' }
  }
  if (record.cancelled !== true && !outputMatches(fresh, record.outputHash)) {
    if (looksLikeInterruptedTurn(fresh, record.outputHash)) {
      return { ok: false, kind: 'reset-fresh', reason: `上一轮疑似异常中断（映射停在 sent=${record.sentCount}），按新会话开始` }
    }
    return { ok: false, kind: 'unrecoverable', reason: '上一轮输出已变化或来自其他会话' }
  }
  if (incrementalMessages(options.messages, deltaStartIndex, { skipToolResults: record.cancelled === true }).length === 0) {
    return { ok: false, kind: 'unrecoverable', reason: '没有可发送的增量消息' }
  }
  return adjustedByPrefixAlignment
    ? { ok: true, needsConfigUpdate, deltaStartIndex }
    : { ok: true, needsConfigUpdate }
}

export class SessionCoordinator {
  readonly #live = new Map<string, LiveSession>()
  /** 记录刚因首轮上游错误或连续失败主动清理掉失效 ACP 会话的键，允许下一次明确以全新会话重试。 */
  readonly #recoverableFreshResets = new Set<string>()
  readonly #cwd: string
  #store: SessionStore | undefined

  constructor(cwd: string, store?: SessionStore) {
    this.#cwd = cwd
    this.#store = store
  }

  getLive(key: string): LiveSession | undefined {
    return this.#live.get(key)
  }

  findBySessionId(sessionId: string): LiveSession | undefined {
    for (const item of this.#live.values()) {
      if (item.sessionId === sessionId) return item
    }
    return undefined
  }

  /** 判断指定共享链路上是否存在其它未失效的内存活会话（含处于两轮间隙的空闲对话）。 */
  hasOtherLiveSessionsOnLink(link: AgentLink, excludeSessionId: string): boolean {
    for (const item of this.#live.values()) {
      if (item.link === link && item.sessionId !== excludeSessionId) return true
    }
    return false
  }

  /** 允许下一次对该键的请求走干净 `reset-fresh`（例如 `openNew()` 或 `buildFullPrompt()` 瞬态失败后保留重试令牌）。 */
  markAllowFreshRetry(key: string): void {
    this.#recoverableFreshResets.add(key)
  }

  /**
   * 丢弃内存句柄并将磁盘映射标记为 `resetPending: true`（不删除条目），
   * 避免 `openNew()` 瞬态失败或 `-32002` 后发生进程重启 / 插件重载导致永久锁死（Issue #23）。
   */
  markResetPending(
    key: string,
    options?: {
      live?: LiveSession
      entry?: SessionMapEntry
      allowFreshRetry?: boolean
    },
  ): void {
    const live = options?.live ?? this.#live.get(key)
    this.#live.delete(key)
    if (options?.allowFreshRetry === true) this.#recoverableFreshResets.add(key)
    else this.#recoverableFreshResets.delete(key)
    if (!this.#store) return
    const existing = options?.entry ?? this.#store.peek(key)
    const base = existing ?? (live ? this.snapshotEntry(live) : undefined)
    if (!base) return
    const { inFlight: _ignored, ...cleanBase } = base
    this.#store.set(key, {
      ...cleanBase,
      resetPending: true,
      updatedAt: Math.max(Date.now(), cleanBase.updatedAt + 1),
    })
  }

  async flushStore(): Promise<void> {
    await this.#store?.flush()
  }

  /**
   * 决定本轮聊天对指定 `key` 应走哪条路径。
   */
  async decide(input: {
    key: string
    options: GenerateOptions
    cwd?: string
    hasPriorHistory: boolean
    isSeededSession?: boolean
    /** 分叉/种子会话的父会话键（`<parentSessionId>::chat`），用于尝试免冷重放 `session/fork`。 */
    parentKey?: string
    /** 最近一条 assistant 回复明确来自其它 provider（见 `lastAssistantFromOtherProvider`）。 */
    lastAssistantForeign?: boolean
    resumeEnabled: boolean
    hasValidBridgeScope: (key: string) => boolean
    currentAccountId?: string
    currentAccountRevision?: number
    log?: { info(msg: string): void }
  }): Promise<SessionDecision> {
    const {
      key,
      options,
      cwd,
      hasPriorHistory,
      isSeededSession = false,
      parentKey,
      lastAssistantForeign = false,
      resumeEnabled,
      hasValidBridgeScope,
      currentAccountId,
      currentAccountRevision,
      log,
    } = input
    const effectiveCwd = cwd ?? this.#cwd
    const live = this.#live.get(key)

    // 1. 优先检查内存句柄
    if (live) {
      if (
        currentAccountId !== undefined
        && live.accountId === currentAccountId
        && currentAccountRevision !== undefined
        && live.accountRevision !== undefined
        && live.accountRevision !== currentAccountRevision
      ) {
        this.markResetPending(key, { live })
        await this.#store?.flush()
        return { kind: 'reset-fresh', reason: '当前账号已重新登录，按新会话继续（历史保留）' }
      }
      const check = evaluateRecordContinuity(live, options, effectiveCwd, currentAccountId)
      if (!check.ok) {
        if (check.kind === 'reset-fresh') {
          this.markResetPending(key, { live })
          await this.#store?.flush()
        }
        return { kind: check.kind, reason: check.reason }
      }
      const needsTools = (options.tools?.length ?? 0) > 0
      if (!live.usesTools && needsTools) {
        this.markResetPending(key, { live })
        await this.#store?.flush()
        return { kind: 'reset-fresh', reason: '当前会话首次启用工具，需新建 ACP 会话以挂载 MCP 桥' }
      }
      if (live.usesTools && !needsTools) {
        this.markResetPending(key, { live })
        await this.#store?.flush()
        return { kind: 'reset-fresh', reason: '当前会话已停用工具，需新建无 MCP 桥的 ACP 会话' }
      }
      const linkAlive = !live.link.closed
      const bridgeValid = !live.usesTools || hasValidBridgeScope(key)
      if (linkAlive && bridgeValid) {
        const currentTools = toolsDigest(options.tools)
        if (live.toolsDigest !== undefined && live.toolsDigest !== currentTools) {
          log?.info(
            `antigravity-acp: 工具目录已变化（${live.toolsDigest.slice(0, 8)} → ${currentTools.slice(0, 8)}），`
            + '本轮仍复用原 ACP 会话；新工具从下一个新会话开始可用',
          )
        }
        const currentSystem = systemMessagesDigest(options.messages)
        if (live.systemDigest !== undefined && live.systemDigest !== currentSystem) {
          live.systemDigest = currentSystem
          log?.info(
            'antigravity-acp: 系统提示消息已刷新，本轮仍复用原 ACP 会话；'
            + '新系统提示从下一个新会话开始生效',
          )
        }
        if (check.deltaStartIndex !== undefined) {
          log?.info(
            `antigravity-acp: 检测到历史注入消息已退休（offset ${live.sentCount} → ${check.deltaStartIndex}），`
            + '已按主干原位对齐复用原 ACP 会话（免冷重放）',
          )
        }
        return {
          kind: 'reuse',
          live,
          needsConfigUpdate: check.needsConfigUpdate,
          ...(check.deltaStartIndex === undefined ? {} : { deltaStartIndex: check.deltaStartIndex }),
        }
      }
      // 链路已断或桥作用域失效：清内存句柄但保留磁盘映射，转入 resume 路径。
      this.#live.delete(key)
    }

    // 2. 没有历史的新对话直接开新会话
    if (!hasPriorHistory) {
      this.#recoverableFreshResets.delete(key)
      return { kind: 'reset-fresh', reason: '新对话首次请求' }
    }

    // 2.5 上一轮因新建会话首轮失败或连续上游失败主动丢弃了废 ACP 会话：允许干净重开，避免复用毒丸会话或误判不可恢复。
    if (this.#recoverableFreshResets.delete(key)) {
      return { kind: 'reset-fresh', reason: '上一轮失效的 ACP 会话已清理，按全新会话重试' }
    }

    // 3. 有历史：尝试从磁盘映射恢复（分叉会话无自身映射时优先尝试 `session/fork` 父会话）
    const tryForkFromParent = async (): Promise<SessionDecision | undefined> => {
      if (!isSeededSession || !parentKey || parentKey === key) return undefined
      const parentLive = this.#live.get(parentKey)
      if (
        parentLive
        && currentAccountId !== undefined
        && parentLive.accountId === currentAccountId
        && currentAccountRevision !== undefined
        && parentLive.accountRevision !== undefined
        && parentLive.accountRevision !== currentAccountRevision
      ) {
        return undefined
      }
      const parentRecord: EvaluatedRecord | undefined = parentLive ?? (await this.#store?.get(parentKey))
      if (!parentRecord) return undefined
      const parentCheck = evaluateRecordContinuity(parentRecord, options, effectiveCwd, currentAccountId)
      if (!parentCheck.ok) return undefined
      return {
        kind: 'fork',
        parentKey,
        parentEntry: parentRecord,
        needsConfigUpdate: parentCheck.needsConfigUpdate,
        ...(parentCheck.deltaStartIndex === undefined ? {} : { deltaStartIndex: parentCheck.deltaStartIndex }),
      }
    }

    if (!resumeEnabled) {
      const existing = await this.#store?.get(key)
      if (isSeededSession && !existing) {
        const forkDecision = await tryForkFromParent()
        if (forkDecision) return forkDecision
        return { kind: 'reset-fresh', reason: '分叉会话首次接入 ACP，按新会话开始（历史保留）' }
      }
      this.#store?.delete(key)
      return { kind: 'unrecoverable', reason: 'resumeSessions 未开启' }
    }
    const entry = await this.#store?.get(key)
    if (!entry) {
      if (isSeededSession) {
        const forkDecision = await tryForkFromParent()
        if (forkDecision) return forkDecision
        return { kind: 'reset-fresh', reason: '分叉会话首次接入 ACP，按新会话开始（历史保留）' }
      }
      if (lastAssistantForeign) {
        return { kind: 'reset-fresh', reason: '从其它 provider 切回且缺少会话映射，按新会话继续（历史保留）' }
      }
      return { kind: 'unrecoverable', reason: '没有可用的会话映射' }
    }
    const check = evaluateRecordContinuity(entry, options, effectiveCwd, currentAccountId)
    if (!check.ok) {
      if (check.kind === 'reset-fresh') {
        this.markResetPending(key, { entry })
        await this.#store?.flush()
      }
      return { kind: check.kind, reason: check.reason }
    }
    if (check.deltaStartIndex !== undefined) {
      log?.info(
        `antigravity-acp: 检测到历史注入消息已退休（offset ${entry.sentCount} → ${check.deltaStartIndex}），`
        + '将按主干原位对齐 session/resume（免冷重放）',
      )
    }
    return {
      kind: 'resume',
      entry,
      needsConfigUpdate: check.needsConfigUpdate,
      ...(check.deltaStartIndex === undefined ? {} : { deltaStartIndex: check.deltaStartIndex }),
    }
  }

  registerNew(input: {
    key: string
    sessionId: string
    link: AgentLink
    cwd?: string
    options: GenerateOptions
    systemViaMeta: boolean
    configOptions?: readonly SessionConfigOption[]
    accountId?: string
    accountRevision?: number
  }): LiveSession {
    this.#recoverableFreshResets.delete(input.key)
    const core = coreMessages(input.options.messages)
    const live: LiveSession = {
      key: input.key,
      sessionId: input.sessionId,
      link: input.link,
      cwd: input.cwd ?? this.#cwd,
      sentCount: input.options.messages.length,
      sentHash: prefixHash(input.options.messages),
      coreSentCount: core.length,
      coreSentHash: corePrefixHash(input.options.messages),
      coreSkeletonHash: coreSkeletonPrefixHash(input.options.messages),
      sentDeveloperDigests: developerMessageDigests(input.options.messages),
      sentMessages: [...input.options.messages],
      route: routeFingerprint(input.options),
      routeBase: routeBaseFingerprint(input.options),
      routeSystem: routeSystemFingerprint(input.options),
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      ...(input.accountId === undefined ? {} : { accountId: input.accountId }),
      ...(input.accountRevision === undefined ? {} : { accountRevision: input.accountRevision }),
      usesTools: (input.options.tools?.length ?? 0) > 0,
      toolsDigest: toolsDigest(input.options.tools),
      systemDigest: systemMessagesDigest(input.options.messages),
      systemViaMeta: input.systemViaMeta,
      ...(input.configOptions ? { configOptions: input.configOptions } : {}),
    }
    this.#live.set(input.key, live)
    return live
  }

  registerResumed(input: {
    key: string
    entry: SessionMapEntry
    link: AgentLink
    usesTools: boolean
    route?: string
    routeBase?: string
    routeSystem?: string
    configOptions?: readonly SessionConfigOption[]
    systemDigest?: string
    accountId?: string
    accountRevision?: number
  }): LiveSession {
    this.#recoverableFreshResets.delete(input.key)
    const resolvedAccountId = input.entry.accountId ?? input.accountId
    const resolvedRoute = input.route ?? input.entry.route
    const resolvedRouteBase = input.routeBase ?? input.entry.routeBase
    const resolvedRouteSystem = input.routeSystem ?? input.entry.routeSystem
    const live: LiveSession = {
      key: input.key,
      sessionId: input.entry.sessionId,
      link: input.link,
      cwd: input.entry.cwd,
      sentCount: input.entry.sentCount,
      sentHash: input.entry.sentHash,
      ...(input.entry.coreSentCount === undefined ? {} : { coreSentCount: input.entry.coreSentCount }),
      ...(input.entry.coreSentHash === undefined ? {} : { coreSentHash: input.entry.coreSentHash }),
      ...(input.entry.coreSkeletonHash === undefined ? {} : { coreSkeletonHash: input.entry.coreSkeletonHash }),
      ...(input.entry.sentDeveloperDigests === undefined ? {} : { sentDeveloperDigests: [...input.entry.sentDeveloperDigests] }),
      outputHash: input.entry.outputHash,
      route: resolvedRoute,
      ...(resolvedRouteBase === undefined ? {} : { routeBase: resolvedRouteBase }),
      ...(resolvedRouteSystem === undefined ? {} : { routeSystem: resolvedRouteSystem }),
      routeVersion: input.entry.routeVersion,
      ...(resolvedAccountId === undefined ? {} : { accountId: resolvedAccountId }),
      ...(input.accountRevision === undefined ? {} : { accountRevision: input.accountRevision }),
      usesTools: input.usesTools,
      ...(input.systemDigest === undefined ? {} : { systemDigest: input.systemDigest }),
      systemViaMeta: true,
      ...(input.configOptions ? { configOptions: input.configOptions } : {}),
      ...(input.entry.cancelled === true ? { cancelled: true } : {}),
      ...(warmContextTokensFromRecord(input.entry) !== undefined
        ? { lastContextTokens: warmContextTokensFromRecord(input.entry)! }
        : {}),
    }
    this.#live.set(input.key, live)
    return live
  }

  registerForked(input: {
    key: string
    sessionId: string
    parentEntry: EvaluatedRecord
    link: AgentLink
    cwd?: string
    usesTools: boolean
    route: string
    routeBase: string
    routeSystem: string
    configOptions?: readonly SessionConfigOption[]
    systemDigest?: string
    accountId?: string
    accountRevision?: number
  }): LiveSession {
    this.#recoverableFreshResets.delete(input.key)
    const resolvedAccountId = input.parentEntry.accountId ?? input.accountId
    const live: LiveSession = {
      key: input.key,
      sessionId: input.sessionId,
      link: input.link,
      cwd: input.cwd ?? input.parentEntry.cwd,
      sentCount: input.parentEntry.sentCount,
      sentHash: input.parentEntry.sentHash,
      ...(input.parentEntry.coreSentCount === undefined ? {} : { coreSentCount: input.parentEntry.coreSentCount }),
      ...(input.parentEntry.coreSentHash === undefined ? {} : { coreSentHash: input.parentEntry.coreSentHash }),
      ...(input.parentEntry.coreSkeletonHash === undefined ? {} : { coreSkeletonHash: input.parentEntry.coreSkeletonHash }),
      ...(input.parentEntry.sentDeveloperDigests === undefined ? {} : { sentDeveloperDigests: [...input.parentEntry.sentDeveloperDigests] }),
      ...(input.parentEntry.sentMessages === undefined ? {} : { sentMessages: [...input.parentEntry.sentMessages] }),
      ...(input.parentEntry.outputHash === undefined ? {} : { outputHash: input.parentEntry.outputHash }),
      route: input.route,
      routeBase: input.routeBase,
      routeSystem: input.routeSystem,
      routeVersion: ROUTE_FINGERPRINT_VERSION,
      ...(resolvedAccountId === undefined ? {} : { accountId: resolvedAccountId }),
      ...(input.accountRevision === undefined ? {} : { accountRevision: input.accountRevision }),
      usesTools: input.usesTools,
      ...(input.systemDigest === undefined ? {} : { systemDigest: input.systemDigest }),
      systemViaMeta: true,
      ...(input.configOptions ? { configOptions: input.configOptions } : {}),
      ...(input.parentEntry.cancelled === true ? { cancelled: true } : {}),
      ...(warmContextTokensFromRecord(input.parentEntry) !== undefined
        ? { lastContextTokens: warmContextTokensFromRecord(input.parentEntry)! }
        : {}),
    }
    this.#live.set(input.key, live)
    return live
  }

  /** 原位 `session/set_config_option` 切换模型或思考档位成功后，同步内存句柄的路由指纹与配置快照。 */
  updateLiveRoute(
    live: LiveSession,
    options: GenerateOptions,
    configOptions?: readonly SessionConfigOption[],
  ): void {
    live.route = routeFingerprint(options)
    live.routeBase = routeBaseFingerprint(options)
    live.routeSystem = routeSystemFingerprint(options)
    if (configOptions !== undefined) live.configOptions = configOptions
    delete live.configDirty
  }

  /** 标记指定共享链路上的内存会话需在下次复用前强制重发 `session/set_config_option`。 */
  markLinkConfigDirty(link: AgentLink): number {
    let count = 0
    for (const item of this.#live.values()) {
      if (item.link === link) {
        item.configDirty = true
        count += 1
      }
    }
    return count
  }

  /** 当某次 `session/new` / `session/resume` 返回的模型列表不再包含某活跃会话所选模型时，标记其需强制校准配置。 */
  markLinkConfigDirtyIfModelMissing(
    link: AgentLink,
    advertised: readonly SessionConfigOption[] | null | undefined,
  ): number {
    const selector = findModelSelector(advertised)
    if (!selector || selector.options.length === 0) return 0
    const available = new Set(selector.options.map((opt) => opt.value))
    let count = 0
    for (const item of this.#live.values()) {
      if (item.link !== link) continue
      const activeModel = findModelSelector(item.configOptions)?.currentValue
      if (activeModel && !available.has(activeModel)) {
        item.configDirty = true
        count += 1
      }
    }
    return count
  }

  /**
   * 在 prompt 发出前将磁盘映射标记为 `inFlight: true` 并刷盘。
   */
  async markInFlightBeforePrompt(live: LiveSession): Promise<void> {
    delete live.cancelled
    live.inFlight = true
    if (!this.#store) return
    this.#store.set(live.key, {
      sessionId: live.sessionId,
      cwd: live.cwd,
      sentCount: live.sentCount,
      sentHash: live.sentHash,
      ...(live.coreSentCount !== undefined && live.coreSentHash !== undefined
        ? { coreSentCount: live.coreSentCount, coreSentHash: live.coreSentHash }
        : {}),
      ...(live.coreSentCount !== undefined && live.coreSkeletonHash !== undefined
        ? { coreSkeletonHash: live.coreSkeletonHash }
        : {}),
      ...(live.sentDeveloperDigests === undefined ? {} : { sentDeveloperDigests: [...live.sentDeveloperDigests] }),
      outputHash: live.outputHash ?? outputHash([]),
      route: live.route,
      ...(live.routeBase === undefined ? {} : { routeBase: live.routeBase }),
      ...(live.routeSystem === undefined ? {} : { routeSystem: live.routeSystem }),
      routeVersion: live.routeVersion,
      ...(live.accountId === undefined ? {} : { accountId: live.accountId }),
      updatedAt: Date.now(),
      ...(live.lastContextTokens !== undefined && live.lastContextTokens > 0
        ? { lastContextTokens: live.lastContextTokens }
        : {}),
      inFlight: true,
    })
    await this.#store.flush()
  }

  /** 读取内存或持久化表中的 ACP sessionId（供 `#runNewRound` 在 `decide()` 之前等待挂起的取消与卸载收尾）。 */
  async peekSessionId(key: string): Promise<string | undefined> {
    const live = this.#live.get(key)
    if (live) return live.sessionId
    const entry = await this.#store?.get(key)
    return entry?.sessionId
  }

  /**
   * 仅当持久化表仍指向同一 `expectedSessionId` 且内存尚未建立新会话时回写快照：
   * 供 `releaseConversation` 在 `pendingCancel` 正常结清后将磁盘 `inFlight: true` 翻为 `cancelled: true`，
   * 或在 `-32002` 会话不存在时标记 `resetPending: true`。
   */
  async finalizeReleasedCancel(
    key: string,
    expectedSessionId: string,
    live: LiveSession,
    options?: { deleteIfMissingOnPeer?: boolean },
  ): Promise<void> {
    if (!this.#store || this.#live.has(key)) return
    const current = await this.#store.get(key)
    if (!current || current.sessionId !== expectedSessionId) return
    if (options?.deleteIfMissingOnPeer) {
      const { inFlight: _ignored, ...rest } = current
      this.#store.set(key, {
        ...rest,
        resetPending: true,
        updatedAt: Math.max(Date.now(), current.updatedAt + 1),
      })
      return
    }
    const entry = this.snapshotEntry(live)
    if (!entry) return
    this.#store.set(key, entry)
  }

  /** 回合完成、取消或干净失败后推进已发送游标并落盘；异常/不可复用失败时保留磁盘 `inFlight` 供自愈。 */
  advance(
    live: LiveSession,
    options: GenerateOptions,
    emitted: readonly ContentBlock[],
    promptSettled: boolean,
    outcome: TurnDeliveryOutcome,
    advanceOptions?: { allowFreshRetry?: boolean },
  ): void {
    if (this.#live.get(live.key) !== live) return
    if (outcome === 'failed') {
      // 保留磁盘中已由 markInFlightBeforePrompt 写入的 inFlight: true（不 deletePersisted），
      // 既防止毒丸会话被复用，又确保跨进程重启后仍可通过 inFlight: true 触发 reset-fresh 自愈。
      this.drop(live.key, false, { allowFreshRetry: advanceOptions?.allowFreshRetry })
      return
    }
    if (promptSettled) delete live.inFlight
    live.sentCount = options.messages.length
    live.sentHash = prefixHash(options.messages)
    live.coreSentCount = coreMessages(options.messages).length
    live.coreSentHash = corePrefixHash(options.messages)
    live.coreSkeletonHash = coreSkeletonPrefixHash(options.messages)
    live.sentDeveloperDigests = developerMessageDigests(options.messages)
    live.sentMessages = [...options.messages]
    live.outputHash = outputHash(emitted)
    live.systemDigest = systemMessagesDigest(options.messages)
    if (outcome === 'cancelled') {
      live.cancelled = true
    } else if (promptSettled) {
      delete live.cancelled
      delete live.consecutiveErrors
      this.#recoverableFreshResets.delete(live.key)
    }
    if (promptSettled) this.persist(live)
  }

  markCancelled(sessionId: string, promptSettled: boolean): void {
    const live = this.findBySessionId(sessionId)
    if (!live) return
    live.cancelled = true
    if (promptSettled) {
      delete live.inFlight
      this.persist(live)
    }
  }

  persist(live: LiveSession): void {
    if (!this.#store) return
    const entry = this.snapshotEntry(live)
    if (!entry) return
    this.#store.set(live.key, entry)
  }

  /** 将内存活会话快照为可持久化 / 可跨进程 `session/resume` 接续的映射条目。 */
  snapshotEntry(live: LiveSession): SessionMapEntry | undefined {
    const hash = live.outputHash ?? (live.cancelled === true ? outputHash([]) : undefined)
    if (hash === undefined) return undefined
    return {
      sessionId: live.sessionId,
      cwd: live.cwd,
      sentCount: live.sentCount,
      sentHash: live.sentHash,
      ...(live.coreSentCount !== undefined && live.coreSentHash !== undefined
        ? { coreSentCount: live.coreSentCount, coreSentHash: live.coreSentHash }
        : {}),
      ...(live.coreSentCount !== undefined && live.coreSkeletonHash !== undefined
        ? { coreSkeletonHash: live.coreSkeletonHash }
        : {}),
      ...(live.sentDeveloperDigests === undefined ? {} : { sentDeveloperDigests: [...live.sentDeveloperDigests] }),
      outputHash: hash,
      route: live.route,
      ...(live.routeBase === undefined ? {} : { routeBase: live.routeBase }),
      ...(live.routeSystem === undefined ? {} : { routeSystem: live.routeSystem }),
      routeVersion: live.routeVersion,
      ...(live.accountId === undefined ? {} : { accountId: live.accountId }),
      updatedAt: Date.now(),
      ...(live.lastContextTokens !== undefined && live.lastContextTokens > 0
        ? { lastContextTokens: live.lastContextTokens }
        : {}),
      ...(live.cancelled === true ? { cancelled: true } : {}),
    }
  }

  /** 丢弃内存句柄；`deletePersisted=true` 时同步删磁盘映射。 */
  drop(key: string, deletePersisted: boolean, options?: { allowFreshRetry?: boolean }): LiveSession | undefined {
    const live = this.#live.get(key)
    this.#live.delete(key)
    if (deletePersisted) this.#store?.delete(key)
    if (options?.allowFreshRetry === true) this.#recoverableFreshResets.add(key)
    else this.#recoverableFreshResets.delete(key)
    return live
  }

  /** 链路异常断连：清掉该链接上的所有内存句柄，但保留磁盘映射以便后续 resume。 */
  evictForLink(link: AgentLink): LiveSession[] {
    const evicted: LiveSession[] = []
    for (const [key, live] of this.#live) {
      if (live.link === link) {
        this.#live.delete(key)
        evicted.push(live)
      }
    }
    return evicted
  }

  clearMemory(): LiveSession[] {
    const all = [...this.#live.values()]
    this.#live.clear()
    this.#recoverableFreshResets.clear()
    return all
  }
}
