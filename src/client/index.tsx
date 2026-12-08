/**
 * Web Client Entry (`dist/client.js`, bundled via rolldown).
 *
 * Contracts:
 * - Zero Node built-in (`node:*`) imports (`tsconfig.client.json` + `build-client.mjs` enforce this);
 * - `remote.settings` explicitly declared in `inject`;
 * - `remote.starapi` NEVER listed in `inject` (queried dynamically after `$mount`).
 */
import {
  registerComposerQuotaSlot,
  registerProviderSettings,
  setPortalRequire,
} from 'dsh-provider-ui'
import type { SlotsServiceLike } from 'dsh-provider-ui'
import { PACKAGE_NAME } from '../shared/rpc-contract.js'
import { registerClientLocales } from './i18n.js'
import type { ClientLocaleServiceLike } from './i18n.js'
import { createStarapiClientApi, mountStarapiRemote } from './remote.js'
import type { ClientContextLike } from './remote.js'
import { ThirdPartySettingsCard } from './settings/SettingsCard.js'
import { ThirdPartyUsagePill } from './usage-pill.js'
import type { ModelDirectoryStoreLike } from './usage-pill.js'

interface ClientCordisContext extends ClientContextLike {
  slots: SlotsServiceLike
  modelDirectories?: { directoryFor(sessionId: string): { store: ModelDirectoryStoreLike } }
  effect(fn: () => (() => void | Promise<void>) | void, label?: string): void
  inject(deps: string[], fn: (scope: ClientCordisContext) => void): void
}

const CLIENT_MOUNT_RETRY_MS = 100
const CLIENT_MOUNT_RETRY_LIMIT = 50

function isAlreadyRegisteredError(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error)
  return /already registered/i.test(message)
}

const clientPlugin = {
  name: PACKAGE_NAME,
  inject: ['slots', 'remote', 'remote.settings'],
  __setOptionalRequire: setPortalRequire,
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

    registerProviderSettings(
      ctx,
      {
        id: 'starapi',
        order: 44,
        label: () => '3rdPartyProvider',
        inject: () => ({ remote: ctx.remote, api, locale: getLocale() }),
      },
      ThirdPartySettingsCard,
    )

    ctx.inject(['slots', 'modelDirectories'], (scope) => {
      registerComposerQuotaSlot(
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
