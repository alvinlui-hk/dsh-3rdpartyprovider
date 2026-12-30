/**
 * 3rdPartyProvider Settings Card (4 tabs: `Providers & Keys` / `Antigravity` / `Models` / `Connection & Advanced`).
 */
import React from 'react'
import { Button, DirtyBar, Notice, SettingsPage, SettingsTabs } from 'dsh-provider-ui'
import type { DshSettingsSectionProps } from 'dsh-provider-ui'
import {
  agyModelHideKey,
  CATALOG_GROUP_IDS,
  canonicalHiddenModels,
  GROUP_IDS,
  matchSettingsNamespace,
  RELAY_GROUP_IDS,
  sameHiddenModels,
  SETTINGS_ENTRY_ID,
} from '../../shared/rpc-contract.js'
import type {
  AccountsResult,
  GroupId,
  GroupStateView,
  ModelsResult,
  SettingsNamespaceLike,
} from '../../shared/rpc-contract.js'
import { formatErrorText, useClientTranslator } from '../i18n.js'
import type { ClientLocaleServiceLike } from '../i18n.js'
import { unwrapEnvelope } from '../remote.js'
import type { ClientContextLike, StarapiClientApi } from '../remote.js'
import {
  AdvancedTab,
  extractAdvancedSettings,
  parseBoundedInt,
  sameAdvancedSettings,
  validateAdvancedDraft,
} from './AdvancedTab.js'
import type { AdvancedSettingsDraft } from './AdvancedTab.js'
import { AntigravityTab } from './AntigravityTab.js'
import { ModelsTab } from './ModelsTab.js'
import { CatalogProvidersTab, ProvidersTab } from './ProvidersTab.js'

interface SettingsDocument {
  writable?: boolean
  namespaces?: SettingsNamespaceLike[]
}

function isMatchingNamespaceId(ns: string | undefined, activeNs: string | null): boolean {
  if (!ns) return true
  if (activeNs && ns === activeNs) return true
  return ns === SETTINGS_ENTRY_ID || ns.endsWith(`:${SETTINGS_ENTRY_ID}`)
}

const DEFAULT_ADVANCED = extractAdvancedSettings(undefined)

type SettingsTabId = 'providers' | 'antigravity' | 'catalog' | 'models' | 'advanced'

export function ThirdPartySettingsCard({
  remote,
  api,
  locale,
}: DshSettingsSectionProps & {
  remote: ClientContextLike['remote']
  api: StarapiClientApi
  locale?: ClientLocaleServiceLike
}) {
  const t = useClientTranslator(locale)
  const [tab, setTab] = React.useState<SettingsTabId>('providers')
  const [groups, setGroups] = React.useState<Partial<Record<GroupId, GroupStateView>>>({})
  const [agyAccounts, setAgyAccounts] = React.useState<AccountsResult | null>(null)
  const [agyModels, setAgyModels] = React.useState<ModelsResult | null>(null)
  const [refreshingStates, setRefreshingStates] = React.useState(false)
  const [statesError, setStatesError] = React.useState<string | null>(null)

  const [matchedNs, setMatchedNs] = React.useState<string | null>(null)
  const [revision, setRevision] = React.useState<number | null>(null)
  const [writable, setWritable] = React.useState(false)
  const [settingsLoaded, setSettingsLoaded] = React.useState(false)

  const [hiddenDraft, setHiddenDraft] = React.useState<string[]>([])
  const [advBaseline, setAdvBaseline] = React.useState<AdvancedSettingsDraft>(DEFAULT_ADVANCED)
  const [advDraft, setAdvDraft] = React.useState<AdvancedSettingsDraft>(DEFAULT_ADVANCED)
  const [saving, setSaving] = React.useState(false)
  const [status, setStatus] = React.useState<{ kind: 'ok' | 'error' | 'busy'; text: string } | null>(null)

  const aliveRef = React.useRef(true)
  const statesReqRef = React.useRef(0)
  const manualStatesReqRef = React.useRef(0)
  const agyModelsReqRef = React.useRef(0)
  const baselineHiddenRef = React.useRef<string[]>([])
  const desiredHiddenRef = React.useRef<string[]>([])
  const hiddenFlushingRef = React.useRef(false)
  const advBaselineRef = React.useRef<AdvancedSettingsDraft>(DEFAULT_ADVANCED)
  const rawRootsRef = React.useRef<Record<string, unknown>>({})
  const rawAgyRef = React.useRef<Record<string, unknown>>({})
  const matchedNsRef = React.useRef<string | null>(null)
  const revisionRef = React.useRef<number | null>(null)
  const writableRef = React.useRef(false)

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  const loadAgyState = React.useCallback(
    async (forceModels = false) => {
      const mReqId = ++agyModelsReqRef.current
      const tasks: Promise<void>[] = []
      if (api.agyListModels) {
        tasks.push(
          api
            .agyListModels(forceModels)
            .then((res) => {
              if (aliveRef.current && mReqId === agyModelsReqRef.current) {
                setAgyModels(res)
              }
            })
            .catch(() => {
              /* ignore optional Antigravity catalog errors on pre-2.2 hosts */
            }),
        )
      }
      if (api.agyListAccounts) {
        tasks.push(
          api
            .agyListAccounts()
            .then((res) => {
              if (aliveRef.current) setAgyAccounts(res)
            })
            .catch(() => {
              /* ignore optional Antigravity accounts errors on pre-2.2 hosts */
            }),
        )
      }
      if (tasks.length > 0) await Promise.all(tasks)
    },
    [api],
  )

  const loadStates = React.useCallback(
    async (manual = false, readAgy = true) => {
      const reqId = ++statesReqRef.current
      if (manual) {
        manualStatesReqRef.current = reqId
        setRefreshingStates(true)
      }
      try {
        const [res] = await Promise.all([api.getAllStates(), readAgy ? loadAgyState(manual) : undefined])
        if (!aliveRef.current || reqId !== statesReqRef.current) return
        setGroups(res.groups)
        setStatesError(null)
      } catch (err) {
        if (aliveRef.current && reqId === statesReqRef.current) {
          setStatesError(formatErrorText(t, err))
        }
      } finally {
        // Background polling may supersede the group snapshot, but it does not own this spinner.
        if (aliveRef.current && manual && reqId === manualStatesReqRef.current) {
          setRefreshingStates(false)
        }
      }
    },
    [api, loadAgyState, t],
  )

  const loadSettings = React.useCallback(async () => {
    if (!remote?.settings?.describe) {
      setSettingsLoaded(true)
      setWritable(false)
      return
    }
    try {
      const doc = unwrapEnvelope(await remote.settings.describe()) as SettingsDocument
      if (!aliveRef.current) return
      const ns = matchSettingsNamespace(doc.namespaces)
      const nsId = typeof ns?.ns === 'string' ? ns.ns : null
      const nextWritable = doc.writable === true && nsId !== null
      const nextRevision = typeof ns?.revision === 'number' ? ns.revision : null

      matchedNsRef.current = nsId
      writableRef.current = nextWritable
      revisionRef.current = nextRevision
      setMatchedNs(nsId)
      setWritable(nextWritable)
      setRevision(nextRevision)
      setSettingsLoaded(true)

      const hidden = canonicalHiddenModels(ns?.value?.hiddenModels)
      const prevBaseline = baselineHiddenRef.current
      baselineHiddenRef.current = hidden
      if (!hiddenFlushingRef.current && sameHiddenModels(desiredHiddenRef.current, prevBaseline)) {
        desiredHiddenRef.current = hidden
        setHiddenDraft(hidden)
      }

      rawRootsRef.current =
        ns?.value?.roots !== null && typeof ns?.value?.roots === 'object' && !Array.isArray(ns.value.roots)
          ? { ...(ns.value.roots as Record<string, unknown>) }
          : {}
      rawAgyRef.current =
        ns?.value?.antigravity !== null && typeof ns?.value?.antigravity === 'object' && !Array.isArray(ns.value.antigravity)
          ? { ...(ns.value.antigravity as Record<string, unknown>) }
          : {}

      const nextAdv = extractAdvancedSettings(ns?.value)
      const prevAdv = advBaselineRef.current
      advBaselineRef.current = nextAdv
      setAdvBaseline(nextAdv)
      setAdvDraft((cur) => (sameAdvancedSettings(cur, prevAdv) ? nextAdv : cur))

      api.setPillConfig({
        enabled: nextAdv.usagePillEnabled,
        pollMinutes: parseBoundedInt(nextAdv.usagePollMinutes, 0, 60) ?? 5,
      })
    } catch (err) {
      if (aliveRef.current) {
        setStatus({ kind: 'error', text: err instanceof Error ? err.message : String(err) })
      }
    }
  }, [remote, api])

  React.useEffect(() => {
    void loadStates(false)
    void loadSettings()
    const offStates = api.subscribeStatesChanged(() => {
      void loadStates(false)
    })
    const offAgyAccount = api.agySubscribeAccountChanged?.(() => {
      void loadAgyState(false)
    })
    const offDocUpdated = remote?.$on?.('settings/document-updated', () => {
      void loadSettings()
      void loadStates(false)
    })
    const offRemote = remote?.$on?.('settings:updated', (ns?: string) => {
      if (isMatchingNamespaceId(ns, matchedNsRef.current)) {
        void loadSettings()
        void loadStates(false)
      }
    })
    return () => {
      offStates()
      offAgyAccount?.()
      offDocUpdated?.()
      offRemote?.()
    }
  }, [api, remote, loadStates, loadAgyState, loadSettings])

  const anyJobRunning = GROUP_IDS.some(
    (id) => groups[id]?.job.running === true || groups[id]?.oauth?.inFlight === true,
  )
  React.useEffect(() => {
    if (!anyJobRunning) return undefined
    const timer = setInterval(() => {
      void loadStates(false)
    }, 1_000)
    return () => clearInterval(timer)
  }, [anyJobRunning, loadStates])

  // The model-spec source (models.dev) loads in the background so opening settings never waits on
  // it. A catalog group reports `specFillPending: undefined` until then; poll briefly until every
  // group has answered, so the "fill specs" button appears once the data is in.
  const specsLoading = CATALOG_GROUP_IDS.some((id) => groups[id]?.specFillPending === undefined)
  React.useEffect(() => {
    if (!specsLoading) return undefined
    const started = Date.now()
    const timer = setInterval(() => {
      if (Date.now() - started > 20_000) {
        clearInterval(timer)
        return
      }
      // Warming Coding Plan specs has no bearing on AGY and must not supersede a live AGY scan.
      void loadStates(false, false)
    }, 500)
    return () => clearInterval(timer)
  }, [specsLoading, loadStates])

  const handleGroupUpdated = React.useCallback((next: GroupStateView) => {
    setGroups((prev) => ({ ...prev, [next.group]: next }))
  }, [])

  const mutateWithRevision = React.useCallback(
    async (
      ns: string,
      ops: Array<{ op: 'set'; path: string[]; value: unknown }>,
      initialRev: number,
    ): Promise<void> => {
      if (!remote?.settings?.mutate) throw new Error(t('settings.noDescribe'))
      try {
        unwrapEnvelope(await remote.settings.mutate(ns, ops, initialRev))
      } catch (err) {
        const doc = unwrapEnvelope(await remote.settings.describe()) as SettingsDocument
        const fresh = matchSettingsNamespace(doc.namespaces)
        if (typeof fresh?.revision === 'number' && fresh.revision !== initialRev) {
          revisionRef.current = fresh.revision
          setRevision(fresh.revision)
          unwrapEnvelope(await remote.settings.mutate(ns, ops, fresh.revision))
          return
        }
        throw err
      }
    },
    [remote, t],
  )

  const flushHiddenModels = React.useCallback(async () => {
    if (hiddenFlushingRef.current) return
    hiddenFlushingRef.current = true
    try {
      let wrote = false
      while (aliveRef.current && !sameHiddenModels(desiredHiddenRef.current, baselineHiddenRef.current)) {
        const ns = matchedNsRef.current
        const rev = revisionRef.current
        if (!writableRef.current || !ns || rev === null) break
        const target = [...desiredHiddenRef.current]
        await mutateWithRevision(ns, [{ op: 'set', path: ['hiddenModels'], value: target }], rev)
        if (!aliveRef.current) return
        baselineHiddenRef.current = target
        wrote = true
        await loadSettings()
      }
      if (aliveRef.current && wrote) {
        try {
          const res = await api.syncVisibility()
          if (aliveRef.current) {
            statesReqRef.current++
            setGroups(res.groups)
            setStatesError(null)
          }
        } catch (err) {
          if (aliveRef.current) setStatus({ kind: 'error', text: formatErrorText(t, err) })
        }
      }
      if (aliveRef.current) {
        api.notifyStatesChanged()
      }
    } catch (err) {
      if (aliveRef.current) {
        setStatus({ kind: 'error', text: err instanceof Error ? err.message : String(err) })
        await loadSettings()
      }
    } finally {
      hiddenFlushingRef.current = false
    }
  }, [api, loadSettings, mutateWithRevision, t])

  const applyHiddenModelsImmediate = (next: string[]) => {
    const canonical = canonicalHiddenModels(next)
    desiredHiddenRef.current = canonical
    setHiddenDraft(canonical)
    void flushHiddenModels()
  }

  const toggleModel = (hideKey: string) => {
    const set = new Set(desiredHiddenRef.current)
    if (set.has(hideKey)) set.delete(hideKey)
    else set.add(hideKey)
    applyHiddenModelsImmediate([...set])
  }

  const selectAllModels = (visibleIds: readonly string[]) => {
    const set = new Set(desiredHiddenRef.current)
    for (const id of visibleIds) set.delete(id)
    applyHiddenModelsImmediate([...set])
  }

  const selectNoneModels = (visibleIds: readonly string[]) => {
    const set = new Set(desiredHiddenRef.current)
    for (const id of visibleIds) set.add(id)
    applyHiddenModelsImmediate([...set])
  }

  const advDirty = !sameAdvancedSettings(advDraft, advBaseline)
  const advValid = validateAdvancedDraft(advDraft)

  const saveAdvanced = async () => {
    const ns = matchedNs ?? matchedNsRef.current
    const rev = revisionRef.current ?? revision
    if (!advDirty || !advValid || !writable || !ns || rev === null || saving) return

    const pollParsed = parseBoundedInt(advDraft.usagePollMinutes, 0, 60)
    const timeoutParsed = parseBoundedInt(advDraft.probeTimeoutMs, 5_000, 120_000)
    const budgetParsed = parseBoundedInt(advDraft.probeBudgetMs, 15_000, 600_000)
    const idleParsed = parseBoundedInt(advDraft.antigravity.idleRecycleMs, 0, 3_600_000)
    const graceParsed = parseBoundedInt(advDraft.antigravity.cancelGraceMs, 0, 60_000)
    if (
      pollParsed === undefined
      || timeoutParsed === undefined
      || budgetParsed === undefined
      || idleParsed === undefined
      || graceParsed === undefined
    ) {
      return
    }

    const nextRoots = {
      claude: advDraft.roots.claude.trim(),
      codex: advDraft.roots.codex.trim(),
      'rc-claude': advDraft.roots['rc-claude'].trim(),
      'rc-codex': advDraft.roots['rc-codex'].trim(),
    }
    const mergedRoots = {
      ...rawRootsRef.current,
      ...nextRoots,
    }

    const nextAgy = {
      proxyUrl: advDraft.antigravity.proxyUrl.trim(),
      agyCliPath: advDraft.antigravity.agyCliPath.trim(),
      resumeSessions: advDraft.antigravity.resumeSessions,
      idleRecycleMs: idleParsed,
      cancelGraceMs: graceParsed,
    }
    const mergedAgy = {
      ...rawAgyRef.current,
      ...nextAgy,
    }

    const agyChanged =
      advDraft.antigravity.proxyUrl.trim() !== advBaseline.antigravity.proxyUrl.trim()
      || advDraft.antigravity.agyCliPath.trim() !== advBaseline.antigravity.agyCliPath.trim()
      || advDraft.antigravity.resumeSessions !== advBaseline.antigravity.resumeSessions
      || advDraft.antigravity.idleRecycleMs.trim() !== advBaseline.antigravity.idleRecycleMs.trim()
      || advDraft.antigravity.cancelGraceMs.trim() !== advBaseline.antigravity.cancelGraceMs.trim()

    const ops: Array<{ op: 'set'; path: string[]; value: unknown }> = [
      { op: 'set', path: ['roots'], value: mergedRoots },
      { op: 'set', path: ['baseURL'], value: '' },
      { op: 'set', path: ['usagePillEnabled'], value: advDraft.usagePillEnabled },
      { op: 'set', path: ['usagePollMinutes'], value: pollParsed },
      { op: 'set', path: ['probeTimeoutMs'], value: timeoutParsed },
      { op: 'set', path: ['probeBudgetMs'], value: budgetParsed },
      ...(agyChanged ? [{ op: 'set' as const, path: ['antigravity'], value: mergedAgy }] : []),
    ]

    setSaving(true)
    setStatus({ kind: 'busy', text: t('settings.saving') })
    try {
      await mutateWithRevision(ns, ops, rev)
      if (!aliveRef.current) return
      const normalized: AdvancedSettingsDraft = {
        roots: nextRoots,
        usagePillEnabled: advDraft.usagePillEnabled,
        usagePollMinutes: String(pollParsed),
        probeTimeoutMs: String(timeoutParsed),
        probeBudgetMs: String(budgetParsed),
        antigravity: {
          proxyUrl: nextAgy.proxyUrl,
          agyCliPath: nextAgy.agyCliPath,
          resumeSessions: nextAgy.resumeSessions,
          idleRecycleMs: String(idleParsed),
          cancelGraceMs: String(graceParsed),
        },
      }
      advBaselineRef.current = normalized
      setAdvBaseline(normalized)
      setAdvDraft(normalized)
      api.setPillConfig({ enabled: normalized.usagePillEnabled, pollMinutes: pollParsed })
      api.notifyStatesChanged({ invalidateGateway: 'all' })
      setStatus({ kind: 'ok', text: t('settings.saved') })
      let synced = false
      try {
        const res = await api.syncVisibility()
        if (aliveRef.current) {
          statesReqRef.current++
          setGroups(res.groups)
          setStatesError(null)
          synced = true
        }
      } catch (err) {
        if (aliveRef.current) setStatus({ kind: 'error', text: formatErrorText(t, err) })
      }
      if (agyChanged) {
        void loadAgyState(false)
      }
      if (!aliveRef.current) return
      await loadSettings()
      if (!synced) await loadStates(false)
    } catch (err) {
      if (aliveRef.current) {
        setStatus({ kind: 'error', text: err instanceof Error ? err.message : String(err) })
        await loadSettings()
      }
    } finally {
      if (aliveRef.current) setSaving(false)
    }
  }

  const providersConfigured =
    RELAY_GROUP_IDS.filter((id) => groups[id]?.configured).length + (groups['grok-xai']?.configured ? 1 : 0)
  const catalogConfigured = CATALOG_GROUP_IDS.filter((id) => groups[id]?.configured).length
  const readyAgyAccounts = (agyAccounts?.accounts ?? []).filter((a) => a.ready).length
  const visibleRelayAndGrokModels = GROUP_IDS.reduce((acc, id) => {
    const g = groups[id]
    if (!g?.configured) return acc
    return acc + g.models.filter((m) => !hiddenDraft.includes(m.hideKey)).length
  }, 0)
  const visibleAgyModels = (agyModels?.models ?? []).filter(
    (m) => !hiddenDraft.includes(m.hideKey ?? agyModelHideKey(m.id)),
  ).length
  const totalVisibleModels = visibleRelayAndGrokModels + visibleAgyModels

  return (
    <SettingsPage
      className="thirdparty-settings-card"
      title={t('settings.title')}
      description={t('settings.subtitle')}
      actions={
        <Button size="sm" disabled={refreshingStates} onClick={() => { void loadStates(true) }}>
          {refreshingStates ? t('models.refreshing') : t('action.refreshAll')}
        </Button>
      }
    >
      <SettingsTabs<SettingsTabId>
        value={tab}
        onChange={setTab}
        ariaLabel={t('settings.tablist')}
        tabs={[
        {
          id: 'providers',
          label: `${t('settings.tab.providers')}${providersConfigured > 0 ? ` (${providersConfigured})` : ''}`,
          keepMounted: true,
          content: (
            <>
              {statesError ? <Notice kind="error">{statesError}</Notice> : null}
              <ProvidersTab
                groups={groups}
                api={api}
                active={tab === 'providers'}
                onGroupUpdated={handleGroupUpdated}
                t={t}
              />
            </>
          ),
        },
        {
          id: 'antigravity',
          label: `${t('settings.tab.antigravity')}${readyAgyAccounts > 0 ? ` (${readyAgyAccounts})` : ''}`,
          keepMounted: true,
          content: (
            <AntigravityTab
              api={api}
              active={tab === 'antigravity'}
              initialState={agyAccounts}
              onAccountsUpdated={setAgyAccounts}
              t={t}
            />
          ),
        },
        {
          id: 'catalog',
          label: `${t('settings.tab.catalog')}${catalogConfigured > 0 ? ` (${catalogConfigured})` : ''}`,
          keepMounted: true,
          content: (
            <>
              {statesError ? <Notice kind="error">{statesError}</Notice> : null}
              <CatalogProvidersTab
                groups={groups}
                api={api}
                active={tab === 'catalog'}
                onGroupUpdated={handleGroupUpdated}
                t={t}
              />
            </>
          ),
        },
        {
          id: 'models',
          label: `${t('settings.tab.models')}${totalVisibleModels > 0 ? ` (${totalVisibleModels})` : ''}`,
          keepMounted: true,
          content: (
            <>
              {statesError ? <Notice kind="error">{statesError}</Notice> : null}
              {settingsLoaded && !writable ? <Notice kind="warn">{t('settings.readonly')}</Notice> : null}
              <ModelsTab
                groups={groups}
                agyModels={agyModels}
                hiddenModels={hiddenDraft}
                disabled={!writable}
                refreshing={refreshingStates}
                onToggle={toggleModel}
                onSelectAll={selectAllModels}
                onSelectNone={selectNoneModels}
                onRefresh={() => { void loadStates(true) }}
                api={api}
                t={t}
              />
            </>
          ),
        },
        {
          id: 'advanced',
          label: t('settings.tab.advanced'),
          keepMounted: true,
          content: (
            <>
              {status ? <Notice kind={status.kind}>{status.text}</Notice> : null}
              {settingsLoaded && !writable ? <Notice kind="warn">{t('settings.readonly')}</Notice> : null}
              <AdvancedTab
                draft={advDraft}
                disabled={!writable || saving}
                onChange={setAdvDraft}
                api={api}
                active={tab === 'advanced'}
                t={t}
              />
              <DirtyBar
                dirty={advDirty}
                saving={saving}
                disabled={!(advValid && writable)}
                saveLabel={t('settings.saveAdvanced')}
                savingLabel={t('settings.saving')}
                discardLabel={t('settings.discard')}
                onSave={() => { void saveAdvanced() }}
                onDiscard={() => setAdvDraft(advBaseline)}
              />
            </>
          ),
        },
        ]}
      />
    </SettingsPage>
  )
}
