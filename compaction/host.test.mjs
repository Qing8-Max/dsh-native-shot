import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  BUILTIN_COMPACTION_TARGETS,
  COMPACTION_ROUTES,
  COMPACTION_STATE_PATH,
  applyBuiltinCompaction,
  compactionStateFile,
} from './index.js';
import { COMPACTION_BASIC_NAME, policyForStrength } from './runtime.js';

const PRESERVED = { auto: true, customOpaqueField: { keep: [1, 2, 3] } };

function configFor(presetId) {
  return {
    id: presetId,
    plugins: [
      { id: 'compaction-basic', name: COMPACTION_BASIC_NAME, config: { ...structuredClone(PRESERVED), thresholdRatio: 0.7, maxTokens: 9999 } },
      { id: 'tool-result-pruner', name: 'other-pruner', config: { thresholdRatio: 0.12, retainTokens: 24000, maxTokens: 4096 } },
      { id: 'context-diet', name: 'other-context-diet', config: { maxTokens: 4096 } },
    ],
  };
}

function rowOf(config) {
  return config.plugins.find((row) => row.name === COMPACTION_BASIC_NAME);
}

function makeLoader() {
  const entries = BUILTIN_COMPACTION_TARGETS.map((item) => ({
    options: { name: item.entryName, config: configFor(item.presetId) },
    async update(patch, force, restart) {
      assert.equal(force, false);
      assert.equal(restart, true);
      loader.updates.push({ id: item.presetId, patch: structuredClone(patch) });
      entry.options.config = structuredClone(patch.config);
    },
  }));
  const entriesList = [];
  // Resolve each update's owning entry without relying on numeric position in the patch.
  for (const [index, item] of BUILTIN_COMPACTION_TARGETS.entries()) {
    const entry = entries[index];
    entriesList.push(entry);
    entry.update = async (patch, force, restart) => {
      assert.equal(force, false);
      assert.equal(restart, true);
      loader.updates.push({ id: item.presetId, patch: structuredClone(patch) });
      entry.options.config = structuredClone(patch.config);
    };
  }
  const loader = {
    entries: () => entriesList.values(),
    entriesList,
    updates: [],
  };
  return loader;
}

function resetToNeutral(loader) {
  for (const entry of loader.entriesList) entry.options.config = configFor(entry.options.config.id);
}

function runtimeSnapshot(loader) {
  return loader.entriesList.map((entry) => structuredClone(entry.options.config));
}

function makeHost(loader) {
  const routes = new Map();
  const listeners = new Map();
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
  const get = (name) => (name === 'connection' ? connection : undefined);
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
    loader,
    get,
    on(event, handler) {
      listeners.set(event, handler);
      return () => { if (listeners.get(event) === handler) listeners.delete(event); };
    },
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
    listeners,
    effects,
    setConnection(value) { connection = value; },
    cleanupTop() { if (typeof effects[0] === 'function') effects[0](); },
    cleanupRoutes() { if (typeof effects[1] === 'function') effects[1](); },
  };
}

async function tempHome(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-native-shot-compaction-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  const oldHome = process.env.DSH_HOME;
  process.env.DSH_HOME = dir;
  t.after(() => {
    if (oldHome === undefined) delete process.env.DSH_HOME;
    else process.env.DSH_HOME = oldHome;
  });
  return dir;
}

async function exists(file) {
  try { await fs.access(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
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
  const response = await fetch(base + pathname, { method, headers, ...(body === undefined ? {} : { body }) });
  const text = await response.text();
  let json = null;
  if (text) {
    try { json = JSON.parse(text); } catch { json = { unparsed: text }; }
  }
  return { status: response.status, headers: response.headers, body: json, text };
}

test('native-shot registers authenticated exact routes, reports defaults, saves strength and enable independently, and replays after reload', async (t) => {
  const home = await tempHome(t);
  const statePath = path.join(home, ...COMPACTION_STATE_PATH.split('/'));
  const loader = makeLoader();
  const host = makeHost(loader);
  applyBuiltinCompaction(host.ctx);
  assert.deepEqual([...host.routes.keys()].sort(), Object.values(COMPACTION_ROUTES).sort());
  for (const route of host.routes.values()) {
    assert.equal(route.kind, 'exact');
    assert.equal(route.auth, 'required');
    assert.equal(typeof route.handler, 'function');
  }
  assert.deepEqual([...host.listeners.keys()], ['app-boot/config-reload']);
  assert.equal(compactionStateFile(), statePath);
  const base = await startHttp(t, host.routes);

  const initial = await requestJson(base, 'GET', COMPACTION_ROUTES.state);
  assert.equal(initial.status, 200);
  assert.equal(initial.headers.get('content-type'), 'application/json; charset=utf-8');
  assert.equal(initial.headers.get('cache-control'), 'no-store');
  assert.equal(initial.body.ok, true);
  assert.equal(initial.body.ready, true);
  assert.equal(initial.body.error, null);
  assert.equal(initial.body.version, 1);
  assert.equal(initial.body.enabled, true);
  assert.equal(initial.body.strength, 100);
  assert.equal(initial.body.inSync, true);
  assert.equal(initial.body.applied.changed.length, 5);
  assert.deepEqual(initial.body.range, { min: 1, max: 100, step: 1, headroomTokens: 8192 });
  assert.deepEqual(initial.body.targets, BUILTIN_COMPACTION_TARGETS.map((item) => ({ id: item.presetId, label: item.label, maxTokens: 65536 })));
  assert.deepEqual(initial.body.policies.standard, policyForStrength(100, 65536));
  assert.equal(await exists(statePath), false, 'default deep settings do not create a file');
  assert.equal(loader.updates.length, 5);
  for (const entry of loader.entriesList) {
    assert.deepEqual(rowOf(entry.options.config).config, { ...structuredClone(PRESERVED), ...policyForStrength(100, 65536) });
    assert.deepEqual(entry.options.config.plugins[1], configFor('x').plugins[1]);
    assert.deepEqual(entry.options.config.plugins[2], configFor('x').plugins[2]);
  }

  const head = await requestJson(base, 'HEAD', COMPACTION_ROUTES.state);
  assert.equal(head.status, 200);
  assert.equal(head.text, '', 'HEAD has no response body');
  assert.equal(head.headers.get('cache-control'), 'no-store');

  const strength = await requestJson(base, 'POST', COMPACTION_ROUTES.set, JSON.stringify({ strength: 65 }), { 'content-type': 'application/json' });
  assert.equal(strength.status, 200);
  assert.equal(strength.body.ok, true);
  assert.equal(strength.body.enabled, true);
  assert.equal(strength.body.strength, 65);
  assert.equal(strength.body.inSync, true);
  assert.deepEqual(strength.body.policies.standard, policyForStrength(65, 65536));
  assert.deepEqual(JSON.parse(await fs.readFile(statePath, 'utf8')), { version: 1, enabled: true, strength: 65 });
  for (const entry of loader.entriesList) {
    assert.deepEqual(rowOf(entry.options.config).config, { ...structuredClone(PRESERVED), ...policyForStrength(65, 65536) });
  }

  const off = await requestJson(base, 'POST', COMPACTION_ROUTES.set, JSON.stringify({ enabled: false }));
  assert.equal(off.status, 200);
  assert.equal(off.body.enabled, false);
  assert.equal(off.body.strength, 65, 'turning off keeps the chosen strength');
  assert.equal(off.body.inSync, true);
  assert.deepEqual(JSON.parse(await fs.readFile(statePath, 'utf8')), { version: 1, enabled: false, strength: 65 });
  for (const entry of loader.entriesList) assert.deepEqual(rowOf(entry.options.config).config, structuredClone(PRESERVED));

  resetToNeutral(loader);
  host.listeners.get('app-boot/config-reload')();
  const reloaded = await requestJson(base, 'GET', COMPACTION_ROUTES.state);
  assert.equal(reloaded.status, 200);
  assert.equal(reloaded.body.enabled, false);
  assert.equal(reloaded.body.strength, 65);
  assert.equal(reloaded.body.inSync, true);
  assert.equal(reloaded.body.applied.changed.length, 5, 'the reload listener normalized stale tuned keys back to native defaults');
  for (const entry of loader.entriesList) assert.deepEqual(rowOf(entry.options.config).config, structuredClone(PRESERVED));
  assert.deepEqual(JSON.parse(await fs.readFile(statePath, 'utf8')), { version: 1, enabled: false, strength: 65 });

  const onAgain = await requestJson(base, 'POST', COMPACTION_ROUTES.set, JSON.stringify({ enabled: true }));
  assert.equal(onAgain.status, 200);
  assert.equal(onAgain.body.enabled, true);
  assert.equal(onAgain.body.strength, 65);
  for (const entry of loader.entriesList) {
    assert.deepEqual(rowOf(entry.options.config).config, { ...structuredClone(PRESERVED), ...policyForStrength(65, 65536) });
  }

  const updatesBeforeInvalid = loader.updates.length;
  const runtimeBeforeInvalid = runtimeSnapshot(loader);
  const diskBeforeInvalid = await fs.readFile(statePath, 'utf8');
  const invalidBodies = [
    ['{}', /至少提供 enabled 或 strength/],
    ['null', /请求体必须是 JSON 对象/],
    ['[]', /请求体必须是 JSON 对象/],
    ['{"engine":"godot"}', /不支持的设置字段：engine/],
    ['{"strength":40,"extra":true}', /不支持的设置字段：extra/],
    ['{"strength":0}', /strength 必须是 1–100 的整数/],
    ['{"strength":101}', /strength 必须是 1–100 的整数/],
    ['{"strength":50.5}', /strength 必须是 1–100 的整数/],
    ['{"strength":"50"}', /strength 必须是 1–100 的整数/],
    ['{"enabled":"false"}', /enabled 必须是布尔值/],
    ['{', /请求体不是有效 JSON/],
    ['', /至少提供 enabled 或 strength/],
  ];
  for (const [body, pattern] of invalidBodies) {
    const result = await requestJson(base, 'POST', COMPACTION_ROUTES.set, body);
    assert.equal(result.status, 400, 'body ' + JSON.stringify(body));
    assert.equal(result.body.ok, false);
    assert.match(result.body.error, pattern);
  }
  assert.equal(loader.updates.length, updatesBeforeInvalid);
  assert.deepEqual(runtimeSnapshot(loader), runtimeBeforeInvalid);
  assert.equal(await fs.readFile(statePath, 'utf8'), diskBeforeInvalid);

  const tooLargeAscii = await requestJson(base, 'POST', COMPACTION_ROUTES.set, JSON.stringify({ strength: 1, pad: 'x'.repeat(33000) }));
  assert.equal(tooLargeAscii.status, 400);
  assert.equal(tooLargeAscii.body.ok, false);
  assert.match(tooLargeAscii.body.error, /请求体过大/);
  const tooLargeUtf8 = await requestJson(base, 'POST', COMPACTION_ROUTES.set, JSON.stringify({ strength: 1, pad: '你'.repeat(11000) }));
  assert.equal(tooLargeUtf8.status, 400, 'the limit counts bytes, not UTF-16 code units');
  assert.match(tooLargeUtf8.body.error, /请求体过大/);
  assert.equal(loader.updates.length, updatesBeforeInvalid);
  assert.equal(await fs.readFile(statePath, 'utf8'), diskBeforeInvalid);

  const afterLarge = await requestJson(base, 'POST', COMPACTION_ROUTES.set, JSON.stringify({ strength: 72 }));
  assert.equal(afterLarge.status, 200, 'early rejection drained the request and kept the HTTP endpoint usable');
  assert.equal(afterLarge.body.strength, 72);
  assert.deepEqual(JSON.parse(await fs.readFile(statePath, 'utf8')), { version: 1, enabled: true, strength: 72 });
  for (const entry of loader.entriesList) assert.deepEqual(rowOf(entry.options.config).config, { ...structuredClone(PRESERVED), ...policyForStrength(72, 65536) });

  host.cleanupTop();
  assert.equal(host.listeners.size, 0, 'disposing the plugin removes its config-reload listener');
  host.cleanupRoutes();
  assert.equal(host.routes.size, 0, 'disposing the injected effect unregisters both routes');
  const gone = await requestJson(base, 'GET', COMPACTION_ROUTES.state);
  assert.equal(gone.status, 404);
});

test('native-shot routes enforce host admission, exact auth metadata and method guards without applying a request', async (t) => {
  const home = await tempHome(t);
  const loader = makeLoader();
  const host = makeHost(loader);
  applyBuiltinCompaction(host.ctx);
  const base = await startHttp(t, host.routes);
  const initial = await requestJson(base, 'GET', COMPACTION_ROUTES.state);
  assert.equal(initial.status, 200);
  const statePath = path.join(home, ...COMPACTION_STATE_PATH.split('/'));
  const updates = loader.updates.length;
  const runtime = runtimeSnapshot(loader);

  const legacyDenied = await requestJson(base, 'GET', COMPACTION_ROUTES.state, undefined, { 'x-test-reject': '401' });
  assert.equal(legacyDenied.status, 401);
  assert.deepEqual(legacyDenied.body, { ok: false, error: 'unauthenticated' });
  const forbidden = await requestJson(base, 'POST', COMPACTION_ROUTES.set, JSON.stringify({ strength: 5 }), { 'x-test-reject': '403' });
  assert.equal(forbidden.status, 403);
  assert.deepEqual(forbidden.body, { ok: false, error: 'unauthenticated' });
  const admissionFailure = await requestJson(base, 'GET', COMPACTION_ROUTES.state, undefined, { 'x-test-reject': 'throw' });
  assert.equal(admissionFailure.status, 503);
  assert.deepEqual(admissionFailure.body, { ok: false, error: 'host admission unavailable' });

  const postState = await requestJson(base, 'POST', COMPACTION_ROUTES.state, '{}');
  assert.equal(postState.status, 405);
  assert.deepEqual(postState.body, { ok: false, error: 'GET only' });
  for (const method of ['GET', 'PUT', 'DELETE']) {
    const result = await requestJson(base, method, COMPACTION_ROUTES.set);
    assert.equal(result.status, 405, method + ' on set');
    assert.equal(result.body.error, 'POST only');
  }
  const headSet = await requestJson(base, 'HEAD', COMPACTION_ROUTES.set);
  assert.equal(headSet.status, 405);

  host.setConnection(undefined);
  const unavailableState = await requestJson(base, 'GET', COMPACTION_ROUTES.state);
  assert.equal(unavailableState.status, 503);
  assert.deepEqual(unavailableState.body, { ok: false, error: 'host admission unavailable' });
  const unavailableSet = await requestJson(base, 'POST', COMPACTION_ROUTES.set, JSON.stringify({ enabled: false }));
  assert.equal(unavailableSet.status, 503);

  assert.equal(loader.updates.length, updates);
  assert.deepEqual(runtimeSnapshot(loader), runtime);
  assert.equal(await exists(statePath), false);
});

test('a corrupt native-shot state file is reported by the routes, never overwritten, and start failures do not remove the controls', async (t) => {
  t.mock.method(console, 'error', () => {});
  const home = await tempHome(t);
  const statePath = path.join(home, ...COMPACTION_STATE_PATH.split('/'));
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  const corrupt = '{definitely not json';
  await fs.writeFile(statePath, corrupt, 'utf8');
  const loader = makeLoader();
  const host = makeHost(loader);
  applyBuiltinCompaction(host.ctx);
  assert.equal(host.routes.size, 2);
  const base = await startHttp(t, host.routes);

  const state = await requestJson(base, 'GET', COMPACTION_ROUTES.state);
  assert.equal(state.status, 200);
  assert.equal(state.body.ok, true);
  assert.equal(state.body.ready, false);
  assert.equal(state.body.inSync, false);
  assert.match(state.body.error, /不是有效 JSON/);
  assert.equal(state.body.version, 1);
  assert.equal(loader.updates.length, 0, 'an invalid saved file is never applied');
  assert.equal(await fs.readFile(statePath, 'utf8'), corrupt);

  const refused = await requestJson(base, 'POST', COMPACTION_ROUTES.set, JSON.stringify({ strength: 40 }));
  assert.equal(refused.status, 500);
  assert.equal(refused.body.ok, false);
  assert.match(refused.body.error, /不是有效 JSON/);
  assert.equal(loader.updates.length, 0);
  assert.equal(await fs.readFile(statePath, 'utf8'), corrupt);
  assert.equal(host.routes.size, 2, 'failed start leaves status and set routes registered for diagnosis');
  host.cleanupTop();
  assert.equal(host.listeners.size, 0);
  host.cleanupRoutes();
  assert.equal(host.routes.size, 0);
});
