/**
 * Qwen Token Plan sign-in.
 *
 * The inference API key cannot read quota, so quota needs a `qwencloud.com` browser session. We open
 * a **dedicated** Edge/Chrome profile (never the user's everyday browser), read only qwencloud.com
 * cookies over a loopback CDP endpoint, then close the window.
 *
 * Ported from `dsh-coding-plan-usage` v1.1.1 with one deliberate change: the browser is launched
 * through DSH's `ctx.subprocess` and stopped by aborting its signal, instead of raw
 * `child_process.spawn` plus `taskkill`/`pkill` process-tree scans. That keeps the launch inside the
 * host's process supervision and removes the risk of killing an unrelated browser.
 *
 * Hardening kept from upstream:
 * - the debugger listens on 127.0.0.1 only;
 * - `--remote-allow-origins` is pinned to an unreachable origin, so a browser page (which always
 *   sends `Origin`) is refused while Node's WebSocket (no `Origin`) is accepted — this also blocks
 *   DNS-rebinding from a malicious site;
 * - only cookies whose domain contains qwencloud.com/qianwenai.com are collected;
 * - the profile directory is separate from the user's normal browser profile.
 */
import { existsSync } from 'node:fs'
import { mkdir } from 'node:fs/promises'
import { createServer } from 'node:net'
import { homedir } from 'node:os'
import { join } from 'node:path'
import type { SubprocessRuntime } from '@deepseek-ai/dsh-subprocess'
import { StarapiError } from './errors.js'
import { QWEN_BILLING_URL, normalizeCookie } from './plans.js'

export const QWEN_LOGIN_TIMEOUT_MS = 5 * 60 * 1000
/** A specific, unreachable origin: Node's WebSocket sends none and is accepted; pages are refused. */
export const DEBUGGER_ALLOWED_ORIGIN = 'http://127.0.0.1:1'

export interface DebuggerCookie {
  name?: unknown
  value?: unknown
  domain?: unknown
}

/** Same location as the standalone plugin, so an existing sign-in profile is reused. */
export function loginProfileDir(): string {
  return join(homedir(), '.dsh', 'coding-plan-usage', 'edge-profile')
}

export function browserCandidates(platform = process.platform, env = process.env): string[] {
  if (platform === 'win32') {
    const local = env.LOCALAPPDATA
    const pf = env.ProgramFiles
    const pf86 = env['ProgramFiles(x86)']
    return [
      pf86 && join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      pf && join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      local && join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
      pf && join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      local && join(local, 'Google', 'Chrome', 'Application', 'chrome.exe'),
    ].filter((x): x is string => typeof x === 'string')
  }
  if (platform === 'darwin') {
    return [
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
    ]
  }
  return [
    '/usr/bin/microsoft-edge',
    '/usr/bin/microsoft-edge-stable',
    '/usr/bin/google-chrome',
    '/usr/bin/google-chrome-stable',
  ]
}

export function findBrowser(platform = process.platform, env = process.env): string | undefined {
  return browserCandidates(platform, env).find((candidate) => existsSync(candidate))
}

/** Collect only Qwen cookies, first occurrence of each name wins. */
export function cookieHeaderFromList(cookies: readonly DebuggerCookie[] | undefined): string {
  const pairs: string[] = []
  const seen = new Set<string>()
  for (const cookie of cookies ?? []) {
    const domain = String(cookie?.domain ?? '')
    if (!domain.includes('qwencloud.com') && !domain.includes('qianwenai.com')) continue
    const name = String(cookie?.name ?? '')
    const value = cookie?.value
    if (name.length === 0 || /[\s;,]/.test(name) || typeof value !== 'string' || value.includes(';')) continue
    if (seen.has(name)) continue
    seen.add(name)
    pairs.push(`${name}=${value}`)
  }
  return pairs.join('; ')
}

/** True once the Qwen login ticket cookie is present — a cheap login check. */
export function hasQwenTicket(cookies: readonly DebuggerCookie[] | undefined): boolean {
  for (const cookie of cookies ?? []) {
    if (!String(cookie?.domain ?? '').includes('qwencloud.com')) continue
    if (cookie?.name === 'login_qwencloud_ticket' && typeof cookie.value === 'string' && cookie.value.length > 0) {
      return true
    }
  }
  return false
}

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const server = createServer()
    server.once('error', reject)
    server.listen(0, '127.0.0.1', () => {
      const address = server.address()
      const port = typeof address === 'object' && address ? address.port : 0
      server.close(() => resolve(port))
    })
  })
}

function delay(ms: number, signal: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal.aborted) {
      reject(new StarapiError('PLAN_CANCELLED', 'cancelled'))
      return
    }
    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolve()
    }, ms)
    const onAbort = () => {
      clearTimeout(timer)
      reject(new StarapiError('PLAN_CANCELLED', 'cancelled'))
    }
    signal.addEventListener('abort', onAbort, { once: true })
  })
}

export async function waitForDebugger(
  port: number,
  signal: AbortSignal,
  fetchImpl: typeof fetch = fetch,
  checkSpawnError?: () => Error | undefined,
): Promise<string> {
  const deadline = Date.now() + 20_000
  while (Date.now() < deadline) {
    if (signal.aborted) throw new StarapiError('PLAN_CANCELLED', 'cancelled')
    const spawnErr = checkSpawnError?.()
    if (spawnErr) throw spawnErr
    try {
      const response = await fetchImpl(`http://127.0.0.1:${port}/json/version`, {
        signal: AbortSignal.timeout(1000),
      })
      if (response.ok) {
        const body = (await response.json()) as { webSocketDebuggerUrl?: unknown }
        if (typeof body.webSocketDebuggerUrl === 'string') return body.webSocketDebuggerUrl
      }
    } catch {
      /* browser still starting */
    }
    await delay(300, signal)
  }
  throw new StarapiError('PLAN_BROWSER_FAILED', 'browser debugger did not start')
}

export function readDebuggerCookies(
  wsUrl: string,
  signal: AbortSignal,
  makeSocket: (url: string) => WebSocket = (url) => new WebSocket(url),
): Promise<DebuggerCookie[]> {
  return new Promise((resolve, reject) => {
    const ws = makeSocket(wsUrl)
    let settled = false
    const finish = (error?: unknown, cookies?: DebuggerCookie[]) => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      signal.removeEventListener('abort', onAbort)
      try {
        ws.close()
      } catch {
        /* already closed */
      }
      if (error) reject(error)
      else resolve(cookies ?? [])
    }
    const timer = setTimeout(
      () => finish(new StarapiError('PLAN_BROWSER_FAILED', 'cookie read timed out')),
      8000,
    )
    const onAbort = () => finish(new StarapiError('PLAN_CANCELLED', 'cancelled'))
    signal.addEventListener('abort', onAbort, { once: true })
    ws.addEventListener('open', () => ws.send(JSON.stringify({ id: 1, method: 'Storage.getCookies' })))
    ws.addEventListener('message', (event: MessageEvent) => {
      let message: { id?: number; error?: unknown; result?: { cookies?: unknown } }
      try {
        message = JSON.parse(String(event.data))
      } catch {
        finish(new StarapiError('PLAN_BROWSER_FAILED', 'debugger returned invalid JSON'))
        return
      }
      if (message.id !== 1) return
      if (message.error) {
        finish(new StarapiError('PLAN_BROWSER_FAILED', 'debugger refused cookie read'))
        return
      }
      finish(undefined, Array.isArray(message.result?.cookies) ? (message.result!.cookies as DebuggerCookie[]) : [])
    })
    ws.addEventListener('error', () => finish(new StarapiError('PLAN_BROWSER_FAILED', 'debugger connection failed')))
  })
}

export interface QwenLoginOptions {
  subprocess: SubprocessRuntime
  signal: AbortSignal
  fetchImpl?: typeof fetch
  /** Test seams. */
  browserPath?: string
  profileDir?: string
  makeSocket?: (url: string) => WebSocket
  pollMs?: number
}

/**
 * Open the dedicated sign-in window and resolve with the Qwen cookie header once the login ticket
 * appears. The browser is always closed on the way out — success, failure or cancellation.
 */
export async function openQwenLogin(options: QwenLoginOptions): Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch
  const browser = options.browserPath ?? findBrowser()
  if (!browser) throw new StarapiError('PLAN_BROWSER_MISSING', 'Edge or Chrome was not found')
  const profileDir = options.profileDir ?? loginProfileDir()
  await mkdir(profileDir, { recursive: true })
  const port = await freePort()

  // Aborting this controller is how the browser is stopped: DSH's subprocess runtime owns the
  // process, so no taskkill/pkill tree scan is needed (and no unrelated browser can be hit).
  const browserLife = new AbortController()
  const onOuterAbort = () => browserLife.abort()
  options.signal.addEventListener('abort', onOuterAbort, { once: true })
  const lifetime = setTimeout(() => browserLife.abort(), QWEN_LOGIN_TIMEOUT_MS)
  let handle: ReturnType<SubprocessRuntime['spawn']> | undefined
  let earlyExitError: Error | undefined

  try {
    handle = options.subprocess.spawn({
      argv: [
        browser,
        `--user-data-dir=${profileDir}`,
        `--remote-debugging-port=${port}`,
        '--remote-debugging-address=127.0.0.1',
        `--remote-allow-origins=${DEBUGGER_ALLOWED_ORIGIN}`,
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-sync',
        '--new-window',
        QWEN_BILLING_URL,
      ],
      cwd: profileDir,
      stdio: { stdin: 'ignore', stdout: { maxBytes: 4096 }, stderr: { maxBytes: 4096 } },
      graceMs: 3_000,
      signal: browserLife.signal,
    })
    if (handle && typeof (handle as { done?: Promise<unknown> }).done?.then === 'function') {
      void (handle as { done: Promise<unknown> }).done.then(
        () => {
          if (!browserLife.signal.aborted && !options.signal.aborted) {
            earlyExitError = new StarapiError('PLAN_BROWSER_FAILED', 'sign-in browser window was closed')
          }
        },
        (err: unknown) => {
          if (!browserLife.signal.aborted && !options.signal.aborted) {
            earlyExitError = new StarapiError(
              'PLAN_BROWSER_FAILED',
              err instanceof Error ? err.message : String(err),
            )
          }
        },
      )
    }

    const wsUrl = await waitForDebugger(port, options.signal, fetchImpl, () => earlyExitError)
    const deadline = Date.now() + QWEN_LOGIN_TIMEOUT_MS
    while (Date.now() < deadline) {
      if (options.signal.aborted) throw new StarapiError('PLAN_CANCELLED', 'cancelled')
      if (earlyExitError) throw earlyExitError
      const cookies = await readDebuggerCookies(wsUrl, options.signal, options.makeSocket)
      if (hasQwenTicket(cookies)) {
        const header = cookieHeaderFromList(cookies)
        if (header) return normalizeCookie(header)
      }
      await delay(options.pollMs ?? 1500, options.signal)
    }
    throw new StarapiError('PLAN_LOGIN_TIMEOUT', 'sign-in was not completed in time')
  } finally {
    clearTimeout(lifetime)
    options.signal.removeEventListener('abort', onOuterAbort)
    browserLife.abort()
    if (handle && typeof (handle as { waitForExit?: (sig?: AbortSignal) => Promise<unknown> }).waitForExit === 'function') {
      await (handle as { waitForExit: (sig?: AbortSignal) => Promise<unknown> })
        .waitForExit(AbortSignal.timeout(4_000))
        .catch(() => undefined)
    }
  }
}
