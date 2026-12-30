import test from 'node:test';
import assert from 'node:assert/strict';
import {
  RefreshControlError,
  createRefreshControl,
  describeReconciliation,
} from './runtime.js';

const COMPLETE = Object.freeze({ warnings: ['an unrelated row is inactive'], pending: [] });

function deferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function clientFor(hmr) {
  const requested = [];
  return {
    requested,
    ctx: {
      get(name) {
        requested.push(name);
        return name === 'hmr' ? hmr : undefined;
      },
    },
  };
}

test('a complete refresh recomposes through the public serialized HMR API and reports unrelated diagnostics only as a count', async () => {
  let insideTransaction = false;
  let reconciliations = 0;
  const hmr = {
    async runExclusive(operation) {
      assert.equal(insideTransaction, false, 'refresh starts its own HMR transaction');
      insideTransaction = true;
      try { return await operation(); } finally { insideTransaction = false; }
    },
    async reconcileProfile() {
      assert.equal(insideTransaction, true, 'reconcileProfile runs inside HMR runExclusive');
      reconciliations += 1;
      return COMPLETE;
    },
  };
  const client = clientFor(hmr);
  const control = createRefreshControl(client.ctx);
  assert.deepEqual(client.requested, [], 'no service lookup happens before the user requests a refresh');

  const outcome = await control.refresh();
  assert.deepEqual(outcome, {
    ok: true,
    refreshed: true,
    restartRequired: false,
    reason: null,
    pendingCount: 0,
    pendingReasons: [],
    warningCount: 1,
  });
  assert.equal(reconciliations, 1);
  assert.equal(control.busy(), false);
  assert.deepEqual(client.requested, ['hmr']);
});

test('a profile-wide restart reason wins over pending-module reasons and never reports complete', () => {
  const outcome = describeReconciliation({
    warnings: [],
    pending: [
      { url: 'file:///a.js', reason: 'module-comparison' },
      { url: 'file:///b.js', reason: 'module-comparison' },
      { url: 'file:///c.js', reason: 'host-module' },
    ],
    restartReason: 'package-moved',
  });
  assert.deepEqual(outcome, {
    ok: false,
    refreshed: false,
    restartRequired: true,
    reason: 'package-moved',
    pendingCount: 3,
    pendingReasons: ['module-comparison', 'host-module'],
    warningCount: 0,
  });

  const pendingOnly = describeReconciliation({
    warnings: [],
    pending: [{ url: 'file:///d.js', reason: 'unmanaged-plugin' }],
  });
  assert.equal(pendingOnly.ok, false);
  assert.equal(pendingOnly.refreshed, false);
  assert.equal(pendingOnly.restartRequired, true);
  assert.equal(pendingOnly.reason, 'unmanaged-plugin');
  assert.equal(pendingOnly.pendingCount, 1);
});

test('malformed reconciliation results are refused instead of being shown as a successful refresh', () => {
  for (const invalid of [undefined, null, {}, { warnings: [], pending: {} }, { warnings: 'no', pending: [] }]) {
    assert.throws(
      () => describeReconciliation(invalid),
      (error) => error instanceof RefreshControlError
        && error.status === 500
        && error.code === 'invalid-reload-result'
        && /无法识别/.test(error.message),
    );
  }
  const withoutReason = describeReconciliation({ warnings: [], pending: [{ url: 'file:///a.js' }] });
  assert.equal(withoutReason.restartRequired, true);
  assert.equal(withoutReason.reason, 'unknown');
});

test('refresh is unavailable when the host has no HMR service or lacks the public reconciliation API', async () => {
  let called = false;
  const partialServices = [
    undefined,
    {},
    { runExclusive() { called = true; } },
    { reconcileProfile() { called = true; } },
  ];
  for (const hmr of partialServices) {
    const { ctx } = clientFor(hmr);
    const control = createRefreshControl(ctx);
    await assert.rejects(
      control.refresh(),
      (error) => error instanceof RefreshControlError
        && error.status === 409
        && error.code === 'hot-reload-unavailable'
        && /未启用热重载/.test(error.message),
    );
    assert.equal(called, false, 'missing support is detected before invoking any HMR method');
    assert.equal(control.busy(), false);
  }
});

test('one refresh at a time: a concurrent request is rejected, and a later request runs after completion', async () => {
  const entered = deferred();
  const release = deferred();
  let reconciliations = 0;
  const hmr = {
    runExclusive: (operation) => operation(),
    async reconcileProfile() {
      reconciliations += 1;
      if (reconciliations === 1) {
        entered.resolve();
        await release.promise;
      }
      return COMPLETE;
    },
  };
  const { ctx } = clientFor(hmr);
  const control = createRefreshControl(ctx);
  const first = control.refresh();
  await entered.promise;
  assert.equal(control.busy(), true);
  await assert.rejects(
    control.refresh(),
    (error) => error instanceof RefreshControlError
      && error.status === 409
      && error.code === 'refresh-in-progress',
  );
  assert.equal(reconciliations, 1);
  release.resolve();
  assert.equal((await first).ok, true);
  assert.equal(control.busy(), false);
  assert.equal((await control.refresh()).ok, true);
  assert.equal(reconciliations, 2);
});

test('an HMR failure is logged with context, releases the busy state, and allows a retry', async () => {
  let reconciliations = 0;
  const hmr = {
    runExclusive: (operation) => operation(),
    async reconcileProfile() {
      reconciliations += 1;
      if (reconciliations === 1) throw new Error('broken plugin config');
      return COMPLETE;
    },
  };
  const logs = [];
  const { ctx } = clientFor(hmr);
  const control = createRefreshControl(ctx, { log: (line) => logs.push(line) });
  await assert.rejects(
    control.refresh(),
    (error) => error instanceof RefreshControlError
      && error.status === 500
      && error.code === 'refresh-failed'
      && /broken plugin config/.test(error.message)
      && error.cause instanceof Error,
  );
  assert.equal(logs.length, 1);
  assert.match(logs[0], /hot refresh failed: broken plugin config/);
  assert.equal(control.busy(), false);
  assert.equal((await control.refresh()).refreshed, true);
  assert.equal(reconciliations, 2);
});

test('an invalid result releases the busy state for a later retry', async () => {
  let reconciliations = 0;
  const hmr = {
    runExclusive: (operation) => operation(),
    async reconcileProfile() {
      reconciliations += 1;
      return reconciliations === 1 ? { warnings: [], pending: null } : COMPLETE;
    },
  };
  const logs = [];
  const { ctx } = clientFor(hmr);
  const control = createRefreshControl(ctx, { log: (line) => logs.push(line) });
  await assert.rejects(
    control.refresh(),
    (error) => error instanceof RefreshControlError && error.code === 'invalid-reload-result',
  );
  assert.equal(logs.length, 1);
  assert.match(logs[0], /unexpected reconciliation result/);
  assert.equal(control.busy(), false);
  assert.equal((await control.refresh()).ok, true);
});
