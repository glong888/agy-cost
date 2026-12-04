import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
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

    await main(['--set-server', 'https://aiw.example.com'], { home: dir, env });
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
});
