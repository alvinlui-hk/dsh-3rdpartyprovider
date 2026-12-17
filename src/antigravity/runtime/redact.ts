/**
 * 诊断文本脱敏（纯函数，无 IO）。
 *
 * 为什么需要：官方 `agy_acp_server` 会把**完整的 Google OAuth 授权 URL** 打到
 * stderr，其中含 `state`、`code_challenge`、`code_verifier` 等本次登录流程的
 * 一次性凭据片段。宿主 `subprocess` 以 collect 模式收 stderr，而插件此前把
 * stderr 尾部直接拼进 `LlmError.message`，再经 `normalizeLlmFailure` 进入
 * finish chunk —— 于是授权 URL 会出现在用户界面、agent 日志与任何下游日志里。
 *
 * 策略：只做**结构化、可证明**的替换，不做关键词猜测：
 * 1. URL userinfo（`scheme://user:pass@host`）→ `scheme://***@`；
 * 2. URL query 中命中敏感键名的参数值 → `***`；
 * 3. 形如 `code_challenge=…` / `state=…` 的裸键值对（不在 URL 里的）→ `***`；
 * 4. `Bearer <token>` 形态的凭据头（额度取数等错误文本可能携带）→ `Bearer ***`。
 *
 * 刻意不做：不删除整行（会丢掉「凭据缺失或无效，需要浏览器登录」这类真正有用
 * 的诊断信息）；不猜测未列入的键名（如泛化的 `key` 极易误伤正常日志），宁可漏脱敏
 * 也不误伤正常文案。
 */

/** query 中一律打码的键（小写比较）。 */
const SENSITIVE_QUERY_KEYS = new Set([
  'access_token',
  'api_key',
  'apikey',
  'authorization',
  'client_secret',
  'code',
  'code_challenge',
  'code_verifier',
  'cookie',
  'csrf_token',
  'id_token',
  'password',
  'proxy-authorization',
  'proxy_authorization',
  'refresh_token',
  'secret',
  'set-cookie',
  'set_cookie',
  'state',
  'token',
  'x-agy-otel-token',
  'x_agy_otel_token',
])

const ESCAPED_KEYS = [...SENSITIVE_QUERY_KEYS]
  .map((key) => key.replace(/[.*+?^${}()|[\]\\]/g, '\\$&'))
  .join('|')

/** URL 里的 userinfo：`scheme://user:pass@host` → `scheme://***@host`。 */
const URL_USERINFO = /([a-z][a-z0-9+.-]*:\/\/)[^/\s@]+@/gi

/** 单个 query 参数（支持 `&`、`;` 与 Go JSON 转义的 `\u0026`）：`name=value`，name 需命中敏感键表。 */
const SENSITIVE_QUERY_PARAM = new RegExp(
  `((?:[?&;]|\\\\u0026)(?:${ESCAPED_KEYS})=)((?:(?!\\\\u0026)[^&#\\s"'])*)`,
  'gi',
)

/** 不在 URL 里的裸键值对，例如日志里的 `code_challenge: XXX` 或 `state=YYY` 片段。 */
const BARE_SENSITIVE_PAIR = new RegExp(
  `(?:^|(?<=[\\s,;&({"']))(${ESCAPED_KEYS})(\\s*[:=]\\s*)("[^"]*"|'[^']*'|[^\\s,;&)"']+)`,
  'gi',
)

/** JSON/Python 字典形式的敏感字段；保留键与引号，兼容转义字符。 */
const QUOTED_SENSITIVE_PAIR = new RegExp(
  `(["'](?:${ESCAPED_KEYS})["']\\s*:\\s*)("(?:\\\\.|[^"\\\\])*"|'(?:\\\\.|[^'\\\\])*'|[^\\s,}\\]]+)`,
  'gi',
)

/** `Authorization: Bearer <token>` / `Bearer <token>` 形态的凭据值。 */
const BEARER_TOKEN = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi

/** `Authorization: Basic <base64>` / `Proxy-Authorization: Basic <base64>` 形态的凭据值。 */
const BASIC_TOKEN = /\b(Basic\s+)[A-Za-z0-9+/=]{8,}/gi

/** 结构化供应商与 Google OAuth 裸令牌前缀（`sk-...`、`sk_...`、`xai-...`、`ya29....`、`1//...`）。 */
const PREFIXED_API_TOKEN = /\b(sk[-_]|xai-|ya29\.|1\/\/)[A-Za-z0-9._~+/=-]{8,}/g

/** 打码占位符；刻意不可反推原值。 */
const MASK = '***'

/** 对任意文本做脱敏。空值与空串原样返回，便于直接包在模板字符串里。 */
export function redactSensitiveText(text: string | undefined | null): string {
  if (!text) return ''
  return text
    .replace(URL_USERINFO, `$1${MASK}@`)
    .replace(QUOTED_SENSITIVE_PAIR, `$1"${MASK}"`)
    .replace(SENSITIVE_QUERY_PARAM, `$1${MASK}`)
    .replace(BARE_SENSITIVE_PAIR, (full, key: string, sep: string, val: string) => {
      if (/^(?:Bearer|Basic)$/i.test(val.trim())) return full
      return `${key}${sep}${MASK}`
    })
    .replace(BEARER_TOKEN, `$1${MASK}`)
    .replace(BASIC_TOKEN, `$1${MASK}`)
    .replace(PREFIXED_API_TOKEN, `$1${MASK}`)
}
