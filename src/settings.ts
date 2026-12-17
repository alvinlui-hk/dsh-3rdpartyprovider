/**
 * Single source of truth for plugin configuration (`Config`) and `.volatile()` live access.
 */
import Schema from '@deepseek-ai/schemastery'
import type { Volatile } from '@deepseek-ai/cordis'
import type { GroupId } from './shared/rpc-contract.js'

export type RootsOverrides = Partial<Record<GroupId, string>>

export interface AntigravitySettingsConfig {
  /** Official `agy` CLI path; leave empty to search `AGY_CLI_BIN`, `PATH`, and default install dirs. */
  agyCliPath?: string
  /** Explicit outbound HTTP/HTTPS/SOCKS5 proxy URL for `agy` and CLI downloads; empty inherits host env. */
  proxyUrl?: string
  /** Resume ACP conversations across restarts via `session/resume` (`sessions.json`). */
  resumeSessions?: boolean
  /** Grace period (ms) waiting for `agy` to stop after user cancellation (`0` = recycle immediately). */
  cancelGraceMs?: number
  /** Idle retention duration (ms) for shared per-account `agy acp` process (`0` = never recycle). */
  idleRecycleMs?: number
  /** Extra CLI flags passed to `agy acp`. */
  extraArgs?: string[]
  /** Default single ACP RPC timeout (ms). */
  requestTimeoutMs?: number
  /** ACP `initialize` handshake timeout (ms). */
  handshakeTimeoutMs?: number
  /** `session/prompt` inactivity timeout (ms). */
  promptTimeoutMs?: number
  /** Concurrent MCP `tools/call` coalescing window (ms). */
  bridgeParkSettleMs?: number
}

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
  /** Google Antigravity (ACP) runtime and session settings. */
  antigravity?: AntigravitySettingsConfig
}

export const LIVE_SETTING_KEYS = [
  'hiddenModels',
  'baseURL',
  'roots',
  'probeTimeoutMs',
  'probeBudgetMs',
  'usagePillEnabled',
  'usagePollMinutes',
  'antigravity',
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
    get antigravity() { return readSetting(config.antigravity) },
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
    'qwen-plan': Schema.string().description('Optional custom root URL override for Qwen Token Plan'),
    zai: Schema.string().description('Optional custom root URL override for Z.ai GLM Coding Plan'),
    minimax: Schema.string().description('Optional custom root URL override for MiniMax Coding Plan'),
  }).default({}).volatile().description('Per-group custom relay root URL overrides'),
  probeTimeoutMs: Schema.natural().min(5_000).max(120_000).default(25_000).volatile().description('Single model probe timeout in milliseconds'),
  probeBudgetMs: Schema.natural().min(15_000).max(600_000).default(150_000).volatile().description('Whole-run probe time budget per connect run in milliseconds'),
  usagePillEnabled: Schema.boolean().default(true).volatile().description('Show live relay balance pill beside the conversation composer'),
  usagePollMinutes: Schema.natural().min(0).max(60).default(5).volatile().description('Auto-refresh interval in minutes for the composer balance pill (0 = manual only)'),
  antigravity: Schema.object({
    agyCliPath: Schema.string().description('Official agy CLI binary path; leave empty to search AGY_CLI_BIN, PATH, and default directories'),
    proxyUrl: Schema.string().description('Explicit outbound proxy URL (e.g. http://127.0.0.1:7890); leave empty to inherit host proxy'),
    resumeSessions: Schema.boolean().default(true).description('Resume ACP conversations across restarts via session/resume'),
    cancelGraceMs: Schema.natural().max(60_000).default(30_000).description('Grace period in ms waiting for agy to confirm cancellation (0 = immediate recycle)'),
    idleRecycleMs: Schema.natural().max(3_600_000).default(900_000).description('Idle shared ACP process retention in ms (default 15 min; 0 = never recycle)'),
    extraArgs: Schema.array(Schema.string()).default([]).description('Extra CLI arguments passed to agy acp'),
    requestTimeoutMs: Schema.natural().default(30_000).description('Default single ACP RPC timeout in ms'),
    handshakeTimeoutMs: Schema.natural().min(1_000).default(120_000).description('ACP initialize handshake timeout in ms'),
    promptTimeoutMs: Schema.natural().default(1_800_000).description('ACP session/prompt inactivity timeout in ms'),
    bridgeParkSettleMs: Schema.natural().default(50).description('Concurrent MCP tools/call aggregation window in ms'),
  }).default({}).volatile().description('Google Antigravity (ACP) settings'),
})
