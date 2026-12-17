/**
 * Shared Antigravity quota formatting, SWR merging, and grouped progress bar view
 * reused by both `AntigravityTab` (per-account quota blocks) and `ThirdPartyUsagePill`.
 */
import React from 'react'
import { KeyValueRow, Notice, QuotaProgressBar } from 'dsh-provider-ui'
import {
  groupedQuotas as groupQuotaEntries,
  matchQuotaGroupForModel,
  modelDisplayGroup,
  resolveQuotaGroupForModel,
} from '../shared/agy-model-groups.js'
import type { GroupedQuotaEntry, QuotaGroupMatch } from '../shared/agy-model-groups.js'
import type { QuotaBucket, QuotaSnapshot } from '../shared/rpc-contract.js'
import { createStaticTranslator } from './i18n.js'
import type { TranslateFn } from './i18n.js'

const DEFAULT_T = createStaticTranslator('zh')
const SAFE_VERIFICATION_PREFIX = 'https://accounts.google.com/v3/signin/continue?'

export { matchQuotaGroupForModel, modelDisplayGroup, resolveQuotaGroupForModel }
export type { GroupedQuotaEntry, QuotaGroupMatch }

export function bucketPercentage(bucket: QuotaBucket): number | undefined {
  if (typeof bucket.remainingPct === 'number' && Number.isFinite(bucket.remainingPct)) {
    return Math.max(0, Math.min(100, bucket.remainingPct))
  }
  if (typeof bucket.remainingFraction === 'number' && Number.isFinite(bucket.remainingFraction)) {
    return Math.max(0, Math.min(100, bucket.remainingFraction * 100))
  }
  return undefined
}

export function bucketAmount(bucket: QuotaBucket): number | undefined {
  if (typeof bucket.remainingAmount === 'number' && Number.isFinite(bucket.remainingAmount) && bucket.remainingAmount >= 0) {
    return bucket.remainingAmount
  }
  return undefined
}

export function formatBucketValue(bucket: QuotaBucket, t: TranslateFn = DEFAULT_T): string {
  if (bucket.disabled) return t('agy.quota.disabled')
  const pct = bucketPercentage(bucket)
  if (pct !== undefined) return `${Math.round(pct)}%`
  const amount = bucketAmount(bucket)
  if (amount !== undefined) return t('agy.quota.remainingCount', { n: amount })
  return t('agy.quota.unknown')
}

export function windowLabel(bucket: QuotaBucket, t: TranslateFn = DEFAULT_T): string {
  const win = bucket.window?.toLowerCase()
  if (win === '5h' || /five\s*hour|5\s*h/i.test(bucket.name)) return t('agy.quota.window5h')
  if (win === 'weekly' || win === '7d' || /week/i.test(bucket.name)) return t('agy.quota.windowWeekly')
  return bucket.name || t('agy.quota.windowDefault')
}

export function resetCountdown(resetTime: string | undefined, t: TranslateFn): string {
  if (!resetTime) return ''
  const target = Date.parse(resetTime)
  if (!Number.isFinite(target)) return resetTime
  const diffMs = target - Date.now()
  if (diffMs <= 0) return t('agy.quota.resetSoon')
  const minutes = Math.ceil(diffMs / 60_000)
  if (minutes < 60) return t('agy.quota.resetMin', { m: minutes })
  const hours = Math.floor(minutes / 60)
  const remMin = minutes % 60
  if (hours < 24) {
    return remMin > 0
      ? t('agy.quota.resetHourMin', { h: hours, m: remMin })
      : t('agy.quota.resetHour', { h: hours })
  }
  const days = Math.floor(hours / 24)
  return t('agy.quota.resetDayHour', { d: days, h: hours % 24 })
}

export function groupedQuotas(
  data: QuotaSnapshot | null | undefined,
  t: TranslateFn = DEFAULT_T,
): GroupedQuotaEntry[] {
  return groupQuotaEntries(data, t('agy.quota.otherGroup'))
}

export function mergeQuotaUpdate(prev: QuotaSnapshot | null, next: QuotaSnapshot): QuotaSnapshot {
  if (next.status === 'ok') return next
  if (prev && prev.status === 'ok' && prev.groups.length > 0) {
    return {
      ...prev,
      ...(next.error ? { error: next.error } : {}),
    }
  }
  return next
}

export function AgyQuotaDetails({
  data,
  t = DEFAULT_T,
}: {
  data: QuotaSnapshot | null
  t?: TranslateFn
}) {
  const groups = groupedQuotas(data, t)
  const verificationUrl = data?.error?.verificationUrl?.startsWith(SAFE_VERIFICATION_PREFIX)
    ? data.error.verificationUrl
    : undefined

  return (
    <div style={{ display: 'grid', gap: '10px' }}>
      {data?.error?.message ? (
        <Notice kind="error">
          <div style={{ display: 'grid', gap: '6px' }}>
            <span>{data.error.message}</span>
            {verificationUrl ? (
              <a
                href={verificationUrl}
                target="_blank"
                rel="noopener noreferrer"
                style={{ fontWeight: 600, textDecoration: 'underline' }}
              >
                {t('agy.quota.openVerification')}
              </a>
            ) : null}
          </div>
        </Notice>
      ) : null}
      {groups.length > 0 ? (
        groups.map((group) => (
          <section key={group.key} aria-label={group.name} style={{ display: 'grid', gap: '6px' }}>
            <strong style={{ fontSize: '12px' }}>{group.name}</strong>
            {group.buckets.length > 0 ? (
              <div style={{ display: 'grid', gap: '6px' }}>
                {group.buckets.map((bucket, idx) => {
                  const pct = bucketPercentage(bucket)
                  const value = formatBucketValue(bucket, t)
                  return (
                    <div key={`${group.key}-${idx}`} style={{ display: 'grid', gap: '3px' }}>
                      <KeyValueRow label={windowLabel(bucket, t)} value={value} />
                      <QuotaProgressBar
                        percent={pct}
                        disabled={bucket.disabled}
                        label={`${group.name} ${windowLabel(bucket, t)}${t('agy.quota.remainingSuffix')}`}
                      />
                      {bucket.resetTime || bucket.disabled ? (
                        <div style={{ color: 'var(--dpui-subtle)', fontSize: 'var(--dpui-fs-xs, 12px)' }}>
                          {bucket.disabled
                            ? (bucket.description ?? t('agy.quota.disabledWindow'))
                            : resetCountdown(bucket.resetTime, t)}
                        </div>
                      ) : null}
                    </div>
                  )
                })}
              </div>
            ) : (
              <span style={{ color: 'var(--dpui-subtle)', fontSize: 'var(--dpui-fs-xs, 12px)' }}>{t('agy.quota.noBuckets')}</span>
            )}
          </section>
        ))
      ) : data?.status !== 'error' ? (
        <span style={{ color: 'var(--dpui-subtle)', fontSize: 'var(--dpui-fs-xs, 12px)' }}>
          {data ? t('agy.quota.noData') : t('agy.quota.loadingQuota')}
        </span>
      ) : null}
    </div>
  )
}
