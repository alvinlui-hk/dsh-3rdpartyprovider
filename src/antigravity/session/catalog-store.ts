/**
 * 全局唯一的模型目录与元数据仓库（取代各 worker 各自存一份再广播同步的设计）。
 *
 * 职责：
 * - 只观测，不自造：模型来自 ACP `session/new` / `config_option_update` 观测（或同版本磁盘缓存）
 *   与官方只读 `agy models` 清单并集；
 * - 按模型维度隔离 `thought_level` 档位元数据；精确 ACP 选择器优先于目录标注；
 * - 统一管理实测上下文窗口容量与图像输入能力；
 * - 统一应用 `hiddenModels` 过滤，对设置页提供未过滤的完整行。
 */
import { readFile } from 'node:fs/promises'
import { join } from 'node:path'
import { ReasoningEffortId } from '@deepseek-ai/dsh-llm'
import type { LlmModelInfo, LlmModelReasoningInfo, LlmResolvedModelInfo } from '@deepseek-ai/dsh-llm'
import type { SessionConfigOption } from '@agentclientprotocol/sdk'
import { canonicalHiddenModels } from '../shared/model-groups.js'
import { PROVIDER_ID } from '../shared/rpc-contract.js'
import { writeAtomicJson } from '../storage/atomic-json.js'
import { findModelSelector, findThoughtLevelSelector } from './model-router.js'
import type { ThoughtLevelSelector } from './model-router.js'
import { foldCliModelFamilies } from '../runtime/agy-cli.js'
import type { CliModelEntry } from '../runtime/agy-cli.js'

const CATALOG_CACHE_FORMAT = 3
const CATALOG_FILE = 'catalog.json'

export interface CatalogModelEntry {
  id: string
  name: string
  description?: string
  contextWindow?: number
}

export interface CachedThoughtLevel {
  configId: string
  options: Array<{ value: string; name: string; description?: string }>
  currentValue?: string
}

interface CatalogCacheFile {
  format: number
  models: CatalogModelEntry[]
  thoughtLevel?: CachedThoughtLevel
  modelThoughtLevels?: Record<string, CachedThoughtLevel>
  acpFamilyTiers?: Record<string, string[]>
}

export interface SessionAvailableModel {
  readonly modelId: string
  readonly name?: string
  readonly description?: string
}

export interface SessionModelsContainer {
  readonly models?: {
    readonly availableModels?: readonly SessionAvailableModel[] | null
  } | null
  readonly availableModels?: readonly SessionAvailableModel[] | null
}

export interface CatalogStoreOptions {
  cacheDir?: string
  readHiddenModels?: () => readonly string[] | undefined
  canReadImages?: () => boolean
  loadCliModels?: (force?: boolean) => Promise<readonly CliModelEntry[]>
  /** True only for a live managed ACP link with the verified override and version. */
  hasExtendedContext?: () => boolean
  onCatalogChanged?: () => void
  log?: { info?(message: string): void; warn(message: string, error?: unknown): void }
}

const EFFORT_ORDER = ['low', 'medium', 'high', 'xhigh', 'max'] as const
const TIER_LABELS: Record<string, string> = {
  low: 'Low',
  medium: 'Medium',
  high: 'High',
  xhigh: 'Extra High',
  max: 'Max',
}

/**
 * `agy acp` 内部对标称 1M 的 Gemini 固定在 `512,000` 触发静默 `CORTEX_STEP_TYPE_CHECKPOINT` 重置。
 * 对外上报给 DSH 的 `contextWindow` 统一按该真实红线封顶（不影响 Claude 200K / 128K 等更小窗口，
 * 同时 `catalog.json` 仍保留上游原始观测值）。
 */
export const AGY_ACP_EFFECTIVE_MAX_CONTEXT_WINDOW = 512_000

function extendedContextLimitFor(modelId: string): number | undefined {
  // Upstream v3.0.3's exact policy; these are effective input limits, not nominal capacity.
  // Unknown IDs (including gateway aliases) keep the conservative legacy policy.
  switch (modelId) {
    case 'gemini-pro-orchestrator-argon': return 983_040
    case 'claude-opus-5-5':
    case 'claude-sonnet-5-5': return 872_000
    case 'gemini-4-neon':
    case 'gemini-4-carbon':
    case 'gemini-4-hydrogen':
    case 'gemini-helium':
    case 'gemini-pro-orchestrator':
    case 'gemini-pro-orchestrator-neon': return 786_432
    default: return undefined
  }
}

const DEFAULT_GEMINI_CONTEXT_WINDOW = AGY_ACP_EFFECTIVE_MAX_CONTEXT_WINDOW
const DEFAULT_CLAUDE_CONTEXT_WINDOW = 200_000
const DEFAULT_FALLBACK_CONTEXT_WINDOW = 128_000

/**
 * 尚未拿到真实会话 `usage_update.size` 前的保守默认上下文窗口，避免已有会话首次切入
 * Antigravity 模型时被 DSH `compaction-basic` 的 `no context capacity` 检查直接阻断。
 * 仅作内存兜底，绝不写入 `catalog.json`；一旦收到上游实测值即被精确覆盖。
 */
export function defaultContextWindowFor(modelId: string): number {
  if (/gemini/i.test(modelId)) return DEFAULT_GEMINI_CONTEXT_WINDOW
  if (/claude/i.test(modelId)) return DEFAULT_CLAUDE_CONTEXT_WINDOW
  return DEFAULT_FALLBACK_CONTEXT_WINDOW
}

function effortRank(id: string): number {
  const index = (EFFORT_ORDER as readonly string[]).indexOf(id)
  return index === -1 ? EFFORT_ORDER.length : index
}

/**
 * 非权威观测时要保留的 `currentValue`：只在它仍是这个模型声明的档位时才留下。
 * 指向未声明档位的默认值会被 DSH 判为非法元数据，整条模型不可用。
 */
function keepDeclared(
  current: string | undefined,
  options: readonly { value: string }[],
): string | undefined {
  if (current === undefined) return undefined
  return options.some((opt) => opt.value === current) ? current : undefined
}

function serializeThoughtLevel(selector: ThoughtLevelSelector): CachedThoughtLevel {
  return {
    configId: selector.configId,
    options: selector.options.map((opt) => ({
      value: opt.value,
      name: opt.name,
      ...(opt.description ? { description: opt.description } : {}),
    })),
    ...(selector.currentValue ? { currentValue: selector.currentValue } : {}),
  }
}

export class CatalogStore {
  #acpModels = new Map<string, CatalogModelEntry>()
  #acpFamilyTiers = new Map<string, readonly string[]>()
  #liveAcpTierIds = new Set<string>()
  #cliModels = new Map<string, CatalogModelEntry>()
  #cliFamilyTiers = new Map<string, readonly string[]>()
  #contextWindows = new Map<string, number>()
  #thoughtLevel: ThoughtLevelSelector | undefined
  #modelThoughtLevels = new Map<string, ThoughtLevelSelector>()
  #liveThoughtIds = new Set<string>()
  #imageSupported: boolean | undefined
  #cacheLoaded = false
  #hasDiskCache = false
  #initialCliUnionDone = false
  #cacheLoading: Promise<void> | undefined
  #cliRefreshing: Promise<void> | undefined
  #cliRefreshForced = false
  #cliEpoch = 0
  /** 检测到 ACP 模型目录收缩或磁盘缓存疑似残缺时置位，促使 `listAllModels` 触发 CLI 补齐。 */
  #catalogShrinkDetected = false
  #writes: Promise<void> = Promise.resolve()
  readonly #options: CatalogStoreOptions

  constructor(options: CatalogStoreOptions = {}) {
    this.#options = options
  }

  get imageSupported(): boolean | undefined {
    return this.#imageSupported
  }

  setImageSupported(supported: boolean): void {
    if (this.#imageSupported === supported) return
    this.#imageSupported = supported
    this.#options.onCatalogChanged?.()
  }

  get shrinkDetected(): boolean {
    return this.#catalogShrinkDetected
  }

  /** Invalidate any late or shared model probe from the previous account/binary. */
  get discoveryEpoch(): number {
    return this.#cliEpoch
  }

  clearCliModels(): void {
    this.#cliEpoch += 1
    this.#cliRefreshing = undefined
    this.#cliRefreshForced = false
    this.#initialCliUnionDone = false
    if (this.#cliModels.size === 0 && this.#cliFamilyTiers.size === 0) return
    this.#cliModels.clear()
    this.#cliFamilyTiers.clear()
  }

  /**
   * 切换活跃账号时清空上一账号的 ACP 被动模型观测与 CLI 模型清单，
   * 保留已实测的 `contextWindows` 与思考档位偏好，避免账号 A 的套餐专属模型在账号 B 下误报目录收缩。
   */
  resetForAccountChange(): void {
    this.clearCliModels()
    this.#acpModels.clear()
    this.#acpFamilyTiers.clear()
    this.#liveAcpTierIds.clear()
    this.#liveThoughtIds.clear()
    this.#catalogShrinkDetected = false
  }

  noteContextWindow(modelId: string, size: number): void {
    if (!modelId || !Number.isFinite(size) || size <= 0) return
    const rounded = Math.trunc(size)
    if (this.#contextWindows.get(modelId) === rounded) return
    this.#contextWindows.set(modelId, rounded)
    const existing = this.#acpModels.get(modelId)
    if (existing) existing.contextWindow = rounded
    this.#enqueueSave()
    this.#options.onCatalogChanged?.()
  }

  /**
   * 吸收一次 agent `session/new` / `set_config_option` / `config_option_update` 返回的 configOptions。
   *
   * - `currentValue`（思考档位）会成为模型元数据的 `defaultEffort`，**只有聊天会话有权写它**
   *   （标题 / 压缩 / 探针等 `authoritative: false` 观测只学选项表、保留已有 `currentValue`）。
   * - 同时按 `modelSelector.currentValue` 分模型记录 `#modelThoughtLevels`，彻底避免
   *   Hydrogen/Neon 的 `xhigh` 串台到 Carbon/Claude 或被低档位模型覆盖。
   */
  observeConfigOptions(
    configOptions: readonly SessionConfigOption[] | null | undefined,
    options?: { readonly authoritative?: boolean; readonly modelId?: string; readonly allowShrink?: boolean },
  ): boolean {
    if (!configOptions?.length) return false
    const authoritative = options?.authoritative !== false
    let changed = false

    const modelSelector = findModelSelector(configOptions)
    if (modelSelector && modelSelector.options.length > 0) {
      const next = new Map<string, CatalogModelEntry>()
      for (const opt of modelSelector.options) {
        const prevWindow = this.#contextWindows.get(opt.value)
        next.set(opt.value, {
          id: opt.value,
          name: opt.name,
          ...(opt.description ? { description: opt.description } : {}),
          ...(prevWindow === undefined ? {} : { contextWindow: prevWindow }),
        })
      }
      const missingIds: string[] = []
      for (const id of this.#acpModels.keys()) {
        if (!next.has(id)) missingIds.push(id)
      }
      if (missingIds.length > 0 && options?.allowShrink !== true) {
        // 防止上游常驻 ACP 进程瞬时拉取残缺目录后覆盖整表并持久化到 `catalog.json`（Issue #15）：
        // 被动 ACP 观测发生收缩时保留既有条目，仅合并新增或更新已有条目元数据。
        this.#catalogShrinkDetected = true
        this.#options.log?.warn(
          `antigravity-acp: 观测到 ACP 模型目录收缩（${this.#acpModels.size} → ${next.size}，缺失 ${missingIds.join(', ')}），`
          + '已保留既有目录缓存并拒绝降级覆盖',
        )
        const merged = new Map(this.#acpModels)
        for (const [id, entry] of next) merged.set(id, entry)
        if (!sameModelMap(this.#acpModels, merged)) {
          this.#acpModels = merged
          changed = true
        }
      } else {
        if (!sameModelMap(this.#acpModels, next)) {
          this.#acpModels = next
          changed = true
        }
      }
    }

    const activeModelId = modelSelector?.currentValue ?? options?.modelId
    const thought = findThoughtLevelSelector(configOptions)
    if (thought) {
      // 1. 按模型维度精准记录该模型声明的 thought_level
      if (activeModelId) {
        if (!this.#liveThoughtIds.has(activeModelId)) {
          this.#liveThoughtIds.add(activeModelId)
          changed = true
        }
        const prevModel = this.#modelThoughtLevels.get(activeModelId)
        const modelCurrent = authoritative
          ? thought.currentValue
          : keepDeclared(prevModel?.currentValue, thought.options)
        const nextModel: ThoughtLevelSelector = {
          configId: thought.configId,
          options: thought.options,
          ...(modelCurrent === undefined ? {} : { currentValue: modelCurrent }),
        }
        if (JSON.stringify(prevModel ?? null) !== JSON.stringify(nextModel)) {
          this.#modelThoughtLevels.set(activeModelId, nextModel)
          changed = true
        }
      }

      // 2. 保留旧版缓存字段，当前模型路由不再跨模型使用它。
      const fallbackCurrent = authoritative
        ? thought.currentValue
        : keepDeclared(this.#thoughtLevel?.currentValue, thought.options)
      const nextFallback: ThoughtLevelSelector = {
        configId: thought.configId,
        options: thought.options,
        ...(fallbackCurrent === undefined ? {} : { currentValue: fallbackCurrent }),
      }
      if (JSON.stringify(this.#thoughtLevel ?? null) !== JSON.stringify(nextFallback)) {
        this.#thoughtLevel = nextFallback
        changed = true
      }
    }

    if (changed) {
      this.#enqueueSave()
      this.#options.onCatalogChanged?.()
    }
    return changed
  }

  /**
   * 吸收 ACP `session/new` 或 `session/resume` 响应里附带的 `models.availableModels`
   *（含带 `-low/-medium/-high/-xhigh` 后缀的完整模型组合），直接折叠得到各家族精确的
   * `thought_level` 档位清单，无需额外部署或调用 `agy models` CLI 子进程。
   */
  observeAvailableModels(
    source: SessionModelsContainer | unknown,
    options?: { readonly allowShrink?: boolean },
  ): boolean {
    if (!source || typeof source !== 'object') return false
    const container = source as SessionModelsContainer
    const rawList = Array.isArray(container.availableModels)
      ? container.availableModels
      : Array.isArray(container.models?.availableModels)
        ? container.models.availableModels
        : undefined
    if (!rawList || rawList.length === 0) return false

    const entries: CliModelEntry[] = []
    for (const item of rawList) {
      if (!item || typeof item !== 'object') continue
      const modelId = typeof item.modelId === 'string' ? item.modelId.trim() : ''
      if (!modelId) continue
      const name = typeof item.name === 'string' && item.name.trim().length > 0 ? item.name.trim() : modelId
      entries.push({ id: modelId, name })
    }
    if (entries.length === 0) return false

    const folded = foldCliModelFamilies(entries)
    const nextTiers = new Map<string, readonly string[]>()
    let modelsChanged = false
    for (const row of folded) {
      if (row.tiers !== undefined) nextTiers.set(row.id, [...row.tiers])
      if (!this.#acpModels.has(row.id)) {
        const prevWindow = this.#contextWindows.get(row.id)
        this.#acpModels.set(row.id, {
          id: row.id,
          name: row.name,
          ...(prevWindow === undefined ? {} : { contextWindow: prevWindow }),
        })
        modelsChanged = true
      }
    }

    const effectiveTiers = options?.allowShrink === true
      ? nextTiers
      : new Map<string, readonly string[]>([...this.#acpFamilyTiers, ...nextTiers])
    let sourceChanged = false
    if (options?.allowShrink === true) {
      for (const modelId of this.#liveAcpTierIds) {
        if (!nextTiers.has(modelId)) sourceChanged = this.#liveAcpTierIds.delete(modelId) || sourceChanged
      }
    }
    for (const modelId of nextTiers.keys()) {
      if (!this.#liveAcpTierIds.has(modelId)) {
        this.#liveAcpTierIds.add(modelId)
        sourceChanged = true
      }
    }
    const tiersChanged = !sameTiersMap(this.#acpFamilyTiers, effectiveTiers)
    if (tiersChanged) this.#acpFamilyTiers = effectiveTiers
    if (modelsChanged || tiersChanged || sourceChanged) {
      this.#enqueueSave()
      this.#options.onCatalogChanged?.()
      return true
    }
    return false
  }

  /** 等待所有排队的目录缓存落盘完成。 */
  async flush(): Promise<void> {
    await this.#writes
  }

  /**
   * 刷新 CLI 只读清单（用于补齐 ACP 尚未观测到的模型以及每个家族的实际思考档位）。
   *
   * 单飞：DSH 构建模型目录时会对每个模型并发调用 `resolveModel`，而首次刷新期间
   * `#cliModels` 仍为空，若不共享在途 Promise，每个调用方都会各自拉起一个
   * `agy models` 子进程（数百 MiB 级的原生二进制），在启动瞬间并发几十个。
   *
   * 世代守卫：`clearCliModels()`（切账号 / 改 `agyCliPath`）会递增 `#cliEpoch` 并分离
   * 在途指针，确保旧刷新返回时既不脏写回状态，也不误清掉新刷新的在途句柄。
   */
  async refreshCliModels(force = false): Promise<void> {
    if (!this.#options.loadCliModels) return
    if (!force && this.#cliModels.size > 0) return
    const epoch = this.#cliEpoch
    let inflight = this.#cliRefreshing
    if (inflight && force && !this.#cliRefreshForced) {
      await inflight
      if (epoch === this.#cliEpoch) await this.refreshCliModels(true)
      return
    }
    if (!inflight) {
      this.#cliRefreshForced = force
      let run!: Promise<void>
      run = (async () => {
        let changed = false
        try {
          changed = await this.#loadCliModels(force, epoch)
        } finally {
          if (this.#cliRefreshing === run) {
            this.#cliRefreshing = undefined
            this.#cliRefreshForced = false
          }
        }
        if (changed && epoch === this.#cliEpoch) this.#options.onCatalogChanged?.()
      })()
      this.#cliRefreshing = run
      inflight = run
    }
    await inflight
  }

  async #loadCliModels(force: boolean, epoch: number): Promise<boolean> {
    const loadCliModels = this.#options.loadCliModels
    if (!loadCliModels) return false
    try {
      const rows = await loadCliModels(force)
      if (epoch !== this.#cliEpoch) return false
      const next = new Map<string, CatalogModelEntry>()
      const nextTiers = new Map<string, readonly string[]>()
      for (const row of rows) {
        next.set(row.id, { id: row.id, name: row.name })
        if (row.tiers !== undefined) nextTiers.set(row.id, [...row.tiers])
      }
      const tiersChanged = !sameTiersMap(this.#cliFamilyTiers, nextTiers)
      if (!sameModelMap(this.#cliModels, next) || tiersChanged) {
        this.#cliModels = next
        this.#cliFamilyTiers = nextTiers
        if (next.size > 0) this.#catalogShrinkDetected = false
        if (force && next.size > 0) {
          await this.#pruneRetiredAcpEntriesAgainstCli(next, epoch)
        }
        return true
      }
      if (next.size > 0) {
        this.#catalogShrinkDetected = false
        if (force) {
          return await this.#pruneRetiredAcpEntriesAgainstCli(next, epoch)
        }
      }
    } catch {
      // CLI 补齐失败不阻断目录读取。
    }
    return false
  }

  /**
   * 用户显式强制刷新（`agy models` 返回非空权威清单）时，收敛真正已下线的历史 ACP 缓存条目，
   * 避免防收缩保护把官方已退役的模型永久钉死在 `catalog.json` 中。
   */
  async #pruneRetiredAcpEntriesAgainstCli(cliModels: ReadonlyMap<string, CatalogModelEntry>, epoch: number): Promise<boolean> {
    await this.#ensureCacheLoaded()
    if (epoch !== this.#cliEpoch) return false
    let pruned = false
    for (const id of [...this.#acpModels.keys()]) {
      if (!cliModels.has(id)) {
        this.#acpModels.delete(id)
        pruned = true
      }
    }
    for (const id of [...this.#acpFamilyTiers.keys()]) {
      if (!cliModels.has(id)) {
        this.#acpFamilyTiers.delete(id)
        this.#liveAcpTierIds.delete(id)
        this.#modelThoughtLevels.delete(id)
        this.#liveThoughtIds.delete(id)
        pruned = true
      }
    }
    if (pruned) this.#enqueueSave()
    return pruned
  }

  /** 给 DSH 模型选择器的列表（已过滤 `hiddenModels`）。 */
  async listVisibleModels(provider = PROVIDER_ID): Promise<LlmModelInfo[]> {
    const all = await this.listAllModels(provider)
    const hidden = new Set(canonicalHiddenModels(this.#options.readHiddenModels?.()))
    return all.filter((model) => !hidden.has(model.id))
  }

  /** 给设置页展示的完整模型列表（不含隐藏过滤，以便重新启用）。 */
  async listAllModels(provider = PROVIDER_ID): Promise<LlmModelInfo[]> {
    await this.#ensureCacheLoaded()
    // Cold start with NO disk cache must union the official CLI list even when a session already
    // revealed some ACP models; otherwise the picker stays at the one model that session observed.
    // A warm disk cache is served as-is (upstream behaviour) until an explicit refresh or a detected
    // shrink, so startup does not spawn the CLI on every launch.
    const needsColdStartUnion =
      !this.#hasDiskCache && !this.#initialCliUnionDone && this.#options.loadCliModels !== undefined
    if (
      (this.#acpModels.size === 0 || this.#catalogShrinkDetected || needsColdStartUnion)
      && this.#cliModels.size === 0
    ) {
      this.#initialCliUnionDone = true
      await this.refreshCliModels(false)
    }
    const merged = new Map<string, CatalogModelEntry>()
    for (const [id, entry] of this.#acpModels) merged.set(id, entry)
    for (const [id, entry] of this.#cliModels) {
      if (!merged.has(id)) merged.set(id, entry)
    }
    const modalities = this.#inputModalities()
    return [...merged.values()].map((entry) => ({
      provider,
      id: entry.id,
      name: entry.name,
      ...(entry.description ? { description: entry.description } : {}),
      ...(modalities === undefined ? {} : { inputModalities: modalities }),
    }))
  }

  async resolveModel(provider: string, modelId: string, signal?: AbortSignal): Promise<LlmResolvedModelInfo> {
    signal?.throwIfAborted()
    await this.#ensureCacheLoaded()
    signal?.throwIfAborted()
    const knownFromAcp = this.#acpFamilyTiers.has(modelId)
    if (!knownFromAcp && this.#cliModels.size === 0 && this.#cliFamilyTiers.size === 0 && this.#options.loadCliModels) {
      await this.refreshCliModels(false)
      signal?.throwIfAborted()
    }
    const known = this.#acpModels.get(modelId) ?? this.#cliModels.get(modelId)
    const modalities = this.#inputModalities()
    const extendedLimit = this.#options.hasExtendedContext?.() ? extendedContextLimitFor(modelId) : undefined
    const rawContextWindow = this.#contextWindows.get(modelId)
      ?? known?.contextWindow
      ?? extendedLimit
      ?? defaultContextWindowFor(modelId)
    const contextWindow = Math.min(extendedLimit ?? AGY_ACP_EFFECTIVE_MAX_CONTEXT_WINDOW, rawContextWindow)
    const reasoning = this.#buildReasoningInfo(modelId)
    return {
      provider,
      id: modelId,
      name: known?.name ?? modelId,
      ...(known?.description ? { description: known.description } : {}),
      ...(modalities === undefined ? {} : { inputModalities: modalities }),
      context: { contextWindow },
      ...(reasoning ? { reasoning } : {}),
    }
  }

  #inputModalities(): readonly ('text' | 'image')[] | undefined {
    if (!(this.#options.canReadImages?.() ?? false)) return ['text']
    if (this.#imageSupported === undefined) return undefined
    return this.#imageSupported ? ['text', 'image'] : ['text']
  }

  #buildReasoningInfo(modelId: string): LlmModelReasoningInfo | undefined {
    const exact = this.#modelThoughtLevels.get(modelId)
    const acpTiers = this.#acpFamilyTiers.get(modelId)
    // Use a single source; an explicit empty ladder is authoritative too.
    const tiers = (this.#liveAcpTierIds.has(modelId) ? acpTiers : undefined) ?? this.#cliFamilyTiers.get(modelId)
    const selector = this.#liveThoughtIds.has(modelId) || tiers === undefined ? exact : undefined
    const options: ThoughtLevelSelector['options'] = selector?.options
      ?? (tiers ?? acpTiers ?? []).map((value) => ({ value, name: TIER_LABELS[value] ?? value }))
    const optionByValue = new Map(options.map((opt) => [opt.value, opt]))

    const efforts = [...optionByValue.values()]
      .sort((a, b) => effortRank(a.value) - effortRank(b.value))
      .map((opt) => ({
        id: ReasoningEffortId(opt.value),
        name: opt.name,
        ...(opt.description ? { description: opt.description } : {}),
      }))
    if (efforts.length === 0) return undefined

    const preferred = keepDeclared(selector?.currentValue, options)
    return { efforts, ...(preferred ? { defaultEffort: ReasoningEffortId(preferred) } : {}) }
  }

  async #ensureCacheLoaded(): Promise<void> {
    if (this.#cacheLoaded || !this.#options.cacheDir) return
    this.#cacheLoading ??= (async () => {
      try {
        const raw = await readFile(join(this.#options.cacheDir!, CATALOG_FILE), 'utf8')
        const parsed = JSON.parse(raw) as Partial<CatalogCacheFile>
        if (parsed.format !== CATALOG_CACHE_FORMAT) return
        if (Array.isArray(parsed.models)) {
          if (parsed.models.length > 0) this.#hasDiskCache = true
          for (const row of parsed.models) {
            if (!row || typeof row.id !== 'string' || !row.id || typeof row.name !== 'string') continue
            const diskWindow = typeof row.contextWindow === 'number' && row.contextWindow > 0
              ? Math.trunc(row.contextWindow)
              : undefined
            if (diskWindow !== undefined && !this.#contextWindows.has(row.id)) {
              this.#contextWindows.set(row.id, diskWindow)
            }
            const effectiveWindow = this.#contextWindows.get(row.id) ?? diskWindow
            if (!this.#acpModels.has(row.id)) {
              this.#acpModels.set(row.id, {
                id: row.id,
                name: row.name,
                ...(typeof row.description === 'string' ? { description: row.description } : {}),
                ...(effectiveWindow === undefined ? {} : { contextWindow: effectiveWindow }),
              })
            } else if (effectiveWindow !== undefined) {
              const existing = this.#acpModels.get(row.id)!
              if (existing.contextWindow === undefined) existing.contextWindow = effectiveWindow
            }
          }
        }
        if (!this.#thoughtLevel && parsed.thoughtLevel && typeof parsed.thoughtLevel.configId === 'string' && Array.isArray(parsed.thoughtLevel.options) && parsed.thoughtLevel.options.length > 0) {
          const currentValue = keepDeclared(parsed.thoughtLevel.currentValue, parsed.thoughtLevel.options)
          this.#thoughtLevel = {
            configId: parsed.thoughtLevel.configId,
            options: parsed.thoughtLevel.options,
            ...(currentValue === undefined ? {} : { currentValue }),
          }
        }
        if (parsed.modelThoughtLevels && typeof parsed.modelThoughtLevels === 'object' && !Array.isArray(parsed.modelThoughtLevels)) {
          for (const [modelId, entry] of Object.entries(parsed.modelThoughtLevels)) {
            if (!modelId || this.#modelThoughtLevels.has(modelId)) continue
            if (!entry || typeof entry.configId !== 'string' || !Array.isArray(entry.options)) continue
            const currentValue = keepDeclared(entry.currentValue, entry.options)
            this.#modelThoughtLevels.set(modelId, {
              configId: entry.configId,
              options: entry.options,
              ...(currentValue === undefined ? {} : { currentValue }),
            })
          }
        }
        if (parsed.acpFamilyTiers && typeof parsed.acpFamilyTiers === 'object' && !Array.isArray(parsed.acpFamilyTiers)) {
          for (const [modelId, tiers] of Object.entries(parsed.acpFamilyTiers)) {
            if (!modelId || this.#acpFamilyTiers.has(modelId) || !Array.isArray(tiers)) continue
            const cleaned = tiers.filter((item): item is string => typeof item === 'string' && item.trim().length > 0)
            this.#acpFamilyTiers.set(modelId, cleaned)
          }
        }
        // 若旧版磁盘缓存曾被残缺目录污染（`models` 收缩但 `modelThoughtLevels` / `acpFamilyTiers` 仍残留缺失模型），
        // 标记收缩态，促使 `listAllModels` 自动拉一次 `agy models` 补齐，无需人工删 `catalog.json`。
        if (this.#acpModels.size > 0) {
          for (const modelId of this.#modelThoughtLevels.keys()) {
            if (!this.#acpModels.has(modelId)) {
              this.#catalogShrinkDetected = true
              break
            }
          }
          if (!this.#catalogShrinkDetected) {
            for (const modelId of this.#acpFamilyTiers.keys()) {
              if (!this.#acpModels.has(modelId)) {
                this.#catalogShrinkDetected = true
                break
              }
            }
          }
        }
      } catch {
        // 缓存缺失或损坏静默忽略。
      } finally {
        this.#cacheLoaded = true
      }
    })()
    await this.#cacheLoading
  }

  #enqueueSave(): void {
    if (!this.#options.cacheDir) return
    this.#writes = this.#writes.then(async () => {
      await this.#ensureCacheLoaded()
      await this.#saveCache()
    }).catch(() => {
      // 缓存写失败不影响正常对话。
    })
  }

  async #saveCache(): Promise<void> {
    if (!this.#options.cacheDir || this.#acpModels.size === 0) return
    const modelThoughtLevels: Record<string, CachedThoughtLevel> = {}
    for (const [modelId, selector] of this.#modelThoughtLevels) {
      modelThoughtLevels[modelId] = serializeThoughtLevel(selector)
    }
    const acpFamilyTiers: Record<string, string[]> = {}
    for (const [modelId, tiers] of this.#acpFamilyTiers) {
      acpFamilyTiers[modelId] = [...tiers]
    }
    const payload: CatalogCacheFile = {
      format: CATALOG_CACHE_FORMAT,
      models: [...this.#acpModels.values()].map((entry) => {
        const win = this.#contextWindows.get(entry.id) ?? entry.contextWindow
        return win === undefined ? entry : { ...entry, contextWindow: win }
      }),
      ...(this.#thoughtLevel ? { thoughtLevel: serializeThoughtLevel(this.#thoughtLevel) } : {}),
      ...(Object.keys(modelThoughtLevels).length > 0 ? { modelThoughtLevels } : {}),
      ...(Object.keys(acpFamilyTiers).length > 0 ? { acpFamilyTiers } : {}),
    }
    try {
      await writeAtomicJson(join(this.#options.cacheDir, CATALOG_FILE), payload, 0o600)
    } catch {
      // 缓存写失败不影响正常对话。
    }
  }
}

function sameModelMap(a: Map<string, CatalogModelEntry>, b: Map<string, CatalogModelEntry>): boolean {
  if (a.size !== b.size) return false
  for (const [id, entry] of a) {
    const other = b.get(id)
    if (!other || other.name !== entry.name || other.description !== entry.description || other.contextWindow !== entry.contextWindow) {
      return false
    }
  }
  return true
}

function sameTiersMap(a: Map<string, readonly string[]>, b: Map<string, readonly string[]>): boolean {
  if (a.size !== b.size) return false
  for (const [id, tiers] of a) {
    const other = b.get(id)
    if (!other || other.length !== tiers.length || other.some((v, idx) => v !== tiers[idx])) return false
  }
  return true
}
