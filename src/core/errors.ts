/**
 * Error definitions, secret redaction, URL normalization, and key validation.
 */
import { encodeCodedErrorMessage } from '../shared/rpc-contract.js'

export const DEFAULT_STARAPI_ROOT = 'https://www.starapi.io'

export class StarapiError extends Error {
  public readonly code: string
  public readonly detail: string

  constructor(code: string, detail?: string) {
    const cleanDetail = detail ?? code
    super(encodeCodedErrorMessage(code, cleanDetail))
    this.name = 'StarapiError'
    this.code = code
    this.detail = cleanDetail
  }
}

/** Remove anything key-shaped from text that may reach the UI or a log. */
export function redact(value: unknown, extraSecrets: readonly string[] = []): string {
  let out = String(value instanceof Error ? value.message : (value ?? ''))
  for (const secret of extraSecrets) {
    if (typeof secret === 'string' && secret.length >= 6) {
      out = out.split(secret).join('REDACTED')
    }
  }
  return out
    .replace(/sk[-_][A-Za-z0-9._-]{6,}/g, 'sk-REDACTED')
    .replace(/xai-[A-Za-z0-9._-]{6,}/g, 'xai-REDACTED')
    .replace(/(Bearer\s+)\S+/gi, '$1REDACTED')
    .slice(0, 300)
}

/**
 * Normalize a relay root URL. A trailing `/v1` is dropped because Anthropic's
 * SDK adds its own `/v1` and OpenAI Responses families append `/v1` explicitly.
 */
export function normalizeBaseURL(value?: string | null): string {
  const raw = typeof value === 'string' && value.trim().length > 0 ? value.trim() : DEFAULT_STARAPI_ROOT
  let url: URL
  try {
    url = new URL(raw)
  } catch {
    throw new StarapiError('BAD_BASE_URL', `baseURL "${raw}" is not a URL`)
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') {
    throw new StarapiError('BAD_BASE_URL', 'baseURL must be http(s)')
  }
  const path = url.pathname.replace(/\/+$/, '').replace(/\/v1$/, '')
  return `${url.origin}${path}`
}

/** Accept a pasted key, with or without a `Bearer ` prefix or surrounding quotes. */
export function normalizeKey(value: unknown): string {
  const key = String(value ?? '')
    .trim()
    .replace(/^['"]+|['"]+$/g, '')
    .trim()
    .replace(/^Bearer\s+/i, '')
    .replace(/^['"]+|['"]+$/g, '')
    .trim()
  if (key.length < 8 || key.length > 512 || /\s/.test(key)) {
    throw new StarapiError('KEY_MALFORMED', 'the key is empty or malformed')
  }
  return key
}
