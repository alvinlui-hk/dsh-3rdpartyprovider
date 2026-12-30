# Upstream tracking

3rdPartyProvider merges code from two upstream plugins. This file records the **exact baseline
each merge was taken from**, so a periodic check can tell "already reviewed" apart from "new".

Update this file whenever an upstream change is merged **or** explicitly reviewed and declined.

## Merged sources

| Upstream | Our integration | Baseline commit | Baseline version | Merged in |
|---|---|---|---|---|
| [`AlaIchhe/dsh-antigravity-acp`](https://github.com/AlaIchhe/dsh-antigravity-acp) | `src/antigravity/**`, `src/shared/agy-*.ts`, Antigravity tab | `a0fef23` | 1.3.13 | 2.2.0 |
| [`TuDouPn/dsh-grok-xai`](https://github.com/TuDouPn/dsh-grok-xai) | `src/core/grok.ts`, Grok card / pill | `33a5cc2` | 1.3.0 | 2.1.0 |

> **Baselines stay pinned even after a partial merge.** 2.2.1 took *selected fixes* from newer
> upstream commits, not the whole commit. Advancing the baseline to upstream HEAD would make the
> weekly check report "no updates" and silently hide the unmerged remainder. Only advance a baseline
> when the upstream commit has been merged **in full** (or every remaining item explicitly declined).

### Selectively merged (baselines intentionally unchanged)

| Our release | Upstream source | What was taken | What was NOT taken |
|---|---|---|---|
| 2.2.1 | Grok `5bef5a8` (in `33a5cc2..97b8b86`) | Refresh exchange moved inside the credential lock; effort preservation (extended with a list-payload fallback); forward-compatible output-cap / `input_modalities` parsing | Upstream `logic.js` module split, `withLastGood` stale-usage hint, usage TTL 60s→5min, client feature badges / default-model label |
| 2.2.1 | Antigravity `c439650` (v1.3.14) | `catalog-store.ts` cold-start CLI union (`#hasDiskCache`, `#initialCliUnionDone`, `shrinkDetected`) | Offloaded-media allow-list (#13), managed minimal CustomAgent, `adapter.ts` −749 split into `session-lifecycle.ts` / `turn-registry.ts`, and the related `permission.ts` / `turn-runner.ts` / `transcript.ts` / `binary.ts` / `acp-runtime.ts` changes |
| 2.5.2 | Antigravity `a0fef23..e9b4eb4` (v1.3.15–v2.2.2, 8 curated fixes) | (1) CLI `settings.json` permission isolation via `--cli_dir_name dsh-bridge` (`runtime/isolated-cli-settings.ts`, `binary.ts`, `acp-runtime.ts`, fail-closed); (2) DSH Stage-1 tool-result middle-pruning & `image/offload` skeleton matching (`historyMessageMatches`, `coreSkeletonHash`) + transient `user` `notice`/`snapshot` retirement (#26); (3) 512K `AGY_ACP_EFFECTIVE_MAX_CONTEXT_WINDOW` cap in `CatalogStore.resolveModel` (#22); (4) Dynamic per-session `cwd` via `get()`-only `workingDirectory`/`sessions` lookup (#29); (5) 180s MCP timeout recovery (`http.requestTimeout = 0`, `hasMatchingLateToolResults` #19/#20, mid-turn HTTP disconnect cleanup #28), shared-link sibling session isolation (`hasOtherLiveSessionsOnLink`), symmetric `usesTools → !needsTools` `reset-fresh`, and launch `AbortSignal` unbinding; (6) `resetPending: true` self-healing across `-32002` & `reset-fresh` rebuild failures (#23) + 48-bit random `McpToolBridge` `#instanceId` `callId` prefix (#17); (7) DSH 0.3.0 built-in `'ABORTED'` / `'UNSUPPORTED_CONTENT'` failure codes via `agyLlmError()`; (8) `redact.ts` (`Basic` auth, `\u0026` query secrets, redact-before-slice), `.` rejection in `MCP_DIRECT_TOOL_NAME_RE`, `-32603` permission handler error code, and count-based `remaining_amount` (`remainingAmount`) quota buckets | Managed `CustomAgent` + offloaded-media `fs` allow-list (#13) + `enableNativeImageGeneration` Nano Banana (#25); compaction `session/fork` (`evaluateCompactionForkSource` #16 / v2.0.2); `v2.1.0` full-repo module split (`round-orchestrator.ts`, `session-lifecycle.ts`, `turn-registry.ts`) and `watchEvents` streaming RPC |
| 2.5.3 | Antigravity v2.5.0–v2.5.2 DSH 0.4 dual-compat subset + DSH `0.4.0-rc.1` upgrade guides | Widened `engines.dsh` & DSH peers to `>=0.3.0-rc.2 <1.0.0-0` (`@deepseek-ai/cordis` `>=4.2.0 <5.0.0-0`); upgraded `devDependencies` to `@deepseek-ai/dsh-*@0.4.0-rc.1` & `@deepseek-ai/cordis@~4.3.0`; migrated `LlmRequestPurposeMap` augmentation to `@deepseek-ai/dsh-llm/types`; dual-key `remote:starapi`/`remote.starapi` & `remote:settings`/`remote.settings` client lookup with `inject: ['slots', 'remote']`; `spine-checkpoint`/`spine-fold` (`dsh-live-compact`) recognition; `lastAssistantFromOtherProvider` cross-provider tool switchback `reset-fresh` | Antigravity v2.6.0 breaking removal of primary system account & `dsh-provider-ui@2.0.0` (Node `>=24.22.3` only) migration in v3.0.0 (intentionally declined to preserve Node 22 CI, DSH `0.3.x` compatibility, and seamless system-account support) |

### Own plugin merged in full

| Our release | Source | Notes |
|---|---|---|
| 2.4.0 | `@alvinlui-hk/dsh-coding-plan-usage` v1.1.1 — local working tree at `C:\Users\alvin\dsh-plugins\dsh-coding-plan-usage` (commit `cd09f9f` **plus uncommitted work**) | Ported to `src/core/plans.ts`, `src/core/qwen-login.ts`, `src/core/plan-controller.ts`, `src/client/settings/PlanQuotaPanel.tsx`. **The GitHub/npm 1.1.1 does NOT contain the Model setup helper** (328 uncommitted lines in `client.js`); that helper was superseded by our own plan-aware scanning in 2.3.0, so it was not ported. The standalone plugin is disabled in the dev profile; its dependency is retained for rollback. |

Deliberate deviation from that source: the sign-in browser runs under `ctx.subprocess` and is stopped
by aborting its spawn signal, instead of `child_process.spawn` + `taskkill`/`pkill` tree scans.

### Data sources (not code)

| Source | Used for | How it is consumed | If it breaks |
|---|---|---|---|
| [`models.dev`](https://models.dev) (`https://models.dev/api.json`) | Model capability specs for the three built-in coding-plan providers (context, output cap, modalities, effort levels) — `src/core/model-specs.ts` | Read in the background at runtime (24h disk cache holding only our three providers), with a bundled snapshot (`src/core/models-dev-snapshot.ts`, refreshed by `node scripts/update-model-specs.mjs`) as the offline fallback. Rows a live probe disproved are overridden in `SPEC_EXCEPTIONS`. | Degrades, never fails: stale cache → bundled snapshot → bare `{ id }` rows. No code is executed from it. |

Things worth re-checking when models.dev changes: the provider ids we read (`alibaba-token-plan`,
`zai-coding-plan`, `minimax`), and the `reasoning_options[].values` shape. Both are pinned by tests.

Secondary (not merged directly, watch only if the fork stalls):
[`KouzakiUmi/dsh-antigravity-acp`](https://github.com/KouzakiUmi/dsh-antigravity-acp) — original
upstream of the AlaIchhe fork.

## Where upstream code lives in this repo

Antigravity is a near-verbatim port under `src/antigravity/`, so upstream diffs map almost 1:1:

| Upstream path | Our path |
|---|---|
| `src/accounts/**`, `src/bridge/**`, `src/protocol/**`, `src/runtime/**`, `src/session/**` | `src/antigravity/<same>` |
| `src/shared/model-groups.ts` | `src/shared/agy-model-groups.ts` |
| `src/shared/rpc-contract.ts` | `src/shared/agy-rpc.ts` (DTOs/codecs only; invocations live in `src/shared/rpc-contract.ts` as `agy*`) |
| `src/index.ts` | `src/antigravity/host.ts` |
| `src/client/**` | `src/client/settings/AntigravityTab.tsx`, `src/client/agy-quota-shared.tsx`, plus hooks in `ModelsTab` / `AdvancedTab` / `SettingsCard` / `usage-pill` |
| `src/storage/atomic-json.ts` | merged into `src/storage/atomic-json.ts` |

Grok was **rewritten**, not copied: upstream `index.js` / `logic.js` logic maps to
`src/core/grok.ts` (parsers, token refresh, efforts) and `src/core/controller.ts` (OAuth attempt
state). Compare behaviour, not file layout.

## Local deviations that must survive any merge

Do not blindly overwrite these — they are deliberate fixes on our side:

1. **Cordis service access**: never read `ctx.llm` / `ctx.subprocess` / `ctx.authorization` as
   properties. Use `get()`; bind via `ctx.inject(['llm','subprocess'], …)`. Upstream declares
   module-level `inject`, we do not (Antigravity must stay optional).
2. **`DUPLICATE_ADAPTER` guard** in `src/antigravity/host.ts` — upstream has no equivalent.
3. **`hiddenModels` prefix**: ours is `antigravity-acp/<id>` inside the shared starapi list;
   upstream uses bare ids. `extractAgyHiddenModelIds()` bridges them.
4. **Target-platform PATH delimiter** in `src/antigravity/runtime/process-env.ts`.
5. **Single inject scope** guard (`_mountRequested`).
6. **`LlmRequestPurposeMap` augmentation** in `src/antigravity/session/adapter.ts` for
   `session-title` / `compaction` (needed by our stricter TS config).
7. **`agyLlmError()`** wrapper (`runtime/abort.ts`) instead of `new LlmError(msg, customCode)`,
   because our `@deepseek-ai/dsh-llm` types restrict codes to `BuiltinLlmFailureCode`.
8. **Grok**: `resolveAuthorizationService` is `get()`-only; OAuth token refresh stays inside
   `credentials.modifyRecord`.

## Port fidelity audit (2026-12-09)

Every file under `src/antigravity/` was compared against upstream `a0fef23` after stripping comments,
whitespace and CRLF. **24/30 files are code-identical.** The other 6 differ only by the deliberate
deviations listed above (`agyLlmError()` wrapper, `LlmRequestPurposeMap`, target-platform PATH
delimiter). **No porting omissions.** Re-run this audit after any merge.

Note: `session/permission.ts` is code-identical to `a0fef23`, which confirms upstream 1.3.13 had
**no** offloaded-media allow-list. We refuse all ACP `fs`/`terminal` permission requests.

## Pending review (deferred items as of 2026-12-17)

Reviewed up to **Antigravity `e9b4eb4` (v2.2.2)** and **Grok `97b8b86` (v1.4.0)** on 2026-12-17.
Baselines remain pinned at `a0fef23` and `33a5cc2` because the architectural/optional items below
were intentionally deferred rather than merged in full:

| Upstream | Range reviewed | Remaining unmerged items | Status / Rationale |
|---|---|---|---|
| Antigravity | `a0fef23..e9b4eb4` (v1.3.14–v2.2.2) | Managed minimal `CustomAgent` (`runtime/custom-agent.ts`), PreToolUse hook `force_ask`, offloaded-media `fs` read-back allow-list (#13), and `enableNativeImageGeneration` Nano Banana `generate_image` (#25) | **Deferred.** Requires adopting managed `CustomAgent` + native `fs` read permissions; we currently keep `disableBuiltInTools: true` and refuse all native `fs`/`terminal` requests. |
| Antigravity | `a0fef23..e9b4eb4` (v1.3.15–v2.0.2) | Compaction `session/fork` (`evaluateCompactionForkSource` #16, `messageId` truncation, mid-turn compaction fork) | **Deferred.** High complexity; compaction checkpoints currently fall back cleanly to `reset-fresh` cold replay, while Stage-1 tool-result pruning & `notice`/`snapshot` retirement are now handled zero-replay via `historyMessageMatches` + `coreSkeletonHash`. |
| Antigravity | `a0fef23..e9b4eb4` (v2.1.0–v2.1.3) | Full-repo refactor (`round-orchestrator.ts`, `session-lifecycle.ts`, `turn-registry.ts`, `core/`), `watchEvents` streaming RPC | **Deferred.** Pure structural churn colliding with Local Deviations 1, 2, 3, 5, 6 & 7; DSH `0.3.0` + React 19 + `dsh-provider-ui 1.1.2` + warm-cache per-account CLI union were already completed natively in `2.5.0`–`2.5.1`. |
| Grok | `33a5cc2..97b8b86` (v1.3.0–v1.4.0) | `logic.js` module split, `withLastGood` stale-usage hint, usage TTL 60s→5min, client feature badges / default-model label | **Declined in 2.2.1** (no new upstream commits since `97b8b86`). Both functional fixes (`modifyRecord` refresh lock & effort preservation) are already covered in `src/core/grok.ts`. |

> **Note on the earlier warm-cache CLI union limitation (2026-12-09):** Solved by our own `2.5.1`
> per-account warm-cache CLI union (`CatalogStore` unions warm `catalog.json` entries with live
> `agy models` output once per account/process and resets on account switch).

### Antigravity v3.0.3 follow-up (2026-12-30)

Reviewed [`e9b4eb4..f940926`](https://github.com/AlaIchhe/dsh-antigravity-acp/compare/e9b4eb4...f940926) against the latest session report and our v2.6.x source. Keep the full-merge baseline pinned. This is not a wholesale v3 migration.

| Area | Recommendation / status |
|---|---|
| Effective context | **Selectively adopted in 2.6.2.** [Upstream `7a571d1`](https://github.com/AlaIchhe/dsh-antigravity-acp/commit/7a571d12e0c1a9e6ee69eaae543bd62db7404ba3) and [upstream test claims](https://github.com/AlaIchhe/dsh-antigravity-acp/blob/f940926a723ac3cd08a2d7415765f089f37890e5/docs/claims.md) distinguish the older CLI's 512,000 prompt-compaction threshold from verified limits on newer runtimes. Our policy checks the live official ACP handshake and effective override, keeps the legacy ceiling otherwise, and does not introduce a global environment default or apply those limits to unknown models. |
| Small hardening candidates | Single-handle bounded settings-file reads; safe native-tool denial diagnostics; distinguish transient primary-account probes from definitive revocation. Port separately, without changing tool or account policy. |
| Conversation stability | Port the non-evicting oversized-prompt guard and replay trimming after testing our existing checkpoint/fingerprint compatibility. Treat MCP tool preload, retry/cooldown and cold boot as a separate lifecycle change. |
| Later, with runtime verification | Compare real native ACP `turnUsage` against the existing accounting path before removing OTel, and verify Windows installer behavior separately. |
| Keep unchanged | No removal of the primary account, no dependency-floor or UI major upgrade, no managed CustomAgent/permission hook rollout, no enterprise gateway, no streaming quota rewrite. Existing DSH dual-key and checkpoint/switchback work remains in place. |

## How the periodic check works

A scheduled task compares each upstream HEAD against the baseline commit above, using:

```
gh api repos/<owner>/<repo>/compare/<baseline>...<head>
```

It reports only **code** changes (ignoring docs-only commits), maps them to our paths, and flags
which of the "local deviations" a change would collide with. It must not merge anything without
explicit approval, and it updates this file only after a merge/review decision is made.
