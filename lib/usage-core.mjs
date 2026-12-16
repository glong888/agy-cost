/**
 * Shared read-only SQLite scanning, time window parsing, and per-pool cost aggregation.
 */
import { readdirSync, statSync } from 'node:fs';
import { createRequire } from 'node:module';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { readDatabase } from './database.mjs';
import { requestEvents } from './analytics.mjs';
import { estimateCost } from './pricing.mjs';

let DatabaseSync;
try {
  ({ DatabaseSync } = process.getBuiltinModule?.('node:sqlite')
    || createRequire(import.meta.url)('node:sqlite'));
} catch { /* Handled cleanly if unavailable. */ }

export function hasSqliteSupport() {
  return Boolean(DatabaseSync);
}

/**
 * Parse flexible local time strings (`HH:MM`, `MM-DD HH:MM`, `YYYY-MM-DD[ HH:MM[:SS]]`, ISO).
 */
export function parseTimeBound(raw, { nowMs = Date.now(), isEnd = false } = {}) {
  const s = String(raw || '').trim();
  if (!s) throw new Error('时间参数不能为空');

  const now = new Date(nowMs);

  let m = s.match(/^(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (m) {
    const [, hh, mm, ss = '0'] = m;
    const h = Number(hh), min = Number(mm), sec = Number(ss);
    if (h > 23 || min > 59 || sec > 59) throw new Error(`无效时间: ${s}`);
    return new Date(now.getFullYear(), now.getMonth(), now.getDate(), h, min, sec, 0).getTime();
  }

  m = s.match(/^(\d{1,2})[-/](\d{1,2})(?:[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?)?$/);
  if (m) {
    const mon = Number(m[1]), day = Number(m[2]);
    if (mon < 1 || mon > 12 || day < 1 || day > 31) throw new Error(`无效日期: ${s}`);
    const hasTime = m[3] !== undefined;
    const h = hasTime ? Number(m[3]) : (isEnd ? 23 : 0);
    const min = hasTime ? Number(m[4]) : (isEnd ? 59 : 0);
    const sec = m[5] !== undefined ? Number(m[5]) : (isEnd && !hasTime ? 59 : 0);
    if (h > 23 || min > 59 || sec > 59) throw new Error(`无效时间: ${s}`);
    return new Date(now.getFullYear(), mon - 1, day, h, min, sec, isEnd && !hasTime ? 999 : 0).getTime();
  }

  m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/);
  if (m) {
    const yr = Number(m[1]), mon = Number(m[2]), day = Number(m[3]);
    const d = isEnd
      ? new Date(yr, mon - 1, day, 23, 59, 59, 999)
      : new Date(yr, mon - 1, day, 0, 0, 0, 0);
    if (!Number.isFinite(d.getTime())) throw new Error(`无效日期: ${s}`);
    return d.getTime();
  }

  m = s.match(/^(\d{4})[-/](\d{1,2})[-/](\d{1,2})[T\s]+(\d{1,2}):(\d{2})(?::(\d{2}))?$/);
  if (m) {
    const yr = Number(m[1]), mon = Number(m[2]), day = Number(m[3]);
    const h = Number(m[4]), min = Number(m[5]), sec = Number(m[6] || '0');
    if (h > 23 || min > 59 || sec > 59) throw new Error(`无效时间: ${s}`);
    const d = new Date(yr, mon - 1, day, h, min, sec, 0);
    if (!Number.isFinite(d.getTime())) throw new Error(`无效日期: ${s}`);
    return d.getTime();
  }

  const parsed = Date.parse(s);
  if (Number.isFinite(parsed)) return parsed;
  throw new Error(`无法解析时间格式: ${s}`);
}

export function quotaPoolOfModel(modelLabel = '', hasArgonPool = false) {
  const raw = String(modelLabel || '');
  if (/claude|anthropic|gpt|openai|\b3p\b/i.test(raw)) return 'claude';
  if (hasArgonPool && /argon/i.test(raw)) return 'argon';
  if (/gemini|orchestrator/i.test(raw)) return 'gemini';
  return '';
}

export function parsePoolStartsSpec(spec) {
  const map = new Map();
  if (!spec || typeof spec !== 'string') return map;
  for (const part of spec.split(';')) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const pool = trimmed.slice(0, eq).trim().toLowerCase();
    const [raw5h = '', rawW = ''] = trimmed.slice(eq + 1).split(',');
    const s5h = raw5h.trim() !== '' ? Number(raw5h) : NaN;
    const sWeek = rawW.trim() !== '' ? Number(rawW) : NaN;
    if (pool) {
      map.set(pool, {
        s5h: Number.isFinite(s5h) && s5h >= 0 ? s5h : null,
        sWeek: Number.isFinite(sWeek) && sWeek >= 0 ? sWeek : null
      });
    }
  }
  return map;
}

export function resolveWindow(preset, { nowMs = Date.now(), from = '', to = '' } = {}) {
  if (from || to) {
    const startMs = from ? parseTimeBound(from, { nowMs, isEnd: false }) : 0;
    const endMs = to ? parseTimeBound(to, { nowMs, isEnd: true }) : nowMs;
    if (startMs > endMs) throw new Error('起始时间不能晚于结束时间');
    return { label: '指定时间段', startMs, endMs };
  }

  const d0 = new Date(nowMs);
  d0.setHours(0, 0, 0, 0);
  const startOfDay = d0.getTime();

  switch (preset) {
    case '5h':
      return { label: '最近 5 小时', startMs: nowMs - 5 * 3600_000, endMs: nowMs };
    case '24h':
      return { label: '最近 24 小时', startMs: nowMs - 24 * 3600_000, endMs: nowMs };
    case 'today':
      return { label: '今天', startMs: startOfDay, endMs: nowMs };
    case 'yesterday':
      return { label: '昨天', startMs: startOfDay - 86400_000, endMs: startOfDay - 1 };
    case '7d':
      return { label: '最近 7 天', startMs: nowMs - 7 * 86400_000, endMs: nowMs };
    case 'week': {
      const wStart = new Date(startOfDay);
      wStart.setDate(wStart.getDate() - ((wStart.getDay() + 6) % 7));
      return { label: '本周', startMs: wStart.getTime(), endMs: nowMs };
    }
    case 'month': {
      const mStart = new Date(d0.getFullYear(), d0.getMonth(), 1);
      return { label: '本月', startMs: mStart.getTime(), endMs: nowMs };
    }
    case 'all':
      return { label: '全部历史', startMs: 0, endMs: nowMs };
    default:
      throw new Error(`未知时间预设: ${preset}`);
  }
}

function fileStat(filePath) {
  try {
    return statSync(filePath);
  } catch {
    return null;
  }
}

function readSummaryMeta(dataDir) {
  const map = new Map();
  if (!DatabaseSync) return map;
  const dbPath = join(dataDir, 'conversation_summaries.db');
  if (!fileStat(dbPath)) return map;
  let db;
  try {
    db = new DatabaseSync(dbPath, { readOnly: true });
    db.exec('PRAGMA query_only=ON; PRAGMA busy_timeout=1000;');
    for (const row of db.prepare(
      'SELECT conversation_id, title, parent_conversation_id FROM conversation_summaries'
    ).all()) {
      map.set(row.conversation_id, {
        title: String(row.title || '').trim(),
        parentId: String(row.parent_conversation_id || '').trim()
      });
    }
  } catch { /* Fallback cleanly if schema differs or locked. */ }
  finally { try { db?.close(); } catch {} }
  return map;
}

export function resolveTargets(source, { home = homedir(), env = process.env } = {}) {
  const appEnv = String(env.ANTIGRAVITY_APP_DATA_DIR || '').trim();
  const appIsCli = basename(appEnv).toLowerCase() === 'antigravity-cli';
  const cliDir = resolve(
    env.ANTIGRAVITY_CLI_DATA_DIR || env.AGY_DATA_DIR || (appIsCli ? appEnv : join(home, '.gemini', 'antigravity-cli'))
  );
  const desktopDir = resolve(
    (!appEnv || appIsCli) ? join(home, '.gemini', 'antigravity') : appEnv
  );
  if (source === 'desktop') return [{ source: 'desktop', dir: desktopDir }];
  if (source === 'both') {
    return cliDir === desktopDir
      ? [{ source: 'cli', dir: cliDir }]
      : [{ source: 'cli', dir: cliDir }, { source: 'desktop', dir: desktopDir }];
  }
  return [{ source: 'cli', dir: cliDir }];
}

/**
 * Scan one or more Antigravity data directories read-only and collect events up to `maxTimestampMs`.
 */
export function collectUsageEvents(targets, { minTimestampMs = 0, maxTimestampMs = Infinity, preBufferMs = 600_000 } = {}) {
  const unique = new Map();
  let scannedDbs = 0;
  let skippedColdDbs = 0;
  let failedDbs = 0;
  let failedDirs = 0;
  let untimedBillable = 0;
  let totalDbs = 0;
  let untimedSkipped = 0;
  const summaryMeta = new Map();

  const fetchFloor = minTimestampMs > preBufferMs ? minTimestampMs - preBufferMs : 0;
  const skipThreshold = fetchFloor > 60_000 ? fetchFloor - 60_000 : 0;

  for (const { source, dir } of targets) {
    const convDir = join(dir, 'conversations');
    let files;
    try {
      files = readdirSync(convDir).filter(name => /^[\w-]+\.db$/.test(name)).sort();
    } catch (err) {
      if (err?.code !== 'ENOENT') failedDirs++;
      continue;
    }

    for (const [cid, meta] of readSummaryMeta(dir)) {
      if (!summaryMeta.has(cid)) summaryMeta.set(cid, { ...meta, source });
    }

    for (const file of files) {
      totalDbs++;
      const dbPath = join(convDir, file);
      const dbSt = fileStat(dbPath);
      const walSt = fileStat(`${dbPath}-wal`);
      const maxMtime = Math.max(dbSt?.mtimeMs || 0, walSt && walSt.size > 0 ? walSt.mtimeMs : 0);
      if (skipThreshold > 0 && maxMtime > 0 && maxMtime < skipThreshold) {
        skippedColdDbs++;
        continue;
      }
      scannedDbs++;
      const convId = file.slice(0, -3);
      const db = readDatabase(dir, convId, { force: true });
      if (!db) {
        failedDbs++;
        continue;
      }
      for (const ev of requestEvents(db, convId)) {
        if (unique.has(ev.id)) continue;
        if (!Number.isFinite(ev.timestampMs)) {
          untimedSkipped++;
          if (ev.inputTokens || ev.outputTokens || ev.cacheReadTokens) untimedBillable++;
          continue;
        }
        const billedAt = ev.timestampMs + (Number.isFinite(ev.durationMs) && ev.durationMs > 0 ? ev.durationMs : 0);
        if (Math.max(ev.timestampMs, billedAt) < minTimestampMs || ev.timestampMs > maxTimestampMs) continue;
        unique.set(ev.id, { ...ev, billedAt, _source: source });
      }
    }
  }

  return {
    events: [...unique.values()].sort((a, b) => a.timestampMs - b.timestampMs),
    summaryMeta,
    scanStats: { totalDbs, scannedDbs, skippedColdDbs, failedDbs, failedDirs, untimedSkipped, untimedBillable }
  };
}

export function summarizeWindow(
  events,
  startMs,
  endMs,
  rates,
  {
    pricingMode = 'standard',
    summaryMeta = new Map(),
    timeField = 'timestampMs',
    poolStarts = null,
    poolRanges = null,
    windowKind = '5h',
    hasArgonPool = false,
    maxSessions = Infinity
  } = {}
) {
  const filtered = events.filter(ev => {
    const evTs = timeField === 'billedAt' && Number.isFinite(ev.billedAt) ? ev.billedAt : ev.timestampMs;
    let effStart = startMs;
    let effEnd = endMs;
    if (poolRanges && poolRanges.size > 0) {
      const pk = quotaPoolOfModel(ev.model, hasArgonPool);
      const pr = pk ? poolRanges.get(pk) : null;
      if (pr) {
        if (Number.isFinite(pr.startMs)) effStart = pr.startMs;
        if (Number.isFinite(pr.endMs)) effEnd = pr.endMs;
      }
    } else if (poolStarts && poolStarts.size > 0) {
      const pk = quotaPoolOfModel(ev.model, hasArgonPool);
      const ps = pk ? poolStarts.get(pk) : null;
      const customStart = ps ? (windowKind === 'weekly' ? ps.sWeek : ps.s5h) : null;
      if (Number.isFinite(customStart)) effStart = customStart;
    }
    return evTs >= effStart && evTs <= effEnd;
  });

  const byModel = new Map();
  const bySource = new Map();
  const bySession = new Map();
  const byPool = new Map();

  let requests = 0;
  let inputTokens = 0;
  let cacheReadTokens = 0;
  let outputTokens = 0;
  let costUsd = 0;
  let pricedRequests = 0;

  for (const ev of filtered) {
    requests++;
    const inTok = ev.inputTokens || 0;
    const cacheTok = ev.cacheReadTokens || 0;
    const outTok = ev.outputTokens || 0;
    inputTokens += inTok;
    cacheReadTokens += cacheTok;
    outputTokens += outTok;

    const c = estimateCost(ev, rates, { pricingMode });
    if (c != null) {
      costUsd += c;
      pricedRequests++;
    }

    const pk = quotaPoolOfModel(ev.model, hasArgonPool) || 'other';
    const pEntry = byPool.get(pk) || { pool: pk, requests: 0, totalTokens: 0, costUsd: 0 };
    pEntry.requests++;
    pEntry.totalTokens += inTok + cacheTok + outTok;
    if (c != null) pEntry.costUsd += c;
    byPool.set(pk, pEntry);

    const mName = ev.model || '未知模型';
    const m = byModel.get(mName) || { model: mName, pool: pk, requests: 0, inputTokens: 0, cacheReadTokens: 0, outputTokens: 0, costUsd: 0, priced: 0 };
    m.requests++;
    m.inputTokens += inTok;
    m.cacheReadTokens += cacheTok;
    m.outputTokens += outTok;
    if (c != null) { m.costUsd += c; m.priced++; }
    byModel.set(mName, m);

    const src = ev._source || 'cli';
    const s = bySource.get(src) || { source: src, requests: 0, totalTokens: 0, costUsd: 0 };
    s.requests++;
    s.totalTokens += inTok + cacheTok + outTok;
    if (c != null) s.costUsd += c;
    bySource.set(src, s);

    const cid = ev.conversationId || 'unknown';
    const meta = summaryMeta.get(cid);
    const sess = bySession.get(cid) || {
      conversationId: cid,
      source: src,
      title: meta?.title || '',
      isSubagent: Boolean(meta?.parentId),
      requests: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      outputTokens: 0,
      costUsd: 0,
      lastTs: 0
    };
    sess.requests++;
    sess.inputTokens += inTok;
    sess.cacheReadTokens += cacheTok;
    sess.outputTokens += outTok;
    if (c != null) sess.costUsd += c;
    if (ev.timestampMs > sess.lastTs) sess.lastTs = ev.timestampMs;
    bySession.set(cid, sess);
  }

  const models = [...byModel.values()]
    .map(m => {
      const mIn = m.inputTokens + m.cacheReadTokens;
      return {
        ...m,
        totalTokens: mIn + m.outputTokens,
        cacheHitPercent: mIn > 0 ? Number((m.cacheReadTokens / mIn * 100).toFixed(1)) : null
      };
    })
    .sort((a, b) => b.costUsd - a.costUsd || b.requests - a.requests);
  const sources = [...bySource.values()].sort((a, b) => b.costUsd - a.costUsd);
  const poolsSummary = [...byPool.values()].sort((a, b) => b.costUsd - a.costUsd);
  const allSessions = [...bySession.values()]
    .map(s => ({ ...s, totalTokens: s.inputTokens + s.cacheReadTokens + s.outputTokens }))
    .sort((a, b) => b.costUsd - a.costUsd || b.lastTs - a.lastTs);
  const sessions = Number.isFinite(maxSessions) ? allSessions.slice(0, maxSessions) : allSessions;
  const totalIn = inputTokens + cacheReadTokens;

  return {
    startMs,
    endMs,
    requests,
    pricedRequests,
    unpricedRequests: requests - pricedRequests,
    inputTokens,
    cacheReadTokens,
    outputTokens,
    totalTokens: totalIn + outputTokens,
    cacheHitPercent: totalIn > 0 ? Number((cacheReadTokens / totalIn * 100).toFixed(1)) : null,
    costUsd,
    models,
    sources,
    poolsSummary,
    totalSessions: allSessions.length,
    sessions
  };
}
