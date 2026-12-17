/**
 * Refresh the bundled models.dev snapshot: `node scripts/update-model-specs.mjs`
 *
 * Pulls https://models.dev/api.json and keeps ONLY the chat models of the three coding-plan
 * providers this plugin manages, restricted to each plan's supported-model list. That keeps the
 * snapshot small and keeps it from going stale for models the plan no longer sells.
 *
 * The snapshot (`src/core/models-dev-snapshot.ts`) is a fallback for offline installs; at runtime a
 * fresh copy is preferred (24h disk cache). Measured corrections live in code (`SPEC_EXCEPTIONS`).
 * It is emitted as a TS module rather than a JSON import: the build keeps `rootDir: src` and needs
 * no resolveJsonModule, and the file ships inside dist/ like any other module.
 */
import { writeFile } from 'node:fs/promises'

const PLANS = {
  'qwen-plan': { provider: 'alibaba-token-plan', models: [
    // Token Plan Individual + Team Edition chat models
    'qwen4-max', 'qwen3.8-max', 'qwen3.8-flash', 'qwen3.7-max', 'qwen3.7-plus', 'qwen3.6-flash',
    'glm-5.4', 'glm-5.3', 'glm-5.2', 'deepseek-v4-pro', 'deepseek-v4-pro-0813', 'deepseek-v4-flash-0731',
    'deepseek-v4.1-flash', 'deepseek-v4.1-flash-1017', 'deepseek-v4.1-flash-1214',
    // Team Edition additional chat models
    'qwen3.6-plus', 'kimi-k3.1-pro', 'kimi-k2.7-code', 'kimi-k2.6', 'kimi-k2.5',
    'glm-5.1', 'glm-5', 'MiniMax-M2.5',
  ] },
  zai: { provider: 'zai-coding-plan', models: ['glm-5.4', 'glm-5.3', 'glm-5.3-flash'] },
  minimax: { provider: 'minimax', models: ['MiniMax-M4', 'MiniMax-M3.1-Flash', 'DeepSeek-Flash'] },
}

/** Kept fields only — no descriptions, pricing or provider metadata. */
function pick(m) {
  const out = {}
  if (typeof m.name === 'string' && m.name) out.name = m.name
  if (m.limit && typeof m.limit === 'object') out.limit = { context: m.limit.context, output: m.limit.output }
  if (m.modalities && Array.isArray(m.modalities.input)) {
    const input = m.modalities.input.filter((x) => x === 'text' || x === 'image')
    if (input.length) out.modalities = { input }
  }
  if (m.reasoning === true) {
    out.reasoning = true
    const effort = (m.reasoning_options ?? [])
      .filter((o) => o && o.type === 'effort')
      .map((o) => ({ type: 'effort', values: o.values }))
    if (effort.length) out.reasoning_options = effort
  }
  return out
}

const response = await fetch('https://models.dev/api.json', { headers: { accept: 'application/json' } })
if (!response.ok) throw new Error(`models.dev HTTP ${response.status}`)
const doc = await response.json()

const out = {}
const missing = []
for (const [group, { provider, models }] of Object.entries(PLANS)) {
  const rows = doc[provider]?.models ?? {}
  out[provider] = { models: {} }
  for (const id of models) {
    const m = rows[id]
    if (!m) { missing.push(`${group}/${id}`); continue }
    out[provider].models[id] = pick(m)
  }
}

const header = [
  '// GENERATED FILE - do not edit. Run: node scripts/update-model-specs.mjs',
  '// Bundled models.dev snapshot (chat models of the three coding-plan providers only).',
  '// Fallback for offline installs; at runtime a fresh copy is preferred (24h disk cache).',
  'export const MODELS_DEV_SNAPSHOT: unknown = ',
].join('\n')
await writeFile(new URL('../src/core/models-dev-snapshot.ts', import.meta.url), header + JSON.stringify(out) + '\n', 'utf8')

const count = Object.values(out).reduce((n, p) => n + Object.keys(p.models).length, 0)
console.log(`snapshot written: ${count} models`)
if (missing.length) console.log(`not in models.dev: ${missing.join(', ')}`)
