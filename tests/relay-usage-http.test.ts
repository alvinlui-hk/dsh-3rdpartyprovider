import { describe, expect, it } from 'vitest'
import { fetchRelayUsage } from '../src/core/probe.js'

const root = 'https://relay.invalid'
const dummy = 'synthetic-test-key'
const read = (status: number, body: unknown) => fetchRelayUsage(root, dummy, async (url, init) => {
  expect(url).toBe(`${root}/v1/usage`)
  expect(init?.method).toBe('GET')
  expect(init?.redirect).toBe('manual')
  return new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
})

describe('relay usage HTTP contract', () => {
  it.each([
    [401, 'KEY_INVALID'], [403, 'USAGE_FORBIDDEN'], [404, 'USAGE_NOT_FOUND'],
    [429, 'USAGE_RATE_LIMIT'], [500, 'USAGE_SERVER_ERROR'], [503, 'USAGE_SERVER_ERROR'], [302, 'UPSTREAM'],
  ] as const)('classifies HTTP %i without disclosing upstream text', async (status, code) => {
    await expect(read(status, { code: 'UNKNOWN_SECRET', message: `Bearer ${dummy}` }))
      .rejects.toMatchObject({ code, detail: `usage HTTP ${status} (JSON)` })
  })

  it('distinguishes upstream policy denial from an HTML gateway page', async () => {
    await expect(read(403, { error: { code: 'permission_denied', message: dummy } }))
      .rejects.toMatchObject({ code: 'USAGE_FORBIDDEN', detail: 'usage HTTP 403 (JSON, PERMISSION_DENIED)' })
    await expect(read(403, `<!DOCTYPE html><p>${dummy}</p>`))
      .rejects.toMatchObject({ code: 'USAGE_FORBIDDEN', detail: 'usage HTTP 403 (HTML)' })
  })

  it.each(['', '<html>', '{oops', '{}', '[]', '{"data":{"balance":0}}', '{"success":false,"balance":0}'])
    ('rejects unsupported HTTP 200 bodies: %s', async (body) => {
      await expect(read(200, body)).rejects.toMatchObject({ code: 'USAGE_FORMAT' })
    })

  it('rejects JS numeric coercion traps without hiding real zero or negative balances', async () => {
    for (const balance of [false, true, '  ', 'Infinity', '0x10', '1e500', [], [1], {}, null]) {
      await expect(read(200, { balance })).rejects.toMatchObject({ code: 'USAGE_FORMAT' })
    }
    await expect(read(200, { balance: 0, remaining: 20, unit: 'USD', usage: { today: { requests: '0', total_tokens: 100 } } }))
      .resolves.toEqual({ balance: 0, unit: 'USD', todayRequests: 0, todayTokens: 100 })
    await expect(read(200, { remaining: ' -1.2 ', unit: dummy })).resolves.toMatchObject({ balance: -1.2, unit: null })
  })

  it('sanitizes errors before and after headers and distinguishes timeouts', async () => {
    for (const name of ['TimeoutError', 'TypeError']) {
      const fail = async (): Promise<never> => { throw Object.assign(new Error(dummy), { name }) }
      const expected = name === 'TimeoutError'
        ? { code: 'USAGE_TIMEOUT', detail: 'usage timeout' }
        : { code: 'NETWORK', detail: 'usage request failed' }
      await expect(fetchRelayUsage(root, dummy, fail)).rejects.toMatchObject(expected)
      await expect(fetchRelayUsage(root, dummy, async () => Object.assign(new Response(), { text: fail })))
        .rejects.toMatchObject(expected)
    }
  })
})
