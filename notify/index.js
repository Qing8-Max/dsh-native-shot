import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { admit } from '../helpers/admission.js';

/**
 * 桌面通知（并入 dsh-native-shot）。
 *
 * 只在「顶层用户主会话」提醒：
 *   - 主会话真正最终回复完成（agent/turn-stopping 且没有仍在运行的下级子代理）
 *   - 主会话需要你选择（user-questions/request）
 *   - 主会话需要你审批（approval/request）
 *   - 主会话任务出错（agent/error）
 *
 * 子代理（origin=subagent）与侧会话（origin=side）一律不提醒；主代理委派子代理后
 * 等待结果的中间 turn-stopping 也会跳过，直到没有活跃下级子代理后的最终停止。
 * 用户重新分支出来的 rewind 会话仍算主会话（侧栏可见，是用户自己在用的对话）。
 *
 * DSH 窗口在前台时**不弹**（避免打扰），此刻你在看别的窗口才提醒。
 * 弹窗由 helpers/notify-toast.ps1 完成（托盘气泡 + 提示音），不依赖任何模块。
 *
 * 状态：$DSH_HOME/storages/dsh-notify/state.json
 *   { "enabled": true, "silent": false, "lastAt": 0 }
 */

const PKG_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const TOAST_SCRIPT = path.join(PKG_ROOT, 'helpers', 'notify-toast.ps1');

/** 同一个会话同一类提醒的最小间隔，避免连续步骤刷屏。 */
const DEDUP_MS = 15_000;

/**
 * 主代理停止后等待一小会儿再确认没有新注册/刚转为 running 的下级子代理。
 * 只影响通知延迟，不阻塞 agent/turn-stopping（监听器不返回 Promise）。
 */
const SETTLE_MS = 300;

const KIND_LABEL = {
  done: '回复完成',
  question: '需要你选择',
  approval: '需要审批',
  error: '任务出错',
};

/** 通知种类 -> 气泡图标与提示音档位（三档声音不同）。 */
const KIND_SOUND = {
  done: 'done',
  question: 'attention',
  approval: 'attention',
  error: 'error',
  all: 'all',
};

function homeDir() {
  return process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
}
function storeDir() {
  return path.join(homeDir(), 'storages', 'dsh-notify');
}
function storeFile() {
  return path.join(storeDir(), 'state.json');
}
function logFile() {
  return path.join(storeDir(), 'requests.log');
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function shortId(value) {
  const text = String(value || '');
  return text.length > 8 ? text.slice(-8) : text;
}

/** 取会话 header，兼容 Session / Agent / 测试里直接传 header 的结构。 */
export function sessionHeaderOf(session) {
  if (!session || typeof session !== 'object') return undefined;
  if (session.header && typeof session.header === 'object') return session.header;
  if (session.session && typeof session.session === 'object') {
    if (session.session.header && typeof session.session.header === 'object') return session.session.header;
  }
  if (
    typeof session.id === 'string' &&
    (session.type === 'session' ||
      'origin' in session ||
      'parentSession' in session ||
      'delegationDepth' in session ||
      'createdAt' in session)
  ) {
    return session;
  }
  return undefined;
}

function sessionFromAgent(agent) {
  if (!agent || typeof agent !== 'object') return undefined;
  if (agent.session && typeof agent.session === 'object') return agent.session;
  if (agent.header && typeof agent.header === 'object') return agent;
  if (typeof agent.id === 'string' && ('origin' in agent || 'parentSession' in agent || 'delegationDepth' in agent || agent.type === 'session')) {
    return agent;
  }
  return undefined;
}

/**
 * 是否是非顶层/后台会话。
 *
 * DSH 真实 schema（session header v4）：
 *   - 主会话：delegationDepth: 0，没有 origin / parentSession；
 *   - 子代理：origin: 'subagent' + parentSession + delegationDepth >= 1；
 *   - 侧会话：origin: 'side'；
 *   - 用户重新分支：origin: 'rewind'，侧栏可见（仍按主会话处理）。
 * 为兼容旧数据或字段缺失，缺少 origin 时用 parentSession / delegationDepth 兜底。
 */
export function isBackgroundSession(session) {
  const header = sessionHeaderOf(session);
  if (!header) return false;
  const origin = header.origin;
  if (origin === 'subagent' || origin === 'side') return true;
  if (typeof header.delegationDepth === 'number' && Number.isFinite(header.delegationDepth) && header.delegationDepth > 0) {
    return true;
  }
  if (origin !== 'rewind' && typeof header.parentSession === 'string' && header.parentSession.length > 0) {
    return true;
  }
  return false;
}

export function sessionIdOf(agent) {
  if (!agent) return '';
  if (typeof agent === 'string') return agent;
  const session = sessionFromAgent(agent);
  const header = sessionHeaderOf(session || agent);
  if (header && typeof header.id === 'string' && header.id) return header.id;
  if (typeof agent.id === 'string' && agent.id) return agent.id;
  return '';
}

/** 某个 live agent 是否在给定根会话的委派链下。 */
export function isDescendantAgent(agent, rootId, agentsById) {
  if (!agent || !rootId) return false;
  const seen = new Set();
  let header = sessionHeaderOf(agent);
  while (header) {
    const parent = header.parentSession;
    if (typeof parent !== 'string' || !parent) return false;
    if (parent === rootId) return true;
    if (seen.has(parent)) return false;
    seen.add(parent);
    const parentAgent = agentsById && typeof agentsById.get === 'function' ? agentsById.get(parent) : undefined;
    header = parentAgent ? sessionHeaderOf(parentAgent) : undefined;
  }
  return false;
}

/** 通过 agents 服务列出仍在运行的下级子代理；服务不可用时返回 null。 */
export function runningDescendants(ctx, sessionId) {
  try {
    const agents = ctx && typeof ctx.get === 'function' ? ctx.get('agents') : undefined;
    if (!agents || typeof agents.list !== 'function') return null;
    const list = agents.list();
    if (!Array.isArray(list)) return null;
    const byId = new Map();
    for (const agent of list) {
      const id = sessionIdOf(agent);
      if (id) byId.set(id, agent);
    }
    return list.filter((agent) => {
      if (!agent || agent.status !== 'running') return false;
      const id = sessionIdOf(agent);
      if (!id || id === sessionId) return false;
      return isDescendantAgent(agent, sessionId, byId);
    });
  } catch {
    return null;
  }
}

/**
 * 兜底：通过 subagents 服务读目录（含 persisted catalog）列出后代，
 * 再用 agents.get(id).status 判断是否 running。不可用/失败时返回 null。
 */
export async function runningDescendantsViaService(ctx, agent, sessionId) {
  try {
    const subagents = ctx && typeof ctx.get === 'function' ? ctx.get('subagents') : undefined;
    if (!subagents || typeof subagents.listDescendants !== 'function') return null;
    let rootId = sessionId;
    if (agent && typeof subagents.rootOf === 'function') {
      try {
        const root = subagents.rootOf(agent);
        if (root && typeof root.id === 'string' && root.id) rootId = root.id;
      } catch {
        /* 用 sessionId 兜底 */
      }
    }
    let entries;
    try {
      entries = await subagents.listDescendants(rootId);
    } catch (error) {
      if (rootId === sessionId) throw error;
      entries = await subagents.listDescendants(sessionId);
    }
    const agents = ctx.get('agents');
    const get = agents && typeof agents.get === 'function' ? (id) => agents.get(id) : () => undefined;
    return (Array.isArray(entries) ? entries : []).filter((entry) => entry && entry.id && get(entry.id)?.status === 'running');
  } catch {
    return null;
  }
}

/** 两路探测（in-memory 父子链 + subagents 目录）合并，返回仍在运行的下级子代理 id。 */
async function activeDescendantIds(ctx, agent, sessionId) {
  const ids = new Set();
  const live = runningDescendants(ctx, sessionId);
  for (const item of live || []) {
    const id = sessionIdOf(item);
    if (id) ids.add(id);
  }
  const viaService = await runningDescendantsViaService(ctx, agent, sessionId);
  for (const item of viaService || []) {
    if (item && item.id) ids.add(String(item.id));
  }
  return [...ids];
}

/**
 * 创建一个通知运行时。apply 使用默认实现；测试可注入 toast/now/settleMs。
 */
export function createNotifyRuntime(options = {}) {
  const now = typeof options.now === 'function' ? options.now : Date.now;
  const toastImpl = typeof options.toast === 'function' ? options.toast : null;
  const settleMs =
    typeof options.settleMs === 'number' && Number.isFinite(options.settleMs) && options.settleMs >= 0
      ? options.settleMs
      : SETTLE_MS;

  let config = load();
  /** `${sessionId}|${kind}` -> 上次提醒时间 */
  const lastFired = new Map();
  const diag = { fired: 0, skipped: 0, failed: 0, lastError: null, lastAt: 0 };

  function load() {
    try {
      const parsed = JSON.parse(fs.readFileSync(storeFile(), 'utf8'));
      if (parsed && typeof parsed === 'object') {
        return {
          enabled: parsed.enabled !== false,
          silent: Boolean(parsed.silent),
        };
      }
    } catch {
      /* 用默认值 */
    }
    return { enabled: true, silent: false };
  }

  function save() {
    try {
      fs.mkdirSync(storeDir(), { recursive: true });
      fs.writeFileSync(storeFile(), JSON.stringify(config, null, 2), 'utf8');
    } catch {
      /* 存储失败不影响提醒 */
    }
  }

  function logEvent(entry) {
    try {
      fs.mkdirSync(storeDir(), { recursive: true });
      fs.appendFileSync(logFile(), JSON.stringify({ t: now(), ...entry }) + '\n', 'utf8');
      const stat = fs.statSync(logFile());
      if (stat.size > 128 * 1024) {
        const lines = fs.readFileSync(logFile(), 'utf8').trim().split('\n').slice(-200);
        fs.writeFileSync(logFile(), lines.join('\n') + '\n', 'utf8');
      }
    } catch {
      /* 日志失败不影响功能 */
    }
  }

  function sessionOf(ctx, sessionId) {
    try {
      const sessions = ctx.get('sessions');
      return sessions && typeof sessions.get === 'function' ? sessions.get(sessionId) : undefined;
    } catch {
      return undefined;
    }
  }

  /** 会话标题：拿得到就带上，拿不到只放短 id。 */
  function sessionLabel(ctx, sessionId) {
    try {
      const session = sessionOf(ctx, sessionId);
      if (!session) return '会话 ' + shortId(sessionId);
      const titles = ctx.get('sessionTitle');
      const snapshot = titles && typeof titles.get === 'function' ? titles.get(session) : undefined;
      const title = snapshot && (snapshot.title || snapshot.text);
      return title ? String(title) : '会话 ' + shortId(sessionId);
    } catch {
      return '会话 ' + shortId(sessionId);
    }
  }

  function fireToast(title, text, kind, force) {
    if (toastImpl) {
      return Promise.resolve(
        toastImpl({
          title,
          text,
          kind,
          force: Boolean(force),
          silent: Boolean(config.silent),
        }),
      ).catch((error) => ({
        ok: false,
        suppressed: false,
        error: String((error && error.message) || error).slice(0, 300),
      }));
    }
    return new Promise((resolve) => {
      const args = [
        '-NoProfile',
        '-NonInteractive',
        '-ExecutionPolicy',
        'Bypass',
        '-File',
        TOAST_SCRIPT,
        '-Title',
        String(title).slice(0, 120),
        '-Text',
        String(text).slice(0, 300),
        '-Kind',
        KIND_SOUND[kind] || 'done',
      ];
      if (force) args.push('-Force');
      if (config.silent) args.push('-Silent');
      execFile('powershell.exe', args, { windowsHide: true, timeout: 20_000 }, (err, stdout, stderr) => {
        if (err) {
          diag.failed += 1;
          diag.lastError = String(stderr || err.message || err).trim().slice(0, 300);
          logEvent({ kind: 'toast-failed', error: diag.lastError });
          resolve({ ok: false, suppressed: false, error: diag.lastError });
          return;
        }
        const out = String(stdout || '').trim();
        const suppressed = out.includes('SUPPRESSED');
        logEvent({ kind: suppressed ? 'toast-suppressed' : 'toast-shown', title, out: out.slice(0, 120) });
        resolve({ ok: true, suppressed });
      });
    });
  }

  /** 真正发一条提醒。sessionId + kind 相同且太密就跳过；后台/下级会话一律跳过。 */
  async function notify(ctx, sessionId, kind, detail, extra = {}) {
    if (!config.enabled) {
      diag.skipped += 1;
      return { ok: false, skipped: 'disabled' };
    }
    const session = extra.session || sessionFromAgent(extra.agent) || sessionOf(ctx, sessionId);
    if (isBackgroundSession(session)) {
      diag.skipped += 1;
      logEvent({ kind: 'skip', kind2: kind, sessionId, reason: 'background-session' });
      return { ok: false, skipped: 'background-session' };
    }
    const key = String(sessionId || '') + '|' + kind;
    const at = now();
    const previous = lastFired.get(key) || 0;
    if (at - previous < DEDUP_MS) {
      diag.skipped += 1;
      logEvent({ kind: 'dedup', kind2: kind, sessionId });
      return { ok: false, skipped: 'dedup' };
    }
    lastFired.set(key, at);
    diag.lastAt = at;
    const label = KIND_LABEL[kind] || kind;
    const title = 'DeepSeek Harness · ' + label;
    const text = detail ? String(detail).slice(0, 200) : sessionLabel(ctx, sessionId);
    logEvent({ kind: 'notify', kind2: kind, sessionId, text });
    const result = await fireToast(title, text, kind);
    if (result && result.ok && !result.suppressed) diag.fired += 1;
    return result || { ok: false };
  }

  function skipDone(sessionId, reason, extra = {}) {
    diag.skipped += 1;
    logEvent({ kind: 'skip', kind2: 'done', sessionId, reason, ...extra });
    return { ok: false, skipped: reason };
  }

  /**
   * 主会话回复完成：跳过「已委派子代理、正在等结果」的中间 turn-stopping。
   * 双检：停止瞬间探测一次；短暂等待后再探测一次（防子代理刚注册的竞态）。
   */
  async function handleTurnStopping(ctx, agent) {
    const sessionId = sessionIdOf(agent);
    const eventSession = sessionFromAgent(agent) || sessionOf(ctx, sessionId);
    if (isBackgroundSession(eventSession)) {
      return skipDone(sessionId, 'background-session');
    }
    if (!config.enabled) {
      diag.skipped += 1;
      return { ok: false, skipped: 'disabled' };
    }
    let running = await activeDescendantIds(ctx, agent, sessionId);
    if (running.length > 0) {
      return skipDone(sessionId, 'active-subagents', { running: running.length });
    }
    if (settleMs > 0) {
      await sleep(settleMs);
      if (isBackgroundSession(eventSession)) {
        return skipDone(sessionId, 'background-session');
      }
      running = await activeDescendantIds(ctx, agent, sessionId);
      if (running.length > 0) {
        return skipDone(sessionId, 'active-subagents', { running: running.length });
      }
    }
    return notify(ctx, sessionId, 'done', undefined, { session: eventSession, agent });
  }

  function handleQuestion(ctx, request) {
    const agent = request && (request.agent || request);
    return notify(ctx, sessionIdOf(agent), 'question', '有个问题等你回答', {
      agent,
      session: sessionFromAgent(agent) || sessionOf(ctx, sessionIdOf(agent)),
    });
  }

  function handleApproval(ctx, request) {
    const agent = request && (request.agent || request);
    const what = request && (request.title || request.toolName || request.reason);
    return notify(ctx, sessionIdOf(agent), 'approval', what ? '等待审批：' + what : '有操作等你审批', {
      agent,
      session: sessionFromAgent(agent) || sessionOf(ctx, sessionIdOf(agent)),
    });
  }

  function handleError(ctx, payload) {
    const agent = payload && payload.agent;
    const error = payload && payload.error;
    const message = error && (error.message || error.code) ? String(error.message || error.code) : '本轮执行出错';
    return notify(ctx, sessionIdOf(agent), 'error', message, {
      agent,
      session: sessionFromAgent(agent) || sessionOf(ctx, sessionIdOf(agent)),
    });
  }

  function snapshot() {
    return {
      ready: true,
      enabled: config.enabled,
      silent: config.silent,
      fired: diag.fired,
      skipped: diag.skipped,
      failed: diag.failed,
      lastAt: diag.lastAt,
      error: diag.lastError,
      script: TOAST_SCRIPT,
      available: fs.existsSync(TOAST_SCRIPT),
    };
  }

  function apply(ctx) {
    config = load();

    // 1) 回复完成
    ctx.effect(() =>
      ctx.on('agent/turn-stopping', (payload) => {
        const agent = payload && payload.agent;
        handleTurnStopping(ctx, agent).catch(() => {});
      }),
    );

    // 2) 需要你选择：waterfall，提醒之后立刻把调用交回原流程
    ctx.effect(() =>
      ctx.on('user-questions/request', (request, next) => {
        handleQuestion(ctx, request).catch(() => {});
        return next();
      }),
    );

    // 3) 需要审批
    ctx.effect(() =>
      ctx.on('approval/request', (request, next) => {
        handleApproval(ctx, request).catch(() => {});
        return next();
      }),
    );

    // 4) 出错
    ctx.effect(() =>
      ctx.on('agent/error', (payload) => {
        handleError(ctx, payload).catch(() => {});
      }),
    );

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

        const state = c.webServer.register({
          kind: 'exact',
          path: '/dsh-notify/state',
          auth: 'required',
          handler: async (req, res) => {
            if (rejectedByHost(req, res)) return;
            sendJson(res, 200, snapshot());
          },
        });

        const set = c.webServer.register({
          kind: 'exact',
          path: '/dsh-notify/set',
          auth: 'required',
          handler: async (req, res) => {
            if (rejectedByHost(req, res)) return;
            if (req.method !== 'POST') {
              sendJson(res, 405, { error: 'POST only' });
              return;
            }
            const body = await readJsonBody(req);
            if (typeof body.enabled === 'boolean') config.enabled = body.enabled;
            if (typeof body.silent === 'boolean') config.silent = body.silent;
            save();
            logEvent({ kind: 'set', enabled: config.enabled, silent: config.silent });
            sendJson(res, 200, Object.assign(snapshot(), { ok: true }));
          },
        });

        /**
         * 测试通知：不带 kind 时轮流用三档声音（回复/待办/错误），方便对比。
         */
        let testCursor = 0;
        const TEST_ORDER = ['done', 'attention', 'error'];

        const test = c.webServer.register({
          kind: 'exact',
          path: '/dsh-notify/test',
          auth: 'required',
          handler: async (req, res) => {
            if (rejectedByHost(req, res)) return;
            let kind = '';
            if (req.method === 'POST') {
              const body = await readJsonBody(req);
              kind = String(body.kind || '');
            }
            if (!TEST_ORDER.includes(kind)) {
              kind = TEST_ORDER[testCursor % TEST_ORDER.length];
              testCursor += 1;
            }
            const result = await fireToast(
              'DeepSeek Harness · 试听三档',
              config.silent ? '静音模式：只弹通知，不出声' : '依次播放：回复完成 → 等待你操作 → 执行失败',
              'all',
              true,
            );
            sendJson(res, 200, Object.assign(snapshot(), result, { kind: 'all', total: TEST_ORDER.length }));
          },
        });

        return () => {
          state();
          set();
          test();
          lastFired.clear();
        };
      });
    });
  }

  return {
    apply,
    notify,
    handleTurnStopping,
    handleQuestion,
    handleApproval,
    handleError,
    snapshot,
  };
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

export function apply(ctx, options) {
  const runtime = createNotifyRuntime(options && typeof options === 'object' ? options : {});
  runtime.apply(ctx);
}
