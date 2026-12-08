/**
 * Web Client internationalization (Cantonese `zh` + English `en`), integrated
 * with DSH's `ctx.get('locale')` service and safe offline fallback for unit tests.
 */
import React from 'react'
import { decodeCodedError, PACKAGE_NAME } from '../shared/rpc-contract.js'

export const CLIENT_LOCALE_NS = PACKAGE_NAME

export interface ClientLocaleServiceLike {
  getSnapshot(): { active: string; revision: number }
  subscribe(fn: () => void): () => void
  register(ns: string, locale: string, dict: Record<string, string>): () => void
  bind(ns: string): (key: string, params?: Record<string, string | number>) => string
}

export const CLIENT_LOCALE_ZH: Record<string, string> = {
  'settings.title': '3rdPartyProvider',
  'settings.subtitle': '管理 StarAPI、RC（api.site）第三方中轉同 Grok（xAI 訂閱）：自動偵測／同步模型與思考級別、按需隱藏模型，並喺對話框旁顯示實時餘額或訂閱用量。',
  'settings.tablist': '3rdPartyProvider 設定分頁',
  'settings.tab.providers': '供應商與 Key',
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

  'models.hint': '點擊開關即時同步至 DSH 模型選擇器（唔使手動儲存）。上下文與最大輸出已按實測或 pi-ai 目錄寫入。',
  'models.searchPlaceholder': '搜尋模型名稱、供應商或思考級別…',
  'models.refresh': '重新讀取清單',
  'models.refreshing': '讀取緊…',
  'models.selectAll': '全部顯示',
  'models.selectNone': '全部隱藏',
  'models.empty': '仲未連接任何第三方供應商；請先喺「供應商與 Key」分頁貼上 Key 並連接。',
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
  'advanced.pollMinutes.desc': '預設 5 分鐘（範圍 0–60）；設為 0 代表唔自動輪詢，只喺展開或㩒刷新時讀取。',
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
  'usage.sharedWallet': '{relay} 嘅 Claude 同 Codex 分組共用同一個帳戶錢包。',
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
  'err.GROK_TOKEN_REFRESH_FAILED': 'xAI OAuth 憑證自動續期失敗（{detail}），請重新登入。',
  'err.GROK_AUTH_UNAVAILABLE': '目前 DSH profile 未載入 authorization 服務，無法啟動 xAI OAuth 登入。',
  'err.OTHER': '錯誤：{detail}',

  'grok.badge.signedIn': '已登入',
  'grok.badge.notSignedIn': '未登入',
  'grok.badge.pending': '等待驗證',
  'grok.badge.failed': '登入失敗',
  'grok.action.signIn': '登入 SuperGrok / X Premium',
  'grok.action.cancelSignIn': '取消登入',
  'grok.action.syncModels': '同步實時模型',
  'grok.action.resyncModels': '重新同步模型',
  'grok.action.openPage': '打開 xAI 驗證頁',
  'grok.action.copyCode': '複製代碼',
  'grok.action.copied': '已複製',
  'grok.action.signOut': '退出登入',
  'grok.action.signOutConfirm': '確定退出？再㩒一次',
  'grok.action.forgetOauth': '同時退出 xAI 登入',
  'grok.starting': '向 xAI 申請緊登入驗證碼…',
  'grok.deviceHint': '喺打開嘅 xAI 頁面輸入下面嘅一次性驗證碼，完成後呢度會自動更新並同步模型：',
  'grok.signedInNotSynced': '已登入 xAI，但模型清單仲未寫入；㩒「同步實時模型」即可加入模型選擇器。',
  'grok.authUnavailable': '目前 DSH 環境未啟用 authorization 服務，暫時無法發起設備碼登入。',
  'grok.phase.models': '讀取緊模型與推理能力 {done} / {total}…',
  'grok.usage.weekly': '本週訂閱用量',
  'grok.usage.monthly': '本月訂閱用量',
  'grok.usage.quota': '訂閱用量',
  'grok.usage.plan': '訂閱方案',
  'grok.usage.resetAt': '重置時間',
  'grok.usage.resetInline': '重置於 {time}',
  'grok.usage.products': '分項用量',
  'grok.usage.prepaid': '預付餘額',
  'grok.usage.prepaidInline': '預付餘額 {balance}',
}

export const CLIENT_LOCALE_EN: Record<string, string> = {
  'settings.title': '3rdPartyProvider',
  'settings.subtitle': 'Manage StarAPI & RC (api.site) relays and Grok (xAI subscription): auto-detect/sync callable models and thinking levels, toggle visible models, and view live balance or quota beside the composer.',
  'settings.tablist': '3rdPartyProvider settings tabs',
  'settings.tab.providers': 'Providers & Keys',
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

  'models.hint': 'Toggles sync immediately to the DSH model picker (no manual save needed). Context and max output reflect probed or pi-ai catalog values.',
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
  'advanced.pollMinutes.desc': 'Default 5 min (range 0–60); 0 disables background polling and refreshes on demand.',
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
  'usage.sharedWallet': 'The {relay} Claude and Codex groups share one account wallet.',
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
  'err.GROK_TOKEN_REFRESH_FAILED': 'Failed to refresh xAI OAuth token ({detail}). Please sign in again.',
  'err.GROK_AUTH_UNAVAILABLE': 'DSH authorization service is not loaded in this profile.',
  'err.OTHER': 'Error: {detail}',

  'grok.badge.signedIn': 'Signed in',
  'grok.badge.notSignedIn': 'Not signed in',
  'grok.badge.pending': 'Waiting for sign-in',
  'grok.badge.failed': 'Sign-in failed',
  'grok.action.signIn': 'Sign in with SuperGrok / X Premium',
  'grok.action.cancelSignIn': 'Cancel sign-in',
  'grok.action.syncModels': 'Sync live models',
  'grok.action.resyncModels': 'Re-sync models',
  'grok.action.openPage': 'Open xAI sign-in page',
  'grok.action.copyCode': 'Copy code',
  'grok.action.copied': 'Copied',
  'grok.action.signOut': 'Sign out',
  'grok.action.signOutConfirm': 'Confirm sign-out',
  'grok.action.forgetOauth': 'Also sign out of xAI',
  'grok.starting': 'Requesting a sign-in code from xAI…',
  'grok.deviceHint': 'Enter the one-time code below on the xAI verification page; this card will update and sync models automatically:',
  'grok.signedInNotSynced': 'Signed in to xAI, but models are not synced yet. Click "Sync live models" to add them to the model picker.',
  'grok.authUnavailable': 'The DSH authorization service is unavailable in this profile, so device-code sign-in cannot be started.',
  'grok.phase.models': 'Reading models & reasoning capabilities {done} / {total}…',
  'grok.usage.weekly': 'Weekly subscription usage',
  'grok.usage.monthly': 'Monthly subscription usage',
  'grok.usage.quota': 'Subscription usage',
  'grok.usage.plan': 'Plan',
  'grok.usage.resetAt': 'Resets at',
  'grok.usage.resetInline': 'Resets {time}',
  'grok.usage.products': 'Breakdown',
  'grok.usage.prepaid': 'Prepaid balance',
  'grok.usage.prepaidInline': 'Prepaid {balance}',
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
  return numeric >= 1_000 ? `${Math.round(numeric / 1_000)}K` : String(numeric)
}

/** Format relay balance value (`$12.35` for USD, otherwise `12.35 unit`). */
export function formatBalance(balance: number | null | undefined, unit: string | null | undefined): string {
  if (typeof balance !== 'number' || !Number.isFinite(balance)) return '—'
  const rounded = Math.abs(balance) >= 100 ? balance.toFixed(2) : balance.toFixed(2)
  const normalizedUnit = (unit ?? '').trim().toUpperCase()
  if (normalizedUnit === 'USD' || normalizedUnit === '$') {
    return `$${rounded}`
  }
  return unit ? `${rounded} ${unit}` : rounded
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
