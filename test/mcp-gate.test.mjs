import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';

const home = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-mcp-gate-test-'));
process.env.DSH_HOME = home;
const mod = await import('../mcp-gate/index.js');

test.after(() => {
  try { fs.rmSync(home, { recursive: true, force: true }); } catch {}
});

function fakeHost(live) {
  const routes = new Map();
  const blank = { id: 'blank-session', header: { id: 'blank-session', agentPreset: 'standard' } };
  const c = {
    get(name) {
      if (name === 'sessions') {
        return { get(id) { return live && id === 'blank-session' ? blank : undefined; } };
      }
      if (name === 'agentPresets') return { presetForSession() { return undefined; } };
      if (name === 'mcpManager') return { list() { return []; } };
      if (name === 'connection') return { requestRejection() { return undefined; } };
      return undefined;
    },
    effect(fn) { return fn(); },
    on() { return () => {}; },
    inject(deps, cb) {
      if (deps.includes('agents')) cb({ agents: { list() { return []; } } });
      if (deps.includes('webServer')) {
        cb({
          effect(fn) { return fn(); },
          get: c.get,
          webServer: {
            register(route) { routes.set(route.path, route); return () => {}; },
          },
        });
      }
    },
  };
  mod.apply(c);
  return routes;
}

function fakeRes() {
  let resolveDone;
  const done = new Promise((resolve) => { resolveDone = resolve; });
  const res = {
    status: 0,
    writeHead(status) { this.status = status; },
    end(chunk) { resolveDone({ status: this.status, body: JSON.parse(String(chunk || '{}')) }); },
  };
  return { res, done };
}

function request(url, method = 'GET', body) {
  const req = new EventEmitter();
  req.url = url;
  req.method = method;
  if (body === undefined) {
    process.nextTick(() => req.emit('end'));
  } else {
    process.nextTick(() => {
      req.emit('data', Buffer.from(JSON.stringify(body)));
      req.emit('end');
    });
  }
  return req;
}

test('a live blank session with no Agent yet still reports ready and can persist a tool switch', async () => {
  const routes = fakeHost(true);
  const stateRoute = routes.get('/dsh-mcp-gate/state');
  const setRoute = routes.get('/dsh-mcp-gate/set');
  assert.ok(stateRoute, 'state route registered');
  assert.ok(setRoute, 'set route registered');

  const stateOut = fakeRes();
  await stateRoute.handler(request('/dsh-mcp-gate/state?sessionId=blank-session'), stateOut.res);
  const state = await stateOut.done;
  assert.equal(state.status, 200);
  assert.equal(state.body.ready, true, 'blank but live session is ready for switches');
  assert.equal(state.body.sessionId, 'blank-session');

  const setOut = fakeRes();
  await setRoute.handler(
    request('/dsh-mcp-gate/set', 'POST', { sessionId: 'blank-session', server: 'godot', mode: 'on' }),
    setOut.res,
  );
  const set = await setOut.done;
  assert.equal(set.status, 200);
  assert.equal(set.body.ready, true);
  assert.equal(set.body.servers.find((item) => item.id === 'godot').mode, 'on', 'mode is stored even before the Agent exists');
});

test('a missing session is not reported ready', async () => {
  const routes = fakeHost(false);
  const stateRoute = routes.get('/dsh-mcp-gate/state');
  const stateOut = fakeRes();
  await stateRoute.handler(request('/dsh-mcp-gate/state?sessionId=missing'), stateOut.res);
  const state = await stateOut.done;
  assert.equal(state.status, 200);
  assert.equal(state.body.ready, false);
});
