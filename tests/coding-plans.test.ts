/**
 * Coding-plan quota parsers. Every case below is ported from the upstream
 * `dsh-coding-plan-usage/test/parse.test.mjs` (local working tree) so the merged behaviour is
 * provably identical to the standalone plugin, including the provider quirks.
 */
import { describe, expect, it } from 'vitest'
import {
  assembleQwenUsage,
  clampPercent,
  fetchMinimaxPlan,
  fetchZaiPlan,
  inferMinimaxTier,
  normalizeCookie,
  parseMinimax,
  parseZai,
  planErrorCode,
  redactPlanMessage,
  unwrapZelda,
} from '../src/core/plans.js'

const zelda = (inner: unknown) => ({ data: { DataV2: { data: { data: inner } } } })

describe('Qwen Token Plan usage assembly', () => {
  it('handles a monthly-only plan (the live Pro shape)', () => {
    const u = assembleQwenUsage({
      usage: zelda({ per1MonthPercentage: 0.2336, per1MonthResetTime: 1795190400000 }),
      subscription: zelda({ specCode: 'pro', status: 'VALID', remainingDays: 44 }),
      quota: zelda({ pro: { five_hour: 12000, monthly: 180000 } }),
    })
    expect(u.plan).toBe('Token Plan pro')
    expect(u.monthPercent).toBe(23)
    expect(u.monthTotal).toBe(180000)
    expect(u.fiveHourPercent).toBeUndefined()
    expect(u.remainingDays).toBe(44)
    expect(u.status).toBe('VALID')
  })

  it('handles 5-hour + weekly windows and derives used counts', () => {
    const u = assembleQwenUsage({
      usage: zelda({ per5HourPercentage: 0.2, per1WeekPercentage: 0.5 }),
      subscription: zelda({ specCode: 'Lite' }),
      quota: zelda({ lite: { five_hour: 1000, weekly: 4000 } }),
    })
    expect(u.fiveHourPercent).toBe(20)
    expect(u.weekPercent).toBe(50)
    expect(u.fiveHourUsed).toBe(200)
    expect(u.weekUsed).toBe(2000)
    expect(u.monthPercent).toBeUndefined()
  })

  it('unwraps the nested Zelda envelope', () => {
    expect(unwrapZelda(zelda({ x: 1 }))?.x).toBe(1)
    expect(unwrapZelda('not json')).toBeUndefined()
  })
})

describe('Z.ai GLM Coding Plan parsing', () => {
  const subscription = {
    code: 200,
    data: [{ productName: 'GLM Coding Pro', status: 'VALID', nextRenewTime: '2027-03-28' }],
    success: true,
  }
  const quota = {
    code: 200,
    data: {
      limits: [
        { type: 'TOKENS_LIMIT', unit: 3, number: 5, percentage: 7, nextResetTime: 1793951648159 },
        { type: 'TOKENS_LIMIT', unit: 6, number: 1, percentage: 1, nextResetTime: 1794450268998 },
        { type: 'TIME_LIMIT', unit: 5, number: 1, usage: 1000, currentValue: 0, remaining: 1000, percentage: 0, nextResetTime: 1795854643998 },
      ],
      level: 'pro',
    },
    success: true,
  }

  it('reads the live shape where token limits carry a percentage only', () => {
    const z = parseZai(subscription, quota)
    expect(z.plan).toBe('GLM Coding Pro')
    expect(z.status).toBe('VALID')
    expect(z.level).toBe('pro')
    expect(z.sessionPercent).toBe(7)
    expect(z.weekPercent).toBe(1)
    expect(z.searchesTotal).toBe(1000)
    expect(z.searchesUsed).toBe(0)
    expect(z.searchesRemaining).toBe(1000)
    expect(typeof z.sessionResetAt).toBe('string')
    expect(z.nextRenewAt).toBe('2027-03-28')
  })

  it('falls back to the first subscription when none is VALID', () => {
    const z = parseZai({ data: [{ productName: 'Lite', status: 'EXPIRED' }] }, quota)
    expect(z.plan).toBe('Lite')
    expect(z.status).toBe('EXPIRED')
  })

  it('maps 401 to a sign-in error and stops', async () => {
    const fetchImpl = (async () => new Response('{}', { status: 401 })) as unknown as typeof fetch
    await expect(fetchZaiPlan('K', fetchImpl)).rejects.toThrow(/PLAN_SIGN_IN_REQUIRED/)
  })
})

describe('MiniMax Coding Plan parsing', () => {
  it('handles a percent-based plan (counts zero, so no tier and no count display)', () => {
    const mm = parseMinimax({
      model_remains: [
        { model_name: 'general', current_interval_total_count: 0, current_interval_usage_count: 0, current_interval_remaining_percent: 100, end_time: 1793959200000, current_weekly_remaining_percent: 100, weekly_end_time: 1794182400000, current_interval_status: 1 },
        { model_name: 'video', current_interval_remaining_percent: 100, current_weekly_remaining_percent: 100 },
      ],
      base_resp: { status_code: 0, status_msg: 'success' },
    })
    expect(mm.sessionPercent).toBe(0)
    expect(mm.weekPercent).toBe(0)
    expect(typeof mm.sessionResetAt).toBe('string')
    expect(mm.plan).toBe('Coding Plan')
    expect(mm.tier).toBeUndefined()
    expect(mm.sessionTotal).toBeUndefined()
    expect(mm.sessionUsed).toBeUndefined()
  })

  it('infers a tier from counts and derives used from the remaining percent', () => {
    const mm = parseMinimax({
      model_remains: [{ model_name: 'general', current_interval_total_count: 1000, current_interval_usage_count: 250, current_interval_remaining_percent: 75, end_time: 1793959200000, current_weekly_remaining_percent: 60, weekly_end_time: 1794182400000 }],
      base_resp: { status_code: 0 },
    })
    expect(mm.sessionPercent).toBe(25)
    expect(mm.weekPercent).toBe(40)
    expect(mm.sessionUsed).toBe(250)
    expect(mm.sessionTotal).toBe(1000)
    expect(mm.tier).toBe('Max')
    expect(mm.plan).toBe('Coding Plan Max')
  })

  it('lets an explicit plan title win over inference', () => {
    const mm = parseMinimax({
      current_subscribe_title: 'MiniMax Coding Plan: Ultra',
      model_remains: [{ model_name: 'general', current_interval_total_count: 2000, current_interval_remaining_percent: 50 }],
      base_resp: { status_code: 0 },
    })
    expect(mm.plan).toBe('Ultra')
    expect(mm.tier).toBe('Ultra')
  })

  it('keeps the upstream tier table including the /15 fallback and CN counts', () => {
    expect(inferMinimaxTier(100, false)).toBe('Starter')
    expect(inferMinimaxTier(300, false)).toBe('Plus')
    expect(inferMinimaxTier(1000, false)).toBe('Max')
    expect(inferMinimaxTier(2000, false)).toBe('Ultra')
    expect(inferMinimaxTier(15000, false)).toBe('Max')
    expect(inferMinimaxTier(600, true)).toBe('Starter')
    expect(inferMinimaxTier(1500, true)).toBe('Plus')
    expect(inferMinimaxTier(4500, true)).toBe('Max')
    expect(inferMinimaxTier(0, false)).toBeUndefined()
    expect(inferMinimaxTier(undefined, false)).toBeUndefined()
  })

  it('treats base_resp 1004 as a sign-in error', () => {
    expect(() => parseMinimax({ base_resp: { status_code: 1004, status_msg: 'auth' } })).toThrow(/auth/)
    try {
      parseMinimax({ base_resp: { status_code: 1004 } })
    } catch (error) {
      expect(planErrorCode(error)).toBe('PLAN_SIGN_IN_REQUIRED')
    }
  })

  it('falls through to the next host on a non-auth failure', async () => {
    const seen: string[] = []
    const fetchImpl = (async (input: RequestInfo | URL) => {
      const url = String(input)
      seen.push(url)
      if (url.includes('minimaxi.com')) {
        return new Response(JSON.stringify({
          model_remains: [{ model_name: 'general', current_interval_remaining_percent: 90, current_weekly_remaining_percent: 80 }],
          base_resp: { status_code: 0 },
        }), { status: 200, headers: { 'content-type': 'application/json' } })
      }
      return new Response('<html>cloudflare</html>', { status: 404 })
    }) as unknown as typeof fetch
    const mm = await fetchMinimaxPlan('K', fetchImpl)
    expect(seen).toHaveLength(3)
    expect(mm.region).toBe('CN')
    expect(mm.sessionPercent).toBe(10)
    expect(mm.weekPercent).toBe(20)
  })
})

describe('shared helpers', () => {
  it('clamps percentages the way the upstream plugin does', () => {
    expect(clampPercent(7)).toBe(7)
    expect(clampPercent(1)).toBe(1)
    expect(clampPercent(23.36)).toBe(23)
    expect(clampPercent(0.4)).toBe(0.4)
    expect(clampPercent(undefined)).toBeUndefined()
    expect(clampPercent(150)).toBe(100)
    expect(clampPercent(-5)).toBe(0)
  })

  it('normalizes a pasted cookie and rejects an API key', () => {
    expect(normalizeCookie('Cookie: a=b; c=d')).toBe('a=b; c=d')
    expect(normalizeCookie('  "a=b"  ')).toBe('a=b')
    expect(() => normalizeCookie('sk-sp-example')).toThrow(/API key/)
    expect(() => normalizeCookie('')).toThrow(/empty/)
    expect(() => normalizeCookie('novalue')).toThrow(/name=value/)
  })

  it('redacts keys, bearer tokens and sec_token from any message', () => {
    expect(redactPlanMessage(new Error('key sk-sp-abcdef123456 failed'))).toContain('sk-REDACTED')
    expect(redactPlanMessage(new Error('Bearer abc.def.ghi'))).toContain('Bearer REDACTED')
    expect(redactPlanMessage(new Error('url?sec_token=SECRET&x=1'))).toContain('sec_token=REDACTED')
    expect(redactPlanMessage(new Error('x'.repeat(400))).length).toBeLessThanOrEqual(180)
  })
})
