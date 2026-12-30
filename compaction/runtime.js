import fs from 'node:fs/promises';
import path from 'node:path';
import { isDeepStrictEqual } from 'node:util';

/**
 * Runtime tuning for DSH's own compaction-basic rows.
 *
 * The profile and the bundles stay untouched: only the active loader entries
 * are updated in memory. Saved settings live in a small plugin-owned JSON file
 * and are replayed after a profile recomposition or a DSH restart.
 */

export const COMPACTION_BASIC_NAME = '@deepseek-ai/dsh-compaction-basic';
export const STRENGTH_MIN = 1;
export const STRENGTH_MAX = 100;
export const SETTINGS_VERSION = 1;
export const HEADROOM_TOKENS = 8192;

/**
 * Fields owned by the strength control. Other compaction-basic settings
 * (model policies, retry counts, auto, ...) are preserved.
 */
export const TUNED_KEYS = Object.freeze([
  'thresholdRatio',
  'headroomTokens',
  'retainRatio',
  'retainTokens',
  'maxTokens',
]);

const DEEP = Object.freeze({
  thresholdRatio: 0.12,
  retainTokens: 24000,
});
const GENTLE = Object.freeze({
  thresholdRatio: 0.4,
  retainTokens: 48000,
});

export class CompactionInputError extends Error {
  constructor(message) {
    super(message);
    this.name = 'CompactionInputError';
    this.status = 400;
  }
}

export class CompactionControlError extends Error {
  constructor(message, options = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    this.name = 'CompactionControlError';
    this.status = options.status || 500;
  }
}

function isRecord(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function messageOf(error) {
  return String((error && error.message) || error || '未知错误');
}

export function defaultSettings() {
  return Object.freeze({ version: SETTINGS_VERSION, enabled: true, strength: STRENGTH_MAX });
}

function isValidStrength(value) {
  return Number.isInteger(value) && value >= STRENGTH_MIN && value <= STRENGTH_MAX;
}

/** Validate one persisted settings object. Unknown extra keys are ignored. */
export function normalizeStoredSettings(raw) {
  if (!isRecord(raw)) throw new CompactionControlError('压缩设置文件不是 JSON 对象');
  if (raw.version !== SETTINGS_VERSION) {
    throw new CompactionControlError(`不支持的压缩设置版本：${String(raw.version)}`);
  }
  if (typeof raw.enabled !== 'boolean') throw new CompactionControlError('压缩设置中的 enabled 必须是布尔值');
  if (!isValidStrength(raw.strength)) {
    throw new CompactionControlError(`压缩设置中的 strength 必须是 ${STRENGTH_MIN}–${STRENGTH_MAX} 的整数`);
  }
  return Object.freeze({ version: SETTINGS_VERSION, enabled: raw.enabled, strength: raw.strength });
}

/** Validate an API change without mutating the applied settings. */
export function validateSettingsChange(input, current) {
  if (!isRecord(input)) throw new CompactionInputError('请求体必须是 JSON 对象');
  const keys = Object.keys(input);
  if (keys.length === 0) throw new CompactionInputError('至少提供 enabled 或 strength');
  for (const key of keys) {
    if (key !== 'enabled' && key !== 'strength') throw new CompactionInputError(`不支持的设置字段：${key}`);
  }
  const next = { ...current };
  if ('enabled' in input) {
    if (typeof input.enabled !== 'boolean') throw new CompactionInputError('enabled 必须是布尔值');
    next.enabled = input.enabled;
  }
  if ('strength' in input) {
    if (!isValidStrength(input.strength)) {
      throw new CompactionInputError(`strength 必须是 ${STRENGTH_MIN}–${STRENGTH_MAX} 的整数`);
    }
    next.strength = input.strength;
  }
  return {
    settings: Object.freeze(next),
    touched: next.enabled !== current.enabled || next.strength !== current.strength,
  };
}

/**
 * Map one strength step to concrete compaction-basic values.
 *
 * 100 preserves the former deep profile exactly. Lower steps raise the trigger
 * threshold and retain more tokens, leaving native defaults for "off".
 */
export function policyForStrength(strength, maxTokens = 65536) {
  if (!isValidStrength(strength)) throw new RangeError(`invalid compaction strength ${String(strength)}`);
  const depth = (strength - STRENGTH_MIN) / (STRENGTH_MAX - STRENGTH_MIN);
  const gentleness = 1 - depth;
  const thresholdRatio = Math.round(
    (DEEP.thresholdRatio + (GENTLE.thresholdRatio - DEEP.thresholdRatio) * gentleness) * 1000,
  ) / 1000;
  const retainTokens = Math.round(
    (DEEP.retainTokens + (GENTLE.retainTokens - DEEP.retainTokens) * gentleness) / 100,
  ) * 100;
  return { thresholdRatio, headroomTokens: HEADROOM_TOKENS, retainTokens, maxTokens };
}

function collectCompactionRows(plugins, found) {
  if (!Array.isArray(plugins)) return;
  for (const row of plugins) {
    if (!isRecord(row)) continue;
    if (row.name === COMPACTION_BASIC_NAME) found.push(row);
    if (Array.isArray(row.config)) collectCompactionRows(row.config, found);
  }
}

/**
 * Return a detached preset config with its single compaction-basic row tuned.
 * Disabled removes the tuned keys and leaves native compaction-basic defaults.
 */
export function rewritePresetConfig(source, { enabled, strength, maxTokens = 65536 }) {
  if (!isRecord(source)) throw new CompactionControlError('预设配置不是对象');
  const next = structuredClone(source);
  const rows = [];
  collectCompactionRows(next.plugins, rows);
  if (rows.length !== 1) {
    throw new CompactionControlError(`预期预设内恰有 1 个 compaction-basic，实际找到 ${rows.length} 个`);
  }
  const row = rows[0];
  if (row.config !== undefined && !isRecord(row.config)) {
    throw new CompactionControlError('compaction-basic 的现有配置不是对象，已拒绝覆盖');
  }
  const neutral = structuredClone(row.config || {});
  for (const key of TUNED_KEYS) delete neutral[key];
  if (enabled) Object.assign(neutral, policyForStrength(strength, maxTokens));
  row.config = neutral;
  return next;
}

function findPresetEntry(loader, target) {
  if (!loader || typeof loader.entries !== 'function') {
    throw new CompactionControlError('宿主配置加载器不可用', { status: 503 });
  }
  const matches = [...loader.entries()].filter((entry) => {
    const options = entry && entry.options;
    return options && options.name === target.entryName && options.config && options.config.id === target.presetId;
  });
  if (matches.length !== 1) {
    throw new CompactionControlError(
      `找不到唯一的预设 ${target.presetId}（${target.entryName}），实际找到 ${matches.length} 个`,
      { status: 409 },
    );
  }
  return matches[0];
}

/**
 * Update only the target preset entries. A failed update restores every entry
 * already touched in this attempt, so the runtime never stays half-applied.
 */
export async function applyCompactionSettings(loader, settings, targets) {
  const plans = [];
  for (const target of targets) {
    const entry = findPresetEntry(loader, target);
    if (!entry.options.config || typeof entry.update !== 'function') {
      throw new CompactionControlError(`预设 ${target.presetId} 不支持运行时更新`, { status: 409 });
    }
    const original = structuredClone(entry.options.config);
    let next;
    try {
      next = rewritePresetConfig(original, {
        enabled: settings.enabled,
        strength: settings.strength,
        maxTokens: target.maxTokens,
      });
    } catch (error) {
      throw new CompactionControlError(`预设 ${target.presetId}：${messageOf(error)}`, { cause: error });
    }
    if (!isDeepStrictEqual(original, next)) plans.push({ target, entry, original, next });
  }

  const attempted = [];
  try {
    for (const plan of plans) {
      attempted.push(plan);
      await plan.entry.update({ config: plan.next }, false, true);
    }
  } catch (error) {
    const rollbackFailures = [];
    for (const plan of [...attempted].reverse()) {
      try {
        await plan.entry.update({ config: plan.original }, false, true);
      } catch (rollbackError) {
        rollbackFailures.push(`${plan.target.presetId}: ${messageOf(rollbackError)}`);
      }
    }
    const failedTarget = attempted[attempted.length - 1]?.target.presetId || '未知预设';
    const rollbackNote = rollbackFailures.length
      ? `；恢复原配置也失败：${rollbackFailures.join('；')}`
      : '；已恢复本次改动的预设';
    throw new CompactionControlError(
      `预设 ${failedTarget} 更新失败：${messageOf(error)}${rollbackNote}`,
      { cause: error },
    );
  }
  return plans.map((plan) => plan.target.presetId);
}

async function persistSettings(statePath, settings) {
  await fs.mkdir(path.dirname(statePath), { recursive: true });
  const temporary = `${statePath}.${process.pid}.${Date.now()}.tmp`;
  const body = JSON.stringify({
    version: SETTINGS_VERSION,
    enabled: settings.enabled,
    strength: settings.strength,
  }, null, 2) + '\n';
  try {
    await fs.writeFile(temporary, body, 'utf8');
    await fs.rename(temporary, statePath);
  } catch (error) {
    await fs.unlink(temporary).catch(() => {});
    throw error;
  }
}

/**
 * Serialized settings/runtime controller shared by plugin host routes.
 * `start()` applies saved settings once; `refresh()` replays them after reload.
 */
export function createCompactionController({ loader, targets, statePath, log = () => {} }) {
  if (!Array.isArray(targets) || targets.length === 0) throw new TypeError('targets must be a non-empty array');
  if (!statePath) throw new TypeError('statePath is required');
  const targetList = Object.freeze(targets.map((target) => Object.freeze({ ...target })));
  let current = defaultSettings();
  let loaded = false;
  let lastError = null;
  let lastApplied = null;
  let tail = Promise.resolve();
  let startPromise;

  function enqueue(task) {
    const result = tail.then(task);
    tail = result.catch(() => {});
    return result;
  }

  async function ensureLoaded() {
    if (loaded) return;
    let text;
    try {
      text = await fs.readFile(statePath, 'utf8');
    } catch (error) {
      if (error && error.code === 'ENOENT') {
        current = defaultSettings();
        loaded = true;
        return;
      }
      throw new CompactionControlError(`读取压缩设置失败：${messageOf(error)}`, { cause: error });
    }
    let raw;
    try {
      raw = JSON.parse(text);
    } catch (error) {
      throw new CompactionControlError(`压缩设置文件不是有效 JSON：${messageOf(error)}`, { cause: error });
    }
    current = normalizeStoredSettings(raw);
    loaded = true;
  }

  function describe() {
    const policies = {};
    for (const target of targetList) policies[target.presetId] = policyForStrength(current.strength, target.maxTokens);
    const applied = lastApplied && {
      enabled: lastApplied.enabled,
      strength: lastApplied.strength,
      changed: lastApplied.changed,
      appliedAt: lastApplied.appliedAt,
    };
    const inSync = Boolean(
      loaded && applied && !lastError
      && applied.enabled === current.enabled && applied.strength === current.strength,
    );
    return {
      ready: loaded,
      error: lastError,
      version: SETTINGS_VERSION,
      enabled: current.enabled,
      strength: current.strength,
      range: { min: STRENGTH_MIN, max: STRENGTH_MAX, step: 1, headroomTokens: HEADROOM_TOKENS },
      targets: targetList.map((target) => ({
        id: target.presetId,
        label: target.label || target.presetId,
        maxTokens: target.maxTokens,
      })),
      policies,
      applied,
      inSync,
    };
  }

  async function applyAndRecord(settings) {
    const changed = await applyCompactionSettings(loader, settings, targetList);
    lastApplied = {
      enabled: settings.enabled,
      strength: settings.strength,
      changed,
      appliedAt: new Date().toISOString(),
    };
    return changed;
  }

  function start() {
    if (!startPromise) {
      startPromise = enqueue(async () => {
        try {
          await ensureLoaded();
          await applyAndRecord(current);
          lastError = null;
          return describe();
        } catch (error) {
          lastError = messageOf(error);
          throw error;
        }
      });
      startPromise.catch(() => {});
    }
    return startPromise;
  }

  function refresh() {
    return enqueue(async () => {
      try {
        await ensureLoaded();
        await applyAndRecord(current);
        lastError = null;
        return describe();
      } catch (error) {
        lastError = messageOf(error);
        throw error;
      }
    });
  }

  function status() {
    return enqueue(async () => {
      try {
        await ensureLoaded();
      } catch (error) {
        lastError = messageOf(error);
      }
      return describe();
    });
  }

  function update(input) {
    return enqueue(async () => {
      try {
        await ensureLoaded();
      } catch (error) {
        lastError = messageOf(error);
        throw error;
      }
      const { settings: next, touched } = validateSettingsChange(input, current);
      if (!touched) return describe();
      const previous = current;
      try {
        await applyAndRecord(next);
      } catch (error) {
        lastError = messageOf(error);
        throw error;
      }
      try {
        await persistSettings(statePath, next);
      } catch (error) {
        let rollbackNote = '';
        try {
          await applyAndRecord(previous);
        } catch (rollbackError) {
          rollbackNote = `；恢复原运行时配置也失败：${messageOf(rollbackError)}`;
        }
        lastError = `保存压缩设置失败：${messageOf(error)}${rollbackNote}`;
        log(lastError);
        throw new CompactionControlError(lastError, { cause: error });
      }
      current = next;
      lastError = null;
      return describe();
    });
  }

  return { start, refresh, status, update };
}
