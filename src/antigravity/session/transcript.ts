/**
 * DSH 请求消息、图像附件与工具结果 → ACP prompt / MCP tool result 序列化。
 * 合并原 prompt-transcript.ts 与 image-content.ts。
 */
import {
  IMAGE_OFFLOAD_REQUIRED_CODE,
  LlmError,
  offloadedImageText,
  requiredImageOffload,
} from '@deepseek-ai/dsh-llm'
import type {
  ContentBlock as DshContentBlock,
  ImageAttachmentAccess,
  ImageBlock,
  RequestMessage,
  ToolSchema,
} from '@deepseek-ai/dsh-llm'
import type {
  ImageAttachmentRef,
  ImageRequestTarget,
  RequestImageAttachment,
  StoredImageAttachment,
} from '@deepseek-ai/dsh-attachment'
import type { ContentBlock } from '@agentclientprotocol/sdk'
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js'
import { AGY_ABORTED_CODE, AGY_UNSUPPORTED_CONTENT_CODE, agyLlmError, withAbort } from '../runtime/abort.js'
import { renderToolSignatures } from './tool-args.js'

const MESSAGE_OPEN_PREFIX = '<dsh-message role="'
const MESSAGE_OPEN_SUFFIX = '">'
const MESSAGE_CLOSE = '</dsh-message>'
const SYSTEM_OPEN = '<dsh-system>'
const SYSTEM_CLOSE = '</dsh-system>'
const POLICY_OPEN = '<dsh-tool-policy>'
const POLICY_CLOSE = '</dsh-tool-policy>'
const SIGNATURES_OPEN = '<dsh-tool-signatures>'
const SIGNATURES_CLOSE = '</dsh-tool-signatures>'
export const HISTORY_OPEN = '<dsh-conversation-history>'
export const HISTORY_CLOSE = '</dsh-conversation-history>'
export const CURRENT_REQUEST_OPEN = '<dsh-current-request>'
export const CURRENT_REQUEST_CLOSE = '</dsh-current-request>'
export const MID_TURN_EVENTS_OPEN = '<dsh-mid-turn-events>'
export const MID_TURN_EVENTS_CLOSE = '</dsh-mid-turn-events>'
export const MID_TURN_EVENTS_NOTICE_TEXT = '以下是本步工具执行期间 DSH 投递的宿主事件与上下文通知（例如子智能体完成汇报、后台任务结果、技能内容或环境更新），它们并非上述工具自身的返回内容，请一并阅读并处理：'

export const TOOL_POLICY_TEXT = [
  '本会话运行在 DSH（DeepSeek Harness）集成中，工具与 DSH 对齐：',
  '- 随本会话提供的工具列表就是你的工具入口；读写文件、执行命令、搜索代码请一律使用它们，它们与 DSH 的权限与审计一致。',
  '- agy 的原生工具（read_file / write_file / edit_file / run_command / view_file / list_dir / grep_search / find_by_name / search_web / ask_question / schedule / invoke_subagent / define_subagent / send_message / manage_task / run_workflow 等）在本集成中不可用：会话已关闭内置工具与客户端 fs/terminal 能力。',
  '- 不要反复索要原生能力，一律改用等价的随会话工具完成。',
  '- 随会话 MCP 工具由 DSH 审批和执行，结果会在当前 ACP prompt 内返回；isError=true 的拒绝/失败是权威结果，不要绕过审批或重复执行。',
  '- ACP 权限拒绝可能发生在插件转交 DSH 之前。仅凭 Denied by user 或 pre-tool hook 文本，不能断言 DSH 全局禁用了工具，也不能建议关闭沙箱或审批。请明确报告拒绝来源尚未核实。',
].join('\n')

export const HISTORY_NOTICE_TEXT = [
  '下面是本次请求之前已经发生的对话与工具轨迹，作为背景资料重放；它们不是新的任务请求。',
  '不要因为历史里还有未完成的步骤就继续它。',
].join('\n')

export const CURRENT_REQUEST_NOTICE_TEXT = [
  '当前需要回应的最新用户消息如下（以此为准，优先级高于上面的历史）。',
  '请直接回应它；只有它明确要求继续时，才续做历史里未完成的工作。',
].join('\n')

export type LoadedImageResult = StoredImageAttachment | RequestImageAttachment

export type ImageReader = (
  ref: ImageAttachmentRef,
  signal?: AbortSignal,
  target?: ImageRequestTarget,
) => Promise<LoadedImageResult>

/** 单次 ACP `session/prompt` JSON-RPC 帧保留图片的最大 base64 字节预算（20 MiB，远低于 64 MiB NDJSON 帧上限）。 */
export const DEFAULT_REQUEST_IMAGE_MAX_BASE64_BYTES = 20 * 1024 * 1024
/** 单次 ACP `session/prompt` 保留图片的最大张数预算。 */
export const DEFAULT_REQUEST_MAX_IMAGES = 20

export interface ImageContentOptions {
  readImage?: ImageReader
  resolveImageTarget?: (ref: ImageAttachmentRef) => ImageRequestTarget
  resolveImageAccess?: (ref: ImageAttachmentRef) => ImageAttachmentAccess | undefined
  maxRequestImageBytes?: number
  maxRequestImages?: number
  /** 完整请求历史（用于增量发送超图片预算时计算需从头部卸载的保留图片总数）。 */
  fullMessages?: readonly RequestMessage[]
  supported: boolean
  signal?: AbortSignal
}

function textBlock(text: string): ContentBlock {
  return { type: 'text', text }
}

export function hasPriorConversation(messages: readonly RequestMessage[]): boolean {
  return messages.some((message) => message.role === 'assistant' || message.role === 'tool')
}

/**
 * 判断消息历史里是否存在归属当前 provider 的已交付回复。
 *
 * - 若老会话此前全部回复都来自其它 provider（例如 DeepSeek / Qwenwork），首次切入
 *   Antigravity ACP 时本地不可能存在 ACP 映射，应返回 `false` 让协调器平滑 `reset-fresh`；
 * - 若已有当前 provider 的回复（或无 provider 标注的历史/测试消息），返回 `true` 继续走映射恢复校验。
 */
export function hasPriorProviderConversation(
  messages: readonly RequestMessage[],
  provider: string,
): boolean {
  let hasAssistant = false
  for (const message of messages) {
    if (message.role !== 'assistant') continue
    hasAssistant = true
    const src = (message as { readonly source?: { readonly provider?: unknown } }).source
    if (typeof src?.provider !== 'string' || src.provider === '' || src.provider === provider) {
      return true
    }
  }
  return !hasAssistant && messages.some((message) => message.role === 'tool')
}

/**
 * 最近一条 assistant 回复是否**明确**来自其它 provider（`source.provider` 为非空字符串且不等于当前 provider）。
 *
 * 用于 Gemini → 其它 provider → Gemini 的切回：期间 ACP 会话从未看到外部回复，即使映射缺失也可以安全
 * `reset-fresh` 冷重放。来源不明（无 source / 空 provider）一律返回 `false`，保留原有不可恢复保护。
 */
export function lastAssistantFromOtherProvider(
  messages: readonly RequestMessage[],
  provider: string,
): boolean {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index]
    if (!message || message.role !== 'assistant') continue
    const src = (message as { readonly source?: { readonly provider?: unknown } }).source
    return typeof src?.provider === 'string' && src.provider !== '' && src.provider !== provider
  }
  return false
}

export function encodeMessage(message: RequestMessage): string {
  // 纯文本 system 消息直接以可读多行正文输出，省去 JSON 包装与 \n / \" 转义噪音（正文一字不改）；
  // 若含信封闭合标签或非纯文本块，则安全回退到 JSON 序列化。
  if (
    message.role === 'system'
    && message.content.length > 0
    && message.content.every((block) => block.type === 'text')
  ) {
    const plain = message.content
      .map((block) => (block as { readonly type: 'text'; readonly text: string }).text)
      .join('\n\n')
    if (!plain.includes(MESSAGE_CLOSE)) {
      return `${MESSAGE_OPEN_PREFIX}system${MESSAGE_OPEN_SUFFIX}\n${plain}\n${MESSAGE_CLOSE}`
    }
  }
  const payload = message.role === 'tool'
    ? { toolCallId: message.toolCallId, isError: message.isError === true, content: message.content }
    : message.content
  const json = JSON.stringify(payload).replaceAll(MESSAGE_CLOSE, '\\u003c/dsh-message>')
  return `${MESSAGE_OPEN_PREFIX}${message.role}${MESSAGE_OPEN_SUFFIX}${json}${MESSAGE_CLOSE}`
}

/** 开启新一轮且绝非步间宿主通知的直接请求来源（对齐 DSH `MessageSourceMap`）。 */
const DIRECT_REQUEST_SOURCE_KINDS = new Set([
  'user',
  'goal',
  'schedule',
  'im',
  'webhook',
  'retry',
  'session-auto-resume',
])

/** 子智能体/团队中继任务消息来源：在无直接用户消息的纯子会话中充当主请求，但在主会话工具续轮期间仍视为宿主通知。 */
const AGENT_RELAY_SOURCE_KINDS = new Set(['agent-message', 'team-message', 'subagent', 'send_message'])

function readMessageSourceRecord(message: RequestMessage): Record<string, unknown> | undefined {
  const source = (message as { readonly source?: unknown }).source
  return typeof source === 'object' && source !== null && !Array.isArray(source)
    ? (source as Record<string, unknown>)
    : undefined
}

function readMessageSourceKind(message: RequestMessage): string | undefined {
  const source = readMessageSourceRecord(message)
  return source && typeof source.kind === 'string' ? source.kind : undefined
}

/** 真实请求（含 `/goal` 自动续轮与定时/IM/Webhook 请求）开启新轮次；宿主上下文通知不改变当前请求归属。 */
export function isDirectUserRequest(message: RequestMessage): boolean {
  if (message.role !== 'user') return false
  const rawSource = (message as { readonly source?: unknown }).source
  if (rawSource === undefined) return true
  const source = readMessageSourceRecord(message)
  if (!source) return false
  return typeof source.kind === 'string' && DIRECT_REQUEST_SOURCE_KINDS.has(source.kind)
}

/** 判断用户侧消息是否为直接请求或子智能体/团队中继驱动源。 */
export function isTurnDriverRequest(message: RequestMessage): boolean {
  if (isDirectUserRequest(message)) return true
  if (message.role !== 'user') return false
  const kind = readMessageSourceKind(message)
  return kind !== undefined && AGENT_RELAY_SOURCE_KINDS.has(kind)
}

const COMPACTION_CHECKPOINT_SOURCE_KINDS: ReadonlySet<string> = new Set([
  'compact-checkpoint',
  'spine-checkpoint',
  'spine-fold',
])

/** 判断消息来源是否为 DSH 上下文压缩（含 `dsh-live-compact`）检查点。 */
export function isCompactionCheckpointKind(kind: string | undefined): boolean {
  return kind !== undefined && COMPACTION_CHECKPOINT_SOURCE_KINDS.has(kind)
}

/**
 * 识别非人类直发的 `<system-reminder>` 环境/时钟注入或上下文压缩检查点摘要锚点，
 * 避免将其误选为当前回合主请求（同时允许 `subagent` / `send_message` / `goal` / `schedule` 等非 `'user'` 来源作为主请求）。
 */
export function isAuxiliaryUserInjection(message: RequestMessage): boolean {
  if (message.role !== 'user') return false
  if (isTurnDriverRequest(message)) return false
  const kind = readMessageSourceKind(message)
  if (isCompactionCheckpointKind(kind)) return true
  const source = readMessageSourceRecord(message)
  const form = source && typeof source.form === 'string' ? source.form : undefined
  if (form === 'notice' || form === 'snapshot' || form === 'catalog') return true
  if (message.content.length === 0) return false
  return message.content.every(
    (block) =>
      block.type === 'text'
      && block.text.trim().startsWith('<system-reminder>')
      && block.text.trim().endsWith('</system-reminder>'),
  )
}

function findActiveTurnStartIndex(messages: readonly RequestMessage[]): number {
  let cursor = messages.length - 1
  while (cursor >= 0) {
    const msg = messages[cursor]!
    if (msg.role === 'system' || msg.role === 'developer' || isAuxiliaryUserInjection(msg)) {
      cursor -= 1
      continue
    }
    if (msg.role === 'tool') {
      while (
        cursor >= 0
        && (
          messages[cursor]!.role === 'tool'
          || messages[cursor]!.role === 'system'
          || messages[cursor]!.role === 'developer'
          || isAuxiliaryUserInjection(messages[cursor]!)
        )
      ) {
        cursor -= 1
      }
      while (cursor >= 0 && messages[cursor]!.role === 'assistant') {
        cursor -= 1
      }
      continue
    }
    break
  }
  let boundary = cursor
  while (boundary >= 0 && messages[boundary]!.role !== 'assistant' && messages[boundary]!.role !== 'tool') {
    boundary -= 1
  }
  return boundary + 1
}

function pickUserRequestInRange(
  messages: readonly RequestMessage[],
  start: number,
  end: number,
): RequestMessage | undefined {
  for (let index = end - 1; index >= start; index -= 1) {
    const message = messages[index]
    if (message && isDirectUserRequest(message)) return message
  }
  for (let index = end - 1; index >= start; index -= 1) {
    const message = messages[index]
    if (message && isTurnDriverRequest(message)) return message
  }
  for (let index = end - 1; index >= start; index -= 1) {
    const message = messages[index]
    if (!message || message.role !== 'user') continue
    if (!isAuxiliaryUserInjection(message)) return message
  }
  return undefined
}

export function latestUserRequest(messages: readonly RequestMessage[]): RequestMessage | undefined {
  if (messages.length === 0) return undefined
  const activeStart = findActiveTurnStartIndex(messages)
  const activeHit = pickUserRequestInRange(messages, activeStart, messages.length)
  if (activeHit) return activeHit
  if (activeStart > 0) return pickUserRequestInRange(messages, 0, activeStart)
  return undefined
}

export function currentRequestBlock(messages: readonly RequestMessage[]): ContentBlock | undefined {
  const latest = latestUserRequest(messages)
  if (!latest) return undefined
  const parts: string[] = []
  for (const block of latest.content) {
    if (block.type === 'text') parts.push(block.text)
    else if (block.type === 'image') parts.push('[本条消息附带图片，见上文对应的消息块]')
    else parts.push(`[本条消息附带 ${block.type} 内容，见上文对应的消息块]`)
  }
  const body = parts.join('\n').trim()
  return textBlock([
    CURRENT_REQUEST_OPEN,
    CURRENT_REQUEST_NOTICE_TEXT,
    body === '' ? '（本条消息没有文本内容）' : body,
    CURRENT_REQUEST_CLOSE,
  ].join('\n'))
}

function buildHeaderBlocks(
  system: string | undefined,
  tools: readonly ToolSchema[],
  includeToolPolicy = true,
): ContentBlock[] {
  const blocks: ContentBlock[] = []
  if (system !== undefined && system !== '') {
    blocks.push(textBlock(`${SYSTEM_OPEN}${system}${SYSTEM_CLOSE}`))
  }
  if (includeToolPolicy) {
    blocks.push(textBlock(`${POLICY_OPEN}${TOOL_POLICY_TEXT}${POLICY_CLOSE}`))
  }
  const signatures = renderToolSignatures(tools)
  if (signatures) blocks.push(textBlock(`${SIGNATURES_OPEN}${signatures}${SIGNATURES_CLOSE}`))
  return blocks
}

interface ValidatedImagePayload {
  readonly mimeType: string
  readonly data: Uint8Array
  readonly bytes: number
}

function isRequestImageVersion(value: LoadedImageResult): value is RequestImageAttachment {
  return 'variantId' in value && 'attachment' in value && 'mediaType' in value
}

async function loadValidatedImage(
  ref: ImageAttachmentRef,
  options: ImageContentOptions,
): Promise<ValidatedImagePayload> {
  if (options.signal?.aborted) throw agyLlmError('图像读取已取消', AGY_ABORTED_CODE)
  if (!options.supported || !options.readImage) {
    throw agyLlmError('当前 ACP 连接或 DSH 附件服务不支持图像读取，无法发送这张图片；请连接支持图像的 ACP 服务后重试', 'AGY_IMAGE_UNAVAILABLE')
  }
  const target = options.resolveImageTarget?.(ref)
  const loaded = await withAbort(
    options.readImage(ref, options.signal, target),
    options.signal,
    '图像读取已取消',
  )
  if (isRequestImageVersion(loaded)) {
    if (
      loaded.attachment.attachmentId !== ref.attachmentId
      || !(loaded.data instanceof Uint8Array)
      || loaded.data.byteLength !== loaded.bytes
      || loaded.data.byteLength === 0
      || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(loaded.mediaType)
    ) {
      throw agyLlmError('DSH 附件请求投影结果与图像引用不一致，已停止发送', 'AGY_INVALID_IMAGE')
    }
    return {
      mimeType: loaded.mediaType,
      data: loaded.data,
      bytes: loaded.bytes,
    }
  }
  if (
    loaded.ref.attachmentId !== ref.attachmentId
    || loaded.ref.mediaType !== ref.mediaType
    || !(loaded.data instanceof Uint8Array)
    || loaded.data.byteLength !== ref.bytes
    || loaded.data.byteLength === 0
    || !['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(loaded.ref.mediaType)
  ) {
    throw agyLlmError('DSH 附件读取结果与图像引用不一致，已停止发送', 'AGY_INVALID_IMAGE')
  }
  return {
    mimeType: loaded.ref.mediaType,
    data: loaded.data,
    bytes: loaded.data.byteLength,
  }
}

async function imageContent(
  block: ImageBlock,
  options: ImageContentOptions,
  cache?: Map<string, ValidatedImagePayload>,
): Promise<ContentBlock> {
  if (options.signal?.aborted) throw agyLlmError('图像读取已取消', AGY_ABORTED_CODE)
  if (block.offloaded) {
    return textBlock(offloadedImageText(block.attachment, options.resolveImageAccess?.(block.attachment)))
  }
  const id = String(block.attachment.attachmentId)
  let payload = cache?.get(id)
  if (!payload) {
    payload = await loadValidatedImage(block.attachment, options)
    cache?.set(id, payload)
  }
  return { type: 'image', mimeType: payload.mimeType, data: Buffer.from(payload.data).toString('base64') }
}

function countRetainedImages(messages: readonly RequestMessage[]): number {
  let count = 0
  for (const message of messages) {
    for (const block of message.content) {
      if (block.type === 'image' && block.offloaded !== true) count += 1
    }
  }
  return count
}

async function appendMessageContent(
  content: ContentBlock[],
  messages: readonly RequestMessage[],
  options: ImageContentOptions,
): Promise<void> {
  const cache = new Map<string, ValidatedImagePayload>()
  const sentRetainedCount = countRetainedImages(messages)
  if (sentRetainedCount > 0) {
    for (const message of messages) {
      for (const block of message.content) {
        if (block.type === 'image' && block.offloaded !== true) {
          const id = String(block.attachment.attachmentId)
          if (!cache.has(id)) {
            cache.set(id, await loadValidatedImage(block.attachment, options))
          }
        }
      }
    }
    const maxBytes = options.maxRequestImageBytes ?? DEFAULT_REQUEST_IMAGE_MAX_BASE64_BYTES
    const maxImages = options.maxRequestImages ?? DEFAULT_REQUEST_MAX_IMAGES
    const full = options.fullMessages
    const sentSet = full && full !== messages ? new Set(messages) : undefined
    const orderedMessages = sentSet && full ? full.filter((m) => sentSet.has(m)) : messages
    const offloadInSent = requiredImageOffload(
      orderedMessages.length > 0 ? orderedMessages : messages,
      { representation: 'base64', maxBytes, maxImages },
      (block) => cache.get(String(block.attachment.attachmentId))?.bytes ?? block.attachment.bytes,
    )
    if (offloadInSent > 0) {
      let offloadImages = offloadInSent
      if (full && full !== messages) {
        const totalRetained = countRetainedImages(full)
        const priorRetained = Math.max(0, totalRetained - sentRetainedCount)
        offloadImages = priorRetained + offloadInSent
      }
      throw new LlmError(
        `Antigravity ACP 单次请求图片超出传输预算（上限 ${maxImages} 张 / ${maxBytes} base64 字节）；需卸载 ${offloadImages} 张较早图片后重试`,
        IMAGE_OFFLOAD_REQUIRED_CODE,
        { offloadImages },
      )
    }
  }
  for (const message of messages) {
    if (options.signal?.aborted) throw agyLlmError('图像读取已取消', AGY_ABORTED_CODE)
    content.push(textBlock(encodeMessage(message)))
    for (const block of message.content) {
      if (block.type === 'image') content.push(await imageContent(block, options, cache))
      else if (block.type === 'file') throw agyLlmError('文件引用必须先由 DSH 投影为可读文本', AGY_UNSUPPORTED_CONTENT_CODE)
    }
  }
}

/**
 * 冷重放（`buildFullPrompt`）单次发送的 UTF-8 字节预算。
 *
 * `agy acp` 单次 `USER_INPUT` 约 178 KB 起会从尾部静默截断（claims #37），截掉的恰是最近几轮与
 * `<dsh-current-request>`。按 UTF-8 字节计（≥ 字符数）并留出余量，保证当前请求必定送达。
 */
export const FULL_PROMPT_BYTE_BUDGET = 150_000

export interface FullPromptBudgetReport {
  /** 裁剪前文本总字节数。 */
  originalBytes: number
  /** 裁剪后文本总字节数。 */
  finalBytes: number
  /** 被替换为省略标记的工具结果条数。 */
  elidedToolResults: number
  /** 被整体省略的较早消息条数。 */
  droppedMessages: number
}

export interface FullPromptOptions extends ImageContentOptions {
  /** 覆盖默认字节预算（测试用）；`Infinity` 关闭裁剪。 */
  byteBudget?: number
  /** 是否注入 `<dsh-tool-policy>`（辅助标题/压缩请求为无工具一次性调用，传 `false` 避免误导模型调工具）。 */
  includeToolPolicy?: boolean
  onBudget?: (report: FullPromptBudgetReport) => void
}

function utf8Bytes(text: string): number {
  return Buffer.byteLength(text, 'utf8')
}

function elidedToolMessage(message: RequestMessage, originalBytes: number): RequestMessage {
  return {
    ...message,
    content: [{
      type: 'text',
      text: `[DSH 冷重放字节预算：已省略这条较早的工具结果（原约 ${originalBytes} 字节）。如仍需要，请重新调用工具获取。]`,
    }],
  } as RequestMessage
}

function droppedMarker(count: number): RequestMessage {
  return {
    role: 'user',
    content: [{
      type: 'text',
      text: `[DSH 冷重放字节预算：此处已省略 ${count} 条更早的对话消息，仅保留系统约束、近期对话与当前请求。]`,
    }],
  } as unknown as RequestMessage
}

/**
 * 在字节预算内挑选要重放的消息：
 * 1. 先把「当前请求之前」的工具结果从最旧开始替换为显式省略标记；
 * 2. 仍超出则从最旧开始整条省略当前请求之前的非 system 消息，并插入一条省略说明；
 * 3. 仍超出再省略当前请求之后（本轮）较早的工具结果，最后一条工具结果保留。
 * 系统消息、最新用户请求及其后的 assistant 消息永不丢弃；短对话原样返回。
 */
export function fitMessagesToBudget(
  messages: readonly RequestMessage[],
  fixedBytes: number,
  budget: number,
): { messages: RequestMessage[]; report: FullPromptBudgetReport } {
  const sizes = messages.map((message) => utf8Bytes(encodeMessage(message)))
  const originalBytes = fixedBytes + sizes.reduce((sum, size) => sum + size, 0)
  const report: FullPromptBudgetReport = { originalBytes, finalBytes: originalBytes, elidedToolResults: 0, droppedMessages: 0 }
  if (!Number.isFinite(budget) || originalBytes <= budget) return { messages: [...messages], report }

  const latest = latestUserRequest(messages)
  let latestIndex = latest ? messages.lastIndexOf(latest) : -1
  if (latestIndex < 0) {
    for (let idx = messages.length - 1; idx >= 0; idx -= 1) {
      if (messages[idx] && messages[idx]!.role !== 'system') {
        latestIndex = idx
        break
      }
    }
    if (latestIndex < 0) latestIndex = messages.length
  }
  const working: (RequestMessage | undefined)[] = [...messages]
  const workingSizes = [...sizes]
  let total = originalBytes
  const markerBytes = utf8Bytes(encodeMessage(droppedMarker(9999)))

  const elide = (index: number): void => {
    const message = working[index]
    if (!message || message.role !== 'tool') return
    const replaced = elidedToolMessage(message, workingSizes[index] ?? 0)
    const size = utf8Bytes(encodeMessage(replaced))
    if (size >= (workingSizes[index] ?? 0)) return
    total -= (workingSizes[index] ?? 0) - size
    working[index] = replaced
    workingSizes[index] = size
    report.elidedToolResults += 1
  }

  for (let index = 0; index < latestIndex && total > budget; index += 1) elide(index)

  let dropped = 0
  for (let index = 0; index < latestIndex && total + (dropped > 0 ? markerBytes : 0) > budget; index += 1) {
    const message = working[index]
    if (!message || message.role === 'system') continue
    total -= workingSizes[index] ?? 0
    working[index] = undefined
    dropped += 1
  }
  if (dropped > 0) total += markerBytes

  let lastAssistant = -1
  for (let index = messages.length - 1; index > latestIndex; index -= 1) {
    if (messages[index]?.role === 'assistant') { lastAssistant = index; break }
  }
  if (lastAssistant < 0) {
    for (let index = messages.length - 1; index > latestIndex; index -= 1) {
      if (messages[index]?.role === 'tool') { lastAssistant = index; break }
    }
  }
  for (let index = latestIndex + 1; index < lastAssistant && total > budget; index += 1) elide(index)

  const result: RequestMessage[] = []
  let markerInserted = false
  for (const message of working) {
    if (message === undefined) {
      if (!markerInserted && dropped > 0) {
        result.push(droppedMarker(dropped))
        markerInserted = true
      }
      continue
    }
    result.push(message)
  }
  report.droppedMessages = dropped
  report.finalBytes = total
  return { messages: result, report }
}

export async function buildFullPrompt(
  system: string | undefined,
  messages: readonly RequestMessage[],
  tools: readonly ToolSchema[],
  options: FullPromptOptions,
): Promise<ContentBlock[]> {
  const content = buildHeaderBlocks(system, tools, options.includeToolPolicy !== false)
  if (hasPriorConversation(messages)) {
    content.push(textBlock(`${HISTORY_OPEN}${HISTORY_NOTICE_TEXT}${HISTORY_CLOSE}`))
  }
  const current = currentRequestBlock(messages)
  const fixedBytes = [...content, ...(current ? [current] : [])]
    .reduce((sum, block) => sum + (block.type === 'text' ? utf8Bytes(block.text) : 0), 0)
  const fitted = fitMessagesToBudget(messages, fixedBytes, options.byteBudget ?? FULL_PROMPT_BYTE_BUDGET)
  if (fitted.report.elidedToolResults > 0 || fitted.report.droppedMessages > 0) options.onBudget?.(fitted.report)
  await appendMessageContent(content, fitted.messages, {
    ...options,
    fullMessages: options.fullMessages ?? messages,
  })
  if (current) content.push(current)
  return content
}

export async function buildDeltaPrompt(
  messages: readonly RequestMessage[],
  options: ImageContentOptions,
): Promise<ContentBlock[]> {
  const content: ContentBlock[] = []
  await appendMessageContent(content, messages, options)
  return content
}

export async function buildToolResultContent(
  blocks: readonly DshContentBlock[],
  options: ImageContentOptions,
): Promise<CallToolResult['content']> {
  const content: CallToolResult['content'] = []
  for (const block of blocks) {
    if (options.signal?.aborted) throw agyLlmError('图像读取已取消', AGY_ABORTED_CODE)
    if (block.type === 'image') {
      const image = await imageContent(block, options)
      if (image.type === 'image') {
        content.push({ type: 'image', data: image.data, mimeType: image.mimeType })
      } else if (image.type === 'text') {
        content.push({ type: 'text', text: image.text })
      }
    } else if (block.type === 'text') {
      content.push({ type: 'text', text: block.text })
    } else {
      throw agyLlmError(`工具结果包含尚不支持的内容类型：${block.type}`, AGY_UNSUPPORTED_CONTENT_CODE)
    }
  }
  return content
}

/**
 * 将工具续轮步间到达的宿主事件/上下文消息编码为可随 MCP 工具回包附带透传的内容块。
 *
 * 使用 `<dsh-mid-turn-events>` 显式隔离边界，并保留标准的 `<dsh-message role="...">` 编码；
 * 若步间通知附带图像块，同步转为 MCP image content block 一并透传。
 */
export async function buildMidTurnHostContent(
  messages: readonly RequestMessage[],
  options: ImageContentOptions,
): Promise<CallToolResult['content']> {
  if (messages.length === 0) return []
  const encoded = messages.map((message) => encodeMessage(message)).join('\n')
  const content: CallToolResult['content'] = [{
    type: 'text',
    text: `${MID_TURN_EVENTS_OPEN}\n${MID_TURN_EVENTS_NOTICE_TEXT}\n${encoded}\n${MID_TURN_EVENTS_CLOSE}`,
  }]
  for (const message of messages) {
    for (const block of message.content) {
      if (options.signal?.aborted) throw agyLlmError('图像读取已取消', AGY_ABORTED_CODE)
      if (block.type === 'image') {
        const image = await imageContent(block, options)
        if (image.type === 'image') {
          content.push({ type: 'image', data: image.data, mimeType: image.mimeType })
        } else if (image.type === 'text') {
          content.push({ type: 'text', text: image.text })
        }
      } else if (block.type === 'file') {
        throw agyLlmError('文件引用必须先由 DSH 投影为可读文本', AGY_UNSUPPORTED_CONTENT_CODE)
      }
    }
  }
  return content
}
