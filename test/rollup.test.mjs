import test from 'node:test'
import assert from 'node:assert/strict'

import { computeRollup, resolveRootId, RollupError } from '../rollup/lib/rollup.js'
import { toUsageView } from '../rollup/lib/usage-fold.js'

const U = (input, cacheRead, cacheWrite, output) => toUsageView({
  uncachedInputTokens: input, cacheReadTokens: cacheRead, cacheWriteTokens: cacheWrite, outputTokens: output,
})
const header = (id, extra = {}) => ({ id, version: 4, createdAt: 1, isSeeded: false, ...extra })
const subHeader = (id, parentSession) => header(id, { origin: 'subagent', parentSession })

/** Fixtures store display-shaped usage; the adapter contract is projection buckets. */
const bucketsOf = (usage) => usage === null || usage === undefined ? usage : ({
  uncachedInputTokens: usage.inputTokens,
  cacheReadTokens: usage.cacheReadTokens,
  cacheWriteTokens: usage.cacheWriteTokens,
  outputTokens: usage.outputTokens,
})

/** Build readHeader/readNode callbacks over a plain in-memory tree fixture. */
function fixture(store) {
  return {
    readHeader: async (id) => {
      const entry = store.get(id)
      if (!entry || entry.headerMissing) return undefined
      return entry.header
    },
    readNode: async (id) => {
      const entry = store.get(id)
      if (!entry) throw Object.assign(new Error('not found: ' + id), { code: 'SESSION_QUERY_SESSION_NOT_FOUND' })
      if (entry.fail) throw entry.fail
      return { usage: bucketsOf(entry.usage), catalog: entry.catalog || [], activity: entry.activity || 'inactive' }
    },
  }
}

function sampleTree() {
  const store = new Map()
  store.set('root', {
    header: header('root'), usage: U(100, 20, 5, 30), activity: 'running',
    catalog: [
      { id: 'a', mode: 'continuable', label: 'delegate A', name: 'agent-a', createdAt: 1 },
      { id: 'c', mode: 'one-shot', label: 'delegate C', createdAt: 2 },
    ],
  })
  store.set('a', {
    header: subHeader('a', 'root'), usage: U(50, 10, 0, 5), activity: 'inactive',
    catalog: [{ id: 'b', mode: 'continuable', label: 'nested work', name: 'agent-b', createdAt: 3 }],
  })
  store.set('b', { header: subHeader('b', 'a'), usage: U(25, 5, 2, 3), catalog: [] })
  store.set('c', { header: subHeader('c', 'root'), usage: U(10, 1, 0, 1), catalog: [] })
  return store
}

test('nested tree: main + each subagent + subtotal + grand total, recursion and no double counting', async () => {
  const store = sampleTree()
  const { readHeader, readNode } = fixture(store)
  const result = await computeRollup({ requestedId: 'root', readHeader, readNode, now: () => 12345 })

  assert.equal(result.ok, true)
  assert.equal(result.generatedAt, 12345)
  assert.equal(result.rootId, 'root')
  assert.equal(result.currentId, 'root')
  assert.equal(result.rootTruncated, false)
  assert.equal(result.incomplete, false)
  assert.deepEqual(result.nodes.map(n => n.id), ['root', 'a', 'b', 'c'])
  assert.deepEqual(result.nodes.map(n => n.depth), [0, 1, 2, 1])
  assert.deepEqual(result.nodes.map(n => n.parentId), [null, 'root', 'a', 'root'])
  assert.deepEqual(result.nodes.map(n => n.role), ['main', 'subagent', 'subagent', 'subagent'])
  assert.equal(result.nodes[1].name, 'agent-a')
  assert.equal(result.nodes[1].label, 'delegate A')
  assert.equal(result.nodes[1].mode, 'continuable')
  assert.equal(result.nodes[2].parentId, 'a')
  assert.equal(result.nodes[3].label, 'delegate C')

  assert.deepEqual(result.totals.main, U(100, 20, 5, 30))
  assert.equal(result.totals.main.totalTokens, 155)
  assert.deepEqual(result.totals.subagents, U(85, 16, 2, 9))
  assert.equal(result.totals.subagents.totalTokens, 65 + 35 + 12)
  assert.deepEqual(result.totals.all, U(185, 36, 7, 39))
  assert.equal(result.totals.all.totalTokens, 155 + 112)
  assert.equal(result.totals.all.totalTokens, result.nodes.reduce((sum, n) => sum + n.usage.totalTokens, 0))
  assert.deepEqual(result.counts, { main: 1, subagents: 3, external: 0, unreadable: 0 })
  assert.deepEqual(result.diagnostics, [])
})

test('requesting a descendant attributes the rollup to the root main session', async () => {
  const { readHeader, readNode } = fixture(sampleTree())
  for (const [requestedId, depth] of [['a', 1], ['b', 2]]) {
    const result = await computeRollup({ requestedId, readHeader, readNode })
    assert.equal(result.rootId, 'root')
    assert.equal(result.currentId, requestedId)
    assert.deepEqual(result.nodes.map(n => n.id), ['root', 'a', 'b', 'c'])
    const current = result.nodes.find(n => n.id === requestedId)
    assert.equal(current.role, 'subagent')
    assert.equal(current.depth, depth)
    assert.equal(result.totals.all.totalTokens, 267)
    assert.equal(result.counts.main, 1)
    assert.equal(result.counts.subagents, 3)
  }
})

test('a session without subagents only counts the main session itself', async () => {
  const store = new Map([['only', { header: header('only'), usage: U(12, 3, 0, 4), catalog: [] }]])
  const { readHeader, readNode } = fixture(store)
  const result = await computeRollup({ requestedId: 'only', readHeader, readNode })
  assert.equal(result.nodes.length, 1)
  assert.equal(result.nodes[0].role, 'main')
  assert.deepEqual(result.totals.subagents, U(0, 0, 0, 0))
  assert.deepEqual(result.totals.all, result.totals.main)
  assert.equal(result.totals.all.totalTokens, 19)
  assert.deepEqual(result.counts, { main: 1, subagents: 0, external: 0, unreadable: 0 })
})

test('a duplicated catalog edge is reported but the session is counted only once', async () => {
  const store = new Map()
  store.set('root', {
    header: header('root'), usage: U(10, 0, 0, 0), catalog: [
      { id: 'a', mode: 'continuable', label: 'A', createdAt: 1 },
      { id: 'a', mode: 'continuable', label: 'A again', createdAt: 2 },
      { id: 'c', mode: 'continuable', label: 'C', createdAt: 3 },
    ],
  })
  store.set('a', { header: subHeader('a', 'root'), usage: U(20, 0, 0, 0), catalog: [{ id: 'b', mode: 'one-shot', label: 'B' }] })
  store.set('b', { header: subHeader('b', 'a'), usage: U(5, 0, 0, 0), catalog: [] })
  store.set('c', { header: subHeader('c', 'root'), usage: U(7, 0, 0, 0), catalog: [{ id: 'b', mode: 'one-shot', label: 'B via C' }] })
  const { readHeader, readNode } = fixture(store)
  const result = await computeRollup({ requestedId: 'root', readHeader, readNode })
  assert.deepEqual(result.nodes.map(n => n.id), ['root', 'a', 'b', 'c'])
  assert.equal(result.totals.subagents.totalTokens, 20 + 5 + 7)
  assert.equal(result.totals.all.totalTokens, 10 + 20 + 5 + 7)
  assert.equal(result.totals.all.totalTokens, 42)
  assert.equal(result.counts.subagents, 3)
  assert.equal(result.diagnostics.filter(d => d.reason === 'duplicate-edge').length, 2)
  assert.equal(result.incomplete, false)
})

test('a catalog edge pointing back to an already visited session never double counts or loops', async () => {
  const store = new Map()
  store.set('root', {
    header: header('root'), usage: U(10, 0, 0, 0), catalog: [
      { id: 'root', mode: 'continuable', label: 'self' },
      { id: 'a', mode: 'continuable', label: 'A' },
    ],
  })
  store.set('a', { header: subHeader('a', 'root'), usage: U(5, 0, 0, 0), catalog: [{ id: 'root', mode: 'continuable', label: 'back to root' }] })
  const { readHeader, readNode } = fixture(store)
  const result = await computeRollup({ requestedId: 'root', readHeader, readNode })
  assert.deepEqual(result.nodes.map(n => n.id), ['root', 'a'])
  assert.equal(result.totals.all.totalTokens, 15)
  assert.equal(result.diagnostics.filter(d => d.reason === 'duplicate-edge').length, 2)
})

test('external subagents are listed without invented usage and excluded from totals', async () => {
  const store = new Map()
  store.set('root', {
    header: header('root'), usage: U(10, 2, 0, 3), catalog: [
      { id: 'ext-1', mode: 'external', label: 'remote worker', name: 'remote' },
      { id: 'a', mode: 'continuable', label: 'A' },
    ],
  })
  store.set('a', { header: subHeader('a', 'root'), usage: U(4, 0, 0, 1), catalog: [] })
  const { readHeader, readNode } = fixture(store)
  const result = await computeRollup({ requestedId: 'root', readHeader, readNode })
  assert.deepEqual(result.nodes.map(n => n.id), ['root', 'ext-1', 'a'])
  const ext = result.nodes.find(n => n.id === 'ext-1')
  assert.equal(ext.external, true)
  assert.equal(ext.usage, null)
  assert.equal(ext.mode, 'external')
  assert.equal(ext.activity, 'external')
  assert.equal(ext.name, 'remote')
  assert.equal(result.totals.subagents.totalTokens, 5)
  assert.equal(result.totals.all.totalTokens, 15 + 5)
  assert.equal(result.counts.subagents, 1)
  assert.equal(result.counts.external, 1)
  assert.equal(result.incomplete, false)
})

test('an unreadable child stays visible, is excluded from sums, and marks the rollup incomplete', async () => {
  const store = new Map()
  store.set('root', {
    header: header('root'), usage: U(10, 0, 0, 0), catalog: [
      { id: 'bad', mode: 'continuable', label: 'broken branch' },
      { id: 'good', mode: 'one-shot', label: 'good branch' },
    ],
  })
  store.set('bad', { header: subHeader('bad', 'root'), fail: Object.assign(new Error('corrupt'), { code: 'SESSION_QUERY_CORRUPT_SESSION' }) })
  store.set('good', { header: subHeader('good', 'root'), usage: U(4, 1, 0, 2), catalog: [] })
  const { readHeader, readNode } = fixture(store)
  const result = await computeRollup({ requestedId: 'root', readHeader, readNode })
  assert.deepEqual(result.nodes.map(n => n.id), ['root', 'bad', 'good'])
  const bad = result.nodes.find(n => n.id === 'bad')
  assert.equal(bad.error, 'SESSION_QUERY_CORRUPT_SESSION')
  assert.equal(bad.usage, null)
  assert.equal(bad.label, 'broken branch')
  assert.equal(result.incomplete, true)
  assert.deepEqual(result.counts, { main: 1, subagents: 1, external: 0, unreadable: 1 })
  assert.equal(result.totals.main.totalTokens, 10)
  assert.equal(result.totals.subagents.totalTokens, 7)
  assert.equal(result.totals.all.totalTokens, 17)
  assert.deepEqual(result.diagnostics, [{ id: 'bad', parentId: 'root', depth: 1, reason: 'unreadable-session', code: 'SESSION_QUERY_CORRUPT_SESSION' }])
})

test('a missing root fails with a typed SESSION_NOT_FOUND error', async () => {
  const store = new Map()
  const { readHeader, readNode } = fixture(store)
  await assert.rejects(() => computeRollup({ requestedId: 'ghost', readHeader, readNode }), (error) => {
    assert.ok(error instanceof RollupError)
    assert.equal(error.code, 'SESSION_NOT_FOUND')
    return true
  })
  await assert.rejects(() => computeRollup({ requestedId: '', readHeader, readNode }), /sessionId is required/)
})

test('an unreadable parent stops root resolution and flags rootTruncated', async () => {
  const store = new Map()
  store.set('orphan', { header: subHeader('orphan', 'missing-parent'), usage: U(3, 0, 0, 1), catalog: [] })
  const { readHeader, readNode } = fixture(store)
  const resolved = await resolveRootId('orphan', readHeader)
  assert.deepEqual(resolved, { rootId: 'orphan', rootTruncated: true })
  const result = await computeRollup({ requestedId: 'orphan', readHeader, readNode })
  assert.equal(result.rootId, 'orphan')
  assert.equal(result.rootTruncated, true)
  // The reachable session is treated as the display root of this partial tree.
  assert.equal(result.nodes[0].role, 'main')
  assert.equal(result.totals.all.totalTokens, 4)
})

test('a cyclic subagent header chain terminates and is flagged as truncated', async () => {
  const store = new Map()
  store.set('x', { header: subHeader('x', 'y'), usage: U(1, 0, 0, 0), catalog: [] })
  store.set('y', { header: subHeader('y', 'x'), usage: U(1, 0, 0, 0), catalog: [] })
  const { readHeader, readNode } = fixture(store)
  const resolved = await resolveRootId('x', readHeader)
  assert.equal(resolved.rootTruncated, true)
  const result = await computeRollup({ requestedId: 'x', readHeader, readNode })
  assert.equal(result.rootTruncated, true)
  assert.ok(result.nodes.length >= 1)
})

test('non-subagent ancestry is not walked: side/rewind/origin-less parents stay independent', async () => {
  const store = new Map()
  store.set('main', { header: header('main'), usage: U(50, 0, 0, 0), catalog: [] })
  store.set('side', { header: header('side', { origin: 'side', parentSession: 'main' }), usage: U(5, 0, 0, 0), catalog: [] })
  store.set('rewind', { header: header('rewind', { origin: 'rewind', parentSession: 'main' }), usage: U(5, 0, 0, 0), catalog: [] })
  store.set('legacyFork', { header: header('legacyFork', { parentSession: 'main' }), usage: U(5, 0, 0, 0), catalog: [] })
  const { readHeader, readNode } = fixture(store)
  for (const id of ['side', 'rewind', 'legacyFork']) {
    const result = await computeRollup({ requestedId: id, readHeader, readNode })
    assert.equal(result.rootId, id)
    assert.equal(result.totals.all.totalTokens, 5)
  }
})

test('a fork-like child contributes only its own-suffix usage supplied by the adapter', async () => {
  // readNode already returns the host adapter's own-suffix projection totals;
  // the rollup must add that value, not the child's full-log totals.
  const store = new Map()
  store.set('root', {
    header: header('root'), usage: U(100, 0, 0, 10), catalog: [{ id: 'forked', mode: 'continuable', label: 'forked child' }],
  })
  store.set('forked', { header: subHeader('forked', 'root'), usage: U(30, 0, 0, 3), catalog: [] })
  const { readHeader, readNode } = fixture(store)
  const result = await computeRollup({ requestedId: 'root', readHeader, readNode })
  assert.equal(result.totals.main.totalTokens, 110)
  assert.equal(result.totals.subagents.totalTokens, 33)
  assert.equal(result.totals.all.totalTokens, 143)
})

test('child catalog order is preserved depth-first (stable pre-order)', async () => {
  const store = new Map()
  store.set('root', {
    header: header('root'), usage: U(0, 0, 0, 0), catalog: [
      { id: 'a', mode: 'continuable', label: 'A' },
      { id: 'b', mode: 'continuable', label: 'B' },
      { id: 'c', mode: 'continuable', label: 'C' },
    ],
  })
  store.set('a', { header: subHeader('a', 'root'), usage: U(1, 0, 0, 0), catalog: [{ id: 'a1', mode: 'continuable', label: 'A1' }] })
  store.set('a1', { header: subHeader('a1', 'a'), usage: U(1, 0, 0, 0), catalog: [{ id: 'a2', mode: 'continuable', label: 'A2' }] })
  store.set('a2', { header: subHeader('a2', 'a1'), usage: U(1, 0, 0, 0), catalog: [] })
  store.set('b', { header: subHeader('b', 'root'), usage: U(1, 0, 0, 0), catalog: [] })
  store.set('c', { header: subHeader('c', 'root'), usage: U(1, 0, 0, 0), catalog: [] })
  const { readHeader, readNode } = fixture(store)
  const result = await computeRollup({ requestedId: 'root', readHeader, readNode })
  assert.deepEqual(result.nodes.map(n => [n.id, n.depth]), [['root', 0], ['a', 1], ['a1', 2], ['a2', 3], ['b', 1], ['c', 1]])
  assert.equal(result.totals.subagents.totalTokens, 5)
})
