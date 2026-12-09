/**
 * Relay group definitions, measured model fallbacks, availability/effort classifiers,
 * model-entry builders, and broken-profile repair detectors.
 */
import type { GatewayId, GroupId, ModelPricingView, ProviderId } from '../shared/rpc-contract.js'
import type { ThirdPartyHostConfig } from '../settings.js'
import { normalizeBaseURL, StarapiError } from './errors.js'

export const OUTPUT_CAPS = [128_000, 64_000, 32_000] as const
export const FALLBACK_OUTPUT_CAP = 64_000
export const CODEX_FALLBACK_CONTEXT = 272_000

export interface KnownClaudeSpec {
  readonly off: boolean
  readonly xhigh: boolean
  readonly maxTokens: number
}

export interface KnownCodexSpec {
  readonly xhigh: boolean
  readonly max: boolean
  readonly maxTokens: number
  readonly contextWindow: number
}

export interface KnownRcCodexSpec extends KnownCodexSpec {
  readonly off: boolean
}

export const KNOWN_CLAUDE: Readonly<Record<string, KnownClaudeSpec>> = {
  'claude-opus-4-6': { off: true, xhigh: false, maxTokens: 128_000 },
  'claude-sonnet-4-6': { off: true, xhigh: false, maxTokens: 128_000 },
  'claude-opus-4-7': { off: true, xhigh: true, maxTokens: 128_000 },
  'claude-opus-4-8': { off: true, xhigh: true, maxTokens: 128_000 },
  'claude-opus-5': { off: true, xhigh: true, maxTokens: 128_000 },
  // Live 2026-12-08: StarAPI answers `thinking.type=disabled` with a generic 400 for this model.
  // `off` here is reference only (matches v1.3.3); Claude's off switch is decided by the live probe.
  'claude-sonnet-5': { off: true, xhigh: true, maxTokens: 128_000 },
  'claude-opus-5-5': { off: false, xhigh: true, maxTokens: 128_000 },
  'claude-sonnet-5-5': { off: false, xhigh: true, maxTokens: FALLBACK_OUTPUT_CAP },
  'claude-haiku-5-5': { off: false, xhigh: true, maxTokens: FALLBACK_OUTPUT_CAP },
  'claude-fable-5': { off: false, xhigh: true, maxTokens: 128_000 },
  'claude-fable-5-1': { off: false, xhigh: true, maxTokens: 128_000 },
  'claude-fable-5-2': { off: false, xhigh: true, maxTokens: 128_000 },
}

export const KNOWN_CODEX: Readonly<Record<string, KnownCodexSpec>> = {
  'gpt-5.6-sol': { xhigh: true, max: true, maxTokens: 128_000, contextWindow: 272_000 },
  'gpt-6-astra': { xhigh: true, max: true, maxTokens: 128_000, contextWindow: 272_000 },
  'gpt-6-sol': { xhigh: true, max: true, maxTokens: 128_000, contextWindow: 272_000 },
  'gpt-6.1-sol': { xhigh: true, max: true, maxTokens: 128_000, contextWindow: 272_000 },
  'gpt-6.1-terra': { xhigh: true, max: true, maxTokens: 128_000, contextWindow: 272_000 },
  'gpt-6.2-astra': { xhigh: true, max: true, maxTokens: 128_000, contextWindow: 272_000 },
  'gpt-6.2-sol': { xhigh: true, max: true, maxTokens: 128_000, contextWindow: 272_000 },
}

/**
 * RC Codex reference table. `off` is ONLY used to flag stale hand-made/legacy profiles for repair;
 * a fresh connect offers "off" solely when the live probe sees `none` echoed back.
 * Live 2026-12-08: gpt-6-sol / gpt-6.2-sol / gpt-6.2-astra now echo `medium` for `none` (fake off).
 */
export const KNOWN_RC_CODEX: Readonly<Record<string, KnownRcCodexSpec>> = {
  'gpt-5.6-sol': { off: true, xhigh: true, max: true, maxTokens: 128_000, contextWindow: 272_000 },
  'gpt-6-sol': { off: false, xhigh: true, max: true, maxTokens: 128_000, contextWindow: 272_000 },
  'gpt-6.2-sol': { off: false, xhigh: true, max: true, maxTokens: 128_000, contextWindow: 272_000 },
  'gpt-6.2-astra': { off: false, xhigh: true, max: true, maxTokens: 128_000, contextWindow: 272_000 },
  'gpt-6.1-terra': { off: true, xhigh: true, max: true, maxTokens: 128_000, contextWindow: 272_000 },
  'gpt-6.1-sol': { off: false, xhigh: true, max: true, maxTokens: 128_000, contextWindow: 272_000 },
  'gpt-6-astra': { off: false, xhigh: true, max: true, maxTokens: 128_000, contextWindow: 272_000 },
}

/** Listed by Codex endpoints but not chat models. */
export const NON_CHAT_MODEL = /image|dall-e|tts|whisper|transcri|embedding|moderation|realtime|audio|sora/i

/** RC Codex lists Codex's own review helper beside chat models; it is a tool model, not a chat route. */
export const RC_CODEX_TOOL_MODEL = /^codex-auto-review/i

export interface RelayHttpResult {
  status: number
  json?: Record<string, unknown>
  errorType?: string
  message: string
}

export type AvailabilityResult =
  | { state: 'ok'; off?: boolean }
  | { state: 'auth' }
  | { state: 'missing' }
  | { state: 'unknown'; reason: string }

function baseAvailability(result: RelayHttpResult): AvailabilityResult {
  if (result.status === 200) return { state: 'ok' }
  if (result.status === 401) return { state: 'auth' }
  if (result.status === 404 && result.errorType === 'model_not_found') return { state: 'missing' }
  return { state: 'unknown', reason: result.status === 0 ? (result.errorType ?? 'network') : `HTTP ${result.status}` }
}

/** Read one StarAPI Claude availability probe (`thinking.type=disabled`, tiny output). */
export function classifyClaudeAvailability(result: RelayHttpResult): AvailabilityResult {
  if (result.status === 200) return { state: 'ok', off: true }
  if (result.status === 400 && /adaptive thinking/i.test(result.message ?? '')) return { state: 'ok', off: false }
  // Only an explicit model_not_found is absence. A plain 404 is an outage, as on Codex.
  if (result.errorType === 'model_not_found' || (result.status === 404 && /model[_ ]not[_ ]found/i.test(result.message ?? ''))) {
    return { state: 'missing' }
  }
  if (result.status === 404) return { state: 'unknown', reason: 'HTTP 404' }
  return baseAvailability(result)
}

/** Read one StarAPI Codex availability probe. A plain 404 is an outage, not absence. */
export function classifyCodexAvailability(result: RelayHttpResult): AvailabilityResult {
  return baseAvailability(result)
}

/** Read one RC (api.site) availability probe: 404 is absent, 503 is outage. */
export function classifyRcAvailability(result: RelayHttpResult): AvailabilityResult {
  if (result.status === 200) return { state: 'ok' }
  if (result.status === 401) return { state: 'auth' }
  if (result.status === 404) return { state: 'missing' }
  return { state: 'unknown', reason: result.status === 0 ? (result.errorType ?? 'network') : `HTTP ${result.status}` }
}

/**
 * Whether a Responses probe of one effort proves support, refusal, or nothing.
 * When the gateway echoes the effort it actually ran, a different echo is a refusal.
 */
export function classifyEffort(result: RelayHttpResult, requested?: string): boolean | undefined {
  if (result.status === 200) {
    const reasoning = result.json?.reasoning
    const echoed = reasoning && typeof reasoning === 'object' ? (reasoning as { effort?: unknown }).effort : undefined
    if (requested !== undefined && typeof echoed === 'string' && echoed !== requested) return false
    return true
  }
  if (result.status === 400) return false
  return undefined
}

/** Whether `effort: "none"` genuinely switches thinking off (echoed `none`). */
export function classifyOff(result: RelayHttpResult): boolean | undefined {
  if (result.status === 200) {
    const reasoning = result.json?.reasoning
    const echoed = reasoning && typeof reasoning === 'object' ? (reasoning as { effort?: unknown }).effort : undefined
    return echoed === 'none'
  }
  if (result.status === 400) return false
  return undefined
}

export type ReasoningEffortsMap = Record<string, string | null>

export interface BuiltModelEntry {
  id: string
  name: string
  input: Array<'text' | 'image'>
  contextWindow?: number
  maxTokens?: number
  reasoningEfforts: ReasoningEffortsMap | false
  pricing?: ModelPricingView
}

export interface ProbedRelayModelEntry extends BuiltModelEntry {
  input: ['text', 'image']
  contextWindow: number
  maxTokens: number
  reasoningEfforts: ReasoningEffortsMap
}

export interface ModelProbeOutcome {
  id: string
  state: 'ok' | 'auth' | 'missing' | 'unknown'
  verified?: boolean
  reason?: string
  off?: boolean
  xhigh?: boolean
  max?: boolean
  cap?: number
}

export function claudeEfforts(id: string, off: boolean): ReasoningEffortsMap {
  const known = KNOWN_CLAUDE[id]
  return {
    ...(off ? { off: null } : {}),
    low: 'low',
    medium: 'medium',
    high: 'high',
    ...(known?.xhigh ? { xhigh: 'xhigh' } : {}),
    max: 'max',
  }
}

export function codexEfforts(xhigh: boolean, max: boolean, off = false): ReasoningEffortsMap {
  return {
    ...(off ? { off: 'none' } : {}),
    low: 'low',
    medium: 'medium',
    high: 'high',
    ...(xhigh ? { xhigh: 'xhigh' } : {}),
    ...(max ? { max: 'max' } : {}),
  }
}

/** Context window from pi-ai's Anthropic catalog: 4.5 generation is 200K, newer models 1M. */
export function claudeContextWindow(id: string): number {
  return /(?:opus|sonnet|haiku)-4[.-]5/.test(id) ? 200_000 : 1_000_000
}

export function buildClaudeEntry(probe: ModelProbeOutcome): ProbedRelayModelEntry {
  const known = KNOWN_CLAUDE[probe.id]
  return {
    id: probe.id,
    name: probe.id,
    input: ['text', 'image'],
    contextWindow: claudeContextWindow(probe.id),
    maxTokens: probe.cap ?? known?.maxTokens ?? FALLBACK_OUTPUT_CAP,
    // "Off" is offered only when the live probe proved `thinking.type=disabled` works; an
    // unconfirmed probe must never invent it (the relay would reject the request with HTTP 400).
    reasoningEfforts: claudeEfforts(probe.id, probe.off === true),
  }
}

export function buildCodexEntry(probe: ModelProbeOutcome): ProbedRelayModelEntry {
  const known = KNOWN_CODEX[probe.id]
  return {
    id: probe.id,
    name: probe.id,
    input: ['text', 'image'],
    contextWindow: known?.contextWindow ?? CODEX_FALLBACK_CONTEXT,
    maxTokens: probe.cap ?? known?.maxTokens ?? FALLBACK_OUTPUT_CAP,
    reasoningEfforts: codexEfforts(
      probe.xhigh ?? known?.xhigh ?? false,
      probe.max ?? known?.max ?? false,
    ),
  }
}

export function buildRcEntry(probe: ModelProbeOutcome): ProbedRelayModelEntry {
  return {
    id: probe.id,
    name: probe.id,
    input: ['text', 'image'],
    contextWindow: claudeContextWindow(probe.id),
    maxTokens: probe.cap ?? 128_000,
    // An unconfirmed probe must not invent xhigh/max. low/medium/high remain the measured RC baseline.
    reasoningEfforts: codexEfforts(probe.xhigh === true, probe.max === true),
  }
}

export function buildRcCodexEntry(probe: ModelProbeOutcome): ProbedRelayModelEntry {
  const known = KNOWN_RC_CODEX[probe.id] ?? KNOWN_CODEX[probe.id]
  return {
    id: probe.id,
    name: probe.id,
    input: ['text', 'image'],
    contextWindow: known?.contextWindow ?? CODEX_FALLBACK_CONTEXT,
    maxTokens: probe.cap ?? known?.maxTokens ?? FALLBACK_OUTPUT_CAP,
    reasoningEfforts: codexEfforts(
      probe.xhigh ?? known?.xhigh ?? false,
      probe.max ?? known?.max ?? false,
      // Only a probe that saw `none` echoed back proves a real off switch; unconfirmed => no "off".
      // The reference table also vetoes fake-off models (api.site echoes `none` without disabling
      // thinking; gpt-6-sol since 2026-12-08). Must agree with `rcCodexRepairReasons`, otherwise a
      // fresh connect writes a profile that immediately needs repair and live sync skips it.
      probe.off === true && KNOWN_RC_CODEX[probe.id]?.off !== false,
    ),
  }
}

export interface StoredModelLike {
  id?: string
  name?: string
  input?: readonly string[]
  contextWindow?: number
  maxTokens?: number
  reasoningEfforts?: Record<string, string | null> | false | null
  compat?: Record<string, unknown>
  /** Catalog-only pricing metadata; stripped before writing `llm-pi-ai` profile routes. */
  pricing?: ModelPricingView
}

export interface StoredProviderProfile {
  displayName?: string
  apiKeyEnv?: string
  api?: string
  baseURL?: string
  reasoning?: string
  compat?: Record<string, unknown>
  models?: StoredModelLike[]
  modelOverrides?: Record<string, unknown>
  headers?: Record<string, string>
  [key: string]: unknown
}

function readEfforts(model: StoredModelLike | undefined): Record<string, string | null> | undefined {
  if (!model || model.reasoningEfforts === null || model.reasoningEfforts === false) return undefined
  return typeof model.reasoningEfforts === 'object' ? model.reasoningEfforts : undefined
}

export function claudeRepairReasons(profile: StoredProviderProfile): string[] {
  const reasons: string[] = []
  if (profile.api !== 'anthropic-messages') reasons.push('protocol')
  else if (profile.compat?.forceAdaptiveThinking !== true) reasons.push('adaptive')
  const models = Array.isArray(profile.models) ? profile.models : []
  if (
    models.some((model) => {
      const expected = claudeContextWindow(String(model?.id ?? ''))
      const actual = typeof model?.contextWindow === 'number' ? model.contextWindow : 1_000_000
      return actual !== expected
    })
  ) {
    reasons.push('context')
  }
  return reasons
}

export function codexRepairReasons(profile: StoredProviderProfile): string[] {
  const reasons: string[] = []
  const models = Array.isArray(profile.models) ? profile.models : []
  if (profile.api !== 'openai-responses') reasons.push('protocol')
  if (
    models.some((model) => {
      const levels = readEfforts(model)
      return levels !== undefined && (Object.hasOwn(levels, 'off') || Object.hasOwn(levels, 'minimal'))
    })
  ) {
    reasons.push('off-ignored')
  }
  if (models.some((model) => NON_CHAT_MODEL.test(String(model?.id ?? '')))) reasons.push('non-chat')
  if (models.some((model) => !NON_CHAT_MODEL.test(String(model?.id ?? '')) && readEfforts(model) === undefined)) {
    reasons.push('no-levels')
  }
  if (models.some((model) => !NON_CHAT_MODEL.test(String(model?.id ?? '')) && typeof model?.contextWindow !== 'number')) {
    reasons.push('context')
  }
  return reasons
}

export function rcRepairReasons(profile: StoredProviderProfile): string[] {
  const reasons: string[] = []
  const models = Array.isArray(profile.models) ? profile.models : []
  if (profile.api !== 'openai-responses') reasons.push('protocol')
  if (
    models.some((model) => {
      const levels = readEfforts(model)
      return levels !== undefined && (Object.hasOwn(levels, 'off') || Object.hasOwn(levels, 'minimal'))
    })
  ) {
    reasons.push('off-ignored')
  }
  if (models.some((model) => readEfforts(model) === undefined)) reasons.push('no-levels')
  if (models.some((model) => typeof model?.contextWindow !== 'number')) reasons.push('context')
  return reasons
}

export function rcCodexRepairReasons(profile: StoredProviderProfile): string[] {
  const reasons: string[] = []
  const models = Array.isArray(profile.models) ? profile.models : []
  const chat = models.filter((model) => !NON_CHAT_MODEL.test(String(model?.id ?? '')))
  if (profile.api !== 'openai-responses') reasons.push('protocol')
  const badOff = (model: StoredModelLike): boolean => {
    const levels = readEfforts(model)
    if (levels === undefined) return false
    if (Object.hasOwn(levels, 'minimal')) return true
    if (!Object.hasOwn(levels, 'off')) return false
    const id = String(model.id ?? '')
    return levels.off !== 'none' || KNOWN_RC_CODEX[id]?.off === false
  }
  if (models.some(badOff)) reasons.push('off-fake')
  if (models.some((model) => NON_CHAT_MODEL.test(String(model?.id ?? '')))) reasons.push('non-chat')
  if (chat.some((model) => readEfforts(model) === undefined)) reasons.push('no-levels')
  if (chat.some((model) => typeof model?.contextWindow !== 'number')) reasons.push('context')
  return reasons
}

export function grokRepairReasons(profile: StoredProviderProfile | undefined): string[] {
  if (!profile) return []
  const reasons: string[] = []
  const models = Array.isArray(profile.models) ? profile.models : []
  if (models.some((model) => /imagine|image|video|embed|tts|whisper/i.test(String(model?.id ?? '')))) {
    reasons.push('non-chat')
  }
  return reasons
}

export interface FamilyDefinition {
  readonly id: GroupId
  readonly providerId: ProviderId
  readonly authKind: 'api-key' | 'oauth' | 'catalog-key'
  readonly keyRef: string
  readonly displayName: string
  readonly api: 'anthropic-messages' | 'openai-responses'
  readonly gateway: GatewayId
  readonly defaultRoot: string
  readonly baseFor: (root: string) => string
  /** Expected `baseURL` written on the `llm-pi-ai` profile (`undefined` for built-in OAuth catalog providers). */
  readonly managedBaseUrl: (root: string) => string | undefined
  readonly compat: Record<string, unknown> | undefined
  readonly defaultLevels: readonly string[]
  readonly isModel: (id: string) => boolean
  readonly isListedNonChat: (id: string) => boolean
  readonly probeKind: 'claude' | 'codex' | 'rc-claude' | 'rc-codex'
  readonly entry: (probe: ModelProbeOutcome) => BuiltModelEntry
  readonly repairReasons: (profile: StoredProviderProfile) => string[]
}

export const FAMILIES: Readonly<Record<GroupId, FamilyDefinition>> = {
  claude: {
    id: 'claude',
    providerId: 'starapi-claude',
    authKind: 'api-key',
    keyRef: 'STARAPI_CLAUDE_API_KEY',
    displayName: 'StarAPI Claude',
    api: 'anthropic-messages',
    gateway: 'starapi',
    defaultRoot: 'https://www.starapi.io',
    baseFor: (root) => root,
    managedBaseUrl: (root) => root,
    compat: {
      forceAdaptiveThinking: true,
      allowEmptySignature: true,
      supportsTemperature: false,
    },
    defaultLevels: ['low', 'medium', 'high', 'max'],
    isModel: (id) => id.startsWith('claude-'),
    isListedNonChat: () => false,
    probeKind: 'claude',
    entry: buildClaudeEntry,
    repairReasons: claudeRepairReasons,
  },
  codex: {
    id: 'codex',
    providerId: 'starapi-codex',
    authKind: 'api-key',
    keyRef: 'STARAPI_CODEX_API_KEY',
    displayName: 'StarAPI Codex',
    api: 'openai-responses',
    gateway: 'starapi',
    defaultRoot: 'https://www.starapi.io',
    baseFor: (root) => `${root}/v1`,
    managedBaseUrl: (root) => `${root}/v1`,
    compat: undefined,
    defaultLevels: ['low', 'medium', 'high'],
    isModel: (id) => /^(gpt-|o\d|codex)/i.test(id) && !NON_CHAT_MODEL.test(id),
    isListedNonChat: (id) => /^(gpt-|o\d|codex|dall-e|sora)/i.test(id) && NON_CHAT_MODEL.test(id),
    probeKind: 'codex',
    entry: buildCodexEntry,
    repairReasons: codexRepairReasons,
  },
  'rc-claude': {
    id: 'rc-claude',
    providerId: 'rc-claude',
    authKind: 'api-key',
    keyRef: 'RC_CLAUDE_API_KEY',
    displayName: 'RC Claude',
    api: 'openai-responses',
    gateway: 'rc',
    defaultRoot: 'https://api.site',
    baseFor: (root) => `${root}/v1`,
    managedBaseUrl: (root) => `${root}/v1`,
    compat: undefined,
    defaultLevels: ['low', 'medium', 'high'],
    isModel: (id) => id.startsWith('claude-'),
    isListedNonChat: () => false,
    probeKind: 'rc-claude',
    entry: buildRcEntry,
    repairReasons: rcRepairReasons,
  },
  'rc-codex': {
    id: 'rc-codex',
    providerId: 'rc-codex',
    authKind: 'api-key',
    keyRef: 'RC_CODEX_API_KEY',
    displayName: 'RC Codex',
    api: 'openai-responses',
    gateway: 'rc',
    defaultRoot: 'https://api.site',
    baseFor: (root) => `${root}/v1`,
    managedBaseUrl: (root) => `${root}/v1`,
    compat: undefined,
    defaultLevels: ['low', 'medium', 'high'],
    isModel: (id) => /^(gpt-|o\d|codex)/i.test(id) && !NON_CHAT_MODEL.test(id) && !RC_CODEX_TOOL_MODEL.test(id),
    isListedNonChat: (id) =>
      /^(gpt-|o\d|codex|dall-e|sora)/i.test(id) && (NON_CHAT_MODEL.test(id) || RC_CODEX_TOOL_MODEL.test(id)),
    probeKind: 'rc-codex',
    entry: buildRcCodexEntry,
    repairReasons: rcCodexRepairReasons,
  },
  'grok-xai': {
    id: 'grok-xai',
    providerId: 'xai',
    authKind: 'oauth',
    keyRef: '',
    displayName: 'xAI (Grok)',
    api: 'openai-responses',
    gateway: 'xai',
    defaultRoot: 'https://api.x.ai',
    baseFor: (root) => `${root}/v1`,
    managedBaseUrl: () => undefined,
    compat: undefined,
    defaultLevels: ['low', 'medium', 'high', 'xhigh'],
    isModel: (id) => id.startsWith('grok-') && !/imagine|image|video|embed|tts|whisper/i.test(id),
    isListedNonChat: (id) => /imagine|image|video|embed|tts|whisper/i.test(id),
    probeKind: 'codex',
    entry: buildCodexEntry,
    repairReasons: grokRepairReasons,
  },
  'qwen-plan': {
    id: 'qwen-plan',
    providerId: 'qwen-token-plan',
    authKind: 'catalog-key',
    keyRef: 'QWEN_TOKEN_PLAN_API_KEY',
    displayName: 'Qwen Token Plan',
    api: 'openai-responses',
    gateway: 'qwen',
    defaultRoot: 'https://token-plan.ap-southeast-1.maas.aliyuncs.com/compatible-mode/v1',
    baseFor: (root) => root,
    managedBaseUrl: () => undefined,
    compat: undefined,
    defaultLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    isModel: (id) => !QWEN_NON_CHAT.test(id) && !CATALOG_ROUTER_IDS.has(id),
    isListedNonChat: (id) => QWEN_NON_CHAT.test(id) || CATALOG_ROUTER_IDS.has(id),
    probeKind: 'codex',
    entry: buildCodexEntry,
    repairReasons: catalogRepairReasons,
  },
  zai: {
    id: 'zai',
    providerId: 'zai',
    authKind: 'catalog-key',
    keyRef: 'ZAI_API_KEY',
    displayName: 'Z.ai GLM Coding Plan',
    api: 'openai-responses',
    gateway: 'zai',
    defaultRoot: 'https://api.z.ai/api/coding/paas/v4',
    baseFor: (root) => root,
    managedBaseUrl: () => undefined,
    compat: undefined,
    defaultLevels: ['low', 'high', 'max'],
    isModel: (id) => /^glm-/i.test(id) && !ZAI_NON_CHAT.test(id),
    isListedNonChat: (id) => ZAI_NON_CHAT.test(id),
    probeKind: 'codex',
    entry: buildCodexEntry,
    repairReasons: catalogRepairReasons,
  },
  minimax: {
    id: 'minimax',
    providerId: 'minimax',
    authKind: 'catalog-key',
    keyRef: 'MINIMAX_API_KEY',
    displayName: 'MiniMax Coding Plan',
    api: 'anthropic-messages',
    gateway: 'minimax',
    defaultRoot: 'https://api.minimax.io/anthropic',
    baseFor: (root) => root,
    managedBaseUrl: () => undefined,
    compat: undefined,
    defaultLevels: ['low', 'medium', 'high'],
    isModel: (id) => /^minimax-m/i.test(id) && !MINIMAX_NON_CHAT.test(id) && !MINIMAX_RETIRED.has(id),
    isListedNonChat: (id) => MINIMAX_NON_CHAT.test(id) || MINIMAX_RETIRED.has(id),
    probeKind: 'codex',
    entry: buildCodexEntry,
    repairReasons: catalogRepairReasons,
  },
}

/** Image / video / audio / embedding models that share the Qwen route but cannot chat. */
export const QWEN_NON_CHAT = /image|video|wan\d|tts|asr|realtime|audio|embed|rerank/i
/** Z.ai non-chat families (image/video/embedding). */
export const ZAI_NON_CHAT = /cogview|cogvideo|embedding|charGLM|emo/i
/** MiniMax non-chat families. */
export const MINIMAX_NON_CHAT = /speech|voice|video|image|embedding|abab.*-chat-?audio/i
/**
 * MiniMax families retired on 2026-11-18 per the official model list
 * (https://platform.minimax.io/docs/faq/models). `/v1/models` still advertises them, and M Plan /
 * Token Plan requests are silently routed to M3.1-Flash, so a scan must not present them as new
 * choices. Existing configured entries are left alone — the append-only rule still holds.
 */
export const MINIMAX_RETIRED: ReadonlySet<string> = new Set([
  'MiniMax-M2.7',
  'MiniMax-M2.7-highspeed',
  'MiniMax-M2.5',
  'MiniMax-M2.5-highspeed',
  'MiniMax-M2.1',
  'MiniMax-M2.1-highspeed',
  'MiniMax-M2',
  'M2-her',
])

/**
 * Chat models each subscription plan actually includes, copied from the vendors' own plan pages
 * (verified 2026-12-09). The `/models` endpoints are **not** plan-filtered: they advertise the whole
 * public catalogue, which is why a naive scan produced 13 Z.ai and 10 MiniMax rows for plans that
 * only include 3 and 2. Matching is exact-string; a different version or sub-variant is NOT included.
 *
 * - Qwen Token Plan Individual: https://docs.qwencloud.com/token-plan/personal/token-plan-personal-overview#tpp01-h-models
 * - Z.ai GLM Coding Plan:       https://docs.z.ai/devpack/overview ("All plans support GLM-5.4, GLM-5.3 and GLM-5.3-Flash")
 * - MiniMax M Plan:             https://platform.minimax.io/docs/m-plan/intro (LLM row: M4, M3.1 Flash on every tier)
 */
export const PLAN_SUPPORTED_MODELS: Readonly<Record<string, ReadonlySet<string>>> = {
  'qwen-plan': new Set([
    'qwen4-max',
    'qwen3.8-max',
    'qwen3.8-flash',
    'qwen3.7-max',
    'qwen3.7-plus',
    'qwen3.6-flash',
    'glm-5.4',
    'glm-5.3',
    'glm-5.2',
    'deepseek-v4-pro',
    'deepseek-v4-pro-0813',
    'deepseek-v4-flash-0731',
    'deepseek-v4.1-flash',
    'deepseek-v4.1-flash-1017',
  ]),
  zai: new Set(['glm-5.4', 'glm-5.3', 'glm-5.3-flash']),
  minimax: new Set(['MiniMax-M4', 'MiniMax-M3.1-Flash']),
}

/** True when the plan documents this exact model ID as included. Unknown families allow everything. */
export function planSupports(groupId: string, modelId: string): boolean {
  const allow = PLAN_SUPPORTED_MODELS[groupId]
  return allow === undefined || allow.has(modelId)
}

/**
 * Reasoning-effort levels each model **actually** honours, measured against the live plan on
 * 2026-12-09 with `max_tokens`-capped requests (status code + presence of a thinking block +
 * reasoning-token count), not just copied from vendor prose:
 *
 * - **Z.ai glm-5.4 / 5.3 / 5.3-flash** — every value returns 200, so acceptance alone proves nothing.
 *   Observed on glm-5.4: `none`/`minimal`/`low`/`medium` produced **no** thinking (2 reasoning
 *   tokens); `high` -> 18, `xhigh` -> 25, `max` -> 40. So `medium` is NOT mapped to `high` as the
 *   docs claim, and `xhigh` is a real step below `max`. The exposed ladder is low/high/xhigh/max.
 *   (`none`/`minimal` are omitted: these models force thinking, and exposing "off" would only
 *   produce a request that does not think while the picker claims otherwise.)
 * - **MiniMax M4 / M3.1-Flash** — `none` returns HTTP 400 ("requires adaptive thinking"); the other
 *   six values all think, with reasoning tokens rising low->max (51 -> 73 on M4). `minimal` is a real
 *   level even though the vendor page lists only five.
 */
export const VERIFIED_EFFORTS: Readonly<Record<string, Readonly<Record<string, Readonly<Record<string, string>>>>>> = {
  // Qwen Token Plan: accepted sets were enumerated by the API itself (a bogus value makes it reply
  // "'reasoning_effort' must be one of: …"), so these are per-model facts, not vendor prose:
  //   • qwen3.7-* / qwen3.6-flash stop at `xhigh` (no `max`);
  //   • glm-5.4 / glm-5.3 accept only low/high/max and reject `none`;
  //   • deepseek-v4-pro rejects `none`; deepseek-v4.1-flash* additionally accept `ultra`.
  // Keys are DSH effort levels; values are what the API expects. Qwen's `none` is therefore keyed
  // `off` (same convention as the Grok catalogue), and `ultra` is not exposed because DSH's picker
  // has no level above `max` — `max` remains available for those models.
  // `off` (an alias qwen4-max lists) is not exposed; DSH models "off" as `off`.
  'qwen-plan': {
    'qwen4-max': { off: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    'qwen3.8-max': { off: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    'qwen3.8-flash': { off: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    'qwen3.7-max': { off: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' },
    'qwen3.7-plus': { off: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' },
    'qwen3.6-flash': { off: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh' },
    'glm-5.4': { low: 'low', high: 'high', max: 'max' },
    'glm-5.3': { low: 'low', high: 'high', max: 'max' },
    'glm-5.2': { off: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    'deepseek-v4-pro': { low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    'deepseek-v4-pro-0813': { off: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    'deepseek-v4-flash-0731': { off: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    'deepseek-v4.1-flash': { off: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    'deepseek-v4.1-flash-1017': { off: 'none', minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
  },
  // Z.ai measured by thinking-block / reasoning-token behaviour (see note above).
  zai: {
    'glm-5.4': { low: 'low', high: 'high', xhigh: 'xhigh', max: 'max' },
    'glm-5.3': { low: 'low', high: 'high', xhigh: 'xhigh', max: 'max' },
    'glm-5.3-flash': { low: 'low', high: 'high', xhigh: 'xhigh', max: 'max' },
  },
  // MiniMax: `none` → HTTP 400; the other six all think, tokens rising low → max.
  minimax: {
    'MiniMax-M4': { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
    'MiniMax-M3.1-Flash': { minimal: 'minimal', low: 'low', medium: 'medium', high: 'high', xhigh: 'xhigh', max: 'max' },
  },
}

function effortsOf(groupId: string, id: string): StoredModelLike['reasoningEfforts'] {
  const ladder = VERIFIED_EFFORTS[groupId]?.[id] ?? {}
  return { ...ladder } as unknown as StoredModelLike['reasoningEfforts']
}

/**
 * Qwen Token Plan specs. Context and max output are from each model's QwenCloud page
 * (https://www.qwencloud.com/models/<id>, read 2026-12-09: all 1M context; 128K output for
 * Qwen3.8/GLM, 64K for qwen3.6-flash, 384K for DeepSeek). Image support was measured by sending a
 * 1x1 PNG: "image … too small" means vision is supported, "Unexpected item type"/"only supports
 * text modality" means it is not. Display names are the plan's own labels.
 */
const QWEN_SPECS: Readonly<Record<string, StoredModelLike>> = {
  'qwen4-max': { name: 'Qwen4-Max', contextWindow: 1_000_000, maxTokens: 131_072, input: ['text', 'image'] },
  'qwen3.8-max': { name: 'Qwen3.8 Max', contextWindow: 1_000_000, maxTokens: 131_072, input: ['text', 'image'] },
  'qwen3.8-flash': { name: 'Qwen3.8 Flash', contextWindow: 1_000_000, maxTokens: 131_072, input: ['text', 'image'] },
  'qwen3.7-max': { name: 'Qwen3.7 Max', contextWindow: 1_000_000, maxTokens: 131_072, input: ['text'] },
  'qwen3.7-plus': { name: 'Qwen3.7 Plus', contextWindow: 1_000_000, maxTokens: 131_072, input: ['text', 'image'] },
  'qwen3.6-flash': { name: 'Qwen3.6 Flash', contextWindow: 1_000_000, maxTokens: 65_536, input: ['text', 'image'] },
  'glm-5.4': { name: 'GLM-5.4', contextWindow: 1_000_000, maxTokens: 131_072, input: ['text', 'image'] },
  'glm-5.3': { name: 'GLM-5.3', contextWindow: 1_000_000, maxTokens: 131_072, input: ['text'] },
  'glm-5.2': { name: 'GLM-5.2', contextWindow: 1_000_000, maxTokens: 131_072, input: ['text'] },
  'deepseek-v4-pro': { name: 'DeepSeek V4 Pro', contextWindow: 1_000_000, maxTokens: 393_216, input: ['text'] },
  'deepseek-v4-pro-0813': { name: 'DeepSeek V4 Pro 0813', contextWindow: 1_000_000, maxTokens: 393_216, input: ['text'] },
  'deepseek-v4-flash-0731': { name: 'DeepSeek V4 Flash 0731', contextWindow: 1_000_000, maxTokens: 393_216, input: ['text'] },
  'deepseek-v4.1-flash': { name: 'DeepSeek V4.1 Flash', contextWindow: 1_000_000, maxTokens: 393_216, input: ['text', 'image'] },
  'deepseek-v4.1-flash-1017': { name: 'DeepSeek V4.1 Flash 1017', contextWindow: 1_000_000, maxTokens: 393_216, input: ['text', 'image'] },
}

function withEfforts(groupId: string, specs: Readonly<Record<string, StoredModelLike>>): Readonly<Record<string, StoredModelLike>> {
  return Object.fromEntries(
    Object.entries(specs).map(([id, spec]) => [id, { ...spec, reasoningEfforts: effortsOf(groupId, id) }]),
  )
}

/**
 * Vendor-verified capabilities for models the installed pi-ai catalogue does **not** yet know
 * (which is exactly why they needed scanning). Context / output cap / modalities come from vendor
 * documentation; effort ladders come from `VERIFIED_EFFORTS` above, measured on the live plan.
 *
 * - MiniMax: https://platform.minimax.io/docs/guides/text-generation (1M context; thinking cannot
 *   be disabled). M3 has no effort knob and is not part of M Plan anyway.
 * - Z.ai: https://docs.z.ai/guides/llm/glm-5.4 and /guides/overview/concept-param (1M context,
 *   max output 131072; 5.3-Flash is vision-capable).
 *
 * Applied only to entries that are a **bare `{ id }`**. An entry the user has already tuned is never
 * touched — that is the same append-only promise the scan itself keeps.
 */
export const VERIFIED_MODEL_SPECS: Readonly<Record<string, Readonly<Record<string, StoredModelLike>>>> = {
  'qwen-plan': withEfforts('qwen-plan', QWEN_SPECS),
  minimax: {
    'MiniMax-M4': { name: 'MiniMax-M4', contextWindow: 1_000_000, maxTokens: 131_072, input: ['text', 'image'], reasoningEfforts: effortsOf('minimax', 'MiniMax-M4') },
    'MiniMax-M3.1-Flash': { name: 'MiniMax-M3.1-Flash', contextWindow: 1_000_000, maxTokens: 131_072, input: ['text', 'image'], reasoningEfforts: effortsOf('minimax', 'MiniMax-M3.1-Flash') },
  },
  zai: {
    'glm-5.4': { name: 'GLM-5.4', contextWindow: 1_000_000, maxTokens: 131_072, input: ['text', 'image'], reasoningEfforts: effortsOf('zai', 'glm-5.4') },
    'glm-5.3': { name: 'GLM-5.3', contextWindow: 1_000_000, maxTokens: 131_072, input: ['text'], reasoningEfforts: effortsOf('zai', 'glm-5.3') },
    'glm-5.3-flash': { name: 'GLM-5.3-Flash', contextWindow: 1_000_000, maxTokens: 131_072, input: ['text', 'image'], reasoningEfforts: effortsOf('zai', 'glm-5.3-flash') },
  },
}

/** True when the entry declares no reasoning-effort list at all. */
export function lacksEfforts(model: StoredModelLike | undefined): boolean {
  if (!model || typeof model !== 'object') return false
  return model.reasoningEfforts === undefined || model.reasoningEfforts === null
}

/**
 * Add the empirically verified effort ladder to entries that have **no** list. An entry that
 * already declares one — however sparse — is the user's and is never touched.
 */
export function applyVerifiedEfforts(
  groupId: string,
  models: readonly StoredModelLike[],
): { models: StoredModelLike[]; filled: string[] } {
  const table = VERIFIED_EFFORTS[groupId]
  if (!table || models.length === 0) return { models: [...models], filled: [] }
  const filled: string[] = []
  const out = models.map((m) => {
    if (!lacksEfforts(m) || typeof m.id !== 'string') return m
    const ladder = table[m.id]
    if (!ladder) return m
    filled.push(m.id)
    return { ...m, reasoningEfforts: { ...ladder } } as StoredModelLike
  })
  return { models: out, filled }
}

/** A model entry that carries nothing but an id, i.e. pi-ai has no catalogue row for it either. */
export function isBareModelEntry(model: StoredModelLike | undefined): boolean {
  if (!model || typeof model !== 'object') return false
  return Object.keys(model).every((key) => key === 'id')
}

/**
 * Fill vendor-verified specs into bare entries. Entries with any user-authored field are returned
 * by reference, untouched. Returns the same array instance when nothing changes.
 */
export function applyVerifiedSpecs(
  groupId: string,
  models: readonly StoredModelLike[],
): { models: StoredModelLike[]; filled: string[] } {
  const specs = VERIFIED_MODEL_SPECS[groupId]
  if (!specs || models.length === 0) return { models: [...models], filled: [] }
  const filled: string[] = []
  const out = models.map((m) => {
    if (!isBareModelEntry(m) || typeof m.id !== 'string') return m
    const spec = specs[m.id]
    if (!spec) return m
    filled.push(m.id)
    // `id` always comes from the row, never from the table, so a typo in the table cannot re-key a model.
    return { ...spec, id: m.id }
  })
  return { models: out, filled }
}
/** Router/meta entries returned by the Qwen list that are not selectable chat models. */
export const CATALOG_ROUTER_IDS: ReadonlySet<string> = new Set(['auto', 'decision-model', 'happywan'])

/**
 * Built-in catalog routes are authored by DSH/pi-ai and by the user's own tuning. We never invent
 * protocol/compat repairs for them — the only thing we manage is the `models` list.
 */
export function catalogRepairReasons(): string[] {
  return []
}

function stripCatalogOnlyModelFields(model: StoredModelLike): StoredModelLike {
  if (!model || typeof model !== 'object') return model
  const { pricing: _pricing, ...clean } = model
  return clean
}

/**
 * Build a complete `llm-pi-ai` provider profile, preserving user-configured fields
 * (`headers`, `retryPolicy`, custom `displayName`, etc.) while enforcing required
 * protocol, baseURL, compat, and model entries.
 */
export function buildProviderProfile(
  family: FamilyDefinition,
  existing: StoredProviderProfile | undefined,
  root: string,
  models: readonly StoredModelLike[],
): StoredProviderProfile {
  const kept: StoredProviderProfile = existing !== null && typeof existing === 'object' ? { ...existing } : {}
  const cleanModels = models.map(stripCatalogOnlyModelFields)

  // Built-in catalog provider authenticated with a plain API key (`qwen-token-plan`, `zai`,
  // `minimax`). DSH/pi-ai owns the endpoint and protocol, and the user may have hand-tuned
  // `reasoningEfforts` / `compat` / `modelOverrides`. We touch **only** `models` and leave every
  // other byte of the profile exactly as it was — including `apiKeyEnv`, `api`, `baseURL`,
  // `reasoning`, `compat`, `headers` and `modelOverrides`.
  if (family.authKind === 'catalog-key') {
    return { ...kept, models: cleanModels }
  }

  delete kept.modelOverrides

  // Built-in `llm-pi-ai` OAuth catalog provider (`xai`): omit `apiKeyEnv`, `api`, and `baseURL`
  // so `dsh-llm-pi-ai` injects the refreshed `llm-pi-ai/xai` OAuth bearer token natively.
  if (family.authKind === 'oauth') {
    // Strip stale API-key transport fields (e.g. left by an older standalone plugin or a hand edit);
    // otherwise `llm-pi-ai` may route with a static key instead of OAuth, and the sync loop would
    // see `baseURL !== managedBaseUrl()` (undefined) and rewrite the route on every pass.
    delete kept.apiKeyEnv
    delete kept.api
    delete kept.baseURL
    return {
      ...kept,
      displayName: typeof kept.displayName === 'string' && kept.displayName.length > 0 ? kept.displayName : family.displayName,
      models: cleanModels,
    }
  }

  const keptCompat =
    kept.api === family.api && kept.compat !== null && typeof kept.compat === 'object' ? kept.compat : {}
  delete kept.compat
  const compat = { ...keptCompat, ...(family.compat ?? {}) }
  return {
    ...kept,
    displayName: typeof kept.displayName === 'string' && kept.displayName.length > 0 ? kept.displayName : family.displayName,
    apiKeyEnv: family.keyRef,
    api: family.api,
    baseURL: family.baseFor(root),
    reasoning: typeof kept.reasoning === 'string' && family.defaultLevels.includes(kept.reasoning) ? kept.reasoning : 'high',
    ...(Object.keys(compat).length > 0 ? { compat } : {}),
    models: cleanModels,
  }
}

/** Resolve effective relay root URL for one family from live plugin config. */
export function rootFor(family: FamilyDefinition, config?: ThirdPartyHostConfig): string {
  // Built-in catalog endpoints are authored by pi-ai and must keep their exact path.
  // `normalizeBaseURL` strips a trailing `/v1` (a relay convention), which would turn Qwen's
  // `…/compatible-mode/v1` into `…/compatible-mode` and make the model list 404.
  if (family.authKind === 'catalog-key') {
    const raw = config?.roots?.[family.id]
    const chosen = typeof raw === 'string' && raw.trim().length > 0 ? raw.trim() : family.defaultRoot
    let url: URL
    try {
      url = new URL(chosen)
    } catch {
      throw new StarapiError('BAD_BASE_URL', `baseURL "${chosen}" is not a URL`)
    }
    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new StarapiError('BAD_BASE_URL', 'baseURL must be http(s)')
    }
    return `${url.origin}${url.pathname.replace(/\/+$/, '')}`
  }
  const override = config?.roots?.[family.id]
  if (typeof override === 'string' && override.trim().length > 0) return normalizeBaseURL(override)
  if (family.gateway === 'starapi' && typeof config?.baseURL === 'string' && config.baseURL.trim().length > 0) {
    return normalizeBaseURL(config.baseURL)
  }
  return normalizeBaseURL(family.defaultRoot)
}
