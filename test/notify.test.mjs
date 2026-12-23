import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
/** 允许用 DSH_NATIVE_SHOT_DIR 指向解包后的 tgz / 已安装副本，跑同一份测试。 */
const pkgDir = process.env.DSH_NATIVE_SHOT_DIR || path.join(here, '..');
const mod = await import(pathToFileURL(path.join(pkgDir, 'notify', 'index.js')).href);

const createdAt = Date.now();
const tempHomes = [];

function freshHome() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsh-notify-test-'));
  tempHomes.push(dir);
  process.env.DSH_HOME = dir;
  return dir;
}

test.after(() => {
  for (const dir of tempHomes) {
    try {
      fs.rmSync(dir, { recursive: true, force: true });
    } catch {
      /* 清理失败不影响结果 */
    }
  }
});

function mainAgent(id = 'session-main', extra = {}) {
  return {
    id,
    status: 'running',
    session: { header: { id, delegationDepth: 0, agentPreset: 'game', ...extra } },
  };
}

function childAgent(id, parentSession, extra = {}) {
  return {
    id,
    status: 'running',
    session: {
      header: {
        id,
        origin: 'subagent',
        parentSession,
        delegationDepth: 1,
        ...extra,
      },
    },
  };
}

function makeCtx(options = {}) {
  const handlers = new Map();
  const routes = new Map();
  const sessions = options.sessions || new Map();
  const agentsService =
    options.agentsService !== undefined
      ? options.agentsService
      : options.agentsList !== undefined
        ? {
            list: () => options.agentsList,
            get: (id) => options.agentsList.find((agent) => agent && (agent.id === id || agent.session?.header?.id === id)),
          }
        : undefined;
  const c = {
    effect(fn) {
      const disposer = fn();
      return () => {
        if (typeof disposer === 'function') disposer();
      };
    },
    on(name, fn) {
      handlers.set(name, fn);
      return () => handlers.delete(name);
    },
    get(name) {
      if (name === 'sessions') return { get: (id) => sessions.get(id) };
      if (name === 'agents') return agentsService;
      if (name === 'subagents') return options.subagents;
      if (name === 'sessionTitle') return options.sessionTitle;
      if (name === 'connection') return {};
      return undefined;
    },
    inject(deps, cb) {
      cb({
        get: c.get,
        effect: c.effect,
        webServer: {
          register(spec) {
            routes.set(spec.path, spec.handler);
            return () => routes.delete(spec.path);
          },
        },
      });
    },
  };
  return { ctx: c, handlers, routes, c };
}

function toastStub(result = { ok: true, suppressed: false }) {
  const calls = [];
  const toast = async (options) => {
    calls.push(options);
    return typeof result === 'function' ? result(options) : result;
  };
  return { toast, calls };
}

function flush(ms = 20) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function fakeReq(method, body) {
  const listeners = new Map();
  return {
    method,
    on(name, cb) {
      if (!listeners.has(name)) listeners.set(name, []);
      listeners.get(name).push(cb);
      return this;
    },
    destroy() {},
    async fire() {
      for (const cb of listeners.get('data') || []) cb(Buffer.from(JSON.stringify(body === undefined ? {} : body)));
      for (const cb of listeners.get('end') || []) cb();
    },
  };
}

function fakeRes() {
  const out = {};
  return {
    writeHead(status) {
      out.status = status;
    },
    end(body) {
      out.body = body;
    },
    get result() {
      return { status: out.status, json: out.body ? JSON.parse(out.body) : undefined };
    },
  };
}

async function callRoute(routes, routePath, method, body) {
  const handler = routes.get(routePath);
  assert.ok(handler, 'route registered: ' + routePath);
  const req = fakeReq(method, body);
  const res = fakeRes();
  const pending = handler(req, res);
  await req.fire();
  await pending;
  return res.result;
}

/* ------------------------------------------------------------------ */
/* 1. 会话分类：真实 schema 与缺字段兜底                               */
/* ------------------------------------------------------------------ */

test('isBackgroundSession: real header schema, missing fields and rewind forks', () => {
  // 主会话：delegationDepth 0，无 origin / parentSession
  assert.equal(mod.isBackgroundSession({ header: { id: 'session-main', delegationDepth: 0 } }), false);
  // 子代理 / 侧会话
  assert.equal(mod.isBackgroundSession({ header: { origin: 'subagent' } }), true);
  assert.equal(mod.isBackgroundSession({ header: { origin: 'side' } }), true);
  // origin 缺失时用 parentSession / delegationDepth 兜底
  assert.equal(mod.isBackgroundSession({ header: { parentSession: 'session-main' } }), true);
  assert.equal(mod.isBackgroundSession({ header: { delegationDepth: 1 } }), true);
  assert.equal(mod.isBackgroundSession({ header: { parentSession: 'session-main', delegationDepth: 1 } }), true);
  // 嵌套结构：sessions.get 返回 { session: { header } }
  assert.equal(mod.isBackgroundSession({ session: { header: { origin: 'subagent' } } }), true);
  assert.equal(mod.isBackgroundSession({ session: { header: { delegationDepth: 2 } } }), true);
  // 直接传 header
  assert.equal(mod.isBackgroundSession({ type: 'session', id: 'child', origin: 'subagent' }), true);
  // 用户 rewind 分支仍在侧栏，是主会话
  assert.equal(mod.isBackgroundSession({ header: { origin: 'rewind', parentSession: 'session-old', delegationDepth: 0 } }), false);
  // 缺字段时不误判（主会话照常提醒）
  assert.equal(mod.isBackgroundSession({}), false);
  assert.equal(mod.isBackgroundSession(undefined), false);
  assert.equal(mod.isBackgroundSession({ header: {} }), false);

  // Agent 形态
  assert.equal(mod.sessionIdOf(mainAgent('session-main')), 'session-main');
  assert.equal(mod.sessionIdOf(childAgent('child-1', 'session-main')), 'child-1');
  assert.equal(mod.sessionIdOf('session-raw'), 'session-raw');
  assert.equal(mod.sessionIdOf({ session: { header: { id: 'nested-id' } } }), 'nested-id');
});

/* ------------------------------------------------------------------ */
/* 2. 子代理 / 侧会话的 done 不通知                                    */
/* ------------------------------------------------------------------ */

test('subagent and side turn-stopping never notify (done)', async () => {
  freshHome();
  const { toast, calls } = toastStub();
  const runtime = mod.createNotifyRuntime({ toast, settleMs: 0 });
  const main = mainAgent('session-main');
  const child = childAgent('child-1', 'session-main');
  const side = { id: 'side-1', status: 'running', session: { header: { id: 'side-1', origin: 'side' } } };
  const { ctx, handlers } = makeCtx({ agentsList: [main, child, side] });
  runtime.apply(ctx);
  const handler = handlers.get('agent/turn-stopping');

  handler({ agent: child, turn: 1 });
  handler({ agent: side, turn: 1 });
  await flush();

  assert.equal(calls.length, 0, 'no toast for subagent/side');
  const snap = runtime.snapshot();
  assert.equal(snap.skipped, 2);
  assert.equal(snap.fired, 0);
  const log = fs.readFileSync(path.join(process.env.DSH_HOME, 'storages', 'dsh-notify', 'requests.log'), 'utf8');
  assert.equal(log.includes('"kind":"notify"'), false, 'notify log must not contain background session');
  assert.ok(log.includes('"reason":"background-session"'), 'background skip is logged');
});

/* ------------------------------------------------------------------ */
/* 3. 主代理中间 turn-stopping（有活动子代理）不通知；最终完成通知一次  */
/* ------------------------------------------------------------------ */

test('main intermediate stop with a running subagent is skipped; final stop notifies once', async () => {
  freshHome();
  let clock = 1_000_000;
  const { toast, calls } = toastStub();
  const runtime = mod.createNotifyRuntime({ toast, settleMs: 0, now: () => clock });
  const main = mainAgent('session-main');
  const child = childAgent('child-1', 'session-main');
  const { ctx, handlers } = makeCtx({
    sessions: new Map([['session-main', main.session]]),
    agentsList: [main, child],
  });
  runtime.apply(ctx);
  const handler = handlers.get('agent/turn-stopping');

  // 主代理委派后停一轮等结果：子代理仍在运行 → 不通知
  handler({ agent: main, turn: 2 });
  await flush();
  assert.equal(calls.length, 0, 'intermediate stop must not notify');
  assert.equal(runtime.snapshot().skipped, 1);

  // 子代理完成，主代理给出最终回复后停止：通知一次
  child.status = 'inactive';
  handler({ agent: main, turn: 3 });
  await flush();
  assert.equal(calls.length, 1, 'final stop notifies once');
  assert.equal(calls[0].kind, 'done');
  assert.equal(runtime.snapshot().fired, 1);

  // 15 秒内同一会话重复完成：去重
  handler({ agent: main, turn: 4 });
  await flush();
  assert.equal(calls.length, 1, 'dedup suppresses immediate repeat');

  // 超过去重窗口后可再次通知
  clock += 16_000;
  handler({ agent: main, turn: 5 });
  await flush();
  assert.equal(calls.length, 2, 'notifies again after dedup window');

  const log = fs.readFileSync(path.join(process.env.DSH_HOME, 'storages', 'dsh-notify', 'requests.log'), 'utf8');
  assert.ok(log.includes('"reason":"active-subagents"'), 'intermediate skip is logged');
  assert.ok(log.includes('"kind":"notify","kind2":"done","sessionId":"session-main"'), 'final done is logged');
});

test('main final stop still skipped when a grandchild or service-listed child is running', async () => {
  freshHome();
  const { toast, calls } = toastStub();
  const runtime = mod.createNotifyRuntime({ toast, settleMs: 0 });

  // (a) 孙代理通过 parentSession 链挂在主会话下
  const main = mainAgent('session-main');
  const child = { ...childAgent('child-1', 'session-main'), status: 'inactive' };
  const grandchild = childAgent('grandchild-1', 'child-1', { delegationDepth: 2 });
  let { ctx, handlers } = makeCtx({
    sessions: new Map([['session-main', main.session]]),
    agentsList: [main, child, grandchild],
  });
  runtime.apply(ctx);
  handlers.get('agent/turn-stopping')({ agent: main, turn: 1 });
  await flush();
  assert.equal(calls.length, 0, 'running grandchild blocks done notification');

  // (b) agents.list 不可用（旧/裁剪宿主）时走 subagents.listDescendants 兜底
  const child2 = childAgent('child-2', 'session-main');
  const main2 = mainAgent('session-main-2');
  const agentsService = {
    // 只提供 get，不提供 list
    get: (id) => (id === 'child-2' ? child2 : id === 'session-main-2' ? main2 : undefined),
  };
  const subagents = {
    rootOf: () => main2,
    listDescendants: async () => [{ id: 'child-2', mode: 'continuable' }],
  };
  ({ ctx, handlers } = makeCtx({
    sessions: new Map([['session-main-2', main2.session]]),
    agentsService,
    subagents,
  }));
  const runtime2 = mod.createNotifyRuntime({ toast, settleMs: 0 });
  runtime2.apply(ctx);
  handlers.get('agent/turn-stopping')({ agent: main2, turn: 1 });
  await flush();
  assert.equal(calls.length, 0, 'service fallback detects running child');

  child2.status = 'inactive';
  handlers.get('agent/turn-stopping')({ agent: main2, turn: 2 });
  await flush();
  assert.equal(calls.length, 1, 'notifies once child is inactive');
});

test('settle recheck catches a child that starts running right after the stop', async () => {
  freshHome();
  const { toast, calls } = toastStub();
  const runtime = mod.createNotifyRuntime({ toast, settleMs: 20 });
  const main = mainAgent('session-main');
  const child = childAgent('child-1', 'session-main');
  const { ctx, handlers } = makeCtx({
    sessions: new Map([['session-main', main.session]]),
    agentsList: [main, child],
  });
  runtime.apply(ctx);
  const handler = handlers.get('agent/turn-stopping');

  child.status = 'inactive';
  handler({ agent: main, turn: 1 });
  // 通知还在 settle 等待中，子代理变为 running
  await flush(5);
  child.status = 'running';
  await flush(50);
  assert.equal(calls.length, 0, 'settle recheck suppresses raced done notification');
});

/* ------------------------------------------------------------------ */
/* 4. question / approval / error：只提醒主会话                         */
/* ------------------------------------------------------------------ */

test('question, approval and error notify only for the main session', async () => {
  freshHome();
  let clock = 5_000_000;
  const { toast, calls } = toastStub();
  const runtime = mod.createNotifyRuntime({ toast, settleMs: 0, now: () => clock });
  const main = mainAgent('session-main');
  const child = childAgent('child-1', 'session-main');
  const side = { id: 'side-1', status: 'running', session: { header: { id: 'side-1', origin: 'side' } } };
  const { ctx, handlers } = makeCtx({
    sessions: new Map([
      ['session-main', main.session],
      ['child-1', child.session],
      ['side-1', side.session],
    ]),
    agentsList: [main, child, side],
  });
  runtime.apply(ctx);
  const question = handlers.get('user-questions/request');
  const approval = handlers.get('approval/request');
  const error = handlers.get('agent/error');

  // 子代理 / 侧会话：全部静默，且 waterfall 继续
  assert.equal(question({ agent: child }, () => 'next-child'), 'next-child');
  assert.equal(question({ agent: side }, () => 'next-side'), 'next-side');
  assert.equal(approval({ agent: child, toolName: 'pwsh' }, () => 'next-approval-child'), 'next-approval-child');
  assert.equal(approval({ agent: side, title: 'x' }, () => 'next-approval-side'), 'next-approval-side');
  error({ agent: child, error: { message: 'child boom' } });
  error({ agent: side, error: { code: 'SIDE_ERR' } });
  await flush();
  assert.equal(calls.length, 0, 'background question/approval/error must not notify');

  // 主会话：三种都提醒
  assert.equal(question({ agent: main }, () => 'next-main'), 'next-main');
  await flush();
  approval({ agent: main, toolName: 'pwsh' }, () => 'next-main-approval');
  await flush();
  error({ agent: main, error: { message: 'main boom' } });
  await flush();
  assert.deepEqual(calls.map((call) => call.kind), ['question', 'approval', 'error']);
  assert.ok(calls[1].text.includes('pwsh'));
  assert.ok(calls[2].text.includes('main boom'));

  // 同一会话同一类去重
  question({ agent: main }, () => 'next-main-2');
  await flush();
  assert.equal(calls.length, 3, 'duplicate question within window is deduped');
  clock += 16_000;
  question({ agent: main }, () => 'next-main-3');
  await flush();
  assert.equal(calls.length, 4);
});

test('child sessions with missing origin but parentSession/delegationDepth are silent', async () => {
  freshHome();
  const { toast, calls } = toastStub();
  const runtime = mod.createNotifyRuntime({ toast, settleMs: 0 });
  const parentOnly = {
    id: 'child-parent-only',
    status: 'running',
    session: { header: { id: 'child-parent-only', parentSession: 'session-main', delegationDepth: 0 } },
  };
  const depthOnly = {
    id: 'child-depth-only',
    status: 'running',
    session: { header: { id: 'child-depth-only', delegationDepth: 2 } },
  };
  const { ctx, handlers } = makeCtx({
    sessions: new Map([
      [parentOnly.id, parentOnly.session],
      [depthOnly.id, depthOnly.session],
    ]),
    agentsList: [parentOnly, depthOnly],
  });
  runtime.apply(ctx);
  handlers.get('agent/turn-stopping')({ agent: parentOnly, turn: 1 });
  handlers.get('agent/turn-stopping')({ agent: depthOnly, turn: 1 });
  await flush();
  assert.equal(calls.length, 0);
  assert.equal(runtime.snapshot().skipped, 2);
});

test('agent.session header is used even when sessions.get cannot find the session', async () => {
  freshHome();
  const { toast, calls } = toastStub();
  const runtime = mod.createNotifyRuntime({ toast, settleMs: 0 });
  const main = mainAgent('session-not-indexed');
  const child = childAgent('child-not-indexed', 'session-not-indexed');
  // sessions 存储里没有这两个会话（例如刚创建/尚未进入存储）
  const { ctx, handlers } = makeCtx({ sessions: new Map(), agentsList: [main, child] });
  runtime.apply(ctx);
  handlers.get('agent/turn-stopping')({ agent: child, turn: 1 });
  await flush();
  assert.equal(calls.length, 0, 'event payload session header still classifies child');
  child.status = 'inactive';
  handlers.get('agent/turn-stopping')({ agent: main, turn: 1 });
  await flush();
  assert.equal(calls.length, 1, 'top-level event payload session still notifies');
});

/* ------------------------------------------------------------------ */
/* 5. 开关 / 静音 / 前台不打扰 / 状态路由不回退                        */
/* ------------------------------------------------------------------ */

test('enabled toggle, silent mode, foreground suppression and state routes keep working', async () => {
  const home = freshHome();
  const dir = path.join(home, 'storages', 'dsh-notify');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'state.json'), JSON.stringify({ enabled: false, silent: false }), 'utf8');

  let clock = 10_000_000;
  const { toast, calls } = toastStub();
  const runtime = mod.createNotifyRuntime({ toast, settleMs: 0, now: () => clock });
  const main = mainAgent('session-main');
  const { ctx, handlers, routes } = makeCtx({
    sessions: new Map([['session-main', main.session]]),
    agentsList: [main],
  });
  runtime.apply(ctx);
  const handler = handlers.get('agent/turn-stopping');

  // 关闭状态：不弹
  handler({ agent: main, turn: 1 });
  await flush();
  assert.equal(calls.length, 0, 'disabled suppresses notification');
  assert.equal(runtime.snapshot().enabled, false);

  // 状态路由：GET /dsh-notify/state
  const stateRes = await callRoute(routes, '/dsh-notify/state', 'GET');
  assert.equal(stateRes.status, 200);
  assert.equal(stateRes.json.ready, true);
  assert.equal(stateRes.json.enabled, false);

  // 状态路由：POST /dsh-notify/set 开启并静音
  const setRes = await callRoute(routes, '/dsh-notify/set', 'POST', { enabled: true, silent: true });
  assert.equal(setRes.status, 200);
  assert.equal(setRes.json.enabled, true);
  assert.equal(setRes.json.silent, true);
  const saved = JSON.parse(fs.readFileSync(path.join(dir, 'state.json'), 'utf8'));
  assert.deepEqual(saved, { enabled: true, silent: true });

  // 开启后：主会话通知一次，静音参数传给 toast
  handler({ agent: main, turn: 2 });
  await flush();
  assert.equal(calls.length, 1);
  assert.equal(calls[0].silent, true, 'silent flag reaches the toast');
  assert.equal(calls[0].force, false);
  assert.equal(runtime.snapshot().fired, 1);

  // 前台不打扰：toast 脚本返回 SUPPRESSED 时不计入 fired
  freshHome();
  const suppressedToast = toastStub({ ok: true, suppressed: true });
  const runtime2 = mod.createNotifyRuntime({ toast: suppressedToast.toast, settleMs: 0, now: () => clock });
  const main2 = mainAgent('session-main-2');
  const built2 = makeCtx({ sessions: new Map([[main2.id, main2.session]]), agentsList: [main2] });
  runtime2.apply(built2.ctx);
  built2.handlers.get('agent/turn-stopping')({ agent: main2, turn: 1 });
  await flush();
  assert.equal(suppressedToast.calls.length, 1);
  assert.equal(runtime2.snapshot().fired, 0, 'suppressed toast is not counted as fired');

  // 超过去重窗口后，未静音的会话可再次通知（不改变 silent 的已持久化值）
  freshHome();
  const calls3 = [];
  const runtime3 = mod.createNotifyRuntime({
    toast: async (opts) => {
      calls3.push(opts);
      return { ok: true, suppressed: false };
    },
    settleMs: 0,
    now: () => clock,
  });
  const main3 = mainAgent('session-main-3');
  const built3 = makeCtx({ sessions: new Map([[main3.id, main3.session]]), agentsList: [main3] });
  runtime3.apply(built3.ctx);
  built3.handlers.get('agent/turn-stopping')({ agent: main3, turn: 1 });
  await flush();
  assert.equal(calls3.length, 1);
  assert.equal(calls3[0].silent, false);
  clock += 16_000;
  built3.handlers.get('agent/turn-stopping')({ agent: main3, turn: 2 });
  await flush();
  assert.equal(calls3.length, 2, 'notifies again after dedup window');
  assert.equal(runtime3.snapshot().skipped, 0);
  assert.ok(createdAt > 0);
});
