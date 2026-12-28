/**
 * Web Client Entry (`dist/client.js`, bundled via rolldown).
 *
 * Contracts:
 * - Zero Node built-in (`node:*`) imports (`tsconfig.client.json` + `build-client.mjs` enforce this);
 * - Only stable top-level service keys (`['slots', 'remote']`) in `inject` so the client activates
 *   cleanly on both DSH 0.3.x (`remote.*`) and DSH 0.4.x+ (`remote:*` without Cordis P19 shims);
 * - `remote:starapi` / `remote.starapi` NEVER listed in `inject` (queried dynamically after `$mount`).
 *
 * dsh-provider-ui v1.x: the DSH adapter (`registerProviderSettings` /
 * `registerComposerQuotaSlot`) bridges the standard slot hooks (useDocumentPortal /
 * useDocumentViewport / useTheme / useMobile / useMediaQuery) into `UiContext`
 * automatically, so the legacy `setPortalRequire` portal plumbing is gone.
 */
import type { ComponentType } from 'react'
import {
  registerComposerQuotaSlot,
  registerProviderSettings,
} from 'dsh-provider-ui'
import type { Disposer, DshClientContext, DshSettingsSectionProps, DshSlotRegistry } from 'dsh-provider-ui'
import { PACKAGE_NAME, SETTINGS_ENTRY_ID } from '../shared/rpc-contract.js'
import { registerClientLocales } from './i18n.js'
import type { ClientLocaleServiceLike } from './i18n.js'
import { createClientRemoteFacade, createStarapiClientApi, mountStarapiRemote } from './remote.js'
import type { ClientContextLike, StarapiClientApi } from './remote.js'
import { ThirdPartySettingsCard } from './settings/SettingsCard.js'
import { ThirdPartyUsagePill } from './usage-pill.js'
import type { ModelDirectoryStoreLike } from './usage-pill.js'

/** Cordis inject scope: the DSH slot registry plus the services this plugin reads. */
interface ClientInjectScope extends DshClientContext {
  slots: DshSlotRegistry
  modelDirectories?: { directoryFor(sessionId: string): { store: ModelDirectoryStoreLike } }
}

interface ClientCordisContext extends ClientContextLike {
  effect(fn: () => (() => void | Promise<void>) | void, label?: string): void
  inject(deps: string[], fn: (scope: ClientInjectScope) => Disposer): { dispose: Disposer }
}

const CLIENT_MOUNT_RETRY_MS = 100
const CLIENT_MOUNT_RETRY_LIMIT = 50

/** Keep already-open composers coherent when a different settings window changes the relay. */
export function watchRelayChanges(remote: ClientContextLike['remote'], invalidate: (settings: boolean) => void): () => void {
  const onSettings = (ns?: string) => {
    if (!ns || ns === SETTINGS_ENTRY_ID || ns.endsWith(`:${SETTINGS_ENTRY_ID}`)) invalidate(true)
  }
  const off: Array<() => void> = []
  const subscribe = (event: string, handler: (id?: string) => void) => {
    try {
      const dispose = remote?.$on?.(event, handler)
      if (dispose) off.push(dispose)
    } catch { /* An older Host may reject an event outside its allowlist. */ }
  }
  subscribe('settings/document-updated', onSettings)
  subscribe('settings:updated', onSettings)
  subscribe('credentials/reference-updated', (ref) => {
    if (ref && /^(STARAPI|RC)_(CLAUDE|CODEX)_API_KEY$/.test(ref)) invalidate(false)
  })
  return () => { for (const dispose of off) dispose() }
}

/** Never query an external relay from the composer before learning the saved opt-in. */
export function bindPillPreferences(remote: ClientContextLike['remote'], api: StarapiClientApi): () => void {
  let retry: ReturnType<typeof setTimeout> | undefined
  let generation = 0
  const hydrate = () => {
    clearTimeout(retry)
    const seq = ++generation
    api.setPillConfig({ enabled: false, pollMinutes: 0 })
    // getAllStates only reads Host state; opening the settings tab is not required.
    void api.getAllStates().catch(() => {
      if (seq === generation) retry = setTimeout(() => {
        void api.getAllStates().catch(() => { /* Stay off until a new settings event. */ })
      }, 2000)
    })
  }
  hydrate()
  const off = watchRelayChanges(remote, (settings) => {
    if (settings) hydrate()
    api.invalidateRelayUsage?.()
  })
  return () => { generation++; clearTimeout(retry); off() }
}

function isAlreadyRegisteredError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /already registered/i.test(message)
}

const clientPlugin = {
  name: PACKAGE_NAME,
  inject: ['slots', 'remote'],
  // The v1.x adapter populates the portal through UiContext; the build wrapper may still
  // call this hook, so keep it as a harmless no-op for backward compatibility.
  __setOptionalRequire: (_require: unknown): void => {},
  apply(ctx: ClientCordisContext): void {
    const getLocale = (): ClientLocaleServiceLike | undefined =>
      ctx.get?.('locale') as ClientLocaleServiceLike | undefined

    ctx.effect(() => registerClientLocales(getLocale()), 'starapi: locales')

    ctx.effect(() => {
      let disposed = false
      let unmount: (() => void | Promise<void>) | undefined
      let timer: ReturnType<typeof setTimeout> | undefined
      let attempts = 0

      const tryMount = async (): Promise<void> => {
        if (disposed || unmount !== undefined) return
        try {
          const release = await mountStarapiRemote(ctx)
          if (disposed) {
            await release()
            return
          }
          unmount = release
        } catch (error) {
          if (disposed) return
          if (isAlreadyRegisteredError(error) && attempts < CLIENT_MOUNT_RETRY_LIMIT) {
            attempts += 1
            timer = setTimeout(() => {
              void tryMount()
            }, CLIENT_MOUNT_RETRY_MS)
            return
          }
          console.error(`[${PACKAGE_NAME}] remote client mount failed:`, error)
        }
      }

      void tryMount()

      return () => {
        disposed = true
        if (timer !== undefined) clearTimeout(timer)
        const release = unmount
        unmount = undefined
        return release?.()
      }
    }, 'starapi: mount remote')

    const api = createStarapiClientApi(ctx)
    const clientRemote = createClientRemoteFacade(ctx)
    ctx.effect(() => bindPillPreferences(clientRemote, api), 'starapi: relay preferences')

    ctx.effect(
      () =>
        registerProviderSettings(
          ctx,
          {
            id: 'starapi',
            order: 44,
            label: () => '3rdPartyProvider',
            inject: () => ({ remote: clientRemote, api, locale: getLocale() }),
          },
          // `inject()` above guarantees `remote`/`api`/`locale` at render time and the adapter
          // bridge supplies the standard slot props, so the card's richer prop type is safe here.
          ThirdPartySettingsCard as ComponentType<DshSettingsSectionProps>,
        ),
      'starapi: settings section',
    )

    ctx.inject(['slots', 'modelDirectories'], (scope) => {
      return registerComposerQuotaSlot(
        scope,
        {
          id: 'starapi-usage',
          order: 1004,
          inject: (sessionId: string) => ({
            store: scope.modelDirectories!.directoryFor(sessionId).store,
            api,
            locale: getLocale(),
          }),
        },
        ThirdPartyUsagePill,
      )
    })
  },
}

export default clientPlugin
