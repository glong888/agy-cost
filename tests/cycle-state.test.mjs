import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  buildCycleSegments,
  calibrateRefreshSchedule,
  deleteOfficialReset,
  FIVE_HOURS_MS,
  parseCountdownDurationMs,
  recordOfficialReset,
  resolveRefreshCycle,
  SEVEN_DAYS_MS
} from '../lib/cycle-state.mjs';
import { formatTextSummary, queryDashboard } from '../lib/dashboard-engine.mjs';

function makeTempEnv() {
  const root = mkdtempSync(join(tmpdir(), 'agy-cost-cycle-test-'));
  const desktopDir = join(root, 'antigravity');
  const ptDir = join(desktopDir, 'plugin_data', 'agy-powertools');
  const dataDir = join(desktopDir, 'plugin_data', 'agy-cost');
  const cliTempDir = join(root, 'cli-temp');
  mkdirSync(ptDir, { recursive: true });
  mkdirSync(dataDir, { recursive: true });
  mkdirSync(cliTempDir, { recursive: true });
  mkdirSync(join(desktopDir, 'conversations'), { recursive: true });
  return { root, desktopDir, ptDir, dataDir, cliTempDir };
}

test('parseCountdownDurationMs parses Chinese and English durations and rejects invalid strings', () => {
  assert.equal(parseCountdownDurationMs('5天 16小时'), (5 * 86400 + 16 * 3600) * 1000);
  assert.equal(parseCountdownDurationMs('5d 16h 30m'), (5 * 86400 + 16 * 3600 + 30 * 60) * 1000);
  assert.equal(parseCountdownDurationMs('3小时20分'), (3 * 3600 + 20 * 60) * 1000);
  assert.equal(parseCountdownDurationMs('1.5h'), 90 * 60 * 1000);
  assert.throws(() => parseCountdownDurationMs(''));
  assert.throws(() => parseCountdownDurationMs('abc'));
});

test('resolveRefreshCycle merges Desktop Powertools and fresher CLI statusline snapshots', () => {
  const { root, desktopDir, ptDir, dataDir, cliTempDir } = makeTempEnv();
  try {
    const nowMs = Date.parse('2026-12-03T12:00:00Z');
    const ptGeminiReset = Date.parse('2026-12-08T06:00:00Z');
    const ptClaudeReset = Date.parse('2026-12-09T06:00:00Z');
    const cliClaudeReset = Date.parse('2026-12-09T08:00:00Z');

    writeFileSync(join(ptDir, 'quota-samples.json'), JSON.stringify([
      {
        id: 'gemini_weekly',
        active: true,
        resetTimeMs: ptGeminiReset,
        lastAt: nowMs - 600_000,
        checkpoints: [{ atMs: nowMs - 600_000, fraction: 0.72 }]
      },
      {
        id: 'claude_weekly',
        active: true,
        resetTimeMs: ptClaudeReset,
        lastAt: nowMs - 600_000,
        checkpoints: [{ atMs: nowMs - 600_000, fraction: 0.55 }]
      }
    ]));

    const cliQuotaPath = join(cliTempDir, 'agy-cost-quota-state.json');
    writeFileSync(cliQuotaPath, JSON.stringify({
      updatedAtMs: nowMs - 60_000,
      buckets: [
        {
          id: 'claude_weekly',
          pool: 'claude',
          window: 'weekly',
          resetTimeMs: cliClaudeReset,
          remainingFraction: 0.50,
          sampledAtMs: nowMs - 60_000
        }
      ]
    }));

    const cycle = resolveRefreshCycle('weekly', desktopDir, dataDir, nowMs, null, {
      env: { AGY_COST_QUOTA_STATE: cliQuotaPath },
      tempDir: cliTempDir
    });
    assert.equal(cycle.hasAnchor, true);
    assert.equal(cycle.pools.length, 2);
    const gemini = cycle.pools.find(p => p.pool === 'gemini');
    const claude = cycle.pools.find(p => p.pool === 'claude');
    assert.equal(gemini.resetTimeMs, ptGeminiReset);
    assert.equal(gemini.startMs, ptGeminiReset - SEVEN_DAYS_MS);
    assert.equal(claude.resetTimeMs, cliClaudeReset);
    assert.equal(claude.startMs, cliClaudeReset - SEVEN_DAYS_MS);
    assert.equal(cycle.poolStarts.get('gemini').sWeek, ptGeminiReset - SEVEN_DAYS_MS);
    assert.equal(cycle.poolStarts.get('claude').sWeek, cliClaudeReset - SEVEN_DAYS_MS);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('weekly anchor auto-rolls by 7 days after expiry while expired 5h anchor falls back safely', () => {
  const { root, desktopDir, ptDir, dataDir, cliTempDir } = makeTempEnv();
  try {
    const t0 = Date.parse('2026-12-03T12:00:00Z');
    const weeklyReset = Date.parse('2026-12-08T06:00:00Z');
    const fiveHourReset = t0 + 2 * 3600_000;

    writeFileSync(join(ptDir, 'quota-samples.json'), JSON.stringify([
      { id: 'gemini_weekly', active: true, resetTimeMs: weeklyReset, lastAt: t0 - 60_000 },
      { id: 'gemini_5h', active: true, resetTimeMs: fiveHourReset, lastAt: t0 - 60_000 }
    ]));

    // Populate cache at t0
    resolveRefreshCycle('weekly', desktopDir, dataDir, t0, null, { env: {}, tempDir: cliTempDir });
    resolveRefreshCycle('5h', desktopDir, dataDir, t0, null, { env: {}, tempDir: cliTempDir });

    // Remove Powertools samples (simulate Powertools uninstalled) and advance 10 days
    rmSync(join(ptDir, 'quota-samples.json'));
    const laterMs = weeklyReset + 3 * 86400_000;

    const rolledWeekly = resolveRefreshCycle('weekly', desktopDir, dataDir, laterMs, null, {
      env: {},
      tempDir: cliTempDir
    });
    assert.equal(rolledWeekly.hasAnchor, true);
    assert.equal(rolledWeekly.sourceType, 'auto-rolled');
    assert.equal(rolledWeekly.resetTimeMs, weeklyReset + SEVEN_DAYS_MS);
    assert.equal(rolledWeekly.startMs, weeklyReset);

    // Expired 5h cache from days ago must NOT pretend to know current 5h phase
    const fallback5h = resolveRefreshCycle('5h', desktopDir, dataDir, laterMs, null, {
      env: {},
      tempDir: cliTempDir
    });
    assert.equal(fallback5h.hasAnchor, false);
    assert.equal(fallback5h.sourceType, 'rolling');
    assert.equal(fallback5h.startMs, laterMs - FIVE_HOURS_MS);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('auto-detects official manual reset on mid-cycle resetTime shift and >=25% fraction jump', () => {
  const { root, desktopDir, ptDir, dataDir, cliTempDir } = makeTempEnv();
  try {
    const nowMs = Date.parse('2026-12-04T12:00:00Z');
    const oldReset = Date.parse('2026-12-07T06:00:00Z');
    const newReset = Date.parse('2026-12-10T10:00:00Z');
    const shiftDetectedAt = Date.parse('2026-12-03T15:00:00Z');
    const jumpAt = Date.parse('2026-12-04T08:00:00Z');

    writeFileSync(join(ptDir, 'quota-samples.json'), JSON.stringify([
      // Pool 1: resetTime shifted forward before old reset expired
      { id: 'gemini_weekly', active: false, resetTimeMs: oldReset, lastAt: shiftDetectedAt },
      { id: 'gemini_weekly', active: true, resetTimeMs: newReset, lastAt: nowMs - 60_000 },
      // Pool 2: resetTime unchanged, but remaining fraction jumped 0.15 -> 0.90 (+75%)
      {
        id: 'claude_weekly',
        active: true,
        resetTimeMs: oldReset,
        lastAt: nowMs - 60_000,
        checkpoints: [
          { atMs: jumpAt - 3600_000, fraction: 0.15 },
          { atMs: jumpAt, fraction: 0.90 }
        ]
      }
    ]));

    const cycle = resolveRefreshCycle('weekly', desktopDir, dataDir, nowMs, null, {
      env: {},
      tempDir: cliTempDir
    });
    const gemini = cycle.pools.find(p => p.pool === 'gemini');
    const claude = cycle.pools.find(p => p.pool === 'claude');
    assert.equal(gemini.startMs, shiftDetectedAt);
    assert.equal(claude.startMs, jumpAt);
    assert.equal(cycle.activeResets.length, 2);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('recordOfficialReset supports keep, shift7d, customNext, pool scope, delete, and buildCycleSegments', () => {
  const { root, desktopDir, ptDir, dataDir, cliTempDir } = makeTempEnv();
  try {
    const nowMs = Date.parse('2026-12-05T12:00:00Z');
    const origReset = Date.parse('2026-12-08T06:00:00Z');
    const origStart = origReset - SEVEN_DAYS_MS;
    const resetAtMs = Date.parse('2026-12-03T15:00:00Z');

    writeFileSync(join(ptDir, 'quota-samples.json'), JSON.stringify([
      { id: 'gemini_weekly', active: true, resetTimeMs: origReset, lastAt: nowMs - 60_000 },
      { id: 'claude_weekly', active: true, resetTimeMs: origReset, lastAt: nowMs - 60_000 }
    ]));

    // 1. scheduleEffect = keep, scoped to claude only
    const { event: eClaude } = recordOfficialReset(dataDir, {
      atMs: resetAtMs,
      scope: 'claude',
      windowKind: 'weekly',
      scheduleEffect: 'keep',
      note: 'Claude 官方临时重置',
      nowMs
    });
    const cScoped = resolveRefreshCycle('weekly', desktopDir, dataDir, nowMs, null, { env: {}, tempDir: cliTempDir });
    assert.equal(cScoped.pools.find(p => p.pool === 'gemini').startMs, origStart);
    assert.equal(cScoped.pools.find(p => p.pool === 'claude').startMs, resetAtMs);
    assert.equal(cScoped.pools.find(p => p.pool === 'claude').resetTimeMs, origReset);

    // Delete claude-only reset and test all-pool keep + buildCycleSegments
    deleteOfficialReset(dataDir, eClaude.id);
    const { event: eKeep } = recordOfficialReset(dataDir, {
      atMs: resetAtMs,
      scope: 'all',
      windowKind: 'weekly',
      scheduleEffect: 'keep',
      note: '全池官方重置',
      nowMs
    });
    const cKeep = resolveRefreshCycle('weekly', desktopDir, dataDir, nowMs, null, { env: {}, tempDir: cliTempDir });
    assert.equal(cKeep.startMs, resetAtMs);
    assert.equal(cKeep.resetTimeMs, origReset);
    assert.equal(cKeep.prevWindow.startMs, origStart);
    assert.equal(cKeep.prevWindow.endMs, resetAtMs - 1);

    const rates = [{ model: 'claude-opus-5-5', input: 4, cache: 0.2, output: 20 }];
    const events = [
      {
        id: 'pre-1',
        model: 'Claude Opus 5.5 (High)',
        timestampMs: origStart + 3600_000,
        billedAt: origStart + 3600_000,
        inputTokens: 1_000_000,
        cacheReadTokens: 0,
        outputTokens: 0
      },
      {
        id: 'post-1',
        model: 'Claude Opus 5.5 (High)',
        timestampMs: resetAtMs + 3600_000,
        billedAt: resetAtMs + 3600_000,
        inputTokens: 2_000_000,
        cacheReadTokens: 0,
        outputTokens: 0
      }
    ];
    const segs = buildCycleSegments(cKeep, events, rates, { nowMs });
    const curSeg = segs.find(s => s.id === 'current');
    const prevSeg = segs.find(s => s.id === 'prev');
    const combinedSeg = segs.find(s => s.id === 'combined_week');
    assert.equal(curSeg.costUsd, 8);
    assert.equal(prevSeg.costUsd, 4);
    assert.equal(combinedSeg.costUsd, 12);

    // 2. scheduleEffect = shift7d
    deleteOfficialReset(dataDir, eKeep.id);
    const { event: eShift } = recordOfficialReset(dataDir, {
      atMs: resetAtMs,
      scope: 'all',
      windowKind: 'weekly',
      scheduleEffect: 'shift7d',
      nowMs
    });
    const cShift = resolveRefreshCycle('weekly', desktopDir, dataDir, nowMs, null, { env: {}, tempDir: cliTempDir });
    assert.equal(cShift.startMs, resetAtMs);
    assert.equal(cShift.resetTimeMs, resetAtMs + SEVEN_DAYS_MS);

    // 3. scheduleEffect = customNext
    deleteOfficialReset(dataDir, eShift.id);
    recordOfficialReset(dataDir, {
      atMs: resetAtMs,
      scope: 'all',
      windowKind: 'weekly',
      scheduleEffect: 'customNext',
      newResetCountdown: '4天 12小时',
      nowMs
    });
    const cCustom = resolveRefreshCycle('weekly', desktopDir, dataDir, nowMs, null, { env: {}, tempDir: cliTempDir });
    assert.equal(cCustom.resetTimeMs, nowMs + (4 * 86400 + 12 * 3600) * 1000);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('calibrateRefreshSchedule supports countdown, cycleStart, clear, and dashboard queryDashboard', () => {
  const { root, desktopDir, dataDir, cliTempDir } = makeTempEnv();
  try {
    const nowMs = Date.parse('2026-12-05T12:00:00Z');
    calibrateRefreshSchedule(dataDir, {
      windowKind: 'weekly',
      scope: 'all',
      inputMode: 'countdown',
      value: '3天 6小时',
      mode: 'manual',
      nowMs
    });
    const c1 = resolveRefreshCycle('weekly', desktopDir, dataDir, nowMs, null, { env: {}, tempDir: cliTempDir });
    assert.equal(c1.sourceType, 'manual');
    assert.equal(c1.resetTimeMs, nowMs + (3 * 86400 + 6 * 3600) * 1000);

    calibrateRefreshSchedule(dataDir, {
      windowKind: 'weekly',
      scope: 'all',
      inputMode: 'cycleStart',
      value: '2026-12-01 14:00',
      mode: 'manual',
      nowMs
    });
    const c2 = resolveRefreshCycle('weekly', desktopDir, dataDir, nowMs, null, { env: {}, tempDir: cliTempDir });
    assert.equal(c2.sourceType, 'manual');

    // Run dashboard engine on isolated temp home/env
    const dash = queryDashboard({
      preset: 'cycle',
      source: 'desktop',
      dataDir,
      home: root,
      env: {
        ANTIGRAVITY_APP_DATA_DIR: desktopDir,
        AGY_COST_QUOTA_STATE: join(cliTempDir, 'missing-quota-state.json')
      },
      nowMs
    });
    assert.equal(dash.active.preset, 'cycle');
    assert.equal(dash.active.requests, 0);
    const text = formatTextSummary(dash);
    assert.match(text, /\[Agy Cost \| 桌面端 \| standard\] 本轮周刷新周期/);

    // Clear restores auto mode
    calibrateRefreshSchedule(dataDir, { windowKind: 'weekly', scope: 'all', clear: true, nowMs });
    const cCleared = resolveRefreshCycle('weekly', desktopDir, dataDir, nowMs, null, { env: {}, tempDir: cliTempDir });
    assert.equal(cCleared.sourceType, 'rolling');
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});

test('inspectQuotaSources and resolveRefreshCycle ignore untouched CLI buckets with resetTimeMs=0', () => {
  const { root, desktopDir, dataDir, cliTempDir } = makeTempEnv();
  try {
    const nowMs = Date.parse('2026-12-05T04:00:00Z');
    const validResetMs = Date.parse('2026-12-08T06:04:40Z');
    const cliStatePath = join(cliTempDir, 'agy-cost-quota-state.json');

    writeFileSync(cliStatePath, JSON.stringify({
      sampledAtMs: nowMs - 30_000,
      buckets: [
        { pool: 'claude', window: '5h', bucketId: '3p-5h', remainingFraction: 1.0, resetTimeMs: 0, sampledAtMs: nowMs - 30_000 },
        { pool: 'claude', window: 'weekly', bucketId: '3p-weekly', remainingFraction: 1.0, resetTimeMs: 0, sampledAtMs: nowMs - 30_000 },
        { pool: 'gemini', window: 'weekly', bucketId: 'gemini-weekly', remainingFraction: 0.44, resetTimeMs: validResetMs, sampledAtMs: nowMs - 30_000 }
      ]
    }));

    const weekly = resolveRefreshCycle('weekly', desktopDir, dataDir, nowMs, null, {
      env: { AGY_COST_QUOTA_STATE: cliStatePath },
      tempDir: cliTempDir
    });
    assert.equal(weekly.hasAnchor, true);
    assert.equal(weekly.pools.length, 1);
    assert.equal(weekly.pools[0].pool, 'gemini');
    assert.equal(weekly.pools[0].resetTimeMs, validResetMs);

    const fiveHour = resolveRefreshCycle('5h', desktopDir, dataDir, nowMs, null, {
      env: { AGY_COST_QUOTA_STATE: cliStatePath },
      tempDir: cliTempDir
    });
    assert.equal(fiveHour.hasAnchor, false);
    assert.equal(fiveHour.pools.length, 0);
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
});
