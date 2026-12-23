import { admit } from '../helpers/admission.js';

/**
 * 引擎 MCP 插件开关（宿主侧）。
 *
 * 只暴露引擎相关插件的启用/禁用：
 *   - Godot：已安装的 Godot MCP 插件（优先 @local/godot-mcp）；
 *   - Blender：dsh-blender-mcp-bridge（真正的 Blender MCP 桥接）；
 *   - Unreal：本包 cordis.patch.yml 里的原生 Unreal MCP 行（默认禁用）；
 *   - Unity：自动发现名称同时含 unity 与 mcp 的已安装插件，未安装时只展示状态。
 *
 * 通过 ctx.get('pluginManager') 的 setBundleEnabled / setPluginEnabled 执行，
 * 与插件页的启用开关是同一套持久化与热加载逻辑。路由仅允许这里列出的引擎，
 * 不接受任意插件名，并和其它路由一样要求宿主登录态。
 */

export const UNREAL_ROW_ID = 'dsh-native-shot-unreal-mcp';

export const ENGINE_DEFS = Object.freeze([
  {
    id: 'godot',
    label: 'Godot',
    note: 'Godot MCP',
    bundles: ['@local/godot-mcp'],
    match: /godot/i,
  },
  {
    id: 'blender',
    label: 'Blender',
    note: 'Blender MCP 桥接（dsh-blender-mcp-bridge）',
    bundles: ['dsh-blender-mcp-bridge'],
    match: /blender/i,
  },
  {
    id: 'unreal',
    label: 'Unreal',
    note: 'Epic 原生 Unreal MCP（127.0.0.1:8000/mcp，默认关闭）',
    row: UNREAL_ROW_ID,
  },
  {
    id: 'unity',
    label: 'Unity',
    note: 'Unity MCP 插件（自动发现，未安装时不可切换）',
    bundles: [],
    match: /unity/i,
  },
]);

function pickBundle(bundles, def) {
  const installed = bundles.filter((bundle) => bundle && bundle.installed === true && typeof bundle.name === 'string');
  for (const name of def.bundles || []) {
    const hit = installed.find((bundle) => bundle.name === name);
    if (hit) return hit;
  }
  if (!def.match) return null;
  const candidates = installed.filter((bundle) => def.match.test(bundle.name) && /mcp/i.test(bundle.name));
  return candidates.find((bundle) => bundle.enabled) || candidates[0] || null;
}

function emptyEngine(def, note) {
  return {
    id: def.id,
    label: def.label,
    note: note || def.note,
    plugin: {
      kind: 'none',
      name: null,
      entryId: null,
      installed: false,
      enabled: false,
      fiberPhase: null,
      source: null,
      version: null,
    },
  };
}

/**
 * 读取四个引擎的插件状态。导出供路由与测试复用。
 */
export async function buildEngineState(c) {
  const manager = c.get('pluginManager');
  if (!manager || typeof manager.listBundles !== 'function' || typeof manager.listPlugins !== 'function') {
    return {
      ready: false,
      error: 'pluginManager unavailable',
      engines: ENGINE_DEFS.map((def) => emptyEngine(def)),
    };
  }

  let bundles;
  let plugins;
  try {
    [bundles, plugins] = await Promise.all([manager.listBundles(), manager.listPlugins()]);
  } catch (err) {
    return {
      ready: false,
      error: String((err && err.message) || err),
      engines: ENGINE_DEFS.map((def) => emptyEngine(def)),
    };
  }

  const engines = ENGINE_DEFS.map((def) => {
    if (def.row) {
      const entryId = 'include:' + def.row;
      const row = (plugins || []).find((item) => item && (item.patchId === def.row || item.entryId === entryId));
      return {
        id: def.id,
        label: def.label,
        note: def.note,
        plugin: {
          kind: 'plugin',
          name: null,
          entryId: row?.entryId || entryId,
          installed: Boolean(row),
          enabled: Boolean(row && row.enabled),
          fiberPhase: row?.fiberPhase ?? null,
          source: null,
          version: null,
        },
      };
    }

    const bundle = pickBundle(Array.isArray(bundles) ? bundles : [], def);
    if (!bundle) {
      return emptyEngine(def, def.id === 'unity' ? '未安装 Unity MCP 插件（需先在插件页安装）' : def.note);
    }
    return {
      id: def.id,
      label: def.label,
      note: def.note,
      plugin: {
        kind: 'bundle',
        name: bundle.name,
        entryId: null,
        installed: true,
        enabled: Boolean(bundle.enabled),
        fiberPhase: null,
        source: typeof bundle.source === 'string' ? bundle.source : null,
        version: typeof bundle.version === 'string' ? bundle.version : null,
      },
    };
  });

  return { ready: true, error: null, engines };
}

function readJsonBody(req) {
  return new Promise((resolve) => {
    let data = '';
    req.on('data', (chunk) => {
      data += chunk;
      if (data.length > 1e5) req.destroy();
    });
    req.on('end', () => {
      try {
        resolve(data ? JSON.parse(data) : {});
      } catch {
        resolve({});
      }
    });
    req.on('error', () => resolve({}));
  });
}

function changeSummary(change) {
  if (!change || typeof change !== 'object') return null;
  const error = change.error && typeof change.error === 'object'
    ? {
        code: change.error.code || 'unknown',
        diagnostic: typeof change.error.diagnostic === 'string' ? change.error.diagnostic : undefined,
        incompatible: Array.isArray(change.error.incompatible) ? change.error.incompatible : undefined,
      }
    : null;
  return {
    application: change.application || null,
    changed: Boolean(change.changed),
    enabled: typeof change.enabled === 'boolean' ? change.enabled : undefined,
    restartReason: change.restartReason || null,
    warnings: Array.isArray(change.warnings) ? change.warnings.slice(0, 5) : [],
    error,
  };
}

export function apply(ctx) {
  ctx.inject(['webServer'], (c) => {
    c.effect(() => {
      const sendJson = (res, status, obj) => {
        res.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(JSON.stringify(obj));
      };
      const rejectedByHost = (req, res) => {
        const denied = admit(c, req);
        if (!denied) return false;
        sendJson(res, denied.status, { error: denied.error });
        return true;
      };

      let cached = null;
      let cachedAt = 0;
      const loadState = async (force = false) => {
        if (!force && cached && Date.now() - cachedAt < 1500) return cached;
        cached = await buildEngineState(c);
        cachedAt = Date.now();
        return cached;
      };

      const stateRoute = c.webServer.register({
        kind: 'exact',
        path: '/dsh-native-shot/engines/state',
        auth: 'required',
        handler: async (req, res) => {
          if (rejectedByHost(req, res)) return;
          try {
            sendJson(res, 200, await loadState());
          } catch (err) {
            sendJson(res, 500, { ready: false, error: String((err && err.message) || err), engines: [] });
          }
        },
      });

      const setRoute = c.webServer.register({
        kind: 'exact',
        path: '/dsh-native-shot/engines/set',
        auth: 'required',
        handler: async (req, res) => {
          if (rejectedByHost(req, res)) return;
          if (req.method !== 'POST') {
            sendJson(res, 405, { ok: false, error: 'POST only' });
            return;
          }
          const manager = c.get('pluginManager');
          if (!manager || typeof manager.setBundleEnabled !== 'function' || typeof manager.setPluginEnabled !== 'function') {
            sendJson(res, 503, { ok: false, error: 'pluginManager unavailable' });
            return;
          }
          const body = await readJsonBody(req);
          const engineId = String(body.engine || '');
          const enabled = Boolean(body.enabled);
          const current = await loadState(true);
          const engine = current.engines.find((item) => item.id === engineId);
          if (!engine) {
            sendJson(res, 400, { ok: false, error: 'unknown engine' });
            return;
          }
          if (!engine.plugin.installed) {
            sendJson(res, 409, {
              ok: false,
              error: engineId === 'unity' ? '未安装 Unity MCP 插件' : '插件未安装',
            });
            return;
          }

          let change;
          try {
            if (engine.plugin.kind === 'bundle') {
              change = await manager.setBundleEnabled(engine.plugin.name, enabled);
            } else if (engine.plugin.kind === 'plugin') {
              change = await manager.setPluginEnabled(engine.plugin.entryId, enabled);
            } else {
              sendJson(res, 409, { ok: false, error: '该引擎没有可切换的插件' });
              return;
            }
          } catch (err) {
            sendJson(res, 500, { ok: false, error: String((err && err.message) || err) });
            return;
          }

          cached = null;
          const summary = changeSummary(change);
          const ok = Boolean(summary && summary.application !== 'failed');
          sendJson(res, ok ? 200 : 500, {
            ok,
            engine: engineId,
            enabled,
            application: summary?.application || null,
            changed: summary?.changed || false,
            restartReason: summary?.restartReason || null,
            warnings: summary?.warnings || [],
            error: ok ? null : (summary?.error?.code || 'failed'),
            result: summary,
          });
        },
      });

      return () => {
        stateRoute();
        setRoute();
      };
    });
  });
}
