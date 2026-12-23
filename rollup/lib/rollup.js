/**
 * Pure rollup assembly for the subagent token usage observer.
 *
 * No Cordis, filesystem, or network access lives here. The host adapter feeds
 * it two read-only functions:
 *   - readHeader(id) -> SessionHeader | undefined  (identity metadata only)
 *   - readNode(id)   -> { usage, catalog, activity } (own usage + direct catalog)
 *
 * Attribution:
 *   - The requested session is walked up its subagent header ancestry
 *     (origin === 'subagent' + parentSession) to the root main session.
 *   - From the root, parent-owned `subagentCatalog` projection rows are walked
 *     recursively in catalog order. Each session id is visited at most once.
 *   - Every session contributes ONLY its own usage (the host adapter reads the
 *     plugin's own-suffix projection, so a forked child's inherited parent
 *     history is excluded).
 *   - External catalog rows own no local session and therefore contribute no
 *     tokens; they are listed without usage rather than guessed.
 *   - An unreadable child stays visible with `error` set and counts as an
 *     incomplete branch; readable siblings still contribute.
 */

import { addUsage, toUsageView, zeroUsage } from './usage-fold.js'

/** Error type carrying a stable machine-readable code. */
export class RollupError extends Error {
  constructor(code, message) {
    super(message)
    this.name = 'RollupError'
    this.code = code
  }
}

function codeOf(error) {
  if (error && typeof error === 'object' && typeof error.code === 'string') return error.code
  return 'ROLLUP_READ_FAILED'
}

function cleanMeta(entry) {
  const meta = {}
  if (entry && typeof entry.name === 'string' && entry.name.length > 0) meta.name = entry.name.slice(0, 120)
  if (entry && typeof entry.label === 'string' && entry.label.length > 0) meta.label = entry.label.slice(0, 300)
  if (entry && typeof entry.mode === 'string') meta.mode = entry.mode
  return meta
}

/**
 * Resolve the root main session of the requested session's subagent lineage.
 * Only headers are read while walking; unrelated sessions are never observed.
 */
export async function resolveRootId(requestedId, readHeader) {
  let current = requestedId
  let header = await readHeader(current)
  if (!header) throw new RollupError('SESSION_NOT_FOUND', 'session not found: ' + requestedId)
  let truncated = false
  const seen = new Set([current])
  while (header && header.origin === 'subagent' && header.parentSession !== undefined && header.parentSession !== null) {
    const parentId = String(header.parentSession)
    if (seen.has(parentId)) {
      truncated = true
      break
    }
    seen.add(parentId)
    let parentHeader
    try {
      parentHeader = await readHeader(parentId)
    } catch {
      parentHeader = undefined
    }
    if (!parentHeader) {
      truncated = true
      break
    }
    current = parentId
    header = parentHeader
  }
  return { rootId: current, rootTruncated: truncated }
}

/**
 * Compute the complete rollup for one requested session.
 * @param {object} options
 * @param {string} options.requestedId
 * @param {(id: string) => Promise<object | undefined>} options.readHeader
 * @param {(id: string) => Promise<{usage: unknown, catalog?: unknown, activity?: string}>} options.readNode
 * @param {() => number} [options.now]
 */
export async function computeRollup(options) {
  const { requestedId, readHeader, readNode, now = () => Date.now() } = options
  if (typeof requestedId !== 'string' || requestedId.length === 0) {
    throw new RollupError('INVALID_SESSION_ID', 'sessionId is required')
  }
  const { rootId, rootTruncated } = await resolveRootId(requestedId, readHeader)

  /** @type {any[]} */
  const nodes = []
  /** @type {any[]} */
  const diagnostics = []
  const visited = new Set([rootId])

  const recordFailure = (id, parentId, depth, meta, error) => {
    const code = codeOf(error)
    diagnostics.push({ id, parentId, depth, reason: 'unreadable-session', code })
    nodes.push({
      id, parentId, depth,
      role: depth === 0 ? 'main' : 'subagent',
      ...meta,
      usage: null,
      hasChildren: false,
      activity: 'unknown',
      error: code,
    })
  }

  const load = async (id, parentId, depth, meta) => {
    let snap
    try {
      snap = await readNode(id)
      if (!snap) throw new RollupError('SESSION_NOT_FOUND', 'session not found: ' + id)
    } catch (error) {
      recordFailure(id, parentId, depth, meta, error)
      return
    }
    let usage
    try {
      usage = toUsageView(snap.usage)
    } catch (error) {
      recordFailure(id, parentId, depth, meta, error)
      return
    }
    const catalog = Array.isArray(snap.catalog) ? snap.catalog : []
    const row = {
      id, parentId, depth,
      role: depth === 0 ? 'main' : 'subagent',
      ...meta,
      usage,
      hasChildren: catalog.some(entry => entry && typeof entry.id === 'string' && entry.id.length > 0),
      activity: typeof snap.activity === 'string' ? snap.activity : 'inactive',
    }
    nodes.push(row)
    for (const entry of catalog) {
      if (!entry || typeof entry !== 'object') continue
      if (typeof entry.id !== 'string' || entry.id.length === 0) continue
      const childMeta = cleanMeta(entry)
      if (visited.has(entry.id)) {
        diagnostics.push({ id: entry.id, parentId: id, depth: depth + 1, reason: 'duplicate-edge' })
        continue
      }
      visited.add(entry.id)
      if (entry.mode === 'external') {
        // No local child Session exists for an external execution; never invent usage for it.
        nodes.push({
          id: entry.id, parentId: id, depth: depth + 1, role: 'subagent',
          ...childMeta,
          usage: null, hasChildren: false, activity: 'external', external: true,
        })
        continue
      }
      await load(entry.id, id, depth + 1, childMeta)
    }
  }

  await load(rootId, null, 0, {})

  const mainUsage = nodes.find(node => node.role === 'main' && node.usage)?.usage ?? zeroUsage()
  let subagentUsage = zeroUsage()
  let subagentCount = 0
  let externalCount = 0
  let unreadableCount = 0
  for (const node of nodes) {
    if (node.role === 'subagent') {
      if (node.external === true) externalCount += 1
      else if (node.usage) {
        subagentUsage = addUsage(subagentUsage, node.usage)
        subagentCount += 1
      }
    }
    if (typeof node.error === 'string') unreadableCount += 1
  }
  const allUsage = addUsage(mainUsage, subagentUsage)
  const incomplete = unreadableCount > 0
  return {
    ok: true,
    schemaVersion: 1,
    generatedAt: now(),
    rootId,
    currentId: requestedId,
    rootTruncated,
    incomplete,
    nodes,
    totals: { main: mainUsage, subagents: subagentUsage, all: allUsage },
    counts: {
      main: nodes.some(node => node.role === 'main' && !node.error) ? 1 : 0,
      subagents: subagentCount,
      external: externalCount,
      unreadable: unreadableCount,
    },
    diagnostics,
  }
}
