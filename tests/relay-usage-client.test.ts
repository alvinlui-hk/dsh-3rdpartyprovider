import { describe, expect, it } from 'vitest'
import { createStarapiClientApi, mergeUsageSnapshot } from '../src/client/remote.js'
import { createStaticTranslator, formatErrorText } from '../src/client/i18n.js'
import type { ReadUsageRequest, UsageSnapshot } from '../src/shared/rpc-contract.js'

const good: UsageSnapshot = {
  status: 'ok', gateway: 'starapi', group: 'codex', scopeId: 'scope-a',
  updatedAt: '2026-12-27T01:00:00Z', balance: 4, unit: 'USD', todayRequests: 50, todayTokens: 1000,
}
const denied: UsageSnapshot = {
  ...good, status: 'error', updatedAt: '2026-12-27T01:05:00Z',
  balance: null, todayRequests: null, todayTokens: null,
  error: { code: 'USAGE_FORBIDDEN', detail: 'usage HTTP 403 (JSON)' },
}

function deferred() {
  let resolve!: (value: UsageSnapshot) => void
  const promise = new Promise<UsageSnapshot>((done) => { resolve = done })
  return { promise, resolve }
}

function client(readUsage: (req: ReadUsageRequest) => Promise<UsageSnapshot>) {
  const face = { getAllStates: async () => ({}), readUsage }
  return createStarapiClientApi({ get: (name) => name === 'remote:starapi' ? face : undefined })
}

describe('v2.5.4 relay balance isolation', () => {
  it.each(['starapi', 'rc'] as const)('isolates %s reads, snapshots and notifications but coalesces same-group reads', async (gateway) => {
    const a = gateway === 'starapi' ? 'claude' : 'rc-claude'
    const b = gateway === 'starapi' ? 'codex' : 'rc-codex'
    const calls: ReadUsageRequest[] = []
    const api = client(async (req) => {
      calls.push(req)
      return req.group === a ? { ...good, gateway, group: a } : { ...denied, gateway, group: b }
    })
    const notices: Array<UsageSnapshot | null> = []
    const off = api.subscribeGatewayUsage(gateway, (snap) => notices.push(snap), a)
    const first = api.readGatewayUsage(gateway, { group: a })
    const second = api.readGatewayUsage(gateway, { group: b })
    expect(api.readGatewayUsage(gateway, { group: b })).toBe(second)
    const [success, failure] = await Promise.all([first, second])
    expect(calls).toHaveLength(2)
    expect(success.balance).toBe(4)
    expect(failure.balance).toBeNull()
    expect(api.getCachedGatewayUsage(gateway, a)).toBe(success)
    expect(api.getCachedGatewayUsage(gateway, b)).toBe(failure)
    expect(api.getCachedGatewayUsage(gateway)).toBeNull()
    expect(notices).toEqual([success])
    off()
    api.invalidateRelayUsage?.()
    expect(api.getCachedGatewayUsage(gateway, a)).toBeNull()
    expect(api.getCachedGatewayUsage(gateway, b)).toBeNull()
    expect(notices).toEqual([success])
  })

  it('does not let a slow poll replace a newer forced refresh', async () => {
    const old = deferred()
    const fresh = deferred()
    const api = client(({ force }) => force ? fresh.promise : old.promise)
    const notices: Array<UsageSnapshot | null> = []
    api.subscribeGatewayUsage('starapi', (snap) => notices.push(snap), 'codex')
    const ordinary = api.readGatewayUsage('starapi', { group: 'codex' })
    const forced = api.readGatewayUsage('starapi', { group: 'codex', force: true })
    expect(api.readGatewayUsage('starapi', { group: 'codex' })).toBe(forced)
    expect(api.readGatewayUsage('starapi', { group: 'codex', force: true })).toBe(forced)
    fresh.resolve(good)
    await forced
    old.resolve(denied)
    expect(await ordinary).toBe(good)
    expect(notices).toEqual([good])
  })

  it('drops invalidated in-flight results even with no active UI or replacement read', async () => {
    const old = deferred()
    const api = client(() => old.promise)
    const pending = api.readGatewayUsage('starapi', { group: 'codex' })
    api.notifyStatesChanged({ invalidateGateway: 'starapi' })
    old.resolve(good)
    await expect(pending).rejects.toThrow('[USAGE_SCOPE_CHANGED]')
    expect(api.getCachedGatewayUsage('starapi', 'codex')).toBeNull()
  })

  it('keeps a last-good balance only on an exact match, not on missing or superseded credentials', () => {
    expect(mergeUsageSnapshot(good, denied)).toEqual({ ...good, error: denied.error })
    for (const fail of [
      { ...denied, scopeId: 'scope-b' }, { ...denied, scopeId: undefined },
      { ...denied, group: 'claude' as const },
      ...['NO_KEY', 'KEY_INVALID', 'USAGE_SCOPE_CHANGED'].map((code) => ({ ...denied, error: { code, detail: '' } })),
    ]) expect(mergeUsageSnapshot(good, fail)).toBe(fail)
    expect(mergeUsageSnapshot({ ...good, scopeId: undefined }, { ...denied, scopeId: undefined }).balance).toBeNull()
    expect(mergeUsageSnapshot(mergeUsageSnapshot(good, denied), good)).toBe(good)
  })

  it('does not expose RPC exception text, invent a 403 upstream failure, or assume the old scope', async () => {
    const api = client(async ({ force }) => {
      if (force) throw new Error('HTTP 403 raw secret in transport')
      return good
    })
    await api.readGatewayUsage('starapi', { group: 'codex' })
    const result = await api.readGatewayUsage('starapi', { group: 'codex', force: true })
    expect(result.error).toEqual({ code: 'USAGE_RPC', detail: '' })
    expect(result.balance).toBeNull()
    for (const lang of ['zh', 'en'] as const) {
      const t = createStaticTranslator(lang)
      expect(formatErrorText(t, result.error)).toContain('DSH')
      expect(formatErrorText(t, denied.error, 'StarAPI')).toContain('HTTP 403')
    }
  })
})
