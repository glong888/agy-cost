import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import {
  main,
  parseCliArgs,
  parsePoolStartsSpec,
  quotaPoolOfModel,
  resolveTargets,
  summarizeWindow
} from '../cli.mjs';
import { readSyncConfig } from '../lib/sync-config.mjs';
import { createPricingStore } from '../lib/pricing.mjs';

test('parseCliArgs defaults to standard pricing and parses upload/update flags', () => {
  const def = parseCliArgs([]);
  assert.equal(def.pricingMode, 'standard');
  assert.equal(def.source, 'cli');

  const up = parseCliArgs([
    '--setup-upload',
    '--server', 'https://example.com/api/team-quota',
    '--token=secret_123456',
    '--member', 'partner',
    '--both',
    '--interval', '120',
    '--days', '14',
    '--protocol=generic',
    '--quiet'
  ]);
  assert.equal(up.setupUpload, true);
  assert.equal(up.serverUrl, 'https://example.com/api/team-quota');
  assert.equal(up.token, 'secret_123456');
  assert.equal(up.member, 'partner');
  assert.equal(up.source, 'both');
  assert.equal(up.intervalSec, 120);
  assert.equal(up.lookbackDays, 14);
  assert.equal(up.protocol, 'generic');
  assert.equal(up.quiet, true);

  const sw = parseCliArgs(['--set-server', 'https://aiw.example.com', '--token-stdin', '-q']);
  assert.equal(sw.setServerUrl, 'https://aiw.example.com');
  assert.equal(sw.tokenStdin, true);
  assert.equal(sw.quiet, true);
});

test('setup-upload and set-server persist ai-workbench config and preserve token on URL switch', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cli-aiw-'));
  try {
    const token = `aiw_sq_${'a'.repeat(43)}`;
    const env = { AGY_COST_CONFIG_DIR: join(dir, 'cfg'), AGY_COST_CACHE_DIR: join(dir, 'cache') };
    await main([
      '--setup-upload',
      '--server', 'http://127.0.0.1:13100',
      '--token', token,
      '--device', 'win-partner-01'
    ], { home: dir, env });

    const saved = readSyncConfig({ home: dir, env });
    assert.equal(saved.protocol, 'ai-workbench');
    assert.equal(saved.serverUrl, 'http://127.0.0.1:13100/api/shared-quota/report');
    assert.equal(saved.deviceId, 'win-partner-01');
    assert.equal(saved.token, token);

    // Cross-origin --set-server without --keep-token or --token must be rejected
    await assert.rejects(
      () => main(['--set-server', 'https://aiw.example.com'], { home: dir, env }),
      /--keep-token/
    );

    await main(['--set-server', 'https://aiw.example.com', '--keep-token'], { home: dir, env });
    const switched = readSyncConfig({ home: dir, env });
    assert.equal(switched.protocol, 'ai-workbench');
    assert.equal(switched.serverUrl, 'https://aiw.example.com/api/shared-quota/report');
    assert.equal(switched.token, token);
    assert.equal(switched.deviceId, 'win-partner-01');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('parsePoolStartsSpec ignores empty slots instead of converting empty string to epoch 0', () => {
  const pools = parsePoolStartsSpec('claude=,1700;gemini=1000,2000');
  assert.equal(pools.get('claude').s5h, null);
  assert.equal(pools.get('claude').sWeek, 1700);
  assert.deepEqual(pools.get('gemini'), { s5h: 1000, sWeek: 2000 });
});

test('resolveTargets keeps Desktop and CLI distinct even when ANTIGRAVITY_APP_DATA_DIR points to antigravity-cli', () => {
  const home = resolve('u', 'alice');
  const cliDir = join(home, '.gemini', 'antigravity-cli');
  const deskDir = join(home, '.gemini', 'antigravity');
  const env = { ANTIGRAVITY_APP_DATA_DIR: cliDir };
  assert.deepEqual(resolveTargets('desktop', { home, env }), [
    { source: 'desktop', dir: deskDir }
  ]);
  assert.deepEqual(resolveTargets('both', { home, env }), [
    { source: 'cli', dir: cliDir },
    { source: 'desktop', dir: deskDir }
  ]);
});

test('summarizeWindow matches Powertools standard rates and billedAt pool clipping', () => {
  const rates = [
    { model: 'gemini-4-carbon', input: 2, cache: 0.1, output: 10, until: '2026-12-01', next: { input: 4, cache: 0.2, output: 20 } },
    { model: 'gemini-4-neon', input: 3, cache: 0.15, output: 15 },
    { model: 'claude-opus-5-5', input: 4, cache: 0.2, output: 20 }
  ];
  const carbonEvent = {
    id: 'c1',
    model: 'Gemini 4 Carbon (High)',
    timestampMs: Date.parse('2026-11-30T10:00:00Z'),
    billedAt: Date.parse('2026-11-30T10:00:10Z'),
    inputTokens: 1_000_000,
    cacheReadTokens: 0,
    outputTokens: 0
  };
  const std = summarizeWindow([carbonEvent], 0, Date.now(), rates, { pricingMode: 'standard' });
  const promo = summarizeWindow([carbonEvent], 0, Date.now(), rates, { pricingMode: 'promo' });
  assert.equal(std.costUsd, 4);
  assert.equal(promo.costUsd, 2);

  assert.equal(quotaPoolOfModel('Claude Opus 5.5 (High)'), 'claude');
  assert.equal(quotaPoolOfModel('Anthropic 3P Model'), 'claude');
  assert.equal(quotaPoolOfModel('Gemini 4 Neon (XHigh)'), 'gemini');
  assert.equal(quotaPoolOfModel('Gemini 4 Argon', true), 'argon');

  const neon = {
    id: 'n1',
    model: 'Gemini 4 Neon (XHigh)',
    timestampMs: 950,
    billedAt: 1010,
    inputTokens: 1_000_000,
    cacheReadTokens: 0,
    outputTokens: 0
  };
  const claude = {
    id: 'cl1',
    model: 'Claude Opus 5.5 (High)',
    timestampMs: 1500,
    billedAt: 1600,
    inputTokens: 1_000_000,
    cacheReadTokens: 0,
    outputTokens: 0
  };
  const pooled = summarizeWindow([neon, claude], 1000, 2000, rates, {
    timeField: 'billedAt',
    poolStarts: parsePoolStartsSpec('claude=1650,1650;gemini=1000,1000'),
    windowKind: '5h'
  });
  assert.equal(pooled.requests, 1);
  assert.equal(pooled.costUsd, 3);

  // Unversioned Gemini 1.6+ labels (Neon, Carbon, Helium, Hydrogen) and Orchestrator (Helium)
  const defaultRates = createPricingStore(join(tmpdir(), 'agy-cost-nonexistent-pricing-dir')).get().rates;
  const unversionedEvents = [
    { id: 'u1', model: 'Gemini Neon (XHigh)', timestampMs: 1000, billedAt: 1000, inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 0 },
    { id: 'u2', model: 'Gemini Carbon (High)', timestampMs: 1000, billedAt: 1000, inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 0 },
    { id: 'u3', model: 'Gemini Helium (XHigh)', timestampMs: 1000, billedAt: 1000, inputTokens: 1_000_000, cacheReadTokens: 1_000_000, outputTokens: 1_000_000 },
    { id: 'u4', model: 'Gemini Hydrogen (High)', timestampMs: 1000, billedAt: 1000, inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 0 },
    { id: 'u5', model: 'Orchestrator (Helium)', timestampMs: 1000, billedAt: 1000, inputTokens: 1_000_000, cacheReadTokens: 0, outputTokens: 0 }
  ];
  const unversionedSum = summarizeWindow(unversionedEvents, 0, 2000, defaultRates, { pricingMode: 'standard' });
  assert.equal(unversionedSum.unpricedRequests, 0);
  // 3 + 4 + (1.5 + 0.075 + 7.5) + 1.5 + 1.5 = 19.075
  assert.ok(Math.abs(unversionedSum.costUsd - 19.075) < 1e-9);
});

test('parseCliArgs supports refresh-cycle, official reset, install-plugin, and AGY_COST_DEFAULT_SOURCE', () => {
  const cyc = parseCliArgs(['--cycle', '--reset-at', '2026-12-02 15:00', '--desktop']);
  assert.equal(cyc.preset, 'cycle');
  assert.equal(cyc.resetAt, '2026-12-02 15:00');
  assert.equal(cyc.source, 'desktop');

  const c5 = parseCliArgs(['--5h-cycle']);
  assert.equal(c5.preset, 'cycle5h');

  const prev = parseCliArgs(['--prev-cycle']);
  assert.equal(prev.preset, 'prev_cycle');

  const inst = parseCliArgs(['--install-plugin']);
  assert.equal(inst.installPlugin, true);

  const deskEnv = parseCliArgs([], { AGY_COST_DEFAULT_SOURCE: 'desktop' });
  assert.equal(deskEnv.source, 'desktop');
});

test('main runs --cycle --json and default 5h/today --json end-to-end without reference errors', async () => {
  const root = mkdtempSync(join(tmpdir(), 'agy-cost-cli-e2e-'));
  const desktopDir = join(root, '.gemini', 'antigravity');
  mkdirSync(join(desktopDir, 'conversations'), { recursive: true });
  const logs = [];
  const origLog = console.log;
  console.log = (...args) => logs.push(args.join(' '));
  try {
    await main(['--cycle', '--json', '--desktop'], { home: root, env: {} });
    const cyc = JSON.parse(logs.join('\n'));
    assert.equal(cyc.source, 'desktop');
    assert.equal(cyc.summary.requests, 0);

    logs.length = 0;
    await main(['--json'], { home: root, env: { AGY_COST_DEFAULT_SOURCE: 'desktop' } });
    const def = JSON.parse(logs.join('\n'));
    assert.equal(def.source, 'desktop');
    assert.equal(def.today.requests, 0);
  } finally {
    console.log = origLog;
    rmSync(root, { recursive: true, force: true });
  }
});
