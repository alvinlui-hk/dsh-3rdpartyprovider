/**
 * Dedicated 4th tab "Antigravity": Google Antigravity (ACP) multi-account management,
 * official `agy` CLI detection & installation, headless OAuth callback & Refresh Token import,
 * per-account family quota bars, and `DUPLICATE_ADAPTER` conflict banner.
 */
import React from 'react'
import {
  Button,
  Card,
  CodeBlock,
  ConfirmButton,
  Notice,
  Row,
  StatusDot,
  Tag,
  TextInput,
} from 'dsh-provider-ui'
import type {
  AccountsResult,
  AccountView,
  QuotaSnapshot,
} from '../../shared/rpc-contract.js'
import { AgyQuotaDetails, mergeQuotaUpdate } from '../agy-quota-shared.js'
import { createStaticTranslator } from '../i18n.js'
import type { TranslateFn } from '../i18n.js'
import type { StarapiClientApi } from '../remote.js'

const DEFAULT_T = createStaticTranslator('zh')
const LEGACY_SYSTEM_ALIAS_ZH = '主账号（系统登录）'

const MUTED_STYLE: React.CSSProperties = { color: 'var(--dpui-muted)' }
const DESC_STYLE: React.CSSProperties = { color: 'var(--dpui-subtle)', fontSize: 'var(--dpui-fs-xs, 12px)' }

function displayAccountAlias(account: AccountView, t: TranslateFn): string {
  if (account.system && (!account.alias || account.alias === LEGACY_SYSTEM_ALIAS_ZH)) {
    return t('agy.accounts.systemAlias')
  }
  return account.alias || account.id
}

function AccountQuotaBlock({
  api,
  account,
  active,
  t,
}: {
  api: StarapiClientApi
  account: AccountView
  active: boolean
  t: TranslateFn
}) {
  const [data, setData] = React.useState<QuotaSnapshot | null>(
    () => api.agyGetCachedAccountQuota?.(account.id) ?? null,
  )
  const [refreshing, setRefreshing] = React.useState(false)
  const versionRef = React.useRef(0)

  const load = React.useCallback(
    async (force: boolean) => {
      if (!api.agyReadAccountQuota) return
      const ver = ++versionRef.current
      if (force) setRefreshing(true)
      try {
        const next = await api.agyReadAccountQuota(account.id, force)
        if (ver === versionRef.current) {
          setData((prev) => mergeQuotaUpdate(prev, next))
        }
      } catch (error) {
        if (ver === versionRef.current) {
          const failure: QuotaSnapshot = {
            status: 'error',
            updatedAt: new Date().toISOString(),
            groups: [],
            error: {
              code: 'request-failed',
              message: error instanceof Error ? error.message : String(error),
            },
          }
          setData((prev) => mergeQuotaUpdate(prev, failure))
        }
      } finally {
        if (force && ver === versionRef.current) setRefreshing(false)
      }
    },
    [api, account.id],
  )

  React.useEffect(() => {
    const cached = api.agyGetCachedAccountQuota?.(account.id) ?? null
    if (cached) setData(cached)
    const off = api.agySubscribeAccountQuota?.(account.id, (next) => setData(next))
    if (!active || !account.ready) {
      return () => {
        off?.()
      }
    }
    void load(false)
    return () => {
      off?.()
      versionRef.current += 1
    }
  }, [active, account.id, account.ready, api, load])

  return (
    <div
      style={{
        display: 'grid',
        gap: '6px',
        paddingTop: '8px',
        borderTop: '1px solid var(--dsw-alias-border-l1, rgba(128,128,128,.16))',
      }}
    >
      <Row between>
        <span style={DESC_STYLE}>
          {data?.plan ? `${t('agy.accounts.planPrefix')}${data.plan}` : t('agy.accounts.planQuota')}
        </span>
        <Button size="sm" disabled={refreshing} onClick={() => { void load(true) }}>
          {refreshing ? t('agy.accounts.refreshing') : t('agy.accounts.refreshQuota')}
        </Button>
      </Row>
      {!account.ready && !data ? (
        <span style={DESC_STYLE}>{t('agy.accounts.notReadyQuotaHint')}</span>
      ) : (
        <AgyQuotaDetails data={data} t={t} />
      )}
    </div>
  )
}

export function AntigravityTab({
  api,
  active = true,
  initialState = null,
  onAccountsUpdated,
  t = DEFAULT_T,
}: {
  api: StarapiClientApi
  active?: boolean
  initialState?: AccountsResult | null
  onAccountsUpdated?: (next: AccountsResult) => void
  t?: TranslateFn
}) {
  const [state, setState] = React.useState<AccountsResult | null>(initialState)
  const [busy, setBusy] = React.useState(false)
  const [notice, setNotice] = React.useState<{ kind: 'ok' | 'error' | 'busy'; text: string } | null>(null)
  const [newAlias, setNewAlias] = React.useState('')
  const [callbackUrl, setCallbackUrl] = React.useState('')
  const [showRtImport, setShowRtImport] = React.useState(false)
  const [refreshTokenInput, setRefreshTokenInput] = React.useState('')
  const [copiedState, setCopiedState] = React.useState<'idle' | 'copied' | 'failed'>('idle')
  const [installingCli, setInstallingCli] = React.useState(false)

  const aliveRef = React.useRef(true)
  const copyTimerRef = React.useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const accountsReqRef = React.useRef(0)
  const pollInflightRef = React.useRef(false)
  const onAccountsUpdatedRef = React.useRef(onAccountsUpdated)
  onAccountsUpdatedRef.current = onAccountsUpdated

  React.useEffect(() => {
    if (initialState && !state) {
      setState(initialState)
    }
  }, [initialState, state])

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
      if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current)
    }
  }, [])

  const applyNextState = React.useCallback((next: AccountsResult) => {
    setState(next)
    onAccountsUpdatedRef.current?.(next)
  }, [])

  const refresh = React.useCallback(async () => {
    if (!api.agyListAccounts) return
    const reqId = ++accountsReqRef.current
    try {
      const result = await api.agyListAccounts()
      if (aliveRef.current && reqId === accountsReqRef.current) {
        applyNextState(result)
        setNotice((prev) => (prev?.kind === 'error' ? null : prev))
      }
    } catch (error) {
      if (aliveRef.current && reqId === accountsReqRef.current) {
        setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
      }
    }
  }, [api, applyNextState])

  React.useEffect(() => {
    if (!active) return
    void refresh()
  }, [active, refresh])

  const authPhase = state?.auth.phase
  React.useEffect(() => {
    if (
      !api.agyListAccounts
      || (authPhase !== 'preparing' && authPhase !== 'waiting' && authPhase !== 'exchanging')
    ) {
      return undefined
    }
    const timer = setInterval(() => {
      if (pollInflightRef.current || !api.agyListAccounts) return
      pollInflightRef.current = true
      const reqId = ++accountsReqRef.current
      void api
        .agyListAccounts()
        .then((next) => {
          if (!aliveRef.current || reqId !== accountsReqRef.current) return
          applyNextState(next)
          if (next.auth.phase === 'done') {
            setNotice({ kind: 'ok', text: next.auth.message ?? t('agy.accounts.loginSuccess') })
            setCallbackUrl('')
            api.agyNotifyAccountChanged?.({ invalidate: true })
          } else if (next.auth.phase === 'failed') {
            setNotice({ kind: 'error', text: next.auth.message ?? t('agy.accounts.loginFailed') })
          }
        })
        .catch(() => undefined)
        .finally(() => {
          pollInflightRef.current = false
        })
    }, 1_500)
    return () => clearInterval(timer)
  }, [api, applyNextState, authPhase, t])

  const runAction = async (
    fn: () => Promise<AccountsResult> | undefined,
    notifyOptions: false | true | { invalidate?: boolean } = false,
  ) => {
    const promise = fn()
    if (!promise) return
    setBusy(true)
    try {
      const next = await promise
      if (!aliveRef.current) return
      accountsReqRef.current += 1
      applyNextState(next)
      if (next.auth.phase === 'done') setCallbackUrl('')
      if (next.message) setNotice({ kind: 'ok', text: next.message })
      if (notifyOptions !== false || next.auth.phase === 'done') {
        const invalidate =
          next.auth.phase === 'done'
          || (typeof notifyOptions === 'object' && notifyOptions.invalidate === true)
        api.agyNotifyAccountChanged?.({ invalidate })
      }
    } catch (error) {
      if (aliveRef.current) {
        setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
      }
    } finally {
      if (aliveRef.current) setBusy(false)
    }
  }

  const handleInstallCli = async () => {
    if (!api.agyInstallCli) return
    setInstallingCli(true)
    setNotice({ kind: 'busy', text: t('agy.accounts.installingCliNotice') })
    try {
      const outcome = await api.agyInstallCli()
      if (!aliveRef.current) return
      setNotice({ kind: 'ok', text: outcome.message })
      await refresh()
    } catch (error) {
      if (aliveRef.current) {
        setNotice({ kind: 'error', text: error instanceof Error ? error.message : String(error) })
      }
    } finally {
      if (aliveRef.current) setInstallingCli(false)
    }
  }

  const copyAuthUrl = (url: string) => {
    const done = (ok: boolean) => {
      if (!aliveRef.current) return
      setCopiedState(ok ? 'copied' : 'failed')
      if (copyTimerRef.current !== undefined) clearTimeout(copyTimerRef.current)
      copyTimerRef.current = setTimeout(() => {
        copyTimerRef.current = undefined
        if (aliveRef.current) setCopiedState('idle')
      }, 2_000)
    }
    const clipboard = typeof navigator !== 'undefined' ? navigator.clipboard : undefined
    if (clipboard && typeof clipboard.writeText === 'function') {
      void clipboard.writeText(url).then(
        () => done(true),
        () => done(false),
      )
    } else {
      done(false)
    }
  }

  const auth = state?.auth
  const authInFlight =
    auth?.phase === 'preparing' || auth?.phase === 'waiting' || auth?.phase === 'exchanging'

  return (
    <div style={{ display: 'grid', gap: '12px' }} data-testid="antigravity-tab">
      {state?.adapterConflict ? (
        <Notice kind="warn">
          {state.adapterConflictMessage || t('agy.accounts.conflictNotice')}
        </Notice>
      ) : null}

      <Card aria-label={t('group.title.antigravity-acp')}>
        <div style={{ display: 'grid', gap: '10px' }}>
          <Row between>
            <Row>
              <StatusDot tone={state?.adapterConflict ? 'warn' : state?.cliInstalled ? 'ok' : 'idle'} />
              <strong>{t('group.title.antigravity-acp')}</strong>
            </Row>
            <Row>
              {state ? (
                <Tag tone={state.cliInstalled ? 'ok' : 'warn'}>
                  {state.cliInstalled ? t('agy.accounts.cliReadyTag') : t('agy.accounts.cliMissingTag')}
                </Tag>
              ) : null}
            </Row>
          </Row>

          <span style={MUTED_STYLE}>{t('agy.intro')}</span>

          {notice ? (
            <Notice kind={notice.kind}>
              <Row between>
                <span>{notice.text}</span>
                {!state && notice.kind === 'error' ? (
                  <Button size="sm" onClick={() => { void refresh() }}>
                    {t('agy.accounts.retry')}
                  </Button>
                ) : null}
              </Row>
            </Notice>
          ) : null}

          <Row>
            <TextInput
              type="text"
              style={{ flex: '1 1 180px', width: 'auto' }}
              placeholder={t('agy.accounts.newAliasPlaceholder')}
              value={newAlias}
              disabled={busy || authInFlight}
              onChange={(e) => setNewAlias(e.target.value)}
            />
            <Button
              variant="primary"
              disabled={busy || authInFlight}
              onClick={() => {
                const alias = newAlias.trim()
                setNewAlias('')
                setShowRtImport(false)
                void runAction(() =>
                  api.agyStartAccountLogin?.({ mode: 'add', ...(alias ? { alias } : {}) }),
                )
              }}
            >
              {t('agy.accounts.addLogin')}
            </Button>
            <Button
              disabled={busy || authInFlight}
              onClick={() => setShowRtImport((open) => !open)}
            >
              {t('agy.accounts.importRt')}
            </Button>
            {state && !state.cliInstalled ? (
              <Button disabled={installingCli} onClick={() => { void handleInstallCli() }}>
                {installingCli ? t('agy.accounts.installingCli') : t('agy.accounts.installCli')}
              </Button>
            ) : null}
          </Row>
        </div>
      </Card>

      {showRtImport && !authInFlight ? (
        <Card aria-label={t('agy.accounts.importRtTitle')}>
          <div style={{ display: 'grid', gap: '8px' }}>
            <strong style={{ fontSize: '12px' }}>{t('agy.accounts.importRtTitle')}</strong>
            <span style={DESC_STYLE}>{t('agy.accounts.importRtHint')}</span>
            <Row>
              <TextInput
                type="password"
                autoComplete="off"
                style={{ flex: '1 1 240px', width: 'auto' }}
                placeholder={t('agy.accounts.importRtPlaceholder')}
                value={refreshTokenInput}
                disabled={busy}
                onChange={(e) => setRefreshTokenInput(e.target.value)}
              />
              <Button
                variant="primary"
                disabled={busy || !refreshTokenInput.trim()}
                onClick={() => {
                  const raw = refreshTokenInput
                  const alias = newAlias.trim()
                  setRefreshTokenInput('')
                  setNewAlias('')
                  setShowRtImport(false)
                  void runAction(
                    () =>
                      api.agyImportAccountRefreshToken?.({
                        mode: 'add',
                        ...(alias ? { alias } : {}),
                        refreshToken: raw,
                      }),
                    { invalidate: true },
                  )
                }}
              >
                {t('agy.accounts.importRtSubmit')}
              </Button>
              <Button
                disabled={busy}
                onClick={() => {
                  setRefreshTokenInput('')
                  setShowRtImport(false)
                }}
              >
                {t('agy.accounts.importRtCancel')}
              </Button>
            </Row>
          </div>
        </Card>
      ) : null}

      {authInFlight ? (
        <Card aria-label={t('agy.accounts.authInProgress')}>
          <div style={{ display: 'grid', gap: '8px' }}>
            <Row between>
              <strong style={{ fontSize: '12px' }}>
                {auth?.message || t('agy.accounts.waitingAuth')}
              </strong>
              <Button
                size="sm"
                disabled={busy}
                onClick={() => {
                  void runAction(() => api.agyCancelAccountLogin?.())
                }}
              >
                {t('agy.accounts.cancelLogin')}
              </Button>
            </Row>

            {auth?.authUrl ? (
              <>
                <CodeBlock>{auth.authUrl}</CodeBlock>
                <Row>
                  <Button
                    size="sm"
                    onClick={() => {
                      copyAuthUrl(auth.authUrl!)
                    }}
                  >
                    {copiedState === 'copied'
                      ? t('agy.accounts.copied')
                      : copiedState === 'failed'
                        ? t('agy.accounts.copyFailed')
                        : t('agy.accounts.copyAuthUrl')}
                  </Button>
                  <a
                    href={auth.authUrl}
                    target="_blank"
                    rel="noopener noreferrer"
                    style={{ fontSize: '12px', fontWeight: 600, textDecoration: 'underline' }}
                  >
                    {t('agy.accounts.openAuthPage')}
                  </a>
                </Row>
              </>
            ) : null}

            <Row>
              <TextInput
                type="text"
                style={{ flex: '1 1 240px', width: 'auto' }}
                placeholder={t('agy.accounts.callbackPlaceholder')}
                value={callbackUrl}
                disabled={busy}
                onChange={(e) => setCallbackUrl(e.target.value)}
              />
              <Button
                variant="primary"
                disabled={busy || !callbackUrl.trim()}
                onClick={() => {
                  const raw = callbackUrl.trim()
                  void runAction(() => api.agySubmitAccountCallback?.(raw))
                }}
              >
                {t('agy.accounts.submitCallback')}
              </Button>
            </Row>
          </div>
        </Card>
      ) : null}

      <div style={{ display: 'grid', gap: '10px' }}>
        {(state?.accounts ?? []).map((account) => {
          const aliasText = displayAccountAlias(account, t)
          return (
            <Card key={account.id} aria-label={aliasText}>
              <div style={{ display: 'grid', gap: '10px' }}>
                <Row between>
                  <Row>
                    <StatusDot tone={account.ready ? 'ok' : 'idle'} />
                    <div style={{ display: 'grid', gap: '2px' }}>
                      <strong>{aliasText}</strong>
                      {account.email ? <span style={MUTED_STYLE}>{account.email}</span> : null}
                    </div>
                  </Row>

                  <Row>
                    {account.system ? <Tag>{t('agy.accounts.systemTag')}</Tag> : null}
                    {account.active ? <Tag tone="ok">{t('agy.accounts.activeTag')}</Tag> : null}
                    <Tag tone={account.ready ? 'ok' : 'warn'}>
                      {account.ready ? t('agy.accounts.readyTag') : t('agy.accounts.notReadyTag')}
                    </Tag>
                  </Row>
                </Row>

                {(!account.active || !account.system) ? (
                  <Row>
                    {!account.active ? (
                      <Button
                        size="sm"
                        variant="primary"
                        disabled={busy}
                        onClick={() => {
                          void runAction(() => api.agyActivateAccount?.(account.id), {
                            invalidate: true,
                          })
                        }}
                      >
                        {t('agy.accounts.useAccount')}
                      </Button>
                    ) : null}
                    {!account.system ? (
                      <>
                        <Button
                          size="sm"
                          disabled={busy || authInFlight}
                          onClick={() => {
                            void runAction(() =>
                              api.agyStartAccountLogin?.({ mode: 'relogin', id: account.id }),
                            )
                          }}
                        >
                          {t('agy.accounts.relogin')}
                        </Button>
                        <ConfirmButton
                          label={t('agy.accounts.delete')}
                          confirmLabel={t('agy.accounts.confirmDelete')}
                          disabled={busy}
                          onConfirm={() => {
                            void runAction(() => api.agyRemoveAccount?.(account.id), {
                              invalidate: true,
                            })
                          }}
                        />
                      </>
                    ) : null}
                  </Row>
                ) : null}

                <AccountQuotaBlock api={api} account={account} active={active} t={t} />
              </div>
            </Card>
          )
        })}
      </div>
    </div>
  )
}
