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

## Pending review

Recorded 2026-12-09 by the first upstream check. **Not yet merged.**

### Antigravity `a0fef23` → `c439650` (v1.3.14)

One commit: "托管最小 CustomAgent 裁剪、PreToolUse force_ask 双重锁死修复 #13、adapter 薄外观拆分与 #15 收尾".

| File | Change | Why it matters |
|---|---|---|
| `src/session/permission.ts` | +114/−1 | **Security**: PreToolUse `force_ask` double-lock fix (#13). Highest priority. |
| `src/session/adapter.ts` | +173/−749 | Thin-facade split; behaviour moved into new modules. |
| `src/session/session-lifecycle.ts` | new, 504 | Extracted lifecycle. |
| `src/session/turn-registry.ts` | new, 210 | Extracted turn registry. |
| `src/runtime/custom-agent.ts` | new, 113 | Managed minimal CustomAgent trimming. |
| `src/runtime/acp-runtime.ts` | +19/−1 | Launch behaviour. |
| `src/runtime/binary.ts` | +17/−1 | CLI arg construction. |
| `src/session/catalog-store.ts` | +11/−1 | Catalog (#15 follow-up). |
| `src/session/transcript.ts` | +10/−2 | Prompt serialization. |
| `src/session/turn-runner.ts` | +24/−1 | Turn handling. |
| `tests/*` | updated | Port alongside; keep our host-platform-aware edits. |

### Grok `33a5cc2` → `97b8b86`

| Commit | Why it matters |
|---|---|
| `5bef5a8` "fix: keep reasoning efforts and lock token refresh" | **Directly overlaps `src/core/grok.ts`** — check whether our port already has both behaviours or inherited the bug. |
| `97b8b86` docs-only | Ignore. |

Upstream also extracted `logic.js` (+248) and `logic.test.js` (+164); useful as a reference for
porting the fix and its regression cases into our TypeScript tests.

## Analysis of the pending changes (2026-12-09, read from actual diffs)

Priority order. "Collision" refers to the Local deviations list above.

| # | Change | Class | Our status | Recommendation |
|---|---|---|---|---|
| 1 | Grok `5bef5a8` — refresh HTTP moved **inside** `modifyRecord` | **Bug (ours)** | `src/core/grok.ts` does the token POST **outside** the lock (fetch at ~L192, `modifyRecord` at ~L229). Two concurrent callers can both spend the rotating refresh token. | **Merge first.** Small, self-contained, no collision. |
| 2 | Antigravity `catalog-store.ts` cold-start CLI union (`#hasDiskCache`, `#initialCliUnionDone`) | **Bug fix** | We only unioned CLI models when the ACP set was empty or shrink was detected. If a session had already revealed one model **and nothing was cached**, the union never ran. **Correction:** this does *not* explain ROG/Mac showing 1 model — those machines had a warm `catalog.json`, and upstream still skips the union in that case (see limitation below). | **Merge.** ~11 lines, standalone, no collision. |
| 3 | Grok `logic.js` — `outputTokenLimit()` reads `max_completion_tokens` / `max_output_tokens` / `max_tokens`; `mergeModelRows` keeps previously known efforts; `inputModalities` from payload | **Bug (efforts) + forward-compat (caps)** | **Correction after probing `api.x.ai` on 2026-12-09:** the list, detail and `capabilities` payloads declare **none** of the output-limit fields and no `input_modalities`, so the missing `maxTokens` was never a parsing bug. The real defect was dropping known tiers on a sparse/failed detail call. | **Merge.** Effort preservation is the actual win; cap/modality parsing is forward-compatible only. |
| 4 | Antigravity offloaded-media read-back (#13): `permission.ts` +114, `turn-runner.ts` +24, `transcript.ts` +10, adapter wiring | **New capability (security-sensitive)** | We refuse all native fs reads, so when agy offloads a tool image to `file://…/media_*` the model cannot read the pixels back. | **Merge with care.** Grants a narrow fs allowance (4 locks: same session, image delivered this turn, tool ∈ {read_file,view_file} + kind read, path regex + no `..` + realpath containment + all candidates canonical-equal). Needs adapter wiring. |
| 5 | Antigravity managed minimal CustomAgent: new `runtime/custom-agent.ts`, `binary.ts` +17, `acp-runtime.ts` +19, `index.ts` +1 | **New feature** | Not present. Launch args unchanged. | **Optional.** Changes how `agy acp` launches (`--add-dir/--agent`); has graceful fallback. Test on one machine first. |
| 6 | Antigravity `adapter.ts` −749 split into `session-lifecycle.ts` (504) + `turn-registry.ts` (210) | **Pure refactor** | Our adapter is the 1.3.13 shape. | **Defer** unless #4 needs it. Highest churn, collides with deviations 6 & 7. |
| 7 | Grok client extras: usage TTL 60s→5min, `withLastGood` stale hint, feature badges, default-model label | **Polish** | Our usage cache is 60s; no stale hint. | **Optional**, low value vs. churn. |
| 8 | Upstream docs / README / Mermaid | Docs | n/a | Ignore. |

Suggested batching: **2.2.1 = #1 + #2 + #3** (all fixes, low risk, no refactor). Then decide on #4
and #5 separately; #6 only if #4 forces it.

### Remaining limitation after #2 (not fixed upstream either)

`listAllModels()` still serves a **partial warm disk cache** as-is: `needsColdStartUnion` requires
`!hasDiskCache`, so a `catalog.json` holding one model is never unioned with the official CLI list
until an explicit `refreshCliModels(true)` or a detected shrink. This is the most likely reason a
machine shows fewer Antigravity models than the account actually has. Covered by a documenting test
in `tests/upstream-221-fixes.test.ts`. Possible future improvement (ours, not upstream): union once
per process even with a warm cache, or expose a "refresh catalog" action in the Antigravity tab.

## How the periodic check works

A scheduled task compares each upstream HEAD against the baseline commit above, using:

```
gh api repos/<owner>/<repo>/compare/<baseline>...<head>
```

It reports only **code** changes (ignoring docs-only commits), maps them to our paths, and flags
which of the "local deviations" a change would collide with. It must not merge anything without
explicit approval, and it updates this file only after a merge/review decision is made.
