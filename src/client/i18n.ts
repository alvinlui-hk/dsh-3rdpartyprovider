/**
 * Web Client internationalization (Cantonese `zh` + English `en`), integrated
 * with DSH's `ctx.get('locale')` service and safe offline fallback for unit tests.
 */
import React from 'react'
import { decodeCodedError, PACKAGE_NAME } from '../shared/rpc-contract.js'
import type { GrokProductUsageView } from '../shared/rpc-contract.js'

export const CLIENT_LOCALE_NS = PACKAGE_NAME

export interface ClientLocaleServiceLike {
  getSnapshot(): { active: string; revision: number }
  subscribe(fn: () => void): () => void
  register(ns: string, locale: string, dict: Record<string, string>): () => void
  bind(ns: string): (key: string, params?: Record<string, string | number>) => string
}

export const CLIENT_LOCALE_ZH: Record<string, string> = {
  'settings.title': '3rdPartyProvider',
  'settings.subtitle': '管理 StarAPI、RC（api.site）第三方中轉、Grok（xAI 訂閱）同 Google Antigravity（ACP）：自動偵測／同步模型與思考級別、按需隱藏模型，並喺對話框旁顯示實時餘額或訂閱用量。',
  'settings.tablist': '3rdPartyProvider 設定分頁',
  'settings.tab.providers': '供應商與 Key',
  'settings.tab.antigravity': 'Antigravity',
  'settings.tab.catalog': '內置供應商',
  'settings.tab.models': '模型',
  'settings.tab.advanced': '連接與高級',
  'settings.noDescribe': '宿主未提供 settings.describe，暫時未能編輯進階同隱藏模型設定。',
  'settings.readonly': '目前設定為唯讀或者未搵到插件設定條目，未能直接儲存。',
  'settings.saving': '儲存緊…',
  'settings.saved': '已儲存並即時生效。',
  'settings.saveAdvanced': '儲存高級設定',
  'settings.discard': '放棄修改',

  'group.title.claude': 'StarAPI Claude',
  'group.title.codex': 'StarAPI Codex',
  'group.title.rc-claude': 'RC Claude',
  'group.title.rc-codex': 'RC Codex',
  'group.title.grok-xai': 'Grok（xAI 訂閱）',
  'group.title.antigravity-acp': 'Google Antigravity（ACP）',
  'group.title.qwen-plan': 'Qwen Token Plan',
  'group.title.zai': 'Z.ai GLM Coding Plan',
  'group.title.minimax': 'MiniMax Coding Plan',

  'catalog.intro.qwen-plan': 'DSH 內置供應商。內置目錄落後於官方，所以呢度直接用你已存嘅 QWEN_TOKEN_PLAN_API_KEY 查官方 live 清單，將新模型（例如 qwen4-max）加入路由。',
  'catalog.intro.zai': 'DSH 內置供應商。用已存嘅 ZAI_API_KEY 查 api.z.ai live 清單，將新 GLM 模型（例如 glm-5.4）加入路由。',
  'catalog.intro.minimax': 'DSH 內置供應商。用已存嘅 MINIMAX_API_KEY 查官方 live 清單，將新模型（例如 MiniMax-M4）加入路由。',
  'catalog.badge.noKey': '未存 Key',
  'catalog.badge.usingBuiltin': '用內置目錄',
  'catalog.noKeyHint': '請先喺 DSH「設定 → 模型」為呢個供應商填好 API Key（憑證名 {ref}），之後返嚟㩒掃描。',
  'plan.searchesLabel': '網頁搜尋',
  'plan.daysLabel': '訂閱剩餘日數',
  'plan.title': '訂閱額度',
  'plan.refresh': '刷新',
  'plan.month': '本月',
  'plan.fiveHour': '5 小時',
  'plan.week': '本週',
  'plan.session': '本節（5 小時）',
  'plan.searches': '網頁搜尋：{used} / {total}',
  'plan.remainingDays': '訂閱剩餘 {days} 日',
  'plan.qwenHint': 'Qwen 推理 Key 讀唔到額度，需要 qwencloud.com 瀏覽器登入。會開一個獨立 Edge／Chrome 視窗（唔係你日常瀏覽器），只讀 qwencloud.com cookie，用完即關。',
  'plan.signInBrowser': '開瀏覽器登入',
  'plan.cancelLogin': '取消登入',
  'plan.loginPending': '已開啟登入視窗，請喺嗰度完成 Qwen Cloud 登入。完成後呢度會自動更新。',
  'plan.pasteCookie': '手動貼 Cookie',
  'plan.cookiePlaceholder': '貼上 qwencloud.com cookie',
  'plan.save': '儲存',
  'plan.signOut': '登出並刪除 cookie',
  'plan.noKey': '未偵測到供應商 API Key，請先喺 DSH 模型設定填好。',
  'plan.keyRejected': '供應商額度端點拒絕咗現有 API Key（401／憑證無效），請喺 DSH 模型設定檢查或更新。',
  'plan.err.PLAN_SIGN_IN_REQUIRED': '登入已過期，請重新登入。',
  'plan.err.PLAN_UPSTREAM_FAILED': '供應商額度 API 回應異常（呢啲係非公開 API，可能隨時改）。',
  'plan.err.PLAN_NO_USAGE': '供應商冇回傳額度數據。',
  'plan.err.PLAN_BROWSER_MISSING': '搵唔到 Edge 或 Chrome。',
  'plan.err.PLAN_BROWSER_FAILED': '瀏覽器除錯連線失敗。',
  'plan.err.PLAN_LOGIN_TIMEOUT': '登入逾時（5 分鐘）。',
  'plan.err.PLAN_COOKIE_INVALID': 'Cookie 格式唔啱。',
  'catalog.tabIntro': '呢三個係 DSH 內置供應商，Key 同 endpoint 由 DSH 管理。DSH 嘅模型發現對內置路由只睇安裝時 bundled 嘅目錄，唔會問官方，所以新模型要喺呢度掃描先會出現。',
  'catalog.scan': '掃描官方模型清單',
  'catalog.scanning': '掃描緊…',
  'catalog.appendOnlyHint': '掃描只會新增未列出嘅模型 ID，而且只限你個訂閱計劃官方支援嘅型號；你現有嘅模型設定（思考級別、compat、上下文）一律原封不動。呢個供應商屬於 DSH，唔會喺呢度移除。',
  'catalog.unsupportedHint': '有 {count} 個已設定模型唔喺你個計劃官方支援清單內：{ids}。佢哋唔會扣計劃額度，可能改用按量計費或者直接失敗。',
  'catalog.prune': '清理 {count} 個計劃外模型',
  'catalog.fillSpecs': '補齊 {count} 個模型嘅規格',
  'catalog.fillSpecsHint': '有 {count} 個模型可以補齊上下文、輸出上限或思考級別。只會按目錄補返未填嘅欄位，唔會改你已設定嘅值。',
  'catalog.pruneConfirm': '會移除以下 {count} 個唔屬於你訂閱計劃嘅模型：\n\n{ids}\n\n其餘模型同所有設定（Key、思考級別、compat）完全不動。確定？',
  'group.intro.claude': '貼上 StarAPI Claude 分組嘅 API Key，自動偵測可用 Claude 模型並開啟 adaptive thinking。Key 只會存入本機憑證庫。',
  'group.intro.codex': '貼上 StarAPI Codex 分組嘅 API Key，自動偵測可用 GPT 模型同真實思考級別（StarAPI 將 "none" 當 medium 跑，故唔提供「關」）。Key 只會存入本機憑證庫。',
  'group.intro.rc-claude': '貼上 RC（api.site）Claude 分組嘅 API Key，自動偵測可用 Claude 模型同思考級別（RC 行 OpenAI Responses，假關唔提供）。Key 只會存入本機憑證庫。',
  'group.intro.rc-codex': '貼上 RC（api.site）Codex 分組嘅 API Key，核對回傳級別，只喺 none 真係關到思考嘅模型提供「關」。Key 只會存入本機憑證庫。',
  'group.intro.grok-xai': '用 SuperGrok 或 X Premium 訂閱經 xAI 設備碼 OAuth 登入（免 API Key）。登入後自動同步 xAI 實時模型、推理級別與價格，憑證由 DSH 憑證庫保管並自動續期。',
  'group.storedKeyHint': '憑證庫已經存有呢個分組嘅 Key，可以直接連接而唔使再貼。',

  'badge.checking': '檢查緊…',
  'badge.ready': '已連接',
  'badge.idle': '未連接',
  'badge.repair': '需要修復',
  'badge.working': '設定緊',
  'badge.notLoaded': '已儲存，未生效',
  'badge.allHidden': '已全部隱藏',
  'badge.modelsCount': '{visible} / {total} 個模型顯示中',

  'repair.intro': '現有設定有問題：',
  'repair.suffix': '。㩒「修復」會重新偵測並自動改正。',
  'repair.sep': '；',
  'reason.protocol': '用咗呢組模型唔接受嘅協議',
  'reason.adaptive': '冇開 adaptive thinking，一揀思考級別就會 400',
  'reason.off-ignored': '聲明咗「關思考」，但中轉站會照樣思考',
  'reason.off-fake': '有模型聲明咗假「關思考」或 minimal（會照思考或回 400）',
  'reason.non-chat': '包含咗唔識對話嘅模型（例如圖像模型）',
  'reason.no-levels': '有模型冇聲明思考級別',
  'reason.context': '上下文窗口同目錄唔一致（DSH 預設 1M 會令 4.5 代撞牆）',
  'group.notLoadedHint': '設定已寫入，但 DSH 未載入呢個供應商。請重啟 DeepSeek Harness。',
  'group.allHiddenHint': '呢組模型已喺「模型」分頁全部設為隱藏，所以暫時唔會出現喺模型選擇器。',

  'action.keyLabel': 'API Key',
  'action.keyPlaceholder': '貼上 sk-…',
  'action.showKey': '顯示',
  'action.hideKey': '隱藏',
  'action.connect': '連接並偵測',
  'action.connectStored': '用已儲存嘅 Key 連接',
  'action.repair': '修復',
  'action.redetect': '重新偵測模型',
  'action.changeKey': '更換 Key',
  'action.cancel': '取消',
  'action.remove': '移除供應商',
  'action.removeConfirm': '確定移除？再㩒一次',
  'action.forgetKey': '同時刪除已儲存嘅 Key',
  'action.refreshAll': '重新整理狀態',

  'phase.starting': '開始緊…',
  'phase.key': '驗證緊 Key…',
  'phase.models': '測試緊模型 {done} / {total}…',
  'phase.saving': '寫入緊設定…',

  'note.dropped': '以下模型喺列表入面，但你個帳號實際調用唔到，已略過：{models}',
  'note.skipped': '以下模型唔係對話模型（例如圖像或工具模型），已略過：{models}',
  'note.unverified': '有 {count} 個模型未能完成實測（{reason}），暫時用咗預設設定；中轉回復正常後可㩒「重新偵測模型」。',
  'note.upstreamDown': '中轉服務目前呢組模型全部調用唔到（{reason}），已先寫入預設設定；等服務回復後㩒「重新偵測模型」。',

  'effort.off': '關',
  'effort.minimal': '極低',
  'effort.low': '低',
  'effort.medium': '中',
  'effort.high': '高',
  'effort.xhigh': '極高',
  'effort.max': '最高',

  'models.hint': '開關會即時更新 DSH 模型選擇器。「重新讀取清單」會刷新 Antigravity；要重掃中轉、Grok 或 Coding Plan，請去相應供應商卡片。規格以供應商資料、實測或目錄為準。',
  'models.unknown': '未確認',
  'models.searchPlaceholder': '搜尋模型名稱、供應商或思考級別…',
  'models.refresh': '重新讀取清單',
  'models.refreshing': '讀取緊…',
  'models.selectAll': '全部顯示',
  'models.selectNone': '全部隱藏',
  'models.empty': '仲未連接任何第三方供應商；請先喺「供應商與 Key」或 Antigravity 分頁連接。',
  'models.noMatch': '搵唔到符合條件嘅模型。',
  'models.clearSearch': '清除搜尋',
  'models.allHiddenWarn': '所有已偵測模型都設為隱藏，模型選擇器暫時唔會顯示呢啲供應商。',
  'models.unverifiedTag': '未驗證',
  'models.contextMeta': '上下文 {value}',
  'models.maxOutMeta': '輸出 {value}',
  'models.priceMeta': '輸入 {input} · 輸出 {output} /1M',
  'models.cachedPriceTitle': '緩存輸入：{price} /1M',
  'models.longCtxPriceTitle': '長上下文（> {threshold}）：輸入 {input} / 輸出 {output} /1M',
  'models.effortsMeta': '思考：{value}',
  'models.reasoningFixed': '固定（無強度選項）',
  'models.reasoningNone': '非推理',
  'models.imageTag': '圖片',
  'models.sync.written': '已同步到模型選擇器',
  'models.sync.unchanged': '已同步',
  'models.sync.removed': '已同步：全部隱藏，已暫時移除呢組',
  'models.sync.failed': '同步失敗：{error}',
  'models.sync.skippedRepair': '需要修復，hiddenModels 暫時唔生效（{reasons}）',
  'models.sync.skippedRunning': '偵測緊，完成之後先同步',
  'models.sync.skippedNoEditor': '呢個 profile 冇 config editor，改唔到模型清單',
  'models.sync.skippedCatalogProtected': '內置供應商保護：不可全部隱藏（否則會刪除 DSH 內置路由設定），請至少保留顯示 1 個模型',
  'models.sync.pending': '未同步',

  'test.title': '快速測試調用',
  'test.desc': '經 DSH 原生 LLM 服務發送一次短請求（pong），驗證目前生效中嘅路線與思考級別。',
  'test.groupLabel': '供應商分組',
  'test.modelLabel': '模型',
  'test.effortLabel': '思考級別',
  'test.defaultEffort': '預設（high）',
  'test.modelDefaultEffort': '模型預設',
  'test.run': '發送測試',
  'test.running': '測試緊…',
  'test.thought': '有思考',
  'test.noThought': '冇思考',
  'test.ok': '✓ {model}（{effort}，{ms} ms，{thought}）→「{text}」',
  'test.fail': '✗ {model}：{message}',

  'advanced.hint': '以下設定支援熱更新，按下方「儲存高級設定」後即時生效（唔使重啟 DSH）。更改中轉站域名會自動套用到已連接嘅供應商。',
  'advanced.rootsTitle': '自訂中轉站域名（Mirror / 代理根網址）',
  'advanced.rootsDesc': '留空即用官方預設網址（StarAPI 為 https://www.starapi.io，RC 為 https://api.site）。無需手動加 /v1。',
  'advanced.rootInvalid': '請輸入有效嘅 http:// 或 https:// 網址（或留空用預設值）。',
  'advanced.pillTitle': '對話輸入框餘額藥丸與探測預算',
  'advanced.pillEnabled.label': '喺對話輸入框旁顯示中轉站餘額藥丸',
  'advanced.pillEnabled.desc': '當對話揀中 StarAPI、RC 或 Grok（xAI）模型時，自動顯示中轉餘額或訂閱用量，點擊可查看詳情。',
  'advanced.pollMinutes.label': '餘額自動刷新間隔（分鐘）',
  'advanced.pollMinutes.desc': '預設 5 分鐘（範圍 0–60）。設為 0 只會停用定時刷新；開啟、切換分組、改設定或手動刷新時仍會查詢。',
  'advanced.probeTimeoutMs.label': '單次模型探測逾時（毫秒）',
  'advanced.probeTimeoutMs.desc': '預設 25000（範圍 5000–120000）。',
  'advanced.probeBudgetMs.label': '整組偵測總時間上限（毫秒）',
  'advanced.probeBudgetMs.desc': '預設 150000（範圍 15000–600000）；超時未測完嘅模型會套用安全預設值。',
  'advanced.invalidRange': '請輸入允許範圍內嘅整數。',

  'usage.balanceLabel': '中轉餘額',
  'usage.todayRequests': '今日請求',
  'usage.todayTokens': '今日 Token',
  'usage.activeRoute': '目前路線',
  'usage.requestsValue': '{count} 次',
  'usage.tokensValue': '{tokens}',
  'usage.stale': '舊值',
  'usage.staleAt': '刷新失敗 · 上次成功：{time}',
  'usage.forbidden': '查詢被拒',
  'usage.refresh': '刷新餘額',
  'usage.refreshing': '刷新緊…',
  'usage.close': '關閉',
  'usage.loading': '讀取緊…',
  'usage.failed': '讀取失敗',
  'usage.unknown': '未知',
  'usage.popoverTitle': '{relay} 帳戶用量',
  'usage.inlineSummary': '餘額 {balance} · 今日 {requests} 次請求',

  'err.KEY_INVALID': '{relay} 唔接受呢條 Key。請檢查有冇貼錯，或者貼咗另一個分組嘅 Key。',
  'err.KEY_MALFORMED': '呢串字唔似 API Key（太短、太長或者夾雜空白）。',
  'err.NO_KEY': '未有 API Key，請先貼上一條。',
  'err.NO_MODELS': '呢條 Key 嘅帳號喺呢個分組之下冇可用對話模型（可能貼錯咗另一組嘅 Key）。',
  'err.NO_USABLE_MODELS': '列表入面嘅模型你個帳號全部都調用唔到。',
  'err.NETWORK': '連唔到 {relay}：{detail}',
  'err.UPSTREAM': '{relay} 回應異常：{detail}',
  'err.USAGE_FORBIDDEN': '{relay} 拒絕查詢餘額。請核對分組權限同鏡像設定。{detail}',
  'err.USAGE_NOT_FOUND': '呢個 {relay} 位址搵唔到餘額查詢接口。請核對鏡像設定。{detail}',
  'err.USAGE_RATE_LIMIT': '{relay} 查詢太頻密，請稍後再試。{detail}',
  'err.USAGE_SERVER_ERROR': '{relay} 餘額服務暫時異常，請稍後再試。{detail}',
  'err.USAGE_FORMAT': '{relay} 回應格式唔支援，無法確認餘額。{detail}',
  'err.USAGE_TIMEOUT': '查詢 {relay} 餘額逾時，請稍後再試。',
  'err.USAGE_RPC': '未能向 DSH 後台取得用量，請重新整理頁面。',
  'err.USAGE_SCOPE_CHANGED': '分組或連線設定已變更，請重新查詢餘額。',
  'err.BAD_BASE_URL': '{relay} 位址無效，請核對鏡像設定。',
  'err.CONFIG_EDITOR_UNAVAILABLE': '目前 profile 冇啟用 configEditor，寫唔到設定。',
  'err.PI_AI_UNAVAILABLE': '目前 profile 冇啟用 llm-pi-ai 插件。',
  'err.BUSY': '上一次偵測仲未跑完，請稍等。',
  'err.UNKNOWN_EFFORT': '呢個模型唔支援所揀嘅思考級別，請重新選擇。',
  'err.UNKNOWN_MODEL': '呢個模型目前唔喺已啟用路線入面（可能已被隱藏或未連接）。',
  'err.BAD_REQUEST': '請求參數唔正確：{detail}',
  'err.LLM_UNAVAILABLE': 'DSH 模型服務未載入，請重開 DeepSeek Harness。',
  'err.HOST': '連唔到插件後台服務，請重新整理頁面或確認插件已啟用。',
  'err.UNAUTHORIZED': '未登入或者頁面來源被拒絕（HTTP {detail}）。重新整理頁面；如果仍然失敗，請重開 DeepSeek Harness。',
  'err.GROK_SIGN_IN_REQUIRED': '尚未登入 xAI 或訂閱憑證已過期，請重新登入 SuperGrok / X Premium。',
  'err.GROK_TOKEN_REFRESH_FAILED': 'xAI OAuth 憑證自動續期失敗（{detail}），請稍後再試。',
  'err.GROK_AUTH_UNAVAILABLE': '目前 DSH profile 未載入 authorization 服務，無法啟動 xAI OAuth 登入。',
  'err.CATALOG_UNSAFE': '呢個路由有 modelOverrides 或者非陣列 models，掃描已停止，冇改任何嘢。請先喺 DSH 模型設定檢查。',
  'err.CATALOG_PROTECTED': '呢個係 DSH 內置供應商，唔可以喺呢度移除；請喺 DSH「設定 → 模型」處理。',
  'err.OTHER': '錯誤：{detail}',

  'grok.badge.signedIn': '已登入',
  'grok.badge.notSignedIn': '未登入',
  'grok.badge.signInRequired': '需要重新登入',
  'grok.badge.pending': '等待驗證',
  'grok.badge.failed': '登入失敗',
  'grok.action.signIn': '登入 SuperGrok / X Premium',
  'grok.action.signInAgain': '重新登入 SuperGrok / X Premium',
  'grok.action.cancelSignIn': '取消登入',
  'grok.action.syncModels': '同步實時模型',
  'grok.action.resyncModels': '重新同步模型',
  'grok.catalogEmpty': '今次 xAI 清單冇返回可同步嘅聊天模型；上次已同步嘅清單會保留。',
  'grok.catalogScope': '只同步目前 xAI 登入可見嘅聊天模型；Grok 網頁或 App 顯示嘅模型未必同時開放畀呢個介面。',
  'grok.catalogLastScan': '上次同步：{count} 個聊天模型，略過 {skipped} 個項目',
  'grok.action.openPage': '打開 xAI 驗證頁',
  'grok.action.copyCode': '複製代碼',
  'grok.action.copied': '已複製',
  'grok.action.signOut': '退出登入',
  'grok.action.signOutConfirm': '確定退出？再㩒一次',
  'grok.action.forgetOauth': '同時退出 xAI 登入',
  'grok.starting': '向 xAI 申請緊登入驗證碼…',
  'grok.externalSignIn': '另一個 DSH 介面正進行 xAI 登入；請返去嗰度完成或取消。',
  'grok.reauthRequired': '現有 xAI 登入已無法使用。重新登入就可以恢復連接，唔使移除模型或設定。',
  'grok.signInCancelled': '已取消登入，可以再試。',
  'grok.signInFailed': '未能完成 xAI 登入，請再試。',
  'grok.deviceHint': '喺打開嘅 xAI 頁面輸入下面嘅一次性驗證碼，完成後呢度會自動更新並同步模型：',
  'grok.signedInNotSynced': '已登入 xAI，但模型清單仲未寫入；㩒「同步實時模型」即可加入模型選擇器。',
  'grok.authUnavailable': '目前 DSH 環境未啟用 authorization 服務，暫時無法發起設備碼登入。',
  'grok.phase.models': '讀取緊模型與推理能力 {done} / {total}…',
  'grok.usage.weekly': '本週剩餘額度',
  'grok.usage.monthly': '本月剩餘額度',
  'grok.usage.quota': '剩餘額度',
  'grok.usage.quotaUnavailable': 'xAI 未提供整體額度',
  'grok.usage.plan': '訂閱方案',
  'grok.usage.resetAt': '重置時間',
  'grok.usage.resetInline': '重置於 {time}',
  'grok.usage.products': '分項用量',
  'grok.usage.prepaid': '預付餘額',
  'grok.usage.prepaidInline': '預付餘額 {balance}',

  'agy.intro': '透過官方 agy ACP（stdio）接入 Google Antigravity：支援本機系統帳號與多隔離帳號一鍵切換、原生思考級別同實時家族額度。所有工具調用照舊經 DSH 審批與執行。',
  'agy.accounts.conflictNotice': '偵測到獨立版 dsh-bundle-antigravity-acp 仍在運行並佔用 antigravity-acp 路由；請先喺插件頁停用或移除舊插件並重啟 DSH。',
  'agy.accounts.systemAlias': '主帳號（系統登入）',
  'agy.accounts.systemTag': '系統',
  'agy.accounts.cliReadyTag': '官方 CLI 就緒',
  'agy.accounts.cliMissingTag': '未搵到官方 CLI',
  'agy.accounts.newAliasPlaceholder': '新帳號備註名（可選）',
  'agy.accounts.addLogin': '新增帳號登入',
  'agy.accounts.importRt': '匯入 RT',
  'agy.accounts.importRtTitle': '用 Refresh Token 匯入帳號',
  'agy.accounts.importRtHint': '只限遷移本人已登入嘅 Antigravity 帳號，請勿跨人共用或池化。貼上純 refresh_token 或含 refresh_token 嘅 JSON，會交由官方 agy CLI 刷新校驗並讀取電郵。',
  'agy.accounts.importRtPlaceholder': '貼上 refresh_token 或完整 JSON…',
  'agy.accounts.importRtSubmit': '確認匯入',
  'agy.accounts.importRtCancel': '取消',
  'agy.accounts.installCli': '安裝官方 CLI',
  'agy.accounts.installingCli': '安裝緊…',
  'agy.accounts.installingCliNotice': '下載並校驗緊官方 agy CLI…',
  'agy.accounts.retry': '重試',
  'agy.accounts.authInProgress': '進行緊嘅 Google 授權流程',
  'agy.accounts.waitingAuth': '等待完成 Google 授權…',
  'agy.accounts.cancelLogin': '取消登入',
  'agy.accounts.copyAuthUrl': '複製授權連結',
  'agy.accounts.copied': '已複製',
  'agy.accounts.copyFailed': '複製失敗，請手動選取',
  'agy.accounts.openAuthPage': '打開 Google 授權頁面',
  'agy.accounts.callbackPlaceholder': '貼上瀏覽器跳轉後嘅回調網址（https://antigravity.google/oauth-callback?...）或授權碼',
  'agy.accounts.submitCallback': '提交回調',
  'agy.accounts.activeTag': '目前使用',
  'agy.accounts.readyTag': '已登入',
  'agy.accounts.notReadyTag': '未登入',
  'agy.accounts.useAccount': '切換使用',
  'agy.accounts.relogin': '重新登入',
  'agy.accounts.delete': '刪除',
  'agy.accounts.confirmDelete': '確定刪除？再㩒一次',
  'agy.accounts.loginSuccess': '登入成功',
  'agy.accounts.loginFailed': '登入失敗',
  'agy.accounts.planPrefix': '套餐：',
  'agy.accounts.planQuota': '套餐額度',
  'agy.accounts.refreshQuota': '刷新額度',
  'agy.accounts.refreshing': '刷新緊…',
  'agy.accounts.notReadyQuotaHint': '未登入，完成登入後會自動讀取額度。',

  'agy.models.notInCatalog': '唔喺現有目錄',
  'agy.models.syncActive': '已掛載原生 ACP 路由（顯示 {visible} / 共 {total} 個）',
  'agy.models.syncAllHidden': '已全部隱藏（暫不顯示於模型選擇器）',
  'agy.models.syncConflict': '路由被獨立版 dsh-bundle-antigravity-acp 佔用（請停用舊插件後重啟）',
  'agy.models.syncDormant': '等待刷新目錄或首次對話觀測',

  'agy.advanced.sectionTitle': 'Google Antigravity（ACP）運行設定',
  'agy.advanced.sectionDesc': '支援熱更新，㩒「儲存高級設定」後即時生效，進行中嘅對話唔受影響。',
  'agy.advanced.proxyUrl.label': '出網代理地址（proxyUrl）',
  'agy.advanced.proxyUrl.placeholder': 'http://127.0.0.1:7890（留空繼承宿主代理）',
  'agy.advanced.proxyUrl.desc': '支援 HTTP / HTTPS / SOCKS5；自動繞過 localhost / 127.0.0.1 / ::1。',
  'agy.advanced.agyCliPath.label': '官方 agy CLI 路徑（agyCliPath）',
  'agy.advanced.agyCliPath.placeholder': '留空依次搵 AGY_CLI_BIN、PATH 同預設安裝目錄',
  'agy.advanced.resumeSessions.label': '跨進程恢復會話（resumeSessions）',
  'agy.advanced.resumeSessions.desc': '重啟或空閒回收後透過 session/resume 接返原 ACP 會話。',
  'agy.advanced.idleRecycleMs.label': '空閒進程回收時長（毫秒）',
  'agy.advanced.idleRecycleMs.desc': '預設 900000（15 分鐘），範圍 0–3600000；0 代表唔自動回收。',
  'agy.advanced.cancelGraceMs.label': '取消寬限等待（毫秒）',
  'agy.advanced.cancelGraceMs.desc': '預設 30000，範圍 0–60000；0 代表取消後即時回收。',
  'agy.advanced.storage.title': 'Antigravity CLI 會話磁碟儲存',
  'agy.advanced.storage.desc': '查看目前帳號喺 agy conversations 佔用嘅磁碟空間。一次性輔助會話會自動清理；亦可手動壓縮空閒記錄或清理超過 30 日嘅舊會話。',
  'agy.advanced.storage.loading': '讀取緊會話儲存統計…',
  'agy.advanced.storage.summary': '共 {count} 個已保存會話（{size}）',
  'agy.advanced.storage.summaryWithBackups': '共 {count} 個已保存會話（{size}，備份 {backups}）',
  'agy.advanced.storage.refresh': '刷新統計',
  'agy.advanced.storage.compact': '壓縮空閒會話',
  'agy.advanced.storage.compacting': '壓縮緊…',
  'agy.advanced.storage.cleanOld': '清理 >30 日舊會話',
  'agy.advanced.storage.confirmCleanOld': '確定清理（保留最近 50 個）',
  'agy.advanced.storage.cleaning': '清理緊…',

  'agy.quota.window5h': '5 小時',
  'agy.quota.windowWeekly': '每週',
  'agy.quota.windowDefault': '額度',
  'agy.quota.resetSoon': '即將重置',
  'agy.quota.resetMin': '{m} 分鐘後重置',
  'agy.quota.resetHourMin': '{h} 小時 {m} 分鐘後重置',
  'agy.quota.resetHour': '{h} 小時後重置',
  'agy.quota.resetDayHour': '{d} 日 {h} 小時後重置',
  'agy.quota.loading': '讀取緊…',
  'agy.quota.loadingQuota': '讀取緊額度…',
  'agy.quota.queryFailed': '查詢失敗',
  'agy.quota.notProvided': '未提供',
  'agy.quota.noData': '未提供額度資料',
  'agy.quota.disabled': '不可用',
  'agy.quota.disabledWindow': '呢個額度窗口不可用',
  'agy.quota.unknown': '未知',
  'agy.quota.readFailed': '讀取失敗',
  'agy.quota.reading': '讀取緊',
  'agy.quota.otherGroup': '其他額度',
  'agy.quota.popoverTitle': 'Antigravity 套餐額度',
  'agy.quota.refresh': '刷新',
  'agy.quota.close': '關閉',
  'agy.quota.remainingSuffix': ' 剩餘',
  'agy.quota.remainingCount': '剩餘 {n}',
  'agy.quota.noBuckets': '暫無額度窗口',
  'agy.quota.fallbackHint': '共用額度組',
  'agy.quota.openVerification': '前往 Google 完成帳號驗證',
}

export const CLIENT_LOCALE_EN: Record<string, string> = {
  'settings.title': '3rdPartyProvider',
  'settings.subtitle': 'Manage StarAPI & RC (api.site) relays, Grok (xAI subscription), and Google Antigravity (ACP): auto-detect/sync callable models and thinking levels, toggle visible models, and view live balance or quota beside the composer.',
  'settings.tablist': '3rdPartyProvider settings tabs',
  'settings.tab.providers': 'Providers & Keys',
  'settings.tab.antigravity': 'Antigravity',
  'settings.tab.catalog': 'Built-in providers',
  'settings.tab.models': 'Models',
  'settings.tab.advanced': 'Connection & Advanced',
  'settings.noDescribe': 'Host does not expose settings.describe; hidden models and advanced settings cannot be edited.',
  'settings.readonly': 'Current profile settings are read-only or the plugin entry was not found.',
  'settings.saving': 'Saving…',
  'settings.saved': 'Saved and applied immediately.',
  'settings.saveAdvanced': 'Save advanced settings',
  'settings.discard': 'Discard changes',

  'group.title.claude': 'StarAPI Claude',
  'group.title.codex': 'StarAPI Codex',
  'group.title.rc-claude': 'RC Claude',
  'group.title.rc-codex': 'RC Codex',
  'group.title.grok-xai': 'Grok (xAI Subscription)',
  'group.title.antigravity-acp': 'Google Antigravity (ACP)',
  'group.title.qwen-plan': 'Qwen Token Plan',
  'group.title.zai': 'Z.ai GLM Coding Plan',
  'group.title.minimax': 'MiniMax Coding Plan',

  'catalog.intro.qwen-plan': 'Built-in DSH provider. Its bundled catalog lags the vendor, so this card queries the live list with your stored QWEN_TOKEN_PLAN_API_KEY and adds new models (e.g. qwen4-max) to the route.',
  'catalog.intro.zai': 'Built-in DSH provider. Queries the live api.z.ai list with your stored ZAI_API_KEY and adds new GLM models (e.g. glm-5.4) to the route.',
  'catalog.intro.minimax': 'Built-in DSH provider. Queries the live vendor list with your stored MINIMAX_API_KEY and adds new models (e.g. MiniMax-M4) to the route.',
  'catalog.badge.noKey': 'No key stored',
  'catalog.badge.usingBuiltin': 'Using bundled catalog',
  'catalog.noKeyHint': 'Add the API key for this provider in DSH Settings → Models first (credential {ref}), then come back and scan.',
  'plan.searchesLabel': 'Web searches',
  'plan.daysLabel': 'Subscription days left',
  'plan.title': 'Plan quota',
  'plan.refresh': 'Refresh',
  'plan.month': 'This month',
  'plan.fiveHour': '5-hour',
  'plan.week': 'This week',
  'plan.session': 'Session (5h)',
  'plan.searches': 'Web searches: {used} / {total}',
  'plan.remainingDays': '{days} day(s) left on the subscription',
  'plan.qwenHint': 'The Qwen inference key cannot read quota, so this needs a qwencloud.com browser session. A dedicated Edge/Chrome window opens (not your everyday browser), only qwencloud.com cookies are read, and it closes afterwards.',
  'plan.signInBrowser': 'Sign in via browser',
  'plan.cancelLogin': 'Cancel sign-in',
  'plan.loginPending': 'The sign-in window is open — finish signing in to Qwen Cloud there. This card updates automatically.',
  'plan.pasteCookie': 'Paste cookie manually',
  'plan.cookiePlaceholder': 'Paste a qwencloud.com cookie',
  'plan.save': 'Save',
  'plan.signOut': 'Sign out and delete cookie',
  'plan.noKey': 'No provider API key detected yet; add it in DSH Models settings first.',
  'plan.keyRejected': 'The vendor quota endpoint rejected the configured API key (401 / invalid credential); check or update it in DSH Models settings.',
  'plan.err.PLAN_SIGN_IN_REQUIRED': 'The session expired; please sign in again.',
  'plan.err.PLAN_UPSTREAM_FAILED': 'The vendor quota API responded unexpectedly (these are undocumented APIs and can change).',
  'plan.err.PLAN_NO_USAGE': 'The vendor returned no quota data.',
  'plan.err.PLAN_BROWSER_MISSING': 'Edge or Chrome was not found.',
  'plan.err.PLAN_BROWSER_FAILED': 'The browser debugger connection failed.',
  'plan.err.PLAN_LOGIN_TIMEOUT': 'Sign-in timed out (5 minutes).',
  'plan.err.PLAN_COOKIE_INVALID': 'The cookie format is invalid.',
  'catalog.tabIntro': 'These three are built-in DSH providers; DSH owns their keys and endpoints. DSH model discovery answers built-in routes from the bundled catalog and never asks the vendor, so new models only appear after scanning here.',
  'catalog.scan': 'Scan live model list',
  'catalog.scanning': 'Scanning…',
  'catalog.appendOnlyHint': 'A scan only appends IDs missing from the route, and only models your subscription plan officially includes; your existing model settings (thinking levels, compat, context) are never rewritten. This provider belongs to DSH and is not removed here.',
  'catalog.unsupportedHint': '{count} configured model(s) are not on your plan’s official support list: {ids}. They do not draw on plan quota and may bill pay-as-you-go or simply fail.',
  'catalog.prune': 'Remove {count} off-plan model(s)',
  'catalog.fillSpecs': 'Fill specs for {count} model(s)',
  'catalog.fillSpecsHint': '{count} model(s) can be filled with missing context, output limits, or thinking levels from the model catalog. Existing values are kept.',
  'catalog.pruneConfirm': 'This removes {count} model(s) that your subscription plan does not include:\n\n{ids}\n\nEvery other model and all settings (key, thinking levels, compat) stay untouched. Continue?',
  'group.intro.claude': 'Paste your StarAPI Claude group API key to auto-detect callable Claude models with adaptive thinking enabled. Keys stay in the local credential store.',
  'group.intro.codex': 'Paste your StarAPI Codex group API key to auto-detect callable GPT models and verified thinking levels ("none" runs as medium on StarAPI, so Off is omitted).',
  'group.intro.rc-claude': 'Paste your RC (api.site) Claude API key to auto-detect callable Claude models over OpenAI Responses (fake Off is omitted).',
  'group.intro.rc-codex': 'Paste your RC (api.site) Codex API key to auto-detect callable GPT models and echoed thinking levels (Off is offered only where "none" genuinely disables thinking).',
  'group.intro.grok-xai': 'Sign in with a SuperGrok or X Premium subscription via xAI device-code OAuth (no API key needed). Syncs live xAI models, reasoning levels, and pricing; DSH stores and auto-refreshes the token.',
  'group.storedKeyHint': 'A key for this group is already stored in credentials; you can connect directly without pasting it again.',

  'badge.checking': 'Checking…',
  'badge.ready': 'Connected',
  'badge.idle': 'Not connected',
  'badge.repair': 'Needs repair',
  'badge.working': 'Setting up',
  'badge.notLoaded': 'Saved, not loaded',
  'badge.allHidden': 'All models hidden',
  'badge.modelsCount': '{visible} / {total} models visible',

  'repair.intro': 'The existing setup has issues: ',
  'repair.suffix': '. Click Repair to re-detect and fix it.',
  'repair.sep': '; ',
  'reason.protocol': 'uses a wire protocol this group refuses',
  'reason.adaptive': 'adaptive thinking is off, so choosing a thinking level fails with HTTP 400',
  'reason.off-ignored': 'declares Off, which this relay ignores and still thinks',
  'reason.off-fake': 'declares a fake Off or minimal level on a model that still thinks or returns 400',
  'reason.non-chat': 'includes non-chat models (such as image models)',
  'reason.no-levels': 'leaves thinking levels undeclared on one or more models',
  'reason.context': 'context window mismatches the catalog (DSH defaults to 1M, breaking 4.5 models)',
  'group.notLoadedHint': 'Profile is saved, but DSH has not loaded this provider route yet. Restart DeepSeek Harness.',
  'group.allHiddenHint': 'Every model in this group is currently hidden in the Models tab, so this provider is omitted from the model selector.',

  'action.keyLabel': 'API Key',
  'action.keyPlaceholder': 'Paste sk-…',
  'action.showKey': 'Show',
  'action.hideKey': 'Hide',
  'action.connect': 'Connect & detect',
  'action.connectStored': 'Connect with stored key',
  'action.repair': 'Repair',
  'action.redetect': 'Re-detect models',
  'action.changeKey': 'Change key',
  'action.cancel': 'Cancel',
  'action.remove': 'Remove provider',
  'action.removeConfirm': 'Confirm remove? Click again',
  'action.forgetKey': 'Also delete stored key',
  'action.refreshAll': 'Refresh status',

  'phase.starting': 'Starting…',
  'phase.key': 'Checking key…',
  'phase.models': 'Probing models {done} / {total}…',
  'phase.saving': 'Writing configuration…',

  'note.dropped': 'Listed, but not callable by your account (omitted): {models}',
  'note.skipped': 'Listed, but not chat models (omitted): {models}',
  'note.unverified': '{count} model(s) could not be fully probed ({reason}) and use fallback defaults; re-detect once the relay recovers.',
  'note.upstreamDown': 'The relay could not run any model in this group right now ({reason}), so fallback defaults were written. Re-detect once it recovers.',

  'effort.off': 'Off',
  'effort.minimal': 'Minimal',
  'effort.low': 'Low',
  'effort.medium': 'Medium',
  'effort.high': 'High',
  'effort.xhigh': 'Xhigh',
  'effort.max': 'Max',

  'models.hint': 'Toggles update the DSH model picker immediately. Reload catalog also refreshes Antigravity; to rescan relays, Grok, or Coding Plans, use the provider card. Capabilities come from provider data, probes, or the model catalog.',
  'models.unknown': 'Unconfirmed',
  'models.searchPlaceholder': 'Search model ID, provider, or thinking level…',
  'models.refresh': 'Reload catalog',
  'models.refreshing': 'Loading…',
  'models.selectAll': 'Show all',
  'models.selectNone': 'Hide all',
  'models.empty': 'No third-party provider is connected yet. Connect a group in Providers & Keys first.',
  'models.noMatch': 'No models match your search.',
  'models.clearSearch': 'Clear search',
  'models.allHiddenWarn': 'All detected models are hidden; these providers will not appear in the model selector.',
  'models.unverifiedTag': 'Unverified',
  'models.contextMeta': 'Context {value}',
  'models.maxOutMeta': 'Max out {value}',
  'models.priceMeta': 'In {input} · Out {output} /1M',
  'models.cachedPriceTitle': 'Cached in: {price} /1M',
  'models.longCtxPriceTitle': 'Long context (> {threshold}): in {input} / out {output} /1M',
  'models.effortsMeta': 'Thinking: {value}',
  'models.reasoningFixed': 'Fixed (no level knob)',
  'models.reasoningNone': 'Non-reasoning',
  'models.imageTag': 'Vision',
  'models.sync.written': 'Synced to the model picker',
  'models.sync.unchanged': 'In sync',
  'models.sync.removed': 'Synced: all hidden, group temporarily removed',
  'models.sync.failed': 'Sync failed: {error}',
  'models.sync.skippedRepair': 'Needs repair; hiddenModels is not applied yet ({reasons})',
  'models.sync.skippedRunning': 'Detecting; will sync when done',
  'models.sync.skippedNoEditor': 'This profile has no config editor, so the model list cannot be changed',
  'models.sync.skippedCatalogProtected': 'Built-in provider protected: cannot hide every model without deleting its DSH route; keep at least 1 visible',
  'models.sync.pending': 'Not synced yet',

  'test.title': 'Quick test call',
  'test.desc': 'Send a short test request ("pong") through DSH\'s LLM service to verify the live route and thinking level.',
  'test.groupLabel': 'Provider group',
  'test.modelLabel': 'Model',
  'test.effortLabel': 'Thinking level',
  'test.defaultEffort': 'default (high)',
  'test.modelDefaultEffort': 'model default',
  'test.run': 'Run test',
  'test.running': 'Testing…',
  'test.thought': 'thought',
  'test.noThought': 'no thought',
  'test.ok': '✓ {model} ({effort}, {ms} ms, {thought}) → "{text}"',
  'test.fail': '✗ {model}: {message}',

  'advanced.hint': 'These settings hot-reload immediately when saved (no DSH restart required). Changing a relay root URL updates connected providers automatically.',
  'advanced.rootsTitle': 'Custom relay root URLs (mirrors / proxies)',
  'advanced.rootsDesc': 'Leave blank to use the default root (https://www.starapi.io for StarAPI, https://api.site for RC). Trailing /v1 is handled automatically.',
  'advanced.rootInvalid': 'Enter a valid http:// or https:// URL (or leave empty for default).',
  'advanced.pillTitle': 'Composer balance pill & probe budgets',
  'advanced.pillEnabled.label': 'Show relay balance pill beside the conversation composer',
  'advanced.pillEnabled.desc': 'Automatically displays relay balance or subscription quota when a StarAPI, RC, or Grok (xAI) model is selected, with a detail popover.',
  'advanced.pollMinutes.label': 'Balance auto-refresh interval (minutes)',
  'advanced.pollMinutes.desc': 'Default 5 min (range 0–60). Zero stops timed refreshes only. Opening, switching groups, changing settings or manually refreshing can still trigger a query.',
  'advanced.probeTimeoutMs.label': 'Single probe timeout (ms)',
  'advanced.probeTimeoutMs.desc': 'Default 25000 (range 5000–120000).',
  'advanced.probeBudgetMs.label': 'Whole-group probe time budget (ms)',
  'advanced.probeBudgetMs.desc': 'Default 150000 (range 15000–600000); unreached models fall back to safe defaults.',
  'advanced.invalidRange': 'Enter an integer within the allowed range.',

  'usage.balanceLabel': 'Balance',
  'usage.todayRequests': 'Requests today',
  'usage.todayTokens': 'Tokens today',
  'usage.activeRoute': 'Active route',
  'usage.requestsValue': '{count}',
  'usage.tokensValue': '{tokens}',
  'usage.stale': 'Stale',
  'usage.staleAt': 'Refresh failed · Last successful update: {time}',
  'usage.forbidden': 'Access denied',
  'usage.refresh': 'Refresh balance',
  'usage.refreshing': 'Refreshing…',
  'usage.close': 'Close',
  'usage.loading': 'Loading…',
  'usage.failed': 'Failed',
  'usage.unknown': 'Unknown',
  'usage.popoverTitle': '{relay} account usage',
  'usage.inlineSummary': 'Balance {balance} · {requests} requests today',

  'err.KEY_INVALID': '{relay} refused this key. Check that it was copied accurately and belongs to this group.',
  'err.KEY_MALFORMED': 'That does not look like a valid API key.',
  'err.NO_KEY': 'No API key provided yet. Paste one first.',
  'err.NO_MODELS': 'This key lists no usable chat model for this group.',
  'err.NO_USABLE_MODELS': 'Your account cannot call any of the listed models.',
  'err.NETWORK': '{relay} is unreachable: {detail}',
  'err.UPSTREAM': '{relay} answered unexpectedly: {detail}',
  'err.USAGE_FORBIDDEN': '{relay} denied this balance request. Check group permissions and mirror settings. {detail}',
  'err.USAGE_NOT_FOUND': 'Balance endpoint not found at this {relay} address. Check mirror settings. {detail}',
  'err.USAGE_RATE_LIMIT': 'Too many {relay} requests. Try again later. {detail}',
  'err.USAGE_SERVER_ERROR': '{relay} balance service is temporarily unavailable. Try again later. {detail}',
  'err.USAGE_FORMAT': 'Unrecognized {relay} response. Balance could not be verified. {detail}',
  'err.USAGE_TIMEOUT': 'The {relay} balance request timed out. Try again later.',
  'err.USAGE_RPC': 'Could not get usage from the DSH host. Reload the page.',
  'err.USAGE_SCOPE_CHANGED': 'Group or connection settings changed. Refresh the balance again.',
  'err.BAD_BASE_URL': 'Invalid {relay} address. Check mirror settings.',
  'err.CONFIG_EDITOR_UNAVAILABLE': 'This profile has no config editor, so the setup cannot be written.',
  'err.PI_AI_UNAVAILABLE': 'The llm-pi-ai plugin is not enabled in this profile.',
  'err.BUSY': 'A detection run is already in progress.',
  'err.UNKNOWN_EFFORT': 'That thinking level is not offered for this model. Choose again.',
  'err.UNKNOWN_MODEL': 'That model is not active on this provider route (it may be hidden or disconnected).',
  'err.BAD_REQUEST': 'The request was not accepted: {detail}',
  'err.LLM_UNAVAILABLE': 'The DSH model service is not loaded. Restart DeepSeek Harness.',
  'err.HOST': 'Plugin host service is not reachable. Reload the page or verify the plugin is enabled.',
  'err.UNAUTHORIZED': 'Not signed in, or this page was rejected (HTTP {detail}). Reload the page; if it persists, restart DeepSeek Harness.',
  'err.GROK_SIGN_IN_REQUIRED': 'Not signed in to xAI or your subscription session expired. Sign in again.',
  'err.GROK_TOKEN_REFRESH_FAILED': 'Failed to refresh the xAI OAuth token ({detail}). Try again later.',
  'err.GROK_AUTH_UNAVAILABLE': 'DSH authorization service is not loaded in this profile.',
  'err.CATALOG_UNSAFE': 'This route has modelOverrides or a non-array models value. The scan stopped and changed nothing; review it in DSH Models settings.',
  'err.CATALOG_PROTECTED': 'This is a built-in DSH provider and cannot be removed here; manage it in DSH Settings → Models.',
  'err.OTHER': 'Error: {detail}',

  'grok.badge.signedIn': 'Signed in',
  'grok.badge.notSignedIn': 'Not signed in',
  'grok.badge.signInRequired': 'Sign-in required',
  'grok.badge.pending': 'Waiting for sign-in',
  'grok.badge.failed': 'Sign-in failed',
  'grok.action.signIn': 'Sign in with SuperGrok / X Premium',
  'grok.action.signInAgain': 'Sign in again with SuperGrok / X Premium',
  'grok.action.cancelSignIn': 'Cancel sign-in',
  'grok.action.syncModels': 'Sync live models',
  'grok.action.resyncModels': 'Re-sync models',
  'grok.catalogEmpty': 'xAI returned no chat models that could be synced. Any previously synced models are kept.',
  'grok.catalogScope': 'Only chat models listed for your current xAI sign-in are synced. Models in the Grok web or mobile app may not be available through this interface.',
  'grok.catalogLastScan': 'Last sync: {count} chat models, {skipped} entries skipped',
  'grok.action.openPage': 'Open xAI sign-in page',
  'grok.action.copyCode': 'Copy code',
  'grok.action.copied': 'Copied',
  'grok.action.signOut': 'Sign out',
  'grok.action.signOutConfirm': 'Confirm sign-out',
  'grok.action.forgetOauth': 'Also sign out of xAI',
  'grok.starting': 'Requesting a sign-in code from xAI…',
  'grok.externalSignIn': 'Another DSH surface is signing in to xAI. Return there to finish or cancel it.',
  'grok.reauthRequired': 'Your xAI sign-in is no longer usable. Sign in again to reconnect without removing your models or settings.',
  'grok.signInCancelled': 'Sign-in cancelled. You can try again.',
  'grok.signInFailed': 'Could not complete xAI sign-in. Try again.',
  'grok.deviceHint': 'Enter the one-time code below on the xAI verification page; this card will update and sync models automatically:',
  'grok.signedInNotSynced': 'Signed in to xAI, but models are not synced yet. Click "Sync live models" to add them to the model picker.',
  'grok.authUnavailable': 'The DSH authorization service is unavailable in this profile, so device-code sign-in cannot be started.',
  'grok.phase.models': 'Reading models & reasoning capabilities {done} / {total}…',
  'grok.usage.weekly': 'Weekly quota remaining',
  'grok.usage.monthly': 'Monthly quota remaining',
  'grok.usage.quota': 'Quota remaining',
  'grok.usage.quotaUnavailable': 'xAI did not report overall quota',
  'grok.usage.plan': 'Plan',
  'grok.usage.resetAt': 'Resets at',
  'grok.usage.resetInline': 'Resets {time}',
  'grok.usage.products': 'Reported usage by product',
  'grok.usage.prepaid': 'Prepaid balance',
  'grok.usage.prepaidInline': 'Prepaid {balance}',

  'agy.intro': 'Connect Google\'s official Antigravity ACP agent over stdio: switch between the local system login and isolated accounts, select native thought levels, and track per-family quotas while keeping tool approvals inside DSH.',
  'agy.accounts.conflictNotice': 'Standalone dsh-bundle-antigravity-acp is still running and occupying the antigravity-acp route. Disable or remove the old plugin in Plugins and restart DSH.',
  'agy.accounts.systemAlias': 'Primary account (system login)',
  'agy.accounts.systemTag': 'System',
  'agy.accounts.cliReadyTag': 'Official CLI ready',
  'agy.accounts.cliMissingTag': 'Official CLI missing',
  'agy.accounts.newAliasPlaceholder': 'Account alias (optional)',
  'agy.accounts.addLogin': 'Add account login',
  'agy.accounts.importRt': 'Import RT',
  'agy.accounts.importRtTitle': 'Import account via Refresh Token',
  'agy.accounts.importRtHint': 'For migrating your own signed-in Antigravity account only (no sharing or pooling). Paste a raw refresh_token or JSON containing refresh_token; official agy CLI will verify and fetch the email.',
  'agy.accounts.importRtPlaceholder': 'Paste refresh_token or full JSON…',
  'agy.accounts.importRtSubmit': 'Import',
  'agy.accounts.importRtCancel': 'Cancel',
  'agy.accounts.installCli': 'Install official CLI',
  'agy.accounts.installingCli': 'Installing…',
  'agy.accounts.installingCliNotice': 'Downloading and verifying official agy CLI…',
  'agy.accounts.retry': 'Retry',
  'agy.accounts.authInProgress': 'Google sign-in in progress',
  'agy.accounts.waitingAuth': 'Waiting for Google authorization…',
  'agy.accounts.cancelLogin': 'Cancel sign-in',
  'agy.accounts.copyAuthUrl': 'Copy auth URL',
  'agy.accounts.copied': 'Copied',
  'agy.accounts.copyFailed': 'Copy failed; select manually',
  'agy.accounts.openAuthPage': 'Open Google sign-in page',
  'agy.accounts.callbackPlaceholder': 'Paste redirected callback URL (https://antigravity.google/oauth-callback?...) or code',
  'agy.accounts.submitCallback': 'Submit callback',
  'agy.accounts.activeTag': 'Active',
  'agy.accounts.readyTag': 'Signed in',
  'agy.accounts.notReadyTag': 'Not signed in',
  'agy.accounts.useAccount': 'Use account',
  'agy.accounts.relogin': 'Sign in again',
  'agy.accounts.delete': 'Delete',
  'agy.accounts.confirmDelete': 'Confirm delete',
  'agy.accounts.loginSuccess': 'Signed in successfully',
  'agy.accounts.loginFailed': 'Sign-in failed',
  'agy.accounts.planPrefix': 'Plan: ',
  'agy.accounts.planQuota': 'Plan quota',
  'agy.accounts.refreshQuota': 'Refresh quota',
  'agy.accounts.refreshing': 'Refreshing…',
  'agy.accounts.notReadyQuotaHint': 'Not signed in; quota loads automatically after sign-in.',

  'agy.models.notInCatalog': 'Not in current catalog',
  'agy.models.syncActive': 'Native ACP route mounted ({visible} / {total} visible)',
  'agy.models.syncAllHidden': 'All hidden (omitted from model picker)',
  'agy.models.syncConflict': 'Route occupied by standalone dsh-bundle-antigravity-acp (disable old plugin and restart)',
  'agy.models.syncDormant': 'Waiting for catalog refresh or first conversation',

  'agy.advanced.sectionTitle': 'Google Antigravity (ACP) runtime',
  'agy.advanced.sectionDesc': 'Hot-reloadable; saving applies immediately without interrupting running sessions.',
  'agy.advanced.proxyUrl.label': 'Outbound proxy URL (proxyUrl)',
  'agy.advanced.proxyUrl.placeholder': 'http://127.0.0.1:7890 (empty inherits host proxy)',
  'agy.advanced.proxyUrl.desc': 'Supports HTTP / HTTPS / SOCKS5; localhost / 127.0.0.1 / ::1 are always bypassed.',
  'agy.advanced.agyCliPath.label': 'Official agy CLI path (agyCliPath)',
  'agy.advanced.agyCliPath.placeholder': 'Empty checks AGY_CLI_BIN, PATH, and default install directories',
  'agy.advanced.resumeSessions.label': 'Resume sessions across restarts (resumeSessions)',
  'agy.advanced.resumeSessions.desc': 'Reconnects prior ACP sessions via session/resume after restart or idle recycle.',
  'agy.advanced.idleRecycleMs.label': 'Idle process recycle timeout (ms)',
  'agy.advanced.idleRecycleMs.desc': 'Default 900000 (15 min), range 0–3600000; 0 disables auto-recycle.',
  'agy.advanced.cancelGraceMs.label': 'Cancel grace period (ms)',
  'agy.advanced.cancelGraceMs.desc': 'Default 30000, range 0–60000; 0 recycles immediately on cancel.',
  'agy.advanced.storage.title': 'Antigravity CLI conversation storage',
  'agy.advanced.storage.desc': 'Inspect disk usage under agy conversations for the active account. One-shot auxiliary sessions are cleaned automatically; compact idle history or prune sessions older than 30 days on demand.',
  'agy.advanced.storage.loading': 'Loading conversation storage stats…',
  'agy.advanced.storage.summary': '{count} saved conversations ({size})',
  'agy.advanced.storage.summaryWithBackups': '{count} saved conversations ({size}, backups {backups})',
  'agy.advanced.storage.refresh': 'Refresh stats',
  'agy.advanced.storage.compact': 'Compact idle sessions',
  'agy.advanced.storage.compacting': 'Compacting…',
  'agy.advanced.storage.cleanOld': 'Clean >30d sessions',
  'agy.advanced.storage.confirmCleanOld': 'Confirm clean (keep latest 50)',
  'agy.advanced.storage.cleaning': 'Cleaning…',

  'agy.quota.window5h': '5h',
  'agy.quota.windowWeekly': 'Weekly',
  'agy.quota.windowDefault': 'Quota',
  'agy.quota.resetSoon': 'Resets soon',
  'agy.quota.resetMin': 'Resets in {m}m',
  'agy.quota.resetHourMin': 'Resets in {h}h {m}m',
  'agy.quota.resetHour': 'Resets in {h}h',
  'agy.quota.resetDayHour': 'Resets in {d}d {h}h',
  'agy.quota.loading': 'Loading…',
  'agy.quota.loadingQuota': 'Loading quota…',
  'agy.quota.queryFailed': 'Query failed',
  'agy.quota.notProvided': 'Unavailable',
  'agy.quota.noData': 'No quota data provided',
  'agy.quota.disabled': 'Disabled',
  'agy.quota.disabledWindow': 'Window unavailable',
  'agy.quota.unknown': 'Unknown',
  'agy.quota.readFailed': 'Failed',
  'agy.quota.reading': 'Loading',
  'agy.quota.otherGroup': 'Other quota',
  'agy.quota.popoverTitle': 'Antigravity quota',
  'agy.quota.refresh': 'Refresh',
  'agy.quota.close': 'Close',
  'agy.quota.remainingSuffix': ' remaining',
  'agy.quota.remainingCount': '{n} remaining',
  'agy.quota.noBuckets': 'No quota windows',
  'agy.quota.fallbackHint': 'Shared quota group',
  'agy.quota.openVerification': 'Verify account with Google',
}

export type TranslateFn = (key: string, params?: Record<string, string | number>) => string

function formatTemplate(template: string, params?: Record<string, string | number>): string {
  if (!params) return template
  return template.replace(/\{(\w+)\}/g, (_match, name: string) =>
    params[name] === undefined ? `{${name}}` : String(params[name]),
  )
}

export function createStaticTranslator(lang: 'zh' | 'en' = 'zh'): TranslateFn {
  const dict = lang === 'en' ? CLIENT_LOCALE_EN : CLIENT_LOCALE_ZH
  return (key, params) => formatTemplate(dict[key] ?? CLIENT_LOCALE_ZH[key] ?? key, params)
}

export function registerClientLocales(locale: ClientLocaleServiceLike | undefined): () => void {
  if (!locale) return () => undefined
  const disposers: Array<() => void> = []
  for (const [lang, dict] of [['zh', CLIENT_LOCALE_ZH], ['en', CLIENT_LOCALE_EN]] as const) {
    try {
      disposers.push(locale.register(CLIENT_LOCALE_NS, lang, dict))
    } catch {
      /* ignore duplicate registration during HMR overlap */
    }
  }
  return () => {
    for (const dispose of disposers) dispose()
  }
}

function resolveLangFromService(locale: ClientLocaleServiceLike | undefined): 'zh' | 'en' {
  const active = locale?.getSnapshot().active
  if (!active) return 'zh'
  return active.toLowerCase().startsWith('en') ? 'en' : 'zh'
}

export function useClientTranslator(locale?: ClientLocaleServiceLike): TranslateFn {
  const subscribe = React.useCallback(
    (onStoreChange: () => void) => (locale ? locale.subscribe(onStoreChange) : () => undefined),
    [locale],
  )
  const getSnapshot = React.useCallback(() => {
    if (!locale) return 'zh:0'
    const snap = locale.getSnapshot()
    return `${snap.active}:${snap.revision}`
  }, [locale])

  const snapKey = React.useSyncExternalStore(subscribe, getSnapshot, getSnapshot)

  return React.useMemo(() => {
    const lang = resolveLangFromService(locale)
    const fallback = createStaticTranslator(lang)
    const bound = locale?.bind(CLIENT_LOCALE_NS)
    return (key, params) => {
      if (bound) {
        const translated = bound(key, params)
        if (translated && translated !== key) return formatTemplate(translated, params)
      }
      return fallback(key, params)
    }
  }, [locale, snapKey])
}

/** Format token capacities consistent with DSH (`1M`, `272K`, `200K`, `128K`). */
export function formatTokens(value: number | null | undefined): string {
  const numeric = Number(value)
  if (!Number.isFinite(numeric) || numeric <= 0) return '—'
  if (numeric >= 1_000_000 && numeric % 1_000_000 === 0) return `${numeric / 1_000_000}M`
  if (numeric >= 1_048_576 && numeric % 1_048_576 === 0) return `${numeric / 1_048_576}M`
  return numeric >= 1_000 ? `${Math.round(numeric / 1_000)}K` : String(numeric)
}

/** Format relay balance value (`$12.35` for USD, otherwise `12.35 unit`). */
export function formatBalance(balance: number | null | undefined, unit: string | null | undefined): string {
  if (typeof balance !== 'number' || !Number.isFinite(balance)) return '—'
  const rounded = balance.toFixed(2)
  const normalizedUnit = (unit ?? '').trim().toUpperCase()
  if (normalizedUnit === 'USD' || normalizedUnit === '$') {
    return `$${rounded}`
  }
  return unit ? `${rounded} ${unit}` : rounded
}

/** Grok reports percentage used; quota components display percentage remaining. */
export function grokQuotaRemaining(used: unknown): number | undefined {
  if (typeof used !== 'number' || !Number.isFinite(used)) return undefined
  return Math.min(100, Math.max(0, Math.round(100 - used)))
}

/** The reported breakdown is not a collection of independent quota pools. */
export function formatGrokProductUsage(products: readonly GrokProductUsageView[] | undefined): string {
  if (!Array.isArray(products)) return ''
  return products.flatMap((row) => {
    const product = typeof row?.product === 'string' ? row.product.trim() : ''
    const percent = row?.percent
    return product && typeof percent === 'number' && Number.isFinite(percent) && percent >= 0 && percent <= 100
      ? [`${product} ${Math.round(percent)}%`]
      : []
  }).join(' · ')
}

/** Format per-1M-token USD price (`$2`, `$0.20`, `$0.05`). */
export function formatUsdPerMillion(value: number | null | undefined): string {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—'
  if (Number.isInteger(value)) return `$${value}`
  return `$${value.toFixed(2)}`
}

/** Format an ISO timestamp in local short date/time form. */
export function formatShortTime(iso: string | undefined): string {
  if (!iso) return '—'
  const ms = Date.parse(iso)
  if (!Number.isFinite(ms)) return iso
  try {
    return new Date(ms).toLocaleString(undefined, {
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
    })
  } catch {
    return iso
  }
}

/** Localize a coded RPC or domain error. */
export function formatErrorText(t: TranslateFn, error: unknown, relayLabel = ''): string {
  const { code, detail } = decodeCodedError(error)
  const knownKey = `err.${code}`
  const translated = t(knownKey, { detail: detail || code, relay: relayLabel })
  if (translated !== knownKey) return translated
  return t('err.OTHER', { detail: detail || code, relay: relayLabel })
}
