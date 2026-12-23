import test from 'node:test'
import assert from 'node:assert/strict'

import {
  OWN_USAGE_KEY,
  OWN_USAGE_STATE_VERSION,
  applyOwnUsage,
  bucketsFrom,
  foldOwnUsage,
  initOwnUsage,
  ownUsageProjectionDefinition,
  ownUsageStateSchema,
  toUsageView,
  usageOfEvent,
  zeroBuckets,
} from '../rollup/lib/usage-fold.js'

const message = (seq, turn, step, usage) => ({ seq, type: 'assistant/message', data: { turn, step, usage } })
const attempt = (seq, turn, step, usage) => ({
  seq, type: 'assistant/attempt',
  data: { turn, step, stream: [{ type: 'chunk', chunk: { type: 'usage', usage } }] },
})
const retryStarted = (seq, turn, step) => ({ seq, type: 'llm/retry-started', data: { turn, step } })
const usage = (inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens) => ({
  inputTokens, cacheReadTokens, cacheWriteTokens, outputTokens,
})

test('projection definition is host-only with a unique key and version', () => {
  assert.equal(OWN_USAGE_KEY, 'subagentUsageRollupOwn')
  assert.equal(OWN_USAGE_STATE_VERSION, 1)
  assert.equal(ownUsageProjectionDefinition.key, OWN_USAGE_KEY)
  assert.equal(ownUsageProjectionDefinition.stateVersion, 1)
  assert.equal(ownUsageProjectionDefinition.wire, undefined)
  assert.equal(ownUsageProjectionDefinition.init, initOwnUsage)
  assert.equal(ownUsageProjectionDefinition.apply, applyOwnUsage)
  assert.equal(ownUsageProjectionDefinition.stateSchema, ownUsageStateSchema)
})

test('empty history starts at zero', () => {
  assert.deepEqual(foldOwnUsage([], 0), zeroBuckets())
  assert.deepEqual(toUsageView(zeroBuckets()), { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalTokens: 0 })
})

test('one settled assistant message keeps all four disjoint buckets', () => {
  const totals = foldOwnUsage([message(0, 1, 1, usage(100, 40, 10, 20))], 0)
  assert.deepEqual(totals, { uncachedInputTokens: 100, cacheReadTokens: 40, cacheWriteTokens: 10, outputTokens: 20 })
  assert.deepEqual(toUsageView(totals), { inputTokens: 100, cacheReadTokens: 40, cacheWriteTokens: 10, outputTokens: 20, totalTokens: 170 })
})

test('missing optional cache fields default to zero', () => {
  assert.deepEqual(bucketsFrom({ inputTokens: 7, outputTokens: 3 }), { uncachedInputTokens: 7, outputTokens: 3, cacheReadTokens: 0, cacheWriteTokens: 0 })
  const totals = foldOwnUsage([message(0, 1, 1, { inputTokens: 7, outputTokens: 3 })], 0)
  assert.deepEqual(toUsageView(totals), { inputTokens: 7, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 3, totalTokens: 10 })
})

test('distinct steps add; same turn/step replaces instead of double counting', () => {
  let state = initOwnUsage(undefined, 0)
  const a = message(0, 1, 1, usage(100, 10, 0, 10))
  state = applyOwnUsage(state, a)
  assert.deepEqual(toUsageView(state.totals), { inputTokens: 100, cacheReadTokens: 10, cacheWriteTokens: 0, outputTokens: 10, totalTokens: 120 })
  // Identical duplicate sample for the same turn/step returns the same reference.
  const before = state
  state = applyOwnUsage(state, message(1, 1, 1, usage(100, 10, 0, 10)))
  assert.equal(state, before)
  // Changed sample for the same turn/step replaces the previous buckets (not adds).
  state = applyOwnUsage(state, message(2, 1, 1, usage(120, 12, 0, 12)))
  assert.deepEqual(toUsageView(state.totals), { inputTokens: 120, cacheReadTokens: 12, cacheWriteTokens: 0, outputTokens: 12, totalTokens: 144 })
  // Next step adds.
  state = applyOwnUsage(state, message(3, 1, 2, usage(30, 3, 0, 3)))
  assert.deepEqual(toUsageView(state.totals), { inputTokens: 150, cacheReadTokens: 15, cacheWriteTokens: 0, outputTokens: 15, totalTokens: 180 })
  // Next turn adds.
  state = applyOwnUsage(state, message(4, 2, 1, usage(50, 5, 2, 6)))
  assert.deepEqual(toUsageView(state.totals), { inputTokens: 200, cacheReadTokens: 20, cacheWriteTokens: 2, outputTokens: 21, totalTokens: 243 })
})

test('attempt stream fallback and retry-started additive semantics mirror host tokenUsage', () => {
  // assistant/attempt falls back to the LAST usage chunk in the compact stream.
  const event = {
    seq: 0, type: 'assistant/attempt',
    data: {
      turn: 1, step: 1,
      stream: [
        { type: 'chunk', chunk: { type: 'usage', usage: usage(10, 0, 0, 1) } },
        { type: 'chunk', chunk: { type: 'text-delta', text: 'x' } },
        { type: 'chunk', chunk: { type: 'usage', usage: usage(50, 5, 0, 5) } },
      ],
    },
  }
  assert.deepEqual(usageOfEvent(event), usage(50, 5, 0, 5))
  let state = initOwnUsage(undefined, 0)
  state = applyOwnUsage(state, event)
  assert.deepEqual(toUsageView(state.totals), { inputTokens: 50, cacheReadTokens: 5, cacheWriteTokens: 0, outputTokens: 5, totalTokens: 60 })
  // A retry closes the replacement slot, so the next attempt ADDS to the total.
  state = applyOwnUsage(state, retryStarted(1, 1, 1))
  assert.equal(state.last, null)
  assert.deepEqual(toUsageView(state.totals), { inputTokens: 50, cacheReadTokens: 5, cacheWriteTokens: 0, outputTokens: 5, totalTokens: 60 })
  state = applyOwnUsage(state, attempt(2, 1, 1, usage(60, 6, 0, 6)))
  assert.deepEqual(toUsageView(state.totals), { inputTokens: 110, cacheReadTokens: 11, cacheWriteTokens: 0, outputTokens: 11, totalTokens: 132 })
  state = applyOwnUsage(state, retryStarted(3, 1, 1))
  state = applyOwnUsage(state, message(4, 1, 1, usage(70, 7, 0, 7)))
  assert.deepEqual(toUsageView(state.totals), { inputTokens: 180, cacheReadTokens: 18, cacheWriteTokens: 0, outputTokens: 18, totalTokens: 216 })
  // Unrelated events are ignored by reference.
  const stable = state
  assert.equal(applyOwnUsage(state, { seq: 5, type: 'turn/end', data: {} }), stable)
  assert.equal(applyOwnUsage(state, { seq: 6, type: 'assistant/message', data: { turn: 2, step: 1 } }), stable)
})

test('retry-started for another turn/step does not clear the replacement slot', () => {
  let state = initOwnUsage(undefined, 0)
  state = applyOwnUsage(state, message(0, 1, 1, usage(10, 0, 0, 1)))
  assert.equal(applyOwnUsage(state, retryStarted(1, 2, 1)), state)
  // Same turn/step settlement still replaces (not adds) after an unrelated retry.
  state = applyOwnUsage(state, message(2, 1, 1, usage(20, 0, 0, 2)))
  assert.deepEqual(toUsageView(state.totals), { inputTokens: 20, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 2, totalTokens: 22 })
})

test('fork-inherited prefix is excluded: only events at/after the inherited cut count', () => {
  const events = [
    message(0, 1, 1, usage(100, 10, 0, 10)),   // parent history, inherited
    message(1, 1, 2, usage(200, 20, 0, 20)),   // parent history, inherited
    retryStarted(2, 2, 1),                       // inherited retry marker
    attempt(3, 2, 1, usage(300, 30, 0, 30)),   // last inherited event
    message(4, 1, 1, usage(30, 3, 0, 3)),      // child's own turn (seq === cut is owned)
    retryStarted(5, 1, 1),                       // own retry closes child slot
    message(6, 1, 1, usage(40, 4, 0, 4)),      // child's own retry adds
    message(7, 1, 2, usage(50, 5, 0, 5)),      // child's own step adds
  ]
  const totals = foldOwnUsage(events, 4)
  assert.deepEqual(toUsageView(totals), { inputTokens: 120, cacheReadTokens: 12, cacheWriteTokens: 0, outputTokens: 12, totalTokens: 144 })
  // Full-log semantics would have been far larger: the prefix is genuinely excluded.
  const full = toUsageView(foldOwnUsage(events, 0))
  assert.equal(full.totalTokens, 144 + 720)
  // Cut beyond the log means nothing is owned.
  assert.deepEqual(foldOwnUsage(events, 8), zeroBuckets())
})

test('usage samples without valid numbers are ignored safely', () => {
  assert.equal(usageOfEvent(null), undefined)
  assert.equal(usageOfEvent({ type: 'user/message', seq: 0, data: { usage: usage(1, 0, 0, 1) } }), undefined)
  assert.equal(usageOfEvent({ type: 'assistant/attempt', seq: 0, data: { turn: 1, step: 1, stream: [] } }), undefined)
  let state = initOwnUsage(undefined, 0)
  const stable = state
  assert.equal(applyOwnUsage(state, { seq: 0, type: 'assistant/message', data: { turn: 1, step: 1, usage: null } }), stable)
  assert.equal(applyOwnUsage(state, { seq: 1, type: 'assistant/message', data: { turn: 1, step: 1, usage: { inputTokens: 'x', outputTokens: 1 } } }), stable)
})

test('state schema accepts valid plain JSON state and rejects malformed state', () => {
  const good = initOwnUsage(undefined, 5)
  assert.equal(ownUsageStateSchema.parse(good), good)
  assert.equal(ownUsageStateSchema.parse({ ...good, last: { turn: 1, step: 2, buckets: zeroBuckets() } }).cut, 5)
  assert.throws(() => ownUsageStateSchema.parse(null), /not an object/)
  assert.throws(() => ownUsageStateSchema.parse({ ...good, cut: -1 }), /bad cut/)
  assert.throws(() => ownUsageStateSchema.parse({ ...good, cut: 1.5 }), /bad cut/)
  assert.throws(() => ownUsageStateSchema.parse({ ...good, totals: { ...good.totals, outputTokens: -1 } }), /bad totals.outputTokens/)
  assert.throws(() => ownUsageStateSchema.parse({ ...good, totals: { ...good.totals, cacheReadTokens: Number.NaN } }), /bad totals.cacheReadTokens/)
  assert.throws(() => ownUsageStateSchema.parse({ ...good, totals: undefined }), /bad totals/)
  assert.throws(() => ownUsageStateSchema.parse({ ...good, last: { turn: 1, step: 2 } }), /bad last buckets/)
  assert.throws(() => ownUsageStateSchema.parse({ ...good, last: { turn: 1, step: 2, buckets: { ...zeroBuckets(), outputTokens: -2 } } }), /bad last\.buckets\.outputTokens/)
})
