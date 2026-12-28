# 3rdPartyProvider｜版本發展方向與技術決策

**決策日期：2026-12-28 · 基線：`@alvinlui-hk/dsh-starapi` v2.5.3（`2609bea`）**

**已決定：現階段維持 TypeScript，持續優化。** 先令用戶可以信任藥丸顯示嘅餘額，再量度長會話嘅本地處理成本，最後按數據逐項優化。以下係原定驗收計劃，唔係發佈日期；實作紀錄見 [Changelog](../CHANGELOG.md)。

**2.5.4 本地開發進度**：已分開兩端嘅分組快取，新增安全 HTTP 分類、舊值提示及離線測試。服務未提供可驗證嘅跨組錢包識別，所以一律唔跨組共用。待實機確認：原本回傳 403 嘅路線有冇恢復，唔以模擬成功代替。

**2.6.0 本地開發進度**：已完成 13 個離線場景同舊版指紋核對。5,000 條訊息撤走通知後重新對齊，p95 由 24.352 降至 2.226 毫秒；直接命中亦有改善。數據只涵蓋本地運算，詳見[測法、結果同限制](performance-2.6.0.md)。

| 建議版本 | 用戶應該感受到嘅改變 | 交付條件 |
| --- | --- | --- |
| **2.5.4 · 優先修復** | 查詢被拒時知道原因，轉組唔會睇錯餘額 | 錯誤分類、快取隔離、過期提示同回歸測試一齊完成 |
| **2.6.0 · 量度與優化** | 長對話維持正確續接，減少可量度嘅本地延遲 | 有可重跑基準、同環境前後比較，同埋會話結果一致嘅證據 |
| **2.7.x · 按需要安排** | 升級 DSH、切換供應商後，設定同狀態保持一致 | 根據實機回歸及量度結果揀工作，冇證據就唔做大重構 |

## 1. 點解留喺 TypeScript

v2.5.3 正式源碼有 58 個 `.ts` 同 9 個 `.tsx`。Node.js Host 負責 Cordis、憑證、供應商、ACP/MCP 同會話管理；React 19 Client 負責設定頁同藥丸；兩邊經 Typert RPC 溝通。參考 [Host 入口](../src/index.ts)、[Client 入口](../src/client/index.tsx) 同 [打包規則](../scripts/build-client.mjs)。

多數供應商操作都要等上游 API、登入或外部 CLI。換語言唔會解除 HTTP 403，亦唔會縮短模型本身嘅推理時間。保留 TypeScript 可以沿用現有 SDK、測試同跨平台 npm 安裝流程，代價係要主動量度同步運算對 Node.js 主執行緒嘅影響。

| 曾評估嘅方案 | 有咩價值 | 今期唔採用嘅原因 |
| --- | --- | --- |
| Rust 原生模組（Node-API） | 可加速獨立嘅 CPU 密集運算 | 要分平台編譯及驗證載入；資料轉換有成本，同步呼叫亦會阻塞 Host |
| Rust 獨立程序（Sidecar） | 可隔離崩潰，亦方便將來俾其他產品共用 | 多一個程序、通訊協議、憑證邊界同跨平台發佈流程 |
| Rust → WebAssembly | 純運算有機會跨平台重用 | 要驗證載入、記憶體複製同宿主介面；唔能夠直接取代 Cordis 或 React |

**不排期做 Rust PoC、雙引擎、全面重寫或為此升 v3。** 只有當實際工作負載持續超出已定性能目標、分析確認係本地 CPU 瓶頸，而且 TypeScript 優化仍不足，先另開評估。若產品方向改為獨立 Gateway，亦要另作決策。重新評估唔等於批准遷移。

## 2. v2.5.4：先令餘額可信

### v2.5.3 基線：已知事實同未知原因

- 用戶回報 `StarAPI 回應異常：usage HTTP 403`。呢句由 [餘額查詢](../src/core/probe.ts) 收到 `GET /v1/usage` 嘅 HTTP 回應後產生，唔係 DSH 登入錯誤。對話用另一個端點，可以同時正常運作。**403 唔等於餘額為零，亦未足以判定 Key 失效。**
- 預設端點唔帶 Key 時回覆 401，只證明當時可以連通。未取得真實 403 嘅安全錯誤分類，未能分辨係分組權限、鏡像、閘道定上游政策。現版將模擬 JSON 拒絕同 HTML 拒絕都縮成 `usage HTTP 403`。
- [Host](../src/core/controller.ts) 按 gateway 快取成功結果 60 秒；[Client](../src/client/remote.ts) 亦按 gateway 保存結果、合併請求同通知訂閱者。離線模擬兩個鏡像，Claude 成功後 Codex 曾沿用前者嘅數字；並發時 Codex 嘅 403 亦可以傳到 Claude。**已重現跨組污染，未證實佢造成上游拒絕。**

### 建議落手次序同驗收案例

| 次序 | 改動 | 最低驗收條件 |
| --- | --- | --- |
| 1 | 先補失敗案例，分開上游 HTTP、網絡、Host RPC 同格式錯誤 | 401、403、404、429、5xx、逾時、HTML、無效 JSON 各有測試；200 嘅 `0` 仍顯示零，未知格式唔當成功餘額 |
| 2 | 保留安全診斷 | 只顯示狀態、回應類型、白名單錯誤代碼及已遮蔽嘅短描述。唔顯示整頁 HTML、原始回應、授權標頭或 Key；敏感資料先遮蔽再截短。403 唔即時連續重試，唔自動改用另一組 Key |
| 3 | Host 同 Client 一齊隔離結果、進行中請求及訂閱 | 預設按組隔離；Host 以有效服務地址、分組同憑證變更代次識別範圍。Client 只用非敏感識別資料。換 Key、鏡像或移除設定後，舊請求遲到都唔可以覆蓋新狀態 |
| 4 | 保留合理嘅去重同過期提示 | 同一範圍並發只查一次。跨組只有可證明同一錢包、同一用量範圍先共用成功數值，唔共用拒絕結果。刷新失敗時只可保留同範圍舊值，標明「上次成功時間」同「刷新失敗」；冇舊值就唔顯示數字 |

**回歸測試：** [Host 測試](../tests/host-and-rpc.test.ts)、[Client 快取測試](../tests/relay-usage-client.test.ts) 同 [藥丸測試](../tests/client-ui.test.tsx) 已改為驗證同範圍去重、跨組隔離、並發失敗、強制刷新同切換後舊回應遲到。[藥丸](../src/client/usage-pill.tsx) 唔再無條件聲稱共用錢包。RC 走同類路徑；Grok、Coding Plans 同 Antigravity 唔應改變額度語義。

**實機收尾：** 用已設定嘅 Claude、Codex 分別手動刷新，記錄分組、是否自訂鏡像、狀態碼同安全錯誤類型，唔收集 Key 或真實餘額。若仍然 403，就按上游正式支援方式跟進；發佈說明只可寫「改善診斷／隔離快取」，唔可以宣稱已恢復查詢。只有成功讀到當前分組嘅正確餘額先算恢復。

## 3. v2.6.0：量度長會話，再改 TypeScript

### 首輪離線實測（v2.5.3）

Windows x64、Node.js 24.18.0，量度 [resolveAlignedPrefixOffset](../src/antigravity/session/session-reuse.ts) 單次同步執行時間。每格係 **p50 / p95，單位毫秒**；p95 代表 95% 樣本喺該時間內完成。

| 原有普通訊息數 | 歷史前綴完全相同 | 中途撤走一條暫態通知後重新對齊 |
| ---: | ---: | ---: |
| 100 | 0.19 / 0.27 | 0.45 / 0.53 |
| 1,000 | 1.78 / 2.21 | 4.19 / 4.97 |
| 5,000 | 9.36 / 11.21 | 22.40 / 24.24 |

5,000 條時，重新對齊嘅 p95 約為直接命中嘅 **2.16 倍**。優先量度前綴失配後重複遍歷、訊息序列化同暫存陣列分配。呢個係單機合成測試，唔係整輪回覆時間、用戶卡頓證據，亦唔係 Rust 比較結果。

<details>
<summary>重測方法：先構建，再喺倉庫根目錄以 Node.js ESM 執行下列程式</summary>

兩種情境分開啟動 Node.js，分別將 `retired` 設為 `false` 同 `true`。每組預熱 10 次、量度 100 次；準備輸入同建立舊指紋唔計時。只使用合成文字，唔讀真實會話。

```js
import { performance } from 'node:perf_hooks'
import { prefixHash, resolveAlignedPrefixOffset } from './dist/antigravity/session/session-reuse.js'

const retired = false
for (const n of [100, 1000, 5000]) {
  const messages = Array.from({ length: n + 1 }, (_, i) => ({
    id: String(i), role: i % 2 ? 'assistant' : 'user',
    content: [{ type: 'text', text: 'x'.repeat(256) }],
  }))
  const sent = messages.slice(0, n)
  if (retired) sent.splice(n / 2, 0, {
    id: 'notice', role: 'user', source: { kind: 'time-context', form: 'notice' },
    content: [{ type: 'text', text: 'temporary' }],
  })
  const record = retired
    ? { sentCount: sent.length, sentHash: prefixHash(sent), sentMessages: sent }
    : { sentCount: n, sentHash: prefixHash(messages, n) }
  const times = []
  for (let i = 0; i < 110; i++) {
    const start = performance.now()
    const result = resolveAlignedPrefixOffset(messages, record)
    const elapsed = performance.now() - start
    if (result?.offset !== n || result.adjusted !== retired) throw Error('alignment mismatch')
    if (i >= 10) times.push(elapsed)
  }
  times.sort((a, b) => a - b)
  console.log(n, 'p50', times[49].toFixed(2), 'p95', times[94].toFixed(2))
}
```

</details>

### 下一輪量度同採納準則

1. 加入大型工具結果、圖片卸載、壓縮檢查點、跨供應商切回、冷啟動恢復。分開記錄本地處理、CLI 啟動同上游等待；同步記錄峰值記憶體、事件迴圈延遲同不必要嘅歷史重播次數。
2. 先用分析工具定位成本，再逐項試減少重複序列化、陣列複製或同一輪重複計算。唔好單憑訊息 ID 跨輪重用舊結果，因為宿主可以原地裁剪內容。
3. **建議採納門檻，唔係已達成嘅承諾：** 同機、同 Node 版本、同輸入，前後各跑至少 3 輪，取各輪 p95 嘅中位數。目標場景改善至少 15%，常用直接命中路徑回退不多於 5%；波動大就加樣重測。任何錯誤續接、遺失歷史、重複送出工具結果或明顯記憶體回退都唔接受。未見穩定收益就只保留量度工具同測試。

## 4. v2.7.x 及往後：維護兼容，按證據揀工作

- **升級驗證**：以 DSH `0.3.0-rc.2` 為最低目標，抽測 `0.3.x` 同 `0.4.x` 嘅啟動、設定讀寫、藥丸刷新及 ACP 切回。聲明範圍 `>=0.3.0-rc.2 <1.0.0-0` 只係版本檢查，唔等於已實測所有未來 `0.x`。
- **保持接駁方式**：Client 靜態依賴維持 `slots`、`remote`，動態解析冒號／點號服務鍵；瀏覽器 bundle 保持零 `node:*` 匯入。維持 Node 22 CI、React 19、現有 package／provider ID、已存設定同 Antigravity 系統帳戶支援。
- **控制重構範圍**：如果多個供應商反覆出現同類快取問題，先抽出共用嘅 TypeScript 請求管理邏輯；如果會話處理冇持續瓶頸，就唔加引擎抽象層。上游變更繼續按 [追蹤紀錄](upstream-tracking.md) 逐項評估。

## 5. 每版發佈前核對

- [ ] 執行 `npm run check`，核對 Windows／Ubuntu CI、Client 打包限制同該版新增嘅回歸案例。2026-12-28 排查時只重跑咗 3 檔 29 項相關測試，全部通過；唔代表新驗收案例已完成。
- [ ] 用測試 profile 驗證安裝、升級及回退，確認 Key、模型顯示設定同帳戶選擇保留；未測平台或上游限制要列明。
- [ ] 發佈紀錄分開寫「已修復」「只改善診斷」「仍待上游確認」。核對 npm、GitHub Release 同市場索引版號一致。
- [ ] 更新本報告嘅基線、實測結果同下一個優先項目。技術方向如有改變，另記日期、證據同決定，唔好將提案當成已批准工作。
