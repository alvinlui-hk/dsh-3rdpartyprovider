/**
 * Live relay balance & subscription quota pill rendered beside the DSH conversation composer
 * (`conversation.input.right`) whenever a StarAPI, RC, Grok xAI, or Google Antigravity ACP
 * model is selected, with a body-portaled detail popover.
 *
 * dsh-provider-ui v1.x: `ComposerQuotaPill` takes a single `label` ReactNode for the trigger
 * (name + headline value), `title` for the popover header, `ariaLabel` for the trigger, and
 * remaining-semantics `percent` / `miniBars[].percent`. The standard slot hooks are bridged
 * into UiContext by `registerComposerQuotaSlot`, so no portal prop drilling is needed here.
 */
import React from 'react'
import {
  ComposerQuotaPill,
  KeyValueRow,
  Notice,
  QuotaProgressBar,
  resolveQuotaTone,
} from 'dsh-provider-ui'
import type { DshComposerSlotProps, Tone } from 'dsh-provider-ui'
import {
  AGY_PROVIDER_ID,
  GROUP_META,
  groupForProviderId,
} from '../shared/rpc-contract.js'
import type { QuotaSnapshot, UsageSnapshot } from '../shared/rpc-contract.js'
import {
  AgyQuotaDetails,
  bucketPercentage,
  groupedQuotas,
  mergeQuotaUpdate,
  modelDisplayGroup,
  resolveQuotaGroupForModel,
  windowLabel,
} from './agy-quota-shared.js'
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

/** Inline style for the headline value rendered next to the name inside the pill trigger. */
const PILL_VALUE_STYLE: React.CSSProperties = {
  marginInlineStart: 6,
  fontVariantNumeric: 'tabular-nums',
}

const DESC_STYLE: React.CSSProperties = {
  color: 'var(--dpui-subtle)',
  fontSize: 'var(--dpui-fs-xs, 12px)',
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
}: DshComposerSlotProps & {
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
  const isAgy = providerId === AGY_PROVIDER_ID
  const activeGroup = groupForProviderId(providerId)
  const activeMeta = activeGroup ? GROUP_META[activeGroup] : undefined
  const gateway = activeMeta?.gateway

  const [pillCfg, setPillCfg] = React.useState(() => api.getPillConfig())
  React.useEffect(() => api.subscribePillConfig(setPillCfg), [api])

  const [data, setData] = React.useState<UsageSnapshot | null>(() =>
    gateway ? api.getCachedGatewayUsage(gateway) : null,
  )
  const [agyData, setAgyData] = React.useState<QuotaSnapshot | null>(
    () => api.agyGetCachedCurrentQuota?.() ?? null,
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

  // v2.2.0: Antigravity ACP family quota polling & account-switch subscription
  React.useEffect(() => {
    if (!isAgy || !pillCfg.enabled || !api.agyReadCurrentQuota) return undefined
    let alive = true
    let lastAttemptAt = 0
    let loadSeq = 0

    const cached = api.agyGetCachedCurrentQuota?.() ?? null
    if (cached) setAgyData(cached)

    const load = async (force: boolean) => {
      if (!api.agyReadCurrentQuota) return
      const seq = ++loadSeq
      lastAttemptAt = Date.now()
      if (alive && force) setRefreshing(true)
      try {
        const value = await api.agyReadCurrentQuota({ force })
        if (alive && seq === loadSeq) setAgyData((prev) => mergeQuotaUpdate(prev, value))
      } catch (error) {
        if (alive && seq === loadSeq) {
          const failure: QuotaSnapshot = {
            status: 'error',
            updatedAt: new Date().toISOString(),
            groups: [],
            error: {
              code: 'request-failed',
              message: error instanceof Error ? error.message : String(error),
            },
          }
          setAgyData((prev) => mergeQuotaUpdate(prev, failure))
        }
      } finally {
        if (alive && force && seq === loadSeq) setRefreshing(false)
      }
    }

    const isHidden = (): boolean => typeof document !== 'undefined' && document.visibilityState === 'hidden'
    loadRef.current = load
    void load(false)

    const offQuota = api.agySubscribeCurrentQuota?.((next) => {
      if (alive) setAgyData(next)
    })
    const offAccount = api.agySubscribeAccountChanged?.(() => {
      loadSeq += 1
      if (alive) {
        setRefreshing(false)
        setAgyData(api.agyGetCachedCurrentQuota?.() ?? null)
      }
      void load(false)
    })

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
      offQuota?.()
      offAccount?.()
      if (timer !== undefined) clearInterval(timer)
      if (typeof document !== 'undefined' && typeof document.removeEventListener === 'function') {
        document.removeEventListener('visibilitychange', onVisibility)
      }
    }
  }, [api, isAgy, pillCfg.enabled, pillCfg.pollMinutes])

  if (isAgy) {
    if (!pillCfg.enabled || !api.agyReadCurrentQuota) return null
    const groups = groupedQuotas(agyData, t)
    const activeModel = modelId ?? agyData?.requestedModel
    const matched = resolveQuotaGroupForModel(groups, activeModel)
    const group = matched?.group
    const buckets = group?.buckets ?? []
    const usable = buckets.filter((b) => !b.disabled && bucketPercentage(b) !== undefined)
    const worst = usable.length > 0 ? Math.min(...usable.map((b) => bucketPercentage(b)!)) : undefined
    const failed = agyData?.status === 'error'
    const familyName =
      group?.name
      ?? (activeModel
        ? modelDisplayGroup(activeModel, t('agy.quota.windowDefault')).name
        : t('agy.quota.windowDefault'))
    const value = failed
      ? t('agy.quota.readFailed')
      : !agyData
        ? t('agy.quota.reading')
        : !group
          ? t('agy.quota.unknown')
          : worst === undefined
            ? (buckets.some((b) => b.disabled) ? t('agy.quota.disabled') : t('agy.quota.unknown'))
            : `${Math.round(worst)}%`
    const tone: Tone = failed ? 'error' : resolveQuotaTone(worst)
    const fallbackSuffix = matched?.matchKind === 'family-fallback' ? ` (${t('agy.quota.fallbackHint')})` : ''
    const ariaLabel = failed
      ? `${familyName} ${t('agy.quota.readFailed')}${agyData?.error?.message ? `：${agyData.error.message}` : ''}`
      : `${familyName}${fallbackSuffix} ${value}${
          buckets.length
            ? ` · ${buckets
                .map(
                  (b) =>
                    `${windowLabel(b, t)} ${
                      b.disabled
                        ? t('agy.quota.disabled')
                        : bucketPercentage(b) === undefined
                          ? t('agy.quota.unknown')
                          : `${Math.round(bucketPercentage(b)!)}%`
                    }`,
                )
                .join(' · ')}`
            : ''
        }`

    return (
      <ComposerQuotaPill
        className="thirdparty-usage-pill"
        label={
          <>
            {familyName}
            <span style={PILL_VALUE_STYLE}>{value}</span>
          </>
        }
        percent={worst ?? null}
        ariaLabel={ariaLabel}
        title={agyData?.plan ? `${t('agy.accounts.planPrefix')}${agyData.plan}` : t('agy.quota.popoverTitle')}
        tone={tone}
        miniBars={buckets.map((bucket) => ({
          percent: bucketPercentage(bucket),
          disabled: bucket.disabled,
          label: `${familyName} ${windowLabel(bucket, t)}${t('agy.quota.remainingSuffix')}`,
        }))}
        onRefresh={() => {
          void loadRef.current?.(true)
        }}
        refreshing={refreshing}
        refreshLabel={t('agy.quota.refresh')}
        closeLabel={t('agy.quota.close')}
      >
        <AgyQuotaDetails data={agyData} t={t} />
      </ComposerQuotaPill>
    )
  }

  if (!activeGroup || !activeMeta || !pillCfg.enabled) return null

  // Built-in catalog providers report coding-plan quota; the host adapts it into `subscription`.
  // Rendered like Antigravity: one mini bar per quota window, headline = the least remaining.
  const isPlan = gateway === 'qwen' || gateway === 'zai' || gateway === 'minimax'
  if (isPlan) {
    const plan = (data?.subscription ?? null) as Record<string, unknown> | null
    const finiteField = (raw: unknown): number | undefined => {
      if (typeof raw === 'number') return Number.isFinite(raw) ? raw : undefined
      if (typeof raw === 'string') {
        const trimmed = raw.trim()
        if (!trimmed) return undefined
        const parsed = Number(trimmed)
        return Number.isFinite(parsed) ? parsed : undefined
      }
      return undefined
    }
    const usedOf = (key: string): number | undefined => {
      const n = finiteField(plan?.[key])
      return n !== undefined ? Math.max(0, Math.min(100, n)) : undefined
    }
    const resetOf = (key: string): string | undefined => {
      const v = plan?.[key]
      return typeof v === 'string' && v.length > 0 ? v : undefined
    }
    const countOf = (usedKey: string, totalKey: string): string => {
      const u = finiteField(plan?.[usedKey])
      const tot = finiteField(plan?.[totalKey])
      return u !== undefined && tot !== undefined && tot > 0
        ? `${u.toLocaleString()} / ${tot.toLocaleString()}`
        : ''
    }
    // Qwen has no 5-hour split on the individual plan; Z.ai / MiniMax report session + weekly.
    const windows: Array<{ key: string; resetKey: string; label: string; counts: string }> = isPlan && gateway === 'qwen'
      ? [
          { key: 'monthPercent', resetKey: 'monthResetAt', label: t('plan.month'), counts: countOf('monthUsed', 'monthTotal') },
          { key: 'fiveHourPercent', resetKey: 'fiveHourResetAt', label: t('plan.fiveHour'), counts: countOf('fiveHourUsed', 'fiveHourTotal') },
          { key: 'weekPercent', resetKey: 'weekResetAt', label: t('plan.week'), counts: countOf('weekUsed', 'weekTotal') },
        ]
      : [
          { key: 'sessionPercent', resetKey: 'sessionResetAt', label: t('plan.session'), counts: countOf('sessionUsed', 'sessionTotal') },
          { key: 'weekPercent', resetKey: 'weekResetAt', label: t('plan.week'), counts: countOf('weekUsed', 'weekTotal') },
        ]
    const bars = windows
      .map((w) => ({ ...w, used: usedOf(w.key) }))
      .filter((w) => w.used !== undefined)
      .map((w) => ({ ...w, remaining: 100 - (w.used as number) }))
    const worst = bars.length > 0 ? Math.min(...bars.map((b) => b.remaining)) : undefined
    const planFailed = data?.status === 'error' || !plan
    const label = typeof plan?.plan === 'string' && plan.plan ? plan.plan : activeMeta.relayLabel
    const text = planFailed
      ? t('usage.failed')
      : !data
        ? t('usage.loading')
        : worst === undefined
          ? t('usage.unknown')
          : `${Math.round(worst)}%`
    const planTone: Tone = !data ? 'idle' : planFailed ? 'error' : resolveQuotaTone(worst)
    const suffix = t('agy.quota.remainingSuffix')
    return (
      <div data-testid="thirdparty-plan-pill">
        <ComposerQuotaPill
          className="thirdparty-usage-pill"
          label={
            <>
              {label}
              <span style={PILL_VALUE_STYLE}>{text}</span>
            </>
          }
          percent={worst ?? null}
          tone={planTone}
          refreshing={refreshing}
          ariaLabel={`${label} ${text}${suffix}`}
          title={label}
          miniBars={bars.map((b) => ({
            percent: b.remaining,
            label: `${label} ${b.label}${suffix}`,
          }))}
          onRefresh={() => { void loadRef.current?.(true) }}
          refreshLabel={t('usage.refresh')}
          closeLabel={t('agy.quota.close')}
        >
          <div style={{ display: 'grid', gap: '10px' }}>
            {bars.length === 0 ? (
              <Notice kind="warn">
                {planFailed
                  ? data?.error?.code === 'PLAN_NO_KEY'
                    ? t('plan.noKey')
                    : data?.error?.code && t(`plan.err.${data.error.code}`) !== `plan.err.${data.error.code}`
                      ? t(`plan.err.${data.error.code}`)
                      : t('usage.failed')
                  : t('usage.unknown')}
              </Notice>
            ) : bars.map((b) => (
              <div key={b.key} style={{ display: 'grid', gap: '4px' }}>
                <KeyValueRow label={b.label} value={`${Math.round(b.remaining)}%${suffix}`} />
                <QuotaProgressBar
                  percent={b.remaining}
                  tone={resolveQuotaTone(b.remaining)}
                  label={`${b.label}${suffix}`}
                />
                {b.counts ? <span style={DESC_STYLE}>{b.counts}</span> : null}
                {resetOf(b.resetKey) ? (
                  <span style={DESC_STYLE}>{formatShortTime(resetOf(b.resetKey)!)}</span>
                ) : null}
              </div>
            ))}
            {gateway === 'zai' && finiteField(plan?.searchesTotal) !== undefined ? (
              <KeyValueRow
                label={t('plan.searchesLabel')}
                value={`${(finiteField(plan?.searchesUsed) ?? 0).toLocaleString()} / ${finiteField(plan?.searchesTotal)!.toLocaleString()}`}
              />
            ) : null}
            {gateway === 'qwen' && finiteField(plan?.remainingDays) !== undefined ? (
              <KeyValueRow label={t('plan.daysLabel')} value={String(finiteField(plan?.remainingDays)!)} />
            ) : null}
          </div>
        </ComposerQuotaPill>
      </div>
    )
  }

  const isSubscription = gateway === 'xai'
  const sub = data?.subscription ?? null
  const relayName = isSubscription ? (sub?.plan || 'Grok') : activeMeta.relayLabel
  const failed = data?.status === 'error' && (isSubscription ? !sub : data.balance === null)
  // Grok reports `percent` as USED; the v1.x kit uses REMAINING semantics for percent/tone.
  const subRemaining = sub ? Math.max(0, 100 - sub.percent) : undefined

  const valueText = failed
    ? t('usage.failed')
    : !data
      ? t('usage.loading')
      : isSubscription
        ? sub
          ? `${subRemaining}%`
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
          ? resolveQuotaTone(subRemaining)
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
      label={
        <>
          {relayName}
          <span style={PILL_VALUE_STYLE}>{valueText}</span>
        </>
      }
      percent={isSubscription && sub ? subRemaining : null}
      ariaLabel={ariaSummary}
      title={t('usage.popoverTitle', { relay: activeMeta.relayLabel })}
      tone={tone}
      miniBars={isSubscription && sub ? [{ percent: subRemaining, tone, label: `${periodLabel} ${subRemaining}%` }] : undefined}
      onRefresh={() => { void loadRef.current?.(true) }}
      refreshing={refreshing}
      refreshLabel={t('usage.refresh')}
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
                <KeyValueRow label={periodLabel} value={`${subRemaining}%`} />
                <QuotaProgressBar percent={subRemaining} tone={tone} label={`${periodLabel} ${subRemaining}%`} />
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
            <span style={DESC_STYLE}>{t('usage.sharedWallet', { relay: activeMeta.relayLabel })}</span>
          </>
        )}
      </div>
    </ComposerQuotaPill>
  )
}
