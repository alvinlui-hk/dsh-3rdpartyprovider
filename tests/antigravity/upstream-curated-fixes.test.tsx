/**
 * Regression suite for the 8 curated upstream Antigravity fixes selectively merged after v2.5.1:
 *
 * 1. CLI `settings.json` permission isolation (`--cli_dir_name dsh-bridge`, fail-closed launch).
 * 2. DSH Stage-1 tool-result middle pruning + `image/offload` skeleton matching + transient
 *    `user` `notice`/`snapshot` retirement across warm reuse, cold resume, and mid-turn continuation.
 * 3. Capping reported `contextWindow` at `AGY_ACP_EFFECTIVE_MAX_CONTEXT_WINDOW` (`512_000`) while
 *    preserving raw observed values in `catalog.json`.
 * 4. Dynamic per-session `cwd` resolution via `ctx.get('workingDirectory')` / `ctx.get('sessions')`
 *    (strictly `get()`-only, zero direct property reads on Cordis `Context`).
 * 5. 180s MCP timeout recovery (#19/#20/#28), `http.requestTimeout === 0`, shared-link multi-session
 *    isolation (`hasOtherLiveSessionsOnLink`), and symmetric `usesTools -> !needsTools` `reset-fresh`.
 * 6. `resetPending: true` self-healing across `-32002` and `reset-fresh` rebuild failures (#23) +
 *    `McpToolBridge` 48-bit `#instanceId` `callId` uniqueness (#17).
 * 7. DSH 0.3.0 built-in `'ABORTED'` and `'UNSUPPORTED_CONTENT'` failure codes via `agyLlmError()`.
 * 8. `redactSensitiveText` (`Basic` auth, `\u0026` query secrets, redact-before-slice), `.` tool-name
 *    router enforcement, `-32603` permission handler error code, and count-based `remaining_amount` quota.
 */
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import React from 'react'
import TestRenderer, { act } from 'react-test-renderer'
import { afterEach, describe, expect, it } from 'vitest'
import {
  ReasoningEffortId,
  createAssistantMessage,
  createDeveloperMessage,
  createToolResultMessage,
  createUserMessage,
} from '@deepseek-ai/dsh-llm'
import type { ContentBlock, GenerateOptions, StreamChunk, ToolSchema } from '@deepseek-ai/dsh-llm'
import type { AttachmentId, ImageAttachmentRef } from '@deepseek-ai/dsh-attachment'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import type { AnyMessage, SessionConfigOption, Stream } from '@agentclientprotocol/sdk'
import { appDataDirOf, ensureAccountSubdirs } from '../../src/antigravity/accounts/isolation.js'
import { McpToolBridge } from '../../src/antigravity/bridge/mcp-bridge.js'
import { AntigravityHostController } from '../../src/antigravity/host.js'
import { AGY_LINK_ERROR, AgentLink, AgentLinkError } from '../../src/antigravity/protocol/agent-link.js'
import type { AgentLinkHandlers } from '../../src/antigravity/protocol/agent-link.js'
import { AGY_ABORTED_CODE, AGY_UNSUPPORTED_CONTENT_CODE, agyLlmError } from '../../src/antigravity/runtime/abort.js'
import { AcpRuntimeManager } from '../../src/antigravity/runtime/acp-runtime.js'
import { fetchAgyModels, fetchAgyUsage, parseAgyUsage } from '../../src/antigravity/runtime/agy-cli.js'
import { resolveAgentArgs } from '../../src/antigravity/runtime/binary.js'
import {
  MANAGED_CLI_DIR_NAME,
  buildIsolatedSettingsText,
  ensureIsolatedCliSettings,
  readCliDirOverrides,
  resolveManagedCliSettingsPaths,
} from '../../src/antigravity/runtime/isolated-cli-settings.js'
import { redactSensitiveText } from '../../src/antigravity/runtime/redact.js'
import { AGY_PROVIDER_ID, AntigravityAcpAdapter } from '../../src/antigravity/session/adapter.js'
import { AGY_ACP_EFFECTIVE_MAX_CONTEXT_WINDOW, CatalogStore } from '../../src/antigravity/session/catalog-store.js'
import { ContinuationState, DSH_TOOL_RESULT_PRUNE_MARKER } from '../../src/antigravity/session/session-reuse.js'
import { createFileSessionStore } from '../../src/antigravity/session/session-store.js'
import { BRIDGE_ROUTER_TOOL_NAME, planExposedTools, requiresRouterForNameSafety } from '../../src/antigravity/session/tool-args.js'
import { AGY_TURN_ERROR } from '../../src/antigravity/session/turn-runner.js'
import { AgyQuotaDetails } from '../../src/client/agy-quota-shared.js'
import { createStaticTranslator } from '../../src/client/i18n.js'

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

function makeConfigOptions(model = 'gemini-4-neon', effort = 'high'): SessionConfigOption[] {
  return [
    {
      id: 'model',
      name: 'Model',
      category: 'model',
      type: 'select',
      currentValue: model,
      options: [
        { value: 'gemini-4-neon', name: 'Gemini 4 Neon' },
        { value: 'claude-sonnet-5-5', name: 'Claude Sonnet 5.5' },
      ],
    },
    {
      id: 'reasoning_effort',
      name: 'Thinking Level',
      category: 'thought_level',
      type: 'select',
      currentValue: effort,
      options: [
        { value: 'low', name: 'Low' },
        { value: 'high', name: 'High' },
      ],
    },
  ]
}

const sampleTool: ToolSchema = {
  name: 'pwsh',
  description: 'Run PowerShell command',
  parameters: {
    type: 'object',
    properties: { command: { type: 'string' } },
    required: ['command'],
  },
}

describe('8 Curated Upstream Antigravity Fixes', () => {
  it('[Fix 1] isolates CLI settings into dsh-bridge/settings.json stripping permissions/toolPermission and fails closed on write failure', async () => {
    const accountHome = makeTempDir('agy-iso-home-')
    ensureAccountSubdirs(accountHome)
    const appDataDir = appDataDirOf(accountHome)
    const userSettingsPath = join(appDataDir, 'settings.json')
    const originalUserSettings = JSON.stringify(
      {
        trustedWorkspaces: ['D:\\Work'],
        permissions: { allow: ['mcp(dsh-tools/*)', 'read_file'] },
        toolPermission: 'always-proceed',
        customModels: ['my-model'],
      },
      null,
      2,
    )
    writeFileSync(userSettingsPath, originalUserSettings, 'utf8')

    const res1 = await ensureIsolatedCliSettings({ accountHome })
    expect(res1.cliDirName).toBe(MANAGED_CLI_DIR_NAME)
    expect(res1.changed).toBe(true)
    expect(res1.strippedKeys).toEqual(['permissions', 'toolPermission'])
    expect(readFileSync(userSettingsPath, 'utf8')).toBe(originalUserSettings)

    const isolatedJson = JSON.parse(readFileSync(res1.targetPath, 'utf8')) as Record<string, unknown>
    expect(isolatedJson).toEqual({
      trustedWorkspaces: ['D:\\Work'],
      customModels: ['my-model'],
    })

    // Idempotent second call does not rewrite unchanged target file
    const res2 = await ensureIsolatedCliSettings({ accountHome })
    expect(res2.changed).toBe(false)

    // Corrupt / array / BOM handling
    expect(buildIsolatedSettingsText('\uFEFF{"permissions":{"allow":["*"]},"ok":1}').text).toBe('{\n  "ok": 1\n}\n')
    expect(buildIsolatedSettingsText('[1,2,3]')).toMatchObject({ text: '{}\n', sourceReadable: false })
    expect(buildIsolatedSettingsText('{broken json')).toMatchObject({ text: '{}\n', sourceReadable: false })

    // Relative --gemini-dir anchors to accountHome (never process.cwd()), and resolveAgentArgs injects --cli_dir_name
    const overrides = readCliDirOverrides(['--gemini-dir=.custom-gemini', '--app-data-dir', 'custom-app'])
    expect(overrides).toEqual({ geminiDir: '.custom-gemini', appDataDir: 'custom-app' })
    const paths = resolveManagedCliSettingsPaths({ accountHome, ...overrides })
    expect(paths.sourcePath).toBe(join(accountHome, '.custom-gemini', 'custom-app', 'settings.json'))
    expect(paths.targetPath).toBe(join(accountHome, '.custom-gemini', 'custom-app', 'dsh-bridge', 'settings.json'))

    expect(resolveAgentArgs([], { isolatedCliDir: { dirName: 'dsh-bridge' } })).toEqual([
      'acp',
      '--disable-telemetry',
      '--include-default-customizations=false',
      '--cli_dir_name',
      'dsh-bridge',
    ])
    expect(
      resolveAgentArgs(['--cli_dir_name', 'user-dir'], { isolatedCliDir: { dirName: 'dsh-bridge' } }),
    ).toEqual([
      'acp',
      '--cli_dir_name',
      'user-dir',
      '--disable-telemetry',
      '--include-default-customizations=false',
    ])

    // Fail-closed: if <appDataDir>/dsh-bridge is blocked by an existing regular file, AcpRuntimeManager blocks launch
    const blockedHome = makeTempDir('agy-iso-blocked-')
    ensureAccountSubdirs(blockedHome)
    const fakeCli = join(blockedHome, 'agy.exe')
    writeFileSync(fakeCli, 'stub', 'utf8')
    writeFileSync(join(appDataDirOf(blockedHome), MANAGED_CLI_DIR_NAME), 'not-a-directory', 'utf8')

    let spawned = false
    const subprocess: SubprocessRuntime = {
      spawn: () => {
        spawned = true
        throw new Error('should not spawn when isolated settings write fails')
      },
    } as unknown as SubprocessRuntime

    const runtime = new AcpRuntimeManager({
      subprocess,
      checkLowIntegrity: async () => false,
      readConfig: () => ({ agyCliPath: fakeCli }),
      resolveAccount: () => ({ id: 'blocked-acc', alias: 'Blocked', system: false, revision: 1, home: blockedHome }),
    })
    await expect(runtime.getLink({})).rejects.toMatchObject({
      code: AGY_LINK_ERROR.LAUNCH_FAILED,
    })
    expect(spawned).toBe(false)
    await runtime.dispose()
  })

  it('[Fix 2] preserves warm reuse, cross-process resume, and mid-turn continuation across DSH tool-result pruning, image/offload, and notice/snapshot retirement', async () => {
    const cacheDir = makeTempDir('agy-fix2-cache-')
    const store = createFileSessionStore(cacheDir)
    let newSessions = 0
    let resumedSessions = 0
    let handlers: AgentLinkHandlers | undefined

    const makeLink = () => ({
      closed: false,
      initializeResponse: {
        agentCapabilities: {
          promptCapabilities: { image: true },
        },
      },
      supportsSystemPromptAppend: () => false,
      supportsResumeSession: () => true,
      supportsForkSession: () => true,
      newSession: async () => ({
        sessionId: `acp-s-${++newSessions}`,
        configOptions: makeConfigOptions(),
      }),
      resumeSession: async (req: { sessionId: string }) => {
        resumedSessions += 1
        return { sessionId: req.sessionId, configOptions: makeConfigOptions() }
      },
      setConfigOption: async () => ({ configOptions: makeConfigOptions() }),
      setMode: async () => ({}),
      closeSession: async () => {},
      cancel: async () => {},
      prompt: async (req: { sessionId: string }) => {
        handlers?.onSessionUpdate?.({
          sessionId: req.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ok-${newSessions}-${resumedSessions}` } },
        } as never)
        return { stopReason: 'end_turn' as const }
      },
    })

    let currentLink = makeLink()
    const makeAdapter = () =>
      new AntigravityAcpAdapter({
        cwd: '/work',
        catalog: new CatalogStore(),
        sessionStore: store,
        canReadImages: () => true,
        readImage: async (ref: ImageAttachmentRef) => ({
          ref,
          data: new Uint8Array(ref.bytes),
        }),
        getLink: async (h) => {
          handlers = h
          return currentLink as never
        },
        recycleLink: async () => {},
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })

    const runTurn = async (adapter: AntigravityAcpAdapter, messages: GenerateOptions['messages']) => {
      const blocks: ContentBlock[] = []
      for await (const chunk of adapter.stream({
        provider: AGY_PROVIDER_ID,
        model: 'gemini-4-neon',
        reasoningEffort: ReasoningEffortId('high'),
        sessionId: 'dsh-prune-1' as GenerateOptions['sessionId'],
        tools: [sampleTool],
        messages,
      })) {
        if (chunk.type === 'block-end') blocks.push(chunk.block)
      }
      return blocks
    }

    const imgRef: ImageAttachmentRef = {
      attachmentId: 'sha256:abcdef0123456789' as AttachmentId,
      mediaType: 'image/png',
      bytes: 2048,
      width: 64,
      height: 64,
    }
    const withId = <T extends object>(msg: T, id: string): T => ({ ...msg, id: id as never })
    const u1 = withId(
      createUserMessage({
        content: [
          { type: 'text', text: 'inspect screenshot' },
          { type: 'image', attachment: imgRef },
        ],
        source: { kind: 'user' },
      }),
      'msg-u1',
    )
    const transientNotice = withId(
      createUserMessage({
        content: [{ type: 'text', text: '<system-reminder>transient notice</system-reminder>' }],
        source: { kind: 'system-reminder', form: 'notice' } as never,
      }),
      'msg-notice-1',
    )
    const transientSnapshot = withId(
      createUserMessage({
        content: [{ type: 'text', text: '<system-reminder>gui snapshot</system-reminder>' }],
        source: { kind: 'gui-context', form: 'snapshot' } as never,
      }),
      'msg-snap-1',
    )
    const devMsg = withId(
      createDeveloperMessage({
        content: [{ type: 'text', text: 'active skill body' }],
        source: { kind: 'mnemon', form: 'snapshot', sections: [{ name: 'skill', text: 'active skill body' }] } as never,
      }),
      'msg-dev-1',
    )
    const aTool = withId(
      createAssistantMessage({
        content: [{ type: 'tool-call', id: 'call-1' as never, name: 'pwsh', arguments: JSON.stringify({ command: 'Get-ChildItem' }) }],
        source: { provider: 'deepseek', model: 'deepseek-chat' },
      }),
      'msg-a1',
    )
    const longOutput = `${'HEAD_LINE\n'.repeat(30)}${'MIDDLE_PAYLOAD\n'.repeat(200)}${'TAIL_LINE\n'.repeat(30)}`
    const trFull = withId(
      createToolResultMessage({
        callId: 'call-1' as never,
        content: [{ type: 'text', text: longOutput }],
        isError: false,
      }),
      'msg-tr1',
    )

    // Turn 1 sends history with full tool output, inline image, developer message, and transient notice/snapshot
    const adapter1 = makeAdapter()
    const out1 = await runTurn(adapter1, [u1, transientNotice, transientSnapshot, devMsg, aTool, trFull])
    expect(newSessions).toBe(1)
    const aReply1 = withId(
      createAssistantMessage({
        content: out1,
        source: { provider: AGY_PROVIDER_ID, model: 'gemini-4-neon' },
      }),
      'msg-a2',
    )

    // Turn 2 (warm reuse): DSH prunes trFull middle, offloads u1 image, AND retires transientNotice + transientSnapshot + devMsg!
    const u1Offloaded = withId(
      createUserMessage({
        content: [
          { type: 'text', text: 'inspect screenshot' },
          { type: 'image', attachment: imgRef, offloaded: true },
        ],
        source: { kind: 'user' },
      }),
      'msg-u1',
    )
    const trPruned = withId(
      createToolResultMessage({
        callId: 'call-1' as never,
        content: [
          {
            type: 'text',
            text: `${'HEAD_LINE\n'.repeat(10)}${DSH_TOOL_RESULT_PRUNE_MARKER}\n${'TAIL_LINE\n'.repeat(10)}`,
          },
        ],
        isError: false,
      }),
      'msg-tr1',
    )
    const u2 = withId(
      createUserMessage({
        content: [{ type: 'text', text: 'continue warm' }],
        source: { kind: 'user' },
      }),
      'msg-u2',
    )

    const out2 = await runTurn(adapter1, [u1Offloaded, aTool, trPruned, aReply1, u2])
    expect(newSessions).toBe(1)
    expect(resumedSessions).toBe(0)
    const aReply2 = withId(
      createAssistantMessage({
        content: out2,
        source: { provider: AGY_PROVIDER_ID, model: 'gemini-4-neon' },
      }),
      'msg-a3',
    )
    await adapter1.dispose()

    // Turn 3 (cross-process cold resume via coreSkeletonHash after further pruning!)
    currentLink = makeLink()
    const adapter2 = makeAdapter()
    const trPrunedMore = withId(
      createToolResultMessage({
        callId: 'call-1' as never,
        content: [{ type: 'text', text: `HEAD_LINE\n${DSH_TOOL_RESULT_PRUNE_MARKER}\nTAIL_LINE` }],
        isError: false,
      }),
      'msg-tr1',
    )
    const u3 = withId(
      createUserMessage({
        content: [{ type: 'text', text: 'continue after restart' }],
        source: { kind: 'user' },
      }),
      'msg-u3',
    )
    await runTurn(adapter2, [u1Offloaded, aTool, trPrunedMore, aReply1, u2, aReply2, u3])
    expect(newSessions).toBe(1)
    expect(resumedSessions).toBe(1)

    // Mid-turn ContinuationState also accepts pruning + image offload + notice retirement, while rejecting tampering
    const cont = new ContinuationState({
      provider: AGY_PROVIDER_ID,
      model: 'gemini-4-neon',
      messages: [u1, transientNotice, aTool, trFull],
    })
    const midCall: ContentBlock = { type: 'tool-call', id: 'call-2' as never, name: 'pwsh', arguments: JSON.stringify({ command: 'pwd' }) }
    cont.emitted(midCall)
    const aMid = createAssistantMessage({
      content: [midCall],
      source: { provider: AGY_PROVIDER_ID, model: 'gemini-4-neon' },
    })
    const trMid = createToolResultMessage({
      callId: 'call-2' as never,
      content: [{ type: 'text', text: 'D:\\Work' }],
      isError: false,
    })
    expect(
      cont.accepts(
        {
          provider: AGY_PROVIDER_ID,
          model: 'gemini-4-neon',
          messages: [u1Offloaded, aTool, trPruned, aMid, trMid],
        },
        1,
      ),
    ).toBe(true)

    // Tampered tool output WITHOUT DSH prune marker must be rejected by ContinuationState
    const trTampered = withId(
      createToolResultMessage({
        callId: 'call-1' as never,
        content: [{ type: 'text', text: 'ARBITRARY_REWRITE_WITHOUT_MARKER' }],
        isError: false,
      }),
      'msg-tr1',
    )
    expect(
      cont.accepts(
        {
          provider: AGY_PROVIDER_ID,
          model: 'gemini-4-neon',
          messages: [u1Offloaded, aTool, trTampered, aMid, trMid],
        },
        1,
      ),
    ).toBe(false)

    await adapter2.dispose()
    await store.close()
  })

  it('[Fix 3] caps reported contextWindow at 512,000 while keeping raw observed size in catalog.json', async () => {
    const cacheDir = makeTempDir('agy-fix3-ctx-')
    const catalog = new CatalogStore({ cacheDir })
    expect(AGY_ACP_EFFECTIVE_MAX_CONTEXT_WINDOW).toBe(512_000)

    catalog.observeConfigOptions(makeConfigOptions('gemini-4-neon', 'high'), { authoritative: true })
    catalog.noteContextWindow('gemini-4-neon', 1_048_576)

    const neon = await catalog.resolveModel(AGY_PROVIDER_ID, 'gemini-4-neon')
    const claude = await catalog.resolveModel(AGY_PROVIDER_ID, 'claude-sonnet-5-5')
    expect(neon.context?.contextWindow).toBe(512_000)
    expect(claude.context?.contextWindow).toBe(200_000)

    await catalog.flush()
    const raw = JSON.parse(readFileSync(join(cacheDir, 'catalog.json'), 'utf8')) as {
      models: Array<{ id: string; contextWindow?: number }>
    }
    expect(raw.models.find((m) => m.id === 'gemini-4-neon')?.contextWindow).toBe(1_048_576)
  })

  it('[Fix 4] dynamically resolves per-session cwd via get()-only Cordis access and resets session when workspace changes', async () => {
    const dirA = makeTempDir('agy-cwd-a-')
    const dirB = makeTempDir('agy-cwd-b-')
    const dirC = makeTempDir('agy-cwd-c-')
    const sessionCwds = new Map<string, string>([
      ['sid-a', dirA],
      ['sid-b', dirB],
    ])
    const seenNewSessionCwds: string[] = []
    let registeredAdapter: AntigravityAcpAdapter | undefined
    let handlers: AgentLinkHandlers | undefined
    let sessionSeq = 0

    // Real Cordis-style context that throws if `sessions` or `workingDirectory` is read as a property instead of `get()`!
    const fakeSessions = {
      get: (id: string) => (sessionCwds.has(id) ? { id, header: { cwd: sessionCwds.get(id) } } : undefined),
    }
    const fakeWorkingDirectory = {
      get: (session: { id?: string; header?: { cwd?: string } }) => session.header?.cwd,
      defaultDirectory: dirB,
    }
    const fakeLlm = {
      registerAdapter: (_id: string, adapter: AntigravityAcpAdapter) => {
        registeredAdapter = adapter
        return () => {}
      },
    }
    const fakeSubprocess = {
      spawn: () => {
        throw new Error('not used when getLink is mocked via adapter test')
      },
    }
    const strictCtx: Record<string, unknown> = {
      get(name: string) {
        if (name === 'llm') return fakeLlm
        if (name === 'subprocess') return fakeSubprocess
        if (name === 'sessions') return fakeSessions
        if (name === 'workingDirectory') return fakeWorkingDirectory
        return undefined
      },
    }
    for (const forbiddenProp of ['llm', 'subprocess', 'sessions', 'workingDirectory']) {
      Object.defineProperty(strictCtx, forbiddenProp, {
        get() {
          throw new Error(`Cordis property read forbidden without inject: ctx.${forbiddenProp}`)
        },
      })
    }

    const host = new AntigravityHostController({
      ctx: strictCtx,
      readHiddenModels: () => [],
      readAgyConfig: () => ({}),
      cacheDir: null,
      accountsDir: null,
      findCli: () => undefined,
    })
    host.mount()
    expect(registeredAdapter).toBeDefined()

    // Also verify end-to-end session/new cwd + workspace change reset-fresh on AntigravityAcpAdapter
    const adapter = new AntigravityAcpAdapter({
      catalog: new CatalogStore(),
      resolveSessionCwd: (sid) => (sid ? sessionCwds.get(sid) : dirB),
      getLink: async (h) => {
        handlers = h
        return {
          closed: false,
          supportsSystemPromptAppend: () => false,
          supportsResumeSession: () => true,
          supportsForkSession: () => true,
          newSession: async (req: { cwd: string }) => {
            seenNewSessionCwds.push(req.cwd)
            return { sessionId: `acp-cwd-${++sessionSeq}`, configOptions: makeConfigOptions() }
          },
          setConfigOption: async () => ({ configOptions: makeConfigOptions() }),
          setMode: async () => ({}),
          closeSession: async () => {},
          cancel: async () => {},
          prompt: async (req: { sessionId: string }) => {
            handlers?.onSessionUpdate?.({
              sessionId: req.sessionId,
              update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: 'cwd-ok' } },
            } as never)
            return { stopReason: 'end_turn' as const }
          },
        } as never
      },
      recycleLink: async () => {},
      readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
    })

    const u1 = createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })
    const drain = async (sid: string, messages: GenerateOptions['messages']) => {
      const blocks: ContentBlock[] = []
      for await (const chunk of adapter.stream({
        provider: AGY_PROVIDER_ID,
        model: 'gemini-4-neon',
        sessionId: sid as GenerateOptions['sessionId'],
        messages,
      })) {
        if (chunk.type === 'block-end') blocks.push(chunk.block)
      }
      return blocks
    }

    const outA1 = await drain('sid-a', [u1])
    await drain('sid-b', [u1])
    expect(seenNewSessionCwds).toEqual([dirA, dirB])

    // Switching sid-a workspace from dirA -> dirC triggers reset-fresh and opens new ACP session with dirC
    sessionCwds.set('sid-a', dirC)
    const a1 = createAssistantMessage({
      content: outA1,
      source: { provider: AGY_PROVIDER_ID, model: 'gemini-4-neon' },
    })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'moved workspace' }], source: { kind: 'user' } })
    await drain('sid-a', [u1, a1, u2])
    expect(seenNewSessionCwds).toEqual([dirA, dirB, dirC])

    await adapter.dispose()
    await host.dispose()
  })

  it('[Fix 5] recovers from 180s MCP timeout (mid-turn disconnect & premature settle), isolates sibling sessions on shared link, and resets on tools -> no-tools', async () => {
    // Part A: Mid-turn MCP HTTP disconnect (#28) + premature prompt settlement (#19/#20) + tools -> no-tools reset-fresh
    let mcpUrl = ''
    let mcpAuth = ''
    let handlers: AgentLinkHandlers | undefined
    let sessionSeq = 0
    let recycledCount = 0
    const closedSessions: string[] = []
    let resolvePrompt1: ((v: { stopReason: 'end_turn' | 'cancelled' }) => void) | undefined
    let disconnectMcpEarly = true

    const sharedLink = {
      closed: false,
      supportsSystemPromptAppend: () => false,
      supportsResumeSession: () => true,
      supportsForkSession: () => true,
      newSession: async (req: { mcpServers: Array<{ url: string; headers: Array<{ name: string; value: string }> }> }) => {
        if (req.mcpServers[0]) {
          mcpUrl = req.mcpServers[0].url
          mcpAuth = req.mcpServers[0].headers.find((h) => h.name.toLowerCase() === 'authorization')?.value ?? ''
        }
        return { sessionId: `acp-t-${++sessionSeq}`, configOptions: makeConfigOptions() }
      },
      setConfigOption: async () => ({ configOptions: makeConfigOptions() }),
      setMode: async () => ({}),
      closeSession: async (sid: string) => {
        closedSessions.push(sid)
      },
      cancel: async () => {
        resolvePrompt1?.({ stopReason: 'cancelled' })
      },
      prompt: (req: { sessionId: string; prompt: Array<{ type: string; text?: string }> }) => {
        if (req.sessionId === 'acp-t-1') {
          return new Promise<{ stopReason: 'end_turn' | 'cancelled' }>((resolve) => {
            resolvePrompt1 = resolve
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
              const mcpSid = initResp.headers.get('mcp-session-id')!
              await initResp.text()
              const ac = new AbortController()
              const callPromise = fetch(mcpUrl, {
                method: 'POST',
                headers: {
                  authorization: mcpAuth,
                  'mcp-session-id': mcpSid,
                  'content-type': 'application/json',
                  accept: 'application/json, text/event-stream',
                },
                body: JSON.stringify({
                  jsonrpc: '2.0',
                  id: 2,
                  method: 'tools/call',
                  params: { name: 'pwsh', arguments: { command: 'Start-Sleep 200' } },
                }),
                signal: ac.signal,
              }).catch(() => undefined)
              if (disconnectMcpEarly) {
                setTimeout(() => ac.abort(), 80)
              }
              void callPromise
            }, 5)
          })
        }
        if (req.sessionId === 'acp-fail-b') {
          return Promise.reject(new Error('peer boom on session B'))
        }
        handlers?.onSessionUpdate?.({
          sessionId: req.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `done:${req.sessionId}` } },
        } as never)
        return Promise.resolve({ stopReason: 'end_turn' as const })
      },
    }

    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog: new CatalogStore(),
      getLink: async (h) => {
        handlers = h
        return sharedLink as never
      },
      recycleLink: async () => {
        recycledCount += 1
      },
      readSettings: () => ({ resumeSessions: true, cancelGraceMs: 5_000, idleRecycleMs: 0 }),
    })

    // 1. Issue #28: tool call delivered, then agy disconnects MCP HTTP channel while prompt is still open
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'run long job' }], source: { kind: 'user' } })
    const step1Blocks: ContentBlock[] = []
    for await (const chunk of adapter.stream({
      provider: AGY_PROVIDER_ID,
      model: 'gemini-4-neon',
      sessionId: 'dsh-180s' as GenerateOptions['sessionId'],
      tools: [sampleTool],
      messages: [u1],
    })) {
      if (chunk.type === 'block-end') step1Blocks.push(chunk.block)
    }
    const call1 = step1Blocks.find((b) => b.type === 'tool-call') as Extract<ContentBlock, { type: 'tool-call' }>
    expect(call1).toBeDefined()

    // Wait for ac.abort() to disconnect the MCP HTTP request
    await new Promise((r) => setTimeout(r, 130))

    const a1 = createAssistantMessage({
      content: step1Blocks,
      source: { provider: AGY_PROVIDER_ID, model: 'gemini-4-neon' },
    })
    const tr1 = createToolResultMessage({
      callId: call1.id,
      content: [{ type: 'text', text: 'LONG_JOB_RESULT_OK' }],
      isError: false,
    })

    const step2Blocks: ContentBlock[] = []
    for await (const chunk of adapter.stream({
      provider: AGY_PROVIDER_ID,
      model: 'gemini-4-neon',
      sessionId: 'dsh-180s' as GenerateOptions['sessionId'],
      tools: [sampleTool],
      messages: [u1, a1, tr1],
    })) {
      if (chunk.type === 'block-end') step2Blocks.push(chunk.block)
    }
    expect(step2Blocks).toEqual([{ type: 'text', text: 'done:acp-t-2' }])

    // 1b. Premature background session/prompt settlement (#19/#20): matching late tool result -> reset-fresh; orphan tool result -> unrecoverable
    disconnectMcpEarly = false
    let origNewForPremature = sharedLink.newSession
    sharedLink.newSession = async (req) => {
      const created = await origNewForPremature(req)
      if (created.sessionId === 'acp-t-3') {
        return { ...created, sessionId: 'acp-t-1' }
      }
      return created
    }
    const uPremature = createUserMessage({ content: [{ type: 'text', text: 'slow tool' }], source: { kind: 'user' } })
    const p1Blocks: ContentBlock[] = []
    for await (const chunk of adapter.stream({
      provider: AGY_PROVIDER_ID,
      model: 'gemini-4-neon',
      sessionId: 'dsh-premature' as GenerateOptions['sessionId'],
      tools: [sampleTool],
      messages: [uPremature],
    })) {
      if (chunk.type === 'block-end') p1Blocks.push(chunk.block)
    }
    sharedLink.newSession = origNewForPremature
    const pCall = p1Blocks.find((b) => b.type === 'tool-call') as Extract<ContentBlock, { type: 'tool-call' }>
    expect(pCall).toBeDefined()
    // Simulate agy settling session/prompt prematurely in the background while tool is running
    resolvePrompt1?.({ stopReason: 'end_turn' })
    await new Promise((r) => setTimeout(r, 20))

    const aPremature = createAssistantMessage({
      content: p1Blocks,
      source: { provider: AGY_PROVIDER_ID, model: 'gemini-4-neon' },
    })
    // Orphan/mismatched toolCallId must STILL reject with AGY_SESSION_UNRECOVERABLE!
    const trOrphan = createToolResultMessage({
      callId: 'bogus-orphan-id' as never,
      content: [{ type: 'text', text: 'orphan' }],
      isError: false,
    })
    await expect(async () => {
      for await (const _c of adapter.stream({
        provider: AGY_PROVIDER_ID,
        model: 'gemini-4-neon',
        sessionId: 'dsh-premature' as GenerateOptions['sessionId'],
        tools: [sampleTool],
        messages: [uPremature, aPremature, trOrphan],
      })) {
        // drain
      }
    }).rejects.toMatchObject({ code: 'AGY_SESSION_UNRECOVERABLE' })

    // Valid matching late tool result recovers via reset-fresh!
    const trMatching = createToolResultMessage({
      callId: pCall.id,
      content: [{ type: 'text', text: 'LATE_MATCHING_OK' }],
      isError: false,
    })
    const p2Blocks: ContentBlock[] = []
    for await (const chunk of adapter.stream({
      provider: AGY_PROVIDER_ID,
      model: 'gemini-4-neon',
      sessionId: 'dsh-premature' as GenerateOptions['sessionId'],
      tools: [sampleTool],
      messages: [uPremature, aPremature, trMatching],
    })) {
      if (chunk.type === 'block-end') p2Blocks.push(chunk.block)
    }
    expect(p2Blocks).toHaveLength(1)

    // 2. Symmetric usesTools -> !needsTools triggers reset-fresh (acp-t-2 -> acp-t-4)
    const a2 = createAssistantMessage({
      content: step2Blocks,
      source: { provider: AGY_PROVIDER_ID, model: 'gemini-4-neon' },
    })
    const uNoTools = createUserMessage({ content: [{ type: 'text', text: 'plain chat now' }], source: { kind: 'user' } })
    const step3Blocks: ContentBlock[] = []
    for await (const chunk of adapter.stream({
      provider: AGY_PROVIDER_ID,
      model: 'gemini-4-neon',
      sessionId: 'dsh-180s' as GenerateOptions['sessionId'],
      tools: [],
      messages: [u1, a1, tr1, a2, uNoTools],
    })) {
      if (chunk.type === 'block-end') step3Blocks.push(chunk.block)
    }
    expect(step3Blocks).toEqual([{ type: 'text', text: 'done:acp-t-5' }])

    // 3. Shared-link multi-session isolation: dsh-180s (acp-t-3) is idle on sharedLink;
    //    when sibling session B fails on sharedLink, sharedLink MUST NOT be recycled!
    const origNewSession = sharedLink.newSession
    sharedLink.newSession = async () => ({ sessionId: 'acp-fail-b', configOptions: makeConfigOptions() })
    const failChunks: StreamChunk[] = []
    for await (const chunk of adapter.stream({
      provider: AGY_PROVIDER_ID,
      model: 'gemini-4-neon',
      sessionId: 'dsh-sibling-b' as GenerateOptions['sessionId'],
      messages: [u1],
    })) {
      failChunks.push(chunk)
    }
    sharedLink.newSession = origNewSession
    expect(failChunks.at(-1)).toMatchObject({ type: 'finish', reason: { kind: 'error' } })
    expect(recycledCount).toBe(0)
    expect(closedSessions).toContain('acp-fail-b')

    await adapter.dispose()
  })

  it('[Fix 6] self-heals via resetPending across -32002 & transient openNew failure, and generates unique 48-bit McpToolBridge callIds', async () => {
    // 1. 48-bit random #instanceId in McpToolBridge callIds + http.requestTimeout === 0
    const b1 = new McpToolBridge()
    const b2 = new McpToolBridge()
    activeBridges.push(b1, b2)
    await b1.start()
    await b2.start()
    b1.beginRound([sampleTool], 'owner')
    b2.beginRound([sampleTool], 'owner')

    const callBridge = async (b: McpToolBridge): Promise<string> => {
      const reg = b.acpRegistration('owner')[0]!
      if (!('type' in reg) || reg.type !== 'http') throw new Error('expected http mcpServer')
      const auth = reg.headers.find((h) => h.name.toLowerCase() === 'authorization')!.value
      let seenId = ''
      b.onParked('owner', (call) => {
        seenId = call.callId
        void b.deliverResults([{ callId: call.callId, text: 'ok', isError: false }])
      })
      const init = await fetch(reg.url, {
        method: 'POST',
        headers: {
          authorization: auth,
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
      const sid = init.headers.get('mcp-session-id')!
      await init.text()
      const res = await fetch(reg.url, {
        method: 'POST',
        headers: {
          authorization: auth,
          'mcp-session-id': sid,
          'content-type': 'application/json',
          accept: 'application/json, text/event-stream',
        },
        body: JSON.stringify({
          jsonrpc: '2.0',
          id: 2,
          method: 'tools/call',
          params: { name: 'pwsh', arguments: { command: 'echo 1' } },
        }),
      })
      await res.text()
      return seenId
    }

    const id1 = await callBridge(b1)
    const id2 = await callBridge(b2)
    expect(id1).toMatch(/^dsh-tools-[0-9a-f]{12}-1$/)
    expect(id2).toMatch(/^dsh-tools-[0-9a-f]{12}-1$/)
    expect(id1).not.toBe(id2)
    expect(id1.length).toBeLessThanOrEqual(40)

    // 2. Issue #23: -32002 on session/resume writes resetPending: true; subsequent restart self-heals via reset-fresh
    const cacheDir = makeTempDir('agy-fix6-reset-')
    const store = createFileSessionStore(cacheDir)
    let handlers: AgentLinkHandlers | undefined
    let failResume32002 = false
    let failNextNewSessionOnce = false
    let newSeq = 0

    const makeLink = () => ({
      closed: false,
      supportsSystemPromptAppend: () => false,
      supportsResumeSession: () => true,
      supportsForkSession: () => true,
      newSession: async () => {
        if (failNextNewSessionOnce) {
          failNextNewSessionOnce = false
          throw new Error('transient spawn hiccup')
        }
        return { sessionId: `acp-r-${++newSeq}`, configOptions: makeConfigOptions() }
      },
      resumeSession: async () => {
        if (failResume32002) {
          throw new AgentLinkError(AGY_LINK_ERROR.AGENT_REFUSED, 'Resource not found (-32002)', {
            jsonRpc: {
              code: -32002,
              message: 'Session not found',
            },
          })
        }
        return { sessionId: 'acp-r-1', configOptions: makeConfigOptions() }
      },
      setConfigOption: async () => ({ configOptions: makeConfigOptions() }),
      setMode: async () => ({}),
      closeSession: async () => {},
      cancel: async () => {},
      prompt: async (req: { sessionId: string }) => {
        handlers?.onSessionUpdate?.({
          sessionId: req.sessionId,
          update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: `ok:${req.sessionId}` } },
        } as never)
        return { stopReason: 'end_turn' as const }
      },
    })

    const makeAdapter = (link: ReturnType<typeof makeLink>) =>
      new AntigravityAcpAdapter({
        cwd: '/work',
        catalog: new CatalogStore(),
        sessionStore: store,
        getLink: async (h) => {
          handlers = h
          return link as never
        },
        recycleLink: async () => {},
        readSettings: () => ({ resumeSessions: true, idleRecycleMs: 0 }),
      })

    const sid = 'dsh-heal-23' as GenerateOptions['sessionId']
    const u1 = createUserMessage({ content: [{ type: 'text', text: 'hello' }], source: { kind: 'user' } })
    const adapter1 = makeAdapter(makeLink())
    const out1: ContentBlock[] = []
    for await (const c of adapter1.stream({ provider: AGY_PROVIDER_ID, model: 'gemini-4-neon', sessionId: sid, messages: [u1] })) {
      if (c.type === 'block-end') out1.push(c.block)
    }
    await adapter1.dispose()

    const a1 = createAssistantMessage({ content: out1, source: { provider: AGY_PROVIDER_ID, model: 'gemini-4-neon' } })
    const u2 = createUserMessage({ content: [{ type: 'text', text: 'after peer lost session' }], source: { kind: 'user' } })

    // Restart #1: resume hits -32002 -> marks resetPending: true on disk
    failResume32002 = true
    const adapter2 = makeAdapter(makeLink())
    await expect(async () => {
      for await (const _c of adapter2.stream({
        provider: AGY_PROVIDER_ID,
        model: 'gemini-4-neon',
        sessionId: sid,
        messages: [u1, a1, u2],
      })) {
        // drain
      }
    }).rejects.toThrow(/-32002/)
    expect((await store.get(`${String(sid)}::chat`))?.resetPending).toBe(true)
    await adapter2.dispose()

    // Restart #2: even if openNewSession fails transiently once, resetPending: true survives on disk AND in-process retry succeeds!
    failResume32002 = false
    failNextNewSessionOnce = true
    const adapter3 = makeAdapter(makeLink())
    await expect(async () => {
      for await (const _c of adapter3.stream({
        provider: AGY_PROVIDER_ID,
        model: 'gemini-4-neon',
        sessionId: sid,
        messages: [u1, a1, u2],
      })) {
        // drain
      }
    }).rejects.toThrow(/transient spawn hiccup/)
    expect((await store.get(`${String(sid)}::chat`))?.resetPending).toBe(true)

    const out2: ContentBlock[] = []
    for await (const c of adapter3.stream({
      provider: AGY_PROVIDER_ID,
      model: 'gemini-4-neon',
      sessionId: sid,
      messages: [u1, a1, u2],
    })) {
      if (c.type === 'block-end') out2.push(c.block)
    }
    expect(out2).toEqual([{ type: 'text', text: 'ok:acp-r-2' }])
    expect((await store.get(`${String(sid)}::chat`))?.resetPending).toBeUndefined()

    await adapter3.dispose()
    await store.close()
  })

  it('[Fix 7] uses built-in ABORTED and UNSUPPORTED_CONTENT failure codes while keeping agyLlmError wrapper', async () => {
    expect(AGY_ABORTED_CODE).toBe('ABORTED')
    expect(AGY_UNSUPPORTED_CONTENT_CODE).toBe('UNSUPPORTED_CONTENT')
    expect(AGY_TURN_ERROR.ABORTED).toBe('ABORTED')
    expect(agyLlmError('cancelled', AGY_ABORTED_CODE).code).toBe('ABORTED')

    let handlers: AgentLinkHandlers | undefined
    const adapter = new AntigravityAcpAdapter({
      cwd: '/work',
      catalog: new CatalogStore(),
      getLink: async (h) => {
        handlers = h
        return {
          closed: false,
          supportsSystemPromptAppend: () => false,
          supportsResumeSession: () => true,
          supportsForkSession: () => true,
          newSession: async () => ({ sessionId: 'acp-unsup', configOptions: makeConfigOptions() }),
          setConfigOption: async () => ({ configOptions: makeConfigOptions() }),
          setMode: async () => ({}),
          closeSession: async () => {},
          cancel: async () => {},
          prompt: async (req: { sessionId: string }) => {
            handlers?.onSessionUpdate?.({
              sessionId: req.sessionId,
              update: {
                sessionUpdate: 'agent_message_chunk',
                content: { type: 'audio', data: 'AAAA', mimeType: 'audio/wav' },
              },
            } as never)
            return { stopReason: 'end_turn' as const }
          },
        } as never
      },
      recycleLink: async () => {},
      readSettings: () => ({ idleRecycleMs: 0 }),
    })

    // 1. Pre-aborted stream emits code: 'ABORTED'
    const ac = new AbortController()
    ac.abort()
    const abortedChunks: StreamChunk[] = []
    for await (const c of adapter.stream({
      provider: AGY_PROVIDER_ID,
      model: 'gemini-4-neon',
      signal: ac.signal,
      messages: [createUserMessage({ content: [{ type: 'text', text: 'hi' }], source: { kind: 'user' } })],
    })) {
      abortedChunks.push(c)
    }
    expect(abortedChunks).toEqual([
      {
        type: 'finish',
        reason: {
          kind: 'aborted',
          failure: { code: 'ABORTED', message: expect.any(String) },
        },
      },
    ])

    // 2. Non-text agent_message_chunk emits code: 'UNSUPPORTED_CONTENT'
    const unsupChunks: StreamChunk[] = []
    for await (const c of adapter.stream({
      provider: AGY_PROVIDER_ID,
      model: 'gemini-4-neon',
      messages: [createUserMessage({ content: [{ type: 'text', text: 'audio?' }], source: { kind: 'user' } })],
    })) {
      unsupChunks.push(c)
    }
    expect(unsupChunks.at(-1)).toMatchObject({
      type: 'finish',
      reason: {
        kind: 'error',
        failure: { code: 'UNSUPPORTED_CONTENT' },
      },
    })

    await adapter.dispose()
  })

  it('[Fix 8] scrubs Basic auth & \\u0026 query secrets before slicing, routes dot tool names, returns -32603 on permission throw, and renders remaining_amount quotas', async () => {
    // 1. Redaction enhancements & redact-before-slice boundary test
    const raw =
      'Proxy-Authorization: Basic dXNlcjpzdXBlcnNlY3JldA== '
      + 'url=https://accounts.google.com/o/oauth2/v2/auth?client_id=1071\\u0026state=SEKRIT_STATE_99\\u0026code_challenge=SEKRIT_CHAL_88\\u0026access_type=offline '
      + 'x-agy-otel-token: otel_secret_token_value'
    const scrubbed = redactSensitiveText(raw)
    expect(scrubbed).toContain('Proxy-Authorization: Basic ***')
    expect(scrubbed).not.toContain('dXNlcjpzdXBlcnNlY3JldA==')
    expect(scrubbed).not.toContain('SEKRIT_STATE_99')
    expect(scrubbed).not.toContain('SEKRIT_CHAL_88')
    expect(scrubbed).toContain('\\u0026access_type=offline')
    expect(scrubbed).not.toContain('otel_secret_token_value')

    // Redact-before-slice: place a Bearer token straddling the -300 / -500 boundary so `.slice(-300)` first would chop `Bearer ` off!
    const boundarySecret = 'SECRET_TAIL_FRAGMENT_DO_NOT_LEAK_1234567890'
    const filler = 'x'.repeat(280)
    const straddlingStderr = `Authorization: Bearer ya29.HEAD_PART_${boundarySecret}_${filler}`
    await expect(
      fetchAgyModels(
        async () => ({ exitCode: 1, stdout: '', stderr: straddlingStderr }),
        'agy',
      ),
    ).rejects.toSatisfy((err: Error) => !err.message.includes(boundarySecret))

    const usageErr = await fetchAgyUsage(
      async () => ({ exitCode: 1, stdout: '', stderr: `Authorization: Bearer ya29.HEAD_${boundarySecret}_${'y'.repeat(480)}` }),
      'agy',
    )
    expect(usageErr.error?.message ?? '').not.toContain(boundarySecret)

    // 2. `.` in MCP tool name must route through dsh_call_tool
    expect(requiresRouterForNameSafety('browser.open')).toBe(true)
    expect(requiresRouterForNameSafety('browser_open')).toBe(false)
    const plan = planExposedTools([
      sampleTool,
      {
        name: 'browser.open',
        description: 'Open URL',
        parameters: { type: 'object', properties: { url: { type: 'string' } }, required: ['url'] },
      },
    ])
    expect(plan.routedNames).toEqual(['browser.open'])
    expect(plan.exposed.map((t) => t.name)).toContain(BRIDGE_ROUTER_TOOL_NAME)
    expect(plan.exposed.map((t) => t.name)).not.toContain('browser.open')

    // 3. AgentLink returns standard JSON-RPC -32603 when onRequestPermission throws
    const agentToClient = new TransformStream<AnyMessage, AnyMessage>()
    const clientToAgent = new TransformStream<AnyMessage, AnyMessage>()
    const stream: Stream = { writable: clientToAgent.writable, readable: agentToClient.readable }
    const agentIn = clientToAgent.readable.getReader()
    const agentOut = agentToClient.writable.getWriter()
    let permErrorCode: number | undefined

    void (async () => {
      for (;;) {
        const { done, value } = await agentIn.read()
        if (done || !value) break
        const msg = value as AnyMessage & { method?: string; id?: string | number; error?: { code: number } }
        if (msg.method === 'initialize') {
          await agentOut.write({ jsonrpc: '2.0', id: msg.id!, result: { protocolVersion: 1 } })
          await agentOut.write({
            jsonrpc: '2.0',
            id: 'perm-err-1',
            method: 'session/request_permission',
            params: { sessionId: 's1', toolCall: { toolCallId: 't1' }, options: [] },
          })
        } else if (msg.id === 'perm-err-1' && msg.error) {
          permErrorCode = msg.error.code
        }
      }
    })()

    const link = new AgentLink({
      stream,
      handlers: {
        onRequestPermission: () => {
          throw new Error('unexpected handler crash')
        },
      },
    })
    link.start()
    await link.initialize()
    for (let i = 0; i < 20 && permErrorCode === undefined; i += 1) {
      await new Promise((r) => setTimeout(r, 10))
    }
    expect(permErrorCode).toBe(-32603)
    await link.close()

    // 4. Count-based remaining_amount quota bucket parsing & UI rendering
    const snap = parseAgyUsage({
      status: 'SUCCESS',
      command: {
        name: 'usage',
        data: {
          plan_name: 'Google AI Ultra',
          groups: [
            {
              id: 'image_gen',
              display_name: 'Image Credits',
              buckets: [
                {
                  display_name: 'Monthly Credits',
                  window: 'monthly',
                  remaining_amount: 42,
                  disabled: false,
                },
              ],
            },
          ],
        },
      },
    })
    const bucket = snap.groups[0]?.buckets[0]
    expect(bucket?.remainingAmount).toBe(42)
    expect(bucket?.remainingPct).toBeUndefined()
    expect(bucket?.remainingFraction).toBeUndefined()

    let rendererZh!: TestRenderer.ReactTestRenderer
    let rendererEn!: TestRenderer.ReactTestRenderer
    act(() => {
      rendererZh = TestRenderer.create(<AgyQuotaDetails data={snap} t={createStaticTranslator('zh')} />)
      rendererEn = TestRenderer.create(<AgyQuotaDetails data={snap} t={createStaticTranslator('en')} />)
    })
    expect(JSON.stringify(rendererZh.toJSON())).toContain('剩餘 42')
    expect(JSON.stringify(rendererEn.toJSON())).toContain('42 remaining')
    rendererZh.unmount()
    rendererEn.unmount()
  })
})
