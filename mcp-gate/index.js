import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { admit } from '../helpers/admission.js';

/**
 * MCP 工具开关（并入 dsh-native-shot）。
 *
 * 为什么需要：MCP 服务器注册的工具 schema **每一轮请求都要带**，跟是否调用无关。
 * Godot 43 个工具约 3.3 万 token，Blender 9 个约 4 千 token。开着就是每轮都付。
 *
 * 做法（不切 bundle、不重启任何东西）：
 *   `agent.ctx.tools.restrict({ deny: 工具名 })` 只隐藏**那个会话**的工具声明，
 *   schema 展示、查找、执行一起对齐；MCP 进程照常连着，别的会话不受影响。
 *
 * 策略（1.18.0）：game 主会话是协调者，不直接操作引擎 → auto 下不显示任何 MCP；
 * game-programmer → 仅 Godot；game-artist → 仅 Blender；可选的 game-tech-artist（小而紧的
 * Blender↔Godot 技术美术闭环）→ Godot+Blender；Unity/UE 程序员骨架角色当前显式无 MCP
 * （Unity 尚未安装 MCP，不猜工具名）；Epic 原生 Unreal MCP 映射给 game-ue-programmer 与
 * game-ue-tech-artist（后者还映射 Blender）；game-qa 仅映射 Godot 用于测试；
 * 其它预设（含 discuss、swe、内置预设与未知/尚未解析出的预设）→ 都不显示。
 * 1.14.0：界面底部 composer dock 的 Godot/Blender 手动开关已从 client.js 移除（不再挂载
 * dsh-dev-modes-mcp 插槽，也没有开关命令）。自动角色映射是唯一用户可见行为；内部 state /
 * on-off 覆盖与旧 HTTP 路由仅为兼容/测试保留，不再有 UI 或命令入口。
 * 状态：$DSH_HOME/storages/dsh-mcp-gate/state.json
 *   { "<sessionId>": { "godot": "auto|on|off", "blender": "auto|on|off" } }
 */

const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const STORE_DIR = path.join(HOME, 'storages', 'dsh-mcp-gate');
const STORE_FILE = path.join(STORE_DIR, 'state.json');
const LOG_FILE = path.join(STORE_DIR, 'requests.log');

/** 旧版（只做 Godot 时）的状态文件，首次加载时迁移过来。 */
const LEGACY_FILE = path.join(HOME, 'storages', 'dsh-godot-mcp', 'state.json');

/**
 * 角色 → 在 auto 模式下可见的 MCP 服务器集合。只列白名单；未登记的预设（含
 * discuss、内置预设、null 和解析失败的未知值）在 auto 下不允许任何 MCP 服务器。
 */
export const PRESET_MCP_SERVERS = Object.freeze({
  'game-programmer': Object.freeze(['godot']),
  'game-artist': Object.freeze(['blender']),
  'game-tech-artist': Object.freeze(['godot', 'blender']),
  // Unity scaffold: editor/MCP not installed yet; intentionally empty.
  'game-unity-programmer': Object.freeze([]),
  // 1.15.0: Epic native Unreal MCP is mapped to the UE programmer role only.
  'game-ue-programmer': Object.freeze(['unreal']),
  // 1.18.0: independent QA tests Godot projects (test subset enforced by preset-tools allowlist).
  'game-qa': Object.freeze(['godot']),
  // 1.18.0: small Blender <-> Unreal technical-art loop uses both Blender + native Unreal MCP.
  'game-ue-tech-artist': Object.freeze(['blender', 'unreal']),
});

/** 某预设按角色允许的 MCP 服务器 id 列表；未知预设返回空数组。 */
export function mcpServersFor(preset) {
  if (typeof preset !== 'string' || !Object.prototype.hasOwnProperty.call(PRESET_MCP_SERVERS, preset)) return [];
  return PRESET_MCP_SERVERS[preset];
}

const MODES = new Set(['auto', 'on', 'off']);

/**
 * 受 mcp-gate 管理的 MCP 服务器。`fallback` 是 `mcpManager.list()` 读不到工具名时的兜底名单；
 * `deny` 接受任何名字，列多了也无害。
 */
const SERVERS = [
  {
    id: 'godot',
    label: 'Godot 工具',
    bundle: '@local/godot-mcp',
    tokenHint: '≈3.3 万 token/轮',
    // MCP tools register with the mcp__<server>__ prefix; names without it
    // never match the real tools and the restriction silently does nothing.
    fallback: [
      'mcp__godot__launch_editor', 'mcp__godot__run_project', 'mcp__godot__switch_project',
      'mcp__godot__get_debug_output', 'mcp__godot__stop_project', 'mcp__godot__take_screenshot',
      'mcp__godot__simulate_input', 'mcp__godot__get_ui_elements', 'mcp__godot__run_script',
      'mcp__godot__render_movie', 'mcp__godot__list_autoloads', 'mcp__godot__add_autoload',
      'mcp__godot__remove_autoload', 'mcp__godot__update_autoload', 'mcp__godot__list_projects',
      'mcp__godot__check_project', 'mcp__godot__get_project_files', 'mcp__godot__search_project',
      'mcp__godot__get_scene_dependencies', 'mcp__godot__get_project_settings',
      'mcp__godot__set_project_setting', 'mcp__godot__create_scene', 'mcp__godot__add_node',
      'mcp__godot__load_sprite', 'mcp__godot__save_scene', 'mcp__godot__export_mesh_library',
      'mcp__godot__batch_scene_operations', 'mcp__godot__create_resource',
      'mcp__godot__set_resource_properties', 'mcp__godot__delete_nodes',
      'mcp__godot__set_node_properties', 'mcp__godot__get_node_properties',
      'mcp__godot__attach_script', 'mcp__godot__get_scene_tree', 'mcp__godot__duplicate_node',
      'mcp__godot__move_nodes', 'mcp__godot__get_node_signals', 'mcp__godot__connect_signal',
      'mcp__godot__disconnect_signal', 'mcp__godot__profile_project',
      'mcp__godot__start_profiler', 'mcp__godot__stop_profiler', 'mcp__godot__validate',
    ],
  },
  {
    id: 'blender',
    label: 'Blender 工具',
    bundle: 'dsh-blender-mcp-bridge',
    tokenHint: '≈4 千 token/轮',
    fallback: [
      'blender_mcp_capture',
      'blender_mcp_exec',
      'blender_mcp_helper',
      'blender_mcp_helpers',
      'blender_mcp_inspect',
      'blender_mcp_render',
      'blender_mcp_render_status',
      'blender_mcp_snapshot',
      'blender_mcp_status',
    ],
  },
  {
    id: 'unreal',
    label: 'Unreal 原生 MCP',
    bundle: '@deepseek-ai/dsh-mcp-client (streamable-http 127.0.0.1:8000/mcp)',
    tokenHint: '4 个元工具（list/describe/call）',
    // Only the 4 names verified from the live Epic native MCP tools/list.
    // Do not add guessed Unreal tool names here.
    fallback: [
      'mcp__unreal__list_toolsets',
      'mcp__unreal__describe_toolsets',
      'mcp__unreal__describe_tools',
      'mcp__unreal__call_tool',
    ],
  },
];

const diag = {
  presetError: null,
  restrictError: null,
  agents: 0,
  restricted: 0,
};

let store = {};

/** `${agentId}|${serverId}` -> disposer */
const restrictions = new Map();
/** agentId -> 该 agent 的 scope（带 tools 服务） */
const scopes = new Map();

function load() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object') return parsed;
  } catch {
    /* 没有就试旧文件 */
  }
  try {
    const legacy = JSON.parse(fs.readFileSync(LEGACY_FILE, 'utf8'));
    const migrated = {};
    for (const [sessionId, value] of Object.entries(legacy || {})) {
      if (value && typeof value.mode === 'string') migrated[sessionId] = { godot: value.mode };
      else if (value && typeof value === 'object') migrated[sessionId] = value;
    }
    return migrated;
  } catch {
    return {};
  }
}

function save() {
  try {
    fs.mkdirSync(STORE_DIR, { recursive: true });
    fs.writeFileSync(STORE_FILE, JSON.stringify(store, null, 2), 'utf8');
  } catch {
    /* 存储失败不影响功能 */
  }
}

function logEvent(entry) {
  try {
    fs.mkdirSync(STORE_DIR, { recursive: true });
    fs.appendFileSync(LOG_FILE, JSON.stringify({ t: Date.now(), ...entry }) + '\n', 'utf8');
    const stat = fs.statSync(LOG_FILE);
    if (stat.size > 200 * 1024) {
      const lines = fs.readFileSync(LOG_FILE, 'utf8').trim().split('\n').slice(-200);
      fs.writeFileSync(LOG_FILE, lines.join('\n') + '\n', 'utf8');
    }
  } catch {
    /* 日志失败不影响功能 */
  }
}

function modeOf(sessionId, serverId) {
  if (!sessionId) return 'auto';
  const hit = store[sessionId];
  const mode = hit && hit[serverId];
  return MODES.has(mode) ? mode : 'auto';
}

function setMode(sessionId, serverId, mode) {
  if (!sessionId || !MODES.has(mode)) return;
  const current = store[sessionId] && typeof store[sessionId] === 'object' ? store[sessionId] : {};
  store[sessionId] = Object.assign({}, current, { [serverId]: mode, updatedAt: Date.now() });
  save();
}

/** 读会话预设：优先 agentPresets，退化到会话头。 */
export function presetOf(ctx, sessionId) {
  if (!sessionId) return null;
  try {
    const sessions = ctx.get('sessions');
    const session = sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined;
    if (!session) return null;
    const presets = ctx.get('agentPresets');
    if (presets && typeof presets.presetForSession === 'function') {
      const recorded = presets.presetForSession(session);
      if (recorded) return recorded;
    }
    return (session.header && session.header.agentPreset) || null;
  } catch (err) {
    diag.presetError = String((err && err.message) || err);
    return null;
  }
}

/** 纯函数：给定模式与预设，算这个会话该不该看到这些工具。 */
export function desiredFor(mode, preset, serverId) {
  if (mode === 'on') return true;
  if (mode === 'off') return false;
  const allowed = mcpServersFor(preset);
  if (typeof serverId === 'string' && serverId) return allowed.includes(serverId);
  return allowed.length > 0;
}

/** 尽量从 MCP 管理器读真实工具名，读不到用兜底名单。 */
function toolNames(ctx, server) {
  try {
    const manager = ctx.get('mcpManager');
    const servers = manager && typeof manager.list === 'function' ? manager.list() : null;
    for (const entry of servers || []) {
      const name = String(entry && (entry.name || entry.serverName || entry.id) || '').toLowerCase();
      if (!name.includes(server.id)) continue;
      const tools = entry.tools || entry.toolNames || [];
      const names = tools
        .map((tool) => (typeof tool === 'string' ? tool : tool && tool.name))
        .filter((tool) => typeof tool === 'string' && tool);
      if (names.length) return { names, source: 'mcpManager:' + name };
    }
  } catch (err) {
    diag.restrictError = String((err && err.message) || err);
  }
  return { names: server.fallback, source: 'fallback' };
}

/** 让某个会话在某组工具上的状态与目标一致。幂等。 */
function syncAgent(ctx, sessionId, server, reason) {
  const scope = scopes.get(sessionId);
  if (!scope) return;
  const key = sessionId + '|' + server.id;
  const preset = presetOf(ctx, sessionId);
  const mode = modeOf(sessionId, server.id);
  const want = desiredFor(mode, preset, server.id);
  const active = restrictions.get(key);

  if (want && active) {
    try {
      active();
    } catch {
      /* 已经失效就算了 */
    }
    restrictions.delete(key);
    diag.restricted = restrictions.size;
    logEvent({ kind: 'show', server: server.id, reason, sessionId, preset, mode });
    return;
  }
  if (!want && !active) {
    const tools = scope.tools;
    if (!tools || typeof tools.restrict !== 'function') {
      logEvent({ kind: 'skip', server: server.id, reason: 'no-tools-service', sessionId });
      return;
    }
    const { names, source } = toolNames(ctx, server);
    try {
      const disposer = tools.restrict({ deny: names });
      restrictions.set(key, disposer);
      diag.restricted = restrictions.size;
      diag.restrictError = null;
      logEvent({ kind: 'hide', server: server.id, reason, sessionId, preset, mode, count: names.length, source });
    } catch (err) {
      diag.restrictError = String((err && err.message) || err);
      logEvent({ kind: 'restrict-failed', server: server.id, sessionId, error: diag.restrictError });
    }
  }
}

function syncAll(ctx, sessionId, reason) {
  for (const server of SERVERS) syncAgent(ctx, sessionId, server, reason);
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

export function apply(ctx) {
  store = load();

  ctx.effect(() =>
    ctx.on('agent/created', function (payload) {
      const agent = (payload && payload.agent) || payload;
      const id = agent && (agent.id || agent);
      if (!id) return;
      const scope = this && this.tools ? this : agent.ctx;
      if (!scope) {
        logEvent({ kind: 'no-scope', sessionId: String(id) });
        return;
      }
      scopes.set(String(id), scope);
      diag.agents = scopes.size;
      syncAll(ctx, String(id), 'session-created');
    }),
  );

  ctx.effect(() =>
    ctx.on('api-session/activity', (sessionId) => {
      if (typeof sessionId === 'string' && sessionId) syncAll(ctx, sessionId, 'activity');
    }),
  );

  // 子代理由 dsh-subagent 在 setup 阶段追加 agent-preset/selected；通常 agent/created
  // 时已能读到，但若投影/会话头尚未可见，created 会按“未知预设”先全部隐藏。
  // agent/status(running) 时重读预设并重新同步：角色变为已知后解除不该隐藏的服务器，
  // 预设变化时也在隐藏/显示之间迁移。未知预设仍按 auto=false 处理，绝不误放行。
  ctx.effect(() =>
    ctx.on('agent/status', function (payload) {
      const agent = payload && payload.agent;
      const id = agent && (agent.id || agent);
      if (!agent || !id) return;
      const key = String(id);
      if (!scopes.has(key) && agent.ctx && agent.ctx.tools) {
        scopes.set(key, agent.ctx);
        diag.agents = scopes.size;
      }
      if (payload.status === 'running' && scopes.has(key)) syncAll(ctx, key, 'turn-start');
    }),
  );

  ctx.effect(() =>
    ctx.on('agent-preset/selected', function (sessionId) {
      const id = typeof sessionId === 'string' ? sessionId : String(sessionId || '');
      if (id && scopes.has(id)) syncAll(ctx, id, 'preset-selected');
    }),
  );

  ctx.inject(['agents'], (c) => {
    try {
      const live = c.agents.list() || [];
      diag.agents = live.length;
      for (const agent of live) {
        const id = agent && (agent.id || agent);
        if (!id) continue;
        if (agent && agent.ctx && agent.ctx.tools) {
          scopes.set(String(id), agent.ctx);
          syncAll(ctx, String(id), 'startup');
        }
      }
    } catch (err) {
      diag.presetError = String((err && err.message) || err);
    }
  });

  ctx.inject(['webServer'], (c) => {
    c.effect(() => {
      const sendJson = (res, status, obj) => {
        res.writeHead(status, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store',
        });
        res.end(JSON.stringify(obj));
      };

      /** 宿主认证：0.2 用 connection.requestRejection，0.3 改用路由 auth，细节见 admission.js。 */
      const rejectedByHost = (req, res) => {
        const denied = admit(c, req);
        if (!denied) return false;
        sendJson(res, denied.status, { error: denied.error });
        return true;
      };

      const snapshot = (sessionId) => {
        const preset = presetOf(c, sessionId);
        const liveSession = sessionId ? c.get('sessions')?.get(sessionId) : undefined;
        return {
          sessionId: sessionId || null,
          preset,
          // 新会话在发出第一条消息前没有 Agent/scope，但会话本身已经存在；
          // 此时也允许显示开关并把选择存下来，等 Agent 创建后再套用。
          ready: Boolean(sessionId) && (scopes.has(sessionId) || Boolean(liveSession)),
          agents: scopes.size,
          error: diag.restrictError || diag.presetError || null,
          servers: SERVERS.map((server) => {
            const mode = modeOf(sessionId, server.id);
            return {
              id: server.id,
              label: server.label,
              bundle: server.bundle,
              hint: server.tokenHint,
              mode,
              enabled: !restrictions.has(sessionId + '|' + server.id),
              desired: desiredFor(mode, preset, server.id),
            };
          }),
        };
      };

      const state = c.webServer.register({
        kind: 'exact',
        path: '/dsh-mcp-gate/state',
        auth: 'required',
        handler: async (req, res) => {
          if (rejectedByHost(req, res)) return;
          const url = new URL(req.url || '/', 'http://127.0.0.1');
          const sessionId = url.searchParams.get('sessionId') || '';
          if (sessionId) syncAll(c, sessionId, 'poll');
          sendJson(res, 200, snapshot(sessionId));
        },
      });

      const set = c.webServer.register({
        kind: 'exact',
        path: '/dsh-mcp-gate/set',
        auth: 'required',
        handler: async (req, res) => {
          if (rejectedByHost(req, res)) return;
          if (req.method !== 'POST') {
            sendJson(res, 405, { error: 'POST only' });
            return;
          }
          const body = await readJsonBody(req);
          const sessionId = String(body.sessionId || '');
          const serverId = String(body.server || '');
          const mode = String(body.mode || '');
          const server = SERVERS.find((item) => item.id === serverId);
          if (!sessionId) {
            sendJson(res, 400, { error: 'sessionId required' });
            return;
          }
          if (!server) {
            sendJson(res, 400, { error: 'server must be ' + SERVERS.map((item) => item.id).join(' | ') });
            return;
          }
          if (!MODES.has(mode)) {
            sendJson(res, 400, { error: 'mode must be auto | on | off' });
            return;
          }
          setMode(sessionId, server.id, mode);
          logEvent({ kind: 'set', sessionId, server: server.id, mode });
          syncAgent(c, sessionId, server, 'manual');
          sendJson(res, 200, Object.assign(snapshot(sessionId), { ok: true, application: 'applied' }));
        },
      });

      return () => {
        state();
        set();
        for (const disposer of restrictions.values()) {
          try {
            disposer();
          } catch {
            /* ignore */
          }
        }
        restrictions.clear();
        scopes.clear();
      };
    });
  });
}
