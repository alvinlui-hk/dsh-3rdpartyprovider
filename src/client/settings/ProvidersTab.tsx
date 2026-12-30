/**
 * "Providers & Keys" tab: 4 relay group cards + Grok (xAI subscription) OAuth card built on `dsh-provider-ui`.
 */
import React from 'react'
import {
  Button,
  Card,
  CodeBlock,
  ConfirmButton,
  Field,
  Notice,
  QuotaProgressBar,
  resolveQuotaTone,
  Row,
  SecretInput,
  StatusDot,
  Tag,
} from 'dsh-provider-ui'
import type { Tone } from 'dsh-provider-ui'
import {
  CATALOG_GROUP_IDS,
  decodeCodedError,
  GROUP_META,
  isCatalogModelSupported,
  PLAN_SUPPORTED_MODELS,
  RELAY_GROUP_IDS,
} from '../../shared/rpc-contract.js'
import type { PlanProvider } from '../../shared/rpc-contract.js'
import { PlanQuotaPanel } from './PlanQuotaPanel.js'
import type {
  CatalogGroupId,
  GatewayId,
  GroupId,
  GroupStateView,
  RelayGroupId,
  UsageSnapshot,
} from '../../shared/rpc-contract.js'
import { createStaticTranslator, formatBalance, formatErrorText, formatGrokProductUsage, formatShortTime, grokQuotaRemaining } from '../i18n.js'
import type { TranslateFn } from '../i18n.js'
import type { StarapiClientApi } from '../remote.js'

const DEFAULT_T = createStaticTranslator('zh')

const MUTED_STYLE: React.CSSProperties = { color: 'var(--dpui-muted)' }
const DESC_STYLE: React.CSSProperties = { color: 'var(--dpui-subtle)', fontSize: 'var(--dpui-fs-xs, 12px)' }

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
  const [snap, setSnap] = React.useState<UsageSnapshot | null>(() => api.getCachedGatewayUsage(gateway, group))
  const [refreshing, setRefreshing] = React.useState(false)
  const generation = React.useRef(0)

  const load = React.useCallback(
    async (force: boolean) => {
      const seq = ++generation.current
      setRefreshing(force)
      try {
        const next = await api.readGatewayUsage(gateway, { group, force })
        if (seq === generation.current) setSnap(next)
      } catch {
        if (seq === generation.current) setSnap({
          gateway, group, status: 'error', updatedAt: new Date().toISOString(), balance: null,
          unit: null, todayRequests: null, todayTokens: null, error: { code: 'USAGE_RPC', detail: '' },
        })
      } finally {
        if (seq === generation.current && force) setRefreshing(false)
      }
    },
    [api, gateway, group],
  )

  React.useEffect(() => {
    const cached = api.getCachedGatewayUsage(gateway, group)
    setSnap(cached)
    setRefreshing(false)
    const unsub = api.subscribeGatewayUsage(gateway, (next) => {
      setSnap(next)
      if (!next) {
        generation.current++
        if (enabled && active) void load(false)
      }
    }, group)
    if (enabled && active) {
      // Host checks the current credential and the 60s TTL, even when a previous view left a snapshot.
      void load(false)
    }
    return () => { generation.current++; unsub() }
  }, [api, gateway, group, enabled, active, load])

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
      {snap?.error ? (
        <Notice kind="error">
          {balanceText ? <div>{balanceText} · {t('usage.staleAt', { time: formatShortTime(snap.updatedAt) })}</div> : null}
          {formatErrorText(t, snap.error, relayLabel)}
        </Notice>
      ) : (
        <span style={MUTED_STYLE}>
          {balanceText
            ? t('usage.inlineSummary', { balance: balanceText, requests: snap?.todayRequests ?? '—' })
            : snap?.status === 'error' ? `${relayLabel}: ${t('usage.failed')}` : t('usage.loading')}
        </span>
      )}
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
  groupId: RelayGroupId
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
          <span style={{ ...MUTED_STYLE, fontSize: '11px' }}>
            {state?.baseURL ?? meta.defaultRoot}
          </span>
        </Row>

        <p style={{ ...MUTED_STYLE, margin: 0 }}>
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
              <span style={MUTED_STYLE}>{t('note.dropped', { models: report.dropped.join(', ') })}</span>
            ) : null}
            {report.skipped.length > 0 ? (
              <span style={MUTED_STYLE}>{t('note.skipped', { models: report.skipped.join(', ') })}</span>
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

function useGrokSubscription(api: StarapiClientApi, enabled: boolean, active: boolean) {
  const [snap, setSnap] = React.useState<UsageSnapshot | null>(null)
  const [refreshing, setRefreshing] = React.useState(false)
  const generation = React.useRef(0)

  const load = React.useCallback(
    async (force: boolean) => {
      const seq = ++generation.current
      setRefreshing(force)
      try {
        const next = await api.readGatewayUsage('xai', { group: 'grok-xai', force })
        if (seq === generation.current) setSnap(next)
      } catch {
        /* ignore background usage blip */
      } finally {
        if (seq === generation.current && force) setRefreshing(false)
      }
    },
    [api],
  )

  React.useEffect(() => {
    setRefreshing(false)
    const cached = enabled ? api.getCachedGatewayUsage('xai') : null
    // Do not replay a previous grant's expiry after a successful login.
    setSnap(cached?.error?.code === 'GROK_SIGN_IN_REQUIRED' ? null : cached)
    if (!enabled) return
    const unsub = api.subscribeGatewayUsage('xai', (next) => {
      setSnap(next)
    })
    // A client cache can outlive the grant. Recheck when returning to the tab or completing OAuth.
    if (active) void load(false)
    return () => {
      generation.current++
      unsub()
    }
  }, [api, enabled, active, load])

  return { snap: enabled ? snap : null, refreshing, load }
}

function GrokSubscriptionBar({
  snap,
  refreshing,
  onRefresh,
  t,
}: {
  snap: UsageSnapshot | null
  refreshing: boolean
  onRefresh: () => void
  t: TranslateFn
}) {
  const sub = snap?.gateway === 'xai' ? (snap.subscription ?? null) : null
  const products = formatGrokProductUsage(sub?.products)
  const periodLabel =
    sub?.period === 'weekly'
      ? t('grok.usage.weekly')
      : sub?.period === 'monthly'
        ? t('grok.usage.monthly')
        : t('grok.usage.quota')
  const remaining = grokQuotaRemaining(sub?.percent)

  const metaItems: string[] = []
  if (sub?.resetAt) metaItems.push(t('grok.usage.resetInline', { time: formatShortTime(sub.resetAt) }))
  if (products) metaItems.push(`${t('grok.usage.products')}: ${products}`)
  if (sub?.prepaidBalance !== undefined) {
    metaItems.push(t('grok.usage.prepaidInline', { balance: formatBalance(sub.prepaidBalance, 'USD') }))
  }

  return (
    <div
      data-testid="grok-subscription-bar"
      style={{
        display: 'grid',
        gap: '6px',
        paddingTop: '8px',
        borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.16))',
      }}
    >
      <Row between>
        <Row>
          {sub?.plan ? <Tag tone="brand">{sub.plan}</Tag> : null}
          <span style={MUTED_STYLE}>
            {sub
              ? remaining === undefined ? t('grok.usage.quotaUnavailable') : `${periodLabel} · ${remaining}%`
              : snap?.status === 'error'
                ? snap.error
                  ? formatErrorText(t, { code: snap.error.code, detail: snap.error.detail }, 'xAI')
                  : `xAI: ${t('usage.failed')}`
                : t('usage.loading')}
          </span>
        </Row>
        <Button size="sm" disabled={refreshing} onClick={onRefresh}>
          {refreshing ? t('usage.refreshing') : t('usage.refresh')}
        </Button>
      </Row>

      {sub ? (
        <>
          {remaining !== undefined ? (
            <QuotaProgressBar percent={remaining} tone={resolveQuotaTone(remaining)} label={`${periodLabel} ${remaining}%`} />
          ) : null}
          {metaItems.length > 0 ? (
            <span style={{ ...MUTED_STYLE, fontSize: '11px' }}>
              {metaItems.join(' · ')}
            </span>
          ) : null}
        </>
      ) : null}
    </div>
  )
}

function GrokProviderCard({
  state,
  api,
  active,
  onStateUpdated,
  t,
}: {
  state: GroupStateView | undefined
  api: StarapiClientApi
  active: boolean
  onStateUpdated: (next: GroupStateView) => void
  t: TranslateFn
}) {
  const meta = GROUP_META['grok-xai']
  const [forgetOauth, setForgetOauth] = React.useState(false)
  const [busy, setBusy] = React.useState(false)
  const [localError, setLocalError] = React.useState<ReturnType<typeof decodeCodedError> | null>(null)
  const actionLockRef = React.useRef(false)
  const aliveRef = React.useRef(true)

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const oauth = state?.oauth ?? null
  const localSignIn = oauth?.status === 'pending'
  const pendingSignIn = oauth?.inFlight === true || localSignIn
  const running = state?.job.running === true
  const hasGrant = state?.keySet === true
  const configured = state?.configured === true
  const { snap, refreshing, load } = useGrokSubscription(
    api, hasGrant && !running && !pendingSignIn && !oauth?.reauthRequired, active,
  )
  const jobError = !running && state?.job.phase === 'failed' ? state.job.error : null
  // Older hosts may report rejection only on model sync or quota reads, while keySet remains true.
  // Older clients may keep the last-good quota with an attached error even when status is 'ok'.
  const reauthRequired = (oauth?.reauthRequired ?? (jobError === 'GROK_SIGN_IN_REQUIRED'))
    || (configured && !hasGrant)
    || localError?.code === 'GROK_SIGN_IN_REQUIRED' || snap?.error?.code === 'GROK_SIGN_IN_REQUIRED'
  const signedIn = hasGrant && !reauthRequired
  const needsRepair = configured && state?.needsRepair === true
  const allHidden = configured && state?.allHidden === true
  const notLoaded = configured && !needsRepair && !allHidden && state?.routeReady === false
  const authAvailable = oauth?.authAvailable !== false

  const totalModels = state?.models.length ?? 0
  const visibleModels = state?.models.filter((m) => !m.hidden).length ?? 0
  const catalogReport = state?.report
  const skippedModels = catalogReport?.skipped ?? []
  const skippedPreview = skippedModels.slice(0, 5).join(', ')

  let badgeLabel = t('badge.checking')
  let badgeTone: Tone = 'idle'
  if (state) {
    if (pendingSignIn) {
      badgeLabel = t('grok.badge.pending')
      badgeTone = 'warn'
    } else if (running) {
      badgeLabel = t('badge.working')
      badgeTone = 'warn'
    } else if (reauthRequired) {
      badgeLabel = t('grok.badge.signInRequired')
      badgeTone = 'warn'
    } else if (oauth?.status === 'failed' && !signedIn) {
      badgeLabel = t('grok.badge.failed')
      badgeTone = 'error'
    } else if (needsRepair) {
      badgeLabel = t('badge.repair')
      badgeTone = 'warn'
    } else if (allHidden) {
      badgeLabel = t('badge.allHidden')
      badgeTone = 'warn'
    } else if (notLoaded) {
      badgeLabel = t('badge.notLoaded')
      badgeTone = 'warn'
    } else if (configured && signedIn) {
      badgeLabel = t('badge.ready')
      badgeTone = 'ok'
    } else if (signedIn) {
      badgeLabel = t('grok.badge.signedIn')
      badgeTone = 'ok'
    } else {
      badgeLabel = t('grok.badge.notSignedIn')
      badgeTone = 'idle'
    }
  }

  const runAction = async (fn: () => Promise<GroupStateView>) => {
    if (actionLockRef.current) return
    actionLockRef.current = true
    setBusy(true)
    setLocalError(null)
    try {
      const next = await fn()
      if (aliveRef.current) onStateUpdated(next)
    } catch (err) {
      if (aliveRef.current) setLocalError(decodeCodedError(err))
    } finally {
      actionLockRef.current = false
      if (aliveRef.current) setBusy(false)
    }
  }

  const notices = localSignIn ? oauth.notices : []
  const codeNotice = notices.findLast((n) => typeof n.code === 'string' && n.code.length > 0)
  const urlNotice = notices.findLast((n) => typeof n.url === 'string' && n.url.length > 0)
  const latestNotice = notices.at(-1)

  const jobFailedMessage =
    jobError === 'NO_MODELS'
      ? t('grok.catalogEmpty')
      : jobError && jobError !== 'GROK_SIGN_IN_REQUIRED'
      ? formatErrorText(t, { code: jobError, detail: state?.job.detail ?? '' }, meta.relayLabel)
      : null
  const oauthFailedMessage =
    oauth?.status === 'failed'
      ? oauth.error ? formatErrorText(t, oauth.error, meta.relayLabel) : t('grok.signInFailed')
      : null
  const activeError = localError && localError.code !== 'GROK_SIGN_IN_REQUIRED'
    ? localError.code === 'NO_MODELS' ? t('grok.catalogEmpty') : formatErrorText(t, localError, meta.relayLabel)
    : !pendingSignIn ? oauthFailedMessage ?? jobFailedMessage : null

  const phaseText = running
    ? state?.job.phase === 'models' && (state.job.total ?? 0) > 0
      ? t('grok.phase.models', { done: state.job.done, total: state.job.total })
      : state?.job.phase === 'saving'
        ? t('phase.saving')
        : t('phase.starting')
    : null

  return (
    <Card as="article" active={configured && signedIn && !needsRepair && !pendingSignIn} data-testid="grok-provider-card">
      <div style={{ display: 'grid', gap: '10px' }}>
        <Row between>
          <Row>
            <StatusDot tone={badgeTone} />
            <strong>{t('group.title.grok-xai')}</strong>
            <Tag tone="brand">{meta.relayLabel}</Tag>
            <Tag tone={badgeTone}>{badgeLabel}</Tag>
            {signedIn && configured && !pendingSignIn ? <Tag tone="ok">{t('grok.badge.signedIn')}</Tag> : null}
            {configured && totalModels > 0 ? (
              <Tag>{t('badge.modelsCount', { visible: visibleModels, total: totalModels })}</Tag>
            ) : null}
          </Row>
          <span style={{ ...MUTED_STYLE, fontSize: '11px' }}>
            {meta.defaultRoot}
          </span>
        </Row>

        <p style={{ ...MUTED_STYLE, margin: 0 }}>
          {t('group.intro.grok-xai')}
        </p>

        {!authAvailable && !pendingSignIn ? (
          <Notice kind="warn">{t('grok.authUnavailable')}</Notice>
        ) : null}
        {reauthRequired && !pendingSignIn && !running ? (
          <Notice kind="warn">{t('grok.reauthRequired')}</Notice>
        ) : null}

        {pendingSignIn ? (
          <div style={{ display: 'grid', gap: '8px' }}>
            <Notice kind="busy">
              {!localSignIn ? t('grok.externalSignIn') : codeNotice ? t('grok.deviceHint') : latestNotice?.message || t('grok.starting')}
            </Notice>
            {codeNotice?.code ? (
              <CodeBlock
                copyText={codeNotice.code}
                copyLabel={t('grok.action.copyCode')}
                copiedLabel={t('grok.action.copied')}
              >
                {codeNotice.code}
              </CodeBlock>
            ) : null}
            <Row>
              {urlNotice?.url ? (
                <a
                  href={urlNotice.url}
                  target="_blank"
                  rel="noreferrer noopener"
                  style={{ fontSize: '12px', fontWeight: 500 }}
                >
                  {t('grok.action.openPage')} ↗
                </a>
              ) : null}
              {localSignIn ? (
                <Button
                  disabled={busy}
                  onClick={() => {
                    void runAction(() => api.cancelGrokSignIn())
                  }}
                >
                  {t('grok.action.cancelSignIn')}
                </Button>
              ) : null}
            </Row>
          </div>
        ) : null}

        {phaseText ? <Notice kind="busy">{phaseText}</Notice> : null}
        {oauth?.status === 'cancelled' && !pendingSignIn && !running ? (
          <Notice kind="info">{t('grok.signInCancelled')}</Notice>
        ) : null}
        {signedIn && !configured && !running && !pendingSignIn ? (
          <Notice kind="info">{t('grok.signedInNotSynced')}</Notice>
        ) : null}
        {allHidden ? <Notice kind="info">{t('group.allHiddenHint')}</Notice> : null}
        {notLoaded ? <Notice kind="warn">{t('group.notLoadedHint')}</Notice> : null}
        {activeError ? <Notice kind="error">{activeError}</Notice> : null}

        {signedIn && !running && !pendingSignIn ? (
          <div style={{ ...MUTED_STYLE, fontSize: '12px' }}>
            <div>{t('grok.catalogScope')}</div>
            {catalogReport ? (
              <div>
                {t('grok.catalogLastScan', { count: catalogReport.models.length, skipped: skippedModels.length })}
                {skippedPreview ? `: ${skippedPreview}${skippedModels.length > 5 ? '…' : ''}` : ''}
              </div>
            ) : null}
          </div>
        ) : null}

        {!running && !pendingSignIn ? (
          <Row between>
            <Row>
              {signedIn ? (
                <Button
                  variant={configured ? undefined : 'primary'}
                  disabled={busy}
                  onClick={() => {
                    void runAction(() => api.startConnect('grok-xai'))
                  }}
                >
                  {t(configured ? 'grok.action.resyncModels' : 'grok.action.syncModels')}
                </Button>
              ) : null}
              <Button
                variant={signedIn ? 'subtle' : 'primary'}
                disabled={busy || !authAvailable}
                onClick={() => {
                  void runAction(() => api.startGrokSignIn())
                }}
              >
                {t(hasGrant || reauthRequired ? 'grok.action.signInAgain' : 'grok.action.signIn')}
              </Button>
            </Row>

            {configured ? (
              <Row>
                {hasGrant ? (
                  <label style={{ display: 'inline-flex', alignItems: 'center', gap: '5px', fontSize: '12px', cursor: 'pointer' }}>
                    <input
                      type="checkbox"
                      checked={forgetOauth}
                      disabled={busy}
                      onChange={(e) => setForgetOauth(e.target.checked)}
                    />
                    <span>{t('grok.action.forgetOauth')}</span>
                  </label>
                ) : null}
                <ConfirmButton
                  label={t('action.remove')}
                  confirmLabel={t('action.removeConfirm')}
                  disabled={busy}
                  onConfirm={() => {
                    void runAction(async () => {
                      const next = await api.removeGroup('grok-xai', forgetOauth)
                      setForgetOauth(false)
                      return next
                    })
                  }}
                />
              </Row>
            ) : hasGrant ? (
              <Row>
                <ConfirmButton
                  label={t('grok.action.signOut')}
                  confirmLabel={t('grok.action.signOutConfirm')}
                  disabled={busy}
                  onConfirm={() => {
                    void runAction(() => api.removeGroup('grok-xai', true))
                  }}
                />
              </Row>
            ) : null}
          </Row>
        ) : null}

        {signedIn && !running && !pendingSignIn ? (
          <GrokSubscriptionBar snap={snap} refreshing={refreshing} onRefresh={() => { void load(true) }} t={t} />
        ) : null}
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
      {RELAY_GROUP_IDS.map((id) => (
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
      <GrokProviderCard
        state={groups['grok-xai']}
        api={api}
        active={active}
        onStateUpdated={onGroupUpdated}
        t={t}
      />
    </div>
  )
}

/** Dedicated tab for the built-in DSH catalog providers, so the relay tab stays short. */
export function CatalogProvidersTab({
  groups,
  api,
  active = true,
  onGroupUpdated,
  t = DEFAULT_T,
}: {
  groups: Partial<Record<GroupId, GroupStateView>>
  api: StarapiClientApi
  active?: boolean
  onGroupUpdated: (next: GroupStateView) => void
  t?: TranslateFn
}) {
  return (
    <div style={{ display: 'grid', gap: '12px' }}>
      <span style={MUTED_STYLE}>{t('catalog.tabIntro')}</span>
      {CATALOG_GROUP_IDS.map((id) => (
        <CatalogProviderCard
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

/**
 * Built-in DSH catalog provider (`qwen-token-plan` / `zai` / `minimax`).
 *
 * The key and the endpoint belong to DSH's own Models settings, so this card never asks for a key
 * and never removes the provider. It only rescans the live model list and appends new IDs.
 */
function CatalogProviderCard({
  groupId,
  state,
  api,
  active = true,
  onStateUpdated,
  t,
}: {
  groupId: CatalogGroupId
  state: GroupStateView | undefined
  api: StarapiClientApi
  active?: boolean
  onStateUpdated: (next: GroupStateView) => void
  t: TranslateFn
}) {
  const meta = GROUP_META[groupId]
  const [busy, setBusy] = React.useState(false)
  const [localError, setLocalError] = React.useState<string | null>(null)
  const aliveRef = React.useRef(true)

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const running = state?.job.running === true
  const keySet = state?.keySet === true
  const configured = state?.configured === true
  const total = state?.models.length ?? 0
  const visible = state?.models.filter((m) => !m.hidden).length ?? 0

  let badgeLabel = t('badge.checking')
  let badgeTone: Tone = 'idle'
  if (state) {
    if (running) {
      badgeLabel = t('badge.working')
      badgeTone = 'warn'
    } else if (!keySet) {
      badgeLabel = t('catalog.badge.noKey')
      badgeTone = 'warn'
    } else if (configured) {
      badgeLabel = t('badge.ready')
      badgeTone = 'ok'
    } else {
      badgeLabel = t('catalog.badge.usingBuiltin')
      badgeTone = 'idle'
    }
  }

  const jobFailed =
    !running && state?.job.phase === 'failed' && state.job.error
      ? formatErrorText(t, { code: state.job.error, detail: state.job.detail ?? '' }, meta.relayLabel)
      : null
  const activeError = localError ?? jobFailed

  const scan = async () => {
    if (busy || running) return
    setBusy(true)
    setLocalError(null)
    try {
      const next = await api.startConnect(groupId)
      if (aliveRef.current) onStateUpdated(next)
    } catch (err) {
      if (aliveRef.current) setLocalError(formatErrorText(t, err, meta.relayLabel))
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  const addedText =
    !running && state?.job.phase === 'done' && state.job.detail ? state.job.detail : null

  const allow = PLAN_SUPPORTED_MODELS[groupId]
  const liveReportIds = React.useMemo(
    () => new Set((state?.report?.models ?? []).map((m) => m.id)),
    [state?.report],
  )
  const unsupported = allow
    ? (state?.models ?? [])
        .map((m) => m.id)
        .filter((id) => !isCatalogModelSupported(groupId, id, liveReportIds))
    : []
  const fillable = state?.specFillPending ?? 0

  const fillSpecs = async () => {
    if (busy || running || fillable === 0) return
    setBusy(true)
    setLocalError(null)
    try {
      const next = await api.fillCatalogSpecs(groupId)
      if (aliveRef.current) onStateUpdated(next)
    } catch (err) {
      if (aliveRef.current) setLocalError(formatErrorText(t, err, meta.relayLabel))
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  const prune = async () => {
    if (busy || running || unsupported.length === 0) return
    // Explicit confirmation naming every model that will be removed.
    if (!window.confirm(t('catalog.pruneConfirm', { count: unsupported.length, ids: unsupported.join('\n') }))) return
    setBusy(true)
    setLocalError(null)
    try {
      const next = await api.pruneCatalogModels(groupId, unsupported)
      if (aliveRef.current) onStateUpdated(next)
    } catch (err) {
      if (aliveRef.current) setLocalError(formatErrorText(t, err, meta.relayLabel))
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  return (
    <Card as="article" active={configured && keySet} data-testid={`catalog-card-${groupId}`}>
      <div style={{ display: 'grid', gap: '10px' }}>
        <Row between>
          <Row>
            <StatusDot tone={badgeTone} />
            <strong>{t(`group.title.${groupId}`)}</strong>
            <Tag tone="brand">{meta.relayLabel}</Tag>
            <Tag tone={badgeTone}>{badgeLabel}</Tag>
            {configured && total > 0 ? (
              <Tag>{t('badge.modelsCount', { visible, total })}</Tag>
            ) : null}
          </Row>
        </Row>

        <p style={{ ...MUTED_STYLE, margin: 0 }}>
          {t(`catalog.intro.${groupId}`)}
        </p>

        {!keySet ? <Notice kind="warn">{t('catalog.noKeyHint', { ref: catalogKeyRef(groupId) })}</Notice> : null}
        {activeError ? <Notice kind="error">{activeError}</Notice> : null}
        {addedText ? <Notice kind="ok">{addedText}</Notice> : null}

        <Row>
          <Button
            variant="primary"
            disabled={busy || running || !keySet}
            onClick={() => { void scan() }}
          >
            {running ? t('catalog.scanning') : t('catalog.scan')}
          </Button>
          {unsupported.length > 0 ? (
            <Button
              disabled={busy || running}
              onClick={() => { void prune() }}
              data-testid={`catalog-prune-${groupId}`}
            >
              {t('catalog.prune', { count: unsupported.length })}
            </Button>
          ) : null}
          {fillable > 0 ? (
            <Button
              variant="primary"
              disabled={busy || running}
              onClick={() => { void fillSpecs() }}
              data-testid={`catalog-fill-specs-${groupId}`}
            >
              {t('catalog.fillSpecs', { count: fillable })}
            </Button>
          ) : null}
        </Row>

        {fillable > 0 ? (
          <Notice kind="info">
            {t('catalog.fillSpecsHint', { count: fillable })}
          </Notice>
        ) : null}

        {unsupported.length > 0 ? (
          <Notice kind="warn">
            {t('catalog.unsupportedHint', { count: unsupported.length, ids: unsupported.join(', ') })}
          </Notice>
        ) : null}

        <span style={DESC_STYLE}>{t('catalog.appendOnlyHint')}</span>

        <PlanQuotaPanel provider={PLAN_PROVIDER_FOR_GROUP[groupId]} api={api} active={active} t={t} />
      </div>
    </Card>
  )
}

const PLAN_PROVIDER_FOR_GROUP: Record<CatalogGroupId, PlanProvider> = {
  'qwen-plan': 'qwen',
  zai: 'zai',
  minimax: 'minimax',
}

function catalogKeyRef(groupId: CatalogGroupId): string {
  if (groupId === 'qwen-plan') return 'QWEN_TOKEN_PLAN_API_KEY'
  if (groupId === 'zai') return 'ZAI_API_KEY'
  return 'MINIMAX_API_KEY'
}
