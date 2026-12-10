/**
 * "Models" tab: searchable grouped `ModelList` with live `hiddenModels` switches
 * (covering StarAPI, RC, Grok xAI, and Google Antigravity ACP) plus a built-in
 * "Quick test call" card verifying live DSH LLM routes.
 */
import React from 'react'
import {
  Button,
  Card,
  Field,
  ModelList,
  Notice,
  Row,
  Select,
} from 'dsh-provider-ui'
import type { ModelListItem } from 'dsh-provider-ui'
import {
  AGY_HIDDEN_PREFIX,
  AGY_PROVIDER_ID,
  agyModelHideKey,
  EFFORT_ORDER,
  GROUP_IDS,
  GROUP_META,
} from '../../shared/rpc-contract.js'
import type {
  GroupId,
  GroupModelView,
  GroupStateView,
  ModelRowView,
  ModelsResult,
  TestGroupId,
  TestModelResult,
} from '../../shared/rpc-contract.js'
import { createStaticTranslator, formatErrorText, formatTokens, formatUsdPerMillion } from '../i18n.js'
import type { TranslateFn } from '../i18n.js'
import type { StarapiClientApi } from '../remote.js'

const DEFAULT_T = createStaticTranslator('zh')

function effectiveContextTokens(model: GroupModelView): number | null {
  if (typeof model.contextWindow === 'number') return model.contextWindow
  if (model.group === 'claude' || model.group === 'rc-claude') return 1_000_000
  return null
}

interface QuickTestModelOption {
  id: string
  hideKey: string
  efforts: readonly string[]
}

function QuickTestCard({
  groups,
  agyModels,
  hiddenModels,
  api,
  t,
}: {
  groups: Partial<Record<GroupId, GroupStateView>>
  agyModels?: ModelsResult | null
  hiddenModels: readonly string[]
  api: StarapiClientApi
  t: TranslateFn
}) {
  const hiddenSet = React.useMemo(() => new Set(hiddenModels), [hiddenModels])

  const visibleAgyModels: QuickTestModelOption[] = React.useMemo(() => {
    if (!agyModels || agyModels.adapterConflict) return []
    return agyModels.models
      .map((m) => ({
        id: m.id,
        hideKey: m.hideKey ?? agyModelHideKey(m.id),
        efforts: m.efforts ?? [],
      }))
      .filter((m) => !hiddenSet.has(m.hideKey))
  }, [agyModels, hiddenSet])

  const activeGroups = React.useMemo(() => {
    const out: TestGroupId[] = GROUP_IDS.filter((id) => {
      const g = groups[id]
      if (!g?.configured || g.job.running) return false
      return g.models.some((m) => !hiddenSet.has(m.hideKey))
    })
    if (visibleAgyModels.length > 0) {
      out.push(AGY_PROVIDER_ID)
    }
    return out
  }, [groups, hiddenSet, visibleAgyModels])

  const [selectedGroup, setSelectedGroup] = React.useState<TestGroupId>('claude')
  const [selectedModel, setSelectedModel] = React.useState('')
  const [selectedEffort, setSelectedEffort] = React.useState('')
  const [testing, setTesting] = React.useState(false)
  const [result, setResult] = React.useState<TestModelResult | null>(null)
  const [errorText, setErrorText] = React.useState<string | null>(null)
  const aliveRef = React.useRef(true)

  React.useEffect(() => {
    aliveRef.current = true
    return () => {
      aliveRef.current = false
    }
  }, [])

  React.useEffect(() => {
    if (activeGroups.length > 0 && !activeGroups.includes(selectedGroup)) {
      setSelectedGroup(activeGroups[0]!)
    }
  }, [activeGroups, selectedGroup])

  const groupModels: QuickTestModelOption[] = React.useMemo(() => {
    if (selectedGroup === AGY_PROVIDER_ID) return visibleAgyModels
    return (groups[selectedGroup]?.models ?? [])
      .filter((m) => !hiddenSet.has(m.hideKey))
      .map((m) => ({ id: m.id, hideKey: m.hideKey, efforts: m.efforts }))
  }, [groups, selectedGroup, hiddenSet, visibleAgyModels])

  React.useEffect(() => {
    if (groupModels.length > 0 && !groupModels.some((m) => m.id === selectedModel)) {
      setSelectedModel(groupModels[0]!.id)
    }
  }, [groupModels, selectedModel])

  const currentModelObj = groupModels.find((m) => m.id === selectedModel)
  const availableEfforts = React.useMemo(
    () => EFFORT_ORDER.filter((lvl) => (currentModelObj?.efforts ?? []).includes(lvl)),
    [currentModelObj],
  )

  React.useEffect(() => {
    if (selectedEffort !== '' && !(availableEfforts as readonly string[]).includes(selectedEffort)) {
      setSelectedEffort('')
    }
  }, [selectedEffort, availableEfforts])

  if (activeGroups.length === 0) return null

  const usesModelDefaultEffort =
    selectedGroup === AGY_PROVIDER_ID
    || GROUP_META[selectedGroup].authKind === 'oauth'
    || GROUP_META[selectedGroup].authKind === 'catalog-key'

  const runTest = async () => {
    if (!selectedModel || testing) return
    setTesting(true)
    setErrorText(null)
    setResult(null)
    try {
      const res = await api.testModel({
        group: selectedGroup,
        model: selectedModel,
        ...(selectedEffort ? { effort: selectedEffort } : {}),
      })
      if (aliveRef.current) setResult(res)
    } catch (err) {
      if (aliveRef.current) {
        const label =
          selectedGroup === AGY_PROVIDER_ID ? 'Antigravity' : GROUP_META[selectedGroup].relayLabel
        setErrorText(formatErrorText(t, err, label))
      }
    } finally {
      if (aliveRef.current) setTesting(false)
    }
  }

  return (
    <Card aria-label={t('test.title')}>
      <div style={{ display: 'grid', gap: '10px' }}>
        <div style={{ display: 'grid', gap: '2px' }}>
          <strong>{t('test.title')}</strong>
          <span className="dpui-muted">{t('test.desc')}</span>
        </div>

        <div
          style={{
            display: 'grid',
            gridTemplateColumns: 'repeat(auto-fit, minmax(170px, 1fr))',
            gap: '8px',
            alignItems: 'end',
          }}
        >
          <Field label={t('test.groupLabel')} htmlFor="starapi-test-group">
            <Select
              id="starapi-test-group"
              disabled={testing}
              value={selectedGroup}
              onChange={(e) => {
                setSelectedGroup(e.target.value as TestGroupId)
                setResult(null)
                setErrorText(null)
              }}
            >
              {activeGroups.map((id) => (
                <option key={id} value={id}>
                  {t(`group.title.${id}`)}
                </option>
              ))}
            </Select>
          </Field>

          <Field label={t('test.modelLabel')} htmlFor="starapi-test-model">
            <Select
              id="starapi-test-model"
              disabled={testing}
              value={selectedModel}
              onChange={(e) => {
                setSelectedModel(e.target.value)
                setResult(null)
                setErrorText(null)
              }}
            >
              {groupModels.map((m) => (
                <option key={m.id} value={m.id}>
                  {m.id}
                </option>
              ))}
            </Select>
          </Field>

          <Field label={t('test.effortLabel')} htmlFor="starapi-test-effort">
            <Select
              id="starapi-test-effort"
              disabled={testing}
              value={selectedEffort}
              onChange={(e) => setSelectedEffort(e.target.value)}
            >
              <option value="">
                {usesModelDefaultEffort ? t('test.modelDefaultEffort') : t('test.defaultEffort')}
              </option>
              {availableEfforts.map((lvl) => (
                <option key={lvl} value={lvl}>
                  {t(`effort.${lvl}`)}
                </option>
              ))}
            </Select>
          </Field>
        </div>

        <Row>
          <Button variant="primary" disabled={testing || !selectedModel} onClick={() => { void runTest() }}>
            {testing ? t('test.running') : t('test.run')}
          </Button>
        </Row>

        {errorText ? <Notice kind="error">{errorText}</Notice> : null}
        {result ? (
          result.passed ? (
            <Notice kind="ok">
              {t('test.ok', {
                model: result.model,
                effort: result.effort ? t(`effort.${result.effort}`) : '—',
                ms: result.ms,
                thought: result.thought ? t('test.thought') : t('test.noThought'),
                text: result.text || 'ok',
              })}
            </Notice>
          ) : (
            <Notice kind="error">
              {t('test.fail', {
                model: result.model,
                message: result.failure?.message ?? result.failure?.code ?? 'failed',
              })}
            </Notice>
          )
        ) : null}
      </div>
    </Card>
  )
}

/** v2.0.1: human-readable per-group `lastSync` line; `problem` marks outcomes the user must act on. */
export function syncStatusText(
  t: TranslateFn,
  record: GroupStateView['lastSync'],
): { text: string; problem: boolean } {
  if (!record) return { text: t('models.sync.pending'), problem: false }
  switch (record.outcome) {
    case 'written':
      return { text: t('models.sync.written'), problem: false }
    case 'unchanged':
      return { text: t('models.sync.unchanged'), problem: false }
    case 'removed':
      return { text: t('models.sync.removed'), problem: false }
    case 'failed':
      return { text: t('models.sync.failed', { error: record.error ?? '' }), problem: true }
    case 'skipped:repair': {
      const reasons = (record.detail ?? '')
        .split(',')
        .map((r) => r.trim())
        .filter(Boolean)
        .map((r) => t(`reason.${r}`))
        .join(t('repair.sep'))
      return { text: t('models.sync.skippedRepair', { reasons }), problem: true }
    }
    case 'skipped:running':
      return { text: t('models.sync.skippedRunning'), problem: true }
    case 'skipped:no-editor':
      return { text: t('models.sync.skippedNoEditor'), problem: true }
    case 'skipped:catalog-protected':
      return { text: t('models.sync.skippedCatalogProtected'), problem: true }
    default:
      return { text: t('models.sync.pending'), problem: false }
  }
}

export function ModelsTab({
  groups,
  agyModels,
  hiddenModels,
  disabled,
  refreshing,
  onToggle,
  onSelectAll,
  onSelectNone,
  onRefresh,
  api,
  t = DEFAULT_T,
}: {
  groups: Partial<Record<GroupId, GroupStateView>>
  agyModels?: ModelsResult | null
  hiddenModels: readonly string[]
  disabled: boolean
  refreshing: boolean
  onToggle: (hideKey: string) => void
  onSelectAll: (visibleHideKeys: readonly string[]) => void
  onSelectNone: (visibleHideKeys: readonly string[]) => void
  onRefresh: () => void
  api?: StarapiClientApi
  t?: TranslateFn
}) {
  const hiddenSet = new Set(hiddenModels)
  const items: ModelListItem[] = []

  for (const groupId of GROUP_IDS) {
    const groupState = groups[groupId]
    if (!groupState?.configured) continue
    const groupTitle = t(`group.title.${groupId}`)
    for (const model of groupState.models) {
      const effortsText = EFFORT_ORDER.filter((lvl) => model.efforts.includes(lvl))
        .map((lvl) => t(`effort.${lvl}`))
        .join(' · ')
      const ctxTokens = formatTokens(effectiveContextTokens(model))
      const maxOutTokens = formatTokens(model.maxTokens)

      const metaParts: string[] = [t('models.contextMeta', { value: ctxTokens })]
      if (model.maxTokens !== null) {
        metaParts.push(t('models.maxOutMeta', { value: maxOutTokens }))
      } else if (model.pricing && (model.pricing.input !== undefined || model.pricing.output !== undefined)) {
        metaParts.push(
          t('models.priceMeta', {
            input: formatUsdPerMillion(model.pricing.input),
            output: formatUsdPerMillion(model.pricing.output),
          }),
        )
      }
      if (effortsText) {
        metaParts.push(t('models.effortsMeta', { value: effortsText }))
      } else if (model.effortsDisabled) {
        const fixedText = model.id.includes('non-reasoning')
          ? t('models.reasoningNone')
          : t('models.reasoningFixed')
        metaParts.push(t('models.effortsMeta', { value: fixedText }))
      }

      const titleLines: string[] = [`${groupTitle} · ${model.name ? `${model.name} (${model.id})` : model.id}`]
      if (model.pricing) {
        if (model.pricing.cachedInput !== undefined) {
          titleLines.push(t('models.cachedPriceTitle', { price: formatUsdPerMillion(model.pricing.cachedInput) }))
        }
        if (
          model.pricing.longContextThreshold !== undefined
          && (model.pricing.longContextInput !== undefined || model.pricing.longContextOutput !== undefined)
        ) {
          titleLines.push(
            t('models.longCtxPriceTitle', {
              threshold: formatTokens(model.pricing.longContextThreshold),
              input: formatUsdPerMillion(model.pricing.longContextInput),
              output: formatUsdPerMillion(model.pricing.longContextOutput),
            }),
          )
        }
      }

      items.push({
        id: model.hideKey,
        name: model.name ? `${model.name} (${model.id})` : model.id,
        group: groupTitle,
        enabled: !hiddenSet.has(model.hideKey),
        title: titleLines.join('\n'),
        ...(model.verified === false
          ? {
              badges: [
                {
                  label: model.reason ? `${t('models.unverifiedTag')} (${model.reason})` : t('models.unverifiedTag'),
                  tone: 'warn' as const,
                },
              ],
            }
          : {}),
        meta: metaParts,
      })
    }
  }

  // v2.2.0: Google Antigravity (ACP) models + any hidden `antigravity-acp/*` keys not in current catalog
  const agyCatalogRows: Array<ModelRowView & { inCatalog: boolean; hideKey: string }> = []
  const knownAgyHideKeys = new Set<string>()
  for (const m of agyModels?.models ?? []) {
    const hideKey = m.hideKey ?? agyModelHideKey(m.id)
    knownAgyHideKeys.add(hideKey)
    agyCatalogRows.push({ ...m, hideKey, inCatalog: true })
  }
  for (const rawHidden of hiddenModels) {
    if (rawHidden.startsWith(AGY_HIDDEN_PREFIX) && !knownAgyHideKeys.has(rawHidden)) {
      const bareId = rawHidden.slice(AGY_HIDDEN_PREFIX.length)
      if (bareId) {
        agyCatalogRows.push({ id: bareId, name: bareId, hideKey: rawHidden, inCatalog: false })
      }
    }
  }

  if (agyCatalogRows.length > 0) {
    const agyGroupTitle = t(`group.title.${AGY_PROVIDER_ID}`)
    for (const row of agyCatalogRows) {
      const rowEfforts = row.efforts ?? []
      const effortsText = EFFORT_ORDER.filter((lvl) => rowEfforts.includes(lvl))
        .map((lvl) => t(`effort.${lvl}`))
        .join(' · ')
      const metaParts: string[] = []
      if (row.inCatalog) {
        metaParts.push(t('models.contextMeta', { value: formatTokens(row.contextWindow ?? null) }))
        if (effortsText) {
          metaParts.push(t('models.effortsMeta', { value: effortsText }))
        } else if (row.effortsDisabled) {
          metaParts.push(t('models.effortsMeta', { value: t('models.reasoningFixed') }))
        }
      } else {
        metaParts.push(t('agy.models.notInCatalog'))
      }

      const displayName = row.name && row.name !== row.id ? `${row.name} (${row.id})` : row.id
      items.push({
        id: row.hideKey,
        name: displayName,
        group: agyGroupTitle,
        enabled: !hiddenSet.has(row.hideKey),
        title: row.inCatalog
          ? `${agyGroupTitle} · ${displayName}`
          : `${agyGroupTitle} · ${row.id} · ${t('agy.models.notInCatalog')}`,
        ...(!row.inCatalog
          ? {
              badges: [{ label: t('agy.models.notInCatalog'), tone: 'warn' as const }],
            }
          : {}),
        meta: metaParts,
      })
    }
  }

  const hiddenCount = items.filter((item) => !item.enabled).length
  const syncRows: Array<{ id: string; text: string; problem: boolean }> = GROUP_IDS.filter(
    (id) => groups[id]?.configured,
  ).map((id) => ({
    id,
    ...syncStatusText(t, groups[id]?.lastSync),
  }))

  if (agyModels && (agyModels.adapterConflict || agyModels.status === 'error' || agyCatalogRows.length > 0)) {
    const totalAgy = agyModels.models.length
    const visibleAgy = agyModels.models.filter(
      (m) => !hiddenSet.has(m.hideKey ?? agyModelHideKey(m.id)),
    ).length
    if (agyModels.adapterConflict) {
      syncRows.push({
        id: AGY_PROVIDER_ID,
        text: t('agy.models.syncConflict'),
        problem: true,
      })
    } else if (agyModels.status === 'error' && agyModels.message) {
      syncRows.push({
        id: AGY_PROVIDER_ID,
        text: t('models.sync.failed', { error: agyModels.message }),
        problem: true,
      })
    } else if (totalAgy > 0 && visibleAgy === 0) {
      syncRows.push({
        id: AGY_PROVIDER_ID,
        text: t('agy.models.syncAllHidden'),
        problem: false,
      })
    } else if (totalAgy > 0) {
      syncRows.push({
        id: AGY_PROVIDER_ID,
        text: t('agy.models.syncActive', { visible: visibleAgy, total: totalAgy }),
        problem: false,
      })
    }
  }

  return (
    <div style={{ display: 'grid', gap: '14px' }}>
      {syncRows.length > 0 ? (
        <div
          role="status"
          aria-live="polite"
          data-testid="starapi-sync-status"
          style={{ display: 'grid', gap: '2px', fontSize: '12px' }}
        >
          {syncRows.map((row) => (
            <span
              key={row.id}
              data-sync-problem={row.problem ? 'true' : 'false'}
              className={row.problem ? undefined : 'dpui-muted'}
              style={row.problem ? { color: 'var(--dpui-warn, #c2410c)' } : undefined}
            >
              {t(`group.title.${row.id}`)} · {row.text}
            </span>
          ))}
        </div>
      ) : null}

      <ModelList
        items={items}
        disabled={disabled}
        searchable={items.length > 0}
        hint={t('models.hint')}
        emptyText={t('models.empty')}
        noMatchText={t('models.noMatch')}
        clearSearchLabel={t('models.clearSearch')}
        searchPlaceholder={t('models.searchPlaceholder')}
        onRefresh={onRefresh}
        refreshing={refreshing}
        refreshLabel={t('models.refresh')}
        refreshingLabel={t('models.refreshing')}
        onToggle={(id) => onToggle(id)}
        onSelectAll={onSelectAll}
        onSelectNone={onSelectNone}
        selectAllLabel={t('models.selectAll')}
        selectNoneLabel={t('models.selectNone')}
        warning={items.length > 0 && hiddenCount === items.length ? t('models.allHiddenWarn') : undefined}
      />

      {api ? (
        <QuickTestCard
          groups={groups}
          agyModels={agyModels}
          hiddenModels={hiddenModels}
          api={api}
          t={t}
        />
      ) : null}
    </div>
  )
}
