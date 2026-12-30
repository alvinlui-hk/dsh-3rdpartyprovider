import { describe, expect, it } from 'vitest'
import { createController } from '../src/index.js'
import type { HostContextLike, ProviderBackend } from '../src/core/backend.js'
import type { StoredProviderProfile } from '../src/core/families.js'

describe('Coding Plan catalog discovery transaction', () => {
  it('retries saving a discovered model after a failed settings write instead of treating it as already installed', async () => {
    let profile: StoredProviderProfile = { apiKeyEnv: 'ZAI_API_KEY', models: [{ id: 'glm-5.3', name: 'My GLM' }] }
    let writes = 0
    const backend: ProviderBackend = {
      kind: 'custom-adapter', canEdit: () => true, assertAvailable() {},
      readProfile: (family) => family.id === 'zai' ? profile : undefined,
      async writeModels(_family, _root, models) {
        if (++writes === 1) throw new Error('fixture writer refused first update')
        profile = { ...profile, models: [...models] }
      },
      async removeProfile() { return false },
      async isRouteReady(_family, current) { return Boolean(current) },
    }
    const credentials: HostContextLike['credentials'] = {
      async describe() { return { configured: true } },
      async resolve() { return { value: 'fixture-plan-key' } },
      async set() {}, async unset() {},
    }
    const controller = createController({ credentials }, {}, {
      backend, cacheDir: null,
      fetchImpl: async () => Response.json({ data: [{ id: 'glm-5.3' }, { id: 'glm-5.4' }] }),
      specs: { async knownIds() { return [] }, async spec() { return undefined } },
    })
    const scan = async () => {
      await controller.startConnect('zai')
      for (let i = 0; i < 100; i++) {
        const state = await controller.getGroupState('zai')
        if (!state.job.running) return state
        await new Promise((resolve) => setTimeout(resolve, 5))
      }
      throw new Error('catalog job did not finish')
    }

    try {
      const failed = await scan()
      expect(failed.job.phase).toBe('failed')
      expect(failed.models.map((model) => model.id)).toEqual(['glm-5.3'])
      expect(profile.models).toEqual([{ id: 'glm-5.3', name: 'My GLM' }])
      const retried = await scan()
      expect(retried.job.phase).toBe('done')
      expect(retried.models.map((model) => model.id)).toEqual(['glm-5.3', 'glm-5.4'])
      expect(writes).toBe(2)
      expect(profile.models).toEqual([{ id: 'glm-5.3', name: 'My GLM' }, { id: 'glm-5.4' }])
    } finally {
      await controller.disposeAsync()
    }
  })
})
