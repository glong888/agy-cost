/**
 * Team quota upload client: supports both AI Workbench v1 15-minute bucket protocol
 * (`POST /api/shared-quota/report`) and generic v1 cycle-summary webhook payloads,
 * with transient 5xx/network retries, offline quiet mode, and daemon loops.
 */
import { createHash, randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { createPricingStore, estimateCost } from './pricing.mjs';
import { createProxyFetcher } from './proxy.mjs';
import { collectSharedQuotaSnapshot, FIVE_HOURS_MS, SEVEN_DAYS_MS } from './quota-reader.mjs';
import { defaultPluginDataDir, resolveRefreshCycle } from './cycle-state.mjs';
import {
  DEFAULT_LOOKBACK_DAYS,
  readRawSyncConfigDigest,
  readSyncConfig,
  readUploadState,
  resolveCacheDir,
  sanitizeDeviceId,
  sanitizeErrorMessage,
  saveUploadState,
  syncConfigPath
} from './sync-config.mjs';
import {
  collectUsageEvents,
  quotaPoolOfModel,
  resolveTargets,
  resolveWindow,
  summarizeWindow
} from './usage-core.mjs';

const roundUsd = val => Number(Math.max(0, Number(val || 0)).toFixed(6));

export const AIW_BUCKET_MS = 15 * 60 * 1000;
export const AIW_MAX_BUCKETS = 1500;
export const AIW_MAX_QUOTA = 12;
const AIW_MAX_BODY_BYTES = 500 * 1024;
const AIW_MAX_BUCKET_AGE_MS = 31 * 86400_000;
const AIW_RESET_PAST_MS = 24 * 3600_000 - 60_000;
const AIW_RESET_FUTURE_MS = 14 * 86400_000 - 60_000;
const AIW_CLI_QUOTA_MAX_AGE_MS = 60 * 60_000;
const AIW_PT_QUOTA_MAX_AGE_MS = 2 * 60 * 60_000;
const AIW_MIN_REPEAT_MS = 60_000;
const AIW_VALID_POOLS = new Set(['gemini', 'claude', 'argon']);
const AIW_TRACKED_QUOTA_POOLS = new Set(['gemini', 'argon']);
const AIW_VALID_WINDOWS = new Set(['5h', 'weekly']);

function resolveEffectiveRates({ desktopDir, home, env, platform, ratesOverride }) {
  if (ratesOverride) return ratesOverride;
  const cacheDir = resolveCacheDir({ home, env, platform });
  const pricingStore = createPricingStore(cacheDir, { home, env });
  const desktopPricingStore = createPricingStore(join(desktopDir, 'plugin_data', 'agy-powertools'), { home, env });
  const localPricing = pricingStore.get();
  const deskPricing = desktopPricingStore.get();
  return (localPricing.status !== 'live' && deskPricing.status === 'live') ? deskPricing.rates : localPricing.rates;
}

export function buildAiWorkbenchReport({
  config,
  nowMs = Date.now(),
  home = homedir(),
  env = process.env,
  tempDir = tmpdir(),
  platform = process.platform,
  lookbackDays = null,
  ratesOverride = null
} = {}) {
  const desktopDir = resolveTargets('desktop', { home, env })[0].dir;
  const targets = resolveTargets(config.source || 'both', { home, env })
    .filter(t => existsSync(join(t.dir, 'conversations')));
  const rates = resolveEffectiveRates({ desktopDir, home, env, platform, ratesOverride });

  const quotaSnap = collectSharedQuotaSnapshot({ desktopDir, home, env, tempDir, platform, nowMs });
  // Filter valid AI Workbench candidates BEFORE merging per (pool, window) so an incomplete
  // newer snapshot never shadows a slightly older valid observation from another source.
  const validQuotaByKey = new Map();
  for (const b of (quotaSnap.rawCandidates || quotaSnap.buckets)) {
    if (!AIW_TRACKED_QUOTA_POOLS.has(b.pool) || !AIW_VALID_WINDOWS.has(b.window)) continue;
    if (typeof b.remainingPercent !== 'number' || !Number.isFinite(b.remainingPercent)) continue;
    const maxAge = b.source === 'agy-cli-statusline' ? AIW_CLI_QUOTA_MAX_AGE_MS : AIW_PT_QUOTA_MAX_AGE_MS;
    if (!Number.isFinite(b.sampledAtMs) || b.sampledAtMs <= 0) continue;
    if (b.sampledAtMs > nowMs + 120_000 || nowMs - b.sampledAtMs > maxAge) continue;
    let resetTimeMs = Number.isFinite(b.resetTimeMs) && b.resetTimeMs > 0 ? b.resetTimeMs : null;
    if (resetTimeMs === null) {
      // Preserve untouched 100% windows (e.g. resetTimeMs: 0 after refresh) so the web dashboard stays visible.
      if (b.remainingPercent >= 99.95) {
        resetTimeMs = b.sampledAtMs + (b.window === 'weekly' ? SEVEN_DAYS_MS : FIVE_HOURS_MS);
      } else {
        continue;
      }
    }
    if (resetTimeMs < nowMs - AIW_RESET_PAST_MS || resetTimeMs > nowMs + AIW_RESET_FUTURE_MS) continue;
    const snap = {
      modelPool: b.pool,
      windowKind: b.window,
      remainingPercent: Number(Math.max(0, Math.min(100, b.remainingPercent)).toFixed(2)),
      resetAt: new Date(resetTimeMs).toISOString()
    };
    const key = `${snap.modelPool}:${snap.windowKind}`;
    const prev = validQuotaByKey.get(key);
    if (
      !prev ||
      b.sampledAtMs > prev.sampledAtMs ||
      (b.sampledAtMs === prev.sampledAtMs && snap.remainingPercent < prev.snap.remainingPercent)
    ) {
      validQuotaByKey.set(key, { sampledAtMs: b.sampledAtMs, snap });
    }
  }
  const quota = [...validQuotaByKey.values()]
    .map(item => item.snap)
    .sort((a, b) => a.modelPool.localeCompare(b.modelPool) || a.windowKind.localeCompare(b.windowKind))
    .slice(0, AIW_MAX_QUOTA);

  const hasArgonPool = quotaSnap.poolStarts.has('argon') || quota.some(q => q.modelPool === 'argon');
  const days = Math.max(1, Math.min(30, Math.round(Number(lookbackDays ?? config.lookbackDays ?? DEFAULT_LOOKBACK_DAYS) || DEFAULT_LOOKBACK_DAYS)));
  // A report replaces whole 15-minute buckets, including its oldest one.
  const minTimestampMs = Math.floor((nowMs - days * 86400_000) / AIW_BUCKET_MS) * AIW_BUCKET_MS;
  const minBucketMs = nowMs - AIW_MAX_BUCKET_AGE_MS;
  const maxBucketMs = nowMs + AIW_BUCKET_MS;

  const { events, scanStats } = targets.length > 0
    ? collectUsageEvents(targets, { minTimestampMs, maxTimestampMs: nowMs })
    : { events: [], scanStats: { totalDbs: 0, scannedDbs: 0, skippedColdDbs: 0, failedDbs: 0, untimedSkipped: 0 } };

  const byKey = new Map();
  let includedEvents = 0;
  for (const ev of events) {
    const billedAt = Number.isFinite(ev.billedAt) ? ev.billedAt : ev.timestampMs;
    if (!Number.isFinite(billedAt) || billedAt < minTimestampMs || billedAt > nowMs) continue;
    const model = String(ev.model || '').trim().slice(0, 80);
    if (!model) continue;
    const modelPool = quotaPoolOfModel(model, hasArgonPool);
    if (!AIW_VALID_POOLS.has(modelPool)) continue;
    const bucketStartMs = Math.floor(billedAt / AIW_BUCKET_MS) * AIW_BUCKET_MS;
    if (bucketStartMs < 0 || bucketStartMs < minBucketMs || bucketStartMs > maxBucketMs) continue;

    includedEvents++;
    const key = `${bucketStartMs}|${modelPool}|${model}`;
    let entry = byKey.get(key);
    if (!entry) {
      entry = {
        bucketStartMs,
        modelPool,
        model,
        requests: 0,
        inputTokens: 0,
        cacheReadTokens: 0,
        outputTokens: 0,
        costUsd: 0
      };
      byKey.set(key, entry);
    }
    entry.requests += 1;
    entry.inputTokens += Math.max(0, Math.round(ev.inputTokens || 0));
    entry.cacheReadTokens += Math.max(0, Math.round(ev.cacheReadTokens || 0));
    entry.outputTokens += Math.max(0, Math.round(ev.outputTokens || 0));
    const usd = estimateCost(ev, rates, { pricingMode: 'standard' });
    if (Number.isFinite(usd) && usd > 0) entry.costUsd += usd;
  }

  const buckets = [...byKey.values()]
    .map(item => ({
      bucketStartMs: item.bucketStartMs,
      modelPool: item.modelPool,
      model: item.model,
      requests: Math.min(1_000_000, item.requests),
      inputTokens: Math.min(10_000_000_000, item.inputTokens),
      cacheReadTokens: Math.min(10_000_000_000, item.cacheReadTokens),
      outputTokens: Math.min(10_000_000_000, item.outputTokens),
      costUsd: Math.min(100_000, roundUsd(item.costUsd))
    }))
    .sort((a, b) => b.bucketStartMs - a.bucketStartMs || a.modelPool.localeCompare(b.modelPool) || a.model.localeCompare(b.model))
    .slice(0, AIW_MAX_BUCKETS);

  const report = {
    version: 1,
    deviceId: sanitizeDeviceId(config.deviceId || config.deviceName),
    sampledAt: new Date(nowMs).toISOString(),
    quota,
    buckets
  };

  // Respect server body size limit (512 KB) by trimming oldest buckets first if ever needed.
  while (report.buckets.length > 0 && Buffer.byteLength(JSON.stringify(report), 'utf8') > AIW_MAX_BODY_BYTES) {
    const drop = Math.max(1, Math.floor(report.buckets.length * 0.1));
    report.buckets.splice(report.buckets.length - drop, drop);
  }

  return { report, scanStats, scannedTargets: targets, includedEvents, quotaSource: quotaSnap.source };
}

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

  const rates = resolveEffectiveRates({ desktopDir, home, env, platform, ratesOverride });

  const quota = collectSharedQuotaSnapshot({ desktopDir, home, env, tempDir, nowMs });
  const pluginDataDir = defaultPluginDataDir(desktopDir, home);
  const weeklyCycle = resolveRefreshCycle('weekly', desktopDir, pluginDataDir, nowMs, null, {
    persistCache: false,
    env,
    tempDir
  });
  const fiveHourCycle = resolveRefreshCycle('5h', desktopDir, pluginDataDir, nowMs, null, {
    persistCache: false,
    env,
    tempDir
  });

  // Merge live quota poolStarts with calibrated refresh anchors & official manual resets
  const poolStarts = new Map(quota.poolStarts);
  for (const p of weeklyCycle.pools || []) {
    if (p.pool === 'all') continue;
    const prev = poolStarts.get(p.pool) || { s5h: null, sWeek: null };
    if (p.resetApplied || p.origin === 'manual' || p.rolledCount > 0 || !Number.isFinite(prev.sWeek)) {
      prev.sWeek = p.startMs;
    }
    poolStarts.set(p.pool, prev);
  }
  for (const p of fiveHourCycle.pools || []) {
    if (p.pool === 'all') continue;
    const prev = poolStarts.get(p.pool) || { s5h: null, sWeek: null };
    if (p.resetApplied || p.origin === 'manual' || !Number.isFinite(prev.s5h)) {
      prev.s5h = p.startMs;
    }
    poolStarts.set(p.pool, prev);
  }
  const hasArgonPool = poolStarts.has('argon');

  const winToday = resolveWindow('today', { nowMs });
  const def5hMs = Number.isFinite(start5hMs)
    ? start5hMs
    : (fiveHourCycle.unified && fiveHourCycle.hasAnchor ? fiveHourCycle.startMs : (nowMs - 5 * 3600_000));
  const defWeekMs = Number.isFinite(startWeekMs)
    ? startWeekMs
    : (weeklyCycle.unified && weeklyCycle.hasAnchor ? weeklyCycle.startMs : (nowMs - 7 * 86400_000));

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
    : weeklyCycle.activeResets.length > 0
      ? 'official-reset'
      : (quota.buckets.some(b => b.window === 'weekly')
        ? (quota.source || 'detected')
        : (weeklyCycle.hasAnchor ? weeklyCycle.sourceType : 'rolling-7d'));
  const fiveHourCycleSource = Number.isFinite(start5hMs)
    ? 'explicit'
    : fiveHourCycle.activeResets.length > 0
      ? 'official-reset'
      : (quota.buckets.some(b => b.window === '5h')
        ? (quota.source || 'detected')
        : (fiveHourCycle.hasAnchor ? fiveHourCycle.sourceType : 'rolling-5h'));

  const weeklyPoolStarts = Number.isFinite(startWeekMs) || (weeklyCycle.unified && weeklyCycle.hasAnchor)
    ? new Map()
    : poolStarts;
  const fiveHourPoolStarts = Number.isFinite(start5hMs) || (fiveHourCycle.unified && fiveHourCycle.hasAnchor)
    ? new Map()
    : poolStarts;

  const weekly = buildWindowSection(events, defWeekMs, nowMs, rates, {
    pricingMode: config.pricingMode,
    timeField: 'billedAt',
    poolStarts: weeklyPoolStarts,
    windowKind: 'weekly',
    hasArgonPool,
    cycleSource: weeklyCycleSource,
    buckets: quota.buckets
  });

  const fiveHour = buildWindowSection(events, def5hMs, nowMs, rates, {
    pricingMode: config.pricingMode,
    timeField: 'billedAt',
    poolStarts: fiveHourPoolStarts,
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

export function buildUploadReport(options = {}) {
  if (options?.config?.protocol === 'ai-workbench') {
    return buildAiWorkbenchReport(options);
  }
  return buildTeamQuotaReport(options);
}

export function computeReportFingerprint(report) {
  if (Array.isArray(report?.buckets)) {
    const stable = {
      protocol: 'ai-workbench',
      version: report.version,
      deviceId: report.deviceId,
      quota: report.quota || [],
      buckets: report.buckets
    };
    return createHash('sha256').update(JSON.stringify(stable)).digest('hex');
  }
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

function sleep(ms, signal = null) {
  if (!signal) return new Promise(resolve => setTimeout(resolve, ms));
  if (signal.aborted) return Promise.reject(Object.assign(new Error('上传已取消'), { noRetry: true, aborted: true }));
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(t);
      reject(Object.assign(new Error('上传已取消'), { noRetry: true, aborted: true }));
    };
    const t = setTimeout(() => {
      signal.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal.addEventListener('abort', onAbort, { once: true });
  });
}

function formatHttpErrorDetail(rawText) {
  const trimmed = String(rawText || '').trim();
  if (!trimmed) return '';
  try {
    const parsed = JSON.parse(trimmed);
    if (typeof parsed?.error === 'string' && parsed.error.trim()) return parsed.error.trim().slice(0, 160);
    if (typeof parsed?.message === 'string' && parsed.message.trim()) return parsed.message.trim().slice(0, 160);
  } catch {}
  return trimmed.slice(0, 160);
}

function toNonNegativeSafeInt(val, fallback) {
  return typeof val === 'number' && Number.isSafeInteger(val) && val >= 0 ? val : fallback;
}

export function computeUploadConfigHash(config) {
  return createHash('sha256')
    .update(`${config?.protocol || ''}|${config?.serverUrl || ''}|${config?.token || ''}`)
    .digest('hex')
    .slice(0, 16);
}

export async function uploadTeamQuotaReport({
  config,
  report,
  cliVersion = '1.3.0',
  fetcher = null,
  dryRun = false,
  force = false,
  quiet = false,
  nowMs = Date.now(),
  configOptions = {},
  timeoutMs = 10_000,
  signal = null,
  expectedConfigDigest = null,
  persistState = true,
  retryDelaysMs = [500, 1500]
} = {}) {
  if (dryRun) {
    return { status: 'dry-run', payload: report };
  }

  const isAiw = config.protocol === 'ai-workbench' || Array.isArray(report?.buckets);
  const fp = computeReportFingerprint(report);
  const configHash = computeUploadConfigHash(config);
  const prevState = readUploadState(configOptions);
  const elapsed = nowMs - (Number(prevState.lastUploadedAtMs) || 0);
  // Require matching configHash in dedupe so rotating URL/token always performs a fresh verification upload.
  const dedupeWindowMs = isAiw ? AIW_MIN_REPEAT_MS : ((config.heartbeatSec || 1800) * 1000);
  if (
    !force &&
    prevState.lastStatus === 'ok' &&
    prevState.lastFingerprint === fp &&
    prevState.lastConfigHash === configHash &&
    elapsed >= 0 &&
    elapsed < dedupeWindowMs
  ) {
    return { status: 'skipped-unchanged', lastUploadedAtMs: prevState.lastUploadedAtMs, fingerprint: fp };
  }

  const doFetch = fetcher || createProxyFetcher({ home: configOptions.home, env: configOptions.env });
  const headers = {
    'Content-Type': 'application/json',
    'Accept': 'application/json',
    'User-Agent': `agy-cost/${report.cliVersion || cliVersion}`
  };
  if (report.eventId) headers['X-Event-Id'] = report.eventId;
  if (config.token) headers.Authorization = `Bearer ${config.token}`;

  const body = JSON.stringify(report);
  let lastError = null;
  for (let attempt = 0; attempt <= retryDelaysMs.length; attempt++) {
    if (signal?.aborted) {
      throw Object.assign(new Error('上传已取消'), { noRetry: true, aborted: true });
    }
    if (expectedConfigDigest && readRawSyncConfigDigest(configOptions) !== expectedConfigDigest) {
      throw Object.assign(new Error('配置已变更或解绑，已中止旧配置上传'), { noRetry: true, aborted: true });
    }
    const reqSignal = signal
      ? AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)])
      : AbortSignal.timeout(timeoutMs);
    try {
      const res = await doFetch(config.serverUrl, {
        method: 'POST',
        headers,
        body,
        ...(isAiw ? { redirect: 'manual' } : {}),
        signal: reqSignal,
        timeoutMs
      });
      if (isAiw && res.status >= 300 && res.status < 400) {
        throw Object.assign(
          new Error(`服务端返回重定向 (HTTP ${res.status})，请填写最终 HTTPS 根地址（不要填写会被跳转的域名）`),
          { noRetry: true, httpStatus: res.status }
        );
      }
      if (res.ok) {
        let responseBody = null;
        try { responseBody = JSON.parse(await res.text()); } catch {}
        if (isAiw) {
          const validAck =
            responseBody &&
            typeof responseBody === 'object' &&
            !Array.isArray(responseBody) &&
            responseBody.status === 'stored' &&
            (responseBody.bucketsStored === undefined || (typeof responseBody.bucketsStored === 'number' && Number.isSafeInteger(responseBody.bucketsStored) && responseBody.bucketsStored >= 0)) &&
            (responseBody.quotaUpdated === undefined || (typeof responseBody.quotaUpdated === 'number' && Number.isSafeInteger(responseBody.quotaUpdated) && responseBody.quotaUpdated >= 0));
          if (!validAck) {
            throw Object.assign(
              new Error('服务端返回了非预期的响应格式（可能被代理或重定向到登录页），请检查站点地址是否正确'),
              { noRetry: true, httpStatus: res.status }
            );
          }
        }
        const fallbackBuckets = Array.isArray(report.buckets) ? report.buckets.length : null;
        const fallbackQuota = Array.isArray(report.quota) ? report.quota.length : null;
        const bucketsStored = toNonNegativeSafeInt(responseBody?.bucketsStored, fallbackBuckets);
        const quotaUpdated = toNonNegativeSafeInt(responseBody?.quotaUpdated, fallbackQuota);
        const lastGeminiQuotaVerified = isAiw && responseBody?.quotaUpdated === report.quota?.length &&
          ['5h', 'weekly'].every(windowKind => report.quota?.some(snap => snap.modelPool === 'gemini' && snap.windowKind === windowKind));
        const nextState = {
          lastFingerprint: fp,
          lastConfigHash: configHash,
          lastUploadedAtMs: nowMs,
          lastStatus: 'ok',
          lastHttpStatus: res.status,
          lastProtocol: isAiw ? 'ai-workbench' : 'generic',
          lastBucketsStored: bucketsStored,
          lastQuotaUpdated: quotaUpdated,
          lastGeminiQuotaVerified,
          lastError: null
        };
        if (persistState) saveUploadState(nextState, configOptions);
        return {
          status: 'uploaded',
          httpStatus: res.status,
          bucketsStored,
          quotaUpdated,
          uploadState: nextState,
          responseBody,
          fingerprint: fp
        };
      }
      const errDetail = formatHttpErrorDetail(await res.text().catch(() => ''));
      const msg = `服务器返回 HTTP ${res.status}${errDetail ? `: ${errDetail}` : ''}`;
      if (res.status < 500 && res.status !== 429) {
        throw Object.assign(new Error(msg), { noRetry: true, httpStatus: res.status });
      }
      lastError = new Error(msg);
    } catch (err) {
      if (err?.aborted || signal?.aborted) {
        throw err;
      }
      if (err?.noRetry) {
        if (persistState) {
          saveUploadState({
            ...prevState,
            lastStatus: 'error',
            lastHttpStatus: err.httpStatus || null,
            lastError: sanitizeErrorMessage(err.message),
            lastAttemptAtMs: nowMs
          }, configOptions);
        }
        throw err;
      }
      lastError = err;
    }

    if (attempt < retryDelaysMs.length) {
      await sleep(retryDelaysMs[attempt], signal);
    }
  }

  const errMsg = sanitizeErrorMessage(lastError?.message || '上传失败');
  if (persistState) {
    saveUploadState({
      ...prevState,
      lastStatus: quiet ? 'offline' : 'error',
      lastError: errMsg,
      lastAttemptAtMs: nowMs
    }, configOptions);
  }
  if (quiet) {
    return { status: 'offline-skipped', error: errMsg };
  }
  throw new Error(errMsg);
}

export async function runUploadDaemon({
  config,
  cliVersion = '1.3.0',
  configOptions = {},
  watchDiskConfig = false,
  configOverrides = null,
  onLog = msg => console.log(msg),
  onError = msg => console.error(msg)
} = {}) {
  let stopped = false;
  const daemonAbort = new AbortController();
  const stop = () => {
    stopped = true;
    try { daemonAbort.abort(new Error('守护进程已停止')); } catch {}
  };
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);

  const isAiw = config.protocol === 'ai-workbench';
  const identityLabel = isAiw
    ? `protocol=ai-workbench, device=${config.deviceId}`
    : `member=${config.memberId}, device=${config.deviceId}`;
  onLog(`启动定时上报守护进程: ${identityLabel}, interval=${config.intervalSec}s -> ${config.serverUrl}`);
  let consecutiveErrors = 0;
  const cfgFilePath = syncConfigPath(configOptions);
  const watchDisk = watchDiskConfig || existsSync(cfgFilePath);

  try {
    while (!stopped) {
      let activeConfig = config;
      let tickDigest = null;
      if (watchDisk) {
        try {
          tickDigest = readRawSyncConfigDigest(configOptions);
        } catch (err) {
          onError(`[${new Date().toISOString()}] 读取配置摘要失败: ${sanitizeErrorMessage(err?.message || String(err))}`);
          break;
        }
        if (tickDigest === 'missing') {
          onLog('同步配置已被解绑或移除，定时上报守护进程自动停止。');
          break;
        }
        try {
          activeConfig = readSyncConfig(configOptions);
        } catch (err) {
          onError(`[${new Date().toISOString()}] 读取配置失败: ${sanitizeErrorMessage(err?.message || String(err))}`);
          activeConfig = null;
        }
        if (!activeConfig) {
          onLog('同步配置已被解绑或移除，定时上报守护进程自动停止。');
          break;
        }
        if (configOverrides && typeof configOverrides === 'object') {
          activeConfig = { ...activeConfig, ...configOverrides };
        }
      }
      const activeIsAiw = activeConfig.protocol === 'ai-workbench';
      const nowMs = Date.now();
      if (!activeIsAiw || activeConfig.autoSync !== false) {
        const tickAbort = new AbortController();
        const onDaemonAbort = () => tickAbort.abort(daemonAbort.signal.reason);
        daemonAbort.signal.addEventListener('abort', onDaemonAbort, { once: true });
        const watchTimer = watchDisk
          ? setInterval(() => {
              try {
                const curDigest = readRawSyncConfigDigest(configOptions);
                if (curDigest === 'missing') {
                  stopped = true;
                  tickAbort.abort(new Error('同步配置已被解绑'));
                } else if (curDigest !== tickDigest) {
                  tickAbort.abort(new Error('同步配置已变更'));
                }
              } catch (err) {
                tickAbort.abort(err);
              }
            }, 500)
          : null;
        try {
          const { report } = buildUploadReport({ config: activeConfig, cliVersion, nowMs, ...configOptions });
          const res = await uploadTeamQuotaReport({
            config: activeConfig,
            report,
            cliVersion,
            nowMs,
            signal: tickAbort.signal,
            expectedConfigDigest: tickDigest,
            configOptions
          });
          consecutiveErrors = 0;
          if (activeIsAiw) {
            if (res.status === 'uploaded') {
              onLog(`[${new Date(nowMs).toISOString()}] 已上传: 15m 桶 ${report.buckets.length} 条 / 总池快照 ${report.quota.length} 项`);
            } else {
              onLog(`[${new Date(nowMs).toISOString()}] 短时去重跳过 (15m 桶 ${report.buckets.length} 条)`);
            }
          } else {
            const wUsd = report.windows.weekly.costUsd.toFixed(2);
            if (res.status === 'uploaded') {
              onLog(`[${new Date(nowMs).toISOString()}] 已上传: 周=$${wUsd} (${report.windows.weekly.requests} reqs)`);
            } else {
              onLog(`[${new Date(nowMs).toISOString()}] 数据无变化跳过 (周=$${wUsd})`);
            }
          }
        } catch (err) {
          if (!stopped && !err?.aborted) {
            consecutiveErrors++;
            onError(`[${new Date(nowMs).toISOString()}] 上传失败 (${consecutiveErrors}): ${sanitizeErrorMessage(err?.message || err)}`);
          }
        } finally {
          if (watchTimer) clearInterval(watchTimer);
          daemonAbort.signal.removeEventListener('abort', onDaemonAbort);
        }
      }

      if (stopped) break;
      const waitMs = consecutiveErrors > 0
        ? Math.min(activeConfig.intervalSec * 1000 * Math.pow(2, Math.min(consecutiveErrors - 1, 3)), 1800_000)
        : activeConfig.intervalSec * 1000;
      const stepMs = 1000;
      for (let waited = 0; waited < waitMs && !stopped; waited += stepMs) {
        if (watchDisk && !existsSync(cfgFilePath)) {
          onLog('同步配置已被解绑或移除，定时上报守护进程自动停止。');
          stopped = true;
          break;
        }
        await sleep(Math.min(stepMs, waitMs - waited));
      }
    }
  } finally {
    process.off('SIGINT', stop);
    process.off('SIGTERM', stop);
  }
  onLog('定时上报守护进程已退出。');
}
