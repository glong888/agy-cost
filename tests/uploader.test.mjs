import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { existsSync, mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AIW_DEVICE_RE,
  maskToken,
  readSyncConfig,
  saveSyncConfig,
  syncConfigPath,
  validateSyncConfig
} from '../lib/sync-config.mjs';
import {
  buildAiWorkbenchReport,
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

test('sync-config enforces HTTPS/loopback, normalizes AI Workbench URL, and sanitizes deviceId', () => {
  const validTok = `aiw_sq_${'B'.repeat(43)}`;
  const httpsCfg = validateSyncConfig({
    serverUrl: 'https://aiw.example.com/',
    token: validTok,
    deviceName: '小明的电脑'
  });
  assert.equal(httpsCfg.protocol, 'ai-workbench');
  assert.equal(httpsCfg.serverUrl, 'https://aiw.example.com/api/shared-quota/report');
  assert.equal(httpsCfg.lookbackDays, 8);
  assert.match(httpsCfg.deviceId, AIW_DEVICE_RE);

  const tunnelCfg = validateSyncConfig({
    serverUrl: 'http://127.0.0.1:13100',
    token: validTok
  });
  assert.equal(tunnelCfg.protocol, 'ai-workbench');
  assert.equal(tunnelCfg.serverUrl, 'http://127.0.0.1:13100/api/shared-quota/report');

  assert.throws(
    () => validateSyncConfig({ serverUrl: 'http://remote.example.com', token: validTok }),
    /仅允许 https/
  );
  assert.throws(
    () => validateSyncConfig({ serverUrl: 'https://aiw.example.com', token: 'bad-token' }),
    /aiw_sq_/
  );
});

test('buildAiWorkbenchReport emits strict schema, filters invalid/stale quota, and uploads with 60s dedupe + quiet offline fallback', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-aiw-up-'));
  const received = [];
  let force401 = false;

  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', c => chunks.push(c));
    req.on('end', () => {
      if (force401) {
        res.writeHead(401, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ error: '共享额度上报密钥无效或已过期' }));
        return;
      }
      const body = JSON.parse(Buffer.concat(chunks).toString('utf8'));
      received.push({ url: req.url, auth: req.headers.authorization, body });
      res.writeHead(201, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({
        status: 'stored',
        bucketsStored: body.buckets.length,
        quotaUpdated: body.quota.length,
        sampledAt: body.sampledAt
      }));
    });
  });

  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  try {
    const nowMs = 1_800_000_000_000;
    const home = join(dir, 'home');
    const desktopDir = join(home, '.gemini', 'antigravity');
    const ptDir = join(desktopDir, 'plugin_data', 'agy-powertools');
    mkdirSync(ptDir, { recursive: true });

    // Stale Powertools sample (>60m old) should be filtered out, fresh one kept
    writeFileSync(join(ptDir, 'quota-samples.json'), JSON.stringify([
      {
        id: 'secret@example.com::claude-weekly',
        resetTimeMs: nowMs + 4 * 86400_000,
        active: true,
        lastAt: nowMs - 2 * 3600_000,
        checkpoints: [{ atMs: nowMs - 2 * 3600_000, fraction: 0.90 }]
      },
      {
        id: 'secret@example.com::gemini-weekly',
        resetTimeMs: nowMs + 5 * 86400_000,
        active: true,
        lastAt: nowMs - 10 * 60_000,
        checkpoints: [{ atMs: nowMs - 10 * 60_000, fraction: 0.65 }]
      }
    ]));

    // CLI quota state with resetTimeMs=0 untouched 3p-5h (must be dropped) + fresher gemini-5h
    const cliQuotaPath = join(dir, 'agy-cost-quota-state.json');
    writeFileSync(cliQuotaPath, JSON.stringify({
      sampledAtMs: nowMs - 60_000,
      buckets: [
        { pool: 'claude', window: '5h', bucketId: '3p-5h', remainingFraction: 1.0, resetTimeMs: 0, sampledAtMs: nowMs - 60_000 },
        { pool: 'gemini', window: '5h', bucketId: 'gemini-5h', remainingFraction: 0.8025, resetTimeMs: nowMs + 3 * 3600_000, sampledAtMs: nowMs - 60_000 }
      ]
    }));

    const env = {
      AGY_COST_CONFIG_DIR: join(dir, 'cfg'),
      AGY_COST_CACHE_DIR: join(dir, 'cache'),
      AGY_COST_QUOTA_STATE: cliQuotaPath
    };
    const token = `aiw_sq_${'C'.repeat(43)}`;
    const config = validateSyncConfig({
      serverUrl: `http://127.0.0.1:${port}`,
      token,
      deviceId: 'linux-dev-1',
      source: 'both'
    });

    const { report } = buildAiWorkbenchReport({ config, home, env, tempDir: dir, nowMs });
    assert.deepEqual(Object.keys(report).sort(), ['buckets', 'deviceId', 'quota', 'sampledAt', 'version']);
    assert.equal(report.version, 1);
    assert.equal(report.deviceId, 'linux-dev-1');
    assert.equal(report.quota.length, 2);
    assert.ok(report.quota.every(q => Object.keys(q).sort().join(',') === 'modelPool,remainingPercent,resetAt,windowKind'));
    assert.ok(report.quota.some(q => q.modelPool === 'gemini' && q.windowKind === '5h' && q.remainingPercent === 80.25));
    assert.ok(report.quota.some(q => q.modelPool === 'gemini' && q.windowKind === 'weekly' && q.remainingPercent === 65));
    assert.ok(!report.quota.some(q => q.modelPool === 'claude'));

    const up1 = await uploadTeamQuotaReport({
      config,
      report,
      nowMs,
      configOptions: { home, env },
      retryDelaysMs: [5]
    });
    assert.equal(up1.status, 'uploaded');
    assert.equal(up1.httpStatus, 201);
    assert.equal(received.length, 1);
    assert.equal(received[0].url, '/api/shared-quota/report');
    assert.equal(received[0].auth, `Bearer ${token}`);

    // Within 60s -> deduped
    const skip = await uploadTeamQuotaReport({
      config,
      report,
      nowMs: nowMs + 30_000,
      configOptions: { home, env },
      retryDelaysMs: [5]
    });
    assert.equal(skip.status, 'skipped-unchanged');

    // After 5 min (300s) -> heartbeats even if unchanged so server keeps member status synced
    const beat = await uploadTeamQuotaReport({
      config,
      report,
      nowMs: nowMs + 300_000,
      configOptions: { home, env },
      retryDelaysMs: [5]
    });
    assert.equal(beat.status, 'uploaded');
    assert.equal(received.length, 2);

    // Offline + quiet=true -> returns offline-skipped cleanly without throwing
    const offline = await uploadTeamQuotaReport({
      config,
      report,
      force: true,
      quiet: true,
      nowMs: nowMs + 600_000,
      configOptions: { home, env },
      retryDelaysMs: [],
      fetcher: async () => { throw new Error('ECONNREFUSED'); }
    });
    assert.equal(offline.status, 'offline-skipped');

    // HTTP 401 still surfaces error even with quiet=true
    force401 = true;
    await assert.rejects(
      () => uploadTeamQuotaReport({
        config,
        report,
        force: true,
        quiet: true,
        nowMs: nowMs + 900_000,
        configOptions: { home, env },
        retryDelaysMs: []
      }),
      /共享额度上报密钥无效或已过期/
    );
  } finally {
    await new Promise(resolve => server.close(resolve));
    rmSync(dir, { recursive: true, force: true });
  }
});
