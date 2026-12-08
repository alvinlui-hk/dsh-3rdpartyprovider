# Changelog

All notable changes to `@alvinlui-hk/dsh-starapi` (3rdPartyProvider for DSH) are recorded here.

## 2.1.0 — 2026-12-09

Integrates **Grok (xAI SuperGrok / X Premium subscription)** into **3rdPartyProvider** (adapted from
`TuDouPn/dsh-grok-xai`, MIT License), adding live `hiddenModels` visibility toggles, QuickTest support,
and a live subscription quota pill beside the DSH conversation composer.

### Added

- **Grok (xAI Subscription) OAuth provider card (`grok-xai` / `xai`).** Device-code OAuth sign-in for
  SuperGrok and X Premium subscriptions (`llm-pi-ai/xai` grant record; no API key required), with
  copyable verification code, verification link, cancel button, and atomic near-expiry token refresh
  inside `credentials.modifyRecord`. Existing `dsh-grok-xai` sign-ins and `providers.xai` profiles
  are inherited seamlessly without signing in again (disable or remove the standalone `dsh-grok-xai`
  bundle to avoid duplicate writers).
- **Live Grok model, capability & pricing discovery.** Reads `api.x.ai/v1/models` and per-model
  `/v1/models/{id}` `capabilities.reasoning_effort` (no chat tokens spent), preserving per-1M USD
  input/output/cached/long-context pricing in `CatalogStore` while writing clean `llm-pi-ai` model
  entries (`pricing` stripped, `api`/`apiKeyEnv`/`baseURL` omitted so `dsh-llm-pi-ai` injects OAuth
  natively).
- **Grok `hiddenModels` switches & QuickTest.** Hide or re-show individual Grok models (or 100% of
  them) in the **Models** tab with instant `starapi/syncVisibility` updates, per-model pricing display,
  fixed/non-reasoning indicators, and live `pong` QuickTest support.
- **Grok subscription quota bar & composer pill.** Shows subscription tier (`SuperGrok` /
  `SuperGrok Plus`), weekly/monthly quota percentage, progress bar, reset time, product breakdown,
  and prepaid balance both in the **Providers & Keys** card and in the **Composer Quota Pill** whenever
  an `xai` model is active.
- **`starapi/startGrokSignIn` and `starapi/cancelGrokSignIn` RPCs** over `remote.starapi` (replaces
  raw `/grok-auth/*` HTTP endpoints).
- Tests: 8 files, 69 tests.

## 2.0.1 — 2026-12-08

Field testing of 2.0.0 on Windows (ROG), macOS (Apple Silicon) and the dev box showed that toggling a
model in the **Models** tab saves `hiddenModels` at once and the debounced sync starts, but the
`llm-pi-ai` route never changes, so the DSH model picker keeps showing hidden models (and never re-shows
unhidden ones). DSH Desktop writes no host log on either platform, so the failure was invisible.

2.0.1 **works around** the problem rather than fixing its root cause: the Settings card now runs the sync
through an explicit RPC right after saving, instead of relying only on `loader/volatile-update`. Verified
on the dev box (Windows, DSH 0.2.2-rc.5, 2026-12-08): toggling `claude-opus-4-8` to visible and back
rewrote the `llm-pi-ai` route within ~0.2 s each way, the Models tab showed "Synced to the model picker",
and the profile returned byte-for-byte to its original size. Why the 2.0.0 event-driven path started a
sync but never wrote the route is still unknown; that path remains as a fallback (e.g. hand edits to
`cordis.patch.yml`), and if it fails its `lastSync` record (`trigger: volatile`) now shows the error.

### Added

- **Per-group `lastSync` diagnostics.** `getAllStates()` / `getGroupState()` now return `lastSync` for each
  group: when it ran, what triggered it (`startup`, `volatile`, `rpc`), the outcome (`written`, `removed`,
  `unchanged`, `failed`, `skipped:repair`, `skipped:running`, `skipped:no-editor`), visible/total model
  counts, repair reasons and a redacted error message (keys scrubbed, max 500 characters). Paths that used
  to skip silently are now recorded.
- **`starapi/syncVisibility` RPC.** The Settings card calls it right after saving `hiddenModels`, and
  after saving **Connection & Advanced** (relay `roots` / `baseURL` drive the route `baseURL`, which had
  the same gap), so these no longer depend only on `loader/volatile-update` (still handled as a
  fallback). An unchanged save just records `unchanged`. On a 2.0.0 host the client falls back to
  `getAllStates()`.
- **Sync status in the Models tab.** One line per connected group: in sync / synced / group removed, or a
  warning for a failure (with the error), a group that needs Repair (hiddenModels is not applied until it
  is repaired), a running detection, or a profile without a config editor. English and Cantonese text.
- **Post-write verification.** After `configEditor.edit()` resolves, the plugin reads the `llm-pi-ai`
  route back; if it was not applied, the write is reported as `failed` (`route was not applied`) instead
  of passing silently.
- `bindVolatileSync()` and `VISIBILITY_SYNC_KEYS` exports, so tests drive the real
  `loader/volatile-update` listener.

### Fixed

- **RC Codex fake-off consistency.** api.site stopped honouring `none` for `gpt-6-sol` on **2026-12-08**
  (it echoes `none` but does not disable thinking); `gpt-6.2-sol` and `gpt-6.2-astra` behave the same.
  2.0.0 already flagged such profiles for repair (`off-fake`), but connect still offered `off` whenever the
  probe saw `none`, so a fresh connect could write a profile that immediately needed repair, live sync
  then skipped that group, and Repair looped. Connect now applies the same `KNOWN_RC_CODEX` veto as the
  repair check. `gpt-5.6-sol` and `gpt-6.1-terra` keep their real off switch.
  A 1.3.x profile that still offers `off` on these models is flagged for repair; click **Repair** once.
- `KNOWN_CLAUDE['claude-sonnet-5'].off` restored to `true` (matches v1.3.3). Reference only: whether a
  Claude model offers **Off** is still decided by the live `thinking.type=disabled` probe.

### Notes

- StarAPI `claude-opus-5-5` / `claude-sonnet-5-5` offer no **Off** level because the relay rejects
  `thinking.type=disabled` for them with "requires adaptive thinking". This is relay behaviour and is
  unchanged since 1.3.3.
- Tests: 7 files, 64 tests (2.0.0: 5 files, 44 tests).
- Upgrading on the same machine: DSH cannot upgrade the package in place (`already-installed`); remove the
  old version, then install the new one. Keys and provider settings are kept.

## 2.0.0 — 2026-12-08

- Rewrite in TypeScript (`rolldown`, `vitest`, `dsh-provider-ui`) with a standalone TSX Settings card
  (Providers & Keys, Models, Connection & Advanced), live `hiddenModels`, persistent catalog cache,
  `ProviderBackend` seam, shared relay usage cache, composer balance pill and QuickTest.
- Preserves 1.3.3 probing, effort verification, repair detection and profile sync for all four relay
  groups (`claude`, `codex`, `rc-claude`, `rc-codex`).
- Published to npm and GitHub Releases; market index source switched to npm.
