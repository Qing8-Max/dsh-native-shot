/**
 * 宿主认证闸：四个 HTTP 路由共用，DSH 0.2 和 0.3 的鉴权入口不一样。
 *
 * - DSH ≤ 0.2：`connection.requestRejection(req)` 返回 401/403 表示拒绝，返回 undefined 表示放行。
 *   它同时做 Host/Origin 检查和浏览器登录校验。
 * - DSH ≥ 0.3：`requestRejection` 已从 connection 服务移除。鉴权改由 webServer 路由上的
 *   `auth: 'required'` 承担——未登录或跨站的请求在进入 handler 之前就被 401/403 拒绝，
 *   所以这里只需认出「是老 API 不在」这一事实并放行。
 * - 拿不到 connection 服务时按失败关闭处理，不做"看来源地址"之类的猜测。
 */

/**
 * @param {object} ctx 宿主 Context（用 ctx.get('connection') 取服务）
 * @param {object} req 原始 HTTP 请求
 * @returns {{ status: number, error: string } | null} 需要拒绝时返回状态与错误码；null 表示放行。
 */
export function admit(ctx, req) {
  const connection = ctx.get('connection');
  if (!connection) return { status: 503, error: 'host admission unavailable' };
  if (typeof connection.requestRejection !== 'function') return null; // DSH ≥ 0.3：路由 auth 已挡
  let rejection;
  try {
    rejection = connection.requestRejection(req);
  } catch {
    return { status: 503, error: 'host admission unavailable' };
  }
  if (rejection === undefined) return null;
  return { status: rejection === 401 ? 401 : 403, error: 'unauthenticated' };
}
