/**
 * Coding-plan quota readers for Qwen Token Plan, Z.ai GLM Coding Plan and MiniMax M Plan.
 *
 * Ported from `@alvinlui-hk/dsh-coding-plan-usage` v1.1.1 (local working tree, commit cd09f9f plus
 * uncommitted work). The parsers keep the upstream provider quirks verbatim — they were derived
 * from real payloads and changing them silently would misreport quota.
 *
 * These are **undocumented provider console APIs** and can change without notice. Nothing here
 * touches the inference endpoints, and no secret is ever returned to the page: only numbers,
 * plan labels and status codes.
 */
import { StarapiError } from './errors.js'

export type PlanProviderId = 'qwen' | 'zai' | 'minimax'

export const PLAN_CACHE_TTL_MS = 60_000
export const PLAN_HTTP_TIMEOUT_MS = 20_000
export const QWEN_COOKIE_LIMIT = 32_768

// ---- credential records (kept identical so an existing install migrates without re-login) ----
export const QWEN_SESSION_KEY = 'coding-plan-usage/qwen-session'
export const LEGACY_QWEN_KEY = 'qwen-plan-usage/session'
export const ZAI_KEY_RECORD = 'coding-plan-usage/zai-key'
export const MINIMAX_KEY_RECORD = 'coding-plan-usage/minimax-key'

// ---- Qwen console endpoints ----
export const QWEN_BILLING_URL = 'https://home.qwencloud.com/billing/subscription/token-plan-individual'
const QWEN_USER_INFO_URL = 'https://home.qwencloud.com/tool/user/info.json'
const QWEN_BAILIAN_URL = 'https://cs-data.qwencloud.com/data/api.json'
const QWEN_COMMODITY_CODE = 'sfm_tokenplansolo_public_intl'
const QWEN_USAGE_API = 'zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/usage'
const QWEN_SUBSCRIPTION_API = 'zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/subscription'
const QWEN_QUOTA_API = 'zeldaHttp.apikeyMgr./tokenplan/personal/api/v2/quota-config'

// ---- Z.ai ----
const ZAI_SUBSCRIPTION_URL = 'https://api.z.ai/api/biz/subscription/list'
const ZAI_QUOTA_URL = 'https://api.z.ai/api/monitor/usage/quota/limit'

// ---- MiniMax (global first, then the CN host) ----
export const MINIMAX_URLS = [
  'https://api.minimax.io/v1/api/openplatform/coding_plan/remains',
  'https://api.minimax.io/v1/coding_plan/remains',
  'https://api.minimaxi.com/v1/api/openplatform/coding_plan/remains',
] as const

type Rec = Record<string, unknown>

function asObject(value: unknown): Rec | undefined {
  if (typeof value === 'string') {
    try {
      return asObject(JSON.parse(value))
    } catch {
      return undefined
    }
  }
  return value !== null && typeof value === 'object' && !Array.isArray(value) ? (value as Rec) : undefined
}

function finiteNumber(value: unknown): number | undefined {
  if (typeof value === 'number') {
    return Number.isFinite(value) ? value : undefined
  }
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (trimmed.length === 0) return undefined
    const numeric = Number(trimmed)
    return Number.isFinite(numeric) ? numeric : undefined
  }
  return undefined
}

/** Clamp a value that is already a 0–100 percentage. */
export function clampPercent(value: unknown): number | undefined {
  const numeric = finiteNumber(value)
  if (numeric === undefined) return undefined
  const clamped = Math.max(0, Math.min(100, numeric))
  return clamped < 10 ? Math.round(clamped * 10) / 10 : Math.round(clamped)
}

/**
 * Interpret Qwen's 0–1 usage fraction (`per5HourPercentage` / `per1WeekPercentage` /
 * `per1MonthPercentage`). Clamped directly to `[0, 1]` so >100% quota overruns (e.g. `1.02`)
 * clamp to `1` (100% used) instead of being divided by 100 into ~1% used.
 */
function usageFraction(value: unknown): number | undefined {
  const numeric = finiteNumber(value)
  if (numeric === undefined || numeric < 0) return undefined
  return Math.max(0, Math.min(1, numeric))
}

function usedPercent(value: unknown): number | undefined {
  const fraction = usageFraction(value)
  return fraction === undefined ? undefined : clampPercent(fraction * 100)
}

function resetIso(value: unknown): string | undefined {
  const numeric = finiteNumber(value)
  if (numeric === undefined || numeric <= 0) return undefined
  const millis = numeric < 1_000_000_000_000 ? numeric * 1000 : numeric
  const date = new Date(millis)
  return Number.isNaN(date.getTime()) ? undefined : date.toISOString()
}

/** Redact anything key-shaped before a message can reach a log or the page. */
export function redactPlanMessage(error: unknown): string {
  return String(error instanceof Error ? error.message : error)
    .replace(/sk[-_][A-Za-z0-9._-]{6,}/g, 'sk-REDACTED')
    .replace(/xai-[A-Za-z0-9._-]{6,}/g, 'xai-REDACTED')
    .replace(/(Bearer\s+)\S+/gi, '$1REDACTED')
    .replace(/sec_token=[^&\s]+/gi, 'sec_token=REDACTED')
    .replace(/login_qwencloud_ticket=[^;\s&]+/gi, 'login_qwencloud_ticket=REDACTED')
    .slice(0, 180)
}

export function planErrorCode(error: unknown): string {
  if (error instanceof StarapiError) return error.code
  const message = redactPlanMessage(error)
  if (/ConsoleNeedLogin|HTTP 401|HTTP 403|HTTP 302|invalid api key|unauthorized/i.test(message)) {
    return 'PLAN_SIGN_IN_REQUIRED'
  }
  return 'PLAN_UPSTREAM_FAILED'
}

async function readJson(response: Response): Promise<Rec> {
  const text = await response.text()
  if (!text) return {}
  try {
    return JSON.parse(text) as Rec
  } catch {
    throw new StarapiError('PLAN_UPSTREAM_FAILED', `non-JSON HTTP ${response.status}`)
  }
}

// ---------------------------------------------------------------------------
// Qwen Token Plan — browser cookie session (the inference key cannot read quota)
// ---------------------------------------------------------------------------

export function normalizeCookie(raw: unknown): string {
  let value = String(raw ?? '').replace(/^\uFEFF/, '').trim()
  value = value.replace(/^cookie\s*:\s*/i, '').trim()
  value = value.replace(/^['"]|['"]$/g, '').trim()
  value = value.replace(/[\r\n]+/g, ' ').replace(/\s{2,}/g, ' ').trim()
  if (value.length === 0) throw new StarapiError('PLAN_COOKIE_INVALID', 'empty cookie')
  if (value.length > QWEN_COOKIE_LIMIT) throw new StarapiError('PLAN_COOKIE_INVALID', 'cookie too large')
  if (/^sk-/i.test(value)) throw new StarapiError('PLAN_COOKIE_INVALID', 'this is an API key, not a browser cookie')
  if (!value.includes('=')) throw new StarapiError('PLAN_COOKIE_INVALID', 'cookie has no name=value pair')
  return value
}

export function unwrapZelda(payload: unknown): Rec | undefined {
  const root = asObject(payload)
  const outer = asObject(root?.data) ?? root
  const dataV2 = asObject(outer?.DataV2) ?? asObject(outer?.dataV2)
  const inner = asObject(dataV2?.data) ?? asObject(outer?.data)
  if (inner?.data !== undefined) {
    const nested = asObject(inner.data)
    if (nested) return nested
  }
  return inner
}

function quotaFor(quota: Rec | undefined, specCode: string | undefined): Rec {
  if (!quota) return {}
  const keys = [specCode, specCode?.toLowerCase(), specCode?.toUpperCase()].filter(Boolean) as string[]
  for (const key of keys) {
    const row = asObject(quota[key])
    if (row) return row
  }
  const fallback = Object.values(quota).find((value) => {
    const row = asObject(value)
    return row?.five_hour !== undefined || row?.weekly !== undefined || row?.monthly !== undefined
  })
  return asObject(fallback) ?? {}
}

export interface QwenPlanUsage {
  plan: string
  status?: string
  remainingDays?: number
  fiveHourPercent?: number
  fiveHourResetAt?: string
  fiveHourTotal?: number
  fiveHourUsed?: number
  weekPercent?: number
  weekResetAt?: string
  weekTotal?: number
  weekUsed?: number
  monthPercent?: number
  monthResetAt?: string
  monthTotal?: number
  monthUsed?: number
}

export function assembleQwenUsage(parts: { usage?: unknown; subscription?: unknown; quota?: unknown }): QwenPlanUsage {
  const subscription = unwrapZelda(parts.subscription) ?? {}
  const usage = unwrapZelda(parts.usage) ?? {}
  const quotaRoot = unwrapZelda(parts.quota) ?? {}
  const specCode = typeof subscription.specCode === 'string' ? subscription.specCode : undefined
  const quota = quotaFor(quotaRoot, specCode)
  const fiveTotal = finiteNumber(quota.five_hour ?? quota.fiveHour)
  const weekTotal = finiteNumber(quota.weekly ?? quota.week)
  const monthTotal = finiteNumber(quota.monthly ?? quota.month)
  const fiveFraction = usageFraction(usage.per5HourPercentage)
  const weekFraction = usageFraction(usage.per1WeekPercentage)
  const monthFraction = usageFraction(usage.per1MonthPercentage ?? usage.perMonthPercentage)
  const remainingDays = finiteNumber(subscription.remainingDays)
  const usedOf = (fraction?: number, total?: number) =>
    fraction !== undefined && total !== undefined ? Math.round(total * fraction) : undefined
  return {
    plan: specCode ? `Token Plan ${specCode}` : 'Token Plan',
    ...(typeof subscription.status === 'string' ? { status: subscription.status } : {}),
    ...(remainingDays !== undefined ? { remainingDays: Math.max(0, Math.round(remainingDays)) } : {}),
    ...(usedPercent(usage.per5HourPercentage) !== undefined ? { fiveHourPercent: usedPercent(usage.per5HourPercentage)! } : {}),
    ...(resetIso(usage.per5HourResetTime) !== undefined ? { fiveHourResetAt: resetIso(usage.per5HourResetTime)! } : {}),
    ...(fiveTotal !== undefined ? { fiveHourTotal: fiveTotal } : {}),
    ...(usedOf(fiveFraction, fiveTotal) !== undefined ? { fiveHourUsed: usedOf(fiveFraction, fiveTotal)! } : {}),
    ...(usedPercent(usage.per1WeekPercentage) !== undefined ? { weekPercent: usedPercent(usage.per1WeekPercentage)! } : {}),
    ...(resetIso(usage.per1WeekResetTime) !== undefined ? { weekResetAt: resetIso(usage.per1WeekResetTime)! } : {}),
    ...(weekTotal !== undefined ? { weekTotal } : {}),
    ...(usedOf(weekFraction, weekTotal) !== undefined ? { weekUsed: usedOf(weekFraction, weekTotal)! } : {}),
    ...(usedPercent(usage.per1MonthPercentage ?? usage.perMonthPercentage) !== undefined
      ? { monthPercent: usedPercent(usage.per1MonthPercentage ?? usage.perMonthPercentage)! } : {}),
    ...(resetIso(usage.per1MonthResetTime ?? usage.perMonthResetTime) !== undefined
      ? { monthResetAt: resetIso(usage.per1MonthResetTime ?? usage.perMonthResetTime)! } : {}),
    ...(monthTotal !== undefined ? { monthTotal } : {}),
    ...(usedOf(monthFraction, monthTotal) !== undefined ? { monthUsed: usedOf(monthFraction, monthTotal)! } : {}),
  }
}

async function qwenConsoleGet(url: string, cookie: string, fetchImpl: typeof fetch): Promise<Rec> {
  const response = await fetchImpl(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(PLAN_HTTP_TIMEOUT_MS),
    headers: { cookie, accept: 'application/json' },
  })
  if (response.status >= 300 && response.status < 400) {
    throw new StarapiError('PLAN_SIGN_IN_REQUIRED', `Qwen HTTP ${response.status}`)
  }
  const body = await readJson(response)
  if (!response.ok || body.code === 'ConsoleNeedLogin') {
    throw new StarapiError(
      response.status === 401 || response.status === 403 || body.code === 'ConsoleNeedLogin'
        ? 'PLAN_SIGN_IN_REQUIRED'
        : 'PLAN_UPSTREAM_FAILED',
      `Qwen HTTP ${response.status}`,
    )
  }
  return body
}

async function qwenCallBailian(cookie: string, token: string, api: string, fetchImpl: typeof fetch): Promise<Rec> {
  const params = {
    Api: api,
    V: '1.0',
    Data: {
      commodityCode: QWEN_COMMODITY_CODE,
      cornerstoneParam: {
        domain: 'home.qwencloud.com',
        consoleSite: 'QWENCLOUD',
        console: 'ONE_CONSOLE',
        xsp_lang: 'en',
        protocol: 'V2',
        productCode: 'p_efm',
      },
    },
  }
  const body = new URLSearchParams({
    product: 'sfm_bailian',
    action: 'IntlBroadScopeAspnGateway',
    sec_token: token,
    region: 'ap-southeast-1',
    params: JSON.stringify(params),
  })
  const url = `${QWEN_BAILIAN_URL}?product=sfm_bailian&action=IntlBroadScopeAspnGateway&api=${encodeURIComponent(api)}`
  const response = await fetchImpl(url, {
    method: 'POST',
    redirect: 'manual',
    signal: AbortSignal.timeout(PLAN_HTTP_TIMEOUT_MS),
    headers: {
      cookie,
      accept: 'application/json',
      'content-type': 'application/x-www-form-urlencoded',
      origin: 'https://home.qwencloud.com',
      referer: QWEN_BILLING_URL,
    },
    body,
  })
  if (response.status >= 300 && response.status < 400) {
    throw new StarapiError('PLAN_SIGN_IN_REQUIRED', `Qwen HTTP ${response.status}`)
  }
  const payload = await readJson(response)
  if (!response.ok || payload.code === 'ConsoleNeedLogin') {
    throw new StarapiError(
      response.status === 401 || response.status === 403 || payload.code === 'ConsoleNeedLogin'
        ? 'PLAN_SIGN_IN_REQUIRED'
        : 'PLAN_UPSTREAM_FAILED',
      `Qwen HTTP ${response.status}`,
    )
  }
  return payload
}

export async function fetchQwenPlan(cookie: string, fetchImpl: typeof fetch = fetch): Promise<QwenPlanUsage> {
  const info = await qwenConsoleGet(QWEN_USER_INFO_URL, cookie, fetchImpl)
  const data = asObject(info.data)
  const token = data?.secToken
  if (typeof token !== 'string' || token.length === 0) {
    throw new StarapiError('PLAN_SIGN_IN_REQUIRED', 'Qwen session has no sec_token')
  }
  const [usage, subscription, quota] = await Promise.all([
    qwenCallBailian(cookie, token, QWEN_USAGE_API, fetchImpl),
    qwenCallBailian(cookie, token, QWEN_SUBSCRIPTION_API, fetchImpl),
    qwenCallBailian(cookie, token, QWEN_QUOTA_API, fetchImpl),
  ])
  const assembled = assembleQwenUsage({ usage, subscription, quota })
  if (
    assembled.fiveHourPercent === undefined
    && assembled.weekPercent === undefined
    && assembled.monthPercent === undefined
  ) {
    throw new StarapiError('PLAN_NO_USAGE', 'Qwen returned no usage percentages')
  }
  return assembled
}

// ---------------------------------------------------------------------------
// Z.ai GLM Coding Plan — provider API key
// ---------------------------------------------------------------------------

export interface ZaiPlanUsage {
  plan: string
  status?: string
  level?: string
  nextRenewAt?: string
  sessionPercent?: number
  sessionResetAt?: string
  weekPercent?: number
  weekResetAt?: string
  searchesUsed?: number
  searchesTotal?: number
  searchesRemaining?: number
  searchesResetAt?: string
}

export function parseZai(subscriptionJson: unknown, quotaJson: unknown): ZaiPlanUsage {
  const subsRoot = asObject(subscriptionJson)
  const subs = Array.isArray(subsRoot?.data) ? (subsRoot!.data as unknown[]) : []
  const rows = subs.map(asObject).filter((x): x is Rec => x !== undefined)
  const active = rows.find((s) => s.status === 'VALID') ?? rows[0] ?? {}
  const quotaRoot = asObject(quotaJson)
  const quotaData = asObject(quotaRoot?.data)
  const limits = Array.isArray(quotaData?.limits) ? (quotaData!.limits as unknown[]) : []
  let session: Rec | undefined
  let weekly: Rec | undefined
  let searches: Rec | undefined
  for (const raw of limits) {
    const limit = asObject(raw)
    if (!limit) continue
    if (limit.type === 'TOKENS_LIMIT' && limit.unit === 3) session = limit
    else if (limit.type === 'TOKENS_LIMIT' && limit.unit === 6) weekly = limit
    else if (limit.type === 'TIME_LIMIT') searches = limit
  }
  const planLabel = active.productName ?? active.productBigTitle
  const pct = (v: unknown) => clampPercent(v)
  return {
    plan: typeof planLabel === 'string' && planLabel ? planLabel : 'GLM Coding Plan',
    ...(typeof active.status === 'string' ? { status: active.status } : {}),
    ...(typeof quotaData?.level === 'string' ? { level: quotaData.level } : {}),
    ...(typeof active.nextRenewTime === 'string' ? { nextRenewAt: active.nextRenewTime } : {}),
    ...(pct(session?.percentage) !== undefined ? { sessionPercent: pct(session?.percentage)! } : {}),
    ...(resetIso(session?.nextResetTime) !== undefined ? { sessionResetAt: resetIso(session?.nextResetTime)! } : {}),
    ...(pct(weekly?.percentage) !== undefined ? { weekPercent: pct(weekly?.percentage)! } : {}),
    ...(resetIso(weekly?.nextResetTime) !== undefined ? { weekResetAt: resetIso(weekly?.nextResetTime)! } : {}),
    ...(finiteNumber(searches?.currentValue) !== undefined ? { searchesUsed: finiteNumber(searches?.currentValue)! } : {}),
    ...(finiteNumber(searches?.usage) !== undefined ? { searchesTotal: finiteNumber(searches?.usage)! } : {}),
    ...(finiteNumber(searches?.remaining) !== undefined ? { searchesRemaining: finiteNumber(searches?.remaining)! } : {}),
    ...(resetIso(searches?.nextResetTime) !== undefined ? { searchesResetAt: resetIso(searches?.nextResetTime)! } : {}),
  }
}

async function zaiGet(url: string, key: string, fetchImpl: typeof fetch): Promise<Rec> {
  const response = await fetchImpl(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(PLAN_HTTP_TIMEOUT_MS),
    headers: { authorization: `Bearer ${key}`, accept: 'application/json' },
  })
  if (response.status === 401 || response.status === 403) {
    throw new StarapiError('PLAN_SIGN_IN_REQUIRED', `Z.ai HTTP ${response.status}`)
  }
  const body = await readJson(response)
  if (!response.ok || (body.code !== undefined && body.code !== 200)) {
    throw new StarapiError('PLAN_UPSTREAM_FAILED', `Z.ai HTTP ${response.status} code ${String(body.code)}`)
  }
  return body
}

export async function fetchZaiPlan(key: string, fetchImpl: typeof fetch = fetch): Promise<ZaiPlanUsage> {
  const [subscription, quota] = await Promise.all([
    zaiGet(ZAI_SUBSCRIPTION_URL, key, fetchImpl),
    zaiGet(ZAI_QUOTA_URL, key, fetchImpl),
  ])
  const parsed = parseZai(subscription, quota)
  if (parsed.sessionPercent === undefined && parsed.weekPercent === undefined && parsed.searchesTotal === undefined) {
    throw new StarapiError('PLAN_NO_USAGE', 'Z.ai returned no quota')
  }
  return parsed
}

// ---------------------------------------------------------------------------
// MiniMax Coding Plan — provider API key
// ---------------------------------------------------------------------------

/**
 * MiniMax tiers inferred from the per-window prompt limit. GLOBAL counts are prompts; CN counts are
 * model calls (prompts × 15). A percent-based plan reports total_count 0 and yields no tier.
 */
const MM_GLOBAL_TIERS: Record<number, string> = { 100: 'Starter', 300: 'Plus', 1000: 'Max', 2000: 'Ultra' }
const MM_CN_TIERS: Record<number, string> = { 600: 'Starter', 1500: 'Plus', 4500: 'Max' }
const MM_CALLS_PER_PROMPT = 15

export function inferMinimaxTier(totalCount: unknown, isCn: boolean): string | undefined {
  const n = finiteNumber(totalCount)
  if (n === undefined || n <= 0) return undefined
  const normalized = Math.round(n)
  if (isCn) return MM_CN_TIERS[normalized]
  if (MM_GLOBAL_TIERS[normalized]) return MM_GLOBAL_TIERS[normalized]
  if (normalized % MM_CALLS_PER_PROMPT !== 0) return undefined
  return MM_GLOBAL_TIERS[normalized / MM_CALLS_PER_PROMPT]
}

function normalizeMinimaxPlanName(value: unknown): string | undefined {
  const raw = typeof value === 'string' ? value.replace(/\s+/g, ' ').trim() : ''
  if (!raw) return undefined
  const withoutPrefix = raw.replace(/^minimax\s+coding\s+plan\b[:\-]?\s*/i, '').trim()
  if (withoutPrefix) return withoutPrefix
  return /coding\s+plan/i.test(raw) ? 'Coding Plan' : raw
}

export interface MinimaxPlanUsage {
  plan: string
  tier?: string
  region: 'CN' | 'GLOBAL'
  sessionPercent?: number
  sessionResetAt?: string
  sessionTotal?: number
  sessionUsed?: number
  weekPercent?: number
  weekResetAt?: string
  weekTotal?: number
  weekUsed?: number
}

export function parseMinimax(json: unknown, isCn = false): MinimaxPlanUsage {
  const root = asObject(json)
  const data = asObject(root?.data) ?? root
  const baseResp = asObject(data?.base_resp) ?? asObject(root?.base_resp)
  if (baseResp && baseResp.status_code !== undefined && Number(baseResp.status_code) !== 0) {
    const code = Number(baseResp.status_code)
    throw new StarapiError(
      code === 1004 || code === 1008 ? 'PLAN_SIGN_IN_REQUIRED' : 'PLAN_UPSTREAM_FAILED',
      `MiniMax ${String(baseResp.status_msg || 'error')}`,
    )
  }
  const remainsRaw = Array.isArray(data?.model_remains)
    ? (data!.model_remains as unknown[])
    : Array.isArray(root?.model_remains)
      ? (root!.model_remains as unknown[])
      : []
  const remains = remainsRaw.map(asObject).filter((x): x is Rec => x !== undefined)
  const general =
    remains.find((r) => (finiteNumber(r.current_interval_total_count) ?? 0) > 0)
    ?? remains.find((r) => r.model_name === 'general')
    ?? remains[0]
    ?? {}
  const intervalRemaining = finiteNumber(general.current_interval_remaining_percent)
  const weeklyRemaining = finiteNumber(general.current_weekly_remaining_percent)
  const totalCount = finiteNumber(general.current_interval_total_count)
  const weekTotalCount = finiteNumber(general.current_weekly_total_count)
  const rawIntervalUsage = finiteNumber(general.current_interval_usage_count)
  const rawWeeklyUsage = finiteNumber(general.current_weekly_usage_count)

  // MiniMax quirk: `current_interval_usage_count` commonly holds the REMAINING count, not the used
  // count. When a remaining percent is present, derive the used count from it for consistency.
  const usedFromPercent = (total?: number, remainingPercent?: number) => {
    if (total === undefined || total <= 0 || remainingPercent === undefined) return undefined
    return Math.max(0, Math.min(total, Math.round((total * (100 - remainingPercent)) / 100)))
  }
  const sessionUsed =
    usedFromPercent(totalCount, intervalRemaining)
    ?? (totalCount !== undefined && totalCount > 0
      ? (rawIntervalUsage !== undefined ? Math.max(0, totalCount - rawIntervalUsage) : undefined)
      : rawIntervalUsage)
  const weekUsed =
    usedFromPercent(weekTotalCount, weeklyRemaining)
    ?? (weekTotalCount !== undefined && weekTotalCount > 0
      ? (rawWeeklyUsage !== undefined ? Math.max(0, weekTotalCount - rawWeeklyUsage) : undefined)
      : rawWeeklyUsage)

  const explicitPlan = normalizeMinimaxPlanName(
    data?.current_subscribe_title ?? data?.plan_name ?? data?.plan ?? data?.current_plan_title ?? data?.combo_title
    ?? root?.current_subscribe_title ?? root?.plan_name ?? root?.plan,
  )
  const tier = inferMinimaxTier(totalCount, isCn)
  const hasSession = totalCount !== undefined && totalCount > 0
  const hasWeek = weekTotalCount !== undefined && weekTotalCount > 0
  const derivedSessionPct =
    intervalRemaining !== undefined
      ? clampPercent(100 - intervalRemaining)
      : hasSession && sessionUsed !== undefined
        ? clampPercent((sessionUsed / totalCount!) * 100)
        : undefined
  const derivedWeekPct =
    weeklyRemaining !== undefined
      ? clampPercent(100 - weeklyRemaining)
      : hasWeek && weekUsed !== undefined
        ? clampPercent((weekUsed / weekTotalCount!) * 100)
        : undefined
  return {
    plan: explicitPlan ?? (tier ? `Coding Plan ${tier}` : 'Coding Plan'),
    ...(tier ? { tier } : {}),
    region: isCn ? 'CN' : 'GLOBAL',
    ...(derivedSessionPct !== undefined ? { sessionPercent: derivedSessionPct } : {}),
    ...(resetIso(general.end_time) !== undefined ? { sessionResetAt: resetIso(general.end_time)! } : {}),
    ...(hasSession ? { sessionTotal: totalCount! } : {}),
    ...(hasSession && sessionUsed !== undefined ? { sessionUsed } : {}),
    ...(derivedWeekPct !== undefined ? { weekPercent: derivedWeekPct } : {}),
    ...(resetIso(general.weekly_end_time) !== undefined ? { weekResetAt: resetIso(general.weekly_end_time)! } : {}),
    ...(hasWeek ? { weekTotal: weekTotalCount! } : {}),
    ...(hasWeek && weekUsed !== undefined ? { weekUsed } : {}),
  }
}

async function minimaxGet(url: string, key: string, fetchImpl: typeof fetch): Promise<Rec> {
  const response = await fetchImpl(url, {
    redirect: 'manual',
    signal: AbortSignal.timeout(PLAN_HTTP_TIMEOUT_MS),
    headers: { authorization: `Bearer ${key}`, accept: 'application/json', 'content-type': 'application/json' },
  })
  if (response.status === 401 || response.status === 403) {
    throw new StarapiError('PLAN_SIGN_IN_REQUIRED', `MiniMax HTTP ${response.status}`)
  }
  const body = await readJson(response)
  if (!response.ok) throw new StarapiError('PLAN_UPSTREAM_FAILED', `MiniMax HTTP ${response.status}`)
  return body
}

export async function fetchMinimaxPlan(key: string, fetchImpl: typeof fetch = fetch): Promise<MinimaxPlanUsage> {
  let lastError: unknown
  for (const url of MINIMAX_URLS) {
    const isCn = url.includes('minimaxi.com')
    try {
      const body = await minimaxGet(url, key, fetchImpl)
      const parsed = parseMinimax(body, isCn)
      if (parsed.sessionPercent === undefined && parsed.weekPercent === undefined) {
        throw new StarapiError('PLAN_NO_USAGE', 'MiniMax returned no usage')
      }
      return parsed
    } catch (error) {
      lastError = error
      // A Cloudflare HTML fallback or 404 means try the next URL; an auth error is final.
      if (error instanceof StarapiError && error.code === 'PLAN_SIGN_IN_REQUIRED') throw error
    }
  }
  throw lastError ?? new StarapiError('PLAN_UPSTREAM_FAILED', 'MiniMax unreachable')
}
