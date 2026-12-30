import { describe, expect, it } from 'vitest'
import { createStarapiClientApi } from '../src/client/remote.js'
import type { UsageSnapshot } from '../src/shared/rpc-contract.js'

const base = {
  gateway: 'xai', group: 'grok-xai', updatedAt: '2026-12-30T01:00:00Z',
  balance: null, unit: null, todayRequests: null, todayTokens: null,
} as const
const good: UsageSnapshot = {
  ...base, status: 'ok', subscription: { plan: 'SuperGrok', percent: 42, period: 'weekly', products: [] },
}

describe('Grok subscription usage after expiry', () => {
  it.each(['GROK_SIGN_IN_REQUIRED', 'NO_KEY'])('drops the old quota on %s and accepts the new account quota', async (code) => {
    const failed: UsageSnapshot = { ...base, status: 'error', error: { code, detail: '' } }
    const renewed: UsageSnapshot = { ...good, subscription: { ...good.subscription!, percent: 10 } }
    const snapshots = [good, failed, renewed]
    const face = { getAllStates: async () => ({}), readUsage: async () => snapshots.shift() }
    const api = createStarapiClientApi({ get: (name) => name === 'remote:starapi' ? face : undefined })
    const observed: Array<UsageSnapshot | null> = []
    api.subscribeGatewayUsage('xai', (snap) => observed.push(snap), 'grok-xai')
    expect(await api.readGatewayUsage('xai', { group: 'grok-xai' })).toBe(good)
    expect(await api.readGatewayUsage('xai', { group: 'grok-xai', force: true })).toBe(failed)
    expect(api.getCachedGatewayUsage('xai', 'grok-xai')?.subscription).toBeUndefined()
    expect(await api.readGatewayUsage('xai', { group: 'grok-xai', force: true })).toBe(renewed)
    expect(observed).toEqual([good, failed, renewed])
  })
})
