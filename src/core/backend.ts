/**
 * ProviderBackend abstraction:
 * - Option A (`PiAiProviderBackend`, active): persists provider profiles into DSH's
 *   native `llm-pi-ai` plugin via `configEditor`, delegating streaming, tool calls,
 *   attachments, and retries to `@deepseek-ai/dsh-llm-pi-ai`.
 * - Option B seam: a future custom `ctx.llm.registerAdapter` backend can implement
 *   `ProviderBackend` without changing RPC contracts, probing, usage, or Client UI.
 */
import { StarapiError } from './errors.js'
import { buildProviderProfile } from './families.js'
import type { FamilyDefinition, StoredModelLike, StoredProviderProfile } from './families.js'

export const PI_AI_ENTRY_ID = 'llm-pi-ai'

export interface ConfigEditorEntryLike {
  options: {
    id?: string
    config?: {
      providers?: Record<string, StoredProviderProfile>
      [key: string]: unknown
    }
  }
}

export interface ConfigEditorLike {
  entries(): ConfigEditorEntryLike[]
  edit(
    entry: ConfigEditorEntryLike,
    change: (current: Record<string, unknown>) => Record<string, unknown>,
  ): Promise<void>
}

export interface LlmServiceLike {
  resolveModelInfo(provider: string, model: string): Promise<unknown>
  stream(request: {
    provider: string
    model: string
    messages: Array<{ role: 'user'; content: Array<{ type: 'text'; text: string }> }>
    maxTokens: number
    reasoningEffort?: string
    signal?: AbortSignal
  }): AsyncIterable<{
    type: string
    text?: string
    reason?: { kind?: string; failure?: { code?: string; message?: string } }
  }>
}

export interface HostCredentialGrantRecord {
  kind?: string
  configured?: boolean
  payload?: unknown
}

export interface HostContextLike {
  get?(name: string): unknown
  logger?: {
    info?(msg: string, ...args: unknown[]): void
    warn?(msg: string, ...args: unknown[]): void
  }
  credentials: {
    describe(ref: string): Promise<{ configured?: boolean } | undefined>
    resolve(ref: string): Promise<{ value?: string } | undefined>
    set(ref: string, value: string): Promise<void>
    unset(ref: string): Promise<void>
    /** DSH grant-record credential APIs used for OAuth providers (`llm-pi-ai/xai`). */
    describeRecord?(key: string): Promise<HostCredentialGrantRecord | undefined>
    readRecord?(key: string): Promise<HostCredentialGrantRecord | undefined>
    modifyRecord?(
      key: string,
      updater: (current: HostCredentialGrantRecord | undefined) => Promise<HostCredentialGrantRecord | undefined> | HostCredentialGrantRecord | undefined,
    ): Promise<HostCredentialGrantRecord | undefined>
    deleteRecord?(key: string): Promise<void>
  }
}

export interface ProviderBackend {
  readonly kind: 'pi-ai' | 'custom-adapter'
  canEdit(): boolean
  assertAvailable(): void
  readProfile(family: FamilyDefinition): StoredProviderProfile | undefined
  writeModels(
    family: FamilyDefinition,
    root: string,
    visibleModels: readonly StoredModelLike[],
    preservedBase?: StoredProviderProfile,
  ): Promise<void>
  /** Built-in catalog providers: drop `profile.models` without deleting the provider entry itself. */
  clearProfileModels?(family: FamilyDefinition): Promise<boolean>
  removeProfile(family: FamilyDefinition): Promise<boolean>
  isRouteReady(family: FamilyDefinition, profile: StoredProviderProfile | undefined): Promise<boolean>
}

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

export const RETRYABLE_EDIT_ERROR =
  /no longer available|changed during reload|no longer active|timed out waiting for the writer lock/i

export class PiAiProviderBackend implements ProviderBackend {
  public readonly kind = 'pi-ai' as const
  private readonly _ctx: HostContextLike

  constructor(ctx: HostContextLike) {
    this._ctx = ctx
  }

  canEdit(): boolean {
    return this._ctx.get?.('configEditor') !== undefined
  }

  private resolvePiAi(): { editor: ConfigEditorLike; entry: ConfigEditorEntryLike } {
    const editor = this._ctx.get?.('configEditor') as ConfigEditorLike | undefined
    if (editor === undefined) {
      throw new StarapiError('CONFIG_EDITOR_UNAVAILABLE', 'this profile has no config editor')
    }
    const entry = editor.entries().find((candidate) => candidate.options?.id === PI_AI_ENTRY_ID)
    if (entry === undefined) {
      throw new StarapiError('PI_AI_UNAVAILABLE', 'the llm-pi-ai plugin is not enabled in this profile')
    }
    return { editor, entry }
  }

  assertAvailable(): void {
    this.resolvePiAi()
  }

  readProfile(family: FamilyDefinition): StoredProviderProfile | undefined {
    try {
      const profile = this.resolvePiAi().entry.options?.config?.providers?.[family.providerId]
      return profile !== null && typeof profile === 'object' ? profile : undefined
    } catch {
      return undefined
    }
  }

  private async editProviders(
    change: (current: { providers?: Record<string, StoredProviderProfile>; [key: string]: unknown }) => Record<string, unknown>,
  ): Promise<void> {
    let lastError: unknown
    for (let attempt = 0; attempt < 6; attempt++) {
      const { editor, entry } = this.resolvePiAi()
      try {
        await editor.edit(entry, change)
        return
      } catch (error) {
        lastError = error
        const msg = error instanceof Error ? error.message : String(error)
        // Transient: a concurrent Settings save holds the profile writer lock (2 s wait cap),
        // or the target entry is mid-reload. Anything else is a real failure.
        if (!RETRYABLE_EDIT_ERROR.test(msg)) throw error
        await sleep(250 * (attempt + 1))
      }
    }
    throw lastError
  }

  async writeModels(
    family: FamilyDefinition,
    root: string,
    visibleModels: readonly StoredModelLike[],
    preservedBase?: StoredProviderProfile,
  ): Promise<void> {
    // `llm-pi-ai` rejects a hand-declared route with `models: []` ("resolves no models").
    // When every model in a connected group is temporarily hidden, omit the route from
    // `llm-pi-ai` while keeping its full catalog & preserved fields in `CatalogStore`.
    // Built-in `catalog-key` providers belong to DSH itself: never delete their provider profile!
    if (visibleModels.length === 0) {
      if (family.authKind === 'catalog-key') {
        throw new StarapiError(
          'CATALOG_PROTECTED',
          `cannot write an empty model list to built-in provider ${family.providerId}`,
        )
      }
      await this.removeProfile(family)
      return
    }
    let intended: string[] = []
    await this.editProviders((current) => {
      const providers = { ...(current.providers ?? {}) }
      const base = providers[family.providerId] ?? preservedBase
      const built = buildProviderProfile(family, base, root, visibleModels)
      intended = (built.models ?? []).map((m) => String(m?.id ?? ''))
      providers[family.providerId] = built
      return { ...current, providers }
    })
    // `configEditor.edit()` fulfils after Loader reconciliation; verify the route really changed
    // so a silently dropped write surfaces in `lastSync` instead of vanishing.
    const applied = (this.readProfile(family)?.models ?? []).map((m) => String(m?.id ?? ''))
    if (applied.join('\0') !== intended.join('\0')) {
      throw new Error(
        `llm-pi-ai accepted the ${family.providerId} edit but the route was not applied ` +
          `(expected ${intended.length} models, found ${applied.length})`,
      )
    }
  }

  async clearProfileModels(family: FamilyDefinition): Promise<boolean> {
    const existing = this.readProfile(family)
    if (existing === undefined || existing.models === undefined) return false
    await this.editProviders((current) => {
      const providers = { ...(current.providers ?? {}) }
      const live = providers[family.providerId]
      if (!live || typeof live !== 'object') return current
      const next: StoredProviderProfile = { ...live }
      delete next.models
      providers[family.providerId] = next
      return { ...current, providers }
    })
    return true
  }

  async removeProfile(family: FamilyDefinition): Promise<boolean> {
    if (this.readProfile(family) === undefined) return false
    await this.editProviders((current) => {
      const providers = { ...(current.providers ?? {}) }
      delete providers[family.providerId]
      return { ...current, providers }
    })
    return true
  }

  async isRouteReady(family: FamilyDefinition, profile: StoredProviderProfile | undefined): Promise<boolean> {
    const llm = this._ctx.get?.('llm') as LlmServiceLike | undefined
    const first = profile?.models?.[0]?.id
    if (llm === undefined || typeof first !== 'string' || !first) return false
    try {
      await llm.resolveModelInfo(family.providerId, first)
      return true
    } catch {
      return false
    }
  }
}
