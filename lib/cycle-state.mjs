/**
 * Refresh-time cycle & official manual reset engine shared by:
 * - Antigravity Desktop MCP App plugin (`plugin/`)
 * - CLI (`cli.mjs`, `check.mjs`, `interactive.mjs`)
 * - Team quota uploader (`lib/uploader.mjs`)
 *
 * Always anchors weekly/5h cycles to real quota refresh times (never Monday 00:00),
 * supports Desktop Powertools samples + CLI statusline snapshots, auto-rolls expired
 * weekly anchors when Powertools is off, auto-detects early resets & mid-cycle quota
 * jumps, and applies user-recorded official manual resets with automatic segment archiving.
 */
import { mkdirSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { atomicWriteJson } from './atomic-fs.mjs';
import {
  FIVE_HOURS_MS,
  poolOfBucketId,
  collectSharedQuotaSnapshot,
  SEVEN_DAYS_MS,
  stripEmailPrefix,
  windowKindOfBucketId
} from './quota-reader.mjs';
import { parseTimeBound, summarizeWindow } from './usage-core.mjs';

export { FIVE_HOURS_MS, SEVEN_DAYS_MS };

const RESET_TIME_JITTER_MS = 60_000;
const CYCLE_START_OVERLAP_MS = 15 * 60_000;
const FRACTION_JUMP_RESET_THRESHOLD = 0.25;
export const VALID_PRESETS = ['cycle', 'cycle5h', 'prev_cycle', '5h', '24h', 'today', 'yesterday', '7d', 'week', 'month', 'all', 'custom'];
const VALID_SCOPES = ['all', 'gemini', 'claude', 'argon'];
const VALID_WINDOW_KINDS = ['weekly', '5h', 'both'];
const VALID_SCHEDULE_EFFECTS = ['keep', 'shift7d', 'customNext'];

export function defaultPluginDataDir(desktopDir, home = homedir()) {
  const base = desktopDir || join(home, '.gemini', 'antigravity');
  return join(base, 'plugin_data', 'agy-cost');
}

export function poolDisplayName(pool) {
  if (pool === 'gemini') return 'Gemini';
  if (pool === 'claude') return 'Claude / GPT';
  if (pool === 'argon') return 'Argon';
  if (pool === 'all') return '全部模型池';
  return pool || '其他';
}

export function fmtLocalTime(ms) {
  if (!Number.isFinite(ms)) return '-';
  const d = new Date(ms);
  const p = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function fmtShortTime(ms) {
  if (!Number.isFinite(ms)) return '-';
  const d = new Date(ms);
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

export function fmtCountdown(resetTimeMs, nowMs = Date.now()) {
  if (!Number.isFinite(resetTimeMs)) return '';
  const diff = resetTimeMs - nowMs;
  if (diff <= 0) return '已到刷新时间';
  const totalMin = Math.ceil(diff / 60_000);
  const days = Math.floor(totalMin / 1440);
  const hours = Math.floor((totalMin % 1440) / 60);
  const mins = totalMin % 60;
  if (days > 0) return `${days}天${hours > 0 ? `${hours}小时` : ''}`;
  if (hours > 0) return `${hours}小时${mins > 0 ? `${mins}分` : ''}`;
  return `${mins}分钟`;
}

export function parseCountdownDurationMs(raw) {
  const s = String(raw || '').trim();
  if (!s) throw new Error('倒计时不能为空');
  let totalMs = 0;
  let matched = false;
  const re = /(\d+(?:\.\d+)?)\s*(?:(days?|d|天|日)|(hours?|hrs?|hr|h|小时|时)|(minutes?|mins?|min|m|分钟|分))/gi;
  let m;
  while ((m = re.exec(s)) !== null) {
    const val = Number(m[1]);
    if (!Number.isFinite(val) || val < 0) continue;
    matched = true;
    if (m[2]) totalMs += val * 86400_000;
    else if (m[3]) totalMs += val * 3600_000;
    else if (m[4]) totalMs += val * 60_000;
  }
  if (!matched || totalMs <= 0) {
    throw new Error(`无法解析倒计时格式: "${s}"（示例: "5天 16小时"、"5d 16h"、"3小时20分"）`);
  }
  return Math.round(totalMs);
}

function readJsonSafe(path) {
  try {
    return JSON.parse(readFileSync(path, 'utf8'));
  } catch {
    return null;
  }
}

function sanitizeAnchorMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim().toLowerCase();
    if (!VALID_SCOPES.includes(key)) continue;
    const resetTimeMs = Number(v?.resetTimeMs);
    if (!Number.isFinite(resetTimeMs) || resetTimeMs <= 0) continue;
    out[key] = {
      resetTimeMs,
      updatedAtMs: Number.isFinite(Number(v?.updatedAtMs)) ? Number(v.updatedAtMs) : Date.now()
    };
  }
  return out;
}

function sanitizeCachedPoolMap(raw) {
  const out = {};
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return out;
  for (const [k, v] of Object.entries(raw)) {
    const key = String(k || '').trim().toLowerCase();
    if (!['gemini', 'claude', 'argon'].includes(key)) continue;
    const resetTimeMs = Number(v?.resetTimeMs);
    if (!Number.isFinite(resetTimeMs) || resetTimeMs <= 0) continue;
    out[key] = {
      pool: key,
      resetTimeMs,
      lastAt: Number.isFinite(Number(v?.lastAt)) ? Number(v.lastAt) : 0,
      fraction: typeof v?.fraction === 'number' && Number.isFinite(v.fraction) ? v.fraction : null,
      detectedResetAtMs: Number.isFinite(Number(v?.detectedResetAtMs)) ? Number(v.detectedResetAtMs) : null
    };
  }
  return out;
}

function sanitizeResetEvents(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seenIds = new Set();
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const atMs = Number(item.atMs);
    if (!Number.isFinite(atMs) || atMs <= 0) continue;
    const scope = VALID_SCOPES.includes(item.scope) ? item.scope : 'all';
    const windowKind = VALID_WINDOW_KINDS.includes(item.windowKind) ? item.windowKind : 'weekly';
    const scheduleEffect = VALID_SCHEDULE_EFFECTS.includes(item.scheduleEffect) ? item.scheduleEffect : 'keep';
    const newResetTimeMs = Number.isFinite(Number(item.newResetTimeMs)) && Number(item.newResetTimeMs) > atMs
      ? Number(item.newResetTimeMs)
      : null;
    let id = typeof item.id === 'string' && item.id.trim() ? item.id.trim() : `rst-${Math.trunc(atMs)}-${out.length}`;
    while (seenIds.has(id)) id = `${id}x`;
    seenIds.add(id);
    out.push({
      id,
      atMs,
      scope,
      windowKind,
      scheduleEffect,
      newResetTimeMs,
      note: String(item.note || '').trim().slice(0, 120),
      source: item.source === 'auto' ? 'auto' : 'manual'
    });
  }
  return out.sort((a, b) => a.atMs - b.atMs).slice(-64);
}

export function readPreferences(dataDir) {
  const defaults = {
    defaultPreset: 'cycle',
    defaultSource: 'desktop',
    defaultPricingMode: 'standard',
    scheduleMode: 'auto',
    weeklyAnchors: {},
    fiveHourAnchors: {},
    cachedQuotaPools: { weekly: {}, '5h': {} },
    resetEvents: [],
    peerUsd: '',
    actualBill: '',
    billCurrency: 'CNY'
  };
  if (!dataDir) return defaults;
  const saved = readJsonSafe(join(dataDir, 'prefs.json'));
  if (!saved || typeof saved !== 'object' || Array.isArray(saved)) return defaults;

  const weeklyAnchors = sanitizeAnchorMap(saved.weeklyAnchors);
  const fiveHourAnchors = sanitizeAnchorMap(saved.fiveHourAnchors);
  const cachedWeekly = sanitizeCachedPoolMap(saved.cachedQuotaPools?.weekly);
  const cached5h = sanitizeCachedPoolMap(saved.cachedQuotaPools?.['5h']);

  // Migrate legacy lastKnownWeeklyPools
  if (Array.isArray(saved.lastKnownWeeklyPools)) {
    for (const item of saved.lastKnownWeeklyPools) {
      if (!item?.pool || !Number.isFinite(item.resetTimeMs)) continue;
      const pk = String(item.pool).toLowerCase();
      if (!cachedWeekly[pk] || (Number(item.lastAt) || 0) > (cachedWeekly[pk].lastAt || 0)) {
        cachedWeekly[pk] = {
          pool: pk,
          resetTimeMs: Number(item.resetTimeMs),
          lastAt: Number(item.lastAt) || 0,
          fraction: null,
          detectedResetAtMs: null
        };
      }
    }
  }

  let scheduleMode = saved.scheduleMode === 'manual' ? 'manual' : 'auto';
  if (saved.useCustomCycleStart && saved.customCycleStart && Object.keys(weeklyAnchors).length === 0) {
    try {
      const startMs = parseTimeBound(saved.customCycleStart, { isEnd: false });
      weeklyAnchors.all = { resetTimeMs: startMs + SEVEN_DAYS_MS, updatedAtMs: Date.now() };
      scheduleMode = 'manual';
    } catch {}
  }

  let defaultPreset = VALID_PRESETS.includes(saved.defaultPreset) ? saved.defaultPreset : 'cycle';
  if (defaultPreset === 'week') defaultPreset = 'cycle';

  return {
    ...defaults,
    defaultPreset,
    defaultSource: ['desktop', 'both', 'cli'].includes(saved.defaultSource) ? saved.defaultSource : 'desktop',
    defaultPricingMode: ['standard', 'promo'].includes(saved.defaultPricingMode) ? saved.defaultPricingMode : 'standard',
    scheduleMode,
    weeklyAnchors,
    fiveHourAnchors,
    cachedQuotaPools: { weekly: cachedWeekly, '5h': cached5h },
    resetEvents: sanitizeResetEvents(saved.resetEvents),
    peerUsd: String(saved.peerUsd ?? '').trim(),
    actualBill: String(saved.actualBill ?? '').trim(),
    billCurrency: saved.billCurrency === 'USD' ? 'USD' : 'CNY'
  };
}

function writePreferences(dataDir, next) {
  if (!dataDir) return next;
  mkdirSync(dataDir, { recursive: true });
  atomicWriteJson(join(dataDir, 'prefs.json'), {
    defaultPreset: next.defaultPreset,
    defaultSource: next.defaultSource,
    defaultPricingMode: next.defaultPricingMode,
    scheduleMode: next.scheduleMode,
    weeklyAnchors: next.weeklyAnchors,
    fiveHourAnchors: next.fiveHourAnchors,
    cachedQuotaPools: next.cachedQuotaPools,
    resetEvents: next.resetEvents,
    peerUsd: next.peerUsd,
    actualBill: next.actualBill,
    billCurrency: next.billCurrency
  });
  return next;
}

export function savePreferences(dataDir, patch = {}) {
  const cur = readPreferences(dataDir);
  const next = { ...cur };

  if (VALID_PRESETS.includes(patch.defaultPreset) && patch.defaultPreset !== 'week') {
    next.defaultPreset = patch.defaultPreset;
  }
  if (['desktop', 'both', 'cli'].includes(patch.defaultSource)) {
    next.defaultSource = patch.defaultSource;
  }
  if (['standard', 'promo'].includes(patch.defaultPricingMode)) {
    next.defaultPricingMode = patch.defaultPricingMode;
  }
  if (patch.scheduleMode === 'auto' || patch.scheduleMode === 'manual') {
    next.scheduleMode = patch.scheduleMode;
  }
  if (patch.weeklyAnchors && typeof patch.weeklyAnchors === 'object') {
    next.weeklyAnchors = sanitizeAnchorMap(patch.weeklyAnchors);
  }
  if (patch.fiveHourAnchors && typeof patch.fiveHourAnchors === 'object') {
    next.fiveHourAnchors = sanitizeAnchorMap(patch.fiveHourAnchors);
  }
  if (patch.cachedQuotaPools && typeof patch.cachedQuotaPools === 'object') {
    next.cachedQuotaPools = {
      weekly: sanitizeCachedPoolMap(patch.cachedQuotaPools.weekly ?? cur.cachedQuotaPools.weekly),
      '5h': sanitizeCachedPoolMap(patch.cachedQuotaPools['5h'] ?? cur.cachedQuotaPools['5h'])
    };
  }
  if (Array.isArray(patch.resetEvents)) {
    next.resetEvents = sanitizeResetEvents(patch.resetEvents);
  }
  if (patch.peerUsd !== undefined) {
    next.peerUsd = String(patch.peerUsd ?? '').trim();
  }
  if (patch.actualBill !== undefined) {
    next.actualBill = String(patch.actualBill ?? '').trim();
  }
  if (['CNY', 'USD'].includes(patch.billCurrency)) {
    next.billCurrency = patch.billCurrency;
  }
  if (patch.useCustomCycleStart === false) {
    next.scheduleMode = 'auto';
  } else if (patch.useCustomCycleStart === true && patch.customCycleStart) {
    try {
      const startMs = parseTimeBound(patch.customCycleStart, { isEnd: false });
      next.scheduleMode = 'manual';
      next.weeklyAnchors = { all: { resetTimeMs: startMs + SEVEN_DAYS_MS, updatedAtMs: Date.now() } };
    } catch {}
  }

  return writePreferences(dataDir, next);
}

export function calibrateRefreshSchedule(dataDir, {
  windowKind = 'weekly',
  scope = 'all',
  inputMode = 'nextReset',
  value = '',
  mode = 'manual',
  clear = false,
  nowMs = Date.now()
} = {}) {
  const cur = readPreferences(dataDir);
  const wk = windowKind === '5h' ? '5h' : 'weekly';
  const sc = VALID_SCOPES.includes(scope) ? scope : 'all';
  const periodMs = wk === 'weekly' ? SEVEN_DAYS_MS : FIVE_HOURS_MS;
  const field = wk === 'weekly' ? 'weeklyAnchors' : 'fiveHourAnchors';
  const anchors = { ...(cur[field] || {}) };

  if (clear) {
    if (sc === 'all') {
      for (const k of Object.keys(anchors)) delete anchors[k];
    } else {
      delete anchors[sc];
    }
    const nextScheduleMode = wk === 'weekly' && Object.keys(anchors).length === 0 ? 'auto' : cur.scheduleMode;
    return savePreferences(dataDir, { scheduleMode: nextScheduleMode, [field]: anchors });
  }

  let resetTimeMs;
  if (inputMode === 'countdown') {
    const durMs = parseCountdownDurationMs(value);
    if (durMs > periodMs + 60_000) {
      throw new Error(`${wk === 'weekly' ? '周' : '5 小时'}刷新倒计时不应超过 ${wk === 'weekly' ? '7 天' : '5 小时'}`);
    }
    resetTimeMs = nowMs + durMs;
  } else if (inputMode === 'cycleStart') {
    const startMs = parseTimeBound(value, { nowMs, isEnd: false });
    resetTimeMs = startMs + periodMs;
  } else {
    resetTimeMs = parseTimeBound(value, { nowMs, isEnd: false });
  }

  if (sc === 'all') {
    for (const k of Object.keys(anchors)) delete anchors[k];
    anchors.all = { resetTimeMs, updatedAtMs: nowMs };
  } else {
    delete anchors.all;
    anchors[sc] = { resetTimeMs, updatedAtMs: nowMs };
  }

  const nextMode = wk === 'weekly' ? (mode === 'auto' ? 'auto' : 'manual') : cur.scheduleMode;
  return savePreferences(dataDir, { scheduleMode: nextMode, [field]: anchors });
}

export function recordOfficialReset(dataDir, {
  at = '',
  atMs: rawAtMs = null,
  scope = 'all',
  windowKind = 'weekly',
  scheduleEffect = 'keep',
  newNextReset = '',
  newResetCountdown = '',
  note = '',
  nowMs = Date.now()
} = {}) {
  const cur = readPreferences(dataDir);
  const atMs = Number.isFinite(Number(rawAtMs)) && Number(rawAtMs) > 0
    ? Number(rawAtMs)
    : (String(at || '').trim() ? parseTimeBound(at, { nowMs, isEnd: false }) : nowMs);

  const sc = VALID_SCOPES.includes(scope) ? scope : 'all';
  const wk = VALID_WINDOW_KINDS.includes(windowKind) ? windowKind : 'weekly';
  const eff = VALID_SCHEDULE_EFFECTS.includes(scheduleEffect) ? scheduleEffect : 'keep';

  let newResetTimeMs = null;
  if (eff === 'customNext') {
    if (String(newResetCountdown || '').trim()) {
      newResetTimeMs = nowMs + parseCountdownDurationMs(newResetCountdown);
    } else if (String(newNextReset || '').trim()) {
      newResetTimeMs = parseTimeBound(newNextReset, { nowMs, isEnd: false });
    } else {
      throw new Error('选择「指定新刷新时间」时，请填写新的下次刷新时间或倒计时');
    }
    if (newResetTimeMs <= atMs) {
      throw new Error('新的下次刷新时间必须晚于官方重置时间');
    }
  }

  const event = {
    id: `rst-${Math.trunc(atMs)}-${Math.random().toString(36).slice(2, 6)}`,
    atMs,
    scope: sc,
    windowKind: wk,
    scheduleEffect: eff,
    newResetTimeMs,
    note: String(note || '').trim() || '官方手动重置',
    source: 'manual'
  };

  const prefs = savePreferences(dataDir, { resetEvents: [...cur.resetEvents, event] });
  return { event, prefs };
}

export function deleteOfficialReset(dataDir, resetId) {
  const cur = readPreferences(dataDir);
  const id = String(resetId || '').trim();
  const nextEvents = cur.resetEvents.filter(e => e.id !== id);
  const prefs = savePreferences(dataDir, { resetEvents: nextEvents });
  return { deleted: nextEvents.length !== cur.resetEvents.length, prefs };
}

/**
 * Inspect BOTH Desktop Powertools `quota-samples.json` AND CLI statusline snapshots,
 * with automatic detection of early resetTime shifts and mid-cycle fraction jumps (>= 25%).
 */
export function inspectQuotaSources(desktopDir, nowMs = Date.now(), cachedByKind = { weekly: {}, '5h': {} }, options = {}) {
  const snapshot = collectSharedQuotaSnapshot({ ...options, desktopDir, nowMs });
  const raw = snapshot.history;
  const live = { weekly: {}, '5h': {} };

  if (Array.isArray(raw)) {
    const grouped = { weekly: new Map(), '5h': new Map() };
    for (const s of raw) {
      if (!s || typeof s.id !== 'string' || !Number.isFinite(s.resetTimeMs) || s.resetTimeMs <= 0) continue;
      const cleanId = stripEmailPrefix(s.id);
      const wk = windowKindOfBucketId(cleanId);
      const pool = poolOfBucketId(cleanId);
      if (!pool || !wk) continue;
      const list = grouped[wk].get(pool) || [];
      list.push(s);
      grouped[wk].set(pool, list);
    }

    for (const wk of ['weekly', '5h']) {
      const periodMs = wk === 'weekly' ? SEVEN_DAYS_MS : FIVE_HOURS_MS;
      for (const [pool, list] of grouped[wk].entries()) {
        const activeList = list.filter(s => s.active !== false && s.resetTimeMs > nowMs &&
          Number.isFinite(s.lastAt) && s.lastAt <= nowMs + 120_000 && s.lastAt >= nowMs - 7200_000);
        if (activeList.length === 0) continue;
        activeList.sort((a, b) => (Number(b.lastAt) || 0) - (Number(a.lastAt) || 0) || b.resetTimeMs - a.resetTimeMs);
        const latest = activeList[0];
        const resetTimeMs = latest.resetTimeMs;
        const lastAt = Number(latest.lastAt) || 0;
        const nominalStart = resetTimeMs - periodMs;
        let detectedResetAtMs = null;

        const earlier = list
          .filter(prev =>
            prev !== latest &&
            prev.resetTimeMs > nominalStart + CYCLE_START_OVERLAP_MS &&
            prev.resetTimeMs < resetTimeMs - RESET_TIME_JITTER_MS &&
            Number.isFinite(prev.lastAt) &&
            prev.lastAt > nominalStart &&
            prev.lastAt < prev.resetTimeMs &&
            prev.lastAt <= nowMs
          )
          .sort((a, b) => b.resetTimeMs - a.resetTimeMs)[0];
        if (earlier) detectedResetAtMs = earlier.lastAt;

        const cps = Array.isArray(latest.checkpoints) ? latest.checkpoints : [];
        for (let i = 1; i < cps.length; i++) {
          const prevCp = cps[i - 1], curCp = cps[i];
          if (
            Number.isFinite(prevCp?.fraction) &&
            Number.isFinite(curCp?.fraction) &&
            Number.isFinite(curCp?.atMs) &&
            curCp.atMs > nominalStart &&
            curCp.atMs <= nowMs &&
            (curCp.fraction - prevCp.fraction) >= FRACTION_JUMP_RESET_THRESHOLD
          ) {
            if (!detectedResetAtMs || curCp.atMs > detectedResetAtMs) detectedResetAtMs = curCp.atMs;
          }
        }

        const prevCached = cachedByKind?.[wk]?.[pool];
        if (
          prevCached &&
          Number.isFinite(prevCached.resetTimeMs) &&
          prevCached.resetTimeMs > nominalStart + CYCLE_START_OVERLAP_MS &&
          prevCached.resetTimeMs < resetTimeMs - RESET_TIME_JITTER_MS &&
          Number.isFinite(prevCached.lastAt) &&
          prevCached.lastAt > nominalStart &&
          prevCached.lastAt < prevCached.resetTimeMs &&
          prevCached.lastAt <= nowMs
        ) {
          if (!detectedResetAtMs || prevCached.lastAt > detectedResetAtMs) detectedResetAtMs = prevCached.lastAt;
        }
        if (
          prevCached &&
          prevCached.resetTimeMs === resetTimeMs &&
          Number.isFinite(prevCached.detectedResetAtMs) &&
          prevCached.detectedResetAtMs > nominalStart &&
          (!detectedResetAtMs || prevCached.detectedResetAtMs > detectedResetAtMs)
        ) {
          detectedResetAtMs = prevCached.detectedResetAtMs;
        }

        const lastCp = cps.length > 0 ? cps[cps.length - 1] : null;
        const fraction = typeof lastCp?.fraction === 'number' && Number.isFinite(lastCp.fraction) ? lastCp.fraction : null;
        live[wk][pool] = { pool, resetTimeMs, lastAt, fraction, detectedResetAtMs };
      }
    }
  }

  // Historical checkpoints detect mid-cycle resets. Current values come from
  // the same scoped source reader as Workbench uploads.
  for (const b of snapshot.buckets) {
    if (!b?.pool || !b?.window || !Number.isFinite(b.resetTimeMs) || b.resetTimeMs <= 0) continue;
    const wk = b.window === 'weekly' ? 'weekly' : '5h';
    const existing = live[wk][b.pool];
    const sampledAt = Number(b.sampledAtMs) || 0;
    if (!existing || sampledAt >= (existing.lastAt || 0)) {
      const periodMs = wk === 'weekly' ? SEVEN_DAYS_MS : FIVE_HOURS_MS;
      const nominalStart = b.resetTimeMs - periodMs;
      let detectedResetAtMs = existing?.detectedResetAtMs ?? null;
      const prevCached = cachedByKind?.[wk]?.[b.pool];
      if (
        prevCached &&
        Number.isFinite(prevCached.resetTimeMs) &&
        prevCached.resetTimeMs > nominalStart + CYCLE_START_OVERLAP_MS &&
        prevCached.resetTimeMs < b.resetTimeMs - RESET_TIME_JITTER_MS &&
        Number.isFinite(prevCached.lastAt) &&
        prevCached.lastAt > nominalStart &&
        prevCached.lastAt < prevCached.resetTimeMs &&
        prevCached.lastAt <= nowMs
      ) {
        if (!detectedResetAtMs || prevCached.lastAt > detectedResetAtMs) detectedResetAtMs = prevCached.lastAt;
      }
      if (
        prevCached &&
        prevCached.resetTimeMs === b.resetTimeMs &&
        typeof prevCached.fraction === 'number' &&
        typeof b.remainingFraction === 'number' &&
        (b.remainingFraction - prevCached.fraction) >= FRACTION_JUMP_RESET_THRESHOLD &&
        sampledAt > nominalStart &&
        sampledAt <= nowMs
      ) {
        if (!detectedResetAtMs || sampledAt > detectedResetAtMs) detectedResetAtMs = sampledAt;
      }
      live[wk][b.pool] = {
        pool: b.pool,
        resetTimeMs: b.resetTimeMs,
        lastAt: sampledAt,
        fraction: b.remainingFraction,
        detectedResetAtMs
      };
    }
  }

  return live;
}

function rollForwardPeriod(anchorResetMs, periodMs, nowMs) {
  if (anchorResetMs > nowMs) {
    return { startMs: anchorResetMs - periodMs, resetTimeMs: anchorResetMs, rolledCount: 0 };
  }
  const steps = Math.floor((nowMs - anchorResetMs) / periodMs) + 1;
  const resetTimeMs = anchorResetMs + steps * periodMs;
  return { startMs: resetTimeMs - periodMs, resetTimeMs, rolledCount: steps };
}

export function resolveRefreshCycle(windowKind, desktopDir, dataDir, nowMs, prefsInput = null, {
  adHocResetMs = null,
  persistCache = true,
  home = homedir(),
  source = 'both',
  env = process.env,
  tempDir = tmpdir()
} = {}) {
  const wk = windowKind === '5h' ? '5h' : 'weekly';
  const periodMs = wk === 'weekly' ? SEVEN_DAYS_MS : FIVE_HOURS_MS;
  const prefs = prefsInput || readPreferences(dataDir);
  const liveAll = inspectQuotaSources(desktopDir, nowMs, prefs.cachedQuotaPools, { home, env, tempDir, source });
  const livePools = liveAll[wk] || {};
  const cachedPools = prefs.cachedQuotaPools?.[wk] || {};

  const mergedCached = { ...cachedPools };
  let cacheDirty = false;
  for (const [pool, info] of Object.entries(livePools)) {
    const prev = mergedCached[pool];
    if (
      !prev ||
      info.lastAt > (prev.lastAt || 0) ||
      info.resetTimeMs !== prev.resetTimeMs ||
      info.detectedResetAtMs !== prev.detectedResetAtMs
    ) {
      mergedCached[pool] = info;
      cacheDirty = true;
    }
  }
  if (cacheDirty && persistCache && dataDir) {
    try {
      const nextCache = {
        weekly: wk === 'weekly' ? mergedCached : (prefs.cachedQuotaPools?.weekly || {}),
        '5h': wk === '5h' ? mergedCached : (prefs.cachedQuotaPools?.['5h'] || {})
      };
      savePreferences(dataDir, { cachedQuotaPools: nextCache });
    } catch {}
  }

  const manualAnchors = wk === 'weekly' ? (prefs.weeklyAnchors || {}) : (prefs.fiveHourAnchors || {});
  const useUnifiedManual = (wk === 'weekly' && prefs.scheduleMode === 'manual' && Boolean(manualAnchors.all))
    || (wk === '5h' && Boolean(manualAnchors.all));

  const rawPoolEntries = new Map();
  if (useUnifiedManual) {
    if (!(wk === '5h' && nowMs >= manualAnchors.all.resetTimeMs + FIVE_HOURS_MS)) {
      rawPoolEntries.set('all', {
        pool: 'all',
        anchorResetMs: manualAnchors.all.resetTimeMs,
        lastAt: manualAnchors.all.updatedAtMs || 0,
        fraction: null,
        detectedResetAtMs: null,
        origin: 'manual'
      });
    }
  } else {
    const poolNames = new Set([
      ...Object.keys(mergedCached),
      ...Object.keys(manualAnchors).filter(k => k !== 'all')
    ]);
    for (const pool of poolNames) {
      const manual = manualAnchors[pool];
      const live = livePools[pool];
      const cached = mergedCached[pool];
      const useManualForPool = Boolean(manual && (
        (wk === 'weekly' && prefs.scheduleMode === 'manual') ||
        !cached ||
        (manual.updatedAtMs || 0) >= (cached.lastAt || 0)
      ));
      if (useManualForPool) {
        if (wk === '5h' && nowMs >= manual.resetTimeMs + FIVE_HOURS_MS) continue;
        rawPoolEntries.set(pool, {
          pool,
          anchorResetMs: manual.resetTimeMs,
          lastAt: manual.updatedAtMs || 0,
          fraction: cached?.fraction ?? null,
          detectedResetAtMs: null,
          origin: 'manual'
        });
      } else if (cached && Number.isFinite(cached.resetTimeMs) && cached.resetTimeMs > 0) {
        if (wk === '5h' && nowMs >= cached.resetTimeMs + FIVE_HOURS_MS) continue;
        const isLiveRecent = Boolean(live && live.resetTimeMs > nowMs && (nowMs - live.lastAt) < 12 * 3600_000);
        rawPoolEntries.set(pool, {
          pool,
          anchorResetMs: cached.resetTimeMs,
          lastAt: cached.lastAt || 0,
          fraction: cached.fraction ?? null,
          detectedResetAtMs: cached.detectedResetAtMs ?? null,
          origin: isLiveRecent ? 'live' : 'cached'
        });
      }
    }
  }

  const allResetEvents = [...(prefs.resetEvents || [])];
  if (Number.isFinite(adHocResetMs) && adHocResetMs > 0 && adHocResetMs <= nowMs) {
    allResetEvents.push({
      id: 'ad-hoc',
      atMs: adHocResetMs,
      scope: 'all',
      windowKind: wk,
      scheduleEffect: 'keep',
      newResetTimeMs: null,
      note: '命令行指定重置时间',
      source: 'manual'
    });
  }
  allResetEvents.sort((a, b) => a.atMs - b.atMs);

  if (rawPoolEntries.size === 0) {
    const applicable = allResetEvents.filter(e =>
      e.atMs <= nowMs && (e.windowKind === 'both' || e.windowKind === wk)
    );
    const latestReset = applicable[applicable.length - 1] || null;
    if (latestReset) {
      let startMs = latestReset.atMs;
      let resetTimeMs = latestReset.scheduleEffect === 'customNext' && latestReset.newResetTimeMs > latestReset.atMs
        ? latestReset.newResetTimeMs
        : latestReset.atMs + periodMs;
      let rolledCount = 0;
      if (resetTimeMs <= nowMs) {
        const rolled = rollForwardPeriod(resetTimeMs, periodMs, nowMs);
        startMs = rolled.startMs;
        resetTimeMs = rolled.resetTimeMs;
        rolledCount = rolled.rolledCount;
      }
      const prevStart = startMs - periodMs;
      const prevEnd = startMs - 1;
      return {
        windowKind: wk,
        unified: true,
        hasAnchor: true,
        startMs,
        resetTimeMs,
        poolStarts: null,
        hasArgonPool: false,
        pools: [{
          pool: 'all',
          label: '全部模型池',
          scheduledStartMs: startMs,
          startMs,
          resetTimeMs,
          rolledCount,
          origin: 'official-reset',
          fraction: null,
          resetApplied: rolledCount === 0 ? latestReset : null,
          prevStartMs: prevStart,
          prevEndMs: prevEnd,
          prevReason: rolledCount === 0 ? '官方手动重置前' : '上一常规刷新周期'
        }],
        prevWindow: { startMs: prevStart, endMs: prevEnd, poolRanges: null, reason: rolledCount === 0 ? '官方手动重置前' : '上一常规刷新周期' },
        activeResets: rolledCount === 0 ? [latestReset] : [],
        sourceType: 'official-reset',
        sourceDesc: `按官方手动重置起算 (${fmtLocalTime(startMs)} 起，下次刷新 ${fmtShortTime(resetTimeMs)})`
      };
    }

    const fallbackStart = nowMs - periodMs;
    return {
      windowKind: wk,
      unified: true,
      hasAnchor: false,
      startMs: fallbackStart,
      resetTimeMs: null,
      poolStarts: null,
      hasArgonPool: false,
      pools: [],
      prevWindow: {
        startMs: fallbackStart - periodMs,
        endMs: fallbackStart - 1,
        poolRanges: null,
        reason: wk === 'weekly' ? '更早 7 天' : '更早 5 小时'
      },
      activeResets: [],
      sourceType: 'rolling',
      sourceDesc: wk === 'weekly'
        ? '暂未读取到周刷新时间，临时显示最近 7 天（可点击「校准刷新时间」录入）'
        : '暂未读取到 5h 刷新时间，临时显示最近 5 小时（可点击「校准刷新时间」录入）'
    };
  }

  const pools = [];
  const poolStarts = new Map();
  const prevPoolRanges = new Map();
  const activeResetsMap = new Map();
  let minStart = Infinity, minReset = Infinity, prevMinStart = Infinity, prevMaxEnd = 0;
  let anyOfficialReset = false;
  let anyRolled = false;

  for (const [pool, rawEntry] of rawPoolEntries.entries()) {
    const rolled = rollForwardPeriod(rawEntry.anchorResetMs, periodMs, nowMs);
    let scheduledStartMs = rolled.startMs;
    let effStartMs = rolled.startMs;
    let effResetMs = rolled.resetTimeMs;
    let rolledCount = rolled.rolledCount;
    let resetApplied = null;
    let prevStartMs = scheduledStartMs - periodMs;
    let prevEndMs = scheduledStartMs - 1;
    let prevReason = '上一常规刷新周期';

    if (
      rolledCount === 0 &&
      Number.isFinite(rawEntry.detectedResetAtMs) &&
      rawEntry.detectedResetAtMs > effStartMs &&
      rawEntry.detectedResetAtMs <= nowMs
    ) {
      prevStartMs = effStartMs;
      prevEndMs = rawEntry.detectedResetAtMs - 1;
      prevReason = '官方提前重置前';
      effStartMs = rawEntry.detectedResetAtMs;
      resetApplied = {
        id: `auto-${pool}-${Math.trunc(rawEntry.detectedResetAtMs)}`,
        atMs: rawEntry.detectedResetAtMs,
        scope: pool,
        windowKind: wk,
        scheduleEffect: 'keep',
        newResetTimeMs: null,
        note: '自动检测到官方提前重置/额度回满',
        source: 'auto'
      };
    }

    const applicable = allResetEvents.filter(e =>
      e.atMs <= nowMs &&
      (e.windowKind === 'both' || e.windowKind === wk) &&
      (e.scope === 'all' || pool === 'all' || e.scope === pool)
    );

    for (const ev of applicable) {
      if (ev.scheduleEffect === 'customNext' && Number.isFinite(ev.newResetTimeMs) && ev.newResetTimeMs > ev.atMs) {
        if (ev.atMs > effStartMs || ev.atMs >= rawEntry.lastAt) {
          if (nowMs < ev.newResetTimeMs) {
            if (ev.atMs > effStartMs) {
              prevStartMs = effStartMs;
              prevEndMs = ev.atMs - 1;
              prevReason = `官方重置前 (${ev.note || '官方手动重置'})`;
            }
            effStartMs = ev.atMs;
            effResetMs = ev.newResetTimeMs;
            rolledCount = 0;
            resetApplied = ev;
          } else {
            const r2 = rollForwardPeriod(ev.newResetTimeMs, periodMs, nowMs);
            scheduledStartMs = r2.startMs;
            effStartMs = r2.startMs;
            effResetMs = r2.resetTimeMs;
            rolledCount = r2.rolledCount;
            prevStartMs = effStartMs - periodMs;
            prevEndMs = effStartMs - 1;
            prevReason = '上一常规刷新周期';
            resetApplied = null;
          }
        }
      } else if (ev.scheduleEffect === 'shift7d') {
        if (ev.atMs > effStartMs || ev.atMs >= rawEntry.lastAt) {
          const k = Math.floor((nowMs - ev.atMs) / periodMs);
          if (k === 0) {
            if (ev.atMs > effStartMs) {
              prevStartMs = effStartMs;
              prevEndMs = ev.atMs - 1;
              prevReason = `官方重置前 (${ev.note || '官方手动重置'})`;
            }
            effStartMs = ev.atMs;
            effResetMs = ev.atMs + periodMs;
            rolledCount = 0;
            resetApplied = ev;
          } else {
            const nextStart = ev.atMs + k * periodMs;
            scheduledStartMs = nextStart;
            effStartMs = nextStart;
            effResetMs = nextStart + periodMs;
            rolledCount = k;
            prevStartMs = nextStart - periodMs;
            prevEndMs = nextStart - 1;
            prevReason = '上一常规刷新周期';
            resetApplied = null;
          }
        }
      } else if (ev.atMs > effStartMs && ev.atMs <= nowMs) {
        prevStartMs = effStartMs;
        prevEndMs = ev.atMs - 1;
        prevReason = `官方重置前 (${ev.note || '官方手动重置'})`;
        effStartMs = ev.atMs;
        resetApplied = ev;
      }
    }

    if (resetApplied) {
      anyOfficialReset = true;
      activeResetsMap.set(resetApplied.id, resetApplied);
    }
    if (rolledCount > 0) anyRolled = true;

    pools.push({
      pool,
      label: poolDisplayName(pool),
      scheduledStartMs,
      startMs: effStartMs,
      resetTimeMs: effResetMs,
      rolledCount,
      origin: rawEntry.origin,
      lastAt: rawEntry.lastAt,
      fraction: rolledCount === 0 && !resetApplied ? rawEntry.fraction : null,
      resetApplied,
      prevStartMs,
      prevEndMs,
      prevReason
    });

    if (pool !== 'all') {
      poolStarts.set(pool, wk === 'weekly'
        ? { s5h: null, sWeek: effStartMs }
        : { s5h: effStartMs, sWeek: null });
      prevPoolRanges.set(pool, { startMs: prevStartMs, endMs: prevEndMs });
    }
    if (effStartMs < minStart) minStart = effStartMs;
    if (effResetMs < minReset) minReset = effResetMs;
    if (prevStartMs < prevMinStart) prevMinStart = prevStartMs;
    if (prevEndMs > prevMaxEnd) prevMaxEnd = prevEndMs;
  }

  const order = { gemini: 1, claude: 2, argon: 3, all: 0 };
  pools.sort((a, b) => (order[a.pool] ?? 9) - (order[b.pool] ?? 9));

  const unified = pools.length === 1 && pools[0].pool === 'all';
  const descParts = pools.map(p => {
    const tag = p.resetApplied ? ' [官方重置]' : (p.rolledCount > 0 ? ' [自动续推]' : '');
    return `${p.label}: ${fmtShortTime(p.startMs)} 起 / ${fmtShortTime(p.resetTimeMs)} 刷新 (${fmtCountdown(p.resetTimeMs, nowMs)})${tag}`;
  });

  const sourceType = anyOfficialReset
    ? 'official-reset'
    : (useUnifiedManual || pools.every(p => p.origin === 'manual'))
      ? 'manual'
      : anyRolled
        ? 'auto-rolled'
        : pools.some(p => p.origin === 'live')
          ? 'live'
          : 'cached';

  const sourcePrefix = sourceType === 'official-reset'
    ? '已应用官方手动重置'
    : sourceType === 'manual'
      ? '已校准刷新时间'
      : sourceType === 'auto-rolled'
        ? '按已记录刷新时间自动续推'
        : sourceType === 'live'
          ? '实时同步刷新时间'
          : '已缓存刷新时间';

  return {
    windowKind: wk,
    unified,
    hasAnchor: true,
    startMs: minStart,
    resetTimeMs: Number.isFinite(minReset) ? minReset : null,
    poolStarts: unified ? null : poolStarts,
    hasArgonPool: poolStarts.has('argon'),
    pools,
    prevWindow: {
      startMs: prevMinStart,
      endMs: prevMaxEnd,
      poolRanges: unified ? null : prevPoolRanges,
      reason: [...new Set(pools.map(p => p.prevReason))].join(' / ')
    },
    activeResets: [...activeResetsMap.values()],
    sourceType,
    sourceDesc: `${sourcePrefix} (${descParts.join(' | ')})`
  };
}

export function buildCycleSegments(weeklyCycle, events, rates, { pricingMode = 'standard', cnyRate = 6.7, nowMs = Date.now() } = {}) {
  const segments = [];
  if (!weeklyCycle) return segments;

  const summarizeSeg = (startMs, endMs, poolRanges = null) => {
    const sum = summarizeWindow(events, startMs, endMs, rates, {
      pricingMode,
      timeField: poolRanges || weeklyCycle.poolStarts ? 'billedAt' : 'timestampMs',
      poolRanges,
      hasArgonPool: weeklyCycle.hasArgonPool,
      maxSessions: 0
    });
    return {
      requests: sum.requests,
      totalTokens: sum.totalTokens,
      costUsd: sum.costUsd,
      costCny: sum.costUsd * cnyRate
    };
  };

  const curPoolRanges = weeklyCycle.poolStarts
    ? new Map([...weeklyCycle.poolStarts.entries()].map(([pk, v]) => [pk, { startMs: v.sWeek, endMs: nowMs }]))
    : null;
  segments.push({
    id: 'current',
    preset: 'cycle',
    label: weeklyCycle.activeResets.length > 0 ? '当前周期（官方重置后）' : '本轮周刷新周期',
    tag: weeklyCycle.activeResets.length > 0 ? '官方重置生效' : '进行中',
    startMs: weeklyCycle.startMs,
    endMs: nowMs,
    nextResetMs: weeklyCycle.resetTimeMs,
    ...summarizeSeg(weeklyCycle.startMs, nowMs, curPoolRanges)
  });

  if (weeklyCycle.prevWindow && weeklyCycle.prevWindow.endMs >= weeklyCycle.prevWindow.startMs) {
    const pv = weeklyCycle.prevWindow;
    segments.push({
      id: 'prev',
      preset: 'prev_cycle',
      label: weeklyCycle.activeResets.length > 0 ? '重置前本轮已用（上一分段）' : '上一周刷新周期',
      tag: pv.reason || '已结束',
      startMs: pv.startMs,
      endMs: pv.endMs,
      nextResetMs: null,
      ...summarizeSeg(pv.startMs, pv.endMs, pv.poolRanges)
    });
  }

  if (weeklyCycle.activeResets.length > 0 && weeklyCycle.pools.length > 0) {
    const fullStart = Math.min(...weeklyCycle.pools.map(p => p.scheduledStartMs));
    if (fullStart < weeklyCycle.startMs - 60_000) {
      const fullPoolRanges = !weeklyCycle.unified
        ? new Map(weeklyCycle.pools.map(p => [p.pool, { startMs: p.scheduledStartMs, endMs: nowMs }]))
        : null;
      segments.push({
        id: 'combined_week',
        preset: 'custom',
        label: '合并完整原周周期（含重置前+后）',
        tag: '适合按整周订阅费分摊',
        startMs: fullStart,
        endMs: nowMs,
        nextResetMs: weeklyCycle.resetTimeMs,
        ...summarizeSeg(fullStart, nowMs, fullPoolRanges)
      });
    }
  }

  const baseScheduledStart = weeklyCycle.pools.length > 0
    ? Math.min(...weeklyCycle.pools.map(p => p.scheduledStartMs))
    : weeklyCycle.startMs;
  const earlierStart = baseScheduledStart - SEVEN_DAYS_MS;
  const earlierEnd = baseScheduledStart - 1;
  if (weeklyCycle.activeResets.length > 0 || !weeklyCycle.prevWindow || Math.abs(weeklyCycle.prevWindow.startMs - earlierStart) > 3600_000) {
    const earlierStats = summarizeSeg(earlierStart, earlierEnd, null);
    if (earlierStats.requests > 0) {
      segments.push({
        id: 'earlier_1',
        preset: 'custom',
        label: '更早一周刷新周期',
        tag: '常规刷新归档',
        startMs: earlierStart,
        endMs: earlierEnd,
        nextResetMs: null,
        ...earlierStats
      });
    }
  }

  return segments;
}
