import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { apply, buildEngineState, ENGINE_DEFS, UNREAL_ROW_ID } from '../engines/index.js';

function fakeC(bundles, plugins) {
  return {
    get(name) {
      if (name !== 'pluginManager') return undefined;
      return {
        async listBundles() { return bundles; },
        async listPlugins() { return plugins; },
      };
    },
  };
}

test('engine definitions cover godot, blender, unreal and unity', () => {
  assert.deepEqual(ENGINE_DEFS.map((item) => item.id), ['godot', 'blender', 'unreal', 'unity']);
});

test('known engine bundles and the Unreal row are reported with their enabled state', async () => {
  const bundles = [
    { name: '@local/godot-mcp', installed: true, enabled: false },
    { name: 'dsh-blender', installed: true, enabled: false },
    { name: 'dsh-blender-mcp-bridge', installed: true, enabled: true },
  ];
  const plugins = [
    { entryId: 'include:' + UNREAL_ROW_ID, patchId: UNREAL_ROW_ID, enabled: false, fiberPhase: null },
  ];
  const state = await buildEngineState(fakeC(bundles, plugins));
  assert.equal(state.ready, true);
  const byId = new Map(state.engines.map((item) => [item.id, item]));
  assert.equal(byId.get('godot').plugin.kind, 'bundle');
  assert.equal(byId.get('godot').plugin.name, '@local/godot-mcp');
  assert.equal(byId.get('godot').plugin.enabled, false);
  assert.equal(byId.get('blender').plugin.name, 'dsh-blender-mcp-bridge');
  assert.equal(byId.get('blender').plugin.enabled, true);
  assert.equal(byId.get('unreal').plugin.kind, 'plugin');
  assert.equal(byId.get('unreal').plugin.entryId, 'include:' + UNREAL_ROW_ID);
  assert.equal(byId.get('unreal').plugin.installed, true);
  assert.equal(byId.get('unreal').plugin.enabled, false);
  assert.equal(byId.get('unity').plugin.installed, false);
});

test('an installed Unity MCP bundle is discovered automatically', async () => {
  const bundles = [
    { name: 'dsh-unity-mcp', installed: true, enabled: false },
  ];
  const state = await buildEngineState(fakeC(bundles, []));
  const unity = state.engines.find((item) => item.id === 'unity');
  assert.equal(unity.plugin.kind, 'bundle');
  assert.equal(unity.plugin.name, 'dsh-unity-mcp');
  assert.equal(unity.plugin.installed, true);
});

test('a missing plugin manager reports ready=false instead of throwing', async () => {
  const state = await buildEngineState({ get() { return undefined; } });
  assert.equal(state.ready, false);
  assert.match(state.error, /pluginManager/);
  assert.equal(state.engines.length, 4);
});

function fakeHost(manager) {
  const routes = new Map();
  const c = {
    get(name) {
      if (name === 'pluginManager') return manager;
      if (name === 'connection') return { requestRejection() { return undefined; } };
      return undefined;
    },
    effect(fn) { return fn(); },
    inject(deps, cb) { if (deps.includes('webServer')) cb(c); },
  };
  c.webServer = {
    register(route) {
      routes.set(route.path, route);
      return () => {};
    },
  };
  apply(c);
  return routes;
}

function fakeRes() {
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const res = {
    status: 0,
    headers: {},
    writeHead(status, headers) {
      this.status = status;
      this.headers = headers || {};
    },
    end(chunk) {
      resolveDone({ status: this.status, headers: this.headers, body: JSON.parse(String(chunk || '{}')) });
    },
  };
  return { res, done };
}

function fakeReq(method, body) {
  const req = new EventEmitter();
  req.method = method;
  req.url = '/dsh-native-shot/engines/set';
  if (body !== undefined) {
    process.nextTick(() => {
      req.emit('data', Buffer.from(JSON.stringify(body)));
      req.emit('end');
    });
  } else {
    process.nextTick(() => req.emit('end'));
  }
  return req;
}

test('engine routes read state and toggle the allowlisted bundle/row through pluginManager', async () => {
  const calls = [];
  const manager = {
    async listBundles() {
      return [
        { name: '@local/godot-mcp', installed: true, enabled: false, version: '1.0.0' },
        { name: 'dsh-blender-mcp-bridge', installed: true, enabled: false, version: '0.1.6' },
      ];
    },
    async listPlugins() {
      return [{ entryId: 'include:' + UNREAL_ROW_ID, patchId: UNREAL_ROW_ID, enabled: false, fiberPhase: null }];
    },
    async setBundleEnabled(name, enabled) {
      calls.push(['bundle', name, enabled]);
      return { application: 'applied', changed: true, enabled };
    },
    async setPluginEnabled(entryId, enabled) {
      calls.push(['plugin', entryId, enabled]);
      return { application: 'applied', changed: true, enabled };
    },
  };
  const routes = fakeHost(manager);
  const stateRoute = routes.get('/dsh-native-shot/engines/state');
  const setRoute = routes.get('/dsh-native-shot/engines/set');
  assert.ok(stateRoute, 'state route registered');
  assert.ok(setRoute, 'set route registered');
  assert.equal(stateRoute.auth, 'required');
  assert.equal(setRoute.auth, 'required');

  const stateOut = fakeRes();
  await stateRoute.handler(fakeReq('GET'), stateOut.res);
  const state = await stateOut.done;
  assert.equal(state.status, 200);
  assert.equal(state.body.ready, true);
  assert.equal(state.body.engines.find((item) => item.id === 'godot').plugin.enabled, false);

  const godotOut = fakeRes();
  await setRoute.handler(fakeReq('POST', { engine: 'godot', enabled: true }), godotOut.res);
  const godot = await godotOut.done;
  assert.equal(godot.status, 200);
  assert.equal(godot.body.ok, true);
  assert.deepEqual(calls[0], ['bundle', '@local/godot-mcp', true]);

  const unrealOut = fakeRes();
  await setRoute.handler(fakeReq('POST', { engine: 'unreal', enabled: true }), unrealOut.res);
  const unreal = await unrealOut.done;
  assert.equal(unreal.status, 200);
  assert.deepEqual(calls[1], ['plugin', 'include:' + UNREAL_ROW_ID, true]);

  const unityOut = fakeRes();
  await setRoute.handler(fakeReq('POST', { engine: 'unity', enabled: true }), unityOut.res);
  const unity = await unityOut.done;
  assert.equal(unity.status, 409);
  assert.equal(unity.body.ok, false);
  assert.equal(calls.length, 2, 'uninstalled engines are never toggled');
});
