import { describe, expect, it, vi } from 'vitest'
import type { ConfigEditorLike, HostContextLike, HostCredentialGrantRecord } from '../src/core/backend.js'
import {
  CatalogStore,
  GROK_BILLING_URL,
  GROK_CREDENTIAL_KEY,
  GROK_MODELS_URL,
  GROK_SETTINGS_URL,
  GROK_TOKEN_URL,
  liveHostConfig,
  PiAiProviderBackend,
  resolveGrokAccessToken,
  ThirdPartyController,
} from '../src/index.js'
import type { AuthorizationServiceLike, StoredProviderProfile } from '../src/index.js'

const group = 'grok-xai' as const
const expired = () => Date.now() - 30_000
const fresh = () => Date.now() + 3_600_000

function grant(access: string, refresh: string | undefined, expires: number): HostCredentialGrantRecord {
  return { kind: 'grant', payload: { type: 'oauth', access, refresh, expires, opaque: 'preserve' } }
}

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { promise, resolve }
}

function makeHost(initial: HostCredentialGrantRecord | undefined, fetchImpl: typeof fetch) {
  let record = initial
  let tail: Promise<unknown> = Promise.resolve()
  const deleteRecord = vi.fn(async () => { record = undefined })
  const credentials: HostContextLike['credentials'] = {
    describe: async () => undefined,
    resolve: async () => undefined,
    set: async () => {},
    unset: async () => {},
    describeRecord: async () => record ? { configured: true, kind: record.kind } : undefined,
    readRecord: async () => record && structuredClone(record),
    modifyRecord: async (key, update) => {
      expect(key).toBe(GROK_CREDENTIAL_KEY)
      const write = tail.then(async () => {
        record = (await update(record)) ?? record
        return record
      })
      tail = write.catch(() => undefined)
      return write
    },
    deleteRecord,
  }
  const attempts: Array<{
    signal?: AbortSignal
    settle: (outcome: { status: string }) => void
  }> = []
  let externalAttempt = false
  const cancel = vi.fn()
  const begin = vi.fn<AuthorizationServiceLike['begin']>(({ key, method, interaction, signal }) => {
    expect({ key, method }).toEqual({ key: GROK_CREDENTIAL_KEY, method: 'oauth' })
    const attempt = deferred<{ status: string }>()
    attempts.push({ signal, settle: attempt.resolve })
    signal?.addEventListener('abort', () => attempt.resolve({ status: 'cancelled' }))
    interaction.notify({ message: 'Verify in browser', url: 'https://auth.x.ai/device', code: 'ABCD-1234' })
    return attempt.promise
  })
  const auth: AuthorizationServiceLike = {
    describe: vi.fn(() => ({ inFlight: externalAttempt, methods: [{ id: 'oauth', label: 'xAI Device OAuth' }] })),
    begin,
    cancel,
  }
  const stream = vi.fn(async function* () {
    yield { type: 'text-delta', text: 'pong' }
    yield { type: 'finish', reason: { kind: 'stop' } }
  })
  const config: { providers: Record<string, StoredProviderProfile> } = {
    providers: { xai: { displayName: 'My Grok route', models: [{ id: 'grok-4.7' }] } },
  }
  const entry = { options: { id: 'llm-pi-ai', config } }
  const editor: ConfigEditorLike = {
    entries: () => [entry],
    edit: async (_entry, change) => { entry.options.config = change(entry.options.config) as typeof config },
  }
  const ctx: HostContextLike = {
    get: (name) => {
      if (name === 'authorization') return auth
      if (name === 'configEditor') return editor
      if (name === 'llm') return { stream, resolveModelInfo: async () => ({}) }
      return undefined
    },
    credentials,
  }
  const controller = new ThirdPartyController({
    ctx, fetchImpl, backend: new PiAiProviderBackend(ctx), catalog: new CatalogStore(null), config: liveHostConfig({}),
  })
  return {
    auth, attempts, begin, cancel, controller, ctx, deleteRecord, stream,
    state: () => controller.getGroupState(group),
    readUsage: () => controller.readUsage({ group, force: true }),
    setExternalAttempt(value: boolean) { externalAttempt = value },
    async commit(replacement: HostCredentialGrantRecord) {
      await credentials.modifyRecord!(GROK_CREDENTIAL_KEY, () => replacement)
    },
    get record() { return record },
    get profile() { return entry.options.config.providers.xai },
  }
}

function serviceResponse(url: string): Response {
  if (url === GROK_MODELS_URL) {
    return Response.json({ data: [{ id: 'grok-4.7', context_length: 500_000, completion_text_token_price: 100_000 }] })
  }
  if (url.startsWith(`${GROK_MODELS_URL}/`)) return Response.json({ capabilities: {} })
  if (url === GROK_BILLING_URL) return Response.json({ config: { creditUsagePercent: 20 } })
  if (url === GROK_SETTINGS_URL) return Response.json({})
  throw new Error(`Unexpected mocked URL: ${url}`)
}

describe('Grok device OAuth recovery', () => {
  it('finds a locally unusable grant without redeeming refresh tokens during state polling', async () => {
    const fetchImpl = vi.fn<typeof fetch>()
    const host = makeHost(grant('expired-access', undefined, expired()), fetchImpl)
    expect(await host.state()).toMatchObject({ keySet: true, oauth: { authAvailable: true, reauthRequired: true } })

    await host.commit(grant('expired-access', 'still-renewable', expired()))
    expect(await host.state()).toMatchObject({ keySet: true, oauth: { reauthRequired: false } })

    await host.commit({ kind: 'api-key' })
    expect(await host.state()).toMatchObject({ keySet: true, oauth: { reauthRequired: true } })
    await host.ctx.credentials.deleteRecord!(GROK_CREDENTIAL_KEY)
    expect(await host.state()).toMatchObject({ keySet: false, oauth: { reauthRequired: false } })
    expect(fetchImpl).not.toHaveBeenCalled()
  })

  it('classifies invalid_grant, supports cancellation and retry, and replaces the grant only on success', async () => {
    const old = grant('expired-access', 'revoked-refresh', expired())
    const replacement = grant('replacement-access', 'replacement-refresh', fresh())
    const fetchImpl = vi.fn<typeof fetch>(async (input) => {
      if (String(input) === GROK_TOKEN_URL) {
        return Response.json({ error: 'invalid_grant', error_description: 'private detail: revoked-refresh' }, { status: 400 })
      }
      return serviceResponse(String(input))
    })
    const host = makeHost(old, fetchImpl)

    // Generation's preflight reports the actionable code without asking the LLM to refresh again.
    const quickTest = await host.controller.testModel({ group, model: 'grok-4.7' })
    expect(quickTest).toMatchObject({ passed: false, failure: { code: 'GROK_SIGN_IN_REQUIRED' } })
    expect(JSON.stringify(quickTest)).not.toContain('revoked-refresh')
    expect(host.stream).not.toHaveBeenCalled()
    expect(await host.readUsage()).toMatchObject({ error: { code: 'GROK_SIGN_IN_REQUIRED' } })
    await host.controller.startConnect(group)
    await vi.waitFor(async () => expect((await host.state()).job.error).toBe('GROK_SIGN_IN_REQUIRED'))
    expect(fetchImpl).toHaveBeenCalledTimes(1)
    expect(await host.state()).toMatchObject({ keySet: true, oauth: { reauthRequired: true } })
    expect(host.profile?.displayName).toBe('My Grok route')

    expect(await host.controller.startGrokSignIn()).toMatchObject({ oauth: {
      status: 'pending', reauthRequired: true, notices: [{ code: 'ABCD-1234' }],
    } })
    await host.controller.startGrokSignIn()
    expect(host.begin).toHaveBeenCalledTimes(1)
    expect(host.record).toEqual(old)
    expect(await host.controller.cancelGrokSignIn()).toMatchObject({ oauth: { status: 'cancelled', reauthRequired: true } })
    expect(host.attempts[0]?.signal?.aborted).toBe(true)
    expect(host.record).toEqual(old)

    await host.controller.startGrokSignIn()
    await host.commit(replacement)
    host.attempts[1]?.settle({ status: 'authorized' })
    await vi.waitFor(async () => expect(await host.state()).toMatchObject({
      keySet: true, oauth: { status: 'authorized', reauthRequired: false }, job: { phase: 'done', running: false },
    }))
    expect(await host.readUsage()).toMatchObject({ status: 'ok', subscription: { percent: 20 } })
    expect(host.profile?.displayName).toBe('My Grok route')
    expect(host.record).toEqual(replacement)
    expect(host.deleteRecord).not.toHaveBeenCalled()
  })

  it.each([
    [429, { error: 'temporarily_unavailable' }],
    [503, { error: 'server_error' }],
    [401, { error: 'invalid_client' }],
    [400, { error: 'invalid_request' }],
  ])('does not require reauthorization after a non-grant refresh error (HTTP %i)', async (status, body) => {
    const initial = grant('expired-access', 'still-valid-refresh', expired())
    let refreshes = 0
    const host = makeHost(initial, async (input) => {
      if (String(input) !== GROK_TOKEN_URL) return serviceResponse(String(input))
      return ++refreshes === 1
        ? Response.json(body, { status })
        : Response.json({ access_token: 'rotated-access', refresh_token: 'rotated-refresh', expires_in: 3600 })
    })
    expect(await host.readUsage()).toMatchObject({ error: { code: 'GROK_TOKEN_REFRESH_FAILED' } })
    expect(await host.state()).toMatchObject({ keySet: true, oauth: { reauthRequired: false } })
    expect(host.record).toEqual(initial)
    expect(await host.readUsage()).toMatchObject({ status: 'ok' })
    expect(host.record?.payload).toMatchObject({ refresh: 'rotated-refresh', opaque: 'preserve' })
    expect(host.deleteRecord).not.toHaveBeenCalled()
  })

  it('does not treat a billing entitlement denial as an OAuth rejection', async () => {
    const host = makeHost(grant('good-access', 'good-refresh', fresh()), async (input) => {
      if (String(input) === GROK_BILLING_URL) return Response.json({}, { status: 403 })
      return serviceResponse(String(input))
    })
    expect(await host.readUsage()).toMatchObject({ error: { code: 'UPSTREAM' } })
    expect(await host.state()).toMatchObject({ keySet: true, oauth: { reauthRequired: false } })
  })

  it('keeps the live grant, settings plan, and reported balances even when billing omits the overall quota', async () => {
    const initial = grant('good-access', 'good-refresh', fresh())
    const host = makeHost(initial, async (input) => {
      if (String(input) === GROK_BILLING_URL) {
        return Response.json({ config: { prepaidBalance: { val: 235 }, onDemandUsed: { val: 5 }, onDemandCap: { val: 10 } } })
      }
      if (String(input) === GROK_SETTINGS_URL) return Response.json({ subscription_tier_display: 'Fixture Plan' })
      return serviceResponse(String(input))
    })
    expect(await host.readUsage()).toMatchObject({
      status: 'ok', balance: 2.35, unit: 'USD', subscription: { percent: null, plan: 'Fixture Plan', products: [] },
    })
    expect(await host.state()).toMatchObject({ keySet: true, oauth: { reauthRequired: false } })
    expect(host.record).toEqual(initial)
    await host.controller.disposeAsync()
  })

  it('waits for a previous sync but cannot attach its late 401 to credentials committed by reauthorization', async () => {
    const oldModels = deferred<Response>()
    const sawOldModels = deferred<void>()
    const host = makeHost(grant('old-access', 'old-refresh', fresh()), async (input, init) => {
      const url = String(input)
      if (url === GROK_MODELS_URL && new Headers(init?.headers).get('authorization') === 'Bearer old-access') {
        sawOldModels.resolve()
        return oldModels.promise
      }
      return serviceResponse(url)
    })
    await host.controller.startConnect(group)
    await sawOldModels.promise
    await host.controller.startGrokSignIn()
    await host.commit(grant('replacement-access', 'replacement-refresh', fresh()))
    host.attempts[0]?.settle({ status: 'authorized' })
    await vi.waitFor(async () => expect((await host.state()).oauth?.status).toBe('authorized'))
    oldModels.resolve(Response.json({}, { status: 401 }))

    await vi.waitFor(async () => expect(await host.state()).toMatchObject({
      oauth: { reauthRequired: false }, job: { phase: 'done', error: null },
    }))
    expect(await host.readUsage()).toMatchObject({ status: 'ok' })
  })

  it('serializes a concurrent refresh and sign-in commit so the replacement grant wins', async () => {
    const initial = grant('expired-access', 'old-refresh', expired())
    const replacement = grant('replacement-access', 'replacement-refresh', fresh())
    const refreshReply = deferred<Response>()
    const refreshStarted = deferred<void>()
    const host = makeHost(initial, async (input) => {
      if (String(input) === GROK_TOKEN_URL) {
        refreshStarted.resolve()
        return refreshReply.promise
      }
      return serviceResponse(String(input))
    })
    const oldRead = host.readUsage()
    await refreshStarted.promise

    await host.controller.startGrokSignIn()
    const commit = host.commit(replacement)
    expect(host.record).toEqual(initial)
    refreshReply.resolve(Response.json({ access_token: 'old-rotated-access', refresh_token: 'old-rotated-refresh' }))
    await commit
    host.attempts[0]?.settle({ status: 'authorized' })
    expect(await oldRead).toMatchObject({ status: 'ok' })
    await vi.waitFor(async () => expect(await host.state()).toMatchObject({
      oauth: { status: 'authorized', reauthRequired: false }, job: { phase: 'done' },
    }))
    expect(host.record).toEqual(replacement)
  })

  it('leaves other surfaces’ attempts alone and allows retry after a device-flow error', async () => {
    const initial = grant('expired-access', undefined, expired())
    const host = makeHost(initial, vi.fn<typeof fetch>())
    host.setExternalAttempt(true)
    const state = await host.controller.startGrokSignIn()
    expect(state.oauth).toMatchObject({ authAvailable: true, status: 'idle', inFlight: true })
    expect(host.begin).not.toHaveBeenCalled()
    await host.controller.cancelGrokSignIn()
    expect(host.cancel).not.toHaveBeenCalled()
    host.setExternalAttempt(false)

    host.begin.mockImplementationOnce(() => { throw new Error('Device authorization failed: private grant text') })
    await host.controller.startGrokSignIn()
    await vi.waitFor(async () => expect((await host.state()).oauth).toMatchObject({
      status: 'failed', inFlight: false, reauthRequired: true,
      error: 'xAI device sign-in failed; start a new attempt',
    }))
    expect((await host.controller.startGrokSignIn()).oauth?.status).toBe('pending')
    host.controller.dispose()
    expect(host.record).toEqual(initial)
    expect(host.cancel).not.toHaveBeenCalled()
  })

  it('reports unavailable when DSH has an authorization service but no xAI device flow', async () => {
    const host = makeHost(undefined, vi.fn<typeof fetch>())
    vi.mocked(host.auth.describe).mockReturnValue(undefined)
    expect((await host.state()).oauth?.authAvailable).toBe(false)
    await expect(host.controller.startGrokSignIn()).rejects.toMatchObject({ code: 'GROK_AUTH_UNAVAILABLE' })
    expect(host.begin).not.toHaveBeenCalled()
  })

  it.each([undefined, grant('replacement-expired-access', undefined, expired())])(
    'does not redeem a stale refresh token when the record changed before the store lock',
    async (current) => {
      const fetchImpl = vi.fn<typeof fetch>()
      const host = makeHost(grant('old-access', 'old-refresh', expired()), fetchImpl)
      host.ctx.credentials.modifyRecord = async (_key, update) => update(current)
      await expect(resolveGrokAccessToken(host.ctx, fetchImpl)).rejects.toMatchObject({ code: 'GROK_SIGN_IN_REQUIRED' })
      expect(fetchImpl).not.toHaveBeenCalled()
    },
  )
})
