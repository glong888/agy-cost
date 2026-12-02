#!/usr/bin/env node
/**
 * Cross-platform read-only reconciliation helper against Antigravity Desktop + `agy-powertools`.
 * Also supports `--update` to pull the latest version from GitHub cleanly.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  createExchangeRateStore,
  createPricingStore,
  DEFAULT_CNY_RATE
} from './lib/pricing.mjs';
import { collectSharedQuotaSnapshot } from './lib/quota-reader.mjs';
import { runSelfUpdate } from './lib/updater.mjs';
import {
  collectUsageEvents,
  hasSqliteSupport,
  parseTimeBound,
  resolveTargets,
  resolveWindow,
  summarizeWindow
} from './lib/usage-core.mjs';

const DEFAULT_FALLBACK_WEEK_START = '2026-12-01 14:04:40';
const ROOT_DIR = dirname(fileURLToPath(import.meta.url));

function fmtLocal(ms) {
  const d = new Date(ms);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function fmtTok(n) {
  if (!n) return '0';
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
}

function fmtMoney(usd, cnyRate) {
  const cny = usd * cnyRate;
  return `$${usd.toFixed(usd > 0 && usd < 0.01 ? 4 : 2)} (¥${cny.toFixed(2)})`;
}

function displayWidth(str) {
  let w = 0;
  for (const ch of String(str || '')) {
    const cp = ch.codePointAt(0);
    w += (cp >= 0x1100 && (
      cp <= 0x115f || cp === 0x2329 || cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x20000 && cp <= 0x3fffd)
    )) ? 2 : 1;
  }
  return w;
}

function padRight(str, width) {
  const s = String(str || '');
  const pad = width - displayWidth(s);
  return pad > 0 ? s + ' '.repeat(pad) : s;
}

function printSummary(title, summary, cnyRate, { showModels = true, showSources = true } = {}) {
  const hit = summary.cacheHitPercent == null ? '-' : `${summary.cacheHitPercent.toFixed(1)}%`;
  console.log(`\n=== ${title} [${fmtLocal(summary.startMs)} ~ ${fmtLocal(summary.endMs)}] ===`);
  console.log(
    `请求: ${summary.requests} 次 (已计价 ${summary.pricedRequests}) | 总 Token: ${fmtTok(summary.totalTokens)} ` +
    `(新输入 ${fmtTok(summary.inputTokens)} / 缓存 ${fmtTok(summary.cacheReadTokens)} [${hit}] / 输出 ${fmtTok(summary.outputTokens)})`
  );
  console.log(`等效费用: ${fmtMoney(summary.costUsd, cnyRate)}`);
  if (summary.unpricedRequests > 0) {
    console.log(`注意: 有 ${summary.unpricedRequests} 条请求未命中价表，未计入金额`);
  }
  if (showSources && summary.sources.length > 0) {
    console.log('按来源:');
    for (const s of summary.sources) {
      const label = s.source === 'desktop' ? '桌面端 (Desktop)' : 'CLI (agy)';
      console.log(`  - ${padRight(label, 18)} ${String(s.requests).padStart(5)} 次 | ${fmtTok(s.totalTokens).padStart(8)} tok | ${fmtMoney(s.costUsd, cnyRate)}`);
    }
  }
  if (showModels && summary.models.length > 0) {
    console.log('按模型:');
    for (const m of summary.models) {
      const mTok = m.inputTokens + m.cacheReadTokens + m.outputTokens;
      console.log(`  - ${padRight(m.model, 28)} ${String(m.requests).padStart(5)} 次 | ${fmtTok(mTok).padStart(8)} tok | ${fmtMoney(m.costUsd, cnyRate)}`);
    }
  }
}

function parseFromArg(argv) {
  for (let i = 0; i < argv.length; i++) {
    if (argv[i] === '--from' && i + 1 < argv.length) return argv[i + 1];
    if (argv[i].startsWith('--from=')) return argv[i].slice(7);
  }
  return '';
}

async function main() {
  const argv = process.argv.slice(2);
  if (argv.includes('--update')) {
    const res = await runSelfUpdate({ rootDir: ROOT_DIR });
    if (res.status === 'up-to-date') console.log(`已是最新版本 (${res.commit})`);
    else if (res.status === 'updated') console.log(`更新成功 (${res.mode}): ${res.from} -> ${res.to}`);
    else {
      console.log(res.message);
      process.exitCode = 2;
    }
    return;
  }

  if (!hasSqliteSupport()) {
    console.error('错误: 当前 Node.js 不支持内置 node:sqlite 模块。');
    console.error('请安装 Node.js >= 22.13 (https://nodejs.org/) 后重试。');
    process.exitCode = 1;
    return;
  }

  const nowMs = Date.now();
  const home = homedir();
  const targets = resolveTargets('both', { home, env: process.env });
  const existingTargets = targets.filter(t => existsSync(join(t.dir, 'conversations')));
  const desktopDir = targets.find(t => t.source === 'desktop')?.dir || join(home, '.gemini', 'antigravity');

  console.log('====================================================');
  console.log('  agy-cost x agy-powertools 只读核对报告');
  console.log('====================================================');
  console.log(`Node 版本: ${process.version} | 平台: ${process.platform}`);
  if (existingTargets.length === 0) {
    console.error(`未找到对话数据库目录。预期路径:\n  - 桌面端: ${join(desktopDir, 'conversations')}`);
    process.exitCode = 1;
    return;
  }
  console.log('数据目录:');
  for (const t of existingTargets) {
    console.log(`  - ${t.source === 'desktop' ? '桌面端' : 'CLI   '}: ${t.dir}`);
  }

  const quota = collectSharedQuotaSnapshot({ desktopDir, home, env: process.env, nowMs });
  const pricingStore = createPricingStore(quota.ptDir, { home, env: process.env });
  const pricingInfo = pricingStore.get();
  const rates = pricingInfo.rates;

  const fxStore = createExchangeRateStore(quota.ptDir, { home, env: process.env });
  const fxEntry = fxStore.get('CNY');
  const cnyRate = Number.isFinite(fxEntry?.rate) ? fxEntry.rate : DEFAULT_CNY_RATE;
  const ptPricingMode = quota.ptSettings?.pricingMode === 'promo' ? 'promo' : 'standard';

  console.log(`Powertools 目录: ${quota.ptInstalled ? '已检测到' : '未检测到'} | 价表: ${pricingInfo.status} | 汇率: ${cnyRate} (${fxEntry.source})`);
  if (quota.ptSettings) {
    console.log(
      `Powertools 设置: pricingMode=${ptPricingMode}, currency=${quota.ptSettings.currency || 'USD'}, ` +
      `overviewRange=${quota.ptSettings.overviewRange || 'weeklyQuota'}, syncEnabled=${Boolean(quota.ptSettings.syncEnabled)}`
    );
  }

  const fromOverride = parseFromArg(argv);
  const weeklyBuckets = quota.buckets.filter(b => b.window === 'weekly');
  let weekStartMs = null;
  let weekSourceDesc = '';
  let activePoolStarts = new Map();

  if (fromOverride) {
    weekStartMs = parseTimeBound(fromOverride, { nowMs, isEnd: false });
    weekSourceDesc = `命令行指定起点 (${fromOverride})`;
  } else if (weeklyBuckets.length > 0) {
    activePoolStarts = quota.poolStarts;
    weekStartMs = Math.min(...weeklyBuckets.map(b => b.cycleStartMs));
    const descParts = weeklyBuckets.map(b => {
      const remStr = b.remainingPercent != null ? ` 剩${b.remainingPercent}%` : '';
      const rstStr = b.resetTimeMs ? ` ~ ${fmtLocal(b.resetTimeMs)}重置` : '';
      return `${b.pool}: ${fmtLocal(b.cycleStartMs)}${rstStr}${remStr}`;
    });
    weekSourceDesc = `${quota.source || 'quota'} (${descParts.join(' | ')})`;
  } else {
    weekStartMs = parseTimeBound(DEFAULT_FALLBACK_WEEK_START, { nowMs, isEnd: false });
    weekSourceDesc = `默认参考周起点 (${DEFAULT_FALLBACK_WEEK_START}，可用 --from 自定义)`;
  }

  const win5h = resolveWindow('5h', { nowMs });
  const winToday = resolveWindow('today', { nowMs });
  const minTs = Math.min(weekStartMs, win5h.startMs, winToday.startMs);

  const { events, scanStats } = collectUsageEvents(existingTargets, { minTimestampMs: minTs, maxTimestampMs: nowMs });
  const hasArgonPool = activePoolStarts.has('argon');

  const sumWeekStd = summarizeWindow(events, weekStartMs, nowMs, rates, {
    pricingMode: 'standard',
    timeField: 'billedAt',
    poolStarts: activePoolStarts.size > 0 ? activePoolStarts : null,
    windowKind: 'weekly',
    hasArgonPool
  });
  const sum5hStd = summarizeWindow(events, win5h.startMs, win5h.endMs, rates, { pricingMode: 'standard' });
  const sumTodayStd = summarizeWindow(events, winToday.startMs, winToday.endMs, rates, { pricingMode: 'standard' });

  console.log(`周周期起点来源: ${weekSourceDesc}`);
  printSummary('本轮周限额内用量 (standard 口径)', sumWeekStd, cnyRate, { showModels: true, showSources: true });
  if (ptPricingMode === 'promo') {
    const sumWeekPromo = summarizeWindow(events, weekStartMs, nowMs, rates, {
      pricingMode: 'promo',
      timeField: 'billedAt',
      poolStarts: activePoolStarts.size > 0 ? activePoolStarts : null,
      windowKind: 'weekly',
      hasArgonPool
    });
    console.log(`  [Powertools 当前设为 promo 口径对照]: ${fmtMoney(sumWeekPromo.costUsd, cnyRate)}`);
  }

  printSummary('最近 5 小时 (滚动 5h)', sum5hStd, cnyRate, { showModels: sum5hStd.requests > 0, showSources: true });
  printSummary('今天总计', sumTodayStd, cnyRate, { showModels: false, showSources: true });

  console.log(`\n扫描数据库: ${scanStats.scannedDbs}/${scanStats.totalDbs} (跳过更早冷库 ${scanStats.skippedColdDbs}, 失败 ${scanStats.failedDbs})`);
  console.log('对账提示: 在 Powertools 左侧「概览 -> 本轮周限额内用量」看请求次数、累计 Token 与费用 ($) 直接对比即可。');
}

main().catch(err => {
  console.error(`错误: ${err?.message || err}`);
  process.exitCode = 1;
});
