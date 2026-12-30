import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { REFRESH_ROUTE, applyHostRefresh } from './index.js';

const COMPLETE = { warnings: ['one unrelated inactive row'], pending: [] };

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeHost(hmr) {
  const routes = new Map();
  const effects = [];
  let connection = {
    requestRejection(req) {
      const value = req.headers['x-test-reject'];
      if (value === 'throw') throw new Error('admission test failure');
      if (value) return Number(value);
      return undefined;
    },
  };
  const webServer = {
    register(route) {
      routes.set(route.path, route);
      return () => { if (routes.get(route.path) === route) routes.delete(route.path); };
    },
  };
  const get = (name) => {
    if (name === 'connection') return connection;
    if (name === 'hmr') return hmr;
    return undefined;
  };
  const child = {
    webServer,
    get,
    effect(fn) {
      const dispose = fn();
      effects.push(dispose);
      return dispose;
    },
  };
  const ctx = {
    get,
    effect(fn) {
      const dispose = fn();
      effects.push(dispose);
      return dispose;
    },
    inject(names, callback) {
      assert.deepEqual(names, ['webServer']);
      callback(child);
    },
  };
  return {
    ctx,
    routes,
    effects,
    setConnection(value) { connection = value; },
    cleanupRoutes() { if (typeof effects[0] === 'function') effects[0](); },
  };
}

async function startHttp(t, routes) {
  const server = http.createServer(async (req, res) => {
    try {
      const route = routes.get(new URL(req.url, 'http://localhost').pathname);
      if (!route) {
        res.writeHead(404, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'not found' }));
        return;
      }
      await route.handler(req, res);
    } catch (error) {
      if (!res.headersSent) {
        res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ ok: false, error: 'test server caught: ' + String(error && error.message) }));
      } else {
        res.destroy(error);
      }
    }
  });
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  t.after(() => new Promise((resolve) => {
    server.close(resolve);
    if (typeof server.closeAllConnections === 'function') server.closeAllConnections();
  }));
  return `http://127.0.0.1:${server.address().port}`;
}

async function requestJson(base, method, pathname, body, headers = {}) {
  const response = await fetch(base + pathname, {
    method,
    headers,
    ...(body === undefined ? {} : { body }),
  });
  const text = await response.text();
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch { json = { unparsed: text }; }
  }
  return { status: response.status, headers: response.headers, body: json, text };
}

test('native-shot registers one exact authenticated refresh route and removes it on disposal', () => {
  const hmr = { async runExclusive(fn) { return await fn(); }, async reconcileProfile() { return COMPLETE; } };
  const host = makeHost(hmr);
  applyHostRefresh(host.ctx);
  assert.deepEqual([...host.routes.keys()], [REFRESH_ROUTE]);
  assert.equal(REFRESH_ROUTE, '/dsh-native-shot/refresh');
  const route = host.routes.get(REFRESH_ROUTE);
  assert.equal(route.kind, 'exact');
  assert.equal(route.auth, 'required');
  assert.equal(typeof route.handler, 'function');
  host.cleanupRoutes();
  assert.equal(host.routes.size, 0);
});

test('refresh accepts POST only, returns an explicit outcome, forbids caching, and delegates once inside the HMR queue', async (t) => {
  let transactions = 0;
  let reconciliations = 0;
  let inside = false;
  const hmr = {
    async runExclusive(operation) {
      transactions += 1;
      inside = true;
      try { return await operation(); } finally { inside = false; }
    },
    async reconcileProfile() {
      reconciliations += 1;
      assert.equal(inside, true);
      return COMPLETE;
    },
  };
  const host = makeHost(hmr);
  applyHostRefresh(host.ctx);
  const base = await startHttp(t, host.routes);

  for (const method of ['GET', 'PUT', 'PATCH', 'DELETE']) {
    const response = await requestJson(base, method, REFRESH_ROUTE);
    assert.equal(response.status, 405, method);
    assert.equal(response.headers.get('cache-control'), 'no-store');
    assert.deepEqual(response.body, { ok: false, error: 'POST only' });
  }
  assert.equal(reconciliations, 0, 'non-POST methods never trigger HMR');

  const result = await requestJson(base, 'POST', REFRESH_ROUTE, JSON.stringify({ ignored: 'value' }), {
    'content-type': 'application/json',
  });
  assert.equal(result.status, 200);
  assert.equal(result.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.deepEqual(result.body, {
    ok: true,
    refreshed: true,
    restartRequired: false,
    reason: null,
    pendingCount: 0,
    pendingReasons: [],
    warningCount: 1,
  });
  assert.equal(transactions, 1);
  assert.equal(reconciliations, 1);
});

test('profile refresh reports changes that still need a restart without claiming success', async (t) => {
  const hmr = {
    async runExclusive(fn) { return await fn(); },
    async reconcileProfile() {
      return {
        warnings: [],
        pending: [{ url: 'file:///native-shot.js', reason: 'host-module' }],
        restartReason: 'module-comparison',
      };
    },
  };
  const host = makeHost(hmr);
  applyHostRefresh(host.ctx);
  const base = await startHttp(t, host.routes);
  const result = await requestJson(base, 'POST', REFRESH_ROUTE);
  assert.equal(result.status, 200);
  assert.deepEqual(result.body, {
    ok: false,
    refreshed: false,
    restartRequired: true,
    reason: 'module-comparison',
    pendingCount: 1,
    pendingReasons: ['host-module'],
    warningCount: 0,
  });
});

test('a host without HMR reports a stable conflict code and never invokes a refresh', async (t) => {
  const host = makeHost(undefined);
  applyHostRefresh(host.ctx);
  const base = await startHttp(t, host.routes);
  const result = await requestJson(base, 'POST', REFRESH_ROUTE);
  assert.equal(result.status, 409);
  assert.equal(result.headers.get('cache-control'), 'no-store');
  assert.equal(result.body.ok, false);
  assert.equal(result.body.code, 'hot-reload-unavailable');
  assert.match(result.body.error, /未启用热重载/);
  assert.match(result.body.error, /完整重启 DSH/);
});

test('a failing reconciliation is reported with its reason, then the next request can retry', async (t) => {
  let calls = 0;
  const hmr = {
    async runExclusive(fn) { return await fn(); },
    async reconcileProfile() {
      calls += 1;
      if (calls === 1) throw new Error('plugin activation failed');
      return COMPLETE;
    },
  };
  const host = makeHost(hmr);
  applyHostRefresh(host.ctx);
  const base = await startHttp(t, host.routes);
  const failed = await requestJson(base, 'POST', REFRESH_ROUTE);
  assert.equal(failed.status, 500);
  assert.equal(failed.headers.get('cache-control'), 'no-store');
  assert.equal(failed.body.ok, false);
  assert.equal(failed.body.code, 'refresh-failed');
  assert.match(failed.body.error, /热刷新失败.*plugin activation failed/);

  const retried = await requestJson(base, 'POST', REFRESH_ROUTE);
  assert.equal(retried.status, 200);
  assert.equal(retried.body.ok, true);
  assert.equal(calls, 2);
});

test('a second refresh request gets 409 while the first is still reconciling, and succeeds afterwards', async (t) => {
  const entered = deferred();
  const release = deferred();
  let calls = 0;
  const hmr = {
    async runExclusive(fn) { return await fn(); },
    async reconcileProfile() {
      calls += 1;
      if (calls === 1) {
        entered.resolve();
        await release.promise;
      }
      return COMPLETE;
    },
  };
  const host = makeHost(hmr);
  applyHostRefresh(host.ctx);
  const base = await startHttp(t, host.routes);
  const first = requestJson(base, 'POST', REFRESH_ROUTE);
  await entered.promise;
  const second = await requestJson(base, 'POST', REFRESH_ROUTE);
  assert.equal(second.status, 409);
  assert.equal(second.body.code, 'refresh-in-progress');
  assert.equal(calls, 1);
  release.resolve();
  const firstResult = await first;
  assert.equal(firstResult.status, 200);
  assert.equal(firstResult.body.ok, true);
  const third = await requestJson(base, 'POST', REFRESH_ROUTE);
  assert.equal(third.status, 200);
  assert.equal(third.body.ok, true);
  assert.equal(calls, 2);
});

test('host admission still rejects unauthenticated requests before HMR or method handling', async (t) => {
  let calls = 0;
  const hmr = {
    async runExclusive(fn) { return await fn(); },
    async reconcileProfile() { calls += 1; return COMPLETE; },
  };
  const host = makeHost(hmr);
  applyHostRefresh(host.ctx);
  const base = await startHttp(t, host.routes);
  const unauthorized = await requestJson(base, 'POST', REFRESH_ROUTE, undefined, { 'x-test-reject': '401' });
  assert.equal(unauthorized.status, 401);
  assert.equal(unauthorized.headers.get('cache-control'), 'no-store');
  assert.deepEqual(unauthorized.body, { ok: false, error: 'unauthenticated' });
  const forbidden = await requestJson(base, 'GET', REFRESH_ROUTE, undefined, { 'x-test-reject': '403' });
  assert.equal(forbidden.status, 403);
  const brokenAdmission = await requestJson(base, 'POST', REFRESH_ROUTE, undefined, { 'x-test-reject': 'throw' });
  assert.equal(brokenAdmission.status, 503);
  assert.equal(calls, 0);

  // DSH >= 0.3 has no requestRejection on connection: route auth: 'required' owns admission.
  host.setConnection({});
  const currentHost = await requestJson(base, 'POST', REFRESH_ROUTE);
  assert.equal(currentHost.status, 200);
  assert.equal(calls, 1);
});
