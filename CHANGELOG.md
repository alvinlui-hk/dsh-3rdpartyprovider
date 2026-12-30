# Changelog

All notable changes to `@alvinlui-hk/dsh-starapi` (3rdPartyProvider for DSH) are recorded here.

## 2.6.3 — 2026-12-30

- **Grok quota:** keep reporting the available plan, reset time, product usage, and prepaid balance when xAI does not return an overall quota. Mark the total as unavailable instead of reporting an upstream error or displaying a guessed percentage. Genuine billing errors and OAuth rejection still report errors.

## 2.6.2 — 2026-12-30 (local build)

- **Grok catalog:** recognize advertised chat models even when pricing is absent, use per-model detail for context and capability updates, and distinguish explicit reasoning changes from missing metadata. No model IDs are added outside the signed-in xAI catalog. Explain the catalog scope and list the last sync's skipped entries on the provider card.
- **Coding Plans:** use the original expiry time of each provider's `models.dev` table, retain a cached or bundled table if another provider's data is incomplete, and fill only missing model fields on request. Qwen's verified dedicated plan endpoints can expose new IDs without a plugin update. Generic Z.ai and MiniMax listings still require plan eligibility. A failed settings write no longer makes a discovered ID look installed.
- **StarAPI / RC relays:** read explicit context, output limits, and thinking tiers from the model list when present. A partial rescan keeps earlier confirmed observations on the same route; an HTTP 200 without an effort echo is not new proof that the requested tier works.
- **Antigravity:** use larger effective context for known models only after the supported ACP version and launch configuration are confirmed; keep the conservative ceiling for older runtimes. Prefer exact ACP thinking selectors over fallback menus and prevent stale account/CLI discovery from replacing a newer refresh.
- **Settings:** distinguish reloading the picker from scanning a provider again. Show unconfirmed capabilities as such instead of displaying a blanket 1M Claude context or labelling unknown Grok effort as fixed.

## 2.6.1 — 2026-12-30 (local build)

- **DSH compatibility:** build and test against the `0.4.0-rc.2` SDK. Retain the existing `engines.dsh` range, older remote service key fallback, plugin ID and settings.
- **Grok reconnect:** offer a new device sign-in even when a previous credential is still stored. Distinguish rejected grants from temporary refresh failures, keep the previous grant until a new authorization commits, and drop stale subscription quota when sign-in is required.

## 2.6.0 — 2026-12-28

- **Antigravity session reuse:** serialize single plain-text blocks in the existing canonical key order, compare equivalent text directly, and stop collecting the cold-start prefix once it is complete. Extended blocks and tool records retain their original checks. No change to persisted fingerprints or route versions.
- **Compatibility:** verify full and skeleton fingerprints against the v2.5.4 layout and a packed v2.5.4 cold-resume fixture. Cover changed text, metadata, tool identity and retired notices.
- **Offline measurement:** `npm run bench:session` covers 13 synthetic scenarios. For 5,000 messages after notice retirement, median round p95 fell from 24.352 to 2.226 ms on one Windows x64 machine. This measures local alignment, not model response time. See the [method and results](docs/performance-2.6.0.md).

## 2.5.4 — 2026-12-28

- **Relay usage:** distinguish access denial, unavailable endpoints, rate limits, server, transport, timeout, RPC and format failures. Only report the HTTP status, payload category and recognized diagnostic codes, not upstream body text. Preserve numeric zero. A 403 still requires the relay to authorize `/v1/usage`; this is not a claim that upstream access has been restored.
- **Isolation:** separate StarAPI and RC reads by group, effective root and credential identity. Explicit groups never borrow sibling keys. Coalesce same-scope reads and discard superseded results after credential or configuration changes.
- **Client:** show stale balances only for a matching host scope, label the last successful update in the composer and settings, and clear scoped readers on relevant profile events. No settings migration is needed.

## 2.5.3 — 2026-12-28

DSH `0.4.0-rc.1` / Cordis `4.3` compatibility release with seamless backward & forward support across DSH `0.3.x` (`>=0.3.0-rc.2`) and `0.4.x+` (`<1.0.0-0`).

### Fixed & Improved

- **DSH `0.4.0-rc.1` & multi-series `0.x` runtime compatibility (`>=0.3.0-rc.2 <1.0.0-0`)**:
  - Widens `engines.dsh` and `@deepseek-ai/dsh-*` `peerDependencies` from `^0.3.0-rc.2` (`<0.4.0-0` under SemVer `0.y.z` caret rules) to `>=0.3.0-rc.2 <1.0.0-0` (`@deepseek-ai/cordis` `>=4.2.0 <5.0.0-0`), fixing the `incompatible-version` startup block on DSH `0.4.0-rc.1` and preventing false-positive boot lockouts across subsequent DSH `0.x` minor bumps while still excluding React 18 `0.2.x` builds.
  - Upgrades compile/test `devDependencies` baseline to `@deepseek-ai/dsh-{attachment,llm,subprocess,typert-protocol}@0.4.0-rc.1` and `@deepseek-ai/cordis@~4.3.0`, and migrates `LlmRequestPurposeMap` module augmentation to `@deepseek-ai/dsh-llm/types` per the DSH `v0.4.0-alpha.3` upgrade guide.
- **Cordis 4.3 (`remote:*`) & Cordis 4.2 (`remote.*`) dual-key Web Client**:
  - Narrows `clientPlugin.inject` to stable top-level service keys `['slots', 'remote']` (dropping the static `'remote.settings'` dot key so activation never depends on Cordis 4.3's temporary P19 dot-to-colon normalization shim).
  - Resolves `remote:starapi` / `remote:settings` (DSH `0.4+`) with seamless fallback to `remote.starapi` / `remote.settings` (DSH `0.3.x`) via non-throwing `ctx.get()` (`createClientRemoteFacade`), and subscribes `ThirdPartySettingsCard` to DSH's forwarded `'settings/document-updated'` event alongside legacy `'settings:updated'`.
- **DSH `0.4.0` `dsh-live-compact` checkpoints & cross-provider tool switchback**:
  - Recognizes `'spine-checkpoint'` and `'spine-fold'` alongside `'compact-checkpoint'` in `isCompactionCheckpointKind()`, `hasCompactionCheckpoint()`, `isAuxiliaryUserInjection()`, and `isRetirableInjectedMessage()`.
  - Detects foreign-provider assistant turns in `evaluateRecordContinuity()` (`lastAssistantFromOtherProvider`) so switching to another provider for tool calls and returning to Antigravity ACP cleanly triggers `reset-fresh` (preserving full history) instead of `AGY_SESSION_UNRECOVERABLE`.

## 2.5.2 — 2026-12-17

Curated upstream Antigravity (ACP) security, session-continuity, and long-tool resilience fixes (`AlaIchhe/dsh-antigravity-acp` `v1.3.15`–`v2.2.2`), ported selectively while preserving all local 3rdPartyProvider architectural invariants.

### Security

- **CLI `settings.json` permission isolation (`--cli_dir_name dsh-bridge`)**: `AcpRuntimeManager` writes a managed isolated `settings.json` under `<appDataDir>/dsh-bridge/` with `permissions` and `toolPermission` stripped (failing closed if the isolated directory cannot be written) so user-level `agy 1.5.30+` permission rules cannot bypass DSH's ACP approval gate.
- **Secret redaction hardening**: `redactSensitiveText()` now scrubs `Authorization: Basic ...` headers and JSON-escaped `\u0026` OAuth query secrets, and always redacts **before** length truncation so boundary-straddling tokens cannot leak partially.

### Fixed & Improved

- **Zero-replay warm reuse & cold resume across DSH Stage-1 pruning, `image/offload`, and transient notice/snapshot retirement**:
  - `historyMessageMatches()`, `messageSkeletonFingerprint()`, and `coreSkeletonPrefixHash()` recognize DSH's middle-pruned `ToolResultMessage` markers and `ImageBlock.offloaded` transitions without invalidating warm ACP sessions or cross-process `session/resume`.
  - `isRetirableInjectedMessage()` treats DSH transient `role === 'user'` `form: 'notice' | 'snapshot'` injections (`time-context`, `runtime-context`, `model-selection`, `subagent-settled`, etc.) alongside `developer` messages as retirable outside the core backbone, eliminating cascading cold replays in long sessions.
- **512K effective `contextWindow` cap (`AGY_ACP_EFFECTIVE_MAX_CONTEXT_WINDOW`)**: `CatalogStore.resolveModel()` caps advertised Antigravity model context windows at `512,000` tokens (keeping DSH auto-compaction well below upstream hard request limits) while preserving raw observed values in `catalog.json`.
- **Dynamic per-session `cwd` resolution**: `AntigravityHostController` and `AntigravityAcpAdapter` dynamically resolve each DSH session's live workspace root via `ctx.get('workingDirectory')` / `ctx.get('sessions')` (`get()`-only soft lookup) and cleanly `reset-fresh` when a session changes workspace directory.
- **180s MCP timeout & approval-wait recovery + shared-link isolation**:
  - Disables Node's default 300s `http.requestTimeout` (`requestTimeout = 0`) on `McpToolBridge`, tracks premature `tools/call` HTTP socket disconnects via `AsyncLocalStorage`, and recovers cleanly via `reset-fresh` when matching late tool results arrive after a premature `session/prompt` settlement or 180s MCP timeout (`hasMatchingLateToolResults`), while still rejecting orphaned/mismatched tool results with `AGY_SESSION_UNRECOVERABLE`.
  - Preserves shared `AgentLink` processes when a sibling session has live idle state (`hasOtherLiveSessionsOnLink`), resets cleanly on symmetric `usesTools → !needsTools` transitions, and unbinds one-shot caller `AbortSignal` listeners once shared ACP startup settles.
- **`resetPending: true` self-healing & 48-bit `McpToolBridge` `callId` prefix**:
  - Marks `sessions.json` entries `resetPending: true` (instead of deleting or leaving stale `sentCount`) across `-32002` (`session/resume` not found) and transient `openNewSession` failures so subsequent retries or restarts self-heal automatically.
  - Prefixes `McpToolBridge` tool-call IDs with a 48-bit random `#instanceId` (`dsh-tools-<12hex>-<seq>`, ≤40 chars) to prevent cross-restart `callId` collisions on resumed ACP sessions.
- **DSH 0.3.0 failure codes, tool-name dot routing, permission error code & count-based quotas**:
  - Aligns `AGY_ABORTED_CODE` (`'ABORTED'`) and `AGY_UNSUPPORTED_CONTENT_CODE` (`'UNSUPPORTED_CONTENT'`) with DSH 0.3.0 built-in failure codes while keeping `agyLlmError()`.
  - Routes MCP tools containing `.` in their name through `dsh_call_tool`, maps unexpected `requestPermission` throws to JSON-RPC `-32603`, and supports count-based `remaining_amount` (`remainingAmount`) Antigravity quota buckets in Settings and the composer quota pill.

## 2.5.1 — 2026-12-17

Post-2.5.0 deep audit & DSH `0.3.0-rc.2` / `0.3.0-rc.3` stabilization release: coding-plan model catalog updates, relay probing & sync hardening, Antigravity (ACP) lifecycle/schema/image-attachment alignment, and React 19 Client UI polish.

### Added & Updated

- **Qwen Token Plan & MiniMax M Plan catalog updates**:
  - Qwen Token Plan adds verified fallback specs for `deepseek-v4.1-flash-1214` and Team-tier models, supports Day-0 dynamic discovery on dedicated `token-plan.*` endpoints while filtering non-chat `happyhorse` and retired `-preview` aliases, and preserves the last successful scan report across transient rescan failures.
  - MiniMax M Plan adds verified support for `DeepSeek-Flash` while continuing to guard against off-plan models.
  - Relay specs add `128K` output cap and `xhigh`/`max` reasoning fallback for `gpt-6.3-astra`, and veto synthetic `off` levels on RC Codex.

### Fixed

- **Built-in catalog route & hidden-model preservation**:
  - `catalog-key` routes with user-configured `profile.baseURL` (such as MiniMax CN) are used directly for live scanning and are no longer rewritten on every `syncVolatileConfig()` pass.
  - Hidden hand-tuned models on built-in catalog providers stay preserved across live scans, spec-fills, and pruning.
  - `ThirdPartyController.removeGroup()` claims the group before queueing behind `_syncTail` so concurrent `startConnect()` calls report `BUSY` instead of being silently cleared, and `testModel()` guards corrupted non-array `profile.models` with `UNKNOWN_MODEL`.
- **Probing, `reasoningEfforts` & quota/billing edge cases**:
  - Guards `grokReasoningEffortsFor()` and `ladderFromValues()` against `off`-only `reasoningEfforts` maps rejected by `@deepseek-ai/dsh-llm-pi-ai` in DSH 0.3.0, and handles `limit: 0` exhausted Grok billing payloads cleanly.
  - `largestCap()` marks output caps unconfirmed instead of locking in `64K` when a probe's time budget runs out mid-flight, and outage re-probes preserve previously confirmed `CatalogStore` capabilities.
  - Clamps Qwen `>1.0` quota overrun ratios to `100%` used (instead of dividing by `100`), redacts `login_qwencloud_ticket` secrets, computes MiniMax count-only usage percentages, and guards `PlanController.readUsage()` with an epoch counter so in-flight polls cannot repopulate cache after `signOut()`.
- **Antigravity (ACP) DSH 0.3.0 alignment & lifecycle hardening**:
  - Exposes retryable `AGY_*` and built-in DSH codes via `providerRetryPolicy()`, accurately classifies `429` / `5xx` / trailing-newline quota banners / context-window overflow without multiline false positives, and strips MCP bridge tools & `<dsh-tool-policy>` on auxiliary calls while preserving `defaultEffort` during QuickTest.
  - Supports `attachments.readImageRequest()` with `readImage()` fallback, `IMAGE_OFFLOAD_REQUIRED`, offloaded `readonlyPath` recovery, `imageRequestPricing`, and `resolveModel` `AbortSignal` cancellation.
  - Detaches adapter/runtime resources synchronously in `deactivateRuntime()` before awaiting `cleaner.flush()` so concurrent re-activation survives, awaits async Cordis scope teardown, cancels parked tool turns on `agent/status` idle or `session/disposed` without tearing down the shared `AgentLink`, re-arms `idleRecycleMs` after cancelled turns, and keeps `inFlight` persisted until `pendingCancel` settles.
  - Handles non-human `UserMessage` sources (`goal` / `subagent`) in `latestUserRequest()` / `fitMessagesToBudget()`, preserves `ToolResultMessage` across mid-turn human steering, falls back to cold replay when `session/fork` is unsupported or the parent is `inFlight`, preserves open Windows conversation DBs across account relogin, unions warm-cache models with live CLI output per account, and hardens Go RE2 / nullable union / `$ref` / `allOf` tool schema sanitization and single-oversized-tool hard-budget routing.
- **Typert RPC & Client UI**:
  - Wires `result.decode` across `STARAPI_REMOTE_INVOCATIONS` and prioritizes bracketed `[CODE]` prefixes in `decodeCodedError()` over generic transport codes.
  - `ThirdPartyUsagePill` shows `Loading…` (instead of `Failed`) before the first gateway poll settles and prevents crashes or `NaN%` rendering when switching synchronously from a Coding Plan model to Grok (`xai`).
  - `PlanQuotaPanel` clears stale RPC error banners after recovery and surfaces rejected-key / expired-session warnings; `planSignIn` invalidates stale gateway errors immediately; **Providers & Keys** and **Built-in Providers** display split configured counts; and `AdvancedTab` refreshes storage stats after background account switches.

## 2.5.0 — 2026-12-16

Compatibility release for **DSH 0.3.0** (`0.3.0-rc.2`). DSH 0.3.0 refuses plugins whose
`engines.dsh` excludes the running version, so 2.4.x disappeared from Settings after a DSH
upgrade. This release widens the requirement and migrates the surfaces 0.3.0 changed.

### Changed

- **`engines.dsh` is now `^0.3.0-rc.2`** (was `>=0.2.2-rc.1 <0.3.0-0`); peer/dev dependencies on
  `@deepseek-ai/dsh-llm`, `dsh-subprocess`, `dsh-typert-protocol`, `dsh-attachment` move to
  `0.3.0-rc.2` and `@deepseek-ai/cordis` to `~4.2.0`. **DSH 0.2.x is no longer supported** — the
  client now requires the React 19 runtime that 0.3.0 ships.
- **Client runs on React 19.3** and **`dsh-provider-ui` 1.1.2** (was React 18 / kit 0.2.0). The
  settings card is rebuilt on the kit's `SettingsPage` / `SettingsTabs` / `SettingsGroup` /
  `SettingsRow` patterns; `ModelList` uses the new controlled `models` + `enabledIds` + `onToggle`
  API; quota bars/pills use the kit's **remaining-percentage** `percent` prop and
  `resolveQuotaTone(remaining, options)`; provider/composer registration uses the kit's
  `DshClientContext` slot helpers (the obsolete `setPortalRequire` path is gone).
- `build-client.mjs` externalizes `react/jsx-runtime` alongside `react` (the kit imports the
  automatic JSX runtime from the DSH module table).
- **Qwen Token Plan endpoint aligned to pi-ai 1.9.0**: the built-in `qwen-plan` scanning/root URL
  moves from the legacy `token-plan.ap-southeast-1.maas.aliyuncs.com` to
  `token-plan.maas.qwencloudapi.com/compatible-mode/v1`. The `/compatible-mode/v1` path is still
  preserved verbatim by `rootFor()`.

### Compatibility

- Host-side provider logic (probing, `hiddenModels` sync, catalog protection, coding-plan quota,
  Grok, Antigravity ACP adapter) is unchanged: the 0.3.0 `dsh-llm` / Typert / subprocess / cordis
  APIs the plugin uses are backward-compatible, and the full host test suite passes on 0.3.0.
- Existing keys, provider profiles, `hiddenModels`, and Antigravity accounts/sessions are preserved
  (credential addresses and provider IDs unchanged).

## 2.4.2 — 2026-12-10

Full-codebase audit, data-loss & security hardening, quota display fixes, and operational optimizations across relay, Grok, coding-plan, and Antigravity (ACP) modules.

### Fixed

- **Built-in catalog providers (`qwen-token-plan`, `zai`, `minimax`) can never lose their DSH route config.** Hiding 100% of models during a scan, spec fill, or prune — or pruning 100% of off-plan custom models — no longer triggers `removeProfile()`. Off-plan pruning clears only `profile.models` via `clearProfileModels()` while preserving `apiKeyEnv`, `compat`, and `headers`; empty-visible writes throw `CATALOG_PROTECTED` at the backend boundary.
- **`specFillPending` now converges to `0` after filling specs** on models without upstream reasoning-effort ladders (`qwen3.7-max`, `qwen3.7-plus`, `qwen3.6-flash`).
- **In-place model metadata & `preservedProfile` persistence**: `CatalogStore.hydrateFromProfile()` now flushes when existing model caps or custom headers change in place, not only when new model IDs are appended.
- **Coding-plan null-coercion & false exhaustion**: `finiteNumber()` and UI quota readers no longer coerce `null`, `""`, or booleans via `Number(...)` to `0` (preventing `null` MiniMax remaining counters from rendering as `100%` exhausted or absent windows from showing `0%` bars).
- **Grok (xAI) quota severity tone inversion**: `ThirdPartyUsagePill` and `GrokSubscriptionBar` now pass remaining quota (`100 - sub.percent`) into `resolveQuotaTone()`, so low consumption renders healthy green (`ok`) and high consumption renders amber/red (`warn`/`error`).
- **Grok non-JSON error handling & billing fallback**: HTML gateway error pages on token refresh or billing fetches now surface structured `StarapiError` diagnostics instead of raw JSON `SyntaxError`s, and empty `creditUsagePercent` strings fall back cleanly to `used / monthlyLimit`.
- **Advanced settings preservation & malformed root isolation**: Saving **Connection & Advanced** preserves unmanaged `roots` (`qwen-plan`, `zai`, `minimax`) and `antigravity.*` keys (`extraArgs`, timeout knobs); a malformed custom URL in one group no longer crashes `getAllStates()` or blocks sibling group visibility syncs.
- **Antigravity (ACP) Windows URL opening, client version & session persistence**:
  - `AGY_CLIENT_INFO.version` resolves `../../../package.json` (`2.4.2`) instead of falling back to `'0.0.0'`.
  - Windows `openExternalUrl()` validates `http(s):` URLs and invokes `rundll32.exe url.dll,FileProtocolHandler` instead of `cmd /c start`, preventing `&` query-parameter truncation on multi-parameter Google OAuth URLs.
  - `SessionStore` awaits initial disk load before snapshotting `#entries` in `#enqueue()`, preventing pre-load `set()` calls from overwriting existing persisted entries while coalescing burst writes.
  - `planExposedTools()` keeps `pwsh`, `todo_write`, and `skill` in the Tier-3 core direct tools set under MCP schema budget overflow.

### Security

- **Bounded async gzip decompression**: `McpToolBridge` `/v1/traces` replaces synchronous unbounded `gunzipSync()` with async `gunzipBounded()` (8 MiB cap, returning HTTP `413` on oversize gzip payloads without blocking the event loop); `installAgyCli` enforces tar entry truncation checks, bounded async gunzip, and default manifest/download `AbortSignal` timeouts.
- **Expanded secret redaction**: Core, coding-plan, and Antigravity error redactors now scrub underscored `sk_...`, `xai-...`, `ya29....`, and `1//...` tokens across `testModel` stream errors and diagnostic logs.

### Changed

- **Performance & architecture**: `PlanController.readUsage()` coalesces concurrent in-flight quota requests and guards `startLogin()` / `cancelLogin()` async races; `PlanQuotaPanel` pauses background polling on inactive tabs and hidden documents; `PLAN_SUPPORTED_MODELS` moved to `src/shared/rpc-contract.ts` so `src/client/*` has zero `src/core/*` imports; `parseAllStatesResult()` backfills missing catalog/Grok groups when talking to older hosts.
- Tests: 25 files, 337 tests (+22 in `tests/audit-v241-regressions.test.tsx`).

## 2.4.1 — 2026-12-10

New models on the three built-in coding-plan providers used to come back from a scan as a bare
`{ id }` — no context window, no output cap, no thinking levels — because DSH's bundled pi-ai
catalogue does not list them. This release fills those in automatically.

### Added

- **"Fill specs for N model(s)"** on each built-in provider card, and specs are applied to rows a
  scan appends. Covers context window, max output, text/image input and the thinking-level ladder.
- Specs are resolved from **[models.dev](https://models.dev)** (a public, daily-updated catalogue),
  read in the background with a 24h disk cache and shipped with a bundled snapshot for offline
  installs. Only the three plan providers are cached. New models need no plugin release as soon as
  models.dev documents them.
- **Measured exceptions** for the few rows a live probe proved wrong: Z.ai's `xhigh` is a real step
  between `high` and `max` (reasoning tokens 18 / 25 / 40), and MiniMax's `minimal` really thinks
  although the vendor lists only five levels.
- `node scripts/update-model-specs.mjs` refreshes the bundled snapshot.
- Tests: 24 files, 315 tests (+45), including every cache/fallback path of the spec source.

### Changed

- **Thinking-level pickers list only levels that behave differently**, not every value an API
  accepts. Several vendors return 200 for anything and silently map it to a neighbouring level, so
  a longer ladder offered choices that did nothing. This follows models.dev's convention.
- The hand-maintained spec tables are gone; `families.ts` is 170 lines shorter.

### Fixed

- **Off-plan pruning now really clears the list** (also shipped in 2.4.0's tag): the catalog kept
  pruned rows because `hydrateFromProfile` deliberately retains hidden ones, and once the route was
  already correct the allow-list was empty, so the leftovers could never be cleared. Pruning now
  spans catalog ∪ profile and forgets the rows.

### Compatibility

- **A row you have edited is never changed** — not its caps and not an effort list it already
  declares, however sparse. Spec filling only touches bare `{ id }` rows (full spec) and rows that
  have metadata but no effort list (ladder only).
- `specFillPending` on a group state can now be `undefined` while models.dev is still loading;
  clients should show no button rather than treat it as `0`.

## 2.4.0 — 2026-12-09

Merges **`@alvinlui-hk/dsh-coding-plan-usage` v1.1.1** into this plugin, so coding-plan quota lives
next to the providers it belongs to. The standalone plugin can be disabled; its dependency is kept
so it can be re-enabled at any time.

### Added

- **Quota panel on each built-in provider card** (Qwen Token Plan / Z.ai GLM Coding Plan / MiniMax
  Coding Plan): usage bars with reset times and used/total counts, plus Z.ai web-search allowance and
  Qwen subscription days remaining.
- **Composer quota pill** for those three providers, rendered like the Antigravity pill: one mini bar
  per quota window with the least-remaining window as the headline, and a popover with a progress bar,
  used/total counts and reset time per window. MiniMax and Z.ai show **session (5h) + weekly**; Qwen
  shows a single **monthly** bar (its individual plan has no 5-hour split) plus subscription days left.
  The host adapts the plan payload into the shared `UsageSnapshot`.
- **Qwen browser sign-in**: a dedicated Edge/Chrome window (never the user's everyday browser) reads
  only `qwencloud.com` cookies and closes afterwards. A manual cookie paste fallback is kept.
- Five RPCs on the existing `remote.starapi` face: `planUsage`, `planSignIn`, `planSignOut`,
  `planLogin`, `planCancel`. No second Typert namespace.
- Tests: 23 files, 272 tests — including all 15 upstream parser cases ported verbatim, so the merged
  behaviour is provably identical (MiniMax's `usage_count`-holds-remaining quirk, Z.ai
  percentage-only limits, the nested Qwen Zelda envelope).

### Fixed

- **Off-plan pruning now really clears the list.** `hydrateFromProfile` deliberately retains hidden
  catalog rows so they can be shown again, which meant a prune that only rewrote the route left the
  rows in the catalog and the card kept offering to remove the same models. Worse, once the route was
  already correct the allow-list (built from the profile alone) was empty, so prune returned early and
  the leftovers could never be cleared. Pruning now spans **catalog ∪ profile**, forgets the rows via
  `CatalogStore.removeModels()`, and only rewrites the route when it still contains a targeted row.
  Both failure modes are covered by regression tests.

### Changed

- **The browser is launched through DSH's `ctx.subprocess`** and stopped by aborting its spawn signal,
  replacing upstream's raw `child_process.spawn` plus `taskkill`/`pkill` process-tree scans. This keeps
  the launch under host supervision and removes any chance of killing an unrelated browser.
- Quota reads are cached for 60s but **failures are never cached**, so a retry can succeed immediately.

### Compatibility

- Credential addresses are unchanged (`coding-plan-usage/qwen-session`, `coding-plan-usage/zai-key`,
  `coding-plan-usage/minimax-key`), and the legacy `qwen-plan-usage/session` is still read. Z.ai and
  MiniMax prefer DSH's own `ZAI_API_KEY` / `MINIMAX_API_KEY`. **An existing install is picked up
  without re-login** — verified live on the dev box, where all three cards showed quota immediately
  after the merge.

### Security (unchanged from upstream, now covered by tests)

- The CDP endpoint listens on `127.0.0.1` only, and `--remote-allow-origins` is pinned to an
  unreachable origin: a browser page always sends `Origin` and is refused, while Node's WebSocket
  sends none and is accepted. This also blocks DNS rebinding.
- Only cookies whose domain contains `qwencloud.com` / `qianwenai.com` are collected; the first
  occurrence of each name wins and malformed entries are skipped.
- API keys, bearer tokens and `sec_token` values are redacted from every message; nothing but numbers,
  plan labels and status codes reaches the page.
- These are **undocumented vendor console APIs** and may change without notice.

## 2.3.0 — 2026-12-09

Manages three **built-in DSH catalog providers** — `qwen-token-plan`, `zai`, `minimax` — so newly
released models finally reach the picker.

### Why

DSH's own model discovery answers a **built-in** route from the catalog bundled with the installed
pi-ai package, never from the provider endpoint. That bundled catalog lags the vendor, so
`qwen4-max`, `MiniMax-M4` and `glm-5.4` never showed up. All three endpoints **do** expose a live
model list (verified against the vendors on 2026-12-09: Qwen 24 entries, Z.ai 13, MiniMax 10), so the
plugin now queries them directly with the key DSH already holds.

### Added

- **Three provider cards** in *Providers & Keys*: Qwen Token Plan, Z.ai GLM Coding Plan, MiniMax
  Coding Plan. Each has a **Scan live model list** action; none asks for a key (they reuse
  `QWEN_TOKEN_PLAN_API_KEY` / `ZAI_API_KEY` / `MINIMAX_API_KEY`).
- **New `catalog-key` auth kind**: we manage only `models`. `apiKeyEnv`, `api`, `baseURL`,
  `reasoning`, `compat`, `headers` and `modelOverrides` are passed through untouched, and the
  built-in endpoint path is preserved verbatim.
- **Live discovery** with per-provider non-chat filtering (Qwen image/video/audio/TTS/ASR and the
  `auto` / `decision-model` / `happywan` router entries; Z.ai CogView/CogVideo/embedding; MiniMax
  speech/voice/video).
- **Plan-aware filtering.** The `/models` endpoints advertise the whole public catalogue, not what
  your subscription includes — that is why a naive scan produced 13 Z.ai rows and 10 MiniMax rows.
  Scans now intersect with each plan's official support list: Qwen Token Plan (14 chat models),
  Z.ai GLM Coding Plan (`glm-5.4`, `glm-5.3`, `glm-5.3-flash` only), MiniMax M Plan (`MiniMax-M4`,
  `MiniMax-M3.1-Flash` only). Sources are recorded next to `PLAN_SUPPORTED_MODELS`.
- **Explicit off-plan pruning.** Each card shows how many configured models are outside the plan and
  offers a *Remove N off-plan model(s)* action. It names every model in a confirmation prompt and
  removes only those IDs; every other model and all profile settings stay byte-for-byte intact.
  A scan itself still never removes anything.
- MiniMax families retired on 2026-11-18 are additionally blacklisted, so they cannot re-enter even
  if a plan list changes.
- Models join the existing **Models** tab, `hiddenModels` toggles (`qwen-token-plan/…`, `zai/…`,
  `minimax/…`) and **QuickTest**.
- Tests: 21 files, 237 tests.

### Safety

- **Append-only.** A scan only appends IDs the route does not already declare, as bare `{ id }` with
  no guessed metadata. Existing model objects are carried through by reference, so hand-tuned
  `reasoningEfforts` / `compat` / context / output caps cannot change. Verified live on the dev box:
  three scans produced **24 added lines and 0 removed or modified lines**.
- Refuses to write when the route has `modelOverrides` or a non-array `models` value.
- **Never deletes a built-in provider**: "Remove provider" is refused, and hiding *every* model
  records `skipped:catalog-protected` instead of dropping the route (which would take the user's
  `apiKeyEnv` and tuning with it).

### Fixed

- Built-in endpoint paths keep their `/v1` segment. `rootFor()` used the relay-oriented
  `normalizeBaseURL()`, which strips a trailing `/v1`; that turned Qwen's `…/compatible-mode/v1`
  into `…/compatible-mode` and made its model list return HTTP 404.

### Verified against vendor documentation (2026-12-09)

- **Qwen4-Max** — context 1,000,000; max output 131,072 (262,144 in thinking mode); input text/image/video;
  `reasoning_effort` accepts `low`/`high`/`xhigh` with `minimal→low`, `medium→high`, `max→xhigh`.
  The existing hand-tuned route entry already matched this exactly and was left unchanged.
- **GLM-5.4** — context 1M; max output 131,072; `reasoning_effort` accepts `low`/`high`/`max`; thinking
  is forced (cannot be disabled); input includes image. The route's `input: ['text']` was corrected to
  `['text','image']`; every other field was already right.
- **MiniMax-M4 / M3.1-Flash** — context 1,000,000; effort `low`/`medium`/`high`/`xhigh`/`max` (default max);
  thinking cannot be turned off. **M3** has no effort knob and is not part of M Plan.

## 2.2.1 — 2026-12-09

Merges three upstream fixes found by the first scheduled upstream check
(`TuDouPn/dsh-grok-xai` `5bef5a8`, `AlaIchhe/dsh-antigravity-acp` v1.3.14). No refactor, no new
permission surface. See `docs/upstream-tracking.md` for the full analysis and what was deferred.

### Fixed

- **Grok refresh tokens are no longer double-spent.** The token exchange now runs **inside**
  `credentials.modifyRecord`, so the credential-store lock is held across the HTTP await. Previously
  the POST happened outside the lock: two concurrent callers both redeemed the same rotating refresh
  token, which can invalidate the grant and silently sign the user out. A second caller now waits,
  sees the freshly written token, and returns it without another redemption.
- **Antigravity cold start unions the official CLI model list.** When a session had already revealed
  a model but nothing was cached on disk, the CLI union never ran and the picker stayed at that one
  model. `#hasDiskCache` / `#initialCliUnionDone` now force one union per cold start, reset on account
  switch. (A *partial warm* `catalog.json` is still served as-is — unchanged upstream behaviour, now
  covered by a documenting test.)
- **Grok thinking tiers survive a sparse re-sync.** A detail call that fails or omits `capabilities`
  no longer downgrades a model to `reasoningEfforts: false`. Tiers now resolve
  **detail → list payload → stored catalog**, and the known output cap is preserved too. The
  `/v1/models` list already embeds `capabilities` (verified against `api.x.ai`), so tiers are known
  even when every per-model detail request fails.
- **Grok output-token caps and modalities are honoured when present.**
  `max_completion_tokens` / `max_output_tokens` / `max_tokens` and `input_modalities` are read.
  **Field survey on 2026-12-09: `api.x.ai` currently declares none of these** in the list, the detail
  payload, or `capabilities` — so Grok rows legitimately have no `maxTokens` today. This is
  forward-compatible parsing, not a fix for a visible gap; a documenting test pins the real shape.
- Tests: 20 files, 216 tests.

### Changed

- `resolveGrokAccessToken` is restructured around `grokTokenNeedsRefresh()` and an internal
  `exchangeGrokRefreshToken()`; `fetchGrokCatalog()` accepts the previous entries so the controller
  can seed preservation from the stored catalog.

## 2.2.0 — 2026-12-09

Integrates **Google Antigravity (ACP)** into **3rdPartyProvider** (adapted from
`AlaIchhe/dsh-antigravity-acp` v1.3.13, itself based on `KouzakiUmi/dsh-antigravity-acp`, MIT License).
Unlike the five relay/subscription groups, Antigravity is a **native `LlmAdapter`** (Option B): it does
not write `llm-pi-ai` routes, and instead registers the `antigravity-acp` provider directly while
managing the official `agy acp` stdio process, a per-conversation loopback MCP tool bridge, and
`session/resume`. Tool execution, approval and sandboxing stay entirely inside DSH.

### Added

- **Dedicated 4th settings tab `Antigravity`.** Multi-account management (local system login plus
  isolated accounts), one-click switching, re-login, confirmed deletion, official `agy` CLI detection
  and one-click install, headless Google authorization (copyable auth URL plus pasted callback URL or
  code), Refresh Token import, and per-account plan/family quota bars with reset countdowns.
- **Native Antigravity ACP engine (`src/antigravity/`).** Per-account shared long-lived ACP process,
  truly concurrent per-conversation MCP bridge scopes, ACP 1.5+ `category === 'model'` /
  `thought_level` observation, per-model tier isolation (Hydrogen/Neon `xhigh` never leaks to
  Carbon/Claude), catalog shrink self-healing, `sessions.json` (format v3) cross-process resume,
  inactivity-based prompt timeouts, and OTel `/v1/traces` usage calibration.
- **Seamless inheritance.** Provider ID stays `antigravity-acp`, accounts stay in
  `~/.antigravity-acp-accounts` (deliberately outside `$DSH_HOME` to avoid Windows Low-integrity/MIC
  denials), and the cache stays in `$DSH_HOME/cache/antigravity-acp/`. Existing sign-ins, model
  catalog, thinking tiers and conversation mappings are reused with no re-login and no broken chats.
- **Unified `hiddenModels` with an `antigravity-acp/` prefix.** Antigravity shares the same
  `hiddenModels` list as the relay groups, but keys are prefixed so hiding
  `starapi-claude/claude-opus-5-5` never hides `antigravity-acp/claude-opus-5-5`. Toggles apply
  immediately through `syncVisibility` (emits `llm/models-updated`), not only `loader/volatile-update`.
- **Antigravity models in the Models tab and QuickTest.** Antigravity models appear in the same
  searchable list with context window and thinking tiers, carry a per-group sync status line, and can
  be verified with the built-in `pong` QuickTest. QuickTest resolves the model's own `defaultEffort`
  when no tier is chosen (avoiding `AGY_EFFORT_UNSUPPORTED`) and rejects tiers the model never declared.
- **Antigravity composer quota pill.** When an `antigravity-acp` model is active, the pill shows the
  matched family's tightest remaining percentage with 5h/weekly mini bars; the popover lists every
  quota group. It follows the active account and obeys `usagePillEnabled` / `usagePollMinutes`.
- **`antigravity` settings block** (`proxyUrl`, `agyCliPath`, `resumeSessions`, `cancelGraceMs`,
  `idleRecycleMs`, plus static `extraArgs` / timeout fields) edited in **Connection & Advanced**,
  alongside an Antigravity CLI conversation-storage card (usage stats, compact idle, prune >30 days).
- **12 `starapi/agy*` RPCs** over the existing `remote.starapi` gateway (accounts, login/callback/RT
  import, CLI install, models, quota, storage stats/maintenance). DSH's Typert registry allows one
  registration per package face, so these are merged into `remote.starapi` rather than opening a
  second `remote.antigravity` namespace.
- Tests: 19 files, 200 tests (3 real-`agy`-CLI tests skipped unless explicitly enabled).

### Fixed

- **Cordis services are never read as properties.** Reading `ctx.llm` / `ctx.subprocess` from a fiber
  that has not declared them in `inject` throws `cannot get property "llm" without inject`. That aborted
  the whole `starapi` fiber during activation, so `remote.starapi` never registered and **every** group
  (StarAPI, RC, Grok included) failed with `HTTP 404 /api/starapi/getAllStates`. Service lookup now uses
  only the soft `get()` accessor, and the Antigravity runtime binds through
  `ctx.inject(['llm','subprocess'], …)` so it stays optional and is torn down with that scope.
  `resolveAuthorizationService` had the same latent bug since 2.1.0 (only reachable in profiles without
  an authorization service) and is fixed the same way. Covered by a regression test that drives a real
  Cordis fiber which injected only `credentials`.
- **`DUPLICATE_ADAPTER` no longer takes the plugin down.** If the standalone
  `dsh-bundle-antigravity-acp` bundle is still active, `ctx.llm.registerAdapter` throws. That is now
  caught: the other five groups and the settings card keep working, and the Antigravity tab plus the
  Models sync line explain that the old plugin must be disabled/removed and DSH restarted.
- **Target-platform PATH delimiter.** `buildSubprocessEnv` joined `PATH` with the *host* delimiter, so
  a POSIX-targeted environment built on Windows used `;` and broke `agy` lookup. It now uses the
  delimiter of the requested target platform.

### Notes

- Upstream compliance red lines are preserved: quota comes only from the official
  `agy --output-format json --print /usage`; the plugin never calls Google HTTP APIs directly, never
  ships a first-party `client_secret`, never fingerprints or rewrites DSH system-prompt wording, and
  refuses **all** ACP `fs`/`terminal`/unknown permission requests. (Upstream 1.3.13 had no media
  exception either; the narrow read-only `media_*` allow-list arrives in upstream 1.3.14 and is
  tracked as pending in `docs/upstream-tracking.md`.) Verification links are whitelisted to
  `https://accounts.google.com/v3/signin/continue?...` pointing at the official Gemini auth success URL.
- Multi-account and Refresh Token import are for migrating **your own** accounts only — do not share,
  pool or resell quota (Google Antigravity ToS §6).
- Disable or remove the standalone `dsh-bundle-antigravity-acp` bundle after upgrading, then restart
  DSH, so only one plugin owns the `antigravity-acp` route.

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
