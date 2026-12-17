/**
 * Cordis Host Plugin Entry (v2.0 Composition Root).
 *
 * Wires together:
 * - `CatalogStore` (atomic detected-model catalog & preserved profile metadata)
 * - `PiAiProviderBackend` (Option A `ProviderBackend`; modular seam for future Option B adapter)
 * - `ThirdPartyController` (probing, repair detection, `hiddenModels` live sync, usage cache)
 * - `StarapiRemoteService` (`remote.starapi` typed Typert RPC gateway)
 * - `settings.configure({ auto: false })` (suppresses raw schema form in favor of custom UI card)
 */
import type { Context } from '@deepseek-ai/cordis'
import { AntigravityHostController } from './antigravity/host.js'
import { PiAiProviderBackend } from './core/backend.js'
import type { HostContextLike, ProviderBackend } from './core/backend.js'
import { CatalogStore } from './core/catalog-store.js'
import { ThirdPartyController } from './core/controller.js'
import { MODELS_DEV_SNAPSHOT } from './core/models-dev-snapshot.js'
import { ModelsDevSource } from './core/model-specs.js'
import type { ModelSpecSource } from './core/model-specs.js'
import { registerStarapiRemote, StarapiRemoteService } from './remote/service.js'
import { Config, liveHostConfig } from './settings.js'
import type { AntigravitySettingsConfig, ThirdPartyHostConfig, ThirdPartyPluginConfig } from './settings.js'
import { join } from 'node:path'
import { resolvePluginCacheDir } from './storage/atomic-json.js'

export { Config, liveHostConfig } from './settings.js'
export type { AntigravitySettingsConfig, ThirdPartyHostConfig, ThirdPartyPluginConfig } from './settings.js'
export { AntigravityHostController } from './antigravity/host.js'
export { AGY_PROVIDER_ID, agyModelHideKey, extractAgyHiddenModelIds } from './shared/rpc-contract.js'
export { StarapiError, normalizeBaseURL, normalizeKey, redact } from './core/errors.js'
export {
  buildClaudeEntry,
  buildCodexEntry,
  buildProviderProfile,
  buildRcCodexEntry,
  buildRcEntry,
  classifyClaudeAvailability,
  classifyCodexAvailability,
  classifyEffort,
  classifyOff,
  classifyRcAvailability,
  claudeContextWindow,
  claudeEfforts,
  claudeRepairReasons,
  codexEfforts,
  codexRepairReasons,
  FAMILIES,
  isCatalogModelSupported,
  isDedicatedPlanEndpoint,
  KNOWN_CLAUDE,
  KNOWN_CODEX,
  KNOWN_RC_CODEX,
  NON_CHAT_MODEL,
  PLAN_SUPPORTED_MODELS,
  planSupports,
  QWEN_NON_CHAT,
  QWEN_RETIRED,
  RC_CODEX_TOOL_MODEL,
  rcCodexRepairReasons,
  rcRepairReasons,
  rootFor,
} from './core/families.js'
export type {
  BuiltModelEntry,
  FamilyDefinition,
  ModelProbeOutcome,
  RelayHttpResult,
  StoredModelLike,
  StoredProviderProfile,
} from './core/families.js'
export {
  buildGrokModelEntry,
  deleteGrokCredential,
  fetchGrokCatalog,
  fetchGrokSubscriptionUsage,
  GROK_BILLING_URL,
  GROK_CLIENT_ID,
  GROK_CREDENTIAL_KEY,
  GROK_MODELS_URL,
  GROK_NON_CHAT_MODEL,
  GROK_PROVIDER_ID,
  GROK_SETTINGS_URL,
  GROK_TOKEN_URL,
  grokDisplayName,
  grokReasoningEffortsFor,
  isGrokSignedIn,
  parseGrokBilling,
  parseGrokModels,
  parseGrokSettings,
  resolveAuthorizationService,
  resolveGrokAccessToken,
} from './core/grok.js'
export type {
  AuthorizationNoticeLike,
  AuthorizationServiceLike,
  GrokDetailedModel,
  GrokListedModel,
  GrokOauthGrantPayload,
} from './core/grok.js'
export { PiAiProviderBackend } from './core/backend.js'
export type { ProviderBackend } from './core/backend.js'
export { CatalogStore } from './core/catalog-store.js'
export { ThirdPartyController } from './core/controller.js'
export { StarapiRemoteService, registerStarapiRemote } from './remote/service.js'

declare module '@deepseek-ai/cordis' {
  interface Events {
    'loader/volatile-update'(paths: string[][]): void
  }
}

export const name = 'starapi'
export const inject = ['credentials']

export interface ApplyRuntimeOptions {
  /** Override cache directory (pass `null` in isolated unit tests for pure in-memory catalog). */
  cacheDir?: string | null
  /** Override Antigravity cache directory (`null` forces pure in-memory ACP catalog & session map). */
  agyCacheDir?: string | null
  /** Override Antigravity accounts directory (`null` creates an isolated temp directory). */
  agyAccountsDir?: string | null
  /** Optional CLI locator override for Antigravity unit tests. */
  agyFindCli?: () => string | undefined
  /** Optional custom `ProviderBackend` injection (e.g. future Option B adapter or test fake). */
  backend?: ProviderBackend
  /** Optional custom `fetch` implementation for tests. */
  fetchImpl?: typeof fetch
  /** Optional model-spec source override for tests. */
  specs?: ModelSpecSource
}

export function createController(
  ctx: HostContextLike,
  rawConfig: ThirdPartyPluginConfig = {},
  runtimeOptions: ApplyRuntimeOptions = {},
): ThirdPartyController {
  const config: ThirdPartyHostConfig = liveHostConfig(rawConfig)
  const cacheDir = runtimeOptions.cacheDir === undefined ? resolvePluginCacheDir() : runtimeOptions.cacheDir
  const catalog = new CatalogStore(cacheDir)
  const backend = runtimeOptions.backend ?? new PiAiProviderBackend(ctx)
  const agyCacheDir =
    runtimeOptions.agyCacheDir !== undefined
      ? runtimeOptions.agyCacheDir
      : runtimeOptions.cacheDir === null
        ? null
        : undefined
  const agyAccountsDir =
    runtimeOptions.agyAccountsDir !== undefined
      ? runtimeOptions.agyAccountsDir
      : runtimeOptions.cacheDir === null
        ? null
        : undefined
  const antigravity = new AntigravityHostController({
    ctx,
    readHiddenModels: () => config.hiddenModels,
    readAgyConfig: () => config.antigravity ?? {},
    ...(agyCacheDir !== undefined ? { cacheDir: agyCacheDir } : {}),
    ...(agyAccountsDir !== undefined ? { accountsDir: agyAccountsDir } : {}),
    ...(runtimeOptions.fetchImpl ? { fetchImpl: runtimeOptions.fetchImpl } : {}),
    ...(runtimeOptions.agyFindCli ? { findCli: runtimeOptions.agyFindCli } : {}),
  })
  antigravity.mount()
  // Model specs: models.dev online (24h disk cache under the plugin cache dir), then the bundled
  // snapshot. `cacheDir: null` in tests means "bundled snapshot only, no network, no disk".
  const specs =
    runtimeOptions.specs ??
    new ModelsDevSource({
      snapshot: MODELS_DEV_SNAPSHOT,
      ...(cacheDir
        ? { cachePath: join(cacheDir, 'models-dev.json') }
        : { cachePath: null, ...(runtimeOptions.fetchImpl ? {} : { offline: true }) }),
      ...(runtimeOptions.fetchImpl ? { fetchImpl: runtimeOptions.fetchImpl } : {}),
    })
  return new ThirdPartyController({
    ctx,
    backend,
    catalog,
    config,
    antigravity,
    specs,
    ...(runtimeOptions.fetchImpl ? { fetchImpl: runtimeOptions.fetchImpl } : {}),
  })
}

/** Top-level config keys whose live change must re-sync the provider routes in `llm-pi-ai`. */
export const VISIBILITY_SYNC_KEYS: ReadonlySet<string> = new Set(['hiddenModels', 'roots', 'baseURL'])

/** Top-level config keys whose live change updates the Antigravity ACP runtime / catalog immediately. */
export const ANTIGRAVITY_SYNC_KEYS: ReadonlySet<string> = new Set(['hiddenModels', 'antigravity'])

/** Minimal event surface `bindVolatileSync` needs (a Cordis `Context` or a test double). */
export interface VolatileEventSource {
  on?: (
    name: 'loader/volatile-update',
    listener: (paths: readonly (readonly string[])[]) => void,
  ) => unknown
}

/**
 * Wire `loader/volatile-update` to the controller's debounced sync. Exported so tests drive the
 * real listener instead of calling `syncVolatileConfig()` directly (the v2.0.0 gap).
 */
export function bindVolatileSync(
  ctx: HostContextLike | VolatileEventSource,
  controller: ThirdPartyController,
): void {
  const source = ctx as VolatileEventSource
  source.on?.('loader/volatile-update', (paths) => {
    const keys = paths.map((path) => path[0]).filter((key): key is string => typeof key === 'string')
    if (keys.some((key) => ANTIGRAVITY_SYNC_KEYS.has(key))) {
      controller.antigravity?.syncLiveSettings()
    }
    if (!keys.some((key) => VISIBILITY_SYNC_KEYS.has(key))) return
    if (keys.some((key) => key === 'roots' || key === 'baseURL')) controller.invalidateUsageCache()
    // Deferred: this event fires inside the Settings save's `configEditor.edit`, which still
    // holds the profile writer lock; an immediate `llm-pi-ai` write would time out on it.
    controller.scheduleVolatileSync(undefined, 'volatile')
  })
}

export function apply(ctx: Context, rawConfig: ThirdPartyPluginConfig = {}): ThirdPartyController {
  const controller = createController(ctx as unknown as HostContextLike, rawConfig)
  controller.antigravity?.mount(ctx)

  // Initial background sync so pre-configured `hiddenModels` / `roots` apply on startup
  // (deferred so profile boot and `llm-pi-ai` activation settle first).
  controller.scheduleVolatileSync(1_000, 'startup')
  ctx.effect?.(() => () => controller.disposeAsync(), 'starapi: lifecycle teardown')

  // Live response to `.volatile()` setting mutations from `SettingsCard`.
  bindVolatileSync(ctx as unknown as VolatileEventSource, controller)

  // Register `remote.starapi` Typert RPC gateway.
  registerStarapiRemote(ctx)
  ctx.plugin?.(StarapiRemoteService, { controller })

  // Suppress DSH's auto-generated schema form; our custom SettingsCard owns the Settings section.
  ctx.inject?.(['settings'], (settingsCtx) => {
    const settings = settingsCtx.get?.('settings') as
      | { configure: (opts: { auto: boolean }, fiber: unknown) => () => void }
      | undefined
    if (settings && typeof settings.configure === 'function') {
      settingsCtx.effect(() => settings.configure({ auto: false }, ctx.fiber), 'starapi: custom settings card')
    }
  })

  return controller
}
