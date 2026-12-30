import { admit } from '../helpers/admission.js';
import { createRefreshControl, RefreshControlError } from './runtime.js';

/**
 * Hot refresh route, owned by dsh-native-shot.
 *
 * The browser half calls this endpoint and reloads the page after a complete
 * recomposition. The host half delegates the actual reload to DSH's public HMR
 * service; it never edits the profile, installation files, or session data.
 */

export const REFRESH_ROUTE = '/dsh-native-shot/refresh';

export { RefreshControlError, createRefreshControl };

function sendJson(res, status, body) {
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'cache-control': 'no-store',
  });
  res.end(JSON.stringify(body));
}

export function applyHostRefresh(ctx) {
  const control = createRefreshControl(ctx);

  ctx.inject(['webServer'], (c) => {
    c.effect(() => {
      const rejectedByHost = (req, res) => {
        const denied = admit(c, req);
        if (!denied) return false;
        sendJson(res, denied.status, { ok: false, error: denied.error });
        return true;
      };

      const disposeRefresh = c.webServer.register({
        kind: 'exact',
        path: REFRESH_ROUTE,
        auth: 'required',
        handler: async (req, res) => {
          if (rejectedByHost(req, res)) return;
          // The endpoint needs no request body. Drain one if a client sent it so
          // the HTTP connection remains reusable.
          if (typeof req.resume === 'function') req.resume();
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'POST only' });
            return;
          }
          try {
            const outcome = await control.refresh();
            sendJson(res, 200, outcome);
          } catch (error) {
            const status = error instanceof RefreshControlError ? error.status : 500;
            sendJson(res, status, {
              ok: false,
              error: String((error && error.message) || error),
              ...(error && error.code ? { code: error.code } : {}),
            });
          }
        },
      });

      return () => {
        disposeRefresh();
      };
    });
  });
}
