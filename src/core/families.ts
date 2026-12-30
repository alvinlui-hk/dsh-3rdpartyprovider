/**
 * Relay group definitions, measured model fallbacks, availability/effort classifiers,
 * model-entry builders, and broken-profile repair detectors.
 */
import {
  isCatalogModelSupported,
  isDedicatedPlanEndpoint,
  PLAN_SUPPORTED_MODELS,
  planSupports,
} from '../shared/rpc-contract.js'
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
  'gpt-6.3-astra': { xhigh: true, max: true, maxTokens: 128_000, contextWindow: 272_000 },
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
  'gpt-6.3-astra': { off: false, xhigh: true, max: true, maxTokens: 128_000, contextWindow: 272_000 },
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
    if (result.json?.error) return undefined
    const reasoning = result.json?.reasoning
    const echoed = reasoning && typeof reasoning === 'object' ? (reasoning as { effort?: unknown }).effort : undefined
    if (requested === undefined) return true
    return typeof echoed === 'string' && echoed.length > 0 ? echoed === requested : undefined
  }
  if (result.status === 400 || result.status === 422) {
    if (requested === undefined && result.status === 400) return false
    if (/\b(?:reasoning[._ ]+)?effort\b/i.test(`${result.errorType ?? ''} ${result.message}`)) return false
  }
  return undefined
}

/** Whether `effort: "none"` genuinely switches thinking off (echoed `none`). */
export function classifyOff(result: RelayHttpResult): boolean | undefined {
  if (result.status === 200) {
    const usage = result.json?.usage
    const details = usage && typeof usage === 'object' ? (usage as { output_tokens_details?: unknown }).output_tokens_details : undefined
    const tokens = details && typeof details === 'object' ? (details as { reasoning_tokens?: unknown }).reasoning_tokens : undefined
    // A gateway can echo `none` but still execute a reasoning pass. A positive count disproves Off.
    if (typeof tokens === 'number' && tokens > 0) return false
    return classifyEffort(result, 'none')
  }
  return classifyEffort(result, 'none')
}

export type ReasoningEffortsMap = Record<string, string | null>

export interface BuiltModelEntry {
  id: string
  name: string
  input: Array<'text' | 'image'>
  contextWindow?: number
  maxTokens?: number
  reasoningEfforts?: ReasoningEffortsMap | false
  pricing?: ModelPricingView
  /** Relay catalog–only provenance. Never sent to pi-ai settings or the settings UI. */
  relayProbe?: RelayProbeFacts
}

export interface ProbedRelayModelEntry extends BuiltModelEntry {
  input: ['text', 'image']
  contextWindow: number
  maxTokens: number
  reasoningEfforts: ReasoningEffortsMap
}

export interface RelayProbeFacts {
  off?: boolean
  xhigh?: boolean
  max?: boolean
  cap?: number
}

export interface ListedRelaySpec {
  contextWindow?: number
  maxTokens?: number
  /** Known, separately selectable levels; false is an explicit non-reasoning declaration. */
  reasoningEfforts?: Readonly<ReasoningEffortsMap> | false
}

export interface ModelProbeOutcome extends RelayProbeFacts {
  id: string
  state: 'ok' | 'auth' | 'missing' | 'unknown'
  verified?: boolean
  reason?: string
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
  relayProbe?: RelayProbeFacts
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

const RELAY_THINKING_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] as const

function positiveCapacity(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 ? value : undefined
}

function isLegacyClaudeContext(id: string, capacity: number | undefined): boolean {
  return capacity === 1_000_000 && claudeContextWindow(id) === 200_000
}

/** Apply fresh evidence field by field without promoting stale observations to current verification. */
export function buildRelayModelEntry(
  family: FamilyDefinition,
  probe: ModelProbeOutcome,
  declared: ListedRelaySpec | undefined,
  previous: StoredModelLike | undefined,
): BuiltModelEntry {
  const prevFacts = previous?.relayProbe
  const facts: RelayProbeFacts = {}
  for (const level of ['off', 'xhigh', 'max'] as const) {
    const measured = probe[level] ?? prevFacts?.[level]
    if (typeof measured === 'boolean') facts[level] = measured
  }
  const measuredCap = positiveCapacity(probe.cap)
  const knownCap = measuredCap ?? positiveCapacity(prevFacts?.cap)
  if (knownCap !== undefined) facts.cap = knownCap
  const fallback = family.entry({ ...probe, ...facts })

  const oldLevels = previous?.reasoningEfforts
  const selected = declared?.reasoningEfforts ?? oldLevels ?? fallback.reasoningEfforts
  const defaults = fallback.reasoningEfforts
  const reasoning: ReasoningEffortsMap = {}
  if (defaults && Object.hasOwn(defaults, 'off') && (declared?.reasoningEfforts !== false || probe.off === true)) {
    reasoning.off = defaults.off!
  }
  for (const level of RELAY_THINKING_LEVELS) {
    // A previous observed refusal still beats an advertisement when the current probe is inconclusive.
    const observation = level === 'xhigh' || level === 'max'
      ? probe[level] ?? (facts[level] === false || declared?.reasoningEfforts === undefined ? facts[level] : undefined)
      : undefined
    const mapping = selected ? selected[level] : undefined
    if (observation === true) reasoning[level] = level
    else if (observation !== false && typeof mapping === 'string' && mapping) reasoning[level] = mapping
  }

  const previousContext = positiveCapacity(previous?.contextWindow)
  const legacyContext = family.id === 'claude' && isLegacyClaudeContext(probe.id, previousContext)
  const contextWindow = declared?.contextWindow ?? (legacyContext ? undefined : previousContext) ?? fallback.contextWindow
  const statedCap = declared?.maxTokens
  // Bucket probes establish an accepted output request size, not the exact vendor ceiling.
  const maxTokens = measuredCap !== undefined
    ? Math.min(measuredCap, statedCap ?? measuredCap)
    : statedCap ?? positiveCapacity(previous?.maxTokens) ?? fallback.maxTokens
  return {
    ...fallback,
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxTokens === undefined ? {} : { maxTokens: Math.min(maxTokens, contextWindow ?? maxTokens) }),
    reasoningEfforts: RELAY_THINKING_LEVELS.some((level) => Object.hasOwn(reasoning, level)) ? reasoning : false,
    ...(Object.keys(facts).length > 0 ? { relayProbe: facts } : {}),
  }
}

export function claudeRepairReasons(profile: StoredProviderProfile): string[] {
  const reasons: string[] = []
  if (profile.api !== 'anthropic-messages') reasons.push('protocol')
  else if (profile.compat?.forceAdaptiveThinking !== true) reasons.push('adaptive')
  const models = Array.isArray(profile.models) ? profile.models : []
  if (
    models.some((model) => {
      const actual = positiveCapacity(model?.contextWindow)
      // An older plugin wrote a bogus 1M default for Claude 4.5. Flag that exact legacy value,
      // not every context differing from the built-in default.
      return actual === undefined || isLegacyClaudeContext(String(model?.id ?? ''), actual)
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
  if (models.some((model) => !NON_CHAT_MODEL.test(String(model?.id ?? '')) && model?.reasoningEfforts !== false && readEfforts(model) === undefined)) {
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
  if (models.some((model) => model?.reasoningEfforts !== false && readEfforts(model) === undefined)) reasons.push('no-levels')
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
  if (chat.some((model) => model?.reasoningEfforts !== false && readEfforts(model) === undefined)) reasons.push('no-levels')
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
    defaultRoot: 'https://token-plan.maas.qwencloudapi.com/compatible-mode/v1',
    baseFor: (root) => root,
    managedBaseUrl: () => undefined,
    compat: undefined,
    defaultLevels: ['low', 'medium', 'high', 'xhigh', 'max'],
    isModel: (id) => !QWEN_NON_CHAT.test(id) && !CATALOG_ROUTER_IDS.has(id) && !QWEN_RETIRED.has(id),
    isListedNonChat: (id) => QWEN_NON_CHAT.test(id) || CATALOG_ROUTER_IDS.has(id) || QWEN_RETIRED.has(id),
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
    isModel: (id) => /^(?:minimax-m|deepseek-)/i.test(id) && !MINIMAX_NON_CHAT.test(id) && !MINIMAX_RETIRED.has(id),
    isListedNonChat: (id) => MINIMAX_NON_CHAT.test(id) || MINIMAX_RETIRED.has(id),
    probeKind: 'codex',
    entry: buildCodexEntry,
    repairReasons: catalogRepairReasons,
  },
}

/** Image / video / audio / embedding models that share the Qwen route but cannot chat. */
export const QWEN_NON_CHAT =
  /image|video|wan\d|happyhorse|happywan|(?:^|[-_])(?:t2v|i2v|r2v|t2i|i2i)(?:$|[-_])|tts|asr|realtime|audio|embed|rerank/i
/** Retired Qwen Token Plan preview IDs silently redirected to full-rate GA models. */
export const QWEN_RETIRED: ReadonlySet<string> = new Set([
  'qwen4-max-preview',
  'qwen3.8-max-preview',
])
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

export { isCatalogModelSupported, isDedicatedPlanEndpoint, PLAN_SUPPORTED_MODELS, planSupports }

/**
 * Model capability specs (context, output cap, modalities, thinking levels) are resolved by
 * `./model-specs.ts`: the user's own entry first, then measured exceptions, then models.dev.
 * There is deliberately no hand-maintained table here — see that module for why.
 */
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
  const { pricing: _pricing, relayProbe: _relayProbe, ...clean } = model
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
export function rootFor(
  family: FamilyDefinition,
  config?: ThirdPartyHostConfig,
  profileBaseUrl?: string,
): string {
  // Built-in catalog endpoints are authored by pi-ai and must keep their exact path.
  // `normalizeBaseURL` strips a trailing `/v1` (a relay convention), which would turn Qwen's
  // `…/compatible-mode/v1` into `…/compatible-mode` and make the model list 404.
  if (family.authKind === 'catalog-key') {
    const raw = config?.roots?.[family.id]
    const fromProfile = typeof profileBaseUrl === 'string' && profileBaseUrl.trim().length > 0
      ? profileBaseUrl.trim()
      : undefined
    const chosen = typeof raw === 'string' && raw.trim().length > 0
      ? raw.trim()
      : (fromProfile ?? family.defaultRoot)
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
