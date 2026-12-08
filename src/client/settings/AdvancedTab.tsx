/**
 * "Connection & Advanced" tab: visual editor for hot-reloadable `.volatile()`
 * plugin settings (`roots`, `usagePillEnabled`, `usagePollMinutes`, `probeTimeoutMs`, `probeBudgetMs`).
 */
import React from 'react'
import { Card, Field, Section, SwitchRow, TextInput } from 'dsh-provider-ui'
import { GROUP_META, RELAY_GROUP_IDS } from '../../shared/rpc-contract.js'
import type { RelayGroupId } from '../../shared/rpc-contract.js'
import type { TranslateFn } from '../i18n.js'

export interface AdvancedSettingsDraft {
  roots: Record<RelayGroupId, string>
  usagePillEnabled: boolean
  usagePollMinutes: string
  probeTimeoutMs: string
  probeBudgetMs: string
}

export function extractAdvancedSettings(value: Record<string, unknown> | undefined): AdvancedSettingsDraft {
  const rawRoots =
    value?.roots !== null && typeof value?.roots === 'object' && !Array.isArray(value.roots)
      ? (value.roots as Record<string, unknown>)
      : {}
  const legacyBase = typeof value?.baseURL === 'string' ? value.baseURL.trim() : ''

  const pollRaw =
    typeof value?.usagePollMinutes === 'number' && Number.isFinite(value.usagePollMinutes)
      ? String(Math.trunc(value.usagePollMinutes))
      : '5'
  const timeoutRaw =
    typeof value?.probeTimeoutMs === 'number' && Number.isFinite(value.probeTimeoutMs)
      ? String(Math.trunc(value.probeTimeoutMs))
      : '25000'
  const budgetRaw =
    typeof value?.probeBudgetMs === 'number' && Number.isFinite(value.probeBudgetMs)
      ? String(Math.trunc(value.probeBudgetMs))
      : '150000'

  return {
    roots: {
      claude: typeof rawRoots.claude === 'string' ? rawRoots.claude : legacyBase,
      codex: typeof rawRoots.codex === 'string' ? rawRoots.codex : legacyBase,
      'rc-claude': typeof rawRoots['rc-claude'] === 'string' ? rawRoots['rc-claude'] : '',
      'rc-codex': typeof rawRoots['rc-codex'] === 'string' ? rawRoots['rc-codex'] : '',
    },
    usagePillEnabled: value?.usagePillEnabled !== false,
    usagePollMinutes: pollRaw,
    probeTimeoutMs: timeoutRaw,
    probeBudgetMs: budgetRaw,
  }
}

export function sameAdvancedSettings(a: AdvancedSettingsDraft, b: AdvancedSettingsDraft): boolean {
  for (const id of RELAY_GROUP_IDS) {
    if (a.roots[id].trim() !== b.roots[id].trim()) return false
  }
  return (
    a.usagePillEnabled === b.usagePillEnabled
    && a.usagePollMinutes.trim() === b.usagePollMinutes.trim()
    && a.probeTimeoutMs.trim() === b.probeTimeoutMs.trim()
    && a.probeBudgetMs.trim() === b.probeBudgetMs.trim()
  )
}

export function parseBoundedInt(raw: string, min: number, max: number): number | undefined {
  const trimmed = raw.trim()
  if (!/^\d+$/.test(trimmed)) return undefined
  const num = Number.parseInt(trimmed, 10)
  if (!Number.isSafeInteger(num) || num < min || num > max) return undefined
  return num
}

export function isValidOptionalHttpUrl(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return true
  try {
    const parsed = new URL(trimmed)
    return parsed.protocol === 'http:' || parsed.protocol === 'https:'
  } catch {
    return false
  }
}

export function validateAdvancedDraft(draft: AdvancedSettingsDraft): boolean {
  for (const id of RELAY_GROUP_IDS) {
    if (!isValidOptionalHttpUrl(draft.roots[id])) return false
  }
  if (parseBoundedInt(draft.usagePollMinutes, 0, 60) === undefined) return false
  if (parseBoundedInt(draft.probeTimeoutMs, 5_000, 120_000) === undefined) return false
  if (parseBoundedInt(draft.probeBudgetMs, 15_000, 600_000) === undefined) return false
  return true
}

export function AdvancedTab({
  draft,
  disabled,
  onChange,
  t,
}: {
  draft: AdvancedSettingsDraft
  disabled: boolean
  onChange: (next: AdvancedSettingsDraft) => void
  t: TranslateFn
}) {
  const pollValid = parseBoundedInt(draft.usagePollMinutes, 0, 60) !== undefined
  const timeoutValid = parseBoundedInt(draft.probeTimeoutMs, 5_000, 120_000) !== undefined
  const budgetValid = parseBoundedInt(draft.probeBudgetMs, 15_000, 600_000) !== undefined

  return (
    <div style={{ display: 'grid', gap: '14px' }}>
      <span className="dpui-muted">{t('advanced.hint')}</span>

      <Card>
        <Section title={t('advanced.rootsTitle')} description={t('advanced.rootsDesc')}>
          <div
            style={{
              display: 'grid',
              gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
              gap: '10px',
            }}
          >
            {RELAY_GROUP_IDS.map((id) => {
              const urlValid = isValidOptionalHttpUrl(draft.roots[id])
              return (
                <Field
                  key={id}
                  label={t(`group.title.${id}`)}
                  htmlFor={`starapi-root-${id}`}
                  error={!urlValid ? t('advanced.rootInvalid') : undefined}
                >
                  <TextInput
                    id={`starapi-root-${id}`}
                    type="url"
                    disabled={disabled}
                    aria-invalid={!urlValid}
                    placeholder={GROUP_META[id].defaultRoot}
                    value={draft.roots[id]}
                    onChange={(e) =>
                      onChange({
                        ...draft,
                        roots: { ...draft.roots, [id]: e.target.value },
                      })
                    }
                  />
                </Field>
              )
            })}
          </div>
        </Section>
      </Card>

      <Card>
        <Section title={t('advanced.pillTitle')}>
          <div style={{ display: 'grid', gap: '12px' }}>
            <SwitchRow
              label={t('advanced.pillEnabled.label')}
              description={t('advanced.pillEnabled.desc')}
              checked={draft.usagePillEnabled}
              disabled={disabled}
              onChange={(checked) => onChange({ ...draft, usagePillEnabled: checked })}
            />

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(200px, 1fr))',
                gap: '10px',
              }}
            >
              <Field
                label={t('advanced.pollMinutes.label')}
                description={t('advanced.pollMinutes.desc')}
                htmlFor="starapi-poll-minutes"
                error={!pollValid ? t('advanced.invalidRange') : undefined}
              >
                <TextInput
                  id="starapi-poll-minutes"
                  type="number"
                  min={0}
                  max={60}
                  step={1}
                  disabled={disabled}
                  aria-invalid={!pollValid}
                  value={draft.usagePollMinutes}
                  onChange={(e) => onChange({ ...draft, usagePollMinutes: e.target.value })}
                />
              </Field>

              <Field
                label={t('advanced.probeTimeoutMs.label')}
                description={t('advanced.probeTimeoutMs.desc')}
                htmlFor="starapi-probe-timeout"
                error={!timeoutValid ? t('advanced.invalidRange') : undefined}
              >
                <TextInput
                  id="starapi-probe-timeout"
                  type="number"
                  min={5_000}
                  max={120_000}
                  step={1_000}
                  disabled={disabled}
                  aria-invalid={!timeoutValid}
                  value={draft.probeTimeoutMs}
                  onChange={(e) => onChange({ ...draft, probeTimeoutMs: e.target.value })}
                />
              </Field>

              <Field
                label={t('advanced.probeBudgetMs.label')}
                description={t('advanced.probeBudgetMs.desc')}
                htmlFor="starapi-probe-budget"
                error={!budgetValid ? t('advanced.invalidRange') : undefined}
              >
                <TextInput
                  id="starapi-probe-budget"
                  type="number"
                  min={15_000}
                  max={600_000}
                  step={5_000}
                  disabled={disabled}
                  aria-invalid={!budgetValid}
                  value={draft.probeBudgetMs}
                  onChange={(e) => onChange({ ...draft, probeBudgetMs: e.target.value })}
                />
              </Field>
            </div>
          </div>
        </Section>
      </Card>
    </div>
  )
}
