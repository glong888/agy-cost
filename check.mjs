#!/usr/bin/env node
/**
 * Cross-platform read-only reconciliation helper against Antigravity Desktop + CLI.
 * Supports refresh-time cycles, official manual resets, custom ranges, JSON output, and `--update`.
 */
import { existsSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { installAntigravityPlugin } from './install-plugin.mjs';
import { defaultPluginDataDir, resolveRefreshCycle } from './lib/cycle-state.mjs';
import { loadPricingAndFx } from './lib/dashboard-engine.mjs';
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

function truncateDisplay(str, maxWidth) {
  let w = 0;
  let out = '';
  for (const ch of String(str || '')) {
    const cw = displayWidth(ch);
    if (w + cw > maxWidth - 1 && out) return out + '…';
    out += ch;
    w += cw;
  }
  return out;
}

function printSummary(title, summary, cnyRate, { showModels = true, showSources = true, showSessions = false } = {}) {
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
  if (showSessions && summary.sessions?.length > 0) {
    console.log('按会话:');
    for (const s of summary.sessions) {
      const sTok = s.inputTokens + s.cacheReadTokens + s.outputTokens;
      const tag = s.isSubagent ? '[子Agent] ' : '';
      const rawTitle = (s.title || '(无标题)').replace(/\s+/g, ' ');
      const titleCol = truncateDisplay(`${tag}${rawTitle}`, 38);
      console.log(
        `  - ${s.conversationId.slice(0, 8)} ${padRight(titleCol, 38)} ${String(s.requests).padStart(4)} 次 | ${fmtTok(sTok).padStart(8)} | ${fmtMoney(s.costUsd, cnyRate)}`
      );
    }
  }
}

function parseArgs(argv) {
  const opts = { update: false, from: '', to: '', source: 'both', sessions: false, json: false };
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--update') opts.update = true;
    else if (arg === '--from' && i + 1 < argv.length) opts.from = argv[++i];
    else if (arg.startsWith('--from=')) opts.from = arg.slice(7);
    else if (arg === '--to' && i + 1 < argv.length) opts.to = argv[++i];
    else if (arg.startsWith('--to=')) opts.to = arg.slice(5);
    else if (arg === '--desktop') opts.source = 'desktop';
    else if (arg === '--cli') opts.source = 'cli';
    else if (arg === '--both') opts.source = 'both';
    else if (arg === '--sessions') opts.sessions = true;
    else if (arg === '--json') opts.json = true;
    else throw new Error(`未知参数: ${arg}（支持 --update / --from / --to / --desktop / --cli / --both / --sessions / --json）`);
  }
  return opts;
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`错误: ${err.message}`);
    process.exitCode = 1;
    return;
  }

  if (opts.update) {
    const res = await runSelfUpdate({ rootDir: ROOT_DIR });
    if (res.status === 'up-to-date') console.log(`已是最新版本 (${res.commit})`);
    else if (res.status === 'updated') {
      console.log(`更新成功 (${res.mode}): ${res.from} -> ${res.to}`);
      const installedPluginDir = join(homedir(), '.gemini', 'config', 'plugins', 'agy-cost');
      if (existsSync(installedPluginDir)) {
        try {
          installAntigravityPlugin({ rootDir: ROOT_DIR, home: homedir() });
          console.log(`已同步 Antigravity 桌面端插件 -> ${installedPluginDir}`);
        } catch (err) {
          console.log(`提示: 自动同步插件失败 (${err?.message || err})，可手动运行 agy-cost --install-plugin`);
        }
      }
    } else {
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
  const targets = resolveTargets(opts.source, { home, env: process.env });
  const existingTargets = targets.filter(t => existsSync(join(t.dir, 'conversations')));
  const desktopDir = resolveTargets('desktop', { home, env: process.env })[0].dir;
  const pluginDataDir = defaultPluginDataDir(desktopDir, home);

  if (!opts.json) {
    console.log('====================================================');
    console.log('  agy-cost x agy-powertools 只读核对报告');
    console.log('====================================================');
    console.log(`Node 版本: ${process.version} | 平台: ${process.platform}`);
  }
  if (existingTargets.length === 0) {
    console.error(`未找到对话数据库目录。预期路径:\n  - 桌面端: ${join(desktopDir, 'conversations')}`);
    process.exitCode = 1;
    return;
  }
  if (!opts.json) {
    console.log('数据目录:');
    for (const t of existingTargets) {
      console.log(`  - ${t.source === 'desktop' ? '桌面端' : 'CLI   '}: ${t.dir}`);
    }
  }

  const quota = collectSharedQuotaSnapshot({ desktopDir, home, env: process.env, nowMs });
  const pricingAndFx = loadPricingAndFx(pluginDataDir, { home, env: process.env });
  const rates = pricingAndFx.rates;
  const cnyRate = pricingAndFx.cnyRate;
  const ptPricingMode = quota.ptSettings?.pricingMode === 'promo' ? 'promo' : 'standard';

  if (!opts.json) {
    console.log(
      `Powertools 目录: ${quota.ptInstalled ? '已检测到' : '未检测到'} | ` +
      `价表: ${pricingAndFx.pricingStatus} | 汇率: ${cnyRate} (${pricingAndFx.fxSource})`
    );
    if (quota.ptSettings) {
      console.log(
        `Powertools 设置: pricingMode=${ptPricingMode}, currency=${quota.ptSettings.currency || 'USD'}, ` +
        `overviewRange=${quota.ptSettings.overviewRange || 'weeklyQuota'}, syncEnabled=${Boolean(quota.ptSettings.syncEnabled)}`
      );
    }
  }

  const hasCustomRange = Boolean(opts.from || opts.to);
  let weekCycle = null;
  let cycle5h = null;
  let weekStartMs = null;
  let rangeEndMs = nowMs;
  let weekSourceDesc = '';

  if (hasCustomRange) {
    weekStartMs = opts.from ? parseTimeBound(opts.from, { nowMs, isEnd: false }) : 0;
    rangeEndMs = opts.to ? parseTimeBound(opts.to, { nowMs, isEnd: true }) : nowMs;
    if (weekStartMs > rangeEndMs) {
      console.error('错误: 起始时间不能晚于结束时间');
      process.exitCode = 1;
      return;
    }
    weekSourceDesc = `命令行指定区间 (${opts.from || '最早'} ~ ${opts.to || '现在'})`;
  } else {
    weekCycle = resolveRefreshCycle('weekly', desktopDir, pluginDataDir, nowMs, null, { persistCache: false, env: process.env });
    cycle5h = resolveRefreshCycle('5h', desktopDir, pluginDataDir, nowMs, null, { persistCache: false, env: process.env });
    if (weekCycle.hasAnchor) {
      weekStartMs = weekCycle.startMs;
      weekSourceDesc = weekCycle.sourceDesc;
    } else {
      weekStartMs = parseTimeBound(DEFAULT_FALLBACK_WEEK_START, { nowMs, isEnd: false });
      weekSourceDesc = `默认参考周起点 (${DEFAULT_FALLBACK_WEEK_START}，可用 --from 自定义)`;
    }
  }

  const winToday = resolveWindow('today', { nowMs });
  const start5hMs = cycle5h ? cycle5h.startMs : (nowMs - 5 * 3600_000);
  const minTs = hasCustomRange ? weekStartMs : Math.min(weekStartMs, start5hMs, winToday.startMs);
  const maxTs = hasCustomRange ? rangeEndMs : nowMs;

  const { events, summaryMeta, scanStats } = collectUsageEvents(existingTargets, { minTimestampMs: minTs, maxTimestampMs: maxTs });
  const hasArgonPool = Boolean(weekCycle?.hasArgonPool);

  const sumMainStd = hasCustomRange
    ? summarizeWindow(events, weekStartMs, rangeEndMs, rates, {
        pricingMode: 'standard',
        summaryMeta,
        timeField: 'timestampMs'
      })
    : summarizeWindow(events, weekStartMs, nowMs, rates, {
        pricingMode: 'standard',
        summaryMeta,
        timeField: weekCycle?.hasAnchor ? 'billedAt' : 'timestampMs',
        poolStarts: weekCycle?.poolStarts || null,
        windowKind: 'weekly',
        hasArgonPool
      });

  const sum5hStd = hasCustomRange ? null : summarizeWindow(events, start5hMs, nowMs, rates, {
    pricingMode: 'standard',
    summaryMeta,
    timeField: cycle5h?.hasAnchor ? 'billedAt' : 'timestampMs',
    poolStarts: cycle5h?.poolStarts || null,
    windowKind: '5h',
    hasArgonPool: Boolean(cycle5h?.hasArgonPool)
  });
  const sumTodayStd = hasCustomRange ? null : summarizeWindow(events, winToday.startMs, winToday.endMs, rates, {
    pricingMode: 'standard',
    summaryMeta
  });

  if (opts.json) {
    console.log(JSON.stringify({
      source: opts.source,
      cnyRate,
      fxSource: pricingAndFx.fxSource,
      pricingStatus: pricingAndFx.pricingStatus,
      rangeSource: weekSourceDesc,
      activeResets: weekCycle?.activeResets || [],
      main: sumMainStd,
      last5h: sum5hStd,
      today: sumTodayStd,
      scanStats
    }, null, 2));
    return;
  }

  console.log(`${hasCustomRange ? '统计区间来源' : '刷新周期起点来源'}: ${weekSourceDesc}`);
  if (weekCycle?.activeResets?.length > 0) {
    const desc = weekCycle.activeResets.map(r => `${fmtLocal(r.atMs)} (${r.note || '官方手动重置'})`).join(' | ');
    console.log(`生效中的官方手动重置: ${desc}`);
  }
  printSummary(
    hasCustomRange ? '指定时间段用量 (standard 口径)' : '本轮周刷新用量 (standard 口径)',
    sumMainStd,
    cnyRate,
    { showModels: true, showSources: true, showSessions: opts.sessions }
  );
  if (!hasCustomRange && ptPricingMode === 'promo') {
    const sumWeekPromo = summarizeWindow(events, weekStartMs, nowMs, rates, {
      pricingMode: 'promo',
      timeField: weekCycle?.hasAnchor ? 'billedAt' : 'timestampMs',
      poolStarts: weekCycle?.poolStarts || null,
      windowKind: 'weekly',
      hasArgonPool
    });
    console.log(`  [Powertools 当前设为 promo 口径对照]: ${fmtMoney(sumWeekPromo.costUsd, cnyRate)}`);
  }

  if (!hasCustomRange) {
    const label5h = cycle5h?.hasAnchor ? `本轮 5h 刷新 (${cycle5h.sourceDesc})` : '最近 5 小时 (滚动 5h)';
    printSummary(label5h, sum5hStd, cnyRate, { showModels: sum5hStd.requests > 0, showSources: true });
    printSummary('今天总计', sumTodayStd, cnyRate, { showModels: false, showSources: true });
  }

  console.log(`\n扫描数据库: ${scanStats.scannedDbs}/${scanStats.totalDbs} (跳过更早冷库 ${scanStats.skippedColdDbs}, 失败 ${scanStats.failedDbs})`);
  console.log('对账提示: 可直接与 Antigravity 插件「费用对账」或 Powertools「概览 -> 本轮周限额内用量」对比请求次数、Token 与费用 ($)。');
}

main().catch(err => {
  console.error(`错误: ${err?.message || err}`);
  process.exitCode = 1;
});
