/**
 * Pure host-side usage folding for "a session's own token usage".
 *
 * The shipped `tokenUsage` projection folds the complete in-memory log. A
 * fork-seeded subagent log starts with an inherited prefix of its parent's
 * history, so that full-log total includes the parent's earlier usage. This
 * unit applies the same fold rules only to events at or after the session's
 * exact inherited cut, which is what an ancestor rollup needs: every session
 * contributes only what was spent on its own behalf.
 *
 * The unit is host-only (no `wire` view): it is never sent to browser clients
 * and does not alter the shipped `tokenUsage` projection.
 */

/** Unique projection key owned by this plugin. */
export const OWN_USAGE_KEY = 'subagentUsageRollupOwn'

/** Bump when fields or fold semantics of the own-usage state change. */
export const OWN_USAGE_STATE_VERSION = 1

/** Four disjoint buckets; reasoning tokens already live inside output tokens. */
export function zeroBuckets() {
  return { uncachedInputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0 }
}

/** Build the four buckets from one durable provider usage sample. */
export function bucketsFrom(usage) {
  return {
    uncachedInputTokens: usage.inputTokens,
    outputTokens: usage.outputTokens,
    cacheReadTokens: usage.cacheReadTokens ?? 0,
    cacheWriteTokens: usage.cacheWriteTokens ?? 0,
  }
}

function bucketsEqual(left, right) {
  return left.uncachedInputTokens === right.uncachedInputTokens
    && left.outputTokens === right.outputTokens
    && left.cacheReadTokens === right.cacheReadTokens
    && left.cacheWriteTokens === right.cacheWriteTokens
}

function addReplacing(totals, previous, next) {
  return {
    uncachedInputTokens: totals.uncachedInputTokens - (previous?.uncachedInputTokens ?? 0) + next.uncachedInputTokens,
    outputTokens: totals.outputTokens - (previous?.outputTokens ?? 0) + next.outputTokens,
    cacheReadTokens: totals.cacheReadTokens - (previous?.cacheReadTokens ?? 0) + next.cacheReadTokens,
    cacheWriteTokens: totals.cacheWriteTokens - (previous?.cacheWriteTokens ?? 0) + next.cacheWriteTokens,
  }
}

/**
 * Provider usage carried by one durable event, mirroring the shipped
 * `tokenUsage` projection: a settled `assistant/message` carries its usage
 * directly; an `assistant/attempt` (or a message without direct usage) falls
 * back to the last raw `usage` chunk in its compact stream.
 */
export function usageOfEvent(event) {
  if (!event || typeof event !== 'object') return undefined
  const data = event.data
  if (!data || typeof data !== 'object') return undefined
  if (event.type === 'assistant/message' && data.usage !== undefined && data.usage !== null) return data.usage
  if (event.type !== 'assistant/message' && event.type !== 'assistant/attempt') return undefined
  const stream = data.stream
  if (!Array.isArray(stream)) return undefined
  for (let index = stream.length - 1; index >= 0; index -= 1) {
    const record = stream[index]
    if (record && record.type === 'chunk' && record.chunk && record.chunk.type === 'usage') {
      return record.chunk.usage
    }
  }
  return undefined
}

/**
 * Pure transition for one committed event. Same reference for ignored events.
 * @param {{cut:number, totals:object, last:null|{turn:number,step:number,buckets:object}}} state
 * @param {object} event
 */
export function applyOwnUsage(state, event) {
  if (!state || typeof state.cut !== 'number') return state
  // Inherited fork prefix: the parent paid for these events, never the child.
  if (typeof event?.seq === 'number' && event.seq < state.cut) return state
  if (event?.type === 'llm/retry-started') {
    const turn = event.data?.turn
    const step = event.data?.step
    return state.last !== null && state.last !== undefined && state.last.turn === turn && state.last.step === step
      ? { ...state, last: null }
      : state
  }
  if (event?.type !== 'assistant/message' && event?.type !== 'assistant/attempt') return state
  const sample = usageOfEvent(event)
  if (sample === undefined || sample === null) return state
  if (typeof sample.inputTokens !== 'number' || typeof sample.outputTokens !== 'number') return state
  const { turn, step } = event.data
  const buckets = bucketsFrom(sample)
  const previous = state.last !== null && state.last !== undefined
    && state.last.turn === turn && state.last.step === step
    ? state.last.buckets
    : undefined
  if (previous !== undefined && bucketsEqual(previous, buckets)) return state
  return {
    cut: state.cut,
    totals: addReplacing(state.totals, previous, buckets),
    last: { turn, step, buckets },
  }
}

/** Initial state: the inherited prefix length becomes the own-event cut. */
export function initOwnUsage(_header, inheritedEventCount) {
  const cut = Number(inheritedEventCount)
  return { cut: Number.isFinite(cut) && cut > 0 ? Math.floor(cut) : 0, totals: zeroBuckets(), last: null }
}

/** Strict-ish runtime validator used as the projection's `stateSchema`. */
export const ownUsageStateSchema = {
  parse(value) {
    const fail = (why) => { throw new TypeError('subagentUsageRollupOwn state: ' + why) }
    if (value === null || typeof value !== 'object' || Array.isArray(value)) fail('not an object')
    const { cut, totals, last } = value
    if (!Number.isInteger(cut) || cut < 0) fail('bad cut')
    if (totals === null || typeof totals !== 'object') fail('bad totals')
    for (const key of ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
      const n = totals[key]
      if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) fail('bad totals.' + key)
    }
    if (last !== null) {
      if (last === undefined || typeof last !== 'object') fail('bad last')
      if (!Number.isFinite(last.turn) || !Number.isFinite(last.step)) fail('bad last turn/step')
      if (last.buckets === null || typeof last.buckets !== 'object') fail('bad last buckets')
      for (const key of ['uncachedInputTokens', 'outputTokens', 'cacheReadTokens', 'cacheWriteTokens']) {
        const n = last.buckets[key]
        if (typeof n !== 'number' || !Number.isFinite(n) || n < 0) fail('bad last.buckets.' + key)
      }
    }
    return value
  },
}

/** ProjectionDefinition consumable by `ctx.sessionProjections.register()`. */
export const ownUsageProjectionDefinition = {
  key: OWN_USAGE_KEY,
  stateVersion: OWN_USAGE_STATE_VERSION,
  stateSchema: ownUsageStateSchema,
  init: initOwnUsage,
  apply: applyOwnUsage,
}

/**
 * Convenience fold for tests and tools: replay a complete event list with the
 * exact inherited cut. Returns the four-bucket totals.
 * @param {readonly object[]} events
 * @param {number} inheritedEventCount
 */
export function foldOwnUsage(events, inheritedEventCount) {
  let state = initOwnUsage(undefined, inheritedEventCount)
  for (const event of events) state = applyOwnUsage(state, event)
  return state.totals
}

/** Convert projection buckets into the wire/display usage shape. */
export function toUsageView(buckets) {
  const b = buckets ?? zeroBuckets()
  const inputTokens = b.uncachedInputTokens ?? 0
  const cacheReadTokens = b.cacheReadTokens ?? 0
  const cacheWriteTokens = b.cacheWriteTokens ?? 0
  const outputTokens = b.outputTokens ?? 0
  return {
    inputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    outputTokens,
    totalTokens: inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens,
  }
}

/** Element-wise sum of wire/display usage records. */
export function addUsage(left, right) {
  return {
    inputTokens: left.inputTokens + right.inputTokens,
    cacheReadTokens: left.cacheReadTokens + right.cacheReadTokens,
    cacheWriteTokens: left.cacheWriteTokens + right.cacheWriteTokens,
    outputTokens: left.outputTokens + right.outputTokens,
    totalTokens: left.totalTokens + right.totalTokens,
  }
}

export function zeroUsage() {
  return { inputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, outputTokens: 0, totalTokens: 0 }
}
