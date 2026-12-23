import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { admit } from '../helpers/admission.js';

/**
 * 每个会话独立的「静默运行」开关（并入 dsh-native-shot）。
 *
 * 静默（默认）：启动任何 GUI 都必须立刻挪到屏幕外，不挡用户、不抢焦点。
 * 可见：用户允许窗口出现在前台。
 *
 * 存储：$DSH_HOME/storages/dsh-quiet-run/state.json
 *   { "<sessionId>": { "quiet": true, "updatedAt": 1700000000000 } }
 */

const HOME = process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
const STORE_DIR = path.join(HOME, 'storages', 'dsh-quiet-run');
const STORE_FILE = path.join(STORE_DIR, 'state.json');
const LOG_FILE = path.join(STORE_DIR, 'requests.log');

/** 记一行请求日志：排查"点了开关但没生效"时，能看清前端到底传了哪个会话。 */
function logRequest(entry) {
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

/** 与包一起分发的窗口搬运脚本（绝对路径，写进规则里让模型直接可用）。 */
const PKG_ROOT = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const HELPER = path.join(PKG_ROOT, 'helpers', 'window-quiet.ps1');
const WATCHER = path.join(PKG_ROOT, 'helpers', 'window-quiet-watch.ps1');
const WATCHER_PID_FILE = path.join(STORE_DIR, 'watcher.pid');
/**
 * 给后台监视器看的标志文件：宿主进程里读不到 web 端口，所以不让 watcher 走 HTTP，
 * 直接由插件在每次读写开关时落一个 { quiet } 文件，watcher 轮询它即可。
 */
const WATCHER_FLAG_FILE = path.join(STORE_DIR, 'watch-flag.json');
const WATCHER_DEBUG_FILE = path.join(STORE_DIR, 'watcher-debug.log');

function appendWatcherDebug(text) {
  try {
    fs.mkdirSync(STORE_DIR, { recursive: true });
    fs.appendFileSync(WATCHER_DEBUG_FILE, `${new Date().toISOString()} ${text}\n`, 'utf8');
  } catch {
    /* ignore */
  }
}

/**
 * 后台监视器该不该动手，由「最后一次明确点开关的会话」决定。
 *
 * 试过两种信号都不对：
 * - 用"这次轮询的会话"：多开窗口时互相覆盖，A 开了静默被 B 盖回关闭。
 * - 用"最近轮询过的任意会话，有一个开着就算数"：A 窗口遗留的开启会强行让
 *   别的窗口也静默，与 B 窗口显示的「可见运行」矛盾。
 * 现在改成只看用户最后一次点开关的那一下——所见即所得。
 */
let lastToggle = null;

/** 依据「最后一次点开关的会话」重算静默状态，并落给后台监视器。 */
function syncWatchFlag() {
  if (!lastToggle) {
    // 还没有人点过：按默认（静默）处理
    writeWatchFlag(null, true);
    return;
  }
  writeWatchFlag(lastToggle, isQuiet(lastToggle));
}

/**
 * 只刷新标志文件的时间戳，保留当前 quiet/sessionId 值。
 *
 * 监视器把超过 30 秒没更新的标志视为「宿主已不在」，超过 10 分钟就自行退出；
 * 而标志原本只在用户点开关时写一次，所以静默跑十分钟后监视器就会失效。
 * 由插件定时续写同一份内容，既不让监视器误判宿主已退出，也不改变"最后一次
 * 点开关的会话说了算"的语义。
 */
function refreshWatchFlag() {
  try {
    const raw = JSON.parse(fs.readFileSync(WATCHER_FLAG_FILE, 'utf8'));
    if (raw && typeof raw === 'object' && typeof raw.quiet === 'boolean') {
      writeWatchFlag(raw.sessionId ?? null, raw.quiet);
      return;
    }
  } catch {
    /* 没有标志文件或内容损坏：下面按默认值重建 */
  }
  writeWatchFlag(lastToggle, lastToggle ? isQuiet(lastToggle) : true);
}

function writeWatchFlag(sessionId, quiet) {
  try {
    fs.mkdirSync(STORE_DIR, { recursive: true });
    fs.writeFileSync(
      WATCHER_FLAG_FILE,
      JSON.stringify({ sessionId: sessionId ?? null, quiet: Boolean(quiet), t: Date.now() }),
      'utf8',
    );
  } catch {
    /* ignore */
  }
}

/**
 * 拉起后台监视器：静默开启时自动把新窗口移出可视区。
 *
 * 为什么要有它：只靠提示词让模型"记得移窗口"不可靠——模型可能没照做、
 * 命令可能失败、执行的人可能根本不是本插件所在的会话。监视器由插件自己
 * 启动，直接读开关状态，不依赖任何模型决策。
 */
function ensureWatcher() {
  try {
    // 已有监视器在跑就复用，避免热重载后堆出一堆进程
    try {
      const existing = parseInt(fs.readFileSync(WATCHER_PID_FILE, 'utf8').trim(), 10);
      if (existing > 0) {
        process.kill(existing, 0);
        return existing;
      }
    } catch {
      /* 没有旧进程或已退出 */
    }

    if (!fs.existsSync(WATCHER)) return null;

    const child = spawn(
      'powershell.exe',
      [
        '-NoProfile',
        '-ExecutionPolicy',
        'Bypass',
        '-WindowStyle',
        'Hidden',
        '-File',
        WATCHER,
        '-FlagFile',
        WATCHER_FLAG_FILE,
      ],
      // 不要 detached：在 Windows 上以 DETACHED_PROCESS 启动的 PowerShell 会
      // 立刻以 0 退出（连脚本第一行都跑不到）。用 hidden + ignore + unref
      // 同样能让宿主退出后监视器继续存活。
      { stdio: 'ignore', windowsHide: true },
    );

    // 启动失败时把原因写下来，否则只能看到一个永远不起作用的开关
    child.on('error', (err) => {
      diag.watcherError = String((err && err.message) || err);
      appendWatcherDebug('spawn error: ' + diag.watcherError);
    });
    child.on('exit', (code) => {
      appendWatcherDebug('cmd launcher exited: ' + code);
    });
    child.unref();
    try {
      fs.mkdirSync(STORE_DIR, { recursive: true });
      fs.writeFileSync(WATCHER_PID_FILE, String(child.pid), 'utf8');
    } catch {
      /* ignore */
    }
    return child.pid;
  } catch (err) {
    noteError('ensureWatcher', err);
    return null;
  }
}

function stopWatcher() {
  try {
    const pid = parseInt(fs.readFileSync(WATCHER_PID_FILE, 'utf8').trim(), 10);
    if (pid > 0) {
      try {
        process.kill(pid);
      } catch {
        /* ignore */
      }
    }
    fs.rmSync(WATCHER_PID_FILE, { force: true });
  } catch {
    /* ignore */
  }
}

const QUIET_RULE = [
  '## 静默运行（本会话已开启）',
  '',
  `不抢焦点、不置顶，不要全屏；优先无窗口方式（headless / batchmode / 纯命令行）。必须启动 GUI 时，立刻移出可视区并确认已隐藏：\`powershell -NoProfile -ExecutionPolicy Bypass -File "${HELPER}" -Action hide -ProcessId <pid>\`（或 \`-Title "<窗口标题片段>"\`）。`,
  '',
  '只有用户明确同意才显示窗口（`-Action show`），用完立即移出；`-Action list` 查可见窗口。藏不掉（如全屏独占窗口）时如实告知用户，不要假装已隐藏。',
].join('\n');

const VISIBLE_RULE = [
  '## 可见运行（用户已明确允许）',
  '',
  '用户已明确同意显示窗口；不要主动抢焦点或置顶，用完立即移出可视区。',
].join('\n');

/** sessionId -> { quiet: boolean, updatedAt: number } */
let states = {};
const agents = new Map();
let activeSessionId = null;

const diag = {
  pluginLoaded: true,
  createdEvents: 0,
  listedAtStartup: 0,
  errors: [],
};

function noteError(where, err) {
  if (diag.errors.length > 10) diag.errors.shift();
  diag.errors.push(where + ': ' + String((err && err.message) || err));
}

function ensureDir() {
  try {
    fs.mkdirSync(STORE_DIR, { recursive: true });
  } catch {
    /* ignore */
  }
}

function load() {
  try {
    const parsed = JSON.parse(fs.readFileSync(STORE_FILE, 'utf8'));
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) states = parsed;
  } catch {
    states = {};
  }
}

function persist() {
  try {
    ensureDir();
    fs.writeFileSync(STORE_FILE, JSON.stringify(states, null, 2), 'utf8');
    return true;
  } catch {
    return false;
  }
}

/** 默认静默：没有记录的会话按"别挡我"处理。 */
function isQuiet(sessionId) {
  if (!sessionId) return true;
  const entry = states[sessionId];
  if (!entry || typeof entry.quiet !== 'boolean') return true;
  return entry.quiet;
}

/**
 * 提示词里用这个：每次都从磁盘重读。
 * 会话作用域里已注册的变量在插件热重载后不会被新实例覆盖，旧闭包仍在求值，
 * 让双方都读磁盘就不会出现"界面显示已切换、提示词没变"。
 */
function isQuietFresh(sessionId) {
  load();
  return isQuiet(sessionId);
}

function setQuiet(sessionId, quiet) {
  if (!sessionId) return false;
  states[sessionId] = { quiet: Boolean(quiet), updatedAt: Date.now() };
  return persist();
}

function sessionIdOf(agent) {
  if (!agent) return null;
  const tries = [
    () => agent.session?.id,
    () => agent.session?.sessionId,
    () => agent.sessionId,
    () => agent.session?.session?.id,
  ];
  for (const t of tries) {
    try {
      const v = t();
      if (typeof v === 'string' && v) return v;
    } catch (err) {
      noteError('sessionIdOf', err);
    }
  }
  return null;
}

/** Presets that always receive the quiet-run rule, CUA tools or not. */
const QUIET_RUN_PRESETS = new Set(['swe', 'game']);
/** Tool names that only exist while CUA is enabled for the session. */
const CUA_TOOL_NAME = /^(?:cua|cua_[a-z0-9_]+|user_terminal_[a-z0-9_]+)$/iu;

function presetOf(ctx, agent) {
  try {
    const recorded = ctx.get('agentPresets')?.presetForSession?.(agent.session);
    if (recorded) return recorded;
  } catch {
    /* fall back to the creation header */
  }
  return agent?.session?.header?.agentPreset ?? null;
}

/** Actual CUA-tool visibility in this agent's effective tool view; null if unknown. */
function hasVisibleCuaTool(agent) {
  try {
    const tools = agent?.ctx?.tools;
    if (!tools || typeof tools.getAll !== 'function') return null;
    const list = tools.getAll(agent);
    if (!Array.isArray(list)) return null;
    return list.some((tool) => typeof tool?.name === 'string' && CUA_TOOL_NAME.test(tool.name));
  } catch {
    return null;
  }
}

/**
 * Only swe/game and sessions whose effective tool view still contains CUA
 * tools receive the quiet-run rule. Other modes (discuss, non-CUA built-ins)
 * get an empty rule, so this plugin adds no prompt text there.
 */
export function shouldInjectQuietRule(ctx, agent) {
  if (QUIET_RUN_PRESETS.has(presetOf(ctx, agent))) return true;
  return hasVisibleCuaTool(agent) === true;
}

function attachPrompt(ctx, agent, sessionId) {
  try {
    agent.ctx.systemPrompt.variable('quiet_run_rule', () =>
      shouldInjectQuietRule(ctx, agent) ? (isQuietFresh(sessionId) ? QUIET_RULE : VISIBLE_RULE) : '',
    );
    agent.ctx.systemPrompt.section({
      name: 'quiet-run',
      order: 901,
      text: '{{quiet_run_rule}}',
    });
    return true;
  } catch (err) {
    if (!diag.attachPromptNoted) {
      diag.attachPromptNoted = true;
      noteError('attachPrompt', err);
    }
    return false;
  }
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
  load();

  // 后台监视器：静默开启时自动搬走新窗口，不依赖模型是否照做。
  // 由脚本自己保证单实例，插件这边只管确保有人被拉起（热重载不会堆进程）。
  refreshWatchFlag();
  const watcherPid = ensureWatcher();
  diag.watcherPid = watcherPid;

  // 定时续写标志，避免监视器把"宿主还活着但没人点开关"误判成宿主退出。
  ctx.effect(() => {
    const id = setInterval(refreshWatchFlag, 20_000);
    return () => clearInterval(id);
  });

  const register = (agent) => {
    try {
      const sessionId = sessionIdOf(agent);
      if (!sessionId) return;
      agents.set(sessionId, agent);
      activeSessionId = sessionId;
      attachPrompt(ctx, agent, sessionId);
    } catch (err) {
      noteError('register', err);
    }
  };

  ctx.inject(['agents'], (c) => {
    try {
      const live = c.agents.list();
      diag.listedAtStartup = Array.isArray(live) ? live.length : 0;
      for (const item of live || []) register(item?.agent ?? item);
    } catch (err) {
      noteError('agents.list', err);
    }
  });

  ctx.effect(() => {
    const off = ctx.on('agent/created', (payload) => {
      diag.createdEvents += 1;
      register(payload?.agent ?? payload);
    });
    return () => {
      if (typeof off === 'function') off();
      agents.clear();
    };
  });

  // 用户在某会话里发消息时把"当前会话"锁定为用户正在用的那个。
  ctx.effect(() => {
    const off = ctx.on('api-session/activity', (sessionId) => {
      if (typeof sessionId === 'string' && sessionId) activeSessionId = sessionId;
    });
    return () => {
      if (typeof off === 'function') off();
    };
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

      /**
       * 宿主认证：这些路由会读出/改写某个会话的静默状态，必须和 DSH 自己的 API 用同一道闸。
       * 0.2 用 `connection.requestRejection`；0.3 改用路由上的 `auth: 'required'`，
       * 判定细节在 helpers/admission.js。
       * @returns true 表示已经拒绝并写完响应，调用方直接 return。
       */
      const rejectedByHost = (req, res) => {
        const denied = admit(c, req);
        if (!denied) return false;
        sendJson(res, denied.status, { error: denied.error });
        return true;
      };

      const state = c.webServer.register({
        kind: 'exact',
        path: '/dsh-quiet-run/state',
        auth: 'required',
        handler: async (req, res) => {
          if (rejectedByHost(req, res)) return;
          const url = new URL(req.url || '/', 'http://127.0.0.1');
          const asked = url.searchParams.get('sessionId');
          const sessionId = asked || activeSessionId;
          const quietNow = sessionId ? isQuiet(sessionId) : true;
          logRequest({ kind: 'state', asked: asked ?? null, resolved: sessionId, fromActive: !asked });
          if (!sessionId) {
            sendJson(res, 200, { sessionId: null, quiet: true, ready: false, diag });
            return;
          }
          sendJson(res, 200, {
            sessionId,
            quiet: isQuiet(sessionId),
            ready: true,
            tracked: agents.has(sessionId),
            diag,
          });
        },
      });

      const toggle = c.webServer.register({
        kind: 'exact',
        path: '/dsh-quiet-run/set',
        auth: 'required',
        handler: async (req, res) => {
          if (rejectedByHost(req, res)) return;
          if (req.method !== 'POST') {
            sendJson(res, 405, { error: 'POST only' });
            return;
          }
          const body = await readJsonBody(req);
          const sessionId = body.sessionId || activeSessionId;
          logRequest({
            kind: 'set',
            bodySession: body.sessionId ?? null,
            resolved: sessionId,
            fromActive: !body.sessionId,
            value: body.quiet,
          });
          if (!sessionId) {
            sendJson(res, 400, { error: 'no active session yet' });
            return;
          }
          const quiet = Boolean(body.quiet);
          const saved = setQuiet(sessionId, quiet);
          lastToggle = sessionId;
          syncWatchFlag();
          sendJson(res, 200, { sessionId, quiet, saved });
        },
      });

      const dumpLog = c.webServer.register({
        kind: 'exact',
        path: '/dsh-quiet-run/log',
        auth: 'required',
        handler: async (req, res) => {
          if (rejectedByHost(req, res)) return;
          let lines = [];
          try {
            lines = fs.readFileSync(LOG_FILE, 'utf8').trim().split('\n').slice(-60);
          } catch {
            lines = [];
          }
          res.writeHead(200, {
            'content-type': 'application/json; charset=utf-8',
            'cache-control': 'no-store',
          });
          res.end(JSON.stringify({ activeSessionId, entries: lines }));
        },
      });

      return () => {
        state();
        toggle();
        dumpLog();
      };
    });
  });
}
