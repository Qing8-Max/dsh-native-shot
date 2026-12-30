import os from 'node:os';
import path from 'node:path';
import { admit } from '../helpers/admission.js';
import {
  CompactionInputError,
  createCompactionController,
} from './runtime.js';

/**
 * Built-in mode compaction, owned by dsh-native-shot.
 *
 * The five upstream presets keep their upstream files. Their live
 * compaction-basic rows are tuned here; switching off removes every tuned key
 * and therefore restores DSH's native policy. Tool-result pruning is separate
 * and is not changed by these controls.
 */

export const COMPACTION_STATE_PATH = 'storages/dsh-native-shot/compaction.json';
export const COMPACTION_ROUTES = Object.freeze({
  state: '/dsh-native-shot/compaction/state',
  set: '/dsh-native-shot/compaction/set',
});

export const BUILTIN_COMPACTION_TARGETS = Object.freeze([
  { presetId: 'standard', entryName: '@deepseek-ai/dsh-agent-preset', label: 'Standard', maxTokens: 65536 },
  { presetId: 'chat', entryName: '@deepseek-ai/dsh-agent-preset', label: 'Chat', maxTokens: 65536 },
  { presetId: 'ptc', entryName: '@deepseek-ai/dsh-agent-preset', label: 'PTC', maxTokens: 65536 },
  { presetId: 'minimal', entryName: '@deepseek-ai/dsh-agent-preset', label: 'Minimal', maxTokens: 65536 },
  { presetId: 'cordis', entryName: '@deepseek-ai/dsh-agent-preset', label: 'Cordis', maxTokens: 65536 },
]);

export function compactionStateFile() {
  const home = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
  return path.join(home, ...COMPACTION_STATE_PATH.split('/'));
}

export function createBuiltinCompactionControl(ctx) {
  return createCompactionController({
    loader: ctx.loader,
    targets: BUILTIN_COMPACTION_TARGETS,
    statePath: compactionStateFile(),
    log: (message) => console.error('[dsh-native-shot/compaction] ' + message),
  });
}

class BodyError extends CompactionInputError {}

function readJsonBody(req, limit = 32768) {
  return new Promise((resolve, reject) => {
    let data = '';
    let size = 0;
    let settled = false;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      fn(value);
    };
    req.on('data', (chunk) => {
      if (settled) return;
      size += Buffer.byteLength(chunk);
      if (size > limit) {
        finish(reject, new BodyError('请求体过大'));
        // Drain instead of destroying the socket so the 400 response can be delivered.
        if (typeof req.resume === 'function') req.resume();
        return;
      }
      data += chunk;
    });
    req.on('end', () => {
      if (!data) {
        finish(resolve, {});
        return;
      }
      try {
        finish(resolve, JSON.parse(data));
      } catch {
        finish(reject, new BodyError('请求体不是有效 JSON'));
      }
    });
    req.on('error', () => finish(reject, new BodyError('无法读取请求体')));
  });
}

/**
 * Start the runtime and register its authenticated settings routes.
 * Idempotence lives in the controller: a reload recomposes neutral rows first,
 * then this listener replays the saved enabled/strength values on top.
 */
export function applyBuiltinCompaction(ctx) {
  const control = createBuiltinCompactionControl(ctx);
  const report = (error) => {
    console.error('[dsh-native-shot/compaction] ' + String((error && error.message) || error));
  };
  control.start().catch(report);
  const disposeReload = ctx.on('app-boot/config-reload', () => {
    control.refresh().catch(report);
  });
  ctx.effect(() => () => {
    if (typeof disposeReload === 'function') disposeReload();
  });

  ctx.inject(['webServer'], (c) => {
    c.effect(() => {
      const sendJson = (res, status, body) => {
        res.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(JSON.stringify(body));
      };
      const rejectedByHost = (req, res) => {
        const denied = admit(c, req);
        if (!denied) return false;
        sendJson(res, denied.status, { ok: false, error: denied.error });
        return true;
      };

      const disposeState = c.webServer.register({
        kind: 'exact',
        path: COMPACTION_ROUTES.state,
        auth: 'required',
        handler: async (req, res) => {
          if (rejectedByHost(req, res)) return;
          if (req.method !== 'GET' && req.method !== 'HEAD') {
            sendJson(res, 405, { ok: false, error: 'GET only' });
            return;
          }
          try {
            sendJson(res, 200, { ok: true, ...(await control.status()) });
          } catch (error) {
            sendJson(res, 500, { ok: false, error: String((error && error.message) || error) });
          }
        },
      });

      const disposeSet = c.webServer.register({
        kind: 'exact',
        path: COMPACTION_ROUTES.set,
        auth: 'required',
        handler: async (req, res) => {
          if (rejectedByHost(req, res)) return;
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'POST only' });
            return;
          }
          try {
            const body = await readJsonBody(req);
            const state = await control.update(body);
            sendJson(res, 200, { ok: true, ...state });
          } catch (error) {
            const status = error instanceof CompactionInputError ? 400 : (error.status || 500);
            sendJson(res, status, { ok: false, error: String((error && error.message) || error) });
          }
        },
      });

      return () => {
        disposeSet();
        disposeState();
      };
    });
  });
}
