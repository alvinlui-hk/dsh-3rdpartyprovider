/**
 * Internal Antigravity ACP runtime config contract consumed by `src/antigravity/runtime/*`.
 */
export interface AntigravityHostConfig {
  hiddenModels?: string[]
  agyCliPath?: string
  extraArgs?: string[]
  requestTimeoutMs?: number
  handshakeTimeoutMs?: number
  promptTimeoutMs?: number
  bridgeParkSettleMs?: number
  proxyUrl?: string
  resumeSessions?: boolean
  cancelGraceMs?: number
  idleRecycleMs?: number
}
