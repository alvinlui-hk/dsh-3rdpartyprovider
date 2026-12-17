/**
 * Debug Pass 1 Audit Regression Suite ([F-01] through [F-18]).
 *
 * Verifies DSH 0.3.0-rc.2 contract alignment, turn-runner & session lifecycle hardening,
 * shared AgentLink abort isolation, MCP bridge & OTEL 413 safety, Windows/macOS relogin
 * conversation DB preservation, CatalogStore cold-start union & account isolation, and
 * Go RE2 / JSON Schema normalization edge cases.
 */
import { closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import {
  CONTEXT_WINDOW_EXCEEDED_CODE,
  EMPTY_RESPONSE_CODE,
  IMAGE_OFFLOAD_REQUIRED_CODE,
  QUOTA_EXCEEDED_CODE,
  ReasoningEffortId,
  ToolCallId,
  createAssistantMessage,
  createSystemMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, RequestMessage, StreamChunk, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { AttachmentId, ImageAttachmentRef, ImageVariantId } from '@deepseek-ai/dsh-attachment'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { AnyMessage, SessionConfigOption } from '@agentclientprotocol/sdk'
import { AccountsManager } from '../../src/antigravity/accounts/manager.js'
import type { AgyAuthDriver } from '../../src/antigravity/accounts/agy-auth-driver.js'
import { CLI_TOKEN_SUBPATH, ensureAccountSubdirs } from '../../src/antigravity/accounts/isolation.js'
import { McpToolBridge } from '../../src/antigravity/bridge/mcp-bridge.js'
import { OTEL_AUTH_HEADER, OTEL_MAX_BODY_BYTES, OTEL_TRACES_PATH } from '../../src/antigravity/bridge/otel-receiver.js'
import { AntigravityHostController } from '../../src/antigravity/host.js'
import { AGY_LINK_ERROR, AgentLink, AgentLinkError } from '../../src/antigravity/protocol/agent-link.js'
import type { AgentLinkHandlers } from '../../src/antigravity/protocol/agent-link.js'
import { AGY_CLI_INSTALL_ERROR, AgyCliInstallError } from '../../src/antigravity/runtime/agy-cli-install.js'
import { AGY_PROVIDER_ID, AntigravityAcpAdapter } from '../../src/antigravity/session/adapter.js'
import { CatalogStore } from '../../src/antigravity/session/catalog-store.js'
import { SessionCoordinator } from '../../src/antigravity/session/session-coordinator.js'
import { createFileSessionStore } from '../../src/antigravity/session/session-store.js'
import { inspectToolArguments, planExposedTools, renderToolSignature } from '../../src/antigravity/session/tool-args.js'
import { sanitizeRe2Pattern, sanitizeToolSchema } from '../../src/antigravity/session/tool-schema.js'
import { buildFullPrompt, fitMessagesToBudget, latestUserRequest } from '../../src/antigravity/session/transcript.js'
import { AGY_TURN_ERROR, PromptTurn, classifyUpstreamFailure, describeUpstreamErrorNotice } from '../../src/antigravity/session/turn-runner.js'

const tempDirs: string[] = []
const activeBridges: McpToolBridge[] = []

afterEach(async () => {
  for (const bridge of activeBridges.splice(0)) {
    await bridge.close().catch(() => undefined)
  }
  for (const dir of tempDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true })
  }
})

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix))
  tempDirs.push(dir)
  return dir
}

function makeConfigOptions(model = 'gemini-4-hydrogen', effort = 'high'): SessionConfigOption[] {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: model,
      options: [
        { value: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' },
        { value: 'gemini-4-carbon', name: 'Gemini 4 Carbon' },
        { value: 'claude-opus-5-5', name: 'Claude Opus 5.5' },
      ],
    },
    {
      id: 'thought_level',
      name: 'Thought Level',
      category: 'thought_level',
      type: 'select',
      currentValue: effort,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'medium', name: 'Medium' },
        { value: 'high', name: 'High' },
        { value: 'xhigh', name: 'Extra High' },
      ],
    },
  ]
}

function createDuplexPair() {
  const clientToAgent = new TransformStream<AnyMessage, AnyMessage>()
  const agentToClient = new TransformStream<AnyMessage, AnyMessage>()
  return {
    clientStream: {
      writable: clientToAgent.writable,
      readable: agentToClient.readable,
    },
    agentIn: clientToAgent.readable,
    agentOut: agentToClient.writable.getWriter(),
  }
}

describe('Debug Pass 1 Audit Regressions ([F-01]..[F-18])', () => {
  it('[F-01] exposes retryable AGY_* + DSH codes on providerRetryPolicy() and maps 429/5xx/quota/context-overflow notices', async () => {
    const catalog = new CatalogStore()
    const adapter = new AntigravityAcpAdapter({
      catalog,
      getLink: async () => ({ closed: false } as never),
      recycleLink: async () => {},
      readSettings: () => ({}),
    })

    const policy = adapter.providerRetryPolicy(AGY_PROVIDER_ID)
    expect(policy.mode).toBe('normal')
    if (policy.mode === 'normal') {
      expect(policy.retryableCodes).toEqual(
        expect.arrayContaining([
          EMPTY_RESPONSE_CODE,
          'INVALID_TOOL_ARGUMENTS',
          'RATE_LIMIT',
          'SERVER',
          'TIMEOUT',
          'TRANSPORT',
          AGY_TURN_ERROR.EMPTY_RESPONSE,
          AGY_LINK_ERROR.LINK_CLOSED,
          AGY_LINK_ERROR.REQUEST_TIMEOUT,
          AGY_LINK_ERROR.HANDSHAKE_TIMEOUT,
        ]),
      )
    }

    const rateRaw = '⚠ RESOURCE_EXHAUSTED (code 429): Per-minute request rate limit exceeded'
    expect(classifyUpstreamFailure(rateRaw, describeUpstreamErrorNotice(rateRaw, false)!)).toMatchObject({
      code: 'RATE_LIMIT',
      status: 429,
    })

    const serverRaw = '⚠ UNAVAILABLE (code 503): Upstream service temporarily unavailable'
    expect(classifyUpstreamFailure(serverRaw, describeUpstreamErrorNotice(serverRaw, false)!)).toMatchObject({
      code: 'SERVER',
      status: 503,
    })

    const quotaRaw = '⚠ 5-hour usage limit reached for this model'
    expect(classifyUpstreamFailure(quotaRaw, describeUpstreamErrorNotice(quotaRaw, false)!)).toMatchObject({
      code: QUOTA_EXCEEDED_CODE,
      status: 429,
    })

    const ctxRaw = '⚠ INVALID_ARGUMENT (code 400): prompt is too long: 210000 tokens > 200000 maximum'
    expect(classifyUpstreamFailure(ctxRaw, describeUpstreamErrorNotice(ctxRaw, false)!)).toMatchObject({
      code: CONTEXT_WINDOW_EXCEEDED_CODE,
      status: 400,
    })

    // JSON-RPC prompt rejection with context overflow emits CONTEXT_WINDOW_EXCEEDED cleanly without marking link dirty
    const terminations: Array<{ clean?: boolean }> = []
    const turn = new PromptTurn('sess-ctx-overflow', {
      link: {
        prompt: async () => {
          throw new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, 'ACP refused prompt', {
            jsonRpc: { code: -32602, message: 'This model maximum context length is 200000 tokens' },
          })
        },
        cancel: async () => {},
      } as never,
      bridge: { hasPending: () => false } as never,
      bridgeOwner: 'owner-ctx',
      promptTimeoutMs: 10_000,
      parkSettleMs: 5,
      onTerminate: (_reason, info) => terminations.push({ clean: info?.clean }),
    })
    turn.startPrompt([{ type: 'text', text: 'huge' }])
    const chunks: StreamChunk[] = []
    for (;;) {
      const chunk = await turn.nextChunk()
      if (!chunk) break
      chunks.push(chunk)
    }
    expect(chunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: CONTEXT_WINDOW_EXCEEDED_CODE } },
    })
    expect(terminations).toEqual([{ clean: true }])

    await adapter.dispose()
  })

  it('[F-02] & [F-03] strips MCP bridge tools & <dsh-tool-policy> on auxiliary purposes and preserves user defaultEffort during QuickTest', async () => {
    const dir = makeTempDir('agy-f02-f03-')
    const catalog = new CatalogStore({ cacheDir: dir })
    catalog.observeConfigOptions(makeConfigOptions('gemini-4-hydrogen', 'xhigh'), { authoritative: true })
    await catalog.flush()

    let handlers: AgentLinkHandlers | undefined
    const seenNewSessions: Array<{ mcpServers: unknown[]; meta: unknown }> = []
    const seenPrompts: string[] = []

    const fakeLink = {
      closed: false,
      supportsSystemPromptAppend: () => false,
      supportsResumeSession: () => true,
      supportsForkSession: () => true,
      newSession: async (req: { mcpServers: unknown[]; _meta?: unknown }) => {
        seenNewSessions.push({ mcpServers: req.mcpServers, meta: req._meta })
        // Upstream raw session/new defaults thought_level to 'low'!
        return {
          sessionId: `acp-aux-${seenNewSessions.length}`,
          configOptions: makeConfigOptions('gemini-4-hydrogen', 'low'),
        }
      },
      setConfigOption: async (req: { configId: string; value: string }) => ({
        configOptions: makeConfigOptions(
          'gemini-4-hydrogen',
          req.configId === 'thought_level' ? req.value : 'low',
        ),
      }),
      setMode: async () => ({}),
      closeSession: async () => {},
      cancel: async () => {},
      prompt: async (req: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
        seenPrompts.push(req.prompt.map((b) => b.text ?? '').join('\n'))
        handlers?.onSessionUpdate?.({
          sessionId: req.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'pong' } },
        } as never)
        return { stopReason: 'end_turn' as const }
      },
    }

    const adapter = new AntigravityAcpAdapter({
      cwd: dir,
      catalog,
      getLink: async (h) => {
        handlers = h
        return fakeLink as never
      },
      recycleLink: async () => {},
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })

    const sampleTool: ToolSchema = {
      name: 'pwsh',
      description: 'Run PowerShell',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    }

    // 1. Auxiliary `compaction` call with `tools` attached must NOT mount dsh-tools or inject <dsh-tool-policy>
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'summarize history' }], source: { kind: 'user' } })
    for await (const _chunk of adapter.stream({
      provider: AGY_PROVIDER_ID,
      model: 'gemini-4-hydrogen',
      purpose: 'compaction',
      tools: [sampleTool],
      messages: [u1],
    })) {
      // drain
    }
    expect(seenNewSessions[0]?.mcpServers).toEqual([])
    expect(seenNewSessions[0]?.meta).toEqual({ disableBuiltInTools: true })
    expect(seenPrompts[0]).not.toContain('<dsh-tool-policy>')
    expect(seenPrompts[0]).not.toContain('<dsh-tool-signatures>')

    // 2. Host QuickTest (`testModel`) passes `purpose: 'quick-test'` and must NOT overwrite `'xhigh'` with `'low'`
    const seenPurposes: Array<string | undefined> = []
    const fakeLlm = {
      registerAdapter: () => () => {},
      stream: (req: GenerateOptions) => {
        seenPurposes.push(req.purpose)
        return adapter.stream(req)
      },
    }
    const host = new AntigravityHostController({
      ctx: {
        llm: fakeLlm,
        get(name: string) {
          if (name === 'llm') return fakeLlm
          return undefined
        },
      },
      readHiddenModels: () => [],
      readAgyConfig: () => ({}),
      cacheDir: null,
      accountsDir: null,
      findCli: () => undefined,
    })
    host.catalog.observeConfigOptions(makeConfigOptions('gemini-4-hydrogen', 'xhigh'), { authoritative: true })

    try {
      const quickRes = await host.testModel({ model: 'gemini-4-hydrogen' })
      expect(quickRes.passed).toBe(true)
      expect(seenPurposes).toEqual(['quick-test'])
      const resolvedAfter = await catalog.resolveModel(AGY_PROVIDER_ID, 'gemini-4-hydrogen')
      expect(resolvedAfter.reasoning?.defaultEffort?.toString()).toBe('xhigh')
    } finally {
      await host.dispose()
      await adapter.dispose()
    }
  })

  it('[F-04] supports readImageRequest + readImage fallback, offloaded readonlyPath recovery, IMAGE_OFFLOAD_REQUIRED, imageRequestPricing, and resolveModel AbortSignal', async () => {
    let cliGateResolve!: () => void
    const cliGate = new Promise<void>((resolve) => {
      cliGateResolve = resolve
    })
    const catalog = new CatalogStore({
      loadCliModels: async () => {
        await cliGate
        return [{ id: 'gemini-4-neon', name: 'Gemini 4 Neon', tiers: ['low', 'high'] }]
      },
    })

    const adapter = new AntigravityAcpAdapter({
      catalog,
      getLink: async () => ({ closed: false } as never),
      recycleLink: async () => {},
      resolveImageAccess: (ref) => ({ readonlyPath: `/sandbox/ro/${String(ref.attachmentId)}.png` }),
      readSettings: () => ({}),
    })

    // 1. resolveModel promptly settles when signal aborts
    const abortCtrl = new AbortController()
    const pendingResolve = adapter.resolveModel(AGY_PROVIDER_ID, 'gemini-4-neon', abortCtrl.signal)
    abortCtrl.abort(new Error('cancelled lookup'))
    await expect(pendingResolve).rejects.toMatchObject({ code: 'AGY_ABORTED' })
    cliGateResolve()

    // 2. imageRequestTarget & imageRequestPricing
    const largeRef: ImageAttachmentRef = {
      attachmentId: 'sha256:1111222233334444' as AttachmentId,
      mediaType: 'image/png',
      bytes: 8 * 1024 * 1024,
      width: 4096,
      height: 2048,
      name: 'diagram.png',
    }
    const target = adapter.imageRequestTarget(AGY_PROVIDER_ID, 'gemini-4-neon', largeRef)
    expect(target.width).toBe(2048)
    expect(target.height).toBe(1024)
    expect(target.imageTargetBytes).toBeLessThanOrEqual(target.maxImageBytes)

    const pricing = adapter.imageRequestPricing(AGY_PROVIDER_ID, 'gemini-4-neon')
    const prices = pricing.priceImages([
      { type: 'image', attachment: largeRef },
      { type: 'image', attachment: largeRef, offloaded: true },
    ])
    expect(prices[0]?.visualTokens).toBeGreaterThan(258)
    expect(prices[1]?.visualTokens).toBe(0)
    expect(prices[1]?.text).toContain('/sandbox/ro/sha256:1111222233334444.png')

    // 3. Re-encoded RequestImageAttachment (PNG -> JPEG) + offloaded placeholder with readonlyPath
    const jpegBytes = new Uint8Array([0xff, 0xd8, 0xff, 0xd9])
    const uWithImages = createUserMessage({
      content: [
        { type: 'image', attachment: largeRef, offloaded: true },
        { type: 'image', attachment: largeRef },
      ],
      source: { kind: 'user' },
    })
    const fullBlocks = await buildFullPrompt(undefined, [uWithImages], [], {
      supported: true,
      resolveImageTarget: (ref) => adapter.imageRequestTarget(AGY_PROVIDER_ID, 'gemini-4-neon', ref),
      resolveImageAccess: (ref) => ({ readonlyPath: `/sandbox/ro/${String(ref.attachmentId)}.png` }),
      readImage: async (ref, _signal, reqTarget) => {
        expect(reqTarget?.width).toBe(2048)
        return {
          variantId: 'var-1' as ImageVariantId,
          attachment: ref,
          data: jpegBytes,
          mediaType: 'image/jpeg',
          bytes: jpegBytes.byteLength,
          width: 2048,
          height: 1024,
          depth: 'uchar',
          space: 'srgb',
          hasAlpha: false,
        }
      },
    })
    const textJoined = fullBlocks.filter((b) => b.type === 'text').map((b) => b.text).join('\n')
    expect(textJoined).toContain('/sandbox/ro/sha256:1111222233334444.png')
    const imgBlock = fullBlocks.find((b) => b.type === 'image')
    expect(imgBlock).toEqual({
      type: 'image',
      mimeType: 'image/jpeg',
      data: Buffer.from(jpegBytes).toString('base64'),
    })

    // 4. IMAGE_OFFLOAD_REQUIRED when retained images exceed maxRequestImages / maxRequestImageBytes
    await expect(
      buildFullPrompt(
        undefined,
        [
          createUserMessage({
            content: [
              { type: 'image', attachment: largeRef },
              { type: 'image', attachment: largeRef },
            ],
            source: { kind: 'user' },
          }),
        ],
        [],
        {
          supported: true,
          maxRequestImages: 1,
          readImage: async (ref) => ({
            variantId: 'var-1' as ImageVariantId,
            attachment: ref,
            data: jpegBytes,
            mediaType: 'image/jpeg',
            bytes: jpegBytes.byteLength,
            width: 100,
            height: 100,
            depth: 'uchar',
            space: 'srgb',
            hasAlpha: false,
          }),
        },
      ),
    ).rejects.toMatchObject({
      code: IMAGE_OFFLOAD_REQUIRED_CODE,
      failure: { code: IMAGE_OFFLOAD_REQUIRED_CODE, offloadImages: 1 },
    })

    await adapter.dispose()
  })

  it('[F-05] & [F-06] awaits async Cordis scope cleanup and cancels parked tool turns on agent/status idle or session/disposed without recycling shared link', async () => {
    const dir = makeTempDir('agy-f05-f06-')
    const store = createFileSessionStore(dir)
    const catalog = new CatalogStore({ cacheDir: dir })

    let handlers: AgentLinkHandlers | undefined
    let recycleCalls = 0
    const closedSessions: string[] = []
    const cancelledSessions: string[] = []
    const pendingPrompts = new Map<string, () => void>()

    const fakeLink = {
      closed: false,
      supportsSystemPromptAppend: () => false,
      supportsResumeSession: () => true,
      supportsForkSession: () => true,
      newSession: async () => ({
        sessionId: `acp-parked-${pendingPrompts.size + 1}`,
        configOptions: makeConfigOptions('gemini-4-hydrogen', 'high'),
      }),
      setConfigOption: async () => ({ configOptions: makeConfigOptions('gemini-4-hydrogen', 'high') }),
      setMode: async () => ({}),
      closeSession: async (sid: string) => {
        closedSessions.push(sid)
      },
      cancel: async (sid: string) => {
        cancelledSessions.push(sid)
        pendingPrompts.get(sid)?.()
      },
      prompt: (req: { sessionId: string }) =>
        new Promise<{ stopReason: 'cancelled' }>((resolve) => {
          pendingPrompts.set(req.sessionId, () => resolve({ stopReason: 'cancelled' }))
          // Simulate MCP tool call arriving and parking the turn
          setTimeout(() => {
            void fetch(lastMcpUrl!, {
              method: 'POST',
              headers: {
                authorization: lastMcpAuth!,
                'content-type': 'application/json',
                accept: 'application/json, text/event-stream',
              },
              body: JSON.stringify({
                jsonrpc: '2.0',
                id: 1,
                method: 'initialize',
                params: {
                  protocolVersion: '2025-03-26',
                  capabilities: {},
                  clientInfo: { name: 'test', version: '1.0.0' },
                },
              }),
            }).then(async (initResp) => {
              const mcpSid = initResp.headers.get('mcp-session-id')!
              await initResp.text()
              await fetch(lastMcpUrl!, {
                method: 'POST',
                headers: {
                  authorization: lastMcpAuth!,
                  'mcp-session-id': mcpSid,
                  'content-type': 'application/json',
                  accept: 'application/json, text/event-stream',
                },
                body: JSON.stringify({
                  jsonrpc: '2.0',
                  id: 2,
                  method: 'tools/call',
                  params: { name: 'pwsh', arguments: { command: 'echo hi' } },
                }),
              }).catch(() => undefined)
            })
          }, 5)
        }),
    }

    let lastMcpUrl: string | undefined
    let lastMcpAuth: string | undefined
    const origNewSession = fakeLink.newSession
    fakeLink.newSession = async (req?: { mcpServers?: Array<{ url: string; headers: Array<{ name: string; value: string }> }> }) => {
      const server = req?.mcpServers?.[0]
      if (server) {
        lastMcpUrl = server.url
        lastMcpAuth = server.headers.find((h) => h.name.toLowerCase() === 'authorization')?.value
      }
      return origNewSession()
    }

    const adapter = new AntigravityAcpAdapter({
      cwd: dir,
      catalog,
      getLink: async (h) => {
        handlers = h
        void handlers
        return fakeLink as never
      },
      recycleLink: async () => {
        recycleCalls += 1
      },
      sessionStore: store,
      readSettings: () => ({ resumeSessions: true, cancelGraceMs: 500, idleRecycleMs: 0 }),
    })

    const tool: ToolSchema = {
      name: 'pwsh',
      description: 'Run command',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    }
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'run echo' }], source: { kind: 'user' } })

    // Conversation 1: parks on tool-calls, then user cancels during tool execution (`cancelParkedConversation`)
    const chunks1: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      provider: AGY_PROVIDER_ID,
      model: 'gemini-4-hydrogen',
      sessionId: 'dsh-conv-1' as GenerateOptions['sessionId'],
      tools: [tool],
      messages: [u1],
    })) {
      chunks1.push(chunk)
    }
    expect(chunks1.at(-1)).toEqual({ type: 'finish', reason: { kind: 'tool-calls' } })
    expect(adapter.busy).toBe(true)

    expect(adapter.cancelParkedConversation('dsh-conv-1')).toBe(true)
    await new Promise((r) => setTimeout(r, 30))
    expect(adapter.busy).toBe(false)
    expect(recycleCalls).toBe(0)
    expect(cancelledSessions).toContain('acp-parked-1')

    // Conversation 2: parks on tool-calls, then `session/disposed` fires (`releaseConversation`)
    for await (const _chunk of adapter.stream({
      provider: AGY_PROVIDER_ID,
      model: 'gemini-4-hydrogen',
      sessionId: 'dsh-conv-2' as GenerateOptions['sessionId'],
      tools: [tool],
      messages: [u1],
    })) {
      // drain Step 1
    }
    expect(adapter.busy).toBe(true)
    adapter.releaseConversation('dsh-conv-2')
    await new Promise((r) => setTimeout(r, 30))
    await store.flush()

    expect(adapter.busy).toBe(false)
    expect(recycleCalls).toBe(0)
    expect(closedSessions).toContain('acp-parked-2')
    const savedConv2 = await store.get('dsh-conv-2::chat')
    expect(savedConv2?.inFlight).toBeUndefined()
    expect(savedConv2?.cancelled).toBe(true)

    // [F-05] Cordis scope.effect cleanup callback returns an awaitable Promise
    let capturedCleanup: (() => unknown) | undefined
    const host = new AntigravityHostController({
      ctx: {
        inject(_deps: string[], cb: (scope: Record<string, unknown>) => void) {
          cb({
            get(name: string) {
              if (name === 'llm') return { registerAdapter: () => () => {} }
              if (name === 'subprocess') return { spawn: () => ({ done: Promise.resolve({ exitCode: 0 }), kill() {} }) } as unknown as SubprocessRuntime
              return undefined
            },
            effect(fn: () => () => unknown) {
              capturedCleanup = fn()
            },
            on() {},
          })
        },
      },
      readHiddenModels: () => [],
      readAgyConfig: () => ({}),
      cacheDir: null,
      accountsDir: null,
      findCli: () => undefined,
    })
    host.mount()
    expect(typeof capturedCleanup).toBe('function')
    const cleanupReturn = capturedCleanup!()
    expect(cleanupReturn).toBeInstanceOf(Promise)
    await cleanupReturn

    await host.dispose()
    await adapter.dispose()
    await store.close()
  })

  it('[F-07] & [F-12] resets #hasOutput in PromptTurn.resume() and does not let non-parked tool_call mask upstream 429', async () => {
    let resolvePrompt!: (resp: { stopReason: 'end_turn' }) => void
    const pending = new Set<string>(['call-step1'])
    const turn = new PromptTurn('sess-f07', {
      link: {
        prompt: () => new Promise<{ stopReason: 'end_turn' }>((resolve) => { resolvePrompt = resolve }),
        cancel: async () => {},
      } as never,
      bridge: {
        hasPending: (id: string) => pending.has(id),
        deliverResults: async () => { pending.clear() },
        exposedToolSchemas: () => [],
        exposedToolNames: () => [],
      } as never,
      bridgeOwner: 'owner-f07',
      promptTimeoutMs: 30_000,
      parkSettleMs: 5,
      onTerminate: () => {},
    })

    turn.startPrompt([{ type: 'text', text: 'go' }])
    turn.handleParkedCall({ callId: 'call-step1', name: 'read', arguments: '{}' })
    for (;;) {
      const c = await turn.nextChunk()
      if (!c) break
    }

    // Step 2 finishes with zero output -> must emit AGY_EMPTY_RESPONSE instead of 0-block stop!
    turn.resume()
    await turn.deliverToolResults([{ callId: 'call-step1', text: 'done', isError: false }])
    resolvePrompt({ stopReason: 'end_turn' })
    const step2: StreamChunk[] = []
    for (;;) {
      const c = await turn.nextChunk()
      if (!c) break
      step2.push(c)
    }
    expect(step2.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: AGY_TURN_ERROR.EMPTY_RESPONSE } },
    })

    // [F-12] Local non-parked tool_call (e.g. dsh_call_tool describe=true) must NOT mask a subsequent 429 error notice
    let resolvePrompt2!: (resp: { stopReason: 'end_turn' }) => void
    const turn2 = new PromptTurn('sess-f12', {
      link: {
        prompt: () => new Promise<{ stopReason: 'end_turn' }>((resolve) => { resolvePrompt2 = resolve }),
        cancel: async () => {},
      } as never,
      bridge: {
        hasPending: () => false,
        exposedToolSchemas: () => [],
        exposedToolNames: () => [],
      } as never,
      bridgeOwner: 'owner-f12',
      promptTimeoutMs: 30_000,
      parkSettleMs: 5,
      onTerminate: () => {},
    })
    turn2.startPrompt([{ type: 'text', text: 'check schema' }])
    turn2.handleSessionUpdate({
      sessionId: 'sess-f12',
      update: { sessionUpdate: 'tool_call', toolCallId: 'local-describe-1', title: 'dsh_call_tool', status: 'completed' },
    } as never)
    turn2.handleSessionUpdate({
      sessionId: 'sess-f12',
      update: {
        sessionUpdate: 'agent_message_chunk',
        content: { type: 'text', text: '⚠ RESOURCE_EXHAUSTED (code 429): Rate limit reached' },
      },
    } as never)
    resolvePrompt2({ stopReason: 'end_turn' })
    const chunks2: StreamChunk[] = []
    for (;;) {
      const c = await turn2.nextChunk()
      if (!c) break
      chunks2.push(c)
    }
    expect(chunks2.at(-1)).toMatchObject({
      type: 'finish',
      reason: { kind: 'error', failure: { code: 'RATE_LIMIT', status: 429 } },
    })
  })

  it('[F-08] & [F-09] handles non-user UserMessage sources (goal/subagent) in latestUserRequest/fitMessagesToBudget and preserves ToolResultMessage on mid-turn human steering', async () => {
    const sys = createSystemMessage('System instructions')
    const u1Human = createUserMessage({
      content: [{ type: 'text', text: 'ancient-turn-1-human' }],
      source: { kind: 'user' },
    })
    const a1Big = createAssistantMessage({
      content: [{ type: 'text', text: 'A'.repeat(25_000) }],
      source: { provider: AGY_PROVIDER_ID, model: 'gemini-4-neon' },
    })
    const u2Goal = createUserMessage({
      content: [{ type: 'text', text: 'active-goal-round-prompt' }],
      source: { kind: 'goal' } as never,
    })
    const uReminder = createUserMessage({
      content: [{ type: 'text', text: '<system-reminder>\nTime sampled: 12:00\n</system-reminder>' }],
      source: { kind: 'time-reminder' } as never,
    })

    // 1. Selects active goal prompt rather than ancient human prompt or <system-reminder>
    expect(latestUserRequest([sys, u1Human, a1Big, u2Goal, uReminder])).toBe(u2Goal)
    const fitted = fitMessagesToBudget([sys, u1Human, a1Big, u2Goal, uReminder], 0, 4_000)
    expect(fitted.report.finalBytes).toBeLessThanOrEqual(4_000)
    expect(fitted.messages).toContain(u2Goal)
    expect(fitted.messages).not.toContain(a1Big)

    // 2. Pure subagent session never drops its sole subagent prompt under tight budget
    const uSubagent = createUserMessage({
      content: [{ type: 'text', text: 'delegated-subagent-task' }],
      source: { kind: 'subagent' } as never,
    })
    const fittedSub = fitMessagesToBudget([sys, uSubagent, uReminder], 0, 500)
    expect(fittedSub.messages).toContain(uSubagent)

    // 3. [F-09] Mid-turn human steering after executed ToolResultMessage preserves tool output in delta prompt
    const dir = makeTempDir('agy-f09-')
    const catalog = new CatalogStore({ cacheDir: dir })
    let handlers: AgentLinkHandlers | undefined
    let mcpUrl = ''
    let mcpAuth = ''
    const seenPrompts: string[] = []
    let step = 0

    const fakeLink = {
      closed: false,
      supportsSystemPromptAppend: () => false,
      supportsResumeSession: () => true,
      supportsForkSession: () => true,
      newSession: async (req: { mcpServers: Array<{ url: string; headers: Array<{ name: string; value: string }> }> }) => {
        if (req.mcpServers[0]) {
          mcpUrl = req.mcpServers[0].url
          mcpAuth = req.mcpServers[0].headers.find((h) => h.name.toLowerCase() === 'authorization')?.value ?? ''
        }
        return { sessionId: 'acp-steer-1', configOptions: makeConfigOptions('gemini-4-hydrogen', 'high') }
      },
      setConfigOption: async () => ({ configOptions: makeConfigOptions('gemini-4-hydrogen', 'high') }),
      setMode: async () => ({}),
      closeSession: async () => {},
      cancel: async () => {
        resolveParkedPrompt?.({ stopReason: 'cancelled' })
      },
      prompt: (req: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
        step += 1
        seenPrompts.push(req.prompt.map((b) => b.text ?? '').join('\n'))
        if (step === 1) {
          return new Promise<{ stopReason: 'cancelled' | 'end_turn' }>((resolve) => {
            resolveParkedPrompt = resolve
            setTimeout(async () => {
              const initResp = await fetch(mcpUrl, {
                method: 'POST',
                headers: {
                  authorization: mcpAuth,
                  'content-type': 'application/json',
                  accept: 'application/json, text/event-stream',
                },
                body: JSON.stringify({
                  jsonrpc: '2.0',
                  id: 1,
                  method: 'initialize',
                  params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 't', version: '1' } },
                }),
              })
              const sid = initResp.headers.get('mcp-session-id')!
              await initResp.text()
              void fetch(mcpUrl, {
                method: 'POST',
                headers: {
                  authorization: mcpAuth,
                  'mcp-session-id': sid,
                  'content-type': 'application/json',
                  accept: 'application/json, text/event-stream',
                },
                body: JSON.stringify({
                  jsonrpc: '2.0',
                  id: 2,
                  method: 'tools/call',
                  params: { name: 'pwsh', arguments: { command: 'dir' } },
                }),
              }).catch(() => undefined)
            }, 5)
          })
        }
        handlers?.onSessionUpdate?.({
          sessionId: req.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'steered ok' } },
        } as never)
        return Promise.resolve({ stopReason: 'end_turn' as const })
      },
    }
    let resolveParkedPrompt: ((v: { stopReason: 'cancelled' | 'end_turn' }) => void) | undefined

    const adapter = new AntigravityAcpAdapter({
      cwd: dir,
      catalog,
      getLink: async (h) => {
        handlers = h
        return fakeLink as never
      },
      recycleLink: async () => {},
      readSettings: () => ({ resumeSessions: true, cancelGraceMs: 200, idleRecycleMs: 0 }),
    })

    const tool: ToolSchema = {
      name: 'pwsh',
      description: 'Run command',
      parameters: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
    }
    const uStart = createUserMessage({ content: [{ type: 'text', text: 'list files' }], source: { kind: 'user' } })
    const step1Blocks: ContentBlock[] = []
    for await (const chunk of adapter.stream({
      provider: AGY_PROVIDER_ID,
      model: 'gemini-4-hydrogen',
      sessionId: 'dsh-steer' as GenerateOptions['sessionId'],
      tools: [tool],
      messages: [uStart],
    })) {
      if (chunk.type === 'block-end') step1Blocks.push(chunk.block)
    }
    const toolCall = step1Blocks.find((b) => b.type === 'tool-call') as Extract<ContentBlock, { type: 'tool-call' }>
    expect(toolCall).toBeDefined()

    const aTool = createAssistantMessage({
      content: step1Blocks,
      source: { provider: AGY_PROVIDER_ID, model: 'gemini-4-hydrogen' },
    })
    const trReal = createToolResultMessage({
      callId: toolCall.id,
      content: [{ type: 'text', text: 'IMPORTANT_REAL_TOOL_OUTPUT_777' }],
      isError: false,
    })
    const uSteer = createUserMessage({
      content: [{ type: 'text', text: 'now focus only on src/antigravity' }],
      source: { kind: 'user' },
    })

    for await (const _chunk of adapter.stream({
      provider: AGY_PROVIDER_ID,
      model: 'gemini-4-hydrogen',
      sessionId: 'dsh-steer' as GenerateOptions['sessionId'],
      tools: [tool],
      messages: [uStart, aTool, trReal, uSteer],
    })) {
      // drain
    }

    expect(seenPrompts[1]).toContain('IMPORTANT_REAL_TOOL_OUTPUT_777')
    expect(seenPrompts[1]).toContain('now focus only on src/antigravity')
    await adapter.dispose()
  })

  it('[F-10] & [F-11] falls back to cold replay when session/fork is unsupported or parent is inFlight, and keeps shared AgentLink open on caller abort', async () => {
    // 1. [F-10] LiveSession.inFlight blocks concurrent tryForkFromParent, and supportsForkSession() === false falls back to cold replay
    const coord = new SessionCoordinator('/work')
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
    const a1 = createAssistantMessage({
      content: [{ type: 'text', text: 'world' }],
      source: { provider: AGY_PROVIDER_ID, model: 'gemini-4-neon' },
    })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'fork-child' }], source: { kind: 'user' } })
    const parentLive = coord.registerNew({
      key: 'parent::chat',
      sessionId: 'acp-parent',
      link: { closed: false } as never,
      options: { provider: AGY_PROVIDER_ID, model: 'gemini-4-neon', messages: [u1] },
      systemViaMeta: false,
    })
    coord.advance(parentLive, { provider: AGY_PROVIDER_ID, model: 'gemini-4-neon', messages: [u1] }, a1.content, true, 'delivered')

    // Mark parent as inFlight in memory (even with no disk SessionStore!)
    await coord.markInFlightBeforePrompt(parentLive)
    const whileInFlight = await coord.decide({
      key: 'child::chat',
      parentKey: 'parent::chat',
      isSeededSession: true,
      hasPriorHistory: true,
      resumeEnabled: true,
      hasValidBridgeScope: () => true,
      options: { provider: AGY_PROVIDER_ID, model: 'gemini-4-neon', messages: [u1, a1, u2] },
    })
    expect(whileInFlight.kind).toBe('reset-fresh')

    // Adapter fallback when link.supportsForkSession() is false
    let newSessionCount = 0
    let handlers: AgentLinkHandlers | undefined
    const noForkLink = {
      closed: false,
      supportsSystemPromptAppend: () => false,
      supportsResumeSession: () => true,
      supportsForkSession: () => false,
      newSession: async () => ({
        sessionId: `acp-nofork-${++newSessionCount}`,
        configOptions: makeConfigOptions('gemini-4-neon', 'high'),
      }),
      setConfigOption: async () => ({ configOptions: makeConfigOptions('gemini-4-neon', 'high') }),
      setMode: async () => ({}),
      closeSession: async () => {},
      cancel: async () => {},
      prompt: async (req: { sessionId: string }) => {
        handlers?.onSessionUpdate?.({
          sessionId: req.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'ok' } },
        } as never)
        return { stopReason: 'end_turn' as const }
      },
    }
    const dir = makeTempDir('agy-f10-')
    const store = createFileSessionStore(dir)
    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog: new CatalogStore(),
      getLink: async (h) => {
        handlers = h
        return noForkLink as never
      },
      recycleLink: async () => {},
      sessionStore: store,
      isSeededSession: (id) => id === 'child-sid',
      resolveParentSessionId: (id) => (id === 'child-sid' ? 'parent-sid' : undefined),
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })

    for await (const _chunk of adapter.stream({
      provider: AGY_PROVIDER_ID,
      model: 'gemini-4-neon',
      sessionId: 'parent-sid' as GenerateOptions['sessionId'],
      messages: [u1],
    })) {
      // finish parent turn 1
    }
    let childFinish: StreamChunk | undefined
    for await (const chunk of adapter.stream({
      provider: AGY_PROVIDER_ID,
      model: 'gemini-4-neon',
      sessionId: 'child-sid' as GenerateOptions['sessionId'],
      messages: [u1, a1, u2],
    })) {
      if (chunk.type === 'finish') childFinish = chunk
    }
    expect(childFinish).toEqual({ type: 'finish', reason: { kind: 'stop' } })
    expect(newSessionCount).toBe(2)

    await adapter.dispose()
    await store.close()

    // 2. [F-11] Synchronous caller AbortSignal abort on AgentLink.request does NOT close the shared AgentLink
    const pair = createDuplexPair()
    const reader = pair.agentIn.getReader()
    const pump = (async () => {
      for (;;) {
        const { value, done } = await reader.read()
        if (done || !value) break
        if ('method' in value && value.method === 'initialize' && 'id' in value) {
          await pair.agentOut.write({ jsonrpc: '2.0', id: value.id, result: { protocolVersion: 1 } })
        } else if ('method' in value && value.method === 'session/list' && 'id' in value) {
          setTimeout(() => {
            void pair.agentOut.write({ jsonrpc: '2.0', id: value.id, result: { sessions: ['alive'] } }).catch(() => undefined)
          }, 15)
        }
      }
    })()

    const link = new AgentLink({ stream: pair.clientStream })
    link.start()
    await link.initialize()

    const siblingReq = link.request<{ sessions: string[] }>('session/list', {})
    const abortCtrl = new AbortController()
    const abortedReq = link.request('session/new', { cwd: '/tmp', mcpServers: [] }, { signal: abortCtrl.signal })
    // Abort synchronously BEFORE microtask write completion!
    abortCtrl.abort()

    await expect(abortedReq).rejects.toMatchObject({ code: AGY_LINK_ERROR.REQUEST_TIMEOUT })
    expect(link.closed).toBe(false)
    await expect(siblingReq).resolves.toEqual({ sessions: ['alive'] })

    await link.close()
    await pair.agentOut.close().catch(() => undefined)
    await pump.catch(() => undefined)
  })

  it('[F-12], [F-13], [F-14], [F-15] covers OTEL >2MiB 413 close, Windows open-DB relogin preservation, warm-cache CLI union & account reset, and Windows installCli RPC safety', async () => {
    // 1. [F-12] Raw body > OTEL_MAX_BODY_BYTES returns 413 with Connection: close without crashing bridge
    const bridge = new McpToolBridge()
    activeBridges.push(bridge)
    await bridge.start()
    const otel = bridge.otelConfig!
    const oversized = Buffer.alloc(OTEL_MAX_BODY_BYTES + 64 * 1024, 0x78)
    const resp413 = await fetch(`${otel.endpoint}${OTEL_TRACES_PATH}`, {
      method: 'POST',
      headers: {
        [OTEL_AUTH_HEADER]: otel.token,
        'content-type': 'application/json',
      },
      body: oversized,
    })
    expect(resp413.status).toBe(413)
    expect(bridge.listening).toBe(true)

    // 2. [F-13] AccountsManager relogin & importRefreshToken(relogin) preserve conversations/*.db even while open!
    const baseDir = makeTempDir('agy-f13-base-')
    const sysHome = makeTempDir('agy-f13-sys-')
    const accId = 'acc_win_lock'
    const accDir = join(baseDir, accId)
    ensureAccountSubdirs(accDir)
    writeFileSync(join(accDir, ...CLI_TOKEN_SUBPATH), '{"token":{"refresh_token":"old-rt"}}')
    const convDir = join(accDir, '.gemini', 'antigravity-cli', 'conversations')
    mkdirSync(convDir, { recursive: true })
    const dbPath = join(convDir, 'conv-active.db')
    writeFileSync(dbPath, 'SQLITE_CONVERSATION_DATA_KEEP_ME')
    writeFileSync(
      join(baseDir, 'accounts.json'),
      JSON.stringify({
        version: 1,
        activeAccountId: accId,
        accounts: [{ id: accId, alias: 'WinAcc', email: 'win@example.com', dir: accDir, createdAt: Date.now() }],
      }),
    )

    // Hold an open OS file descriptor on conv-active.db (on Windows, renaming accDir throws EPERM!)
    const openFd = openSync(dbPath, 'r+')
    try {
      const driver: AgyAuthDriver = {
        async startInteractiveLogin({ accountDir }) {
          return {
            authUrl: 'https://accounts.google.com/o/oauth2/v2/auth?x=1',
            submitCode() {},
            cancel() {},
            result: Promise.resolve().then(() => {
              ensureAccountSubdirs(accountDir)
              writeFileSync(join(accountDir, ...CLI_TOKEN_SUBPATH), '{"token":{"refresh_token":"interactive-new-rt"}}')
              return { email: 'win2@example.com' }
            }),
          }
        },
        async probeAccountStatus({ accountDir }) {
          if (accountDir && existsSync(join(accountDir, ...CLI_TOKEN_SUBPATH))) {
            return { signedIn: true, email: 'rt-import@example.com' }
          }
          return { signedIn: false }
        },
      }
      const mgr = new AccountsManager({
        baseDir,
        homeDir: sysHome,
        authDriver: driver,
        openBrowser: async () => true,
      })

      const rtRes = await mgr.importRefreshToken({
        mode: 'relogin',
        id: accId,
        refreshToken: '1//0g-valid-refresh-token-value',
      })
      expect(rtRes.snapshot.accounts.find((a) => a.id === accId)?.email).toBe('rt-import@example.com')
      expect(existsSync(dbPath)).toBe(true)
      expect(readFileSync(dbPath, 'utf8')).toBe('SQLITE_CONVERSATION_DATA_KEEP_ME')

      await mgr.startLogin({ mode: 'relogin', id: accId })
      await new Promise((r) => setTimeout(r, 40))
      expect(mgr.snapshot().accounts.find((a) => a.id === accId)?.email).toBe('win2@example.com')
      expect(existsSync(dbPath)).toBe(true)
      expect(readFileSync(dbPath, 'utf8')).toBe('SQLITE_CONVERSATION_DATA_KEEP_ME')
      expect(readFileSync(join(accDir, ...CLI_TOKEN_SUBPATH), 'utf8')).toContain('interactive-new-rt')

      await mgr.dispose()
    } finally {
      closeSync(openFd)
    }

    // 3. [F-14] A warm disk cache is served as-is on cold start (upstream behaviour, see
    //    tests/upstream-221-fixes.test.ts), and resetForAccountChange clears the previous account's
    //    ACP models so the next listing unions the new account's CLI list.
    const catDir = makeTempDir('agy-f14-cat-')
    writeFileSync(
      join(catDir, 'catalog.json'),
      JSON.stringify({
        format: 3,
        models: [{ id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen' }],
      }),
    )
    let cliLoaded = 0
    const warmCatalog = new CatalogStore({
      cacheDir: catDir,
      loadCliModels: async () => {
        cliLoaded += 1
        return [
          { id: 'gemini-4-hydrogen', name: 'Gemini 4 Hydrogen', tiers: ['low', 'high'] },
          { id: 'gemini-4-neon', name: 'Gemini 4 Neon', tiers: ['low', 'high', 'xhigh'] },
        ]
      },
    })
    const warmModels = await warmCatalog.listAllModels(AGY_PROVIDER_ID)
    expect(cliLoaded).toBe(0)
    expect(warmModels.map((m) => m.id)).toEqual(['gemini-4-hydrogen'])

    warmCatalog.resetForAccountChange()
    expect(warmCatalog.shrinkDetected).toBe(false)
    const afterSwitch = await warmCatalog.listAllModels(AGY_PROVIDER_ID)
    expect(cliLoaded).toBe(1)
    expect(afterSwitch.map((m) => m.id)).toEqual(['gemini-4-hydrogen', 'gemini-4-neon'])

    // 4. [F-15] installCli catches AgyCliInstallError cleanly instead of throwing unhandled rejection
    const host = new AntigravityHostController({
      ctx: {},
      readHiddenModels: () => [],
      readAgyConfig: () => ({}),
      cacheDir: null,
      accountsDir: null,
      findCli: () => undefined,
      fetchImpl: (async () => {
        throw new AgyCliInstallError(AGY_CLI_INSTALL_ERROR.UNSUPPORTED_PLATFORM, 'unsupported test platform')
      }) as typeof fetch,
    })
    try {
      const installRes = await host.installCli()
      expect(installRes.installed).toBe(false)
      expect(installRes.message).toBeTruthy()
    } finally {
      await host.dispose()
    }
  })

  it('[F-16] & [F-17] hardens sanitizeRe2Pattern, nullable enum/typeless union schema sanitization, $ref/allOf signatures & arg checks, and hardBudget overflow eviction', () => {
    // 1. [F-16] Go RE2 pattern sanitizer
    expect(sanitizeRe2Pattern('^\\R+$')).toBeUndefined()
    expect(sanitizeRe2Pattern('^\\h+$')).toBeUndefined()
    expect(sanitizeRe2Pattern('^\\X+$')).toBeUndefined()
    expect(sanitizeRe2Pattern('^\\e+$')).toBeUndefined()
    expect(sanitizeRe2Pattern('^\\xZZ+$')).toBeUndefined()
    expect(sanitizeRe2Pattern('^[\\B]+$')).toBeUndefined()
    expect(sanitizeRe2Pattern('^[\\b]+$')).toBe('^[\\x08]+$')
    expect(sanitizeRe2Pattern('^[]a-z]+$')).toBe('^[\\]a-z]+$')
    expect(sanitizeRe2Pattern('^[^]0-9]+$')).toBe('^[^\\]0-9]+$')
    expect(sanitizeRe2Pattern('^\\x41\\d+\\b$')).toBe('^\\x41\\d+\\b$')

    // 2. [F-17] Nullable enum collapse preserves `null` in enum; typeless union preserves `{ type: 'null' }`
    const schemaTool: ToolSchema = {
      name: 'nullable_test',
      description: 'Test nullable enum and typeless union',
      parameters: {
        type: 'object',
        $defs: {
          SharedInput: {
            type: 'object',
            properties: {
              targetPath: { type: 'string', description: 'Target file path' },
              mode: {
                anyOf: [{ type: 'string', enum: ['fast', 'deep'] }, { type: 'null' }],
              },
              typelessNullable: {
                anyOf: [
                  { anyOf: [{ type: 'string' }, { type: 'number' }] },
                  { type: 'null' },
                ],
              },
            },
            required: ['targetPath'],
          },
        },
        $ref: '#/$defs/SharedInput',
      } as unknown as ToolSchema['parameters'],
    }

    const sanitized = sanitizeToolSchema(schemaTool)
    const props = (sanitized.parameters as Record<string, unknown>).properties as Record<
      string,
      Record<string, unknown>
    >
    expect(props.mode?.type).toEqual(['string', 'null'])
    expect(props.mode?.enum).toEqual(['fast', 'deep', null])
    expect(Array.isArray(props.typelessNullable?.anyOf)).toBe(true)
    expect((props.typelessNullable?.anyOf as Array<Record<string, unknown>>).some((b) => b.type === 'null')).toBe(true)

    // 3. [F-17] renderToolSignature & inspectToolArguments expand top-level $ref / allOf
    expect(renderToolSignature(schemaTool)).toContain('targetPath: string')
    expect(inspectToolArguments(schemaTool, {})).toEqual({ missing: ['targetPath'], unknown: [] })
    expect(inspectToolArguments(schemaTool, { targetPath: 'foo.ts', extra: 1 })).toEqual({
      missing: [],
      unknown: ['extra'],
    })

    // 4. [F-17] planExposedTools continues routing beyond minDirectKeep=8 when 8 massive schemas exceed hardBudgetBytes
    const giantTools: ToolSchema[] = Array.from({ length: 8 }, (_, idx): ToolSchema => {
      const manyProps: Record<string, unknown> = {}
      for (let p = 0; p < 80; p += 1) {
        manyProps[`field_${idx}_${p}`] = { type: 'string', enum: ['alpha_option', 'beta_option', 'gamma_option'] }
      }
      return {
        name: `giant_tool_${idx}`,
        description: 'Giant schema tool',
        parameters: { type: 'object', properties: manyProps, required: [`field_${idx}_0`] },
      }
    })
    const plan = planExposedTools(giantTools, { maxBytes: 12_000, hardBudgetBytes: 15_000 })
    expect(plan.routedNames.length).toBeGreaterThan(0)
    expect(plan.estimatedAgyBytes).toBeLessThanOrEqual(15_000)
  })
})
