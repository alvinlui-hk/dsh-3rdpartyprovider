/**
 * Live relay balance pill rendered beside the DSH conversation composer (`conversation.input.right`)
 * whenever a StarAPI or RC model is selected, with a body-portaled detail popover.
 */
import React from 'react'
import {
  ComposerQuotaPill,
  KeyValueRow,
  Notice,
  QuotaProgressBar,
  resolveQuotaTone,
} from 'dsh-provider-ui'
import type { Tone } from 'dsh-provider-ui'
import {
  GROUP_META,
  groupForProviderId,
} from '../shared/rpc-contract.js'
import type { UsageSnapshot } from '../shared/rpc-contract.js'
import {
  formatBalance,
  formatErrorText,
  formatShortTime,
  formatTokens,
  useClientTranslator,
} from './i18n.js'
import type { ClientLocaleServiceLike } from './i18n.js'
import type { StarapiClientApi } from './remote.js'

export interface ModelDirectorySnapshotLike {
  current?: {
    provider?: string
    model?: string
  }
}

export interface ModelDirectoryStoreLike {
  subscribe(listener: () => void): () => void
  getSnapshot(): ModelDirectorySnapshotLike
}

export function resolveBalanceTone(snap: UsageSnapshot | null): Tone {
  if (!snap) return 'idle'
  if (snap.status === 'error') return 'error'
  if (typeof snap.balance !== 'number' || !Number.isFinite(snap.balance)) return 'default'
  if (snap.balance <= 0) return 'error'
  if (snap.balance < 2) return 'warn'
  return 'ok'
}

export function ThirdPartyUsagePill({
  store,
  api,
  locale,
}: {
  store: ModelDirectoryStoreLike
  api: StarapiClientApi
  locale?: ClientLocaleServiceLike
}) {
  const t = useClientTranslator(locale)
  const getRouteKey = React.useCallback(() => {
    const cur = store.getSnapshot()?.current
    return `${cur?.provider ?? ''}\0${cur?.model ?? ''}`
  }, [store])
  const routeKey = React.useSyncExternalStore(store.subscribe, getRouteKey, getRouteKey)
  const sepIdx = routeKey.indexOf('\0')
  const providerId = sepIdx >= 0 ? routeKey.slice(0, sepIdx) || undefined : undefined
  const modelId = sepIdx >= 0 ? routeKey.slice(sepIdx + 1) || undefined : undefined
  const activeGroup = groupForProviderId(providerId)
  const activeMeta = activeGroup ? GROUP_META[activeGroup] : undefined
  const gateway = activeMeta?.gateway

  const [pillCfg, setPillCfg] = React.useState(() => api.getPillConfig())
  React.useEffect(() => api.subscribePillConfig(setPillCfg), [api])

  const [data, setData] = React.useState<UsageSnapshot | null>(() =>
    gateway ? api.getCachedGatewayUsage(gateway) : null,
  )
  const [refreshing, setRefreshing] = React.useState(false)
  const loadRef = React.useRef<((force: boolean) => Promise<void>) | undefined>(undefined)

  React.useEffect(() => {
    if (!gateway || !activeGroup || !pillCfg.enabled) return undefined
    let alive = true
    let lastAttemptAt = 0
    let seqCounter = 0

    setData(api.getCachedGatewayUsage(gateway))

    const load = async (force: boolean) => {
      const seq = ++seqCounter
      lastAttemptAt = Date.now()
      if (alive && force) setRefreshing(true)
      try {
        const next = await api.readGatewayUsage(gateway, { group: activeGroup, force })
        if (alive && seq === seqCounter) setData(next)
      } catch (err) {
        if (alive && seq === seqCounter) {
          setData((prev) =>
            prev?.status === 'ok'
              ? prev
              : {
                  status: 'error',
                  gateway,
                  group: activeGroup,
                  updatedAt: new Date().toISOString(),
                  balance: null,
                  unit: null,
                  todayRequests: null,
                  todayTokens: null,
                  error: { code: 'NETWORK', detail: err instanceof Error ? err.message : String(err) },
                },
          )
        }
      } finally {
        if (alive && force && seq === seqCounter) setRefreshing(false)
      }
    }

    loadRef.current = load
    void load(false)

    const offUsage = api.subscribeGatewayUsage(gateway, (next) => {
      if (alive) setData(next)
    })
    const offStates = api.subscribeStatesChanged(() => {
      if (alive) void load(false)
    })

    const isHidden = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'hidden'
    const pollMs = pillCfg.pollMinutes > 0 ? pillCfg.pollMinutes * 60_000 : 0
    const timer =
      pollMs > 0
        ? setInterval(() => {
            if (!isHidden()) void load(false)
          }, pollMs)
        : undefined

    const onVisibility = () => {
      if (pollMs > 0 && !isHidden() && Date.now() - lastAttemptAt >= pollMs) {
        void load(false)
      }
    }
    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', onVisibility)
    }

    return () => {
      alive = false
      loadRef.current = undefined
      offUsage()
      offStates()
      if (timer !== undefined) clearInterval(timer)
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibility)
      }
    }
  }, [api, gateway, activeGroup, pillCfg.enabled, pillCfg.pollMinutes])

  if (!activeGroup || !activeMeta || !pillCfg.enabled) return null

  const isSubscription = gateway === 'xai'
  const sub = data?.subscription ?? null
  const relayName = isSubscription ? (sub?.plan || 'Grok') : activeMeta.relayLabel
  const failed = data?.status === 'error' && (isSubscription ? !sub : data.balance === null)

  const valueText = failed
    ? t('usage.failed')
    : !data
      ? t('usage.loading')
      : isSubscription
        ? sub
          ? `${sub.percent}%`
          : t('usage.unknown')
        : data.balance !== null
          ? formatBalance(data.balance, data.unit)
          : t('usage.unknown')

  const tone: Tone = isSubscription
    ? !data
      ? 'idle'
      : failed
        ? 'error'
        : sub
          ? resolveQuotaTone(sub.percent)
          : 'default'
    : resolveBalanceTone(data)

  const ariaSummary = `${relayName} ${valueText}`
  const periodLabel =
    sub?.period === 'weekly'
      ? t('grok.usage.weekly')
      : sub?.period === 'monthly'
        ? t('grok.usage.monthly')
        : t('grok.usage.quota')

  return (
    <ComposerQuotaPill
      className="thirdparty-usage-pill"
      label={relayName}
      value={valueText}
      ariaLabel={ariaSummary}
      title={ariaSummary}
      tone={tone}
      dot={!isSubscription || !sub}
      miniBars={isSubscription && sub ? [{ pct: sub.percent, tone, label: `${periodLabel} ${sub.percent}%` }] : undefined}
      popoverTitle={t('usage.popoverTitle', { relay: activeMeta.relayLabel })}
      popoverAriaLabel={t('usage.popoverTitle', { relay: activeMeta.relayLabel })}
      onRefresh={() => { void loadRef.current?.(true) }}
      refreshing={refreshing}
      refreshLabel={t('usage.refresh')}
      refreshingLabel={t('usage.refreshing')}
      closeLabel={t('usage.close')}
    >
      <div style={{ display: 'grid', gap: '8px' }}>
        {data?.error ? (
          <Notice kind="error">
            {formatErrorText(t, { code: data.error.code, detail: data.error.detail }, activeMeta.relayLabel)}
          </Notice>
        ) : null}

        <KeyValueRow
          label={t('usage.activeRoute')}
          value={modelId ? `${t(`group.title.${activeGroup}`)} · ${modelId}` : t(`group.title.${activeGroup}`)}
        />

        {isSubscription ? (
          sub ? (
            <>
              <KeyValueRow label={t('grok.usage.plan')} value={sub.plan} />
              <div style={{ display: 'grid', gap: '4px' }}>
                <KeyValueRow label={periodLabel} value={`${sub.percent}%`} />
                <QuotaProgressBar pct={sub.percent} tone={tone} label={`${periodLabel} ${sub.percent}%`} />
              </div>
              {sub.resetAt ? (
                <KeyValueRow label={t('grok.usage.resetAt')} value={formatShortTime(sub.resetAt)} />
              ) : null}
              {sub.products.length > 0 ? (
                <KeyValueRow
                  label={t('grok.usage.products')}
                  value={sub.products.map((p) => `${p.product} ${p.percent}%`).join(' · ')}
                />
              ) : null}
              {sub.prepaidBalance !== undefined ? (
                <KeyValueRow
                  label={t('grok.usage.prepaid')}
                  value={formatBalance(sub.prepaidBalance, 'USD')}
                />
              ) : null}
            </>
          ) : null
        ) : (
          <>
            <KeyValueRow
              label={t('usage.balanceLabel')}
              value={data && data.balance !== null ? formatBalance(data.balance, data.unit) : '—'}
            />
            <KeyValueRow
              label={t('usage.todayRequests')}
              value={
                data && data.todayRequests !== null
                  ? t('usage.requestsValue', { count: data.todayRequests })
                  : '—'
              }
            />
            <KeyValueRow
              label={t('usage.todayTokens')}
              value={
                data && data.todayTokens !== null
                  ? t('usage.tokensValue', { tokens: formatTokens(data.todayTokens) })
                  : '—'
              }
            />
            <span className="dpui-field-desc">{t('usage.sharedWallet', { relay: activeMeta.relayLabel })}</span>
          </>
        )}
      </div>
    </ComposerQuotaPill>
  )
}
