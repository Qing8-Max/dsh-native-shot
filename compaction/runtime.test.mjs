import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import {
  COMPACTION_BASIC_NAME,
  CompactionControlError,
  CompactionInputError,
  HEADROOM_TOKENS,
  SETTINGS_VERSION,
  STRENGTH_MAX,
  STRENGTH_MIN,
  TUNED_KEYS,
  applyCompactionSettings,
  createCompactionController,
  defaultSettings,
  normalizeStoredSettings,
  policyForStrength,
  rewritePresetConfig,
  validateSettingsChange,
} from './runtime.js';
import { BUILTIN_COMPACTION_TARGETS } from './index.js';

const target = { presetId: 'sample', entryName: '@test/sample', label: 'Sample', maxTokens: 65536 };
const PRESERVED = {
  auto: true,
  retries: 2,
  modelPolicies: [{ model: 'example/special', thresholdRatio: 0.33, maxTokens: 2048 }],
};

function neutralConfig(presetId = 'sample') {
  return {
    id: presetId,
    label: 'Preset ' + presetId,
    ui: { accent: 'blue' },
    plugins: [
      {
        id: 'compaction-basic',
        name: COMPACTION_BASIC_NAME,
        config: {
          ...structuredClone(PRESERVED),
          thresholdRatio: 0.7,
          headroomTokens: 65536,
          retainRatio: 0.2,
          retainTokens: 35000,
          maxTokens: 9999,
        },
      },
      {
        id: 'tool-result-pruner',
        name: '@deepseek-ai/dsh-compaction-tool-result-pruner',
        config: { thresholdChars: 8192, headChars: 4096, tailChars: 1024, thresholdRatio: 0.12, headroomTokens: 8192, retainTokens: 24000, maxTokens: 4096 },
      },
      {
        id: 'context-diet',
        name: 'dsh-dev-modes/context-diet',
        config: { maxTokens: 4096, thresholdRatio: 0.12, retainTokens: 24000 },
      },
    ],
    isolate: { compaction: true, toolResultPruner: true },
  };
}

function rowOf(config) {
  return config.plugins.find((row) => row.name === COMPACTION_BASIC_NAME);
}

function makeLoader(targets, options = {}) {
  const entries = [];
  const updates = [];
  const attempts = [];
  const attemptCounts = new Map();
  let maxActive = 0;
  let active = 0;
  for (const item of targets) {
    if (options.skip === item.presetId) continue;
    const build = () => {
      const config = options.seed ? options.seed(item) : neutralConfig(item.presetId);
      const entry = {
        options: { name: item.entryName, config },
        async update(patch, force, restart) {
          const attempt = (attemptCounts.get(item.presetId) || 0) + 1;
          attemptCounts.set(item.presetId, attempt);
          attempts.push({ id: item.presetId, attempt, patch: structuredClone(patch), force, restart });
          active++;
          maxActive = Math.max(maxActive, active);
          try {
            if (options.beforeUpdate) await options.beforeUpdate({ target: item, attempt, entry, patch });
            if (options.delayMs) await new Promise((resolve) => setTimeout(resolve, options.delayMs));
            entry.options.config = structuredClone(patch.config);
            updates.push({ id: item.presetId, config: structuredClone(patch.config) });
          } finally {
            active--;
          }
        },
      };
      return entry;
    };
    entries.push(build());
    if (options.duplicate === item.presetId) entries.push(build());
  }
  const loader = {
    entries: () => entries.values(),
    entriesList: entries,
    updates,
    attempts,
    get maxActive() { return maxActive; },
    resetAttempts() { attempts.length = 0; },
  };
  return loader;
}

function resetToNeutral(loader) {
  for (const entry of loader.entriesList) entry.options.config = neutralConfig(entry.options.config.id);
}

function snapshot(loader) {
  return loader.entriesList.map((entry) => structuredClone(entry.options.config));
}

async function tempDir(t) {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'dsh-compaction-runtime-'));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

async function exists(file) {
  try { await fs.access(file); return true; } catch (error) { if (error.code === 'ENOENT') return false; throw error; }
}

const isStatusCode = (status, pattern) => (error) => {
  assert.ok(error instanceof CompactionControlError, 'expected CompactionControlError');
  assert.equal(error.status, status);
  if (pattern) assert.match(error.message, pattern);
  return true;
};

test('strength 100 and 1 reproduce the former deep policy and the documented gentle bound, with fixed headroom and per-target maxTokens', () => {
  assert.deepEqual(policyForStrength(100, 4096), { thresholdRatio: 0.12, headroomTokens: 8192, retainTokens: 24000, maxTokens: 4096 });
  assert.deepEqual(policyForStrength(100, 65536), { thresholdRatio: 0.12, headroomTokens: 8192, retainTokens: 24000, maxTokens: 65536 });
  assert.deepEqual(policyForStrength(1, 32768), { thresholdRatio: 0.4, headroomTokens: HEADROOM_TOKENS, retainTokens: 48000, maxTokens: 32768 });
  assert.deepEqual(policyForStrength(50, 8192), { thresholdRatio: 0.261, headroomTokens: 8192, retainTokens: 36100, maxTokens: 8192 });
  assert.deepEqual(policyForStrength(40, 4096), { thresholdRatio: 0.29, headroomTokens: 8192, retainTokens: 38500, maxTokens: 4096 });
  let previous = null;
  for (let strength = STRENGTH_MIN; strength <= STRENGTH_MAX; strength++) {
    const policy = policyForStrength(strength, 12345);
    assert.equal(policy.maxTokens, 12345);
    assert.equal(policy.headroomTokens, HEADROOM_TOKENS);
    assert.ok(policy.thresholdRatio >= 0.12 && policy.thresholdRatio <= 0.4);
    assert.ok(policy.retainTokens >= 24000 && policy.retainTokens <= 48000);
    assert.equal(policy.retainTokens % 100, 0);
    assert.equal(Math.round(policy.thresholdRatio * 1000), policy.thresholdRatio * 1000);
    if (previous) {
      assert.ok(policy.thresholdRatio <= previous.thresholdRatio, 'higher strength never raises the trigger threshold');
      assert.ok(policy.retainTokens <= previous.retainTokens, 'higher strength never retains more tokens');
    }
    previous = policy;
  }
  for (const strength of [0, 101, -1, 1.5, '50', null, undefined, NaN]) {
    assert.throws(() => policyForStrength(strength, 4096), RangeError);
  }
});

test('rewritePresetConfig tunes exactly one compaction-basic row on a detached copy and preserves every unrelated field', () => {
  const source = neutralConfig();
  const before = structuredClone(source);
  const deep = rewritePresetConfig(source, { enabled: true, strength: 100, maxTokens: 32768 });
  assert.deepEqual(source, before, 'source is never mutated');
  assert.notEqual(deep, source);
  assert.equal(deep.id, 'sample');
  assert.deepEqual(deep.ui, { accent: 'blue' });
  assert.deepEqual(deep.isolate, { compaction: true, toolResultPruner: true });
  assert.deepEqual(deep.plugins[1], source.plugins[1]);
  assert.deepEqual(deep.plugins[2], source.plugins[2]);
  assert.deepEqual(rowOf(deep).config, {
    ...structuredClone(PRESERVED),
    thresholdRatio: 0.12,
    headroomTokens: 8192,
    retainTokens: 24000,
    maxTokens: 32768,
  });
  for (const key of ['thresholdRatio', 'headroomTokens', 'retainTokens', 'maxTokens']) {
    assert.ok(key in rowOf(deep).config, 'enabled writes ' + key);
  }
  assert.equal('retainRatio' in rowOf(deep).config, false, 'the legacy ratio alias is removed in favor of retainTokens');

  const gentle = rewritePresetConfig(deep, { enabled: true, strength: 1, maxTokens: 4096 });
  assert.deepEqual(gentle.plugins[1], source.plugins[1], 'other plugins remain untouched when tuning an already tuned config');
  assert.deepEqual(rowOf(gentle).config, { ...structuredClone(PRESERVED), thresholdRatio: 0.4, headroomTokens: 8192, retainTokens: 48000, maxTokens: 4096 });
  assert.equal(rowOf(deep).config.thresholdRatio, 0.12, 'input config remains deep after rewriting to gentle');

  const off = rewritePresetConfig(deep, { enabled: false, strength: 1, maxTokens: 4096 });
  for (const key of TUNED_KEYS) assert.equal(key in rowOf(off).config, false, 'disabled removes ' + key);
  assert.deepEqual(rowOf(off).config, structuredClone(PRESERVED), 'disabled restores native defaults while retaining other compaction-basic options');
  assert.deepEqual(off.plugins[1], source.plugins[1]);
  assert.deepEqual(off.plugins[2], source.plugins[2]);
  assert.deepEqual(deep, rewritePresetConfig(source, { enabled: true, strength: 100, maxTokens: 32768 }), 'output is deterministic');
});

test('rewritePresetConfig finds a row nested inside a cordis group and rejects missing, duplicate, or malformed compaction rows', () => {
  const grouped = {
    id: 'grouped',
    plugins: [
      { id: 'outer', name: 'cordis:group', config: [{ id: 'inner', name: 'cordis:group', config: [{ id: 'compaction-basic-renamed-id', name: COMPACTION_BASIC_NAME, config: { auto: true, thresholdRatio: 0.7 } }] }] },
      { id: 'sibling', name: 'another-plugin', config: { thresholdRatio: 0.99 } },
    ],
  };
  const rewritten = rewritePresetConfig(grouped, { enabled: true, strength: 100, maxTokens: 1234 });
  const nestedRow = rewritten.plugins[0].config[0].config[0];
  assert.equal(nestedRow.config.thresholdRatio, 0.12);
  assert.equal(nestedRow.config.maxTokens, 1234);
  assert.equal(nestedRow.config.auto, true);
  assert.deepEqual(rewritten.plugins[1], grouped.plugins[1]);
  assert.equal(grouped.plugins[0].config[0].config[0].config.thresholdRatio, 0.7);

  assert.throws(() => rewritePresetConfig(null, { enabled: true, strength: 50 }), /不是对象/);
  assert.throws(() => rewritePresetConfig({ plugins: [] }, { enabled: true, strength: 50 }), /恰有 1 个.*找到 0 个/);
  assert.throws(() => rewritePresetConfig({ plugins: [{ name: '@other/compaction', config: {} }] }, { enabled: true, strength: 50 }), /找到 0 个/);
  assert.throws(() => rewritePresetConfig({ plugins: [{ name: COMPACTION_BASIC_NAME, config: {} }, { name: COMPACTION_BASIC_NAME, config: {} }] }, { enabled: true, strength: 50 }), /找到 2 个/);
  assert.throws(() => rewritePresetConfig({ plugins: [{ name: COMPACTION_BASIC_NAME, config: [] }] }, { enabled: true, strength: 50 }), /现有配置不是对象/);
  assert.throws(() => rewritePresetConfig({ plugins: [{ name: COMPACTION_BASIC_NAME, config: 'broken' }] }, { enabled: false, strength: 50 }), /现有配置不是对象/);
  assert.throws(() => rewritePresetConfig({ plugins: [{ name: COMPACTION_BASIC_NAME, config: {} }] }, { enabled: true, strength: 0 }), RangeError);
});

test('settings defaults, stored normalization and API validation are strict without mutating the current settings', () => {
  assert.deepEqual(defaultSettings(), { version: 1, enabled: true, strength: 100 });
  assert.ok(Object.isFrozen(defaultSettings()));
  const stored = normalizeStoredSettings({ version: 1, enabled: false, strength: 37, legacyUnknown: 'ignored' });
  assert.deepEqual(stored, { version: 1, enabled: false, strength: 37 });
  assert.ok(Object.isFrozen(stored));
  for (const raw of [null, [], 'x', {}, { version: 2, enabled: true, strength: 50 }, { version: SETTINGS_VERSION, enabled: 'true', strength: 50 }, { version: SETTINGS_VERSION, enabled: true, strength: 0 }, { version: SETTINGS_VERSION, enabled: true, strength: 50.5 }, { version: SETTINGS_VERSION, enabled: true, strength: 101 }]) {
    assert.throws(() => normalizeStoredSettings(raw), CompactionControlError);
  }

  const current = Object.freeze({ version: 1, enabled: true, strength: 100 });
  const changed = validateSettingsChange({ strength: 40 }, current);
  assert.deepEqual(changed.settings, { version: 1, enabled: true, strength: 40 });
  assert.equal(changed.touched, true);
  assert.equal(current.strength, 100);
  assert.ok(Object.isFrozen(changed.settings));
  assert.deepEqual(validateSettingsChange({ enabled: false, strength: 1 }, current).settings, { version: 1, enabled: false, strength: 1 });
  assert.equal(validateSettingsChange({ strength: 100 }, current).touched, false);
  for (const input of [{}, null, [], 'x', { engine: 'godot' }, { strength: 40, extra: true }, { enabled: 1 }, { enabled: false, strength: 0 }, { strength: 101 }, { strength: 50.2 }, { strength: '50' }, { enabled: undefined }]) {
    assert.throws(() => validateSettingsChange(input, current), (error) => {
      assert.ok(error instanceof CompactionInputError);
      assert.equal(error.status, 400);
      return true;
    });
  }
});

test('applyCompactionSettings updates each target once, is idempotent, respects per-target maxTokens and only touches compaction-basic', async () => {
  const loader = makeLoader(BUILTIN_COMPACTION_TARGETS);
  const originals = snapshot(loader);
  const changed = await applyCompactionSettings(loader, { enabled: true, strength: 100 }, BUILTIN_COMPACTION_TARGETS);
  assert.deepEqual(changed, ['standard', 'chat', 'ptc', 'minimal', 'cordis']);
  assert.equal(loader.updates.length, 5);
  assert.equal(loader.attempts.length, 5);
  for (const attempt of loader.attempts) {
    assert.equal(attempt.force, false);
    assert.equal(attempt.restart, true);
  }
  for (let i = 0; i < BUILTIN_COMPACTION_TARGETS.length; i++) {
    const item = BUILTIN_COMPACTION_TARGETS[i];
    const config = loader.entriesList[i].options.config;
    assert.deepEqual(rowOf(config).config, { ...structuredClone(PRESERVED), thresholdRatio: 0.12, headroomTokens: 8192, retainTokens: 24000, maxTokens: item.maxTokens });
    assert.deepEqual(config.plugins[1], originals[i].plugins[1]);
    assert.deepEqual(config.plugins[2], originals[i].plugins[2]);
  }
  const firstPass = snapshot(loader);
  const again = await applyCompactionSettings(loader, { enabled: true, strength: 100 }, BUILTIN_COMPACTION_TARGETS);
  assert.deepEqual(again, []);
  assert.equal(loader.updates.length, 5, 'already-matching entries are not restarted');
  assert.deepEqual(snapshot(loader), firstPass);

  const disabled = await applyCompactionSettings(loader, { enabled: false, strength: 75 }, BUILTIN_COMPACTION_TARGETS);
  assert.equal(disabled.length, 5);
  for (const entry of loader.entriesList) {
    assert.deepEqual(rowOf(entry.options.config).config, structuredClone(PRESERVED));
  }
  const offAgain = await applyCompactionSettings(loader, { enabled: false, strength: 1 }, BUILTIN_COMPACTION_TARGETS);
  assert.deepEqual(offAgain, [], 'while disabled, strength changes have no runtime field changes to apply');
});

test('applyCompactionSettings preflights every target and rolls back already-updated entries after a mid-sequence failure', async () => {
  for (const loader of [
    makeLoader(BUILTIN_COMPACTION_TARGETS, { skip: 'cordis' }),
    makeLoader(BUILTIN_COMPACTION_TARGETS, { duplicate: 'ptc' }),
  ]) {
    assert.equal(loader.entriesList.length === 4 || loader.entriesList.length === 6, true);
    await assert.rejects(applyCompactionSettings(loader, { enabled: true, strength: 100 }, BUILTIN_COMPACTION_TARGETS), isStatusCode(409, /找不到唯一的预设/));
    assert.equal(loader.attempts.length, 0, 'no target is updated when the target list is not uniquely resolvable');
  }

  const missingUpdate = makeLoader(BUILTIN_COMPACTION_TARGETS);
  delete missingUpdate.entriesList[4].update;
  await assert.rejects(applyCompactionSettings(missingUpdate, { enabled: true, strength: 100 }, BUILTIN_COMPACTION_TARGETS), isStatusCode(409, /不支持运行时更新/));
  assert.equal(missingUpdate.attempts.length, 0);

  const malformed = makeLoader(BUILTIN_COMPACTION_TARGETS, {
    seed: (item) => {
      if (item.presetId !== 'minimal') return neutralConfig(item.presetId);
      const config = neutralConfig(item.presetId);
      rowOf(config).config = 'broken';
      return config;
    },
  });
  await assert.rejects(applyCompactionSettings(malformed, { enabled: true, strength: 100 }, BUILTIN_COMPACTION_TARGETS), isStatusCode(500, /minimal.*现有配置不是对象/));
  assert.equal(malformed.attempts.length, 0);

  let failedOnce = false;
  const loader = makeLoader(BUILTIN_COMPACTION_TARGETS, {
    beforeUpdate({ target: item }) {
      if (item.presetId === 'ptc' && !failedOnce) {
        failedOnce = true;
        throw new Error('simulated update failure');
      }
    },
  });
  const original = snapshot(loader);
  await assert.rejects(applyCompactionSettings(loader, { enabled: true, strength: 100 }, BUILTIN_COMPACTION_TARGETS), isStatusCode(500, /预设 ptc 更新失败：simulated update failure；已恢复本次改动的预设/));
  assert.deepEqual(snapshot(loader), original, 'all targets are back to their original config');
  assert.deepEqual(loader.attempts.map((attempt) => attempt.id + ':' + attempt.attempt), [
    'standard:1', 'chat:1', 'ptc:1', 'ptc:2', 'chat:2', 'standard:2',
  ], 'rollback runs in reverse order and restores the failed entry too');
  const rollbackForward = loader.attempts.find((attempt) => attempt.id === 'ptc' && attempt.attempt === 2);
  assert.deepEqual(rowOf(rollbackForward.patch.config).config, rowOf(original[2]).config, 'rollback restores the full original config, not a neutral approximation');
});

test('applyCompactionSettings reports rollback failures instead of pretending the runtime is consistent', async () => {
  let target = null;
  const loader = makeLoader(BUILTIN_COMPACTION_TARGETS, {
    beforeUpdate({ target: item, attempt }) {
      if (item.presetId === 'ptc' && attempt === 1) throw new Error('forward ptc failed');
      if (item.presetId === 'chat' && attempt === 2) throw new Error('rollback chat failed');
    },
  });
  await assert.rejects(applyCompactionSettings(loader, { enabled: true, strength: 40 }, BUILTIN_COMPACTION_TARGETS), (error) => {
    assert.ok(error instanceof CompactionControlError);
    assert.equal(error.status, 500);
    assert.match(error.message, /预设 ptc 更新失败：forward ptc failed/);
    assert.match(error.message, /恢复原配置也失败：chat: rollback chat failed/);
    return true;
  });
  assert.deepEqual(rowOf(loader.entriesList[0].options.config).config, rowOf(neutralConfig('standard')).config, 'standard was restored');
  assert.equal(rowOf(loader.entriesList[1].options.config).config.thresholdRatio, 0.29, 'chat remains at the new config after its rollback failed');
  assert.deepEqual(rowOf(loader.entriesList[2].options.config).config, rowOf(neutralConfig('ptc')).config, 'ptc restored');
  assert.deepEqual(rowOf(loader.entriesList[3].options.config).config, rowOf(neutralConfig('minimal')).config, 'later targets were never touched');
  assert.deepEqual(loader.attempts.map((attempt) => attempt.id + ':' + attempt.attempt), [
    'standard:1', 'chat:1', 'ptc:1', 'ptc:2', 'chat:2', 'standard:2',
  ]);
  void target;
});

test('controller applies the default deep policy without writing a settings file, skips no-op writes and replays after recomposition', async (t) => {
  const dir = await tempDir(t);
  const statePath = path.join(dir, 'nested', 'home', 'compaction.json');
  const loader = makeLoader(BUILTIN_COMPACTION_TARGETS);
  const controller = createCompactionController({ loader, targets: BUILTIN_COMPACTION_TARGETS, statePath });
  const started = await controller.start();
  assert.equal(started.ready, true);
  assert.equal(started.error, null);
  assert.equal(started.enabled, true);
  assert.equal(started.strength, 100);
  assert.equal(started.version, SETTINGS_VERSION);
  assert.equal(started.inSync, true);
  assert.deepEqual(started.range, { min: 1, max: 100, step: 1, headroomTokens: 8192 });
  assert.deepEqual(started.targets, BUILTIN_COMPACTION_TARGETS.map((item) => ({ id: item.presetId, label: item.label, maxTokens: item.maxTokens })));
  assert.equal(started.policies.standard.maxTokens, 65536);
  assert.deepEqual(started.applied.changed, ['standard', 'chat', 'ptc', 'minimal', 'cordis']);
  assert.ok(!Number.isNaN(Date.parse(started.applied.appliedAt)));
  assert.equal(await exists(statePath), false, 'defaults are used without creating plugin state on disk');
  assert.equal(loader.updates.length, 5);
  assert.equal(rowOf(loader.entriesList[0].options.config).config.maxTokens, 65536);

  const status = await controller.status();
  assert.equal(status.inSync, true);
  assert.equal(loader.updates.length, 5, 'status only reads and does not reapply');
  const noop = await controller.update({ enabled: true, strength: 100 });
  assert.equal(noop.inSync, true);
  assert.equal(loader.updates.length, 5, 'an identical update does not restart targets');
  assert.equal(await exists(statePath), false, 'a no-op does not create a settings file');

  resetToNeutral(loader);
  const refreshed = await controller.refresh();
  assert.equal(refreshed.inSync, true);
  assert.deepEqual(refreshed.applied.changed, ['standard', 'chat', 'ptc', 'minimal', 'cordis']);
  assert.equal(loader.updates.length, 10, 'refresh replays saved settings after profile recomposition');
  assert.equal(rowOf(loader.entriesList[0].options.config).config.thresholdRatio, 0.12);
  assert.equal(await exists(statePath), false, 'replaying does not persist anything new');
});

test('controller persists enable and strength separately, restores native defaults when off, and reapplies saved values on a new controller', async (t) => {
  const dir = await tempDir(t);
  const statePath = path.join(dir, 'storages', 'test', 'compaction.json');
  const loader = makeLoader(BUILTIN_COMPACTION_TARGETS);
  const controller = createCompactionController({ loader, targets: BUILTIN_COMPACTION_TARGETS, statePath });
  await controller.start();

  const forty = await controller.update({ strength: 40 });
  assert.equal(forty.enabled, true);
  assert.equal(forty.strength, 40);
  assert.equal(forty.inSync, true);
  assert.deepEqual(JSON.parse(await fs.readFile(statePath, 'utf8')), { version: 1, enabled: true, strength: 40 });
  assert.deepEqual(forty.policies.standard, policyForStrength(40, 65536));
  for (const entry of loader.entriesList) assert.deepEqual(rowOf(entry.options.config).config, { ...structuredClone(PRESERVED), ...policyForStrength(40, 65536) });
  assert.equal(loader.updates.length, 10);

  const lighter = await controller.update({ strength: 1 });
  assert.equal(lighter.strength, 1);
  assert.equal(lighter.enabled, true, 'strength-only update keeps enabled');
  assert.deepEqual(rowOf(loader.entriesList[0].options.config).config, { ...structuredClone(PRESERVED), ...policyForStrength(1, 65536) });
  assert.deepEqual(JSON.parse(await fs.readFile(statePath, 'utf8')), { version: 1, enabled: true, strength: 1 });

  const off = await controller.update({ enabled: false });
  assert.equal(off.enabled, false);
  assert.equal(off.strength, 1, 'enabled-only update keeps strength');
  assert.equal(off.inSync, true);
  assert.deepEqual(JSON.parse(await fs.readFile(statePath, 'utf8')), { version: 1, enabled: false, strength: 1 });
  for (const entry of loader.entriesList) assert.deepEqual(rowOf(entry.options.config).config, structuredClone(PRESERVED), 'off removes all tuned keys');
  const updatesBeforeOffStrength = loader.updates.length;
  const offStrength = await controller.update({ strength: 80 });
  assert.equal(offStrength.enabled, false);
  assert.equal(offStrength.strength, 80);
  assert.equal(offStrength.applied.changed.length, 0, 'while off, strength is saved without rewriting neutral runtime rows');
  assert.equal(loader.updates.length, updatesBeforeOffStrength);
  assert.deepEqual(JSON.parse(await fs.readFile(statePath, 'utf8')), { version: 1, enabled: false, strength: 80 });
  for (const entry of loader.entriesList) assert.deepEqual(rowOf(entry.options.config).config, structuredClone(PRESERVED));

  resetToNeutral(loader);
  const restarted = createCompactionController({ loader, targets: BUILTIN_COMPACTION_TARGETS, statePath });
  const saved = await restarted.start();
  assert.equal(saved.enabled, false);
  assert.equal(saved.strength, 80);
  assert.equal(saved.inSync, true);
  assert.deepEqual(saved.applied.changed, ['standard', 'chat', 'ptc', 'minimal', 'cordis'], 'stale neutral rows are normalized by removing any old tuned keys');
  for (const entry of loader.entriesList) assert.deepEqual(rowOf(entry.options.config).config, structuredClone(PRESERVED));

  resetToNeutral(loader);
  await restarted.update({ enabled: true });
  assert.equal((await restarted.status()).strength, 80);
  for (const entry of loader.entriesList) assert.deepEqual(rowOf(entry.options.config).config, { ...structuredClone(PRESERVED), ...policyForStrength(80, 65536) });
});

test('controller rejects invalid changes without touching runtime or disk and keeps the previous confirmed state', async (t) => {
  const dir = await tempDir(t);
  const statePath = path.join(dir, 'compaction.json');
  const loader = makeLoader(BUILTIN_COMPACTION_TARGETS);
  const controller = createCompactionController({ loader, targets: BUILTIN_COMPACTION_TARGETS, statePath });
  await controller.start();
  await controller.update({ strength: 55, enabled: true });
  const runtime = snapshot(loader);
  const disk = await fs.readFile(statePath, 'utf8');
  const updateCount = loader.updates.length;
  const invalidInputs = [{}, null, [], 'x', { strength: 0 }, { strength: 101 }, { strength: 5.5 }, { strength: '55' }, { enabled: 'false' }, { enabled: false, unknown: 1 }, { engine: 'godot' }];
  for (const input of invalidInputs) {
    await assert.rejects(controller.update(input), (error) => {
      assert.ok(error instanceof CompactionInputError);
      assert.equal(error.status, 400);
      return true;
    });
  }
  assert.equal(loader.updates.length, updateCount);
  assert.deepEqual(snapshot(loader), runtime);
  assert.equal(await fs.readFile(statePath, 'utf8'), disk);
  const status = await controller.status();
  assert.equal(status.enabled, true);
  assert.equal(status.strength, 55);
  assert.equal(status.error, null);
  assert.equal(status.inSync, true);
});

test('a failed runtime update in controller rolls back and keeps the old saved setting available to retry', async (t) => {
  const dir = await tempDir(t);
  const statePath = path.join(dir, 'compaction.json');
  let failChat = false;
  const loader = makeLoader(BUILTIN_COMPACTION_TARGETS, {
    beforeUpdate({ target: item }) {
      if (item.presetId === 'chat' && failChat) {
        failChat = false;
        throw new Error('simulated runtime refusal');
      }
    },
  });
  const controller = createCompactionController({ loader, targets: BUILTIN_COMPACTION_TARGETS, statePath });
  await controller.start();
  const original = snapshot(loader);
  loader.resetAttempts();
  failChat = true;
  await assert.rejects(controller.update({ strength: 40 }), isStatusCode(500, /预设 chat 更新失败/));
  assert.deepEqual(snapshot(loader), original, 'runtime is back to deep 100');
  assert.equal(await exists(statePath), false, 'nothing was persisted for a runtime failure');
  let status = await controller.status();
  assert.equal(status.ready, true);
  assert.equal(status.strength, 100);
  assert.equal(status.enabled, true);
  assert.equal(status.inSync, false);
  assert.match(status.error, /预设 chat 更新失败/);
  assert.deepEqual(loader.attempts.map((attempt) => attempt.id), ['standard', 'chat', 'chat', 'standard'], 'forward standard/chat then rollback chat/standard');
  assert.equal(await exists(statePath), false);

  const retried = await controller.update({ strength: 40 });
  assert.equal(retried.inSync, true);
  assert.equal(retried.error, null);
  assert.equal(retried.strength, 40);
  assert.deepEqual(JSON.parse(await fs.readFile(statePath, 'utf8')), { version: 1, enabled: true, strength: 40 });
  for (const entry of loader.entriesList) assert.deepEqual(rowOf(entry.options.config).config, { ...structuredClone(PRESERVED), ...policyForStrength(40, 65536) });
});

test('a failed atomic save rolls runtime back without committing settings, and the same change succeeds on retry', async (t) => {
  const dir = await tempDir(t);
  const statePath = path.join(dir, 'compaction.json');
  const loader = makeLoader(BUILTIN_COMPACTION_TARGETS);
  const controller = createCompactionController({ loader, targets: BUILTIN_COMPACTION_TARGETS, statePath });
  const started = await controller.start();
  assert.equal(started.inSync, true);
  await fs.mkdir(statePath);
  await assert.rejects(controller.update({ strength: 40 }), (error) => {
    assert.ok(error instanceof CompactionControlError);
    assert.equal(error.status, 500);
    assert.match(error.message, /保存压缩设置失败/);
    assert.doesNotMatch(error.message, /恢复原运行时配置也失败/);
    return true;
  });
  const status = await controller.status();
  assert.equal(status.ready, true);
  assert.equal(status.enabled, true);
  assert.equal(status.strength, 100, 'new settings were not committed');
  assert.equal(status.inSync, false);
  assert.match(status.error, /保存压缩设置失败/);
  assert.equal(status.applied.strength, 100, 'runtime rollback re-recorded the previous policy');
  assert.equal(await exists(path.join(dir, 'compaction.json.'.split('/').join(path.sep))), false, 'sanity: the state path itself is now a directory, not a file');
  for (const entry of loader.entriesList) {
    assert.deepEqual(rowOf(entry.options.config).config, { ...structuredClone(PRESERVED), ...policyForStrength(100, 65536) }, 'runtime was returned to deep 100');
  }
  assert.deepEqual(await fs.readdir(dir), ['compaction.json'], 'temporary save file was cleaned up and the target directory was not replaced');
  await fs.rmdir(statePath);
  const retried = await controller.update({ strength: 40 });
  assert.equal(retried.inSync, true);
  assert.equal(retried.error, null);
  assert.equal(retried.strength, 40);
  assert.deepEqual(JSON.parse(await fs.readFile(statePath, 'utf8')), { version: 1, enabled: true, strength: 40 });
  assert.deepEqual(await fs.readdir(dir), ['compaction.json']);
  for (const entry of loader.entriesList) assert.deepEqual(rowOf(entry.options.config).config, { ...structuredClone(PRESERVED), ...policyForStrength(40, 65536) });
});

test('controller refuses corrupt or invalid stored settings, does not overwrite the file, and reports a not-ready status', async (t) => {
  const cases = [
    ['{not json', /不是有效 JSON/],
    [JSON.stringify({ version: 99, enabled: true, strength: 50 }), /不支持的压缩设置版本/],
    [JSON.stringify({ version: 1, enabled: 'yes', strength: 50 }), /enabled 必须是布尔值/],
    [JSON.stringify({ version: 1, enabled: true, strength: 101 }), /strength 必须是 1–100 的整数/],
    [JSON.stringify({ version: 1, enabled: true, strength: 0 }), /strength 必须是 1–100 的整数/],
  ];
  for (let index = 0; index < cases.length; index++) {
    const [raw, pattern] = cases[index];
    const dir = await tempDir(t);
    const statePath = path.join(dir, 'storages', 'test', 'compaction.json');
    await fs.mkdir(path.dirname(statePath), { recursive: true });
    await fs.writeFile(statePath, raw, 'utf8');
    const loader = makeLoader(BUILTIN_COMPACTION_TARGETS);
    const controller = createCompactionController({ loader, targets: BUILTIN_COMPACTION_TARGETS, statePath });
    await assert.rejects(controller.start(), isStatusCode(500, pattern));
    assert.equal(loader.attempts.length, 0, 'a corrupt file is never applied or silently replaced');
    const status = await controller.status();
    assert.equal(status.ready, false, 'case ' + index);
    assert.equal(status.inSync, false);
    assert.match(status.error, pattern);
    await assert.rejects(controller.update({ strength: 40 }), isStatusCode(500, pattern));
    assert.equal(loader.attempts.length, 0);
    assert.equal(await fs.readFile(statePath, 'utf8'), raw, 'the invalid file is preserved for inspection');
  }
});

test('concurrent updates are serialized, merge against the latest state, and leave runtime and disk on the final request', async (t) => {
  const dir = await tempDir(t);
  const statePath = path.join(dir, 'compaction.json');
  const loader = makeLoader(BUILTIN_COMPACTION_TARGETS, { delayMs: 1 });
  const controller = createCompactionController({ loader, targets: BUILTIN_COMPACTION_TARGETS, statePath });
  await controller.start();
  loader.updates.length = 0;
  const p1 = controller.update({ strength: 20 });
  const p2 = controller.update({ strength: 80 });
  const p3 = controller.update({ enabled: false });
  const statusDuring = controller.status();
  const [r1, r2, r3, during] = await Promise.all([p1, p2, p3, statusDuring]);
  assert.equal(loader.maxActive, 1, 'no two entry updates overlap');
  assert.equal(r1.enabled, true);
  assert.equal(r1.strength, 20);
  assert.equal(r2.enabled, true, 'p2 builds on p1 and keeps enabled');
  assert.equal(r2.strength, 80);
  assert.equal(r3.enabled, false, 'p3 builds on p2 and keeps strength 80');
  assert.equal(r3.strength, 80);
  assert.equal(r3.inSync, true);
  assert.equal(during.enabled, false, 'status queued behind pending writes reports the settled state');
  assert.deepEqual(JSON.parse(await fs.readFile(statePath, 'utf8')), { version: 1, enabled: false, strength: 80 });
  for (const entry of loader.entriesList) assert.deepEqual(rowOf(entry.options.config).config, structuredClone(PRESERVED));
  assert.equal(loader.updates.length, 15, 'three effective changes over five targets each');
});
