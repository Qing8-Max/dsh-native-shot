/**
 * Host half of "Subagent token usage rollup".
 *
 * Pure observer:
 *   - registers one host-only session projection that folds a session's OWN
 *     provider usage (events at/after its inherited fork cut) with the same
 *     replacement/retry rules as the shipped `tokenUsage` projection;
 *   - serves one authenticated, read-only JSON route that walks the requested
 *     session's subagent lineage and returns usage metadata only.
 *
 * It never calls a model, appends session events, edits presets, or reads
 * transcript text. Child sessions are reached only through the requested
 * session's subagent header ancestry and its parent-owned `subagentCatalog`
 * projections.
 */

import {
  ownUsageProjectionDefinition,
  OWN_USAGE_KEY,
} from './lib/usage-fold.js'
import { computeRollup, RollupError } from './lib/rollup.js'

export { computeRollup, RollupError } from './lib/rollup.js'
export { ownUsageProjectionDefinition, foldOwnUsage, OWN_USAGE_KEY } from './lib/usage-fold.js'

/** Exact HTTP route consumed by the browser half. */
export const ROUTE_PATH = '/dsh-subagent-usage-rollup/rollup'

const MAX_CACHE_ENTRIES = 256
const MAX_SESSION_ID_LENGTH = 200

function jsonResponse(status, payload) {
  return new Response(JSON.stringify(payload), {
    status,
    headers: {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store',
    },
  })
}

function errorCode(error) {
  if (error && typeof error === 'object' && typeof error.code === 'string') return error.code
  if (error && typeof error === 'object' && typeof error.name === 'string' && error.name === 'RollupError') return 'ROLLUP_ERROR'
  return 'ROLLUP_FAILED'
}

function httpStatusFor(code) {
  if (code === 'SESSION_NOT_FOUND' || code === 'SESSION_QUERY_SESSION_NOT_FOUND') return 404
  if (code === 'ROLLUP_ABORTED' || code === 'SESSION_QUERY_ABORTED') return 499
  if (code === 'SESSION_QUERY_INVALID_FILTER' || code === 'INVALID_SESSION_ID') return 400
  return 500
}

function isValidSessionId(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_SESSION_ID_LENGTH && !/[\u0000-\u001f\u007f]/.test(value)
}

function disposeLease(lease) {
  try {
    if (lease && typeof lease[Symbol.dispose] === 'function') lease[Symbol.dispose]()
  } catch {
    // A lease release failure must not break a read-only rollup response.
  }
}

function readStateEntry(data) {
  const entry = data.getState(OWN_USAGE_KEY)
  if (!entry) {
    throw new RollupError('OWN_USAGE_UNAVAILABLE', 'own-usage projection is not registered for this session')
  }
  if (entry.error) throw entry.error
  const value = entry.value
  if (!value || typeof value !== 'object' || !value.totals) {
    throw new RollupError('OWN_USAGE_INVALID', 'own-usage projection state is missing')
  }
  return value.totals
}

function readLiveNode(c, session) {
  const projections = c.get('sessionProjections')
  if (!projections) throw new RollupError('PROJECTIONS_UNAVAILABLE', 'sessionProjections is not available')
  const snapshot = projections.getProjections(session, ['subagentCatalog'])
  if (snapshot && 'error' in snapshot && snapshot.error) throw snapshot.error
  const totals = readStateEntry(session.readonlyView())
  const catalog = snapshot?.values?.subagentCatalog
  return {
    usage: totals,
    catalog: Array.isArray(catalog) ? catalog : [],
    activity: 'running',
  }
}

async function observeColdNode(c, sessionId, signal) {
  const query = c.get('sessionQuery')
  if (!query) throw new RollupError('SESSION_QUERY_UNAVAILABLE', 'sessionQuery is not available')
  const lease = await query.observeSession(sessionId, {
    projectionMode: 'none',
    ...(signal === undefined ? {} : { signal }),
  })
  try {
    const projections = c.get('sessionProjections')
    if (!projections) throw new RollupError('PROJECTIONS_UNAVAILABLE', 'sessionProjections is not available')
    const snapshot = projections.getProjections(lease.data, ['subagentCatalog'])
    if (snapshot && 'error' in snapshot && snapshot.error) throw snapshot.error
    const totals = readStateEntry(lease.data)
    const catalog = snapshot?.values?.subagentCatalog
    return {
      usage: totals,
      catalog: Array.isArray(catalog) ? catalog : [],
      activity: c.get('sessions')?.get(sessionId) === undefined ? 'inactive' : 'running',
    }
  } finally {
    disposeLease(lease)
  }
}

/**
 * Build the read-only host adapter. Exported for isolated tests; production
 * uses it from `apply`.
 */
export function createRollupHost(c) {
  // Cold-session snapshot cache keyed by id and validated against the
  // persistence revision, so polling does not replay unchanged cold logs.
  const cache = new Map()

  const remember = (id, revision, node) => {
    cache.delete(id)
    cache.set(id, { revision, node })
    while (cache.size > MAX_CACHE_ENTRIES) cache.delete(cache.keys().next().value)
  }

  const readHeader = async (id, signal) => {
    const live = c.get('sessions')?.get(id)
    if (live) return live.header
    const persistence = c.get('sessionPersistence')
    if (persistence) {
      const snapshot = await persistence.stat(id, signal === undefined ? undefined : { signal })
      return snapshot?.header
    }
    const query = c.get('sessionQuery')
    if (!query) return undefined
    const lease = await query.observeSession(id, {
      projectionMode: 'none',
      ...(signal === undefined ? {} : { signal }),
    })
    try {
      return lease.header
    } finally {
      disposeLease(lease)
    }
  }

  const readNode = async (id, signal) => {
    const live = c.get('sessions')?.get(id)
    if (live) return readLiveNode(c, live)
    const persistence = c.get('sessionPersistence')
    if (!persistence) return observeColdNode(c, id, signal)
    const snapshot = await persistence.stat(id, signal === undefined ? undefined : { signal })
    if (!snapshot) throw new RollupError('SESSION_NOT_FOUND', 'session not found: ' + id)
    const revision = String(snapshot.revision)
    const cached = cache.get(id)
    if (cached !== undefined && cached.revision === revision) {
      cache.delete(id)
      cache.set(id, cached)
      return cached.node
    }
    const node = await observeColdNode(c, id, signal)
    remember(id, revision, node)
    return node
  }

  const rollup = async (requestedId, signal, now = Date.now) => computeRollup({
    requestedId,
    readHeader: id => readHeader(id, signal),
    readNode: id => readNode(id, signal),
    now,
  })

  return { rollup, readHeader, readNode }
}

/**
 * Fetch-API resource for the authenticated route. Kept separate so an
 * isolated probe can exercise it through `webServer.readResource`.
 */
export function createRollupResource(c) {
  const host = createRollupHost(c)
  return async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') {
      return new Response(JSON.stringify({ ok: false, error: 'METHOD_NOT_ALLOWED' }), {
        status: 405,
        headers: {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
          allow: 'GET, HEAD',
        },
      })
    }
    let url
    try {
      url = new URL(request.url)
    } catch {
      return jsonResponse(400, { ok: false, error: 'INVALID_REQUEST_URL' })
    }
    const sessionId = (url.searchParams.get('sessionId') ?? '').trim()
    if (!isValidSessionId(sessionId)) {
      return jsonResponse(400, { ok: false, error: 'INVALID_SESSION_ID', message: 'sessionId is required' })
    }
    if (!c.get('sessions') || !c.get('sessionProjections')) {
      return jsonResponse(503, { ok: false, error: 'HOST_SERVICES_UNAVAILABLE' })
    }
    if (!c.get('sessionQuery') && !c.get('sessionPersistence')) {
      return jsonResponse(503, { ok: false, error: 'SESSION_READER_UNAVAILABLE' })
    }
    try {
      const payload = await host.rollup(sessionId, request.signal)
      return jsonResponse(200, payload)
    } catch (error) {
      const code = errorCode(error)
      const status = httpStatusFor(code)
      if (error instanceof RollupError && (code === 'SESSION_NOT_FOUND' || code === 'INVALID_SESSION_ID')) {
        return jsonResponse(status, { ok: false, error: code, message: error.message })
      }
      if (code === 'SESSION_QUERY_SESSION_NOT_FOUND') {
        return jsonResponse(404, { ok: false, error: code })
      }
      if (code === 'SESSION_QUERY_ABORTED' || (request.signal && request.signal.aborted)) {
        return jsonResponse(499, { ok: false, error: 'ROLLUP_ABORTED' })
      }
      try {
        c.logger?.warn?.('subagent-usage-rollup: read failed: ' + (error && error.message ? error.message : String(error)))
      } catch {
        // Logging is best-effort.
      }
      return jsonResponse(status, { ok: false, error: code })
    }
  }
}

/**
 * Cordis plugin entry.
 * The projection registry is required for the own-usage unit; the HTTP route
 * is mounted only where a webServer carrier exists. Both registrations belong
 * to this plugin's fiber and disappear when it is unloaded.
 */
export function apply(ctx) {
  const resource = createRollupResource(ctx)
  ctx.inject(['sessionProjections'], async (c) => {
    await c.sessionProjections.register(ownUsageProjectionDefinition)
    c.inject(['webServer'], (w) => {
      w.effect(() => w.webServer.register({
        kind: 'exact',
        path: ROUTE_PATH,
        auth: 'required',
        resource: async (request) => resource(request),
      }), 'subagent-usage-rollup: route')
    })
  })
}
