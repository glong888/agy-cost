import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  maskToken,
  readSyncConfig,
  saveSyncConfig,
  syncConfigPath
} from '../lib/sync-config.mjs';
import {
  buildTeamQuotaReport,
  uploadTeamQuotaReport
} from '../lib/uploader.mjs';

test('sync-config persists privately outside repo and masks bearer token', () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-sync-cfg-'));
  try {
    const opts = { home: dir, env: { AGY_COST_CONFIG_DIR: join(dir, 'cfg') } };
    const { path, config } = saveSyncConfig({
      serverUrl: 'https://team.example.com/api/team-quota/antigravity',
      token: 'aiw_secret_1234567890abcdef',
      memberName: 'Partner Win',
      source: 'desktop',
      intervalSec: 300
    }, opts);
    assert.equal(path, syncConfigPath(opts));
    assert.ok(existsSync(path));
    if (process.platform !== 'win32') {
      assert.equal(statSync(path).mode & 0o777, 0o600);
    }
    assert.equal(config.memberId, 'partner-win');
    assert.equal(maskToken(config.token), 'aiw_se...cdef');
    const loaded = readSyncConfig(opts);
    assert.equal(loaded.serverUrl, 'https://team.example.com/api/team-quota/antigravity');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('uploadTeamQuotaReport sends Bearer payload, retries 503, skips unchanged, and rejects 401 without retry', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-upload-'));
  const received = [];
  let failNext = 1;
  let force401 = false;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (force401) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: 'unauthorized' }));
        return;
      }
      if (failNext > 0) {
        failNext--;
        res.writeHead(503, { 'Content-Type': 'text/plain' });
        res.end('busy');
        return;
      }
      received.push({
        auth: req.headers.authorization,
        eventId: req.headers['x-event-id'],
        body: JSON.parse(Buffer.concat(chunks).toString('utf8'))
      });
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true }));
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const home = join(dir, 'home');
    mkdirSync(home, { recursive: true });
    const env = {
      AGY_COST_CONFIG_DIR: join(dir, 'cfg'),
      AGY_COST_CACHE_DIR: join(dir, 'cache'),
      AGY_COST_QUOTA_STATE: join(dir, 'missing-quota.json')
    };
    const config = {
      version: 1,
      serverUrl: `http://127.0.0.1:${port}/api/team-quota/antigravity`,
      token: 'tok_test_abc123',
      memberId: 'long',
      memberName: 'long',
      deviceId: 'test-dev',
      deviceName: 'test-dev',
      source: 'both',
      pricingMode: 'standard',
      intervalSec: 300,
      heartbeatSec: 1800
    };

    const { report } = buildTeamQuotaReport({ config, home, env, tempDir: dir, nowMs: 1_800_000_000_000 });
    assert.equal(report.version, 1);
    assert.equal(report.provider, 'antigravity');
    assert.equal(report.pricingMode, 'standard');

    const dry = await uploadTeamQuotaReport({ config, report, dryRun: true, configOptions: { home, env } });
    assert.equal(dry.status, 'dry-run');
    assert.equal(received.length, 0);

    const up1 = await uploadTeamQuotaReport({
      config,
      report,
      nowMs: 1_800_000_000_000,
      configOptions: { home, env },
      retryDelaysMs: [10]
    });
    assert.equal(up1.status, 'uploaded');
    assert.equal(received.length, 1);
    assert.equal(received[0].auth, 'Bearer tok_test_abc123');
    assert.equal(received[0].body.member.id, 'long');

    // Identical fingerprint within heartbeat should be skipped
    const skip = await uploadTeamQuotaReport({
      config,
      report,
      nowMs: 1_800_000_100_000,
      configOptions: { home, env },
      retryDelaysMs: [10]
    });
    assert.equal(skip.status, 'skipped-unchanged');

    // Beyond heartbeat should upload again
    const heartbeat = await uploadTeamQuotaReport({
      config,
      report,
      nowMs: 1_800_002_000_000,
      configOptions: { home, env },
      retryDelaysMs: [10]
    });
    assert.equal(heartbeat.status, 'uploaded');
    assert.equal(received.length, 2);

    // 401 should fail immediately without retry
    force401 = true;
    await assert.rejects(
      () => uploadTeamQuotaReport({
        config,
        report,
        force: true,
        nowMs: 1_800_002_500_000,
        configOptions: { home, env },
        retryDelaysMs: [10, 10]
      }),
      /HTTP 401/
    );
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
