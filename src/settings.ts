/**
 * Single source of truth for plugin configuration (`Config`) and `.volatile()` live access.
 */
import Schema from '@deepseek-ai/schemastery'
import type { Volatile } from '@deepseek-ai/cordis'
import type { GroupId } from './shared/rpc-contract.js'

export type RootsOverrides = Partial<Record<GroupId, string>>

export interface ThirdPartyHostConfig {
  /** Hidden model keys (`${providerId}/${modelId}`) omitted from the DSH model selector. */
  hiddenModels?: string[]
  /** Legacy StarAPI root override (applies to `claude` and `codex` when `roots` has no per-group override). */
  baseURL?: string
  /** Per-group custom relay root URL overrides. */
  roots?: RootsOverrides
  /** Single probe request timeout (ms). */
  probeTimeoutMs?: number
  /** Whole-run probe time budget per group connect (ms). */
  probeBudgetMs?: number
  /** Show live relay balance pill next to the conversation composer when a StarAPI/RC model is selected. */
  usagePillEnabled?: boolean
  /** Background refresh interval (minutes) for the composer balance pill; 0 disables auto-polling. */
  usagePollMinutes?: number
}

export const LIVE_SETTING_KEYS = [
  'hiddenModels',
  'baseURL',
  'roots',
  'probeTimeoutMs',
  'probeBudgetMs',
  'usagePillEnabled',
  'usagePollMinutes',
] as const

export type LiveSettingKey = (typeof LIVE_SETTING_KEYS)[number]

export type ThirdPartyPluginConfig = {
  [K in LiveSettingKey]?: ThirdPartyHostConfig[K] | Volatile<ThirdPartyHostConfig[K]>
}

function readSetting<T>(value: T | Volatile<T>): T {
  if (value !== null && typeof value === 'object' && 'get' in value && typeof (value as Volatile<T>).get === 'function') {
    return (value as Volatile<T>).get() as T
  }
  return value as T
}

export function liveHostConfig(config: ThirdPartyPluginConfig = {}): ThirdPartyHostConfig {
  return {
    get hiddenModels() { return readSetting(config.hiddenModels) },
    get baseURL() { return readSetting(config.baseURL) },
    get roots() { return readSetting(config.roots) },
    get probeTimeoutMs() { return readSetting(config.probeTimeoutMs) },
    get probeBudgetMs() { return readSetting(config.probeBudgetMs) },
    get usagePillEnabled() { return readSetting(config.usagePillEnabled) },
    get usagePollMinutes() { return readSetting(config.usagePollMinutes) },
  }
}

export const Config = Schema.object({
  hiddenModels: Schema.array(Schema.string()).default([]).volatile().description('Hidden model keys (${providerId}/${modelId}) omitted from the DSH model picker'),
  baseURL: Schema.string().volatile().description('Optional legacy StarAPI root URL override'),
  roots: Schema.object({
    claude: Schema.string().description('Custom root URL for StarAPI Claude'),
    codex: Schema.string().description('Custom root URL for StarAPI Codex'),
    'rc-claude': Schema.string().description('Custom root URL for RC Claude'),
    'rc-codex': Schema.string().description('Custom root URL for RC Codex'),
  }).default({}).volatile().description('Per-group custom relay root URL overrides'),
  probeTimeoutMs: Schema.natural().min(5_000).max(120_000).default(25_000).volatile().description('Single model probe timeout in milliseconds'),
  probeBudgetMs: Schema.natural().min(15_000).max(600_000).default(150_000).volatile().description('Whole-run probe time budget per connect run in milliseconds'),
  usagePillEnabled: Schema.boolean().default(true).volatile().description('Show live relay balance pill beside the conversation composer'),
  usagePollMinutes: Schema.natural().min(0).max(60).default(5).volatile().description('Auto-refresh interval in minutes for the composer balance pill (0 = manual only)'),
})
