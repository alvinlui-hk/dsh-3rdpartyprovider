# 3rdPartyProvider for DSH

喺 DeepSeek Harness（DSH）一站式管理四個第三方中轉（relay）供應商、**Grok（xAI 訂閱）** 同 **Google Antigravity（ACP）**：**StarAPI Claude**、**StarAPI Codex（GPT）**、**RC Claude**、**RC Codex（GPT）**（RC 即係 `api.site`）、**Grok（SuperGrok / X Premium 設備碼 OAuth 免 API Key 登入）**，以及經官方 `agy acp` 接入嘅 **Google Antigravity**（多帳號、原生思考檔位、家族額度）。裝好之後喺 **設定 → 3rdPartyProvider** 貼入對應分組嘅 API Key、用 xAI 訂閱登入，或者喺 **Antigravity** 分頁管理 Google 帳號，插件會自動偵測／同步帳號可用模型與思考級別、支援隨時開關顯示／隱藏模型，並喺對話輸入框旁即時顯示中轉站餘額、Grok 訂閱用量或 Antigravity 家族額度百分比。

非官方插件，同 StarAPI、RightAPI（api.site）、xAI、Google、OpenAI、Anthropic、DeepSeek 冇關係。Grok（xAI 訂閱）整合部分改編自開源項目 [`TuDouPn/dsh-grok-xai`](https://github.com/TuDouPn/dsh-grok-xai)（MIT License）；Antigravity（ACP）整合部分改編自 [`AlaIchhe/dsh-antigravity-acp`](https://github.com/AlaIchhe/dsh-antigravity-acp) v1.3.13（基於 [`KouzakiUmi/dsh-antigravity-acp`](https://github.com/KouzakiUmi/dsh-antigravity-acp)，MIT License）。README 下面有作者提供、含推薦碼嘅中轉供應商註冊連結；按供應商計劃條款，使用推薦連結可能令作者獲得推薦獎勵。

> **v2.0 新升級亮點**
>
> - **獨立設定頁（`設定 → 3rdPartyProvider`）**：採用 [`dsh-provider-ui`](https://github.com/AlaIchhe/dsh-provider-ui) 統一介面規範，分設 **供應商與 Key**、**Antigravity**、**模型**、**連接與高級** 四個分頁，自動跟隨 DSH 淺色／深色／第三方主題。
> - **模型搜尋與顯示／隱藏開關（`hiddenModels`）**：喺「模型」分頁即時搜尋、按供應商分組、逐個開關模型或一鍵全選／全不選，唔使手動刪改設定；內置快速 `pong` 實測調用卡。
> - **對話輸入框旁「餘額藥丸」**：揀中 `starapi-*` 或 `rc-*` 模型時，點擊藥丸可以睇今日請求數、Token、刷新狀態同診斷。自 2.5.4 起按分組隔離餘額，亦可喺進階頁關閉。
> - **可視化熱更新進階設定 + 強類型 Typert RPC**：直接喺介面改鏡像域名（`roots`）、藥丸刷新間隔與探測逾時，儲存即生效，唔使手改 `cordis.patch.yml` 或重啟 DSH；前後端統一走 `remote.starapi` 強類型 RPC。
> - **無痛升級**：package 名 `@alvinlui-hk/dsh-starapi`、插件 ID `starapi`、四個供應商 ID（`starapi-claude`、`starapi-codex`、`rc-claude`、`rc-codex`）同本機憑證庫 Key 名全部保留，舊版升級後現有對話同已存 Key 唔使重貼。
>
> **v2.2 新增：Google Antigravity（ACP）**
>
> - **獨立 `Antigravity` 分頁**：本機系統帳號＋多隔離帳號一鍵切換、重新登入、確認刪除；官方 `agy` CLI 偵測與一鍵安裝；無頭主機可複製授權連結再貼回調網址／授權碼，亦支援 Refresh Token 匯入；每個帳號顯示套餐與各家族 5 小時／每週額度條及重置倒數。
> - **原生 ACP 引擎（唔經 `llm-pi-ai`）**：直接註冊 `antigravity-acp` 供應商，按帳號共享常駐 `agy acp` 進程，每個對話獨立 MCP 工具橋真正並發；工具審批、執行與沙箱全部留喺 DSH。支援 `session/resume` 跨重啟接返舊對話。
> - **無縫繼承**：供應商 ID 保持 `antigravity-acp`、帳號目錄保持 `~/.antigravity-acp-accounts`、緩存保持 `$DSH_HOME/cache/antigravity-acp/`，原有登入、模型目錄、思考檔位同會話映射直接沿用，唔使重新登入。
> - **統一 `hiddenModels`（加 `antigravity-acp/` 前綴）**：同中轉組共用一份隱藏清單但加前綴隔離，隱藏 `starapi-claude/claude-opus-5-5` 唔會連帶隱藏 Antigravity 同名模型；開關即時生效，並可喺「模型」分頁用快速 `pong` 實測。
> - **升級後請停用獨立版 `dsh-bundle-antigravity-acp` 再重啟 DSH**，確保只有一個插件擁有 `antigravity-acp` 路由；若未停用，本插件會偵測到衝突並喺介面提示，其餘五組照常運作。
> - **合規**：額度只經官方 `agy --output-format json --print /usage` 取得，插件零直連 Google HTTP、零自管 OAuth `client_secret`、零指紋對抗；多帳號與 RT 匯入僅限遷移**本人**帳號，請勿共用、池化或轉售額度（Google Antigravity ToS §6）。

## 供應商註冊邀請連結

以下係作者提供嘅推薦註冊連結，連結內含推薦碼：

- **StarAPI**（StarAPI Claude、StarAPI Codex）：[註冊 StarAPI](https://www.starapi.io/register?aff=XG9U534DC4FT)
- **RightAPI**（RC Claude、RC Codex；本插件 RC 組預設 API 位址為 `api.site`）：[註冊 RightAPI](https://rightapi.io/register?aff=9bb2d133)

使用與否完全自願；請先自行查看供應商條款、收費及私隱政策。作者可能按供應商推薦計劃獲得獎勵。

## 點解需要呢個插件

四個分組各有陷阱，手動加供應商好容易中伏：

**StarAPI Claude 組**：模型列表睇落係 OpenAI 格式，但只接受 **Anthropic Messages + adaptive thinking**。揀 OpenAI Responses，或者揀 Anthropic Messages 但冇開 adaptive 開關，結果都係：攞到模型列表，但一揀思考級別就 HTTP 400：

```text
claude-fable-5-2 requires adaptive thinking; omit thinking or use thinking.type=adaptive and output_config.effort
```

**StarAPI Codex 組**：用 OpenAI Responses，但有四個伏位：

- `reasoning.effort: "none"` StarAPI 照收，但當 `medium` 跑 —— 即係「關思考」係假嘅；
- `xhigh` 同 `max` 其實用得，但手動設定好容易漏；
- 列表入面嘅 `gpt-image-*` 係圖像模型，唔識對話，加落去只會喺選用嗰陣先失敗；
- 手動聲明嘅 route 冇寫 `contextWindow`，DSH 會當 1,000,000 token，但實際上限細得多，長對話會撞牆。

**RC Claude 組（api.site）**：用 OpenAI Responses，實測發現：

- `off`/`none` 係**假關**——送 `none` 照樣思考，所以插件唔提供「關」；
- `low`/`medium`/`high`/`xhigh`/`max` 全部接受，`max` 真係思考多啲；
- RC Claude 組唔回報 `reasoning_tokens`、唔 echo effort，所以插件用 HTTP 狀態（200/400）嚟判斷級別支援；
- 渠道更新後已下架嘅模型（404）會自動略過，暫時 503（上游帳號耗盡）嘅模型會保留並標「未驗證」；
- 手動設定冇寫 `reasoningEfforts` 會被當成非思考模型。

**RC Codex 組（api.site）**：用 OpenAI Responses，實測發現：

- **任何級別名都回 200**：連唔存在嘅級別都照收並當 `high` 跑；部分模型收到 `max` 會降做 `xhigh`。插件會核對回傳嘅 `reasoning.effort` 係咪等於請求嗰個；
- **`none` 有真有假，而且會變**：`gpt-5.6-sol` 送 `none` 會回 `none`、思考 0 token，係真關；`gpt-6.1-sol`、`gpt-6-astra` 送 `none` 會回 `low`，`gpt-6-sol`、`gpt-6.2-sol`、`gpt-6.2-astra`（2026-12-08 實測）會回 `medium`，全部都係假關。插件**只會喺連接時實測見到 `none` 原樣回傳**先提供「關」，唔會靠內置表估；舊設定如果喺假關模型留低咗「關」，卡片會提示 `off-fake` 並提供一鍵修復；
- `minimal` 喺幾個模型會回 400 `Upstream request failed`，所以唔提供；
- `codex-auto-review` 係審查工具模型，唔係對話模型，插件會自動略過。

插件會逐個模型實測之後先寫設定：

| 設定 | StarAPI Claude | StarAPI Codex | RC Claude | RC Codex |
|---|---|---|---|---|
| Gateway | starapi.io | starapi.io | api.site | api.site |
| `api` | `anthropic-messages` | `openai-responses` | `openai-responses` | `openai-responses` |
| `baseURL` | 根位址 | 根位址 + `/v1` | 根位址 + `/v1` | 根位址 + `/v1` |
| `compat.forceAdaptiveThinking` | `true` | — | — | — |
| `compat.allowEmptySignature` | `true` | — | — | — |
| 思考級別 | 實測（新模型冇 `off`） | 實測（冇 `off`/`minimal`） | 實測（冇 `off`，`none` 係假關） | 實測回傳級別（`off` 只喺真關嘅模型，送 `none`） |
| 最大輸出 | 實測（128K 向下試） | 128K | 實測（128K 向下試） | 實測（128K 向下試） |
| 上下文 | pi-ai 目錄：4.5 代 200K，其餘 1M | 272K（目錄冇嘅新型號都用呢個 fallback） | 4.5 代 200K，其餘 1M | 272K |
| 模型清單 | 略過調用唔到嘅 | 略過調用唔到嘅 + 圖像模型 | 略過 404 嘅 | 略過 404 嘅 + 工具模型 |

## 安裝

以下安裝例子固定用已發佈嘅 `2.6.3`。唔使先裝中間版本，亦唔好同時安裝兩份。如果連唔到 npm，可以用 GitHub Release 嘅 `.tgz` 附件。

2.6.3 包含 Grok「重新登入」同模型發現修正。要搵新模型，請喺相應供應商卡片 **重新同步／掃描**；「模型」分頁嘅 **重新讀取清單** 唔會重新探測中轉、Grok 或 Coding Plan。Grok 只同步當前登入返回嘅聊天模型（未標價嘅亦可以同步）；網頁或 App 見到嘅型號唔代表同時經插件介面提供。

Grok 額度顯示：xAI 冇回傳總額度時，會保留有提供嘅方案、分項用量、重置時間同預付餘額。要核對實際額度，可以去 [Grok 官方 Dashboard](https://grok.com/dashboard)。

需要 DeepSeek Harness **`0.3.0-rc.2` 或以上（已原生兼容 `0.3.x` 及 `0.4.0-rc.1` / `0.4.x`）**（2.5.0 起改用 React 19 客戶端運行時，唔再支援 DSH 0.2.x），同有 Web 介面嘅 profile（Desktop 或 `dsh web`）。插件係 DSH bundle，請用 DSH 插件管理器安裝；單獨喺其他資料夾執行 `npm install` 唔會將插件加入 DSH profile。

> **注意**：v2.0 起改用 TypeScript + `rolldown` 構建，Git 倉庫唔提交 `dist/`，因此**唔支援直接貼 `github:` 或 GitHub source archive 網址安裝 v2.x**；請用下面嘅 **npm 包名** 或 **GitHub Release 附帶嘅 `.tgz` 檔案網址** 安裝。v1.3.x 嘅 tag archive 仍然可以照舊安裝。

如果插件已裝舊版：DSH 插件管理器暫時唔支援原地升級同一個 package（直接安裝新版會回 `already-installed`），要**先移除舊版，再安裝新版**。移除插件唔會刪除已存 Key，亦唔會刪除 `llm-pi-ai` 入面嘅供應商設定；package 名、插件 ID、供應商 ID 都刻意保持不變（Windows 由 1.3.1 升級到 2.0.0 實測：四組供應商、`displayName`、`baseURL` 同 Key 全部保留，唔使重新輸入）。唔好同時裝兩份。更新後請完全關閉再開 DSH 一次，等 Host 半邊載入新版本。

### 方法一：由 npm 安裝（推薦）

喺 DSH **插件 → 添加插件** 嘅「包名或地址」貼入（建議指定版本）：

```text
@alvinlui-hk/dsh-starapi@2.6.3
```

或者用 CLI：

```bash
dsh plugin --profile <profile> add @alvinlui-hk/dsh-starapi@2.6.3
```

`dsh plugin` 後面嘅參數會直接傳俾 pnpm。如果 `dsh` 唔喺 PATH，Windows 嘅 launcher 喺 `%LOCALAPPDATA%\Programs\DeepSeek Harness\resources\runtime\cli\bin\dsh.cmd`（macOS 位置未核實，請喺 app bundle 入面搵）。

安裝後確認版本係 `2.6.3`，而且只有一個 `starapi` entry。

### 方法二：由 GitHub Release `.tgz` 安裝

喺 DSH **插件 → 添加插件** 嘅「包名或地址」貼入 Release 附件網址：

```text
https://github.com/alvinlui-hk/dsh-3rdpartyprovider/releases/download/v2.6.3/alvinlui-hk-dsh-starapi-2.6.3.tgz
```

如果你下載咗 `.tgz` 落本機，亦可以貼入佢嘅絕對路徑。用路徑安裝後請保留原檔，profile 之後重裝依賴仍可能需要讀取佢。

### 方法三：用 DSH 入面嘅 Agent

要求 Agent「將目前 DSH profile 嘅 `@alvinlui-hk/dsh-starapi` 更新到 `2.6.3`，保留設定、登入同模型路由」。確認安裝結果係 `2.6.3`、`application: applied`（或者依介面提示正常重啟），唔好將包名貼去一般對話就當成安裝完成。

其他裝置可以直接複製[完整更新 prompt](docs/upgrade-prompts/2.6.3.md)。

### 方法四：由本地源碼構建安裝

```bash
git clone https://github.com/alvinlui-hk/dsh-3rdpartyprovider.git
cd dsh-3rdpartyprovider
npm ci
npm run build
dsh plugin --profile <profile> add file:/path/to/dsh-3rdpartyprovider
```

## DSH Discover 市場索引

本 repo 提供一份第三方社群索引：

```text
https://raw.githubusercontent.com/alvinlui-hk/dsh-3rdpartyprovider/main/market/index.json
```

喺有啟用 DSH Plugin Market／Discover 嘅 profile，將呢個 URL 加入自訂 index，就可以由索引瀏覽並安裝固定版本。現時 DSH 官方 profile 預設未必有啟用自訂 market bundle 或設定任何 index；加咗呢個檔案唔會自動令插件出現喺所有用戶嘅 Discover。呢份係**社群索引，唔係 DSH 官方目錄收錄或背書**。

- **2.0.0 起**：索引來源係 npm（`"source": { "type": "npm" }`），因為 Git 倉庫唔包含構建好嘅 `dist/`。
- **1.3.x**：索引版本以 Git commit 固定喺對應 tag 嘅 commit，無需 npm package。

## 內置供應商嘅模型規格點樣嚟

Qwen Token Plan、Z.ai、MiniMax 三個內置供應商嘅新模型（`qwen4-max`、`MiniMax-M4`、`glm-5.4` 等）喺 DSH 內置嘅 pi-ai 目錄入面冇資料，所以掃描出嚟嘅新 row 只有 ID，冇上下文、輸出上限同思考級別。插件而家自動補返，優先次序係：

1. **保留你手動設定嘅欄位。** 掃描只加新模型；手動補齊時只填未有值嘅欄位，唔會改已設定嘅上下文、輸出上限或者思考級別。
2. **[models.dev](https://models.dev)**：公開、每日更新嘅模型目錄。插件喺背景讀取，每個供應商分開計 24 小時 cache，並隨插件附一份快照，離線都用得。
3. **實測例外**：已知例外可補回目錄缺漏；唔會將舊版兜底當成新嘅實測值。
4. 以上都冇資料嘅模型，保持淨 ID，**唔會估**。

思考級別揀單只列出**效果真係唔同**嘅級別，唔係 API 肯收嘅全部值 —— 好多廠商乜值都回 200，然後靜靜雞映射去隔籬一格。

「**補齊 N 個模型嘅規格**」掣要先㩒先會寫入設定，掃描本身唔會改已有嘅 row。掣喺 models.dev 載入完成後先會出現（通常一兩秒）。

## 驗證紀錄

**v2.4.2（Windows 開發機，2026-12-10）**：全量代碼審查、安全加固與配額顯示修復。保護三個內置 catalog 供應商喺 100% 隱藏或清理非套餐模型時唔會誤刪 DSH 路由設定；修正無推理階梯模型嘅 `specFillPending` 歸零、Coding Plan 空值轉型誤報耗盡、Grok 剩餘額度燈號反轉、Windows `rundll32` 安全開啟 OAuth URL、`AGY_CLIENT_INFO.version` 版本解析、`/v1/traces` 限量非同步 Gzip 解壓與 `SessionStore` 未載入前並發寫入合併。`npm run check`：25 檔、337 通過、3 跳過。

**v2.4.1（Windows 開發機，2026-12-10）**：模型規格改為由 [models.dev](https://models.dev) 自動解析，唔再逐個模型人手填表。實測確認：第一次 `getAllStates()` 喺 source 冷啟動時 **1 ms** 返到（唔會等網絡），背景載入後先出現「補齊規格」掣；真實 models.dev fetch 成功，disk cache 只存三個 provider（幾 KB）。寫測試期間捉到兩個自己嘅 bug（ladder 順序、非 object JSON 回應被當成功）。`npm run check`：24 檔、315 通過、3 跳過。

**v2.4.0（Windows 開發機，2026-12-09）**：合併 `@alvinlui-hk/dsh-coding-plan-usage` v1.1.1。三張內置供應商卡下面加咗「訂閱額度」面板，對話框加咗額度藥丸。實測確認三個 provider 都即時顯示額度 —— **Qwen cookie 由舊記錄自動讀到，無縫迁移，唔使重新登入**。之後停用咗舊插件（`include:coding-plan-usage` → `enabled: false`，依賴保留可回滾）。`npm run check`：23 檔、270 通過、3 跳過。

移植時刻意改動：登入瀏覽器改用 `ctx.subprocess` 並以 abort signal 停止，取代上游嘅 `child_process.spawn` + `taskkill`/`pkill` 進程樹掃描，避免誤殺無關瀏覽器。

**v2.3.0（Windows 開發機，2026-12-09）**：新增管理三個 **DSH 內置 catalog 供應商**（`qwen-token-plan`、`zai`、`minimax`）。DSH 自己嘅模型發現對內置路由只回傳安裝時 bundled 嘅 catalog，唔會查 endpoint，所以 `qwen4-max`、`MiniMax-M4`、`glm-5.4` 一直睇唔到。實測證實三個 endpoint **都有** live 清單（Qwen 24、Z.ai 13、MiniMax 10），插件於是用 DSH 已存嘅 key 直接查。

實機結果：三張卡掃描全部成功，Qwen 新增 7 個（含 `qwen3.7-max`、`deepseek-v4.1-flash-1017`、`glm-5.4`）、Z.ai 新增 10 個 GLM、MiniMax 新增 7 個（含 **`MiniMax-M4`**）。**掃描前後設定檔 diff 係 24 行新增、0 行刪除或修改** —— 手調嘅 `qwen4-max`（`thinkingFormat: qwen` 同六檔 reasoningEfforts）同 `glm-5.4`（`thinkingFormat: zai`、`maxTokensField`）位元組不變。`npm run check`：21 檔、233 通過、3 跳過。

過程中修正一個真 bug：`rootFor()` 沿用中轉站導向嘅 `normalizeBaseURL()`，會剝走結尾 `/v1`，令 Qwen `…/compatible-mode/v1` 變成 `…/compatible-mode`，模型清單回 HTTP 404。已改為保留內置 endpoint 完整路徑並加回歸測試。

**v2.2.0（Windows 開發機 + ROG_STRIX_18，2026-12-09）**：DSH `0.2.2-rc.5`；開發機 Node `v24.18.0`（`link:` 指向本 repo），ROG Node `v24.14.1`（由 npm 安裝 `2.0.1 → 2.2.0`）。源碼 `npm run check`：19 個測試檔、201 通過、3 跳過（跳過係需要真實 `agy` CLI 嘅測試）。npm tarball shasum `602f0d9a…35ed`（155 檔）同 ROG 下載核對一致；npm 包同 GitHub Release 附件只有 5 個文字檔嘅換行符差異，150 個 `dist/` 檔位元組相同。

實機確認：`include:starapi` `fiberPhase: active`、冇 diagnostic；四個分頁（供應商與 Key／Antigravity／模型／連接與高級）全部開到，冇 `HTTP 404`。**2.0.0 已知問題已解決** —— ROG 顯示 `claude-opus-4-8` 後 route 即時寫入（10621 → 10956 bytes），隱藏後即時移除並回到基線 10621 bytes，狀態行係「已同步到模型選擇器」。Antigravity（ACP）：官方 CLI 安裝成功、帳號登入、模型清單列出、QuickTest 回 `pong`（ROG 4381 ms），`agy.exe` 由 `DeepSeek Harness.exe` 啟動（ROG PID 69956），隱藏鍵正確寫成 `antigravity-acp/<id>`。root／baseURL 即時同步並完整還原；兩次完全重啟後版本、憑證雜湊、隱藏模型、正式 baseURL 全部保留；`rc-codex` 冇假 `off`。

**前綴隔離實測（開發機，三組同名 `claude-opus-5-5`）**：只隱藏 StarAPI Claude 嗰個之後，`hiddenModels` 冇出現 `rc-claude/claude-opus-5-5` 或 `antigravity-acp/claude-opus-5-5`；還原後 28 個鍵同基線完全一致，兩條 relay route 仍保留該模型。

**Antigravity 對話額度藥丸實測（開發機）**：揀 Antigravity 模型後，對話輸入框旁見到額度藥丸，㩒開 Popover 有各家族額度詳情。至此 2.2.0 所有使用者可見功能都已實機確認。

**未逐項驗證（如實記錄）**：Antigravity 額度藥丸只喺開發機實測，ROG／Mac 未抄錄原文；Mac 重啟後模型分頁狀態行、Mac Grok 登入狀態、ROG Popover 內容同進階頁欄位值亦未抄錄。ROG 冇同名模型所以前綴隔離改由開發機補測；Grok 登入喺 ROG 標 N/A。`$DSH_HOME/cache/antigravity-acp/sessions.json` 喺只跑 QuickTest 時唔會生成 —— 屬預期：QuickTest 冇傳 `sessionId`，冇會話映射可寫；而進階頁「已保存會話」統計讀嘅係官方 `agy conversations list`，係另一個儲存。清空 root 後 `roots.claude` 會寫成 `""` 而非刪鍵，`baseURL` 已正確還原，只係外觀差異。

**v2.2.0（Apple Silicon Mac，macOS 27.2，2026-12-09）**：由 `2.0.0` 升級到 `2.2.0`，DSH `0.2.2-rc.5`，npm shasum 核對一致。**2.0.0 喺 Mac 嘅失敗點已解決**：隱藏 `claude-opus-4-8` 後 `starapi-claude` route 即時移除該模型、隱藏鍵返回；改為顯示時 route 即時加入。狀態行原文包括「StarAPI Claude · 已同步到模型選擇器」同「Google Antigravity（ACP） · 已掛載原生 ACP 路由（顯示 1 / 共 1 個）」。Antigravity：帳號已登入（Google AI Pro · Trial）、額度顯示正常、QuickTest 回 `pong`（5223 ms）、ACP server 由 `/Users/cplui/.local/bin/agy` 啟動（PID 13689）、隱藏鍵正確寫成 `antigravity-acp/gemini-4-hydrogen` 並在還原後消失。`antigravity-acp` 唔會出現喺 `llm-pi-ai.providers`（原生 adapter，屬設計）。兩次完全重啟後版本 2.2.0、`fiberPhase: active`、隱藏模型同正式 baseURL 全部保留。

**byte 數漂移已查證（唔係插件問題）**：Mac 報告記錄切換後 byte 數冇回到基線（8008 → 7000 → 6665），但 route 同隱藏鍵語意正確。開發機對測試前備份做整檔 diff，證明 hiddenModels 開關一輪係 **byte-neutral**：唯一差異係 `disabled: false` 一行，由 `plugin_manager` 啟用插件時 DSH 自己寫入（+18 bytes）。ROG 亦精確回到基線 10621。所以 Mac 嘅漂移來自報告已記錄嘅同期使用者操作（測試連線令憑證改變、`rc-claude` route 4→2、新增 6 個 `xai/` 隱藏鍵），唔係同步路徑改寫檔案。

**安裝注意（DSH 工具層，非本插件）**：Mac 首次 `install_bundle` 曾回 `a registry must be an http(s) URL: `（空 registry），明確帶 `https://registry.npmjs.org/` 重試即成功。另外獨立版 bundle 嘅正確名稱係 `dsh-bundle-antigravity-acp`（唔係 `@deepseek-ai/...`）。Mac 本身早已冇將佢列入啟用 bundles，所以停用回 `changed: false`，UI 亦無衝突提示。

**v2.0.0（Windows，2026-12-08）**：DSH `0.2.2-rc.5`，profile 以 `link:` 指向本 repo。`npm run check`（Host + Client 雙 typecheck、build、vitest）44 個測試全部通過，`dist/client.js` 冇 `node:*` import。實機確認：四組連接／模型偵測完成；喺「模型」分頁隱藏 23 個模型、重啟 DSH 後，對話模型選單只剩低揀選咗嘅模型（四組分別 2／2／4／2 個），profile 由插件自動同步寫入。

**v2.0.0 實機測試（Windows 同 Apple Silicon Mac，2026-12-08）**：兩部機下載到嘅套件 SHA-1 都同 npm 同 GitHub Release 一致。安裝、四組連接同模型偵測都正常，源碼 `npm run check` 喺 Node 22（arm64）同 Node 24 都通過。Windows 由 1.3.1 升級，設定同 Key 全部保留；macOS 路徑有空格亦冇問題，冇 Gatekeeper 或者權限彈窗。**已知問題**：喺「模型」分頁即時開關模型，`hiddenModels` 會即刻儲存，但 `llm-pi-ai` 嘅模型清單冇跟住更新，三部機都重現到。2.0.1 改成儲存之後即刻經 RPC 同步，並加咗每組同步狀態。喺 Windows 開發機實測（2026-12-08），顯示同隱藏都喺大約 0.2 秒內寫入 `llm-pi-ai`。2.0.0 event 路點解寫唔入，原因仲未查到，詳情見 [CHANGELOG](CHANGELOG.md)。

**v1.3.1（macOS，2026-11-25，歷史紀錄）**：喺一部 Apple Silicon Mac 完成驗證：DSH `0.2.2-rc.5`，由指定 GitHub tag 首次安裝，插件管理器回報 `application: applied`、`warnings: []`，安裝 package 同 tag 原始碼核對一致。用戶實際確認插件名稱、圖示及設定頁四張供應商卡正常；四組連接／模型偵測完成，預設模型及其他原有供應商設定保留。Node `v26.12.1` 執行指定自動測試，47 通過、0 失敗、0 跳過。限制：該次測試冇按四張卡嘅獨立「測試」掣，卡片最終冒煙調用未驗證；context window 等部分值係程式設定或 fallback，唔應視為長上下文實測。v2.0.0 嘅 macOS 結果見上。

## 使用

1. **供應商與 Key**：去 **設定 → 3rdPartyProvider → 供應商與 Key**，喺中轉分組卡片貼上 API Key 並㩒 **連接並偵測**（如之前已存 Key 可直接㩒 **用已儲存嘅 Key 連接**）；或者喺 **Grok（xAI 訂閱）** 卡片㩒 **登入 SuperGrok / X Premium**，打開驗證頁輸入一次性代碼即可免 Key 登入並同步 xAI 實時模型、推理級別與價格（如果你之前裝過獨立版 `dsh-grok-xai`，請喺插件頁停用或移除舊插件，現有 `llm-pi-ai/xai` OAuth 登入同模型設定會自動無縫沿用，唔使重新登入）。如舊有手動設定有誤，卡片會提示原因並提供一鍵 **修復**；你自己加嘅 `displayName`、`headers` 之類嘅欄位會保留，其他供應商唔會郁。
2. **Antigravity（ACP）**：去 **Antigravity** 分頁，直接用本機「主帳號（系統登入）」，或者㩒 **新增帳號登入** 完成 Google 授權（無頭主機可㩒 **複製授權連結**，喺瀏覽器完成後貼返回調網址／授權碼再㩒 **提交回調**；亦可用 **匯入 RT** 遷移本人帳號）。未偵測到官方 CLI 時㩒 **安裝官方 CLI**。多個帳號㩒 **切換使用** 即時生效，每張卡下面顯示套餐與各家族額度。升級後記得喺插件頁停用或移除獨立版 `dsh-bundle-antigravity-acp` 再重啟 DSH。
3. **模型開關與測試**：去 **模型** 分頁，可搜尋模型或點擊開關即時顯示／隱藏模型（`hiddenModels`），並用下方 **快速測試調用** 驗證路線與思考級別（Antigravity 模型一樣揀得到）。隱藏一組全部模型會暫時移除該組路線，重新開返唔使再偵測。2.0.1 起，模型清單上面每個已連接嘅組都有一行同步狀態：灰色即係已同步；警告色即係有問題，例如「同步失敗」會附錯誤原文，「需要修復」即係嗰組未㩒 **修復** 之前，開關唔會生效。測試或者報問題時，請將呢幾行原文抄低。
4. **對話餘額／額度藥丸**：喺對話輸入框揀選 `StarAPI Claude`、`StarAPI Codex`、`RC Claude` 或 `RC Codex` 下嘅模型，輸入框旁會自動顯示中轉餘額藥丸，點擊可查看今日請求數與 Token 或手動刷新；揀 Grok 模型顯示訂閱用量；揀 Antigravity 模型則顯示該家族最緊絀嘅剩餘額度與 5 小時／每週迷你進度條。
5. **連接與高級**：如需改用鏡像域名（`roots`）、調整探測逾時、或開關餘額藥丸與刷新間隔，喺 **連接與高級** 分頁修改後㩒 **儲存高級設定** 即時生效。同一頁亦可設定 Antigravity 出網代理（`proxyUrl`）、官方 CLI 路徑（`agyCliPath`）、跨進程恢復會話、空閒回收與取消寬限時間，並查看／壓縮／清理 Antigravity CLI 會話磁碟儲存。

卡片上其他掣：

- **重新偵測模型**：中轉服務加咗新模型、或者之前偵測嗰陣佢壞咗，呢個再測一次。
- **更換 Key**：換另一條 Key。
- **移除供應商**：刪除該組設定；可以揀埋刪除已儲存嘅 Key。四組互不影響。

## 要知道嘅限制

- **偵測會用少量額度。** 每個模型大約 2 至 6 個極短請求。
- **餘額以目前分組為準**：即使兩組可能共用錢包，亦唔會借用另一組嘅 Key 或餘額。相同分組、鏡像同憑證先重用快取。「舊值」代表刷新失敗，請撳開睇上次成功時間；冇可靠舊值時唔會當成餘額為零。
- **查詢被拒（HTTP 403）**：對話同 `/v1/usage` 係兩個接口。先核對目前分組同鏡像，撳「刷新餘額」；若持續被拒，可向中轉站提供分組、HTTP 狀態、回應類型（例如 HTML 或 JSON）同顯示嘅錯誤代碼。唔好傳送 API Key、完整回應或餘額。插件唔會藉轉組重試繞過拒絕。
- **Key 要對應分組。** 用錯分組嘅 Key 會被拒絕，因為對方列表冇呢組嘅模型。
- **中轉服務臨時 503 時仍可寫入預設設定**，未實測模型會標明「未驗證」同原因，服務恢復後㩒「重新偵測模型」即可。單一次 5xx 或者斷線會重試一次，唔會因為一次抖動就標「未驗證」。
- **中轉服務本身嘅故障插件解決唔到。** `503 All compatible upstream candidates were exhausted` / `All available accounts exhausted` 係上游冇可用帳號，同設定無關；「快速測試調用」會原文顯示呢類錯誤。
- **「關思考」只喺真係關到嘅模型先有。** 連接時插件會實測：Claude 用 `thinking.type=disabled`，Codex 用 `none`。中轉站拒絕嘅模型（例如 StarAPI `claude-opus-5-5`／`claude-sonnet-5-5` 會回「requires adaptive thinking」），或者表面接受但其實冇關到嘅模型（api.site `gpt-6-sol`、`gpt-6.2-sol`、`gpt-6.2-astra`，2026-12-08 起），都唔會有「關」。唔揀級別就係模型自己嘅預設（通常係 `medium`／`high`）。
- **插件唔會自動改你嘅預設模型。** 如果你嘅 `agent-default-model` 指向一個已下架或者已隱藏嘅模型，要另外轉去一個用到嘅模型。
- **上下文唔係中轉實測值。** Claude 按 pi-ai 目錄：4.5 代 200K，其餘 1M；Codex 用 272K fallback。
- **RC 工具 `call_id` 限制**：`api.site` 只接受 1–64 個 `[a-zA-Z0-9_.:-]` 嘅 `call_id`；目前方案 A 沿用 DSH `llm-pi-ai`，暫未能喺插件層改寫工具 ID（架構已預留 `ProviderBackend` 擴展介面供日後獨立 Adapter 方案使用）。
- **Antigravity 需要官方 `agy` CLI。** 生成鏈路只有一條：官方未修改嘅 `agy acp`（stdio）。搵唔到 CLI 就唔會有模型，可喺 Antigravity 分頁一鍵安裝，或者喺 **連接與高級** 指定 `agyCliPath`。
- **Antigravity 思考檔位只係上游聲明嘅。** 只認 ACP 1.5+ 嘅 `category === 'model'` 同 `thought_level`；模型冇聲明嘅檔位唔會憑空出現（例如 Carbon 冇 `xhigh`），請求未聲明檔位會直接報 `AGY_EFFORT_UNSUPPORTED`。
- **Antigravity 額度係官方 CLI 讀數，唔係直連 Google。** 只行 `agy --output-format json --print /usage`，單次冷啟約 6–7 秒，Host 側有 2 分鐘緩存；Google 要求二次驗證時會顯示官方白名單驗證連結。
- **Antigravity 同一時間只可以一個插件擁有路由。** 若獨立版 `dsh-bundle-antigravity-acp` 仍然啟用，本插件會捕捉 `DUPLICATE_ADAPTER` 衝突、喺介面提示，其餘五組照常運作，但 Antigravity 要等你停用舊插件並重啟 DSH 先會由本插件接管。
- **Antigravity 帳號目錄刻意放喺 `$DSH_HOME` 之外**（預設 `~/.antigravity-acp-accounts`）：Windows 上 DSH 會將整棵 `$DSH_HOME` 標成 Low 完整性，官方 ACP server 喺嗰度寫登入態會被 MIC 拒絕。

## 私隱與安全

- API Key 只存入 DSH 本機憑證庫（`$DSH_HOME/.credentials.yaml`）嘅 `STARAPI_CLAUDE_API_KEY` / `STARAPI_CODEX_API_KEY` / `RC_CLAUDE_API_KEY` / `RC_CODEX_API_KEY`，絕不寫入 `cordis.patch.yml`、不回傳前端、寫入日誌與測試輸出前均經過脫敏。呢個憑證檔由 DSH 核心管理，內容係**明文**，插件冇另外加密（macOS 實測權限係 `600`，即係只有你自己個帳戶讀到）。請唔好將 `$DSH_HOME` 同步去雲端硬碟，亦唔好加入版本控制。
- 插件只會向你設定嘅中轉位址發請求：`/v1/models`、`/v1/messages`、`/v1/responses`、`/v1/usage`。預設 StarAPI 用 `https://www.starapi.io`，RC 用 `https://api.site`。
- 前後端通訊經 DSH `TypertRemoteService`（`remote.starapi`）受宿主登入同來源檢查保護；未登入或者頁面來源被拒絕（HTTP 401／403）時，設定頁會提示重新整理頁面或重開 DSH。中轉站自己拒絕 Key 會另外顯示「唔接受呢條 Key」，兩者唔會混淆。

## 進階：改中轉位址

最簡單係喺 **設定 → 3rdPartyProvider → 連接與高級** 直接改，儲存即生效。亦可以喺 profile 嘅 `cordis.patch.yml` 手動加：

```yaml
- id: starapi
  config:
    baseURL: https://your-starapi-mirror.example   # 覆寫 StarAPI（claude + codex）
    roots:
      rc-claude: https://your-rc-mirror.example    # 覆寫 RC Claude
      rc-codex: https://your-rc-mirror.example     # 覆寫 RC Codex
```

`roots` 可以用任何分組 id（`claude` / `codex` / `rc-claude` / `rc-codex`）做 key，逐組覆寫；有 `roots` 嘅分組會優先用 `roots`。

## 開發與發佈

現階段維持 **TypeScript + React**。2.6.0 包含 2.5.4 嘅餘額修正，並優化 Antigravity 長會話比對，沿用舊會話格式。詳見[版本發展方向](docs/roadmap.md)、[離線性能報告](docs/performance-2.6.0.md)同[版本紀錄](CHANGELOG.md)。

```bash
npm ci
npm run typecheck   # Host + Client 雙 tsconfig 嚴格類型檢查
npm run build       # tsc 編譯 Host + rolldown 打包 dist/client.js（零 node:* 檢查）
npm test            # vitest 離線單元測試、RPC 契約與 React UI 測試（用本機假中轉伺服器，四組）
npm run check       # 依序執行 typecheck → build → test
npm run bench:session # 由源碼構建 Host，離線量度會話比對；唔讀真實歷史或啟動 agy
npm pack            # 打包 .tgz
```

- **發佈**：推送匹配 `package.json` 版本號嘅 `v*` git tag（例如 `v2.0.0`）後，[`.github/workflows/publish.yml`](.github/workflows/publish.yml) 會執行 `npm run check`、打包 `.tgz` 上傳至 GitHub Release，並以 `--provenance` 發佈到 npm。自動發佈到 npm 需要先喺 GitHub Repo Settings 設定 `NPM_TOKEN` secret 同建立名為 `npm` 嘅 environment；未設定時可以喺本機 `npm login` 後執行 `npm publish`。
- **發佈新版本時**：記得喺 `market/index.json` 嘅 `versions` 最前面加一筆新版本記錄（npm 來源，`publishTimestamp` 用 npm 發佈時間嘅 Unix 秒）。

## License

[MIT](LICENSE)
