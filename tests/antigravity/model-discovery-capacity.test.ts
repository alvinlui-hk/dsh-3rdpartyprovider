import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { PassThrough } from 'node:stream'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { afterEach, describe, expect, it, vi } from 'vitest'
import type { ResolvedAccount } from '../../src/antigravity/accounts/types.js'
import type { AgentLink } from '../../src/antigravity/protocol/agent-link.js'
import { AcpRuntimeManager } from '../../src/antigravity/runtime/acp-runtime.js'
import { buildSubprocessEnv } from '../../src/antigravity/runtime/process-env.js'
import { AntigravityAcpAdapter } from '../../src/antigravity/session/adapter.js'
import { CatalogStore } from '../../src/antigravity/session/catalog-store.js'

const cleanups: Array<() => Promise<void>> = []
afterEach(async () => {
  for (const clean of cleanups.splice(0).reverse()) await clean()
  vi.unstubAllEnvs()
})

function deferred<T>() {
  let resolve!: (value: T) => void
  const promise = new Promise<T>((done) => { resolve = done })
  return { resolve, promise }
}

async function fixture() {
  const dir = await mkdtemp(join(tmpdir(), 'agy-capacity-binary-'))
  cleanups.push(() => rm(dir, { recursive: true, force: true }))
  await writeFile(join(dir, process.platform === 'win32' ? 'agy.exe' : 'agy'), '')
  vi.stubEnv('AGY_CLI_BIN', undefined)
  vi.stubEnv('PATH', dir)
  const children: Array<{
    env: NodeJS.ProcessEnv
    initialized: () => boolean
    respond: (version?: string, name?: string) => void
  }> = []
  let binary: string | undefined
  let account: ResolvedAccount = { id: 'a', alias: 'A', system: true, home: tmpdir(), revision: 1 }
  const subprocess = {
    spawn: ({ env }: { env: NodeJS.ProcessEnv }) => {
      const stdin = new PassThrough()
      const stdout = new PassThrough()
      let requestId: string | number | undefined
      stdin.on('data', (chunk) => { requestId = JSON.parse(String(chunk)).id })
      children.push({
        env,
        initialized: () => requestId !== undefined,
        respond: (version, name = 'Antigravity ACP Server') => stdout.write(`${JSON.stringify({
          jsonrpc: '2.0', id: requestId,
          result: { protocolVersion: 1, ...(version === undefined ? {} : { agentInfo: { version, name } }) },
        })}\n`),
      })
      return {
        stdin, stdout,
        terminate: () => { stdin.end(); stdout.end() },
        waitForExit: async () => true,
      }
    },
  } as unknown as SubprocessRuntime
  const changed = vi.fn()
  const runtime = new AcpRuntimeManager({
    subprocess,
    readConfig: () => binary ? { agyCliPath: binary } : {},
    resolveAccount: () => account,
    disableIsolatedCliSettings: true,
    checkLowIntegrity: async () => false,
    onContextPolicyChanged: changed,
  })
  cleanups.push(() => runtime.dispose())
  return {
    runtime,
    children,
    changed,
    setBinary: (next: string | undefined) => { binary = next },
    setAccount: (id: string, revision: number) => { account = { ...account, id, revision } },
    waitForInitialize: async (index: number) => {
      await vi.waitFor(() => expect(children[index]?.initialized()).toBe(true))
      return children[index]!
    },
  }
}

describe('Antigravity effective context', () => {
  it.each([
    ['1.5.26', undefined, false], ['1.5.31', undefined, false], ['1.5.32', undefined, true],
    ['1.6.5', undefined, true], ['1.6.5-preview', undefined, false], ['2.0.0', undefined, false],
    [undefined, undefined, false], ['1.6.5', 'Wrapper', false],
  ] as const)('requires a verified stock handshake (%s, %s)', async (version, name, enabled) => {
    vi.stubEnv('AGY_CLI_AUTO_COMPACT_OVERRIDE', undefined)
    const { runtime, waitForInitialize, changed } = await fixture()
    const catalog = new CatalogStore({ hasExtendedContext: () => runtime.extendedContext })
    const ctx = async () => (await catalog.resolveModel('antigravity-acp', 'gemini-4-neon')).context?.contextWindow
    const started = runtime.getLink({})
    const child = await waitForInitialize(0)
    expect(child.env.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe('100%')
    expect(buildSubprocessEnv({ parent: {} }).AGY_CLI_AUTO_COMPACT_OVERRIDE).toBeUndefined()
    catalog.noteContextWindow('gemini-4-neon', 1_048_576)
    expect(await ctx()).toBe(512_000)
    child.respond(version, name)
    const link = await started
    expect(await ctx()).toBe(enabled ? 786_432 : 512_000)
    expect(changed).toHaveBeenCalledTimes(enabled ? 1 : 0)
    await runtime.recycle(link)
    expect(await ctx()).toBe(512_000)
  })

  it('preserves an explicit override without advertising the stock limit', async () => {
    vi.stubEnv('AGY_CLI_AUTO_COMPACT_OVERRIDE', '600000')
    const { runtime, setBinary, waitForInitialize } = await fixture()
    setBinary(process.execPath)
    const started = runtime.getLink({})
    const child = await waitForInitialize(0)
    expect(child.env.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBe('600000')
    child.respond('1.6.5')
    await started
    expect(runtime.extendedContext).toBe(false)
  })

  it.each(['settings', 'env'] as const)('does not opt an explicitly chosen binary into the override (%s)', async (choice) => {
    vi.stubEnv('AGY_CLI_AUTO_COMPACT_OVERRIDE', undefined)
    const { runtime, setBinary, waitForInitialize } = await fixture()
    if (choice === 'settings') setBinary(process.execPath)
    else vi.stubEnv('AGY_CLI_BIN', process.execPath)
    const started = runtime.getLink({})
    const child = await waitForInitialize(0)
    expect(child.env.AGY_CLI_AUTO_COMPACT_OVERRIDE).toBeUndefined()
    child.respond('1.6.5')
    await started
    expect(runtime.extendedContext).toBe(false)
  })

  it('does not let an earlier binary publish a late version after an A-B-A switch', async () => {
    vi.stubEnv('AGY_CLI_AUTO_COMPACT_OVERRIDE', undefined)
    const dir = await mkdtemp(join(tmpdir(), 'agy-model-capacity-test-'))
    const alternate = join(dir, 'alternate')
    await writeFile(alternate, '')
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    const { runtime, setBinary, changed, waitForInitialize } = await fixture()
    const first = runtime.getLink({})
    const child1 = await waitForInitialize(0)
    setBinary(alternate)
    await runtime.retireIfBinaryChanged()
    const second = runtime.getLink({})
    const child2 = await waitForInitialize(1)
    // A -> B -> A for executable selection must not promote the original A.
    setBinary(undefined)
    await runtime.retireIfBinaryChanged()
    const current = runtime.getLink({})
    const child3 = await waitForInitialize(2)
    child3.respond('1.5.26')
    await current
    child1.respond('1.6.5')
    child2.respond('1.6.5')
    await Promise.all([first, second])
    expect(runtime.extendedContext).toBe(false)
    expect(changed).not.toHaveBeenCalled()
  })

  it('does not let an earlier revision of the same account publish a late version', async () => {
    vi.stubEnv('AGY_CLI_AUTO_COMPACT_OVERRIDE', undefined)
    const { runtime, setAccount, changed, waitForInitialize } = await fixture()
    const first = runtime.getLink({})
    const child1 = await waitForInitialize(0)
    setAccount('a', 2)
    await runtime.retireIfAccountChanged()
    const next = runtime.getLink({})
    const child2 = await waitForInitialize(1)
    child2.respond('1.5.26')
    await next
    child1.respond('1.6.5')
    await first
    expect(runtime.extendedContext).toBe(false)
    expect(changed).not.toHaveBeenCalled()
  })

  it('uses only the verified model IDs, keeps smaller native windows, and never writes derived caps', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'agy-model-cache-test-'))
    cleanups.push(() => rm(dir, { recursive: true, force: true }))
    let extended = true
    const store = new CatalogStore({ cacheDir: dir, hasExtendedContext: () => extended })
    const resolved = async (id: string) => (await store.resolveModel('antigravity-acp', id)).context?.contextWindow
    for (const id of ['gemini-4-neon', 'gemini-4-carbon', 'gemini-4-hydrogen', 'gemini-helium',
      'gemini-pro-orchestrator', 'gemini-pro-orchestrator-neon']) expect(await resolved(id)).toBe(786_432)
    for (const id of ['claude-opus-5-5', 'claude-sonnet-5-5']) expect(await resolved(id)).toBe(872_000)
    expect(await resolved('gemini-pro-orchestrator-argon')).toBe(983_040)
    expect(await resolved('gemini-4-neon\n')).toBe(512_000)
    expect(await resolved('claude-opus-5-5-private')).toBe(200_000)
    expect(await resolved('unexpected-alias')).toBe(128_000)

    store.observeAvailableModels({ availableModels: [{ modelId: 'claude-opus-5-5' }, { modelId: 'gemini-4-carbon' }] })
    store.noteContextWindow('claude-opus-5-5', 1_000_000)
    store.noteContextWindow('gemini-4-carbon', 200_000)
    store.noteContextWindow('unexpected-alias', 1_000_000)
    expect(await resolved('gemini-4-carbon')).toBe(200_000)
    expect(await resolved('unexpected-alias')).toBe(512_000)
    await store.flush()
    const saved = JSON.parse(await readFile(join(dir, 'catalog.json'), 'utf8')) as {
      models: Array<{ id: string; contextWindow?: number }>
    }
    expect(saved.models.find(({ id }) => id === 'claude-opus-5-5')?.contextWindow).toBe(1_000_000)
    expect(saved.models.some(({ id }) => id === 'gemini-pro-orchestrator-argon')).toBe(false)
    const reopened = new CatalogStore({ cacheDir: dir })
    expect((await reopened.resolveModel('antigravity-acp', 'claude-opus-5-5')).context?.contextWindow).toBe(512_000)
    extended = false
    expect(await resolved('claude-opus-5-5')).toBe(512_000)
    expect(await resolved('gemini-4-carbon')).toBe(200_000)
  })
})

describe('Antigravity model discovery freshness', () => {
  it('selects native thought options over broader family tiers and does not guess defaults', async () => {
    const catalog = new CatalogStore({ loadCliModels: async () => [
      { id: 'gemini-4-neon', name: 'Neon', tiers: ['low', 'high', 'xhigh'] },
      { id: 'cli-only', name: 'CLI only', tiers: ['medium', 'high'] },
    ] })
    await catalog.refreshCliModels()
    catalog.observeAvailableModels({ availableModels: [{ modelId: 'gemini-4-neon-high' }] })
    const reasoning = async (id: string) => (await catalog.resolveModel('antigravity-acp', id)).reasoning
    expect((await reasoning('gemini-4-neon'))?.efforts.map(({ id }) => String(id))).toEqual(['high'])
    expect((await reasoning('cli-only'))?.defaultEffort).toBeUndefined()

    catalog.observeConfigOptions([{
      type: 'select', category: 'thought_level', id: 'thought', name: 'Effort',
      options: [{ value: 'low', name: 'Low' }], currentValue: 'low',
    }], { modelId: 'gemini-4-neon', authoritative: true })
    expect((await reasoning('gemini-4-neon'))?.efforts.map(({ id }) => String(id))).toEqual(['low'])
    expect(String((await reasoning('gemini-4-neon'))?.defaultEffort)).toBe('low')
    expect(await reasoning('not-observed')).toBeUndefined()

    catalog.observeConfigOptions([{
      type: 'select', category: 'thought_level', id: 'thought', name: 'Effort', options: [], currentValue: '',
    }], { modelId: 'gemini-4-neon', authoritative: true })
    expect(await reasoning('gemini-4-neon')).toBeUndefined()
  })

  it('does not downgrade explicit refresh to a passive scan or re-run it for a different account', async () => {
    const initial = deferred<readonly { id: string; name: string }[]>()
    const loader = vi.fn(async (force?: boolean) => force ? [{ id: 'new', name: 'New' }] : initial.promise)
    const catalog = new CatalogStore({ loadCliModels: loader })
    catalog.observeAvailableModels({ availableModels: [{ modelId: 'retired' }] })
    const passive = catalog.refreshCliModels(false)
    const forced = catalog.refreshCliModels(true)
    initial.resolve([{ id: 'retired', name: 'Retired' }])
    await Promise.all([passive, forced])
    expect(loader.mock.calls).toEqual([[false], [true]])
    expect((await catalog.listAllModels()).map(({ id }) => id)).toEqual(['new'])

    const previous = deferred<readonly { id: string; name: string }[]>()
    loader.mockClear().mockImplementationOnce(() => previous.promise)
    catalog.clearCliModels()
    const stalePassive = catalog.refreshCliModels(false)
    const staleForced = catalog.refreshCliModels(true)
    catalog.resetForAccountChange()
    previous.resolve([{ id: 'previous', name: 'Previous' }])
    await Promise.all([stalePassive, staleForced])
    expect(loader.mock.calls).toEqual([[false]])
  })

  it('discards completed ACP discovery from the previous CLI selection', async () => {
    const catalog = new CatalogStore()
    const session = deferred<{ sessionId: string; availableModels: Array<{ modelId: string }> }>()
    const closeSession = vi.fn(async () => ({}))
    const newSession = vi.fn(() => session.promise)
    const link = { newSession, closeSession } as unknown as AgentLink
    const adapter = new AntigravityAcpAdapter({ catalog, getLink: async () => link,
      recycleLink: async () => {}, readSettings: () => ({}) })
    cleanups.push(() => adapter.dispose())
    const discovery = adapter.discoverModels()
    const staleResult = expect(discovery).rejects.toMatchObject({ code: 'ABORTED' })
    await vi.waitFor(() => expect(newSession).toHaveBeenCalledOnce())
    catalog.clearCliModels()
    session.resolve({ sessionId: 'stale', availableModels: [{ modelId: 'previous' }] })
    await staleResult
    expect(await catalog.listAllModels()).toEqual([])
    expect(closeSession).toHaveBeenCalledOnce()
  })
})
