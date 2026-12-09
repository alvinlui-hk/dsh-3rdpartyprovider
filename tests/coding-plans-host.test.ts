/**
 * Coding-plan host controller + Qwen browser sign-in hardening.
 *
 * The parsers are covered by tests/coding-plans.test.ts (ported upstream cases). These tests cover
 * what is NEW in the merge: the credential resolution order, the cache, the login state machine,
 * and the security properties of the loopback debugger flow.
 */
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { describe, expect, it } from 'vitest'
import { PlanController } from '../src/core/plan-controller.js'
import type { HostContextLike, HostCredentialGrantRecord } from '../src/core/backend.js'
import {
  DEBUGGER_ALLOWED_ORIGIN,
  browserCandidates,
  cookieHeaderFromList,
  hasQwenTicket,
  openQwenLogin,
  readDebuggerCookies,
  waitForDebugger,
} from '../src/core/qwen-login.js'
import { LEGACY_QWEN_KEY, QWEN_SESSION_KEY, ZAI_KEY_RECORD } from '../src/core/plans.js'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
}

/** Realistic credential double: refs (plain env-style keys) + grant records. */
function credentials(init: { refs?: Record<string, string>; records?: Record<string, HostCredentialGrantRecord> } = {}) {
  const refs = { ...(init.refs ?? {}) }
  const records: Record<string, HostCredentialGrantRecord | undefined> = { ...(init.records ?? {}) }
  return {
    refs,
    records,
    api: {
      describe: async () => undefined,
      resolve: async (ref: string) => (Object.hasOwn(refs, ref) ? { value: refs[ref] } : undefined),
      set: async () => {},
      unset: async () => {},
      readRecord: async (key: string) => records[key],
      describeRecord: async (key: string) => (records[key] ? { configured: true } : undefined),
      modifyRecord: async (
        key: string,
        updater: (current: HostCredentialGrantRecord | undefined) => Promise<HostCredentialGrantRecord | undefined>,
      ) => {
        const next = await updater(records[key])
        if (next) records[key] = next
        else delete records[key]
        return records[key]
      },
      deleteRecord: async (key: string) => {
        delete records[key]
      },
    },
  }
}

const ZAI_SUBSCRIPTION = { code: 200, data: [{ productName: 'GLM Coding Pro', status: 'VALID' }] }
const ZAI_QUOTA = {
  code: 200,
  data: { level: 'pro', limits: [{ type: 'TOKENS_LIMIT', unit: 3, percentage: 12, nextResetTime: 1793951648159 }] },
}

describe('PlanController — key-based providers need no extra sign-in', () => {
  it('reads Z.ai quota with the DSH provider key (ZAI_API_KEY)', async () => {
    const cred = credentials({ refs: { ZAI_API_KEY: 'zai-key' } })
    const authHeaders: string[] = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      authHeaders.push(String((init?.headers as Record<string, string>)?.authorization))
      const url = String(input)
      return jsonResponse(url.includes('subscription') ? ZAI_SUBSCRIPTION : ZAI_QUOTA)
    }) as unknown as typeof fetch
    const ctrl = new PlanController({ credentials: cred.api } as unknown as HostContextLike, { fetchImpl })
    const view = await ctrl.readUsage('zai')
    expect(view.configured).toBe(true)
    expect(view.error).toBeNull()
    expect(view.usage?.plan).toBe('GLM Coding Pro')
    expect((view.usage as { sessionPercent?: number } | null)?.sessionPercent).toBe(12)
    expect(authHeaders).toEqual(['Bearer zai-key', 'Bearer zai-key'])
    await ctrl.disposeAsync()
  })

  it('falls back to the standalone plugin record when the DSH ref is absent (migration)', async () => {
    const cred = credentials({ records: { [ZAI_KEY_RECORD]: { kind: 'grant', payload: { type: 'api-key', key: 'legacy-key' } } } })
    const authHeaders: string[] = []
    const fetchImpl = (async (input: RequestInfo | URL, init?: RequestInit) => {
      authHeaders.push(String((init?.headers as Record<string, string>)?.authorization))
      return jsonResponse(String(input).includes('subscription') ? ZAI_SUBSCRIPTION : ZAI_QUOTA)
    }) as unknown as typeof fetch
    const ctrl = new PlanController({ credentials: cred.api } as unknown as HostContextLike, { fetchImpl })
    const view = await ctrl.readUsage('zai')
    expect(view.configured).toBe(true)
    expect(authHeaders[0]).toBe('Bearer legacy-key')
    await ctrl.disposeAsync()
  })

  it('reports PLAN_NO_KEY without any network call when neither source has a key', async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      return jsonResponse({})
    }) as unknown as typeof fetch
    const cred = credentials()
    const ctrl = new PlanController({ credentials: cred.api } as unknown as HostContextLike, { fetchImpl })
    const view = await ctrl.readUsage('minimax')
    expect(view.configured).toBe(false)
    expect(view.error).toBe('PLAN_NO_KEY')
    expect(calls).toBe(0)
    await ctrl.disposeAsync()
  })
})

describe('PlanController — cache and error handling', () => {
  function zaiFetch(counter: { n: number }, status = 200) {
    return (async (input: RequestInfo | URL) => {
      counter.n += 1
      if (status !== 200) return jsonResponse({}, status)
      return jsonResponse(String(input).includes('subscription') ? ZAI_SUBSCRIPTION : ZAI_QUOTA)
    }) as unknown as typeof fetch
  }

  it('serves repeated reads from cache and bypasses it with force', async () => {
    const counter = { n: 0 }
    const cred = credentials({ refs: { ZAI_API_KEY: 'k' } })
    const ctrl = new PlanController({ credentials: cred.api } as unknown as HostContextLike, { fetchImpl: zaiFetch(counter) })
    await ctrl.readUsage('zai')
    await ctrl.readUsage('zai')
    expect(counter.n).toBe(2) // one subscription + one quota
    await ctrl.readUsage('zai', true)
    expect(counter.n).toBe(4)
    ctrl.invalidate('zai')
    await ctrl.readUsage('zai')
    expect(counter.n).toBe(6)
    await ctrl.disposeAsync()
  })

  it('does not cache failures, so a retry can succeed immediately', async () => {
    let status = 500
    const counter = { n: 0 }
    const cred = credentials({ refs: { ZAI_API_KEY: 'k' } })
    const fetchImpl = (async (input: RequestInfo | URL) => {
      counter.n += 1
      return status === 200
        ? jsonResponse(String(input).includes('subscription') ? ZAI_SUBSCRIPTION : ZAI_QUOTA)
        : jsonResponse({}, status)
    }) as unknown as typeof fetch
    const ctrl = new PlanController({ credentials: cred.api } as unknown as HostContextLike, { fetchImpl })
    const failed = await ctrl.readUsage('zai')
    expect(failed.error).toBe('PLAN_UPSTREAM_FAILED')
    status = 200
    const ok = await ctrl.readUsage('zai')
    expect(ok.error).toBeNull()
    expect(ok.usage?.plan).toBe('GLM Coding Pro')
    await ctrl.disposeAsync()
  })

  it('never leaks a key in an error view', async () => {
    const cred = credentials({ refs: { ZAI_API_KEY: 'sk-secret-abcdef' } })
    const fetchImpl = (async () => new Response('invalid api key sk-secret-abcdef', { status: 400 })) as unknown as typeof fetch
    const ctrl = new PlanController({ credentials: cred.api } as unknown as HostContextLike, { fetchImpl })
    const view = await ctrl.readUsage('zai')
    expect(view.error).toBe('PLAN_UPSTREAM_FAILED')
    expect(JSON.stringify(view)).not.toContain('sk-secret-abcdef')
    await ctrl.disposeAsync()
  })
})

describe('PlanController — Qwen cookie session', () => {
  const qwenCookie = { kind: 'grant', payload: { type: 'cookie', cookie: 'login_qwencloud_ticket=t1; other=x' } } as HostCredentialGrantRecord

  it('is unconfigured with no cookie and makes no network call', async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      return jsonResponse({})
    }) as unknown as typeof fetch
    const cred = credentials()
    const ctrl = new PlanController({ credentials: cred.api } as unknown as HostContextLike, { fetchImpl })
    const view = await ctrl.readUsage('qwen')
    expect(view.configured).toBe(false)
    expect(view.error).toBe('PLAN_SIGN_IN_REQUIRED')
    expect(calls).toBe(0)
    await ctrl.disposeAsync()
  })

  it('picks up the legacy cookie record so an existing install keeps working', async () => {
    const cred = credentials({ records: { [LEGACY_QWEN_KEY]: qwenCookie } })
    const sentCookies: string[] = []
    const fetchImpl = (async (_input: RequestInfo | URL, init?: RequestInit) => {
      sentCookies.push(String((init?.headers as Record<string, string>)?.cookie))
      return jsonResponse({ data: { secToken: 'tok' } })
    }) as unknown as typeof fetch
    const ctrl = new PlanController({ credentials: cred.api } as unknown as HostContextLike, { fetchImpl })
    const view = await ctrl.readUsage('qwen')
    expect(view.configured).toBe(true)
    expect(sentCookies[0]).toBe((qwenCookie.payload as { cookie: string }).cookie)
    await ctrl.disposeAsync()
  })

  it('signIn stores a normalised cookie; signOut deletes every record', async () => {
    const cred = credentials()
    const fetchImpl = (async () => jsonResponse({ data: { secToken: 'tok' } })) as unknown as typeof fetch
    const ctrl = new PlanController({ credentials: cred.api } as unknown as HostContextLike, { fetchImpl })
    await ctrl.signIn('  Cookie: a=b; c=d  ')
    expect(cred.records[QWEN_SESSION_KEY]?.payload).toEqual({ type: 'cookie', cookie: 'a=b; c=d' })
    cred.records[LEGACY_QWEN_KEY] = qwenCookie
    await ctrl.signOut()
    expect(cred.records[QWEN_SESSION_KEY]).toBeUndefined()
    expect(cred.records[LEGACY_QWEN_KEY]).toBeUndefined()
    await ctrl.disposeAsync()
  })

  it('rejects a pasted API key instead of storing it as a cookie', async () => {
    const cred = credentials()
    const ctrl = new PlanController({ credentials: cred.api } as unknown as HostContextLike, { fetchImpl: fetch })
    await expect(ctrl.signIn('sk-sp-not-a-cookie')).rejects.toThrow(/API key/)
    expect(cred.records[QWEN_SESSION_KEY]).toBeUndefined()
    await ctrl.disposeAsync()
  })

  it('runs the login flow, stores the cookie, and exposes pending state meanwhile', async () => {
    const cred = credentials()
    let finish!: (cookie: string) => void
    const login = new Promise<string>((resolve) => { finish = resolve })
    const fetchImpl = (async () => jsonResponse({ data: { secToken: 'tok' } })) as unknown as typeof fetch
    const ctrl = new PlanController({ credentials: cred.api } as unknown as HostContextLike, { fetchImpl, login: () => login })

    const started = ctrl.startLogin()
    expect(started.status).toBe('pending')
    expect(ctrl.loginStatus).toBe('pending')
    // A second click while pending is idempotent and does not start another browser.
    expect(ctrl.startLogin().status).toBe('pending')

    finish('login_qwencloud_ticket=from-browser')
    await new Promise((r) => setTimeout(r, 10))
    expect(ctrl.loginStatus).toBe('idle')
    expect(cred.records[QWEN_SESSION_KEY]?.payload).toEqual({ type: 'cookie', cookie: 'login_qwencloud_ticket=from-browser' })
    await ctrl.disposeAsync()
  })

  it('cancelLogin aborts the pending browser session', async () => {
    const seen: string[] = []
    const login = (signal: AbortSignal) => new Promise<string>((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        seen.push('aborted')
        reject(new Error('cancelled'))
      }, { once: true })
    })
    const cred = credentials()
    const ctrl = new PlanController({ credentials: cred.api } as unknown as HostContextLike, { login })
    ctrl.startLogin()
    const view = ctrl.cancelLogin()
    expect(view.status).toBe('idle')
    expect(ctrl.loginStatus).toBe('idle')
    await new Promise((r) => setTimeout(r, 10))
    expect(seen).toEqual(['aborted'])
    expect(cred.records[QWEN_SESSION_KEY]).toBeUndefined()
    await ctrl.disposeAsync()
  })
})

describe('Qwen sign-in hardening', () => {
  it('collects only Qwen cookies, first name wins, and skips malformed entries', () => {
    expect(cookieHeaderFromList([
      { name: 'login_qwencloud_ticket', value: 'ticket', domain: '.qwencloud.com' },
      { name: 'SID', value: 'nope', domain: '.google.com' },
      { name: 'bad name', value: 'x', domain: '.qwencloud.com' },
      { name: 'login_qwencloud_ticket', value: 'second', domain: '.qwencloud.com' },
      { name: 'evil', value: 'a;b', domain: '.qwencloud.com' },
    ])).toBe('login_qwencloud_ticket=ticket')
    expect(hasQwenTicket([{ name: 'login_qwencloud_ticket', value: 'v', domain: '.qwencloud.com' }])).toBe(true)
    expect(hasQwenTicket([{ name: 'cna', value: 'v', domain: '.qwencloud.com' }])).toBe(false)
  })

  it('pins the debugger allow-origin to an unreachable address', () => {
    expect(DEBUGGER_ALLOWED_ORIGIN).toBe('http://127.0.0.1:1')
  })

  it('launches the browser through DSH subprocess with loopback + pinned origin, and stops it on cancel', async () => {
    const spawns: Array<Record<string, unknown>> = []
    let aborted = false
    const subprocess = {
      spawn: (req: { argv: string[]; signal?: AbortSignal }) => {
        spawns.push(req as unknown as Record<string, unknown>)
        req.signal?.addEventListener('abort', () => { aborted = true }, { once: true })
        return {}
      },
    } as unknown as SubprocessRuntime

    const sub = subprocess
    const ctrl = new AbortController()
    // A real per-platform temp dir: a hardcoded '\\' separator produced '/tmp\...' on Linux and
    // failed mkdir with EACCES in CI.
    const profileDir = mkdtempSync(join(tmpdir(), 'dsh-plan-login-'))
    try {
      // The debugger never comes up; the test cancels before waitForDebugger's 20s deadline.
      const pending = openQwenLogin({
        subprocess: sub,
        signal: ctrl.signal,
        fetchImpl: (async () => { throw new Error('not listening') }) as unknown as typeof fetch,
        browserPath: '/fake/browser',
        profileDir,
      })
      await new Promise((r) => setTimeout(r, 50))
      ctrl.abort()
      await expect(pending).rejects.toThrow()
    } finally {
      rmSync(profileDir, { recursive: true, force: true })
    }

    expect(spawns).toHaveLength(1)
    const argv = spawns[0]!.argv as string[]
    expect(argv[0]).toBe('/fake/browser')
    expect(argv).toContain(`--remote-allow-origins=${DEBUGGER_ALLOWED_ORIGIN}`)
    expect(argv).toContain('--remote-debugging-address=127.0.0.1')
    expect(argv.some((a) => a.startsWith('--user-data-dir='))).toBe(true)
    // The browser process is torn down by aborting the spawn signal — no taskkill/pkill.
    expect(aborted).toBe(true)
  })

  it('waitForDebugger polls loopback and returns the websocket URL', async () => {
    let calls = 0
    const fetchImpl = (async () => {
      calls += 1
      return calls < 2 ? new Response('', { status: 503 }) : jsonResponse({ webSocketDebuggerUrl: 'ws://127.0.0.1:9/devtools/browser/x' })
    }) as unknown as typeof fetch
    const url = await waitForDebugger(9, new AbortController().signal, fetchImpl)
    expect(url).toBe('ws://127.0.0.1:9/devtools/browser/x')
    expect(calls).toBe(2)
  })

  it('readDebuggerCookies resolves qwencloud cookies from Storage.getCookies', async () => {
    class FakeSocket {
      private handlers = new Map<string, Array<(e?: unknown) => void>>()
      sent: string[] = []
      constructor() {
        // A real WebSocket fires 'open' asynchronously after construction.
        queueMicrotask(() => this.emit('open'))
      }
      addEventListener(type: string, fn: (e?: unknown) => void) {
        const list = this.handlers.get(type) ?? []
        list.push(fn)
        this.handlers.set(type, list)
      }
      private emit(type: string, event?: unknown) {
        for (const fn of this.handlers.get(type) ?? []) fn(event)
      }
      send(data: string) {
        this.sent.push(data)
        const req = JSON.parse(data) as { id: number }
        queueMicrotask(() => this.emit('message', {
          data: JSON.stringify({
            id: req.id,
            result: { cookies: [{ name: 'login_qwencloud_ticket', value: 't', domain: '.qwencloud.com' }] },
          }),
        }))
      }
      close() { /* noop */ }
    }
    const cookies = await readDebuggerCookies('ws://127.0.0.1:9/x', new AbortController().signal, () => new FakeSocket() as unknown as WebSocket)
    expect(cookies).toEqual([{ name: 'login_qwencloud_ticket', value: 't', domain: '.qwencloud.com' }])
    expect(hasQwenTicket(cookies)).toBe(true)
  })

  it('lists platform-appropriate browser candidates', () => {
    const win = browserCandidates('win32', { ProgramFiles: 'C:\\PF', LOCALAPPDATA: 'C:\\L' })
    expect(win.some((p) => /msedge\.exe$/.test(p))).toBe(true)
    expect(win.some((p) => /chrome\.exe$/.test(p))).toBe(true)
    expect(browserCandidates('darwin', {})[0]).toContain('Microsoft Edge.app')
    expect(browserCandidates('linux', {})[0]).toBe('/usr/bin/microsoft-edge')
  })
})
