/**
 * Host-side hot refresh, backed only by DSH's public HMR service.
 *
 * `reconcileProfile()` recomposes the active profile, replaces changed plugin
 * modules and restarts their Loader entries, without restarting the DSH
 * process. It must run inside `runExclusive()` so file watches, plugin-manager
 * operations and manual refreshes share one queue.
 */

const DEFAULT_UNAVAILABLE = '当前 DSH 未启用热重载（hmr），无法免重启刷新；请完整重启 DSH。';

export class RefreshControlError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'RefreshControlError';
    this.status = options.status || 500;
    this.code = options.code || 'refresh-failed';
  }
}

function messageOf(error) {
  return String((error && error.message) || error || '未知错误');
}

function unavailable(message = DEFAULT_UNAVAILABLE) {
  return new RefreshControlError(message, { status: 409, code: 'hot-reload-unavailable' });
}

/** Translate the public reconciliation result into a small, explicit API outcome. */
export function describeReconciliation(result) {
  if (!result || typeof result !== 'object' || !Array.isArray(result.pending) || !Array.isArray(result.warnings)) {
    throw new RefreshControlError('宿主热重载返回了无法识别的结果，未自动刷新页面。', {
      status: 500,
      code: 'invalid-reload-result',
    });
  }
  const pendingReasons = [...new Set(result.pending.map((item) => (
    item && typeof item.reason === 'string' && item.reason ? item.reason : 'unknown'
  )))];
  const restartReason = typeof result.restartReason === 'string' && result.restartReason
    ? result.restartReason
    : null;
  const reason = restartReason || pendingReasons[0] || null;
  return {
    ok: reason === null,
    refreshed: reason === null,
    restartRequired: reason !== null,
    reason,
    pendingCount: result.pending.length,
    pendingReasons,
    warningCount: result.warnings.length,
  };
}

export function createRefreshControl(ctx, options = {}) {
  const log = options.log || ((message) => console.error('[dsh-native-shot/refresh] ' + message));
  let inFlight = null;

  async function reconcile() {
    const hmr = typeof ctx.get === 'function' ? ctx.get('hmr') : undefined;
    if (!hmr || typeof hmr.runExclusive !== 'function' || typeof hmr.reconcileProfile !== 'function') {
      throw unavailable(options.unavailableMessage);
    }
    let result;
    try {
      result = await hmr.runExclusive(async () => await hmr.reconcileProfile());
    } catch (error) {
      if (error instanceof RefreshControlError) throw error;
      log('hot refresh failed: ' + messageOf(error));
      throw new RefreshControlError('热刷新失败：' + messageOf(error), {
        status: 500,
        code: 'refresh-failed',
        cause: error,
      });
    }
    try {
      return describeReconciliation(result);
    } catch (error) {
      log('unexpected reconciliation result: ' + messageOf(error));
      throw error;
    }
  }

  function refresh() {
    if (inFlight) {
      return Promise.reject(new RefreshControlError('已有热刷新正在进行，请等待当前刷新完成。', {
        status: 409,
        code: 'refresh-in-progress',
      }));
    }
    const task = reconcile();
    inFlight = task;
    const clear = () => {
      if (inFlight === task) inFlight = null;
    };
    task.then(clear, clear);
    return task;
  }

  return {
    refresh,
    busy: () => inFlight !== null,
  };
}
