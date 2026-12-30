// @vitest-environment happy-dom
import React from 'react'
import TestRenderer, { act } from 'react-test-renderer'
import { Button, QuotaProgressBar } from 'dsh-provider-ui'
import { afterEach, describe, expect, it, vi } from 'vitest'
import { createStaticTranslator } from '../src/client/i18n.js'
import { createStarapiClientApi } from '../src/client/remote.js'
import { ProvidersTab } from '../src/client/settings/ProvidersTab.js'
import type { GrokOauthStateView, GroupStateView, UsageSnapshot } from '../src/shared/rpc-contract.js'
import { nodeText } from './helpers/text.js'

const t = createStaticTranslator('en')
const model = {
  id: 'fixture-model', hideKey: 'xai/fixture-model', providerId: 'xai', group: 'grok-xai',
  efforts: [], maxTokens: null, contextWindow: null, hidden: true,
} as const
const ready: GroupStateView = {
  group: 'grok-xai', providerId: 'xai', gateway: 'xai', baseURL: 'https://api.x.ai/v1',
  keySet: true, configured: true, routeReady: true, allHidden: false, canEdit: true,
  needsRepair: false, repairReasons: [], models: [{ ...model, efforts: [] }],
  job: { running: false, phase: 'idle', error: null, detail: null, done: 0, total: 0, finishedAt: null },
  report: null,
}
const oauth: GrokOauthStateView = {
  authAvailable: true, methodLabel: 'xAI OAuth', status: 'idle', inFlight: false, notices: [], error: null,
}
const quota: UsageSnapshot = {
  status: 'ok', gateway: 'xai', group: 'grok-xai', updatedAt: '2026-12-01T00:00:00Z',
  balance: null, unit: null, todayRequests: null, todayTokens: null,
  subscription: { plan: 'Fixture SuperGrok', percent: 39, period: 'weekly', products: [] },
}
const pending: GrokOauthStateView = {
  ...oauth, status: 'pending', inFlight: true,
  notices: [{ message: '', code: 'FAKE-1234', url: 'https://example.test/verify' }],
}

const renderers = new Set<TestRenderer.ReactTestRenderer>()
afterEach(async () => {
  await act(async () => { for (const renderer of renderers) renderer.unmount() })
  renderers.clear()
})

async function mount(initial: GroupStateView, initialUsage = quota) {
  let state = initial
  let renderer!: TestRenderer.ReactTestRenderer
  const api = {
    ...createStarapiClientApi({}),
    readGatewayUsage: vi.fn(async () => initialUsage),
    startGrokSignIn: vi.fn(async () => ({ ...state, oauth: { ...state.oauth, ...pending } })),
    cancelGrokSignIn: vi.fn(async () => ({ ...state, oauth: { ...pending, ...state.oauth, status: 'cancelled' as const, inFlight: false } })),
    startConnect: vi.fn(async () => state),
    removeGroup: vi.fn(async () => state),
  }
  const props = () => ({ api, active: true, t, onGroupUpdated: update, groups: { 'grok-xai': state } })
  function update(next: GroupStateView) {
    state = next
    renderer.update(<ProvidersTab {...props()} />)
  }
  await act(async () => { renderer = TestRenderer.create(<ProvidersTab {...props()} />) })
  renderers.add(renderer)
  const card = () => renderer.root.find((node) => node.type === 'article' && node.props['data-testid'] === 'grok-provider-card')
  const buttons = (key: string) => card().findAllByType(Button).filter((node) => node.props.children === t(key))
  const refresh = (next: GroupStateView) => act(async () => update(next))
  return { api, card, buttons, refresh, text: () => nodeText(card()) }
}

describe('Grok subscription re-authentication in Providers & Keys', () => {
  it('shows partial usage without a guessed aggregate or login warning, and still allows a refresh', async () => {
    const view = await mount({ ...ready, oauth }, {
      ...quota, subscription: {
        plan: 'Fixture Partial Plan', percent: null, period: 'weekly', products: [{ product: 'chat', percent: 17 }],
        prepaidBalance: 2.35, resetAt: '2026-12-31T00:00:00Z',
      },
    })
    expect(view.text()).toContain(t('grok.usage.quotaUnavailable'))
    expect(view.text()).toContain('Fixture Partial Plan')
    expect(view.text()).toContain('chat 17%')
    expect(view.text()).toContain('$2.35')
    expect(view.text()).not.toContain('chat 83%')
    expect(view.text()).not.toContain(t('grok.badge.signInRequired'))
    expect(view.card().findAllByType(QuotaProgressBar)).toHaveLength(0)
    await act(async () => view.buttons('usage.refresh')[0]!.props.onClick())
    expect(view.api.readGatewayUsage).toHaveBeenLastCalledWith('xai', { force: true, group: 'grok-xai' })
  })

  it('starts and retries a dedicated device flow for an expired grant without removing models or signing out', async () => {
    const expired = { ...ready, oauth: { ...oauth, reauthRequired: true } }
    const view = await mount(expired)
    const reconnect = () => view.buttons('grok.action.signInAgain')[0]!
    expect(reconnect().props.variant).toBe('primary')
    expect(view.buttons('grok.action.resyncModels')).toHaveLength(0)
    expect(view.text()).toContain(t('grok.badge.signInRequired'))
    expect(view.text()).not.toContain(t('grok.badge.signedIn'))
    expect(view.text()).toContain(t('badge.modelsCount', { visible: 0, total: 1 }))

    await act(async () => { reconnect().props.onClick(); reconnect().props.onClick() })
    expect(view.api.startGrokSignIn).toHaveBeenCalledTimes(1)
    expect(view.buttons('grok.action.signInAgain')).toHaveLength(0)
    expect(view.text()).toContain('FAKE-1234')
    expect(view.card().findByType('a').props.href).toBe('https://example.test/verify')

    await act(async () => { view.buttons('grok.action.cancelSignIn')[0]!.props.onClick() })
    expect(view.api.cancelGrokSignIn).toHaveBeenCalledTimes(1)
    expect(view.text()).toContain(t('grok.signInCancelled'))
    expect(view.text()).not.toContain('FAKE-1234')
    await act(async () => { reconnect().props.onClick() })
    await view.refresh({ ...expired, oauth: { ...pending, reauthRequired: true, status: 'failed', inFlight: false } })
    expect(view.text()).toContain(t('grok.signInFailed'))
    expect(view.text()).not.toContain('FAKE-1234')
    await act(async () => { reconnect().props.onClick() })

    await view.refresh({ ...ready, oauth: { ...oauth, reauthRequired: false, status: 'authorized' } })
    expect(view.buttons('grok.action.resyncModels')).toHaveLength(1)
    expect(reconnect().props.variant).toBe('subtle')
    expect(view.text()).toContain('Fixture SuperGrok')
    expect(view.api.startGrokSignIn).toHaveBeenCalledTimes(3)
    expect(view.api.startConnect).not.toHaveBeenCalled()
    expect(view.api.removeGroup).not.toHaveBeenCalled()
  })

  it('offers primary recovery for a configured route with no grant and explains unavailable authorization', async () => {
    const view = await mount({ ...ready, keySet: false, oauth: { ...oauth, authAvailable: false } })
    const reconnect = view.buttons('grok.action.signInAgain')[0]!
    expect(reconnect.props.variant).toBe('primary')
    expect(reconnect.props.disabled).toBe(true)
    expect(view.text()).toContain(t('grok.authUnavailable'))
    expect(view.text()).toContain(t('grok.reauthRequired'))
    expect(view.api.readGatewayUsage).not.toHaveBeenCalled()
  })

  it('does not offer a cancel button for an attempt started from another DSH surface', async () => {
    const view = await mount({ ...ready, oauth: { ...oauth, inFlight: true } })
    expect(view.text()).toContain(t('grok.externalSignIn'))
    expect(view.buttons('grok.action.cancelSignIn')).toHaveLength(0)
    expect(view.buttons('grok.action.signInAgain')).toHaveLength(0)
    await view.refresh({ ...ready, oauth })
    expect(view.buttons('grok.action.signInAgain')).toHaveLength(1)
  })

  it('uses definitive model-sync errors from older Hosts without letting a stale error override current grant state', async () => {
    const job = { ...ready.job, phase: 'failed' as const, error: 'GROK_SIGN_IN_REQUIRED' }
    const view = await mount({ ...ready, job, oauth })
    expect(view.buttons('grok.action.signInAgain')[0]!.props.variant).toBe('primary')
    await view.refresh({ ...ready, job, oauth: { ...oauth, reauthRequired: false, status: 'authorized' } })
    expect(view.buttons('grok.action.signInAgain')[0]!.props.variant).toBe('subtle')
    expect(view.buttons('grok.action.resyncModels')).toHaveLength(1)
    expect(view.text()).not.toContain(t('grok.badge.signInRequired'))
  })

  it('detects a definitive quota rejection even when a last-good snapshot kept its ok status', async () => {
    const view = await mount({ ...ready, oauth }, { ...quota, error: { code: 'GROK_SIGN_IN_REQUIRED', detail: '' } })
    expect(view.buttons('grok.action.signInAgain')[0]!.props.variant).toBe('primary')
    expect(view.text()).not.toContain('Fixture SuperGrok')
  })

  it('explains the xAI catalog scope and previews what the last rescan skipped', async () => {
    const skipped = ['a-img', 'b-img', 'c-img', 'd-img', 'e-img', 'f-img']
    const report = {
      at: 1_700_000_000_000,
      models: [{ id: 'fixture-model', verified: true, maxTokens: 4096 }],
      dropped: [], skipped, upstreamDown: false,
    }
    const view = await mount({ ...ready, report, oauth })
    expect(view.text()).toContain(t('grok.catalogScope'))
    expect(view.text()).toContain(t('grok.catalogLastScan', { count: 1, skipped: 6 }))
    expect(view.text()).toContain('a-img, b-img, c-img, d-img, e-img…')
    expect(view.text()).not.toContain('f-img')
    await act(async () => view.buttons('grok.action.resyncModels')[0]!.props.onClick())
    expect(view.api.startConnect).toHaveBeenCalledWith('grok-xai')
  })

  it('keeps healthy reconnect accessible without turning a transient refresh failure into an expired grant', async () => {
    const job = { ...ready.job, phase: 'failed' as const, error: 'GROK_TOKEN_REFRESH_FAILED', detail: 'HTTP 503' }
    const view = await mount({ ...ready, job, oauth })
    expect(view.text()).toContain('Try again later.')
    expect(view.text()).not.toContain(t('grok.badge.signInRequired'))
    expect(view.buttons('grok.action.signInAgain')[0]!.props.variant).toBe('subtle')
    expect(view.buttons('grok.action.resyncModels')).toHaveLength(1)
  })
})
