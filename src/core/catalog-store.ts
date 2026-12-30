/**
 * Persistent detected-model catalog per group.
 * Keeps full probed `BuiltModelEntry[]` and preserved profile fields so toggling
 * `hiddenModels` (including hiding 100% of a group's models and re-enabling later)
 * never loses probed capabilities or requires a paid re-probe.
 */
import { join } from 'node:path'
import { GROUP_IDS, isGroupId } from '../shared/rpc-contract.js'
import type { ConnectReportView, GroupId } from '../shared/rpc-contract.js'
import { readJsonIfExistsSync, writeAtomicJsonSync } from '../storage/atomic-json.js'
import type { BuiltModelEntry, StoredModelLike, StoredProviderProfile } from './families.js'

export interface StoredGroupCatalog {
  models: StoredModelLike[]
  preservedProfile?: StoredProviderProfile
  report: ConnectReportView | null
  updatedAt: number
}

interface PersistedCatalogFile {
  version: 1
  groups: Partial<Record<GroupId, StoredGroupCatalog>>
}

function stripModelsFromProfile(profile: StoredProviderProfile | undefined): StoredProviderProfile | undefined {
  if (!profile || typeof profile !== 'object') return undefined
  const copy: StoredProviderProfile = { ...profile }
  delete copy.models
  return copy
}

/** Keep only locally measured facts that still match the live route through profile reconciliation. */
function catalogModelFromProfile(live: StoredModelLike, cached?: StoredModelLike): StoredModelLike {
  if (live === null || typeof live !== 'object') return live
  const { relayProbe: _ignore, ...model } = live
  const previousFacts = cached?.relayProbe
  const relayProbe = cached && previousFacts && {
    ...(live.maxTokens === cached.maxTokens && previousFacts.cap !== undefined ? { cap: previousFacts.cap } : {}),
    ...(JSON.stringify(live.reasoningEfforts) === JSON.stringify(cached.reasoningEfforts)
      ? { off: previousFacts.off, xhigh: previousFacts.xhigh, max: previousFacts.max }
      : {}),
  }
  return {
    ...(cached?.pricing ? { pricing: cached.pricing } : {}),
    ...model,
    ...(relayProbe && Object.values(relayProbe).some((value) => value !== undefined) ? { relayProbe } : {}),
  }
}

export class CatalogStore {
  private readonly _filePath: string | null
  private readonly _groups = new Map<GroupId, StoredGroupCatalog>()

  constructor(cacheDir: string | null) {
    this._filePath = cacheDir ? join(cacheDir, 'catalog-v1.json') : null
    if (this._filePath) {
      const loaded = readJsonIfExistsSync<PersistedCatalogFile>(this._filePath)
      if (loaded?.version === 1 && loaded.groups && typeof loaded.groups === 'object') {
        for (const id of GROUP_IDS) {
          const item = loaded.groups[id]
          if (item && isGroupId(id) && Array.isArray(item.models)) {
            this._groups.set(id, {
              models: item.models,
              ...(item.preservedProfile ? { preservedProfile: item.preservedProfile } : {}),
              report: item.report ?? null,
              updatedAt: typeof item.updatedAt === 'number' ? item.updatedAt : Date.now(),
            })
          }
        }
      }
    }
  }

  get(group: GroupId): StoredGroupCatalog | undefined {
    return this._groups.get(group)
  }

  setConnected(
    group: GroupId,
    models: readonly BuiltModelEntry[],
    report: ConnectReportView,
    existingProfile?: StoredProviderProfile,
  ): void {
    const prev = this._groups.get(group)
    const preserved = stripModelsFromProfile(existingProfile ?? prev?.preservedProfile)
    this._groups.set(group, {
      models: models.map((m) => ({ ...m })),
      ...(preserved ? { preservedProfile: preserved } : {}),
      report,
      updatedAt: Date.now(),
    })
    this.flush()
  }

  preserveProfile(group: GroupId, profile: StoredProviderProfile | undefined): void {
    const current = this._groups.get(group)
    if (!current || !profile) return
    const preserved = stripModelsFromProfile(profile)
    if (!preserved) return
    current.preservedProfile = preserved
    this.flush()
  }

  clearReport(group: GroupId): void {
    const current = this._groups.get(group)
    if (!current) return
    current.report = null
    this.flush()
  }

  /**
   * Merge an existing `llm-pi-ai` profile's models into the catalog if not yet recorded
   * (e.g. seamlessly upgrading from v1.3.x without re-probing).
   */
  /**
   * Permanently forget models. Hiding keeps them here so they can be shown again; an explicit prune
   * must drop them, otherwise `hydrateFromProfile` would keep resurrecting them in the UI.
   */
  removeModels(group: GroupId, ids: readonly string[]): number {
    const existing = this._groups.get(group)
    if (!existing || ids.length === 0) return 0
    const target = new Set(ids)
    const kept = existing.models.filter((m) => !(typeof m?.id === 'string' && target.has(m.id)))
    const removed = existing.models.length - kept.length
    if (removed === 0) return 0
    existing.models = kept
    if (existing.report) {
      existing.report = {
        ...existing.report,
        models: existing.report.models.filter((m) => !target.has(m.id)),
      }
    }
    existing.updatedAt = Date.now()
    this.flush()
    return removed
  }

  hydrateFromProfile(group: GroupId, profile: StoredProviderProfile | undefined): StoredModelLike[] {
    const profileModels = Array.isArray(profile?.models) ? profile.models : []
    const existing = this._groups.get(group)
    if (!existing) {
      if (profileModels.length === 0) return []
      const preserved = stripModelsFromProfile(profile)
      const models = profileModels.map((m) => catalogModelFromProfile(m))
      this._groups.set(group, {
        models,
        ...(preserved ? { preservedProfile: preserved } : {}),
        report: null,
        updatedAt: Date.now(),
      })
      this.flush()
      return models
    }

    if (profileModels.length === 0) {
      return existing.models
    }

    // Keep catalog order & any hidden models while refreshing/adding models present in live profile.
    const liveById = new Map<string, StoredModelLike>()
    for (const m of profileModels) {
      if (typeof m?.id === 'string' && m.id) liveById.set(m.id, m)
    }
    const merged: StoredModelLike[] = []
    const seen = new Set<string>()
    for (const m of existing.models) {
      const id = typeof m?.id === 'string' ? m.id : ''
      if (!id) continue
      seen.add(id)
      const live = liveById.get(id)
      merged.push(live ? catalogModelFromProfile(live, m) : m)
    }
    let added = false
    for (const [id, m] of liveById) {
      if (!seen.has(id)) {
        merged.push(catalogModelFromProfile(m))
        added = true
      }
    }
    const nextPreserved = stripModelsFromProfile(profile)
    const modelsChanged = added || JSON.stringify(merged) !== JSON.stringify(existing.models)
    const preservedChanged =
      nextPreserved !== undefined && JSON.stringify(nextPreserved) !== JSON.stringify(existing.preservedProfile)
    if (modelsChanged || preservedChanged) {
      existing.models = merged
      if (nextPreserved) existing.preservedProfile = nextPreserved
      existing.updatedAt = Date.now()
      this.flush()
    }
    return merged
  }

  remove(group: GroupId): void {
    if (this._groups.delete(group)) {
      this.flush()
    }
  }

  private flush(): void {
    if (!this._filePath) return
    const payload: PersistedCatalogFile = {
      version: 1,
      groups: Object.fromEntries(this._groups.entries()),
    }
    try {
      writeAtomicJsonSync(this._filePath, payload)
    } catch {
      /* read-only filesystem fallback: keep in-memory state */
    }
  }
}
