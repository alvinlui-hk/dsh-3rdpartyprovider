/**
 * Relay HTTP client, `/v1/models` listing, per-model capability probes, and `/v1/usage` reader.
 */
import { redact, StarapiError } from './errors.js'
import {
  classifyClaudeAvailability,
  classifyCodexAvailability,
  classifyEffort,
  classifyOff,
  classifyRcAvailability,
  OUTPUT_CAPS,
} from './families.js'
import type { AvailabilityResult, FamilyDefinition, ListedRelaySpec, ModelProbeOutcome, RelayHttpResult } from './families.js'

export const LIST_TIMEOUT_MS = 30_000
export const DEFAULT_PROBE_TIMEOUT_MS = 25_000
export const DEFAULT_PROBE_BUDGET_MS = 150_000
export const PROBE_CONCURRENCY = 2
export const RETRY_DELAY_MS = 1_500

const PING_TEXT = 'Reply with the single word: ok'

const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms))

/** Run `task` over `items` with at most `limit` in flight, preserving input order. */
export async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  task: (item: T, index: number) => Promise<R>,
): Promise<R[]> {
  if (items.length === 0) return []
  const results = new Array<R>(items.length)
  let next = 0
  const worker = async (): Promise<void> => {
    while (next < items.length) {
      const index = next++
      results[index] = await task(items[index]!, index)
    }
  }
  await Promise.all(Array.from({ length: Math.min(limit, items.length) }, worker))
  return results
}

export interface RelayRequestOptions {
  key: string
  body?: unknown
  timeoutMs: number
  style?: 'anthropic' | 'bearer'
  fetchImpl?: typeof fetch
  signal?: AbortSignal
}

/** One relay HTTP request. Never throws: transport failure returns `status: 0`. */
export async function relayRequest(
  root: string,
  path: string,
  { key, body, timeoutMs, style = 'bearer', fetchImpl = fetch, signal }: RelayRequestOptions,
): Promise<RelayHttpResult & { bodyKind?: 'JSON' | 'HTML' | 'empty' | 'text' | 'unreadable' }> {
  if (signal?.aborted) {
    return { status: 0, errorType: 'aborted', message: 'probe aborted', json: undefined }
  }
  const timeoutSignal = AbortSignal.timeout(Math.max(1_000, timeoutMs))
  const combinedSignal = signal ? AbortSignal.any([signal, timeoutSignal]) : timeoutSignal
  let response: Response
  try {
    response = await fetchImpl(`${root}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      redirect: 'manual',
      signal: combinedSignal,
      headers:
        style === 'anthropic'
          ? {
              'x-api-key': key,
              'anthropic-version': '2023-06-01',
              'content-type': 'application/json',
              accept: 'application/json',
            }
          : {
              authorization: `Bearer ${key}`,
              'content-type': 'application/json',
              accept: 'application/json',
            },
      body: body === undefined ? undefined : JSON.stringify(body),
    })
  } catch (error) {
    if (signal?.aborted) {
      return { status: 0, errorType: 'aborted', message: 'probe aborted', json: undefined }
    }
    const errName = error && typeof error === 'object' && 'name' in error ? String((error as { name?: unknown }).name) : ''
    return {
      status: 0,
      errorType: errName === 'TimeoutError' ? 'timeout' : 'network',
      message: redact(error, [key]),
      json: undefined,
    }
  }

  let text = ''
  let unreadable = false
  try {
    text = await response.text()
  } catch (error) {
    if (path === '/v1/usage' && response.status === 200) {
      const timedOut = timeoutSignal.aborted || (error instanceof Error && error.name === 'TimeoutError')
      return { status: 0, errorType: timedOut ? 'timeout' : 'network', message: 'body read failed', json: undefined }
    }
    unreadable = true
  }

  let json: Record<string, unknown> | undefined
  let validJson = false
  try {
    const parsed: unknown = JSON.parse(text)
    validJson = true
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      json = parsed as Record<string, unknown>
    }
  } catch {
    json = undefined
  }

  const rawError = json?.error
  const nested = rawError !== null && typeof rawError === 'object' && !Array.isArray(rawError)
    ? (rawError as Record<string, unknown>)
    : undefined
  const errorMessage = nested
    ? String(nested.message ?? '')
    : typeof rawError === 'string'
      ? rawError
      : String(json?.message ?? '')
  const rawType = nested ? (nested.type ?? nested.code) : (json?.code ?? json?.type)

  return {
    status: response.status,
    bodyKind: unreadable ? 'unreadable' : validJson ? 'JSON' : !text.trim() ? 'empty'
      : /^\s*</.test(text) || /text\/html/i.test(response.headers?.get('content-type') ?? '') ? 'HTML' : 'text',
    json,
    errorType: typeof rawType === 'string' ? rawType : undefined,
    message: redact(errorMessage, [key]),
  }
}

export interface ListedModels {
  ids: string[]
  skipped: string[]
  specs: ReadonlyMap<string, ListedRelaySpec>
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined
}

function readCapacity(...values: readonly unknown[]): number | undefined {
  for (const value of values) {
    const capacity = typeof value === 'string' && /^\d{1,16}$/.test(value.trim()) ? Number(value) : value
    if (typeof capacity === 'number' && Number.isSafeInteger(capacity) && capacity > 0) return capacity
  }
  return undefined
}

/** Capacity names mirror DSH discovery's enriched `/models` fields. Do not infer from names. */
function readListedSpec(row: Record<string, unknown>): ListedRelaySpec {
  const limit = record(row.limit)
  const topProvider = record(row.top_provider)
  const capabilities = record(row.capabilities)
  const contextWindow = readCapacity(row.contextWindow, row.context_window, row.context_length, row.max_input_tokens, limit?.context)
  const maxTokens = readCapacity(row.maxOutputTokens, row.max_output_tokens, row.maxTokens, row.max_tokens, limit?.output, topProvider?.max_completion_tokens)
  const levels = row.supported_reasoning_efforts ?? row.reasoning_efforts ?? capabilities?.reasoning_effort
  let reasoningEfforts: ListedRelaySpec['reasoningEfforts']
  if (levels === false || (Array.isArray(levels) && levels.length === 0)) {
    reasoningEfforts = false
  } else if (Array.isArray(levels)) {
    // Do not translate arbitrary labels or accept a claimed "off" without behavioral evidence.
    const known = ['low', 'medium', 'high', 'xhigh', 'max'].filter((level) => levels.includes(level))
    if (known.length > 0) reasoningEfforts = Object.fromEntries(known.map((level) => [level, level]))
  }
  return {
    ...(contextWindow === undefined ? {} : { contextWindow }),
    ...(maxTokens === undefined ? {} : { maxTokens }),
    ...(reasoningEfforts === undefined ? {} : { reasoningEfforts }),
  }
}

/** List chat models offered for `family` by `GET /v1/models`. */
export async function listModels(
  family: FamilyDefinition,
  root: string,
  key: string,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<ListedModels> {
  const result = await relayRequest(root, '/v1/models', { key, timeoutMs: LIST_TIMEOUT_MS, fetchImpl, signal })
  if (result.status === 401 || result.errorType === 'INVALID_API_KEY') {
    throw new StarapiError('KEY_INVALID', `${family.displayName} refused the key`)
  }
  if (result.status === 0) throw new StarapiError('NETWORK', result.message)
  if (result.status !== 200) throw new StarapiError('UPSTREAM', `model list HTTP ${result.status} ${result.message}`.trim())

  const data: readonly unknown[] = Array.isArray(result.json?.data) ? result.json.data : []
  const specs = new Map<string, ListedRelaySpec>()
  const skipped = new Set<string>()
  for (const item of data) {
    const row = record(item)
    const id = typeof row?.id === 'string' ? row.id.trim() : ''
    if (!row || !id || specs.has(id)) continue
    const output = Array.isArray(row.output_modalities)
      ? row.output_modalities.filter((modality): modality is string => typeof modality === 'string' && modality.trim().length > 0)
      : []
    const eligible = family.isModel(id)
    if (family.isListedNonChat(id) || (eligible && output.length > 0 && !output.includes('text'))) {
      skipped.add(id)
      continue
    }
    if (eligible) {
      specs.set(id, readListedSpec(row))
      skipped.delete(id)
    }
  }
  if (specs.size === 0) throw new StarapiError('NO_MODELS', `the key lists no ${family.id} chat model`)
  return { ids: [...specs.keys()], skipped: [...skipped], specs }
}

function asker(
  root: string,
  key: string,
  path: string,
  style: 'anthropic' | 'bearer',
  deadline: number,
  probeTimeoutMs: number,
  fetchImpl: typeof fetch,
  signal?: AbortSignal,
): (body: unknown) => Promise<RelayHttpResult> {
  const transient = (result: RelayHttpResult): boolean =>
    result.status === 429 || result.status === 0 || result.status >= 500
  return async (body: unknown) => {
    if (signal?.aborted) return { status: 0, errorType: 'aborted', message: 'probe aborted' }
    const left = deadline - Date.now()
    if (left < 2_000) return { status: 0, errorType: 'budget', message: 'probe budget exhausted' }
    let result = await relayRequest(root, path, {
      key,
      body,
      style,
      timeoutMs: Math.min(probeTimeoutMs, left),
      fetchImpl,
      signal,
    })
    if (!signal?.aborted && transient(result) && deadline - Date.now() > RETRY_DELAY_MS + 2_000) {
      await sleep(RETRY_DELAY_MS)
      if (signal?.aborted) return { status: 0, errorType: 'aborted', message: 'probe aborted' }
      result = await relayRequest(root, path, {
        key,
        body,
        style,
        timeoutMs: Math.min(probeTimeoutMs, deadline - Date.now()),
        fetchImpl,
        signal,
      })
    }
    return result
  }
}

/**
 * Classify an output-cap probe into tri-state:
 * - `true`: provider returned a model response (accepted)
 * - `undefined`: result could not establish the cap (outage, rate limit, network, cancellation,
 *   malformed response, etc.); must not lock in a smaller cap as verified
 * - `false`: explicit cap rejection (including StarAPI's HTTP 503
 *   `gateway_failover_exhausted` when no pool upstream supports `max_tokens: 128_000`, which
 *   `largestCap` double-checks by re-probing `prev` once a smaller cap returns HTTP 200)
 */
function classifyCapProbe(result: RelayHttpResult): boolean | undefined {
  if (result.status === 200) return typeof result.json?.id === 'string' && !result.json.error ? true : undefined
  if (result.status === 503 && result.errorType === 'gateway_failover_exhausted') return false
  if ((result.status === 400 || result.status === 422) && /\bmax[_ ](?:output[_ ])?tokens\b/i.test(result.message)) return false
  return undefined
}

async function largestCap(accepts: (cap: number) => Promise<boolean | undefined>): Promise<number | undefined> {
  for (let index = 0; index < OUTPUT_CAPS.length; index++) {
    const candidate = OUTPUT_CAPS[index]!
    const verdict = await accepts(candidate)
    if (verdict === undefined) return undefined
    if (!verdict) continue
    if (index > 0) {
      const prev = OUTPUT_CAPS[index - 1]!
      const prevVerdict = await accepts(prev)
      if (prevVerdict === true) return prev
      if (prevVerdict === undefined) return undefined
    }
    return candidate
  }
  return undefined
}

export async function probeClaude(
  root: string,
  key: string,
  id: string,
  deadline: number,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<ModelProbeOutcome> {
  const ask = asker(root, key, '/v1/messages', 'anthropic', deadline, probeTimeoutMs, fetchImpl, signal)
  const ping = [{ role: 'user', content: PING_TEXT }]
  const availability = classifyClaudeAvailability(
    await ask({ model: id, max_tokens: 16, thinking: { type: 'disabled' }, messages: ping }),
  )
  if (availability.state !== 'ok') {
    return {
      id,
      state: availability.state,
      verified: false,
      ...('reason' in availability ? { reason: availability.reason } : {}),
    }
  }
  const cap = await largestCap(async (value) => classifyCapProbe(await ask({ model: id, max_tokens: value, messages: ping })))
  return {
    id,
    state: 'ok',
    off: availability.off,
    cap,
    verified: cap !== undefined,
    ...(cap === undefined ? { reason: 'output cap unconfirmed' } : {}),
  }
}

export async function probeResponses(
  root: string,
  key: string,
  id: string,
  deadline: number,
  classify: (res: RelayHttpResult) => AvailabilityResult,
  {
    probeOff = false,
    probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
    fetchImpl = fetch,
    signal,
  }: {
    probeOff?: boolean
    probeTimeoutMs?: number
    fetchImpl?: typeof fetch
    signal?: AbortSignal
  } = {},
): Promise<ModelProbeOutcome> {
  const ask = asker(root, key, '/v1/responses', 'bearer', deadline, probeTimeoutMs, fetchImpl, signal)
  const body = (effort: string, cap = 16) => ({
    model: id,
    input: PING_TEXT,
    max_output_tokens: cap,
    store: false,
    reasoning: { effort },
  })
  const availability = classify(await ask(body('low')))
  if (availability.state !== 'ok') {
    return {
      id,
      state: availability.state,
      verified: false,
      ...('reason' in availability ? { reason: availability.reason } : {}),
    }
  }
  const xhigh = classifyEffort(await ask(body('xhigh')), 'xhigh')
  const max = classifyEffort(await ask(body('max')), 'max')
  const off = probeOff ? classifyOff(await ask(body('none'))) : undefined
  const cap = await largestCap(async (value) => classifyCapProbe(await ask(body('low', value))))
  const verified = cap !== undefined && xhigh !== undefined && max !== undefined && (!probeOff || off !== undefined)
  const reason = !verified
    ? xhigh === undefined
      ? 'xhigh unconfirmed'
      : max === undefined
        ? 'max unconfirmed'
        : probeOff && off === undefined
          ? 'off unconfirmed'
          : 'output cap unconfirmed'
    : undefined
  return {
    id,
    state: 'ok',
    xhigh,
    max,
    ...(probeOff ? { off } : {}),
    cap,
    verified,
    ...(reason === undefined ? {} : { reason }),
  }
}

export async function probeFamilyModel(
  family: FamilyDefinition,
  root: string,
  key: string,
  id: string,
  deadline: number,
  probeTimeoutMs = DEFAULT_PROBE_TIMEOUT_MS,
  fetchImpl: typeof fetch = fetch,
  signal?: AbortSignal,
): Promise<ModelProbeOutcome> {
  switch (family.probeKind) {
    case 'claude':
      return probeClaude(root, key, id, deadline, probeTimeoutMs, fetchImpl, signal)
    case 'codex':
      return probeResponses(root, key, id, deadline, classifyCodexAvailability, { probeTimeoutMs, fetchImpl, signal })
    case 'rc-claude':
      return probeResponses(root, key, id, deadline, classifyRcAvailability, { probeTimeoutMs, fetchImpl, signal })
    case 'rc-codex':
      return probeResponses(root, key, id, deadline, classifyRcAvailability, {
        probeOff: true,
        probeTimeoutMs,
        fetchImpl,
        signal,
      })
  }
}

export interface RawRelayUsage {
  balance: number | null
  unit: string | null
  todayRequests: number | null
  todayTokens: number | null
}

// Never forward arbitrary upstream messages, proxy pages or client-supplied error labels to the UI.
const USAGE_REASONS = new Set([
  'PERMISSION_DENIED', 'ACCESS_DENIED', 'FORBIDDEN', 'INSUFFICIENT_PERMISSIONS', 'INSUFFICIENT_SCOPE',
  'API_KEY_DISABLED', 'API_KEY_EXPIRED', 'API_KEY_REQUIRED', 'INVALID_API_KEY', 'IP_NOT_ALLOWED',
  'RATE_LIMIT_EXCEEDED', 'INSUFFICIENT_QUOTA', 'QUOTA_EXCEEDED', 'ACCOUNT_DISABLED', 'GROUP_DISABLED',
])

function usageNumber(value: unknown): number | null {
  if (typeof value === 'number') return Number.isFinite(value) ? value : null
  if (typeof value !== 'string' || !/^[+-]?(?:\d+\.?\d*|\.\d+)(?:e[+-]?\d+)?$/i.test(value.trim())) return null
  const num = Number(value)
  return Number.isFinite(num) ? num : null
}

/** Query `GET /v1/usage` on a relay root and sanitize numeric fields. */
export async function fetchRelayUsage(
  root: string,
  key: string,
  fetchImpl: typeof fetch = fetch,
): Promise<RawRelayUsage> {
  const result = await relayRequest(root, '/v1/usage', { key, timeoutMs: LIST_TIMEOUT_MS, fetchImpl })
  const { status, json } = result
  if (status === 0) {
    if (result.errorType === 'timeout') throw new StarapiError('USAGE_TIMEOUT', 'usage timeout')
    throw new StarapiError('NETWORK', 'usage request failed')
  }
  const reason = result.errorType?.toUpperCase()
  const detail = `usage HTTP ${status} (${result.bodyKind}${reason && USAGE_REASONS.has(reason) ? `, ${reason}` : ''})`
  if (status !== 200) {
    const code = status === 401 ? 'KEY_INVALID' : status === 403 ? 'USAGE_FORBIDDEN'
      : status === 404 ? 'USAGE_NOT_FOUND' : status === 429 ? 'USAGE_RATE_LIMIT'
        : status >= 500 ? 'USAGE_SERVER_ERROR' : 'UPSTREAM'
    throw new StarapiError(code, detail)
  }
  const balance = usageNumber(json?.balance) ?? usageNumber(json?.remaining)
  if (!json || balance === null || json.success === false || json.error) throw new StarapiError('USAGE_FORMAT', detail)
  const usageObj = json.usage && typeof json.usage === 'object'
    ? (json.usage as Record<string, unknown>)
    : undefined
  const today = usageObj?.today && typeof usageObj.today === 'object'
    ? (usageObj.today as Record<string, unknown>)
    : undefined
  return {
    balance,
    unit: typeof json.unit === 'string' && /^[a-zA-Z]{1,8}$|^[$¥€£]$/.test(json.unit) ? json.unit : null,
    todayRequests: usageNumber(today?.requests),
    todayTokens: usageNumber(today?.total_tokens),
  }
}
