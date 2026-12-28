/** Offline continuity benchmark. Run against a built tree, never a user's session store. */
import assert from 'node:assert/strict'
import { monitorEventLoopDelay, performance } from 'node:perf_hooks'
import { setImmediate as yieldTurn } from 'node:timers/promises'
import { evaluateRecordContinuity } from '../dist/antigravity/session/session-coordinator.js'
import {
  corePrefixHash, coreSkeletonPrefixHash, developerMessageDigests, DSH_TOOL_RESULT_PRUNE_MARKER,
  outputHash, prefixHash, resolveAlignedPrefixOffset, ROUTE_FINGERPRINT_VERSION, routeFingerprint,
} from '../dist/antigravity/session/session-reuse.js'

const rounds = 3
const samples = 100
const warmups = 10
const median = (values) => [...values].sort((a, b) => a - b)[Math.floor(values.length / 2)]
const fixed = (value) => Number(value.toFixed(3))
const text = (value) => ({ type: 'text', text: value })
const notice = { id: 'context', role: 'user', source: { kind: 'time-context', form: 'notice' }, content: [text('temporary')] }
const history = (n) => Array.from({ length: n }, (_, i) => ({
  id: String(i), role: i % 2 ? 'assistant' : 'user', content: [text('x'.repeat(256))],
}))

function alignment(n, mode) {
  const messages = history(n + 1)
  const sent = messages.slice(0, n)
  if (mode !== 'exact') sent.splice(n / 2, 0, notice)
  const record = { sentCount: sent.length, sentHash: prefixHash(sent) }
  if (mode === 'cold') {
    Object.assign(record, { coreSentCount: n, coreSentHash: corePrefixHash(sent), sentDeveloperDigests: developerMessageDigests(sent) })
  } else if (mode !== 'exact') {
    record.sentMessages = mode === 'cloned' ? structuredClone(sent) : sent
  }
  return {
    run: () => resolveAlignedPrefixOffset(messages, record),
    expected: { offset: n, adjusted: mode !== 'exact' },
  }
}

function modifiedHistory(cold) {
  const sent = history(500)
  sent.push({ id: 'tool', role: 'tool', toolCallId: 'call', content: [text(`HEAD${'a'.repeat(256 * 1024)}TAIL`)] })
  sent.push({ id: 'img', role: 'user', content: [{ type: 'image', attachment: { attachmentId: 'synthetic', bytes: 1024 } }] })
  const messages = structuredClone(sent)
  messages[500].content[0] = text(`HEAD${DSH_TOOL_RESULT_PRUNE_MARKER}TAIL`)
  messages[501].content[0].offloaded = true
  messages.push({ id: 'new', role: 'user', content: [text('continue')] })
  const record = { sentCount: sent.length, sentHash: prefixHash(sent), coreSentCount: sent.length,
    coreSentHash: corePrefixHash(sent), coreSkeletonHash: coreSkeletonPrefixHash(sent), sentDeveloperDigests: [] }
  if (!cold) record.sentMessages = sent
  return { run: () => resolveAlignedPrefixOffset(messages, record), expected: { offset: sent.length, adjusted: false } }
}

function continuity(kind) {
  const sent = history(kind === 'resume' ? 501 : 500)
  const options = { provider: 'antigravity-acp', model: 'test', messages: [...sent] }
  const record = { cwd: '.', sessionId: 'test', sentCount: sent.length, sentHash: prefixHash(sent),
    route: routeFingerprint(options), routeVersion: ROUTE_FINGERPRINT_VERSION }
  if (kind === 'checkpoint') {
    options.messages = [{ ...notice, source: { kind: 'spine-checkpoint', form: 'snapshot' } }]
  } else if (kind === 'resume') {
    const content = [text('delivered')]
    options.messages.push({ id: 'out', role: 'assistant', source: { provider: options.provider }, content })
    sent.splice(250, 0, notice)
    Object.assign(record, { sentCount: sent.length, sentHash: prefixHash(sent), coreSentCount: sent.length - 1,
      coreSentHash: corePrefixHash(sent), sentDeveloperDigests: developerMessageDigests(sent), outputHash: outputHash(content) })
  } else {
    options.messages.push({ id: 'other', role: 'assistant', source: { provider: 'starapi-codex' }, content: [text('reply')] })
  }
  options.messages.push({ id: 'new', role: 'user', content: [text('continue')] })
  return {
    run: () => {
      const decision = evaluateRecordContinuity(record, options, '.')
      return decision.ok ? decision : decision.kind
    },
    expected: kind === 'resume' ? { ok: true, needsConfigUpdate: false, deltaStartIndex: 501 } : 'reset-fresh',
  }
}

const cases = []
for (const n of [100, 1000, 5000]) {
  for (const mode of ['exact', 'retired']) cases.push([`${mode}-${n}`, () => alignment(n, mode)])
}
cases.push(['cloned-5000', () => alignment(5000, 'cloned')], ['cold-1000', () => alignment(1000, 'cold')],
  ['prune+offload-warm', () => modifiedHistory(false)], ['prune+offload-cold', () => modifiedHistory(true)],
  ['checkpoint', () => continuity('checkpoint')], ['switchback', () => continuity('foreign')],
  ['resume', () => continuity('resume')])

console.log(JSON.stringify({ node: process.version, platform: process.platform, arch: process.arch, rounds, warmups, samples }))
let unexpectedResets = 0
for (const [name, create] of cases) {
  const { run, expected } = create()
  const p50 = [], p95 = [], delay = []
  let heapMax = 0
  for (let round = 0; round < rounds; round++) {
    global.gc?.()
    for (let i = 0; i < warmups; i++) assert.deepEqual(run(), expected)
    const histogram = monitorEventLoopDelay({ resolution: 1 })
    histogram.enable()
    const times = []
    for (let i = 0; i < samples; i++) {
      await yieldTurn()
      const start = performance.now()
      const result = run()
      times.push(performance.now() - start)
      if (result === 'reset-fresh' && expected !== 'reset-fresh') unexpectedResets++
      assert.deepEqual(result, expected, `${name} changed continuity decision`)
      heapMax = Math.max(heapMax, process.memoryUsage().heapUsed)
    }
    await yieldTurn()
    histogram.disable()
    times.sort((a, b) => a - b)
    p50.push(times[49]); p95.push(times[94])
    delay.push(histogram.count ? histogram.percentile(95) / 1e6 : 0)
  }
  console.log(JSON.stringify({ name, p50ms: fixed(median(p50)), p95ms: fixed(median(p95)),
    roundsP95ms: p95.map(fixed), loopP95ms: fixed(median(delay)) || null, heapMaxMiB: fixed(heapMax / 2 ** 20) }))
}
console.log(JSON.stringify({ peakRssMiB: fixed(process.resourceUsage().maxRSS / 1024), unexpectedResets }))
