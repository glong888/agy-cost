/**
 * Team quota upload client: builds standardized v1 snapshots, avoids redundant traffic via
 * stable fingerprinting + heartbeat, retries transient 5xx/network failures, and runs daemon loops.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPricingStore } from './pricing.mjs';
import { createProxyFetcher } from './proxy.mjs';
import { collectSharedQuotaSnapshot } from './quota-reader.mjs';
import { readUploadState, resolveCacheDir, saveUploadState } from './sync-config.mjs';
import {
  collectUsageEvents,
  quotaPoolOfModel,
  resolveTargets,
  resolveWindow,
  summarizeWindow
} from './usage-core.mjs';

const roundUsd = val => Number(Number(val || 0).toFixed(6));

function buildWindowSection(
  events,
  fallbackStartMs,
  endMs,
  rates,
  { pricingMode, timeField, poolStarts, windowKind, hasArgonPool, cycleSource, buckets }
) {
  const sum = summarizeWindow(events, fallbackStartMs, endMs, rates, {
    pricingMode,
    timeField,
    poolStarts,
    windowKind,
    hasArgonPool
  });

  const poolKeys = new Set(['gemini', 'claude', ...poolStarts.keys()]);
  const bucketMap = new Map();
  for (const b of buckets || []) {
    if (b.window === (windowKind === 'weekly' ? 'weekly' : '5h')) bucketMap.set(b.pool, b);
  }

  const pools = {};
  for (const pk of poolKeys) {
    const pEvents = events.filter(ev => quotaPoolOfModel(ev.model, hasArgonPool) === pk);
    const pStart = poolStarts.get(pk);
    const sMs = pStart && Number.isFinite(windowKind === 'weekly' ? pStart.sWeek : pStart.s5h)
      ? (windowKind === 'weekly' ? pStart.sWeek : pStart.s5h)
      : fallbackStartMs;
    const pSum = summarizeWindow(pEvents, sMs, endMs, rates, { pricingMode, timeField });
    const bucket = bucketMap.get(pk);
    pools[pk] = {
      costUsd: roundUsd(pSum.costUsd),
      requests: pSum.requests,
      totalTokens: pSum.totalTokens,
      cycleStartMs: pStart ? sMs : null,
      resetTimeMs: bucket?.resetTimeMs ?? null
    };
  }

  const activeSpendStarts = Object.values(pools)
    .filter(p => (p.costUsd > 0 || p.requests > 0) && Number.isFinite(p.cycleStartMs))
    .map(p => p.cycleStartMs);
  const allPoolStarts = Object.values(pools)
    .map(p => p.cycleStartMs)
    .filter(Number.isFinite);
  const effectiveCycleStart = activeSpendStarts.length > 0
    ? Math.min(...activeSpendStarts)
    : (Number.isFinite(pools.gemini?.cycleStartMs)
      ? pools.gemini.cycleStartMs
      : (allPoolStarts.length > 0 ? Math.min(...allPoolStarts) : fallbackStartMs));

  const bySource = {};
  for (const s of sum.sources) {
    bySource[s.source] = {
      costUsd: roundUsd(s.costUsd),
      requests: s.requests,
      totalTokens: s.totalTokens
    };
  }

  return {
    cycleStartMs: effectiveCycleStart,
    cycleStartAt: new Date(effectiveCycleStart).toISOString(),
    cycleSource,
    endMs,
    requests: sum.requests,
    pricedRequests: sum.pricedRequests,
    unpricedRequests: sum.unpricedRequests,
    inputTokens: sum.inputTokens,
    cacheReadTokens: sum.cacheReadTokens,
    outputTokens: sum.outputTokens,
    totalTokens: sum.totalTokens,
    costUsd: roundUsd(sum.costUsd),
    pools,
    bySource
  };
}

export function buildTeamQuotaReport({
  config,
  cliVersion = '1.1.0',
  nowMs = Date.now(),
  home = homedir(),
  env = process.env,
  tempDir = tmpdir(),
  platform = process.platform,
  start5hMs = null,
  startWeekMs = null,
  ratesOverride = null
} = {}) {
  const desktopDir = resolveTargets('desktop', { home, env })[0].dir;
  const targets = resolveTargets(config.source || 'both', { home, env })
    .filter(t => existsSync(join(t.dir, 'conversations')));

  const cacheDir = resolveCacheDir({ home, env, platform });
  const pricingStore = createPricingStore(cacheDir, { home, env });
  const desktopPricingStore = createPricingStore(join(desktopDir, 'plugin_data', 'agy-powertools'), { home, env });
  let rates = ratesOverride;
  if (!rates) {
    const localPricing = pricingStore.get();
    const deskPricing = desktopPricingStore.get();
    rates = (localPricing.status !== 'live' && deskPricing.status === 'live') ? deskPricing.rates : localPricing.rates;
  }

  const quota = collectSharedQuotaSnapshot({ desktopDir, home, env, tempDir, nowMs });
  const poolStarts = new Map(quota.poolStarts);
  const hasArgonPool = poolStarts.has('argon');

  const winToday = resolveWindow('today', { nowMs });
  const def5hMs = Number.isFinite(start5hMs) ? start5hMs : (nowMs - 5 * 3600_000);
  const defWeekMs = Number.isFinite(startWeekMs) ? startWeekMs : (nowMs - 7 * 86400_000);

  let minTs = Math.min(def5hMs, defWeekMs, winToday.startMs);
  for (const ps of poolStarts.values()) {
    if (Number.isFinite(ps.s5h)) minTs = Math.min(minTs, ps.s5h);
    if (Number.isFinite(ps.sWeek)) minTs = Math.min(minTs, ps.sWeek);
  }

  const { events, scanStats } = targets.length > 0
    ? collectUsageEvents(targets, { minTimestampMs: minTs, maxTimestampMs: nowMs })
    : { events: [], scanStats: { totalDbs: 0, scannedDbs: 0, skippedColdDbs: 0, failedDbs: 0, untimedSkipped: 0 } };

  const weeklyCycleSource = Number.isFinite(startWeekMs)
    ? 'explicit'
    : (quota.buckets.some(b => b.window === 'weekly') ? (quota.source || 'detected') : 'rolling-7d');
  const fiveHourCycleSource = Number.isFinite(start5hMs)
    ? 'explicit'
    : (quota.buckets.some(b => b.window === '5h') ? (quota.source || 'detected') : 'rolling-5h');

  const weekly = buildWindowSection(events, defWeekMs, nowMs, rates, {
    pricingMode: config.pricingMode,
    timeField: 'billedAt',
    poolStarts: Number.isFinite(startWeekMs) ? new Map() : poolStarts,
    windowKind: 'weekly',
    hasArgonPool,
    cycleSource: weeklyCycleSource,
    buckets: quota.buckets
  });

  const fiveHour = buildWindowSection(events, def5hMs, nowMs, rates, {
    pricingMode: config.pricingMode,
    timeField: 'billedAt',
    poolStarts: Number.isFinite(start5hMs) ? new Map() : poolStarts,
    windowKind: '5h',
    hasArgonPool,
    cycleSource: fiveHourCycleSource,
    buckets: quota.buckets
  });

  const sumToday = summarizeWindow(events, winToday.startMs, winToday.endMs, rates, {
    pricingMode: config.pricingMode
  });

  const report = {
    version: 1,
    provider: 'antigravity',
    eventId: randomUUID(),
    sampledAt: new Date(nowMs).toISOString(),
    cliVersion,
    pricingMode: config.pricingMode,
    member: {
      id: config.memberId,
      name: config.memberName
    },
    device: {
      id: config.deviceId,
      name: config.deviceName,
      platform,
      source: config.source
    },
    windows: {
      weekly,
      fiveHour,
      today: {
        cycleStartMs: winToday.startMs,
        cycleStartAt: new Date(winToday.startMs).toISOString(),
        endMs: nowMs,
        requests: sumToday.requests,
        inputTokens: sumToday.inputTokens,
        cacheReadTokens: sumToday.cacheReadTokens,
        outputTokens: sumToday.outputTokens,
        totalTokens: sumToday.totalTokens,
        costUsd: roundUsd(sumToday.costUsd)
      }
    },
    sharedQuota: {
      source: quota.source,
      sampledAt: quota.sampledAtMs ? new Date(quota.sampledAtMs).toISOString() : null,
      buckets: quota.buckets.map(b => ({
        pool: b.pool,
        window: b.window,
        bucketId: b.bucketId,
        remainingFraction: b.remainingFraction,
        remainingPercent: b.remainingPercent,
        usedPercent: b.usedPercent,
        resetTimeMs: b.resetTimeMs,
        resetAt: b.resetTimeMs ? new Date(b.resetTimeMs).toISOString() : null
      }))
    }
  };

  return { report, scanStats, scannedTargets: targets };
}

export function computeReportFingerprint(report) {
  const stable = {
    version: report.version,
    pricingMode: report.pricingMode,
    memberId: report.member?.id,
    deviceId: report.device?.id,
    source: report.device?.source,
    weekly: {
      cycleStartMs: report.windows?.weekly?.cycleStartMs,
      requests: report.windows?.weekly?.requests,
      totalTokens: report.windows?.weekly?.totalTokens,
      costUsd: report.windows?.weekly?.costUsd,
      pools: report.windows?.weekly?.pools
    },
    fiveHour: {
      cycleStartMs: report.windows?.fiveHour?.cycleStartMs,
      requests: report.windows?.fiveHour?.requests,
      totalTokens: report.windows?.fiveHour?.totalTokens,
      costUsd: report.windows?.fiveHour?.costUsd,
      pools: report.windows?.fiveHour?.pools
    },
    buckets: (report.sharedQuota?.buckets || []).map(b => ({
      pool: b.pool,
      window: b.window,
      remainingFraction: b.remainingFraction,
      resetTimeMs: b.resetTimeMs
    }))
  };
  return createHash('sha256').update(JSON.stringify(stable)).digest('hex');
}

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

export async function uploadTeamQuotaReport({
  config,
  report,
  fetcher = null,
  dryRun = false,
  force = false,
  nowMs = Date.now(),
  configOptions = {},
  timeoutMs = 10_000,
  retryDelaysMs = [500, 1500]
} = {}) {
  if (dryRun) {
    return { status: 'dry-run', payload: report };
  }

  const fp = computeReportFingerprint(report);
  const prevState = readUploadState(configOptions);
  const heartbeatMs = (config.heartbeatSec || 1800) * 1000;
  const elapsed = nowMs - (Number(prevState.lastUploadedAtMs) || 0);
  if (!force && prevState.lastStatus === 'ok' && prevState.lastFingerprint === fp && elapsed >= 0 && elapsed < heartbeatMs) {
    return { status: 'skipped-unchanged', lastUploadedAtMs: prevState.lastUploadedAtMs, fingerprint: fp };
  }

  const doFetch = fetcher || createProxyFetcher({ home: configOptions.home, env: configOptions.env });
  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'User-Agent': `agy-cost/${report.cliVersion || '1.1.0'}`,
    'X-Event-Id': report.eventId
  };
  if (config.token) headers.Authorization = `Bearer ${config.token}`;

  const body = JSON.stringify(report);
  let lastError = null;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    try {
      const res = await doFetch(config.serverUrl, {
        method: 'POST',
        headers,
        body,
        signal: AbortSignal.timeout(timeoutMs),
        timeoutMs
      });
      if (res.ok) {
        let responseBody = null;
        try { responseBody = JSON.parse(await res.text()); } catch {}
        saveUploadState({
          lastFingerprint: fp,
          lastUploadedAtMs: nowMs,
          lastStatus: 'ok',
          lastHttpStatus: res.status,
          lastError: null
        }, configOptions);
        return { status: 'uploaded', httpStatus: res.status, responseBody, fingerprint: fp };
      }
      const errText = await res.text().catch(() => '');
      const msg = `服务器返回 HTTP ${res.status}${errText ? `: ${errText.slice(0, 160)}` : ''}`;
      if (res.status < 500 && res.status !== 429) {
        throw Object.assign(new Error(msg), { noRetry: true, httpStatus: res.status });
      }
      lastError = new Error(msg);
    } catch (err) {
      if (err?.noRetry) {
        saveUploadState({
          ...prevState,
          lastStatus: 'error',
          lastHttpStatus: err.httpStatus || null,
          lastError: err.message,
          lastAttemptAtMs: nowMs
        }, configOptions);
        throw err;
      }
      lastError = err;
    }

    if (attempt < retryDelaysMs.length) {
      await sleep(retryDelaysMs[attempt]);
    }
  }

  const errMsg = lastError?.message || '上传失败';
  saveUploadState({
    ...prevState,
    lastStatus: 'error',
    lastError: errMsg,
    lastAttemptAtMs: nowMs
  }, configOptions);
  throw new Error(errMsg);
}

export async function runUploadDaemon({
  config,
  cliVersion = '1.1.0',
  configOptions = {},
  onLog = msg => console.log(msg),
  onError = msg => console.error(msg)
} = {}) {
  let stopped = false;
  const stop = () => { stopped = true; };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  onLog(`启动定时上报守护进程: member=${config.memberId}, device=${config.deviceId}, interval=${config.intervalSec}s -> ${config.serverUrl}`);
  let consecutiveErrors = 0;

  while (!stopped) {
    const nowMs = Date.now();
    try {
      const { report } = buildTeamQuotaReport({ config, cliVersion, nowMs, ...configOptions });
      const res = await uploadTeamQuotaReport({ config, report, nowMs, configOptions });
      consecutiveErrors = 0;
      const wUsd = report.windows.weekly.costUsd.toFixed(2);
      if (res.status === 'uploaded') {
        onLog(`[${new Date(nowMs).toISOString()}] 已上传: 周=$${wUsd} (${report.windows.weekly.requests} reqs)`);
      } else {
        onLog(`[${new Date(nowMs).toISOString()}] 数据无变化跳过 (周=$${wUsd})`);
      }
    } catch (err) {
      consecutiveErrors++;
      onError(`[${new Date(nowMs).toISOString()}] 上传失败 (${consecutiveErrors}): ${err?.message || err}`);
    }

    if (stopped) break;
    const waitMs = consecutiveErrors > 0
      ? Math.min(config.intervalSec * 1000 * Math.pow(2, Math.min(consecutiveErrors - 1, 3)), 1800_000)
      : config.intervalSec * 1000;
    const stepMs = 1000;
    for (let waited = 0; waited < waitMs && !stopped; waited += stepMs) {
      await sleep(Math.min(stepMs, waitMs - waited));
    }
  }

  onLog('定时上报守护进程已退出。');
}
