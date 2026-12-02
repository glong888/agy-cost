import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  collectSharedQuotaSnapshot,
  resolveCycleStartFromBucket,
  stripEmailPrefix
} from '../lib/quota-reader.mjs';

test('stripEmailPrefix removes sensitive account email before upload', () => {
  assert.equal(stripEmailPrefix('user@example.com::gemini-weekly'), 'gemini-weekly');
  assert.equal(stripEmailPrefix('gemini-5h'), 'gemini-5h');
});

test('collectSharedQuotaSnapshot merges Desktop Powertools samples and fresher CLI statusline state', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-qr-'));
  try {
    const nowMs = 1_800_000_000_000;
    const desktopDir = join(dir, 'desktop');
    const ptDir = join(desktopDir, 'plugin_data', 'agy-powertools');
    mkdirSync(ptDir, { recursive: true });
    writeFileSync(join(ptDir, 'quota-samples.json'), JSON.stringify([
      {
        id: 'secret@example.com::gemini-weekly',
        resetTimeMs: nowMs + 5 * 86400_000,
        active: true,
        lastAt: nowMs - 60_000,
        checkpoints: [{ atMs: nowMs - 60_000, fraction: 0.70 }]
      },
      {
        id: 'secret@example.com::3p-5h',
        resetTimeMs: nowMs + 4 * 3600_000,
        active: true,
        lastAt: nowMs - 30_000,
        checkpoints: [{ atMs: nowMs - 30_000, fraction: 1.0 }]
      }
    ]));

    const cliStatePath = join(dir, 'cli-quota.json');
    writeFileSync(cliStatePath, JSON.stringify({
      sampledAtMs: nowMs - 5_000,
      buckets: [
        {
          pool: 'gemini',
          window: 'weekly',
          bucketId: 'gemini-weekly',
          remainingFraction: 0.68,
          resetTimeMs: nowMs + 5 * 86400_000,
          sampledAtMs: nowMs - 5_000
        }
      ]
    }));

    const snap = collectSharedQuotaSnapshot({
      desktopDir,
      env: { AGY_COST_QUOTA_STATE: cliStatePath },
      nowMs
    });
    const gemW = snap.buckets.find(b => b.pool === 'gemini' && b.window === 'weekly');
    const claude5h = snap.buckets.find(b => b.pool === 'claude' && b.window === '5h');
    assert.ok(gemW);
    assert.equal(gemW.remainingFraction, 0.68);
    assert.equal(gemW.usedPercent, 32);
    assert.equal(gemW.source, 'agy-cli-statusline');
    assert.ok(claude5h);
    assert.equal(claude5h.bucketId, '3p-5h');
    assert.equal(claude5h.cycleStartMs, nowMs - 30_000);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('resolveCycleStartFromBucket resets untouched 100% bucket to sample time', () => {
  const nowMs = 1_800_000_000_000;
  const start = resolveCycleStartFromBucket({
    window: '5h',
    remainingFraction: 1.0,
    resetTimeMs: nowMs + 4 * 3600_000,
    sampledAtMs: nowMs - 10_000
  }, nowMs);
  assert.equal(start, nowMs - 10_000);
});
