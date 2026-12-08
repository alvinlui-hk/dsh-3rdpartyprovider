import { describe, expect, it } from 'vitest'
import {
  KNOWN_CODEX,
  KNOWN_RC_CODEX,
  buildClaudeEntry,
  buildRcCodexEntry,
  rcCodexRepairReasons,
} from '../src/core/families.js'

type Probe = Parameters<typeof buildClaudeEntry>[0]
type Profile = Parameters<typeof rcCodexRepairReasons>[0]

const efforts = (entry: { reasoningEfforts?: unknown }): Record<string, unknown> =>
  (entry.reasoningEfforts ?? {}) as Record<string, unknown>

const probe = (fields: Partial<Probe> & { id: string }): Probe =>
  ({ state: 'ok', verified: true, cap: 128_000, ...fields }) as Probe

describe('Claude "off" is offered only when the live probe proved it', () => {
  it('never invents off from the known table when the probe is unconfirmed', () => {
    // claude-opus-4-6 is listed with off:true, but an unconfirmed probe must not inherit it.
    const entry = buildClaudeEntry(probe({ id: 'claude-opus-4-6', verified: false }))
    expect(Object.hasOwn(efforts(entry), 'off')).toBe(false)
  })

  it('offers off when thinking.type=disabled answered 200', () => {
    const entry = buildClaudeEntry(probe({ id: 'claude-opus-4-6', off: true }))
    expect(Object.hasOwn(efforts(entry), 'off')).toBe(true)
  })

  it('omits off when the probe saw the adaptive-thinking 400', () => {
    const entry = buildClaudeEntry(probe({ id: 'claude-opus-5-5', off: false }))
    expect(Object.hasOwn(efforts(entry), 'off')).toBe(false)
  })

  it('records claude-sonnet-5 as having no working off switch', () => {
    const entry = buildClaudeEntry(probe({ id: 'claude-sonnet-5' }))
    expect(Object.hasOwn(efforts(entry), 'off')).toBe(false)
  })
})

describe('RC Codex "off" is offered only when `none` was echoed back', () => {
  it('does not inherit off:true from KNOWN_RC_CODEX when off is unprobed', () => {
    expect(KNOWN_RC_CODEX['gpt-5.6-sol']?.off).toBe(true)
    const entry = buildRcCodexEntry(probe({ id: 'gpt-5.6-sol', xhigh: true, max: true }))
    expect(Object.hasOwn(efforts(entry), 'off')).toBe(false)
  })

  it('offers off as `none` when the probe confirmed it', () => {
    const entry = buildRcCodexEntry(probe({ id: 'gpt-5.6-sol', xhigh: true, max: true, off: true }))
    expect(efforts(entry).off).toBe('none')
  })

  it('marks gpt-6-sol and the gpt-6.2 family as fake-off in the reference table', () => {
    for (const id of ['gpt-6-sol', 'gpt-6.2-sol', 'gpt-6.2-astra']) {
      expect(KNOWN_RC_CODEX[id]?.off, id).toBe(false)
      expect(KNOWN_CODEX[id], id).toBeDefined()
    }
  })

  it('flags a stale profile that still offers off on a fake-off model for repair', () => {
    // Simulate a legacy profile written before 2026-12-08, when gpt-6-sol still honoured `none`.
    // v2.0.1: connect no longer writes `off` for fake-off models, so build the legacy entry by hand.
    const built = buildRcCodexEntry(probe({ id: 'gpt-6-sol', xhigh: true, max: true, off: true }))
    const stale = {
      ...built,
      reasoningEfforts: { off: 'none', ...(built.reasoningEfforts as Record<string, string | null>) },
    }
    const healthy = buildRcCodexEntry(probe({ id: 'gpt-5.6-sol', xhigh: true, max: true, off: true }))
    const profile = { api: 'openai-responses', models: [stale] } as unknown as Profile
    const clean = { api: 'openai-responses', models: [healthy] } as unknown as Profile
    expect(rcCodexRepairReasons(profile)).toContain('off-fake')
    expect(rcCodexRepairReasons(clean)).not.toContain('off-fake')
  })
})
