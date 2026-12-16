import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  AIW_DEVICE_RE,
  clearSyncConfigCache,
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
import {
  cleanupVerifiedLegacyTask,
  configureWorkbenchSync,
  disconnectWorkbenchSync,
  getWorkbenchSyncStatus,
  ipcLockEndpoint,
  runWorkbenchSyncNow,
  tryAcquireProcessLockOnce
} from '../lib/workbench-sync.mjs';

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

test('migration preserves a same-site legacy task until both Gemini quota windows are accepted', async () => {
  const home = mkdtempSync(join(tmpdir(), 'agy-quota-migration-'));
  try {
    const quotaPath = join(home, 'quota.json');
    const legacyPath = join(home, 'legacy.json');
    const unitDir = join(home, 'config', 'systemd', 'user');
    const legacyTimer = join(unitDir, 'aiw-agy-quota-sync.timer');
    const serverUrl = 'https://workbench.example.com';
    const nowMs = Date.now();
    mkdirSync(unitDir, { recursive: true });
    writeFileSync(legacyTimer, 'fixture');
    writeFileSync(legacyPath, JSON.stringify({ workbenchUrl: serverUrl, deviceId: 'legacy-device' }));
    const env = {
      AGY_COST_CONFIG_DIR: join(home, 'agy-config'),
      AGY_COST_QUOTA_STATE: quotaPath,
      AIW_SHARED_QUOTA_CONFIG: legacyPath,
      XDG_CONFIG_HOME: join(home, 'config')
    };
    const commands = [];
    const options = { home, env, platform: 'linux', execFn: (...args) => { commands.push(args); return ''; } };
    const reportWith = quotaUpdated => async (_url, init) => {
      const body = JSON.parse(init.body);
      assert.equal(body.deviceId, 'legacy-device');
      const quotaResults = body.quota.map(({ modelPool, windowKind }, i) => ({ modelPool, windowKind, status: i < quotaUpdated ? 'active' : 'archived' }));
      return Response.json({ status: 'stored', bucketsStored: body.buckets.length, quotaUpdated, quotaResults }, { status: 201 });
    };
    const paired = await configureWorkbenchSync({
      ...options, serverUrl, token: `aiw_sq_${'A'.repeat(43)}`, nowMs, fetcher: reportWith(0)
    });
    assert.equal(paired.uploaded, true);
    assert.equal(paired.legacyCleanup.removed, false);
    assert.equal((await cleanupVerifiedLegacyTask(options)).verified, false);
    assert.ok(existsSync(legacyTimer));
    assert.equal(commands.length, 0);

    writeFileSync(quotaPath, JSON.stringify({
      sampledAtMs: nowMs,
      buckets: ['5h', 'weekly'].map(window => ({
        pool: 'gemini', window, remainingFraction: 0.6, resetTimeMs: nowMs + 3_600_000
      }))
    }));
    await runWorkbenchSyncNow({ ...options, nowMs: nowMs + 300_000, fetcher: reportWith(1) });
    assert.equal((await cleanupVerifiedLegacyTask(options)).verified, false);
    assert.equal(commands.length, 0);

    await runWorkbenchSyncNow({ ...options, nowMs: nowMs + 600_000, fetcher: reportWith(2) });
    assert.ok(commands.some(([, args]) => args.includes('disable')), 'retry migration on the first confirmed sync');
    assert.equal(existsSync(legacyTimer), false);
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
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
        quotaResults: body.quota.map(({ modelPool, windowKind }) => ({ modelPool, windowKind, status: 'active' })),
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

    // Stale Powertools sample (>2h old) should be filtered out, fresh one kept
    writeFileSync(join(ptDir, 'quota-samples.json'), JSON.stringify([
      {
        id: 'secret@example.com::claude-weekly',
        resetTimeMs: nowMs + 4 * 86400_000,
        active: true,
        lastAt: nowMs - 3 * 3600_000,
        checkpoints: [{ atMs: nowMs - 3 * 3600_000, fraction: 0.90 }]
      },
      {
        id: 'secret@example.com::gemini-weekly',
        resetTimeMs: nowMs + 5 * 86400_000,
        active: true,
        lastAt: nowMs - 10 * 60_000,
        checkpoints: [{ atMs: nowMs - 10 * 60_000, fraction: 0.65 }]
      }
    ]));

    // CLI quota state with untouched 100% 3p-5h (claude dropped) + untouched 100% argon-5h (synthesized resetAt) + fresher gemini-5h
    const cliQuotaPath = join(dir, 'agy-cost-quota-state.json');
    writeFileSync(cliQuotaPath, JSON.stringify({
      sampledAtMs: nowMs - 60_000,
      buckets: [
        { pool: 'claude', window: '5h', bucketId: '3p-5h', remainingFraction: 1.0, resetTimeMs: 0, sampledAtMs: nowMs - 60_000 },
        { pool: 'argon', window: '5h', bucketId: 'argon-5h', remainingFraction: 1.0, resetTimeMs: 0, sampledAtMs: nowMs - 60_000 },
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
    assert.deepEqual(Object.keys(report).sort(), ['buckets', 'collection', 'deviceId', 'quota', 'sampledAt', 'version']);
    assert.equal(report.version, 1);
    assert.equal(report.deviceId, 'linux-dev-1');
    assert.equal(report.quota.length, 3);
    assert.ok(report.quota.every(q => Object.keys(q).sort().join(',') === 'modelPool,observedAt,remainingPercent,resetAt,resetEstimated,source,windowKind'));
    assert.ok(report.quota.some(q => q.modelPool === 'gemini' && q.windowKind === '5h' && q.remainingPercent === 80.25));
    assert.ok(report.quota.some(q => q.modelPool === 'gemini' && q.windowKind === 'weekly' && q.remainingPercent === 65));
    const argonSnap = report.quota.find(q => q.modelPool === 'argon' && q.windowKind === '5h');
    assert.ok(argonSnap);
    assert.equal(argonSnap.remainingPercent, 100);
    assert.equal(argonSnap.resetEstimated, true);
    assert.ok(Date.parse(argonSnap.resetAt) > nowMs);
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
    assert.equal(up1.uploadState.lastGeminiQuotaVerified, true);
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

test('sync-config encrypts token on win32 without writing plaintext and workbench-sync supports GUI pairing & cross-window dedupe', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-dpapi-wb-'));
  try {
    clearSyncConfigCache();
    const token = `aiw_sq_${'D'.repeat(43)}`;
    const env = {
      AGY_COST_CONFIG_DIR: join(dir, 'cfg'),
      AGY_COST_CACHE_DIR: join(dir, 'cache'),
      AGY_COST_QUOTA_STATE: join(dir, 'missing.json')
    };
    const protectToken = plain => `dpapi:${Buffer.from(plain, 'utf8').toString('base64')}`;
    const unprotectToken = cipher => Buffer.from(cipher.replace(/^dpapi:/, ''), 'base64').toString('utf8');

    const saved = saveSyncConfig({
      serverUrl: 'https://ai.ximulong.cn',
      token,
      source: 'both'
    }, { home: dir, env, platform: 'win32', protectToken, skipAcl: true });

    const rawOnDisk = readFileSync(saved.path, 'utf8');
    assert.ok(!rawOnDisk.includes(token), 'plaintext token must never be stored on Windows');
    assert.ok(rawOnDisk.includes('tokenEncrypted'));

    const loaded = readSyncConfig({ home: dir, env, platform: 'win32', unprotectToken });
    assert.equal(loaded.token, token);
    assert.equal(loaded.tokenProtected, true);

    // GUI workbench-sync flow (test-upload + save + masked status + cross-window dedupe + disconnect)
    let uploadCalls = 0;
    const mockFetch = async () => {
      uploadCalls++;
      return new Response(JSON.stringify({ status: 'stored', bucketsStored: 3, quotaUpdated: 2 }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' }
      });
    };
    const nowMs = 1_800_000_000_000;
    const cfgRes = await configureWorkbenchSync({
      serverUrl: 'https://ai.ximulong.cn',
      token,
      source: 'both',
      autoSync: true,
      cleanupLegacy: false,
      fetcher: mockFetch,
      nowMs,
      home: dir,
      env: { ...env, AGY_COST_CONFIG_DIR: join(dir, 'wb-cfg'), AGY_COST_CACHE_DIR: join(dir, 'wb-cache') },
      platform: 'linux'
    });
    assert.equal(cfgRes.ok, true);
    assert.equal(cfgRes.uploaded, true);
    assert.equal(cfgRes.bucketsStored, 3);
    assert.equal(uploadCalls, 1);

    const wbEnv = { ...env, AGY_COST_CONFIG_DIR: join(dir, 'wb-cfg'), AGY_COST_CACHE_DIR: join(dir, 'wb-cache') };
    const status = getWorkbenchSyncStatus({ home: dir, env: wbEnv, platform: 'linux' });
    assert.equal(status.configured, true);
    assert.equal(status.serverOrigin, 'https://ai.ximulong.cn');
    assert.equal(status.tokenMasked, maskToken(token));
    assert.ok(!JSON.stringify(status).includes(token), 'status payload must never leak raw token');

    // Another Antigravity window within 85% of interval should skip cleanly
    const deduped = await runWorkbenchSyncNow({
      force: false,
      quiet: true,
      fetcher: mockFetch,
      nowMs: nowMs + 120_000,
      home: dir,
      env: wbEnv,
      platform: 'linux'
    });
    assert.equal(deduped.status, 'skipped-recent');
    assert.equal(uploadCalls, 1);

    // Changing server origin without providing a new token MUST be rejected before any network request
    const callsBeforeOriginChange = uploadCalls;
    await assert.rejects(
      () => configureWorkbenchSync({
        serverUrl: 'https://other.example.com',
        token: '',
        cleanupLegacy: false,
        fetcher: mockFetch,
        nowMs: nowMs + 180_000,
        home: dir,
        env: wbEnv,
        platform: 'linux'
      }),
      /更换同步站点地址时必须重新输入/
    );
    assert.equal(uploadCalls, callsBeforeOriginChange);

    // Server echoing non-integer string in bucketsStored must be rejected by strict ACK validation and never leak token
    const evilFetch = async () => new Response(JSON.stringify({
      status: 'stored',
      bucketsStored: token,
      quotaUpdated: 'bad'
    }), { status: 201, headers: { 'Content-Type': 'application/json' } });
    await assert.rejects(
      () => runWorkbenchSyncNow({
        force: true,
        quiet: false,
        fetcher: evilFetch,
        nowMs: nowMs + 360_000,
        home: dir,
        env: wbEnv,
        platform: 'linux'
      }),
      /非预期的响应格式/
    );
    assert.ok(!JSON.stringify(getWorkbenchSyncStatus({ home: dir, env: wbEnv, platform: 'linux' })).includes(token));

    // Redirect (302) and 200 HTML page must be rejected for AI Workbench uploads
    await assert.rejects(
      () => runWorkbenchSyncNow({
        force: true,
        quiet: false,
        fetcher: async () => new Response('', { status: 302, headers: { location: '/login' } }),
        nowMs: nowMs + 420_000,
        home: dir,
        env: wbEnv,
        platform: 'linux'
      }),
      /重定向/
    );
    await assert.rejects(
      () => runWorkbenchSyncNow({
        force: true,
        quiet: false,
        fetcher: async () => new Response('<html>login</html>', { status: 200, headers: { 'Content-Type': 'text/html' } }),
        nowMs: nowMs + 480_000,
        home: dir,
        env: wbEnv,
        platform: 'linux'
      }),
      /非预期的响应格式/
    );

    // Status must NEVER expose raw serverUrl
    const safeStatus = getWorkbenchSyncStatus({ home: dir, env: wbEnv, platform: 'linux' });
    assert.equal('serverUrl' in safeStatus, false);

    // Concurrent disconnect during in-flight verification must abort saving (CAS check)
    let releaseVerify;
    const slowFetch = () => new Promise(resolve => {
      releaseVerify = () => resolve(new Response(JSON.stringify({ status: 'stored', bucketsStored: 0, quotaUpdated: 0 }), {
        status: 201,
        headers: { 'Content-Type': 'application/json' }
      }));
    });
    const pendingSave = configureWorkbenchSync({
      serverUrl: 'https://ai.ximulong.cn',
      token,
      cleanupLegacy: false,
      fetcher: slowFetch,
      nowMs: nowMs + 540_000,
      home: dir,
      env: wbEnv,
      platform: 'linux'
    });
    await new Promise(r => setTimeout(r, 20));
    const disc = await disconnectWorkbenchSync({ home: dir, env: wbEnv, platform: 'linux' });
    assert.equal(disc.deleted, true);
    assert.equal(disc.status.configured, false);
    releaseVerify();
    await assert.rejects(() => pendingSave, /已被其他窗口修改或解绑/);
    assert.equal(getWorkbenchSyncStatus({ home: dir, env: wbEnv, platform: 'linux' }).configured, false);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('process lock enforces exclusivity, fail-closed errors and configDir co-location', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cost-lock-'));
  try {
    const lockPath = join(dir, 'sync-config.lock');

    // 1. Linux kernel flock inside user-private directory: exclusive acquisition, busy -> null, immediate reacquire after release
    if (process.platform === 'linux') {
      const h1 = await tryAcquireProcessLockOnce(lockPath, { hostPlatform: 'linux' });
      assert.ok(h1);
      assert.equal(existsSync(lockPath), true);
      const h2 = await tryAcquireProcessLockOnce(lockPath, { hostPlatform: 'linux' });
      assert.equal(h2, null);
      await h1.release();
      const h3 = await tryAcquireProcessLockOnce(lockPath, { hostPlatform: 'linux' });
      assert.ok(h3);
      await h3.release();
      // Lock file inode is never unlinked so all processes always lock the same inode.
      assert.equal(existsSync(lockPath), true);
    }

    // 2. Linux flock non-busy errors (missing binary / non-11 exit / world-writable dir) MUST fail closed
    await assert.rejects(
      () => tryAcquireProcessLockOnce(lockPath, { hostPlatform: 'linux', flockBin: '' }),
      /无法获取跨进程同步锁/
    );
    await assert.rejects(
      () => tryAcquireProcessLockOnce(lockPath, {
        hostPlatform: 'linux',
        flockBin: '/usr/bin/flock',
        spawnFn: () => ({
          stderr: { on() {} },
          once(ev, fn) {
            if (ev === 'exit') queueMicrotask(() => fn(1, null));
          }
        })
      }),
      /无法获取跨进程同步锁/
    );
    if (process.platform === 'linux') {
      const worldWritableDir = join(dir, 'shared-world');
      mkdirSync(worldWritableDir, { mode: 0o700 });
      chmodSync(worldWritableDir, 0o777);
      await assert.rejects(
        () => tryAcquireProcessLockOnce(join(worldWritableDir, 'sync-config.lock'), { hostPlatform: 'linux' }),
        /配置目录权限过宽/
      );
      // Even if leaf config dir is 0o700, a shared writable non-sticky ancestor allows renaming it -> must fail closed.
      const nestedPrivateCfg = join(worldWritableDir, 'private-cfg');
      mkdirSync(nestedPrivateCfg, { mode: 0o700 });
      await assert.rejects(
        () => tryAcquireProcessLockOnce(join(nestedPrivateCfg, 'sync-config.lock'), { hostPlatform: 'linux' }),
        /祖先目录权限过宽/
      );
      // Symlink placed inside a shared writable ancestor pointing to a valid private dir must ALSO fail closed before resolution.
      const validPrivateTarget = join(dir, 'valid-private-target');
      mkdirSync(validPrivateTarget, { mode: 0o700 });
      const symlinkViaShared = join(worldWritableDir, 'cfg-link');
      symlinkSync(validPrivateTarget, symlinkViaShared);
      await assert.rejects(
        () => tryAcquireProcessLockOnce(join(symlinkViaShared, 'sync-config.lock'), { hostPlatform: 'linux' }),
        /祖先目录权限过宽/
      );
      // Symlink in a private dir that hops through a shared writable dir to a private target must ALSO fail closed.
      const doubleHopLink = join(dir, 'hop-to-shared');
      symlinkSync(worldWritableDir, doubleHopLink);
      await assert.rejects(
        () => tryAcquireProcessLockOnce(join(doubleHopLink, 'cfg-link', 'sync-config.lock'), { hostPlatform: 'linux' }),
        /祖先目录权限过宽/
      );
      // Symlink followed by `..` (`link/../real-cfg`) must resolve the symlink BEFORE applying `..` (exact POSIX semantics)
      // and must NOT skip validating the symlink target's parent directory.
      const realParent = join(dir, 'real-parent');
      const realSub = join(realParent, 'sub');
      const realCfg = join(realParent, 'real-cfg');
      mkdirSync(realSub, { recursive: true, mode: 0o700 });
      mkdirSync(realCfg, { recursive: true, mode: 0o700 });
      const linkToSub = join(dir, 'link-to-sub');
      symlinkSync(realSub, linkToSub);
      const dotDotLockPath = `${linkToSub}/../real-cfg/sync-config.lock`;
      const dotDotLock = await tryAcquireProcessLockOnce(dotDotLockPath, { hostPlatform: 'linux' });
      assert.ok(dotDotLock);
      assert.equal(existsSync(join(realCfg, 'sync-config.lock')), true);
      // Second lock on the canonical realCfg path must see busy (proving both bound the exact same inode!)
      const conflictLock = await tryAcquireProcessLockOnce(join(realCfg, 'sync-config.lock'), { hostPlatform: 'linux' });
      assert.equal(conflictLock, null);
      await dotDotLock.release();
      // Saving via configureWorkbenchSync and reading via readSyncConfig / syncConfigPath with the same
      // AGY_COST_CONFIG_DIR=`link/../real-cfg` must resolve to the exact same sync.json file.
      const dotDotEnv = { AGY_COST_CONFIG_DIR: `${linkToSub}/../real-cfg`, AGY_COST_CACHE_DIR: join(dir, 'dotdot-cache') };
      const dotDotTok = `aiw_sq_${'c'.repeat(43)}`;
      await configureWorkbenchSync({
        serverUrl: 'https://ai.ximulong.cn',
        token: dotDotTok,
        testAndUpload: false,
        cleanupLegacy: false,
        nowMs: Date.now(),
        home: dir,
        env: dotDotEnv,
        platform: 'linux'
      });
      assert.equal(syncConfigPath({ home: dir, env: dotDotEnv, platform: 'linux' }), join(realCfg, 'sync.json'));
      const readBack = readSyncConfig({ home: dir, env: dotDotEnv, platform: 'linux' });
      assert.equal(readBack?.token, dotDotTok);
      // Missing directory followed by `..` must fail consistently in BOTH read and locked write paths (never silently diverge).
      const missingDotDotEnv = { AGY_COST_CONFIG_DIR: `${dir}/missing-dir/../real-cfg`, AGY_COST_CACHE_DIR: join(dir, 'dotdot-cache') };
      assert.throws(
        () => syncConfigPath({ home: dir, env: missingDotDotEnv, platform: 'linux' }),
        /不存在的目录后包含 "\.\."/
      );
      await assert.rejects(
        () => tryAcquireProcessLockOnce(`${dir}/missing-dir/../real-cfg/sync-config.lock`, { hostPlatform: 'linux' }),
        /不存在的目录后包含 "\.\."/
      );
      // And a symlink target containing `sublink/..` where sublink crosses a shared writable dir must still be rejected.
      const linkViaSharedParent = join(dir, 'link-dotdot-shared');
      symlinkSync(`${doubleHopLink}/../valid-private-target`, linkViaSharedParent);
      await assert.rejects(
        () => tryAcquireProcessLockOnce(join(linkViaSharedParent, 'sync-config.lock'), { hostPlatform: 'linux' }),
        /祖先目录权限过宽/
      );
    }

    // 3. Shared AGY_COST_CONFIG_DIR with DIFFERENT AGY_COST_CACHE_DIR must still share sync-config.lock and epoch
    const sharedCfgDir = join(dir, 'shared-cfg');
    const envA = { AGY_COST_CONFIG_DIR: sharedCfgDir, AGY_COST_CACHE_DIR: join(dir, 'cache-a') };
    const envB = { AGY_COST_CONFIG_DIR: sharedCfgDir, AGY_COST_CACHE_DIR: join(dir, 'cache-b') };
    const token = `aiw_sq_${'b'.repeat(43)}`;
    let releaseVerify;
    const pendingSave = configureWorkbenchSync({
      serverUrl: 'https://ai.ximulong.cn',
      token,
      cleanupLegacy: false,
      fetcher: () => new Promise(resolve => {
        releaseVerify = () => resolve(new Response(JSON.stringify({ status: 'stored', bucketsStored: 0, quotaUpdated: 0 }), {
          status: 201,
          headers: { 'Content-Type': 'application/json' }
        }));
      }),
      nowMs: Date.now(),
      home: dir,
      env: envA,
      platform: 'linux'
    });
    await new Promise(r => setTimeout(r, 20));
    await disconnectWorkbenchSync({ home: dir, env: envB, platform: 'linux' });
    releaseVerify();
    await assert.rejects(() => pendingSave, /已被其他窗口修改或解绑/);
    assert.equal(existsSync(join(sharedCfgDir, 'sync-config-epoch.txt')), true);

    // 4. Windows named pipe: case-insensitive path normalization + EACCES treated as busy + non-busy error fails closed
    const makeErrServer = code => () => {
      const listeners = {};
      return {
        once(ev, fn) { listeners[ev] = fn; },
        close() {},
        listen() {
          const err = new Error(`mock ${code}`);
          err.code = code;
          queueMicrotask(() => listeners.error?.(err));
        }
      };
    };
    const winEpA = ipcLockEndpoint(join(dir, 'Sync-Config.LOCK'), 'win32');
    const winEpB = ipcLockEndpoint(join(dir, 'sync-config.lock'), 'win32');
    assert.equal(winEpA, winEpB);
    assert.match(winEpA, /^\\\\\.\\pipe\\agy-cost-lock-[0-9a-f]{28}$/);
    const winBusy = await tryAcquireProcessLockOnce(lockPath, { hostPlatform: 'win32', createServerFn: makeErrServer('EACCES') });
    assert.equal(winBusy, null);
    await assert.rejects(
      () => tryAcquireProcessLockOnce(lockPath, { hostPlatform: 'win32', createServerFn: makeErrServer('ENOTSUP') }),
      /无法获取跨进程同步锁 \(ENOTSUP\)/
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('macOS lock uses atomic O_EXLOCK and releases without unlinking', { skip: process.platform === 'win32' }, async () => {
  const dir = mkdtempSync(join(tmpdir(), 'agy-cost-darwin-lock-'));
  try {
    const lockPath = join(dir, 'sync-config.lock');
    const openCalls = [];
    const closeCalls = [];
    let held = false;
    const mockOpen = (p, flags, mode) => {
      openCalls.push({ p, flags, mode });
      if (held) {
        const err = new Error('resource busy');
        err.code = 'EAGAIN';
        throw err;
      }
      held = true;
      return 77;
    };
    const mockClose = fd => {
      closeCalls.push(fd);
      held = false;
    };
    const mockFstat = () => ({
      isFile: () => true,
      uid: typeof process.getuid === 'function' ? process.getuid() : 0,
      mode: 0o100600
    });
    const macH1 = await tryAcquireProcessLockOnce(lockPath, { hostPlatform: 'darwin', openFn: mockOpen, closeFn: mockClose, fstatFn: mockFstat });
    assert.ok(macH1);
    assert.equal(openCalls.length, 1);
    assert.ok((openCalls[0].flags & 0x20) !== 0, 'darwin lock must pass O_EXLOCK (0x20)');
    const macBusy = await tryAcquireProcessLockOnce(lockPath, { hostPlatform: 'darwin', openFn: mockOpen, closeFn: mockClose, fstatFn: mockFstat });
    assert.equal(macBusy, null);
    await macH1.release();
    await macH1.release(); // idempotent release
    assert.deepEqual(closeCalls, [77]);
    await assert.rejects(
      () => tryAcquireProcessLockOnce(lockPath, {
        hostPlatform: 'darwin',
        openFn: () => {
          const err = new Error('operation not supported');
          err.code = 'EOPNOTSUPP';
          throw err;
        },
        closeFn: mockClose,
        fstatFn: mockFstat
      }),
      /无法获取跨进程同步锁 \(EOPNOTSUPP\)/
    );
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
