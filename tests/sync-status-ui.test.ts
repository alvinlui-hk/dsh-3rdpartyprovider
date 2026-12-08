/**
 * v2.0.1: `syncStatusText()` maps each per-group `lastSync` outcome to the Models tab status line.
 * `problem` marks outcomes the user must act on (rendered in the warning colour).
 */
import { describe, expect, it } from 'vitest'
import { syncStatusText } from '../src/client/settings/ModelsTab.js'
import type { GroupSyncRecord, SyncOutcome } from '../src/shared/rpc-contract.js'

type TranslateArg = Parameters<typeof syncStatusText>[0]

/** Echo translator: `key` or `key|param1|param2` so assertions can see which key and params were used. */
const t = ((key: string, params?: Record<string, unknown>) =>
  params ? `${key}|${Object.values(params).map(String).join('|')}` : key) as unknown as TranslateArg

const record = (outcome: SyncOutcome, extra: Partial<GroupSyncRecord> = {}): GroupSyncRecord => ({
  at: 1,
  trigger: 'rpc',
  outcome,
  ...extra,
})

describe('syncStatusText', () => {
  it('shows pending without a problem before the first sync', () => {
    expect(syncStatusText(t, null)).toEqual({ text: 'models.sync.pending', problem: false })
    expect(syncStatusText(t, undefined)).toEqual({ text: 'models.sync.pending', problem: false })
  })

  it('treats written, unchanged and removed as healthy', () => {
    expect(syncStatusText(t, record('written'))).toEqual({ text: 'models.sync.written', problem: false })
    expect(syncStatusText(t, record('unchanged'))).toEqual({ text: 'models.sync.unchanged', problem: false })
    expect(syncStatusText(t, record('removed'))).toEqual({ text: 'models.sync.removed', problem: false })
  })

  it('flags a failure and carries the recorded error text', () => {
    const out = syncStatusText(t, record('failed', { error: 'route was not applied' }))
    expect(out.problem).toBe(true)
    expect(out.text).toBe('models.sync.failed|route was not applied')
  })

  it('flags a failure even when no error text was recorded', () => {
    const out = syncStatusText(t, record('failed'))
    expect(out.problem).toBe(true)
    expect(out.text.startsWith('models.sync.failed')).toBe(true)
  })

  it('translates each repair reason and joins them with the repair separator', () => {
    const out = syncStatusText(t, record('skipped:repair', { detail: 'protocol, context' }))
    expect(out.problem).toBe(true)
    expect(out.text).toBe('models.sync.skippedRepair|reason.protocolrepair.sepreason.context')
  })

  it('flags skipped:running and skipped:no-editor', () => {
    expect(syncStatusText(t, record('skipped:running'))).toEqual({ text: 'models.sync.skippedRunning', problem: true })
    expect(syncStatusText(t, record('skipped:no-editor'))).toEqual({
      text: 'models.sync.skippedNoEditor',
      problem: true,
    })
  })
})
