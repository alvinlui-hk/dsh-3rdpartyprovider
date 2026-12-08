/**
 * Local stand-in for StarAPI and RC (api.site), reproducing measured relay behaviors
 * across all four key groups (`claude`, `codex`, `rc-claude`, `rc-codex`).
 */
import { createServer } from 'node:http'
import type { IncomingHttpHeaders, ServerResponse } from 'node:http'
import type { AddressInfo } from 'node:net'

export const CLAUDE_KEY = 'sk-fake-claude-key-0123456789'
export const CODEX_KEY = 'sk-fake-codex-key-0123456789'
export const RC_KEY = 'sk-fake-rc-key-0123456789'
export const RC_CODEX_KEY = 'sk-fake-rc-codex-key-0123456789'

interface FakeClaudeSpec {
  adaptiveOnly?: boolean
  cap?: number
  callable?: boolean
}

const CLAUDE_MODELS: Record<string, FakeClaudeSpec> = {
  'claude-opus-4-8': { adaptiveOnly: false, cap: 128_000 },
  'claude-sonnet-5': { adaptiveOnly: false, cap: 128_000 },
  'claude-opus-5-5': { adaptiveOnly: true, cap: 128_000 },
  'claude-fable-5-1': { adaptiveOnly: true, cap: 64_000 },
  'claude-fable-5-2': { adaptiveOnly: true, cap: 128_000 },
  'claude-sonnet-5-5': { callable: false },
  'claude-haiku-5-5': { callable: false },
}

interface FakeCodexSpec {
  cap?: number
  down?: boolean
  image?: boolean
}

const CODEX_MODELS: Record<string, FakeCodexSpec> = {
  'gpt-5.6-sol': { cap: 200_000 },
  'gpt-6-astra': { cap: 200_000 },
  'gpt-6-sol': { cap: 200_000 },
  'gpt-6.1-sol': { cap: 200_000 },
  'gpt-6.1-terra': { down: true },
  'gpt-image-2': { image: true },
  'gpt-image-2.6': { image: true },
}

const CODEX_EFFORTS = new Set(['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'])

interface FakeRcSpec {
  cap?: number
  removed?: boolean
  down?: boolean
}

const RC_MODELS: Record<string, FakeRcSpec> = {
  'claude-opus-5-5': { cap: 128_000 },
  'claude-sonnet-5-5': { cap: 128_000 },
  'claude-opus-4-5-20251101': { cap: 128_000 },
  'claude-fable-5-2': { removed: true },
  'claude-fable-5-1': { down: true },
  'claude-fable-5': { down: true },
}

interface FakeRcCodexSpec {
  off: 'real' | 'fake'
  cap: number
  minimal400?: boolean
  maxRunsAs?: string
}

const RC_CODEX_MODELS: Record<string, FakeRcCodexSpec> = {
  'gpt-6.1-sol': { off: 'fake', cap: 128_000 },
  'gpt-6-astra': { off: 'fake', cap: 128_000 },
  'gpt-6-sol': { off: 'real', cap: 128_000, minimal400: true },
  'gpt-5.6-sol': { off: 'real', cap: 128_000, minimal400: true },
  'codex-auto-review': { off: 'real', cap: 128_000, maxRunsAs: 'xhigh' },
  'gpt-6.1-terra': { off: 'real', cap: 128_000, maxRunsAs: 'xhigh' },
}

function rcCodexRuns(model: FakeRcCodexSpec, requested: string | undefined): string {
  if (requested === undefined) return 'medium'
  if (requested === 'none' || requested === 'minimal') {
    return model.off === 'real' && requested === 'none' ? 'none' : 'low'
  }
  if (requested === 'max' && model.maxRunsAs) return model.maxRunsAs
  if (['low', 'medium', 'high', 'xhigh', 'max'].includes(requested)) return requested
  return 'high'
}

function send(res: ServerResponse, status: number, body: unknown): void {
  const text = JSON.stringify(body)
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(text),
  })
  res.end(text)
}

const anthropicError = (res: ServerResponse, status: number, type: string, message: string): void =>
  send(res, status, { error: { message, type }, type: 'error' })

const responsesError = (res: ServerResponse, status: number, type: string, message: string): void =>
  send(res, status, { error: { message, type }, type: 'error' })

export interface FakeStarapiOptions {
  port?: number
  mode?: 'ok' | 'down'
  concurrency?: number
  latencyMs?: number
  rcBareOutage?: boolean
  flaky?: Record<string, number>
  flakyEfforts?: Record<string, string[]>
}

export interface RecordedRequest {
  method: string | undefined
  path: string
  body: Record<string, unknown> | undefined
  headers: IncomingHttpHeaders
}

export interface FakeStarapiHandle {
  url: string
  requests: RecordedRequest[]
  stats: { rateLimited: number; peak: number; usageHits: number }
  setMode(next: 'ok' | 'down'): void
  failList(next?: boolean): void
  close(): Promise<void>
}

export async function startFakeStarapi(options: FakeStarapiOptions = {}): Promise<FakeStarapiHandle> {
  let mode: 'ok' | 'down' = options.mode ?? 'ok'
  let listFails = false
  const concurrency = options.concurrency ?? 3
  const latencyMs = options.latencyMs ?? 10
  const flakyLeft = new Map(Object.entries(options.flaky ?? {}))
  const flakyEfforts = options.flakyEfforts ?? {}
  const requests: RecordedRequest[] = []
  const stats = { rateLimited: 0, peak: 0, usageHits: 0 }
  let inFlight = 0

  const server = createServer(async (req, res) => {
    const url = new URL(req.url ?? '/', 'http://fake')
    const bearer = (req.headers.authorization ?? '').replace(/^Bearer\s+/i, '')
    const rawApiKey = req.headers['x-api-key']
    const key = (Array.isArray(rawApiKey) ? rawApiKey[0] : rawApiKey) ?? bearer

    const chunks: Buffer[] = []
    for await (const chunk of req) chunks.push(Buffer.from(chunk as Uint8Array))
    let body: Record<string, unknown> | undefined
    try {
      body = chunks.length > 0 ? (JSON.parse(Buffer.concat(chunks).toString('utf8')) as Record<string, unknown>) : undefined
    } catch {
      body = undefined
    }

    requests.push({ method: req.method, path: url.pathname, body, headers: req.headers })

    if (key !== CLAUDE_KEY && key !== CODEX_KEY && key !== RC_KEY && key !== RC_CODEX_KEY) {
      return send(res, 401, { code: 'INVALID_API_KEY', message: 'Invalid API key' })
    }
    const group = key === CLAUDE_KEY ? 'claude' : key === CODEX_KEY ? 'codex' : key === RC_KEY ? 'rc' : 'rc-codex'

    if (req.method === 'GET' && url.pathname === '/v1/models') {
      if (listFails) return send(res, 500, { error: { message: 'model list unavailable', type: 'server_error' } })
      const ids =
        group === 'claude'
          ? Object.keys(CLAUDE_MODELS)
          : group === 'codex'
            ? Object.keys(CODEX_MODELS)
            : group === 'rc'
              ? Object.keys(RC_MODELS)
              : Object.keys(RC_CODEX_MODELS)
      return send(res, 200, {
        data: ids.map((id) => ({
          id,
          object: 'model',
          type: 'model',
          display_name: id,
          created_at: '2024-01-01T00:00:00Z',
        })),
      })
    }

    if (req.method === 'GET' && url.pathname === '/v1/usage') {
      stats.usageHits += 1
      const balance = group === 'rc' || group === 'rc-codex' ? 136.25 : 12.345
      return send(res, 200, {
        balance,
        remaining: balance,
        unit: 'USD',
        usage: { today: { requests: 7, total_tokens: 4200 } },
      })
    }

    const modelId = typeof body?.model === 'string' ? body.model : ''
    const foreign =
      (group === 'claude' && !modelId.startsWith('claude-'))
      || ((group === 'codex' || group === 'rc-codex') && !/^(gpt-|o\d|codex)/i.test(modelId))
      || (group === 'rc' && !modelId.startsWith('claude-'))

    const notFound = (): void =>
      group === 'claude'
        ? anthropicError(res, 404, 'model_not_found', `Model "${modelId}" is not supported`)
        : group === 'rc' || group === 'rc-codex'
          ? send(res, 404, { error: 'model not found' })
          : responsesError(res, 404, 'model_not_found', `Model "${modelId}" is not supported`)

    if (req.method === 'POST' && (url.pathname === '/v1/messages' || url.pathname === '/v1/responses')) {
      inFlight++
      stats.peak = Math.max(stats.peak, inFlight)
      try {
        if (inFlight > concurrency) {
          stats.rateLimited++
          return send(res, 429, {
            error: { message: 'Concurrency limit exceeded for user, please retry later', type: 'rate_limit_error' },
            type: 'error',
          })
        }
        await new Promise((resolve) => setTimeout(resolve, latencyMs))
        if (foreign) return notFound()

        const remaining = flakyLeft.get(modelId) ?? 0
        if (remaining > 0) {
          flakyLeft.set(modelId, remaining - 1)
          res.writeHead(500)
          res.end()
          return
        }

        const reasoningObj = body?.reasoning && typeof body.reasoning === 'object' ? (body.reasoning as { effort?: string }) : undefined
        const refusedEffort = reasoningObj?.effort
        if (refusedEffort !== undefined && (flakyEfforts[modelId] ?? []).includes(refusedEffort)) {
          res.writeHead(503)
          res.end()
          return
        }

        if (mode === 'down') {
          return group === 'claude'
            ? anthropicError(res, 503, 'gateway_failover_exhausted', 'All compatible upstream candidates were exhausted')
            : responsesError(res, 503, 'gateway_failover_exhausted', 'All compatible upstream candidates were exhausted')
        }

        if (group === 'claude') {
          const model = CLAUDE_MODELS[modelId]
          if (!model || model.callable === false) return notFound()
          const thinkingObj = body?.thinking && typeof body.thinking === 'object' ? (body.thinking as { type?: string }) : undefined
          const thinking = thinkingObj?.type
          if (model.adaptiveOnly && (thinking === 'disabled' || thinking === 'enabled')) {
            return anthropicError(
              res,
              400,
              'invalid_request_error',
              `${modelId} requires adaptive thinking; omit thinking or use thinking.type=adaptive`,
            )
          }
          if (Number(body?.max_tokens) > (model.cap ?? 128_000)) {
            return anthropicError(res, 503, 'gateway_failover_exhausted', 'All compatible upstream candidates were exhausted')
          }
          return send(res, 200, {
            id: 'chatcmpl-fake',
            type: 'message',
            role: 'assistant',
            model: modelId,
            content: [{ type: 'text', text: 'pong' }],
            stop_reason: 'end_turn',
            usage: { input_tokens: 0, output_tokens: 5 },
          })
        }

        if (group === 'rc') {
          const model = RC_MODELS[modelId]
          if (!model || model.removed) return notFound()
          if (model.down) {
            if (options.rcBareOutage) {
              res.writeHead(503)
              res.end()
              return
            }
            return responsesError(res, 503, 'server_error', 'All available accounts exhausted')
          }
          const effort = reasoningObj?.effort
          if (effort !== undefined && !CODEX_EFFORTS.has(effort)) {
            return responsesError(res, 400, 'invalid_request_error', `Unsupported reasoning effort "${effort}"`)
          }
          if (Number(body?.max_output_tokens) > (model.cap ?? 128_000)) {
            return responsesError(res, 400, 'invalid_request_error', 'max_output_tokens is too large')
          }
          return send(res, 200, {
            id: 'resp_fake',
            object: 'response',
            status: 'completed',
            model: modelId,
            output: [{ type: 'message', id: 'msg_fake', role: 'assistant', content: [{ type: 'output_text', text: 'pong' }] }],
            usage: { input_tokens: 12, output_tokens: 6, total_tokens: 18 },
          })
        }

        if (group === 'rc-codex') {
          const model = RC_CODEX_MODELS[modelId]
          if (!model) return notFound()
          const requested = reasoningObj?.effort
          if (requested === 'minimal' && model.minimal400) {
            return responsesError(res, 400, 'upstream_error', 'Upstream request failed')
          }
          if (Number(body?.max_output_tokens) > model.cap) {
            return responsesError(res, 400, 'invalid_request_error', 'max_output_tokens is too large')
          }
          const ran = rcCodexRuns(model, requested)
          return send(res, 200, {
            id: 'resp_fake',
            object: 'response',
            status: 'completed',
            model: modelId,
            reasoning: { effort: ran, summary: null },
            output: [{ type: 'message', id: 'msg_fake', role: 'assistant', content: [{ type: 'output_text', text: 'pong' }] }],
            usage: { input_tokens: 12, output_tokens: 6, total_tokens: 18 },
          })
        }

        // StarAPI Codex
        const model = CODEX_MODELS[modelId]
        if (!model) return notFound()
        if (model.image) return responsesError(res, 503, 'gateway_failover_exhausted', 'All compatible upstream candidates were exhausted')
        if (model.down) return responsesError(res, 503, 'api_error', 'Service temporarily unavailable')
        const effort = reasoningObj?.effort
        if (effort !== undefined && !CODEX_EFFORTS.has(effort)) {
          return responsesError(res, 400, 'invalid_request_error', `Unsupported reasoning effort "${effort}"`)
        }
        if (Number(body?.max_output_tokens) > (model.cap ?? 200_000)) {
          return responsesError(res, 400, 'invalid_request_error', 'max_output_tokens is too large')
        }
        return send(res, 200, {
          id: 'resp_fake',
          object: 'response',
          status: 'completed',
          model: modelId,
          output: [{ type: 'message', id: 'msg_fake', role: 'assistant', content: [{ type: 'output_text', text: 'pong' }] }],
          usage: { input_tokens: 12, output_tokens: 6, total_tokens: 18 },
        })
      } finally {
        inFlight--
      }
    }

    res.writeHead(404, { 'content-type': 'text/plain' })
    res.end('404 page not found')
  })

  await new Promise<void>((resolve, reject) => {
    server.once('error', reject)
    server.listen(options.port ?? 0, '127.0.0.1', () => resolve())
  })
  const { port } = server.address() as AddressInfo

  return {
    url: `http://127.0.0.1:${port}`,
    requests,
    stats,
    setMode(next) {
      mode = next
    },
    failList(next = true) {
      listFails = next
    },
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}
