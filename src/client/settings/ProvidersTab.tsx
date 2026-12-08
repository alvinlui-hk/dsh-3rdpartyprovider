/**
 * "Providers & Keys" tab: 4 relay group cards built on `dsh-provider-ui`.
 */
import React from 'react'
import {
  Button,
  Card,
  ConfirmButton,
  Field,
  Notice,
  Row,
  SecretInput,
  StatusDot,
  Tag,
} from 'dsh-provider-ui'
import type { Tone } from 'dsh-provider-ui'
import { GROUP_IDS, GROUP_META } from '../../shared/rpc-contract.js'
import type {
  GatewayId,
  GroupId,
  GroupStateView,
  UsageSnapshot,
} from '../../shared/rpc-contract.js'
import { createStaticTranslator, formatBalance, formatErrorText } from '../i18n.js'
import type { TranslateFn } from '../i18n.js'
import type { StarapiClientApi } from '../remote.js'

const DEFAULT_T = createStaticTranslator('zh')

function GatewayUsageBar({
  api,
  gateway,
  group,
  relayLabel,
  enabled,
  active,
  t,
}: {
  api: StarapiClientApi
  gateway: GatewayId
  group: GroupId
  relayLabel: string
  enabled: boolean
  active: boolean
  t: TranslateFn
}) {
  const [snap, setSnap] = React.useState<UsageSnapshot | null>(() => api.getCachedGatewayUsage(gateway))
  const [refreshing, setRefreshing] = React.useState(false)
  const aliveRef = React.useRef(true)

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const load = React.useCallback(
    async (force: boolean) => {
      if (force) setRefreshing(true)
      try {
        const next = await api.readGatewayUsage(gateway, { group, force })
        if (aliveRef.current) setSnap(next)
      } catch {
        /* ignore background usage blip */
      } finally {
        if (aliveRef.current && force) setRefreshing(false)
      }
    },
    [api, gateway, group],
  )

  React.useEffect(() => {
    const cached = api.getCachedGatewayUsage(gateway)
    setSnap(cached)
    const unsub = api.subscribeGatewayUsage(gateway, (next) => {
      if (aliveRef.current) setSnap(next)
    })
    if (enabled && active && !cached) {
      void load(false)
    }
    return unsub
  }, [api, gateway, enabled, active, load])

  if (!enabled) return null

  const hasBalance = snap?.status === 'ok' && snap.balance !== null
  const balanceText = hasBalance ? formatBalance(snap.balance, snap.unit) : null

  return (
    <div
      style={{
        display: 'flex',
        alignItems: 'center',
        justifyContent: 'space-between',
        gap: '8px',
        flexWrap: 'wrap',
        paddingTop: '8px',
        borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.16))',
      }}
    >
      <span className="dpui-muted">
        {balanceText
          ? t('usage.inlineSummary', {
              balance: balanceText,
              requests: snap?.todayRequests ?? 0,
            })
          : snap?.status === 'error'
            ? `${relayLabel}: ${t('usage.failed')}`
            : t('usage.loading')}
        {hasBalance ? ` · ${t('usage.sharedWallet', { relay: relayLabel })}` : ''}
      </span>
      <Button size="sm" disabled={refreshing} onClick={() => { void load(true) }}>
        {refreshing ? t('usage.refreshing') : t('usage.refresh')}
      </Button>
    </div>
  )
}

function GroupProviderCard({
  groupId,
  state,
  api,
  active,
  onStateUpdated,
  t,
}: {
  groupId: GroupId
  state: GroupStateView | undefined
  api: StarapiClientApi
  active: boolean
  onStateUpdated: (next: GroupStateView) => void
  t: TranslateFn
}) {
  const meta = GROUP_META[groupId]
  const [keyInput, setKeyInput] = React.useState('')
  const [editingKey, setEditingKey] = React.useState(false)
  const [forgetKey, setForgetKey] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [localError, setLocalError] = React.useState<string | null>(null)
  const connectLockRef = React.useRef(false)
  const aliveRef = React.useRef(true)

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const running = state?.job.running === true
  const configured = state?.configured === true
  const keySet = state?.keySet === true
  const needsRepair = configured && state?.needsRepair === true
  const allHidden = configured && state?.allHidden === true
  const notLoaded = configured && !needsRepair && !allHidden && state?.routeReady === false
  const showKeyForm = !running && (!keySet || editingKey)

  const totalModels = state?.models.length ?? 0
  const visibleModels = state?.models.filter((m) => !m.hidden).length ?? 0

  let badgeLabel = t('badge.checking')
  let badgeTone: Tone = 'idle'
  if (state) {
    if (running) {
      badgeLabel = t('badge.working')
      badgeTone = 'warn'
    } else if (needsRepair) {
      badgeLabel = t('badge.repair')
      badgeTone = 'warn'
    } else if (allHidden) {
      badgeLabel = t('badge.allHidden')
      badgeTone = 'warn'
    } else if (notLoaded) {
      badgeLabel = t('badge.notLoaded')
      badgeTone = 'warn'
    } else if (configured) {
      badgeLabel = t('badge.ready')
      badgeTone = 'ok'
    } else {
      badgeLabel = t('badge.idle')
      badgeTone = 'idle'
    }
  }

  const handleConnect = async (withTypedKey: boolean) => {
    if (connectLockRef.current || busy || running) return
    connectLockRef.current = true
    setBusy(true)
    setLocalError(null)
    try {
      const next = await api.startConnect(groupId, withTypedKey ? keyInput : undefined)
      if (!aliveRef.current) return
      onStateUpdated(next)
      setKeyInput('')
      setEditingKey(false)
    } catch (err) {
      if (aliveRef.current) {
        setLocalError(formatErrorText(t, err, meta.relayLabel))
      }
    } finally {
      connectLockRef.current = false
      if (aliveRef.current) setBusy(false)
    }
  }

  const handleRemove = async () => {
    if (busy || running) return
    setBusy(true)
    setLocalError(null)
    try {
      const next = await api.removeGroup(groupId, forgetKey)
      if (!aliveRef.current) return
      onStateUpdated(next)
      setForgetKey(false)
    } catch (err) {
      if (aliveRef.current) {
        setLocalError(formatErrorText(t, err, meta.relayLabel))
      }
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  const jobFailedMessage =
    !running && state?.job.phase === 'failed' && state.job.error
      ? formatErrorText(
          t,
          { code: state.job.error, detail: state.job.detail ?? '' },
          meta.relayLabel,
        )
      : null

  const activeError = localError ?? jobFailedMessage

  const phaseText = running
    ? state?.job.phase === 'key'
      ? t('phase.key')
      : state?.job.phase === 'models'
        ? t('phase.models', { done: state.job.done, total: state.job.total })
        : state?.job.phase === 'saving'
          ? t('phase.saving')
          : t('phase.starting')
    : null

  const report = state?.report
  const unverifiedList = (report?.models ?? []).filter((m) => !m.verified)
  const firstUnverifiedReason = unverifiedList.find((m) => m.reason)?.reason ?? '—'

  return (
    <Card as="article" active={configured && !needsRepair}>
      <div style={{ display: 'grid', gap: '10px' }}>
        <Row between>
          <Row>
            <StatusDot tone={badgeTone} />
            <strong>{t(`group.title.${groupId}`)}</strong>
            <Tag tone="brand">{meta.relayLabel}</Tag>
            <Tag tone={badgeTone}>{badgeLabel}</Tag>
            {configured && totalModels > 0 ? (
              <Tag>{t('badge.modelsCount', { visible: visibleModels, total: totalModels })}</Tag>
            ) : null}
          </Row>
          <span className="dpui-muted" style={{ fontSize: '11px' }}>
            {state?.baseURL ?? meta.defaultRoot}
          </span>
        </Row>

        <p className="dpui-muted" style={{ margin: 0 }}>
          {t(`group.intro.${groupId}`)}
          {!configured && keySet && !editingKey ? ` ${t('group.storedKeyHint')}` : ''}
        </p>

        {phaseText ? <Notice kind="busy">{phaseText}</Notice> : null}

        {needsRepair && state ? (
          <Notice kind="warn">
            {t('repair.intro')}
            {state.repairReasons.map((r) => t(`reason.${r}`)).join(t('repair.sep'))}
            {t('repair.suffix')}
          </Notice>
        ) : null}

        {allHidden ? <Notice kind="info">{t('group.allHiddenHint')}</Notice> : null}
        {notLoaded ? <Notice kind="warn">{t('group.notLoadedHint')}</Notice> : null}
        {activeError ? <Notice kind="error">{activeError}</Notice> : null}

        {!running && report ? (
          <div style={{ display: 'grid', gap: '6px' }}>
            {report.upstreamDown ? (
              <Notice kind="warn">{t('note.upstreamDown', { reason: firstUnverifiedReason })}</Notice>
            ) : unverifiedList.length > 0 ? (
              <Notice kind="warn">
                {t('note.unverified', { count: unverifiedList.length, reason: firstUnverifiedReason })}
              </Notice>
            ) : null}
            {report.dropped.length > 0 ? (
              <span className="dpui-muted">{t('note.dropped', { models: report.dropped.join(', ') })}</span>
            ) : null}
            {report.skipped.length > 0 ? (
              <span className="dpui-muted">{t('note.skipped', { models: report.skipped.join(', ') })}</span>
            ) : null}
          </div>
        ) : null}

        {showKeyForm ? (
          <Field label={t('action.keyLabel')} htmlFor={`starapi-key-${groupId}`}>
            <SecretInput
              id={`starapi-key-${groupId}`}
              placeholder={t('action.keyPlaceholder')}
              showLabel={t('action.showKey')}
              hideLabel={t('action.hideKey')}
              value={keyInput}
              disabled={busy}
              onChange={(e) => setKeyInput(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && keyInput.trim().length > 0) {
                  void handleConnect(true)
                }
              }}
            />
          </Field>
        ) : null}

        {!running ? (
          <Row between>
            <Row>
              {showKeyForm ? (
                <Button
                  variant="primary"
                  disabled={busy || keyInput.trim().length === 0}
                  onClick={() => { void handleConnect(true) }}
                >
                  {t('action.connect')}
                </Button>
              ) : !configured ? (
                <Button
                  variant="primary"
                  disabled={busy}
                  onClick={() => { void handleConnect(false) }}
                >
                  {t('action.connectStored')}
                </Button>
              ) : needsRepair ? (
                <Button
                  variant="primary"
                  disabled={busy}
                  onClick={() => { void handleConnect(false) }}
                >
                  {t('action.repair')}
                </Button>
              ) : (
                <Button
                  disabled={busy}
                  onClick={() => { void handleConnect(false) }}
                >
                  {t('action.redetect')}
                </Button>
              )}

              {keySet && !editingKey ? (
                <Button disabled={busy} onClick={() => setEditingKey(true)}>
                  {t('action.changeKey')}
                </Button>
              ) : null}

              {editingKey ? (
                <Button
                  disabled={busy}
                  onClick={() => {
                    setEditingKey(false)
                    setKeyInput('')
                  }}
                >
                  {t('action.cancel')}
                </Button>
              ) : null}
            </Row>

            {configured && !editingKey ? (
              <Row>
                <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', cursor: 'pointer' }}>
                  <input
                    type="checkbox"
                    checked={forgetKey}
                    disabled={busy}
                    onChange={(e) => setForgetKey(e.target.checked)}
                  />
                  <span>{t('action.forgetKey')}</span>
                </label>
                <ConfirmButton
                  label={t('action.remove')}
                  confirmLabel={t('action.removeConfirm')}
                  disabled={busy}
                  onConfirm={() => { void handleRemove() }}
                />
              </Row>
            ) : null}
          </Row>
        ) : null}

        <GatewayUsageBar
          api={api}
          gateway={meta.gateway}
          group={groupId}
          relayLabel={meta.relayLabel}
          enabled={configured && keySet && !running}
          active={active}
          t={t}
        />
      </div>
    </Card>
  )
}

export function ProvidersTab({
  groups,
  api,
  active,
  onGroupUpdated,
  t = DEFAULT_T,
}: {
  groups: Partial<Record<GroupId, GroupStateView>>
  api: StarapiClientApi
  active: boolean
  onGroupUpdated: (next: GroupStateView) => void
  t?: TranslateFn
}) {
  return (
    <div style={{ display: 'grid', gap: '12px' }}>
      {GROUP_IDS.map((id) => (
        <GroupProviderCard
          key={id}
          groupId={id}
          state={groups[id]}
          api={api}
          active={active}
          onStateUpdated={onGroupUpdated}
          t={t}
        />
      ))}
    </div>
  )
}
