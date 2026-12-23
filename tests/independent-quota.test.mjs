import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, mkdirSync, writeFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { queryOfficialQuota } from '../lib/official-quota.mjs';
import { buildAiWorkbenchReport, prepareUploadReport, uploadTeamQuotaReport } from '../lib/uploader.mjs';
import { inspectQuotaSources } from '../lib/cycle-state.mjs';
import { saveSyncConfig } from '../lib/sync-config.mjs';
import { runWorkbenchSyncNow } from '../lib/workbench-sync.mjs';
import { main } from '../cli.mjs';
import { buildSchedulePlan } from '../lib/scheduler.mjs';
import { buildInstalledMcpConfig } from '../install-plugin.mjs';

const nowMs = Date.now();
const hour = 3600_000;
const resetTimeMs = nowMs + 3 * hour;
const config = { deviceId: 'fixture', protocol: 'ai-workbench', serverUrl: 'https://example.invalid', token: `aiw_sq_${'a'.repeat(43)}`, source: 'both' };
const bucket = (window, remainingFraction, sampledAtMs = nowMs) => ({ pool: 'gemini', bucketId: `gemini-${window}`, window, remainingFraction, sampledAtMs, resetTimeMs });
const response = buckets => ({ stdout: JSON.stringify({ command: { name: 'usage', data: { groups: [{ name: 'Gemini Models', buckets }] } } }) });
const week = { id: 'gemini-weekly', window: 'weekly', remaining_fraction: 0.4136, reset_time: new Date(resetTimeMs).toISOString() };

test('headless CLI queries inherit a plain local listener, never remote or authenticated proxies', async t => {
  const opts = setup(t);
  const proxy = 'http://127.0.0.1:7890';
  const plan = value => buildSchedulePlan({ platform: 'linux', home: opts.home, cliPath: 'fixture', env: { HTTPS_PROXY: value } });
  assert.ok(plan(proxy).files[0].content.includes(`AGY_COST_LOCAL_HTTPS_PROXY=${proxy}`));
  for (const value of ['http://other.invalid:3111', 'http://user:secret@localhost:9876', proxy + '/private', proxy + '?param=1']) {
    assert.ok(!plan(value).files[0].content.includes('AGY_COST_LOCAL_HTTPS_PROXY'));
  }
  const { tracker } = buildInstalledMcpConfig({}, { env: { https_proxy: proxy } }).mcpServers;
  const env = { ...opts.env, ...tracker.env };
  const result = await queryOfficialQuota({ ...opts, env, run: async (_bin, _args, options) => {
    assert.equal(options.env.HTTPS_PROXY, proxy);
    return response([week]);
  } });
  assert.equal(result.status, 'ok');
  assert.ok(!env.HTTPS_PROXY);
});
function setup(t) {
  const home = mkdtempSync(join(tmpdir(), 'agy-standalone-'));
  t.after(() => rmSync(home, { recursive: true, force: true }));
  const env = { AGY_COST_CACHE_DIR: join(home, 'cache'), AGY_COST_CONFIG_DIR: join(home, 'config'), AGY_COST_AGY_BIN: process.execPath };
  return { home, tempDir: home, nowMs, env, config, ratesOverride: [] };
}
function write(path, data) { writeFileSync(path, JSON.stringify(data), { mode: 0o600 }); }

test('scheduled sync spawns the quota command without an AbortSignal and submits the observed window', async t => {
  const opts = { ...setup(t), platform: 'linux' };
  // Use the running Node executable as the CLI and its first argument as a script.
  writeFileSync(join(opts.home, 'usage'), `if (process.argv[2] !== '--json') process.exit(1);\nprocess.stdout.write(${JSON.stringify(response([week]).stdout)});\n`);
  saveSyncConfig(config, opts);
  let submitted;
  const sync = await runWorkbenchSyncNow({ ...opts, force: false, quiet: true, fetcher: async (_, init) => {
    submitted = JSON.parse(init.body);
    return Response.json({ status: 'stored', bucketsStored: 0, quotaUpdated: 1,
      quotaResults: [{ modelPool: 'gemini', windowKind: 'weekly', status: 'active' }] }, { status: 201 });
  } });
  assert.equal(sync.status, 'uploaded');
  assert.equal(submitted.collection.cli, 'ok');
  assert.equal(submitted.quota[0].source, 'agy-cli-usage');
  assert.equal(submitted.quota[0].remainingPercent, 41.36);
});

test('official CLI works without PowerTools and a weekly-only response cannot resurrect a cached short window', async t => {
  const opts = setup(t);
  write(join(opts.home, 'agy-cost-quota-state.json'), { buckets: [bucket('5h', .2)] });
  let calls = 0;
  const run = async (bin, args, options) => {
    calls++;
    assert.equal(bin, process.execPath);
    assert.deepEqual(args, ['usage', '--json']);
    assert.equal(options.windowsHide, true);
    assert.ok(options.timeout >= 30_000);
    return response([week, { ...week, id: 'gemini-daily', window: 'daily' }]);
  };
  const { report } = await prepareUploadReport({ ...opts, run });
  assert.deepEqual(report.collection, { usage: 'empty', cli: 'ok', '5h': 'not-returned', weekly: 'observed' });
  assert.deepEqual(report.quota, [{ modelPool: 'gemini', windowKind: 'weekly', remainingPercent: 41.36,
    source: 'agy-cli-usage', observedAt: new Date(nowMs).toISOString(), resetEstimated: false, resetAt: week.reset_time }]);
  assert.deepEqual((await prepareUploadReport({ ...opts, run })).report, report);
  assert.equal(calls, 1);
  const { report: refreshed } = await prepareUploadReport({ ...opts, run: async () => response([
    { ...week, remaining_fraction: undefined, remaining_amount: 10 }, { id: 'gemini-5h', window: '5h', remaining_fraction: 0, reset_in_seconds: 600 }
  ]), force: true });
  assert.equal(refreshed.collection.weekly, 'invalid');
  assert.equal(refreshed.quota.length, 1);
  assert.equal(refreshed.quota[0].remainingPercent, 0);
  assert.equal(Date.parse(refreshed.quota[0].resetAt), nowMs + 600_000);
});

test('timeout falls back to scoped PowerTools snapshots, never mixes accounts, and handles ambiguous selections', async t => {
  const opts = setup(t);
  const desktop = join(opts.home, '.gemini', 'antigravity');
  const pt = join(desktop, 'plugin_data', 'agy-powertools');
  mkdirSync(pt, { recursive: true });
  const accounts = [{ id: 'A', email: 'a@example.invalid' }, { id: 'B', email: 'b@example.invalid' }];
  const sample = (email, fraction) => ({ id: `${email}::gemini-weekly`, active: true, resetTimeMs,
    lastAt: nowMs, checkpoints: [{ atMs: nowMs - 3 * hour, fraction: .9 }], curve: [{ atMs: nowMs - 2000, fraction }] });
  write(join(pt, 'accounts.json'), { activeId: 'A', accounts });
  write(join(pt, 'quota-samples.json'), [sample(accounts[0].email, .54), sample(accounts[1].email, .05)]);
  const snap = (fraction, at) => ({ observedAt: at, groups: [{ buckets: [{ bucketId: 'gemini-weekly', remainingFraction: fraction, resetTimeMs }] }] });
  write(join(pt, 'quota-snapshots.json'), { [accounts[0].email]: snap(.51, nowMs - 1000), [accounts[1].email]: snap(.05, nowMs) });
  const result = await prepareUploadReport({ ...opts, run: async () => { throw Error('timeout'); } });
  assert.equal(result.report.collection.cli, 'failed');
  assert.equal(result.report.quota[0].remainingPercent, 51);
  assert.equal(result.report.quota[0].source, 'powertools-snapshots');
  assert.ok(!JSON.stringify(result.report).includes('@'));
  assert.equal(buildAiWorkbenchReport({ ...opts, config: { ...config, source: 'cli' } }).report.quota.length, 0);
  write(join(pt, 'accounts.json'), { accounts });
  assert.equal(buildAiWorkbenchReport(opts).report.collection.weekly, 'ambiguous');
  rmSync(join(pt, 'quota-snapshots.json'));
  write(join(pt, 'accounts.json'), { activeId: 'A', accounts });
  assert.equal(buildAiWorkbenchReport(opts).report.quota[0].remainingPercent, 54);
  rmSync(join(pt, 'quota-samples.json'));
  write(join(pt, 'accounts.json'), { activeId: 'A', accounts: [{ ...accounts[0], groups: snap(.43).groups, quotaObservedAtMs: nowMs }] });
  assert.equal(inspectQuotaSources(desktop, nowMs, undefined, opts).weekly.gemini.fraction, .43);
});

test('bridge windows are selected individually, stale, undated and expired observations do not win', t => {
  const opts = setup(t);
  const path = join(opts.home, 'agy-cost-quota-state.json');
  write(path, { buckets: [bucket('weekly', .4), bucket('5h', .2), bucket('daily', .17)] });
  if (process.platform !== 'win32') {
    opts.env.XDG_RUNTIME_DIR = join(opts.home, 'run');
    mkdirSync(opts.env.XDG_RUNTIME_DIR);
    write(join(opts.env.XDG_RUNTIME_DIR, 'agy-cost-quota-state.json'), { buckets: [bucket('weekly', .76, nowMs - 15000)] });
    assert.deepEqual(buildAiWorkbenchReport(opts).report.quota.map(q => q.remainingPercent), [20, 40]);
  }
  assert.deepEqual(buildAiWorkbenchReport({ ...opts, platform: 'win32' }).report.quota, []);
  opts.env.AGY_COST_QUOTA_STATE = path;
  assert.equal(buildAiWorkbenchReport({ ...opts, platform: 'win32' }).report.quota.length, 2);
  assert.deepEqual(buildAiWorkbenchReport({ ...opts, config: { ...config, source: 'desktop' } }).report.quota, []);
  write(path, { buckets: [bucket('weekly', .9, null), bucket('5h', .87, nowMs - hour - 1), { ...bucket('5h', .8), resetTimeMs: nowMs }] });
  const { report } = buildAiWorkbenchReport(opts);
  assert.equal(report.collection['5h'], 'expired');
  assert.deepEqual(report.quota, []);
});

test('failed scan still sends quota while scheduled jobs honor pause', async t => {
  const opts = setup(t);
  const dir = join(opts.home, '.gemini', 'antigravity-cli', 'conversations');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'broken.db'), 'corrupt file');
  const { report } = await prepareUploadReport({ ...opts, run: async () => response([week]) });
  assert.equal(report.collection.usage, 'partial');
  assert.equal(report.quota.length, 1);
  assert.deepEqual(report.buckets, []);
  saveSyncConfig({ ...config, autoSync: false }, { ...opts, platform: 'linux' });
  assert.equal((await main(['--upload', '--quiet'], { ...opts, platform: 'linux' })).status, 'paused');
});

test('only confirmed current observations enable migration, weekly-only needs two distinct official queries', async t => {
  const opts = setup(t);
  const { report } = await prepareUploadReport({ ...opts, run: async () => response([week]) });
  const send = async (at, status) => uploadTeamQuotaReport({ config, nowMs: at, configOptions: opts, force: true,
    report: { ...report, sampledAt: new Date(at).toISOString(), quota: report.quota.map(q => ({ ...q, observedAt: new Date(at).toISOString() })) },
    fetcher: async () => Response.json({ status: 'stored', quotaUpdated: 1,
      quotaResults: [{ windowKind: 'weekly', modelPool: 'gemini', status }] }, { status: 201 }) });
  assert.equal((await send(nowMs, 'archived')).uploadState.lastGeminiQuotaVerified, false);
  assert.equal((await send(nowMs + 300_000, 'active')).uploadState.lastGeminiQuotaVerified, false);
  assert.equal((await send(nowMs + 600_000, 'active')).uploadState.lastGeminiQuotaVerified, true);
  assert.equal((await send(nowMs + 900_000, 'ignored')).uploadState.lastGeminiQuotaVerified, false);
});

test('strict older sites receive only fresh official percentages, never a fabricated timestamp', async t => {
  const opts = setup(t);
  const official = await queryOfficialQuota({ ...opts, run: async () => response([week]) });
  const { report } = buildAiWorkbenchReport({ ...opts, official });
  const requests = [];
  const result = await uploadTeamQuotaReport({ config, report, nowMs, configOptions: opts, retryDelaysMs: [],
    fetcher: async (_, init) => {
      requests.push(JSON.parse(init.body));
      return requests.length === 1 ? Response.json({ error: '共享额度上报格式无效' }, { status: 400 })
        : Response.json({ status: 'stored', quotaUpdated: 1 }, { status: 201 });
    } });
  assert.equal(requests.length, 2);
  assert.deepEqual(requests[1].quota, [{ modelPool: 'gemini', windowKind: 'weekly', remainingPercent: 41.36, resetAt: week.reset_time }]);
  assert.equal(result.uploadState.legacyServer, true);
  assert.equal(result.uploadState.lastGeminiQuotaVerified, false);
});
