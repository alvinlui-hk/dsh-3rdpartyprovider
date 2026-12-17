/**
 * Coding-plan quota panel for the built-in provider cards.
 *
 * Merged from `dsh-coding-plan-usage`. Z.ai and MiniMax need no extra sign-in (they reuse the
 * provider key). Qwen needs a qwencloud.com browser session, so it offers the dedicated sign-in
 * window plus a manual cookie paste fallback.
 */
import React from 'react'
import { Button, Notice, Row, Tag } from 'dsh-provider-ui'
import type { PlanProvider, PlanUsageView } from '../../shared/rpc-contract.js'
import type { StarapiClientApi } from '../remote.js'
import type { TranslateFn } from '../i18n.js'

const POLL_MS = 60_000

const MUTED_STYLE: React.CSSProperties = { color: 'var(--dpui-muted)' }
const DESC_STYLE: React.CSSProperties = { color: 'var(--dpui-subtle)', fontSize: 'var(--dpui-fs-xs, 12px)' }

function num(value: unknown): number | undefined {
  if (typeof value === 'number') return Number.isFinite(value) ? value : undefined
  if (typeof value === 'string') {
    const trimmed = value.trim()
    if (!trimmed) return undefined
    const n = Number(trimmed)
    return Number.isFinite(n) ? n : undefined
  }
  return undefined
}

function str(value: unknown): string | undefined {
  return typeof value === 'string' && value.length > 0 ? value : undefined
}

function Bar({ percent, label, resetAt, used, total }: {
  percent?: number
  label: string
  resetAt?: string
  used?: number
  total?: number
}) {
  const pct = percent === undefined ? undefined : Math.max(0, Math.min(100, percent))
  const tone = pct === undefined ? 'idle' : pct >= 90 ? 'error' : pct >= 70 ? 'warn' : 'ok'
  const counts = used !== undefined && total !== undefined && total > 0
    ? ` (${used.toLocaleString()} / ${total.toLocaleString()})`
    : ''
  return (
    <div style={{ display: 'grid', gap: '4px' }}>
      <Row between>
        <span style={MUTED_STYLE}>{label}{counts}</span>
        <Tag tone={tone}>{pct === undefined ? '—' : `${pct}%`}</Tag>
      </Row>
      <div style={{ height: 6, borderRadius: 3, background: 'var(--dpui-track, #eee)', overflow: 'hidden' }}>
        <div
          style={{
            width: `${pct ?? 0}%`,
            height: '100%',
            background: tone === 'error' ? 'var(--dpui-error, #d33)' : tone === 'warn' ? 'var(--dpui-warning, #d90)' : 'var(--dpui-accent, #3a7)',
          }}
        />
      </div>
      {resetAt ? <span style={DESC_STYLE}>{new Date(resetAt).toLocaleString()}</span> : null}
    </div>
  )
}

export function PlanQuotaPanel({
  provider,
  api,
  active = true,
  t,
}: {
  provider: PlanProvider
  api: StarapiClientApi
  active?: boolean
  t: TranslateFn
}) {
  const [view, setView] = React.useState<PlanUsageView | null>(null)
  const [busy, setBusy] = React.useState(false)
  const [error, setError] = React.useState<string | null>(null)
  const [cookie, setCookie] = React.useState('')
  const [showPaste, setShowPaste] = React.useState(false)
  const alive = React.useRef(true)

  React.useEffect(() => {
    alive.current = true
    return () => {
      alive.current = false
    }
  }, [])

  const load = React.useCallback(async (force = false) => {
    try {
      const rows = await api.planUsage(provider, force)
      const next = rows.find((r) => r.provider === provider) ?? null
      if (alive.current) {
        setView(next)
        setError(null)
      }
    } catch (err) {
      if (alive.current) setError(err instanceof Error ? err.message : String(err))
    }
  }, [api, provider])

  React.useEffect(() => {
    if (!active) return undefined
    const isHidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden'
    void load()
    const timer = setInterval(() => {
      if (!isHidden()) void load()
    }, POLL_MS)
    return () => clearInterval(timer)
  }, [active, load])

  // While the browser sign-in is pending, poll faster so the card flips as soon as it completes.
  const pending = view?.status === 'pending'
  React.useEffect(() => {
    if (!pending) return undefined
    const timer = setInterval(() => { void load() }, 2000)
    return () => clearInterval(timer)
  }, [pending, load])

  const act = async (fn: () => Promise<unknown>) => {
    if (busy) return
    setBusy(true)
    setError(null)
    try {
      await fn()
      await load(true)
    } catch (err) {
      if (alive.current) setError(err instanceof Error ? err.message : String(err))
    } finally {
      if (alive.current) setBusy(false)
    }
  }

  const usage = view?.usage ?? null
  const plan = str(usage?.plan)
  const errCode = view?.error ?? null
  const showErrNotice =
    errCode !== null
    && errCode !== 'PLAN_NO_KEY'
    && !(provider === 'qwen' && !view?.configured && errCode === 'PLAN_SIGN_IN_REQUIRED')
  const errNoticeText =
    errCode === null
      ? null
      : provider !== 'qwen' && errCode === 'PLAN_SIGN_IN_REQUIRED'
        ? t('plan.keyRejected')
        : t(`plan.err.${errCode}`) === `plan.err.${errCode}`
          ? errCode
          : t(`plan.err.${errCode}`)

  return (
    <div style={{ display: 'grid', gap: '8px' }} data-testid={`plan-panel-${provider}`}>
      <Row between>
        <Row>
          <strong>{t('plan.title')}</strong>
          {plan ? <Tag tone="brand">{plan}</Tag> : null}
          {str(usage?.status) ? <Tag>{str(usage?.status)}</Tag> : null}
        </Row>
        <Button disabled={busy} onClick={() => { void act(() => api.planUsage(provider, true)) }}>
          {t('plan.refresh')}
        </Button>
      </Row>

      {error ? <Notice kind="error">{error}</Notice> : null}
      {showErrNotice && errNoticeText ? <Notice kind="warn">{errNoticeText}</Notice> : null}

      {usage ? (
        <div style={{ display: 'grid', gap: '8px' }}>
          {provider === 'qwen' ? (
            <>
              {num(usage.monthPercent) !== undefined ? (
                <Bar label={t('plan.month')} percent={num(usage.monthPercent)} resetAt={str(usage.monthResetAt)} used={num(usage.monthUsed)} total={num(usage.monthTotal)} />
              ) : null}
              {num(usage.fiveHourPercent) !== undefined ? (
                <Bar label={t('plan.fiveHour')} percent={num(usage.fiveHourPercent)} resetAt={str(usage.fiveHourResetAt)} used={num(usage.fiveHourUsed)} total={num(usage.fiveHourTotal)} />
              ) : null}
              {num(usage.weekPercent) !== undefined ? (
                <Bar label={t('plan.week')} percent={num(usage.weekPercent)} resetAt={str(usage.weekResetAt)} used={num(usage.weekUsed)} total={num(usage.weekTotal)} />
              ) : null}
              {num(usage.remainingDays) !== undefined ? (
                <span style={DESC_STYLE}>{t('plan.remainingDays', { days: num(usage.remainingDays)! })}</span>
              ) : null}
            </>
          ) : (
            <>
              {num(usage.sessionPercent) !== undefined ? (
                <Bar
                  label={t('plan.session')}
                  percent={num(usage.sessionPercent)}
                  resetAt={str(usage.sessionResetAt)}
                  used={num(usage.sessionUsed)}
                  total={num(usage.sessionTotal)}
                />
              ) : null}
              {num(usage.weekPercent) !== undefined ? (
                <Bar
                  label={t('plan.week')}
                  percent={num(usage.weekPercent)}
                  resetAt={str(usage.weekResetAt)}
                  used={num(usage.weekUsed)}
                  total={num(usage.weekTotal)}
                />
              ) : null}
              {provider === 'zai' && num(usage.searchesTotal) !== undefined ? (
                <span style={DESC_STYLE}>
                  {t('plan.searches', {
                    used: num(usage.searchesUsed) ?? 0,
                    total: num(usage.searchesTotal)!,
                  })}
                </span>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      {provider === 'qwen' ? (
        <div style={{ display: 'grid', gap: '6px' }}>
          {view?.configured ? (
            <Row>
              <Button disabled={busy} onClick={() => { void act(() => api.planSignOut()) }}>
                {t('plan.signOut')}
              </Button>
            </Row>
          ) : (
            <>
              <span style={DESC_STYLE}>{t('plan.qwenHint')}</span>
              <Row>
                {pending ? (
                  <Button disabled={busy} onClick={() => { void act(() => api.planCancel()) }}>
                    {t('plan.cancelLogin')}
                  </Button>
                ) : (
                  <Button variant="primary" disabled={busy} onClick={() => { void act(() => api.planLogin()) }}>
                    {t('plan.signInBrowser')}
                  </Button>
                )}
                <Button disabled={busy} onClick={() => setShowPaste((v) => !v)}>
                  {t('plan.pasteCookie')}
                </Button>
              </Row>
              {pending ? <Notice kind="warn">{t('plan.loginPending')}</Notice> : null}
              {showPaste ? (
                <Row>
                  <input
                    type="password"
                    value={cookie}
                    placeholder={t('plan.cookiePlaceholder')}
                    onChange={(e) => setCookie(e.target.value)}
                    style={{ flex: 1, minWidth: 0 }}
                    data-testid="plan-cookie-input"
                  />
                  <Button
                    disabled={busy || cookie.trim().length === 0}
                    onClick={() => { void act(async () => { await api.planSignIn(cookie); setCookie('') }) }}
                  >
                    {t('plan.save')}
                  </Button>
                </Row>
              ) : null}
            </>
          )}
        </div>
      ) : null}

      {provider !== 'qwen' && view !== null && !view.configured ? (
        <Notice kind="warn">{t('plan.noKey')}</Notice>
      ) : null}
    </div>
  )
}
