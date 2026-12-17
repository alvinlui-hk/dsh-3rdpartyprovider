/**
 * "Connection & Advanced" tab: visual editor for hot-reloadable `.volatile()`
 * plugin settings (`roots`, `usagePillEnabled`, `usagePollMinutes`, `probeTimeoutMs`,
 * `probeBudgetMs`, and `antigravity.*`) plus Antigravity CLI session disk maintenance.
 */
import React from 'react'
import {
  Button,
  Card,
  ConfirmButton,
  Field,
  Notice,
  Row,
  SettingsGroup,
  SettingsRow,
  Switch,
  TextInput,
} from 'dsh-provider-ui'
import { GROUP_META, RELAY_GROUP_IDS } from '../../shared/rpc-contract.js'
import type {
  RelayGroupId,
  StorageMaintenanceAction,
  StorageStatsResult,
} from '../../shared/rpc-contract.js'
import type { TranslateFn } from '../i18n.js'
import type { StarapiClientApi } from '../remote.js'

/** Muted helper text (the v1.x kit exposes `--dpui-*` tokens, not the legacy `.dpui-muted` class). */
const MUTED_STYLE: React.CSSProperties = { color: 'var(--dpui-muted)' }

export interface AntigravityAdvancedDraft {
  proxyUrl: string
  agyCliPath: string
  resumeSessions: boolean
  idleRecycleMs: string
  cancelGraceMs: string
}

export interface AdvancedSettingsDraft {
  roots: Record<RelayGroupId, string>
  usagePillEnabled: boolean
  usagePollMinutes: string
  probeTimeoutMs: string
  probeBudgetMs: string
  antigravity: AntigravityAdvancedDraft
}

export function extractAdvancedSettings(value: Record<string, unknown> | undefined): AdvancedSettingsDraft {
  const rawRoots =
    value?.roots !== null && typeof value?.roots === 'object' && !Array.isArray(value.roots)
      ? (value.roots as Record<string, unknown>)
      : {}
  const rawAgy =
    value?.antigravity !== null && typeof value?.antigravity === 'object' && !Array.isArray(value.antigravity)
      ? (value.antigravity as Record<string, unknown>)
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

  const idleRaw =
    typeof rawAgy.idleRecycleMs === 'number' && Number.isFinite(rawAgy.idleRecycleMs)
      ? String(Math.trunc(rawAgy.idleRecycleMs))
      : '900000'
  const graceRaw =
    typeof rawAgy.cancelGraceMs === 'number' && Number.isFinite(rawAgy.cancelGraceMs)
      ? String(Math.trunc(rawAgy.cancelGraceMs))
      : '30000'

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
    antigravity: {
      proxyUrl: typeof rawAgy.proxyUrl === 'string' ? rawAgy.proxyUrl : '',
      agyCliPath: typeof rawAgy.agyCliPath === 'string' ? rawAgy.agyCliPath : '',
      resumeSessions: rawAgy.resumeSessions !== false,
      idleRecycleMs: idleRaw,
      cancelGraceMs: graceRaw,
    },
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
    && a.antigravity.proxyUrl.trim() === b.antigravity.proxyUrl.trim()
    && a.antigravity.agyCliPath.trim() === b.antigravity.agyCliPath.trim()
    && a.antigravity.resumeSessions === b.antigravity.resumeSessions
    && a.antigravity.idleRecycleMs.trim() === b.antigravity.idleRecycleMs.trim()
    && a.antigravity.cancelGraceMs.trim() === b.antigravity.cancelGraceMs.trim()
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

export function isValidOptionalProxyUrl(raw: string): boolean {
  const trimmed = raw.trim()
  if (!trimmed) return true
  try {
    const parsed = new URL(trimmed)
    return (
      parsed.protocol === 'http:'
      || parsed.protocol === 'https:'
      || parsed.protocol === 'socks5:'
      || parsed.protocol === 'socks5h:'
    )
  } catch {
    return false
  }
}

export function validateAdvancedDraft(draft: AdvancedSettingsDraft): boolean {
  for (const id of RELAY_GROUP_IDS) {
    if (!isValidOptionalHttpUrl(draft.roots[id])) return false
  }
  if (!isValidOptionalProxyUrl(draft.antigravity.proxyUrl)) return false
  if (parseBoundedInt(draft.usagePollMinutes, 0, 60) === undefined) return false
  if (parseBoundedInt(draft.probeTimeoutMs, 5_000, 120_000) === undefined) return false
  if (parseBoundedInt(draft.probeBudgetMs, 15_000, 600_000) === undefined) return false
  if (parseBoundedInt(draft.antigravity.idleRecycleMs, 0, 3_600_000) === undefined) return false
  if (parseBoundedInt(draft.antigravity.cancelGraceMs, 0, 60_000) === undefined) return false
  return true
}

export function AdvancedTab({
  draft,
  disabled,
  onChange,
  api,
  active = true,
  t,
}: {
  draft: AdvancedSettingsDraft
  disabled: boolean
  onChange: (next: AdvancedSettingsDraft) => void
  api?: StarapiClientApi
  active?: boolean
  t: TranslateFn
}) {
  const pollValid = parseBoundedInt(draft.usagePollMinutes, 0, 60) !== undefined
  const timeoutValid = parseBoundedInt(draft.probeTimeoutMs, 5_000, 120_000) !== undefined
  const budgetValid = parseBoundedInt(draft.probeBudgetMs, 15_000, 600_000) !== undefined
  const proxyValid = isValidOptionalProxyUrl(draft.antigravity.proxyUrl)
  const idleValid = parseBoundedInt(draft.antigravity.idleRecycleMs, 0, 3_600_000) !== undefined
  const graceValid = parseBoundedInt(draft.antigravity.cancelGraceMs, 0, 60_000) !== undefined

  const [storage, setStorage] = React.useState<StorageStatsResult | null>(null)
  const [storageBusy, setStorageBusy] = React.useState<'idle' | 'loading' | StorageMaintenanceAction>('idle')
  const aliveRef = React.useRef(true)
  const storageReqRef = React.useRef(0)
  const storageStaleRef = React.useRef(true)
  const activeRef = React.useRef(active)
  activeRef.current = active

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const loadStorage = React.useCallback(async () => {
    if (!api?.agyGetStorageStats) return
    const reqId = ++storageReqRef.current
    setStorageBusy('loading')
    try {
      const res = await api.agyGetStorageStats()
      if (aliveRef.current && reqId === storageReqRef.current) setStorage(res)
    } catch (error) {
      if (aliveRef.current && reqId === storageReqRef.current) {
        setStorage({
          status: 'error',
          count: 0,
          totalSize: '0 B',
          message: error instanceof Error ? error.message : String(error),
        })
      }
    } finally {
      if (aliveRef.current && reqId === storageReqRef.current) setStorageBusy('idle')
    }
  }, [api])

  const runMaintenance = React.useCallback(
    async (action: StorageMaintenanceAction) => {
      if (!api?.agyMaintainStorage) return
      const reqId = ++storageReqRef.current
      setStorageBusy(action)
      try {
        const res = await api.agyMaintainStorage(action)
        if (aliveRef.current && reqId === storageReqRef.current) setStorage(res)
      } catch (error) {
        if (aliveRef.current && reqId === storageReqRef.current) {
          setStorage({
            status: 'error',
            count: 0,
            totalSize: '0 B',
            message: error instanceof Error ? error.message : String(error),
          })
        }
      } finally {
        if (aliveRef.current && reqId === storageReqRef.current) setStorageBusy('idle')
      }
    },
    [api],
  )

  React.useEffect(() => {
    if (!api?.agyGetStorageStats || !active) return undefined
    if (storageStaleRef.current) {
      storageStaleRef.current = false
      void loadStorage()
    }
    return undefined
  }, [api, active, loadStorage])

  React.useEffect(() => {
    if (!api?.agyGetStorageStats) return undefined
    const off = api.agySubscribeAccountChanged?.(() => {
      if (activeRef.current) {
        storageStaleRef.current = false
        void loadStorage()
      } else {
        storageStaleRef.current = true
      }
    })
    return () => {
      off?.()
    }
  }, [api, loadStorage])

  const updateAgy = (patch: Partial<AntigravityAdvancedDraft>) => {
    onChange({
      ...draft,
      antigravity: { ...draft.antigravity, ...patch },
    })
  }

  return (
    <div style={{ display: 'grid', gap: '14px' }}>
      <span style={MUTED_STYLE}>{t('advanced.hint')}</span>

      <Card>
        <SettingsGroup title={t('advanced.rootsTitle')}>
          <span style={MUTED_STYLE}>{t('advanced.rootsDesc')}</span>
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
        </SettingsGroup>
      </Card>

      <Card>
        <SettingsGroup title={t('advanced.pillTitle')}>
          <div style={{ display: 'grid', gap: '12px' }}>
            <SettingsRow
              title={t('advanced.pillEnabled.label')}
              description={t('advanced.pillEnabled.desc')}
              control={
                <Switch
                  checked={draft.usagePillEnabled}
                  disabled={disabled}
                  aria-label={t('advanced.pillEnabled.label')}
                  onChange={(checked) => onChange({ ...draft, usagePillEnabled: checked })}
                />
              }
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
        </SettingsGroup>
      </Card>

      <Card>
        <SettingsGroup title={t('agy.advanced.sectionTitle')}>
          <span style={MUTED_STYLE}>{t('agy.advanced.sectionDesc')}</span>
          <div style={{ display: 'grid', gap: '12px' }}>
            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))',
                gap: '10px',
              }}
            >
              <Field
                label={t('agy.advanced.proxyUrl.label')}
                description={t('agy.advanced.proxyUrl.desc')}
                htmlFor="starapi-agy-proxy"
                error={!proxyValid ? t('advanced.rootInvalid') : undefined}
              >
                <TextInput
                  id="starapi-agy-proxy"
                  type="text"
                  disabled={disabled}
                  aria-invalid={!proxyValid}
                  placeholder={t('agy.advanced.proxyUrl.placeholder')}
                  value={draft.antigravity.proxyUrl}
                  onChange={(e) => updateAgy({ proxyUrl: e.target.value })}
                />
              </Field>

              <Field
                label={t('agy.advanced.agyCliPath.label')}
                htmlFor="starapi-agy-cli-path"
              >
                <TextInput
                  id="starapi-agy-cli-path"
                  type="text"
                  disabled={disabled}
                  placeholder={t('agy.advanced.agyCliPath.placeholder')}
                  value={draft.antigravity.agyCliPath}
                  onChange={(e) => updateAgy({ agyCliPath: e.target.value })}
                />
              </Field>
            </div>

            <SettingsRow
              title={t('agy.advanced.resumeSessions.label')}
              description={t('agy.advanced.resumeSessions.desc')}
              control={
                <Switch
                  checked={draft.antigravity.resumeSessions}
                  disabled={disabled}
                  aria-label={t('agy.advanced.resumeSessions.label')}
                  onChange={(checked) => updateAgy({ resumeSessions: checked })}
                />
              }
            />

            <div
              style={{
                display: 'grid',
                gridTemplateColumns: 'repeat(auto-fit, minmax(220px, 1fr))',
                gap: '10px',
              }}
            >
              <Field
                label={t('agy.advanced.idleRecycleMs.label')}
                description={t('agy.advanced.idleRecycleMs.desc')}
                htmlFor="starapi-agy-idle-recycle"
                error={!idleValid ? t('advanced.invalidRange') : undefined}
              >
                <TextInput
                  id="starapi-agy-idle-recycle"
                  type="number"
                  min={0}
                  max={3_600_000}
                  step={60_000}
                  disabled={disabled}
                  aria-invalid={!idleValid}
                  value={draft.antigravity.idleRecycleMs}
                  onChange={(e) => updateAgy({ idleRecycleMs: e.target.value })}
                />
              </Field>

              <Field
                label={t('agy.advanced.cancelGraceMs.label')}
                description={t('agy.advanced.cancelGraceMs.desc')}
                htmlFor="starapi-agy-cancel-grace"
                error={!graceValid ? t('advanced.invalidRange') : undefined}
              >
                <TextInput
                  id="starapi-agy-cancel-grace"
                  type="number"
                  min={0}
                  max={60_000}
                  step={1_000}
                  disabled={disabled}
                  aria-invalid={!graceValid}
                  value={draft.antigravity.cancelGraceMs}
                  onChange={(e) => updateAgy({ cancelGraceMs: e.target.value })}
                />
              </Field>
            </div>
          </div>
        </SettingsGroup>
      </Card>

      {api?.agyGetStorageStats ? (
        <Card aria-label={t('agy.advanced.storage.title')}>
          <div style={{ display: 'grid', gap: '8px' }}>
            <strong>{t('agy.advanced.storage.title')}</strong>
            <span style={MUTED_STYLE}>{t('agy.advanced.storage.desc')}</span>
            {storageBusy === 'loading' && !storage ? (
              <span style={MUTED_STYLE}>{t('agy.advanced.storage.loading')}</span>
            ) : storage?.status === 'error' ? (
              <Notice kind="error">{storage.message || t('agy.quota.readFailed')}</Notice>
            ) : storage ? (
              <div style={{ display: 'grid', gap: '4px' }}>
                <div>
                  {storage.backupsSize
                    ? t('agy.advanced.storage.summaryWithBackups', {
                        count: storage.count,
                        size: storage.totalSize,
                        backups: storage.backupsSize,
                      })
                    : t('agy.advanced.storage.summary', {
                        count: storage.count,
                        size: storage.totalSize,
                      })}
                </div>
                {storage.message ? <Notice kind="ok">{storage.message}</Notice> : null}
              </div>
            ) : null}
            <Row>
              <Button size="sm" disabled={storageBusy !== 'idle'} onClick={() => { void loadStorage() }}>
                {t('agy.advanced.storage.refresh')}
              </Button>
              <Button
                size="sm"
                disabled={storageBusy !== 'idle'}
                onClick={() => { void runMaintenance('compact') }}
              >
                {storageBusy === 'compact'
                  ? t('agy.advanced.storage.compacting')
                  : t('agy.advanced.storage.compact')}
              </Button>
              <ConfirmButton
                label={
                  storageBusy === 'clean-old'
                    ? t('agy.advanced.storage.cleaning')
                    : t('agy.advanced.storage.cleanOld')
                }
                confirmLabel={t('agy.advanced.storage.confirmCleanOld')}
                disabled={storageBusy !== 'idle'}
                onConfirm={() => { void runMaintenance('clean-old') }}
              />
            </Row>
          </div>
        </Card>
      ) : null}
    </div>
  )
}
