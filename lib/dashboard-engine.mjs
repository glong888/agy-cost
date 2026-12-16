/**
 * Dashboard query & text formatting engine for the Antigravity Desktop MCP App plugin.
 * Composes `lib/usage-core.mjs`, `lib/cycle-state.mjs`, and `lib/pricing.mjs` with zero duplication.
 */
import { existsSync, mkdirSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import {
  buildCycleSegments,
  calibrateRefreshSchedule,
  deleteOfficialReset,
  fmtCountdown,
  fmtLocalTime,
  fmtShortTime,
  readPreferences,
  recordOfficialReset,
  resolveRefreshCycle,
  savePreferences,
  SEVEN_DAYS_MS,
  VALID_PRESETS
} from './cycle-state.mjs';
import {
  createExchangeRateStore,
  createPricingStore,
  DEFAULT_CNY_RATE
} from './pricing.mjs';
import {
  collectUsageEvents,
  resolveTargets,
  resolveWindow,
  summarizeWindow
} from './usage-core.mjs';
import { resolveCacheDir, sanitizeErrorMessage } from './sync-config.mjs';
import {
  configureWorkbenchSync,
  createPluginBackgroundSyncLoop,
  DEFAULT_WORKBENCH_URL,
  disconnectWorkbenchSync,
  getWorkbenchSyncStatus,
  runWorkbenchSyncNow
} from './workbench-sync.mjs';

export {
  calibrateRefreshSchedule,
  configureWorkbenchSync,
  createPluginBackgroundSyncLoop,
  DEFAULT_WORKBENCH_URL,
  deleteOfficialReset,
  disconnectWorkbenchSync,
  getWorkbenchSyncStatus,
  readPreferences,
  recordOfficialReset,
  resolveRefreshCycle,
  runWorkbenchSyncNow,
  sanitizeErrorMessage,
  savePreferences
};

export function loadPricingAndFx(dataDir, { home = homedir(), env = process.env } = {}) {
  const dirs = [
    dataDir,
    resolveCacheDir({ home, env }),
    join(home, '.gemini', 'antigravity', 'plugin_data', 'agy-powertools')
  ].filter(Boolean);

  let pricingInfo = null;
  for (const d of dirs) {
    const info = createPricingStore(d, { home, env }).get();
    if (!pricingInfo) pricingInfo = info;
    if (info.status === 'live') {
      pricingInfo = info;
      break;
    }
  }

  let fxEntry = null;
  for (const d of dirs) {
    const entry = createExchangeRateStore(d, { home, env }).get('CNY');
    if (!fxEntry) fxEntry = entry;
    if (entry.source !== 'fallback') {
      fxEntry = entry;
      break;
    }
  }

  const cnyRate = Number.isFinite(fxEntry?.rate) ? fxEntry.rate : DEFAULT_CNY_RATE;
  return {
    rates: pricingInfo.rates,
    pricingStatus: pricingInfo.status,
    pricingCheckedAt: pricingInfo.checkedAt || null,
    cnyRate,
    fxSource: fxEntry?.source || 'fallback',
    fxUpdatedAt: fxEntry?.updatedAt || null
  };
}

export async function refreshRates(dataDir, { fx = true, pricing = false, home = homedir(), env = process.env } = {}) {
  const dir = dataDir || resolveCacheDir({ home, env });
  mkdirSync(dir, { recursive: true });
  const result = { fxRefreshed: false, pricingRefreshed: false, errors: [] };

  if (fx) {
    try {
      const fxStore = createExchangeRateStore(dir, { home, env });
      const entry = await fxStore.refresh({ force: true, currency: 'CNY' });
      result.fxRefreshed = entry.source !== 'fallback';
      result.cnyRate = entry.rate;
      result.fxSource = entry.source;
    } catch (err) {
      result.errors.push(`汇率刷新失败: ${err?.message || String(err)}`);
    }
  }

  if (pricing) {
    try {
      const pStore = createPricingStore(dir, { home, env });
      const data = await pStore.refresh();
      result.pricingRefreshed = data.status === 'live';
      result.pricingStatus = data.status;
    } catch (err) {
      result.errors.push(`官方价表刷新失败: ${err?.message || String(err)}`);
    }
  }

  return result;
}

function compactQuick(summary, cnyRate, extra = {}) {
  return {
    startMs: summary.startMs,
    endMs: summary.endMs,
    requests: summary.requests,
    totalTokens: summary.totalTokens,
    cacheHitPercent: summary.cacheHitPercent,
    costUsd: summary.costUsd,
    costCny: summary.costUsd * cnyRate,
    ...extra
  };
}

function attachPoolStats(cycleObj, summary, cnyRate, nowMs, isPrev = false) {
  const statsByPool = new Map((summary.poolsSummary || []).map(p => [p.pool, p]));
  return (cycleObj.pools || []).map(p => {
    const st = p.pool === 'all'
      ? { requests: summary.requests, totalTokens: summary.totalTokens, costUsd: summary.costUsd }
      : (statsByPool.get(p.pool) || { requests: 0, totalTokens: 0, costUsd: 0 });
    return {
      ...p,
      displayStartMs: isPrev ? p.prevStartMs : p.startMs,
      displayEndMs: isPrev ? p.prevEndMs : nowMs,
      countdownText: isPrev ? '' : fmtCountdown(p.resetTimeMs, nowMs),
      requests: st.requests,
      totalTokens: st.totalTokens,
      costUsd: st.costUsd,
      costCny: st.costUsd * cnyRate
    };
  });
}

export function queryDashboard({
  preset,
  from = '',
  to = '',
  source,
  pricingMode,
  dataDir = '',
  home = homedir(),
  env = process.env,
  platform = process.platform,
  runtimeState = null,
  nowMs = Date.now()
} = {}) {
  const prefs = readPreferences(dataDir);
  const effSource = ['desktop', 'both', 'cli'].includes(source) ? source : prefs.defaultSource;
  const effPricing = ['standard', 'promo'].includes(pricingMode) ? pricingMode : prefs.defaultPricingMode;
  let effPreset = (from || to)
    ? 'custom'
    : (VALID_PRESETS.includes(preset) ? preset : prefs.defaultPreset);
  if (effPreset === '5h') effPreset = 'cycle5h';

  const targets = resolveTargets(effSource, { home, env });
  const desktopDir = resolveTargets('desktop', { home, env })[0].dir;
  const cliDir = resolveTargets('cli', { home, env })[0].dir;

  const weeklyCycle = resolveRefreshCycle('weekly', desktopDir, dataDir, nowMs, prefs, { env, home, source: effSource });
  const latestPrefsAfterWeekly = readPreferences(dataDir);
  const cycle5h = resolveRefreshCycle('5h', desktopDir, dataDir, nowMs, latestPrefsAfterWeekly, { env, home, source: effSource });
  const winToday = resolveWindow('today', { nowMs });

  let activeWin;
  if (effPreset === 'cycle') {
    activeWin = { label: '本轮周刷新周期', startMs: weeklyCycle.startMs, endMs: nowMs };
  } else if (effPreset === 'cycle5h') {
    activeWin = {
      label: cycle5h.hasAnchor ? '本轮 5h 刷新周期' : '最近 5 小时（未校准刷新点）',
      startMs: cycle5h.startMs,
      endMs: nowMs
    };
  } else if (effPreset === 'prev_cycle') {
    const pv = weeklyCycle.prevWindow;
    activeWin = {
      label: weeklyCycle.activeResets.length > 0 ? '重置前本轮已用（上一分段）' : '上一周刷新周期',
      startMs: pv.startMs,
      endMs: pv.endMs
    };
  } else {
    activeWin = resolveWindow(effPreset, { nowMs, from, to });
  }

  const baseScheduledStart = weeklyCycle.pools.length > 0
    ? Math.min(...weeklyCycle.pools.map(p => p.scheduledStartMs))
    : weeklyCycle.startMs;
  const minTs = Math.min(
    weeklyCycle.startMs,
    weeklyCycle.prevWindow?.startMs ?? weeklyCycle.startMs,
    baseScheduledStart - SEVEN_DAYS_MS,
    cycle5h.startMs,
    winToday.startMs,
    activeWin.startMs
  );
  const maxTs = Math.max(nowMs, activeWin.endMs);

  const { events, summaryMeta, scanStats } = collectUsageEvents(targets, {
    minTimestampMs: Math.max(0, minTs),
    maxTimestampMs: maxTs
  });

  const rateInfo = loadPricingAndFx(dataDir, { home, env });
  const { rates, cnyRate } = rateInfo;

  const sumCycle = summarizeWindow(events, weeklyCycle.startMs, nowMs, rates, {
    pricingMode: effPricing,
    summaryMeta,
    timeField: weeklyCycle.hasAnchor ? 'billedAt' : 'timestampMs',
    poolStarts: weeklyCycle.poolStarts,
    windowKind: 'weekly',
    hasArgonPool: weeklyCycle.hasArgonPool,
    maxSessions: effPreset === 'cycle' ? 100 : 0
  });

  const sum5h = summarizeWindow(events, cycle5h.startMs, nowMs, rates, {
    pricingMode: effPricing,
    summaryMeta,
    timeField: cycle5h.hasAnchor ? 'billedAt' : 'timestampMs',
    poolStarts: cycle5h.poolStarts,
    windowKind: '5h',
    hasArgonPool: cycle5h.hasArgonPool,
    maxSessions: effPreset === 'cycle5h' ? 100 : 0
  });

  const sumToday = summarizeWindow(events, winToday.startMs, winToday.endMs, rates, {
    pricingMode: effPricing,
    summaryMeta,
    maxSessions: effPreset === 'today' ? 100 : 0
  });

  let activeSummary;
  if (effPreset === 'cycle') {
    activeSummary = sumCycle;
  } else if (effPreset === 'cycle5h') {
    activeSummary = sum5h;
  } else if (effPreset === 'prev_cycle') {
    const pv = weeklyCycle.prevWindow;
    activeSummary = summarizeWindow(events, pv.startMs, pv.endMs, rates, {
      pricingMode: effPricing,
      summaryMeta,
      timeField: weeklyCycle.hasAnchor ? 'billedAt' : 'timestampMs',
      poolRanges: pv.poolRanges,
      hasArgonPool: weeklyCycle.hasArgonPool,
      maxSessions: 100
    });
  } else if (effPreset === 'today') {
    activeSummary = sumToday;
  } else {
    activeSummary = summarizeWindow(events, activeWin.startMs, activeWin.endMs, rates, {
      pricingMode: effPricing,
      summaryMeta,
      maxSessions: 100
    });
  }

  const latestPrefs = readPreferences(dataDir);
  const weeklyPoolsDetailed = attachPoolStats(weeklyCycle, sumCycle, cnyRate, nowMs, false);
  const prevSummaryForPools = effPreset === 'prev_cycle'
    ? activeSummary
    : summarizeWindow(events, weeklyCycle.prevWindow.startMs, weeklyCycle.prevWindow.endMs, rates, {
        pricingMode: effPricing,
        timeField: weeklyCycle.hasAnchor ? 'billedAt' : 'timestampMs',
        poolRanges: weeklyCycle.prevWindow.poolRanges,
        hasArgonPool: weeklyCycle.hasArgonPool,
        maxSessions: 0
      });
  const prevPoolsDetailed = attachPoolStats(weeklyCycle, prevSummaryForPools, cnyRate, nowMs, true);
  const cycle5hPoolsDetailed = attachPoolStats(cycle5h, sum5h, cnyRate, nowMs, false);
  const cycleSegments = buildCycleSegments(weeklyCycle, events, rates, {
    pricingMode: effPricing,
    cnyRate,
    nowMs
  });

  return {
    active: {
      preset: effPreset,
      label: activeWin.label,
      from,
      to,
      ...activeSummary,
      costCny: activeSummary.costUsd * cnyRate
    },
    quick: {
      cycle: compactQuick(sumCycle, cnyRate, {
        resetTimeMs: weeklyCycle.resetTimeMs,
        countdownText: fmtCountdown(weeklyCycle.resetTimeMs, nowMs),
        hasOfficialReset: weeklyCycle.activeResets.length > 0,
        sourceType: weeklyCycle.sourceType
      }),
      cycle5h: compactQuick(sum5h, cnyRate, {
        hasAnchor: cycle5h.hasAnchor,
        resetTimeMs: cycle5h.resetTimeMs,
        countdownText: fmtCountdown(cycle5h.resetTimeMs, nowMs),
        hasOfficialReset: cycle5h.activeResets.length > 0,
        sourceType: cycle5h.sourceType
      }),
      today: compactQuick(sumToday, cnyRate)
    },
    cycleInfo: {
      scheduleMode: latestPrefs.scheduleMode,
      weekly: {
        sourceType: weeklyCycle.sourceType,
        sourceDesc: weeklyCycle.sourceDesc,
        unified: weeklyCycle.unified,
        hasAnchor: weeklyCycle.hasAnchor,
        startMs: weeklyCycle.startMs,
        resetTimeMs: weeklyCycle.resetTimeMs,
        countdownText: fmtCountdown(weeklyCycle.resetTimeMs, nowMs),
        pools: weeklyPoolsDetailed,
        prevPools: prevPoolsDetailed,
        prevReason: weeklyCycle.prevWindow?.reason || '',
        activeResets: weeklyCycle.activeResets
      },
      fiveHour: {
        sourceType: cycle5h.sourceType,
        sourceDesc: cycle5h.sourceDesc,
        unified: cycle5h.unified,
        hasAnchor: cycle5h.hasAnchor,
        startMs: cycle5h.startMs,
        resetTimeMs: cycle5h.resetTimeMs,
        countdownText: fmtCountdown(cycle5h.resetTimeMs, nowMs),
        pools: cycle5hPoolsDetailed,
        activeResets: cycle5h.activeResets
      },
      segments: cycleSegments,
      resetEvents: [...latestPrefs.resetEvents].reverse()
    },
    meta: {
      source: effSource,
      pricingMode: effPricing,
      cnyRate,
      fxSource: rateInfo.fxSource,
      fxUpdatedAt: rateInfo.fxUpdatedAt,
      pricingStatus: rateInfo.pricingStatus,
      pricingCheckedAt: rateInfo.pricingCheckedAt,
      desktopExists: existsSync(join(desktopDir, 'conversations')),
      cliExists: existsSync(join(cliDir, 'conversations')),
      scanStats,
      generatedAtMs: nowMs
    },
    prefs: {
      defaultPreset: latestPrefs.defaultPreset,
      defaultSource: latestPrefs.defaultSource,
      defaultPricingMode: latestPrefs.defaultPricingMode,
      scheduleMode: latestPrefs.scheduleMode,
      weeklyAnchors: latestPrefs.weeklyAnchors,
      fiveHourAnchors: latestPrefs.fiveHourAnchors,
      peerUsd: latestPrefs.peerUsd || '',
      actualBill: latestPrefs.actualBill || '',
      billCurrency: latestPrefs.billCurrency || 'CNY'
    },
    workbenchSync: getWorkbenchSyncStatus({ home, env, platform, runtimeState })
  };
}

export function formatTextSummary(dashboard) {
  const { active, meta, cycleInfo } = dashboard;
  const hit = active.cacheHitPercent == null ? '-' : `${active.cacheHitPercent.toFixed(1)}%`;
  const srcName = meta.source === 'desktop' ? '桌面端' : meta.source === 'both' ? '桌面端+CLI' : 'CLI';
  const lines = [
    `[Agy Cost | ${srcName} | ${meta.pricingMode}] ${active.label} (${fmtLocalTime(active.startMs)} ~ ${fmtLocalTime(active.endMs)})`,
    `等效费用: $${active.costUsd.toFixed(2)} (¥${active.costCny.toFixed(2)}, 汇率 ${meta.cnyRate})`,
    `请求: ${active.requests} 次 | 总 Token: ${(active.totalTokens / 1e6).toFixed(2)}M | 缓存命中: ${hit}`
  ];
  if (active.preset === 'cycle' && cycleInfo?.weekly) {
    lines.push(`周刷新来源: ${cycleInfo.weekly.sourceDesc}`);
    for (const p of cycleInfo.weekly.pools || []) {
      const rstTag = p.resetApplied ? ` [官方重置 ${fmtShortTime(p.resetApplied.atMs)}]` : '';
      lines.push(`  * ${p.label}: ${fmtShortTime(p.startMs)} 起 -> ${fmtShortTime(p.resetTimeMs)} 刷新 (${p.countdownText}) | ${p.requests} 次, $${p.costUsd.toFixed(2)}${rstTag}`);
    }
  } else if (active.preset === 'cycle5h' && cycleInfo?.fiveHour) {
    lines.push(`5h 刷新来源: ${cycleInfo.fiveHour.sourceDesc}`);
  } else if (active.preset === 'prev_cycle' && cycleInfo?.weekly) {
    lines.push(`上一周期说明: ${cycleInfo.weekly.prevReason || '上一周刷新周期'}`);
  }
  if (active.models.length > 0) {
    lines.push('按模型:');
    for (const m of active.models.slice(0, 8)) {
      lines.push(`  - ${m.model}: ${m.requests} 次, $${m.costUsd.toFixed(2)}`);
    }
  }
  return lines.join('\n');
}
