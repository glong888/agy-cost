/**
 * Read-only quota state aggregator reading Antigravity CLI statusline snapshots
 * and Desktop `agy-powertools` quota-samples/settings without leaking email PII.
 */
import { existsSync, readFileSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';

export const FIVE_HOURS_MS = 5 * 3600_000;
export const SEVEN_DAYS_MS = 7 * 86400_000;
const UNTOUCHED_FRACTION_EPS = 0.9995;

function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function stripEmailPrefix(bucketId = '') {
  const s = String(bucketId || '').trim();
  const idx = s.indexOf('::');
  return idx >= 0 ? s.slice(idx + 2) : s;
}

export function poolOfBucketId(id = '') {
  const clean = stripEmailPrefix(id);
  if (/argon/i.test(clean)) return 'argon';
  if (/claude|gpt|\b3p\b|anthropic|openai/i.test(clean)) return 'claude';
  if (/gemini/i.test(clean)) return 'gemini';
  return '';
}

export function windowKindOfBucketId(id = '', explicitWindow = '') {
  if (explicitWindow === 'weekly' || explicitWindow === '5h') return explicitWindow;
  const clean = stripEmailPrefix(id);
  if (/weekly|7d|week/i.test(clean)) return 'weekly';
  return '5h';
}

export function resolveCycleStartFromBucket(bucket, nowMs = Date.now()) {
  if (!bucket) return null;
  const winMs = bucket.window === 'weekly' ? SEVEN_DAYS_MS : FIVE_HOURS_MS;
  const sampledAtMs = Number.isFinite(bucket.sampledAtMs) ? bucket.sampledAtMs : nowMs;
  const resetTimeMs = Number.isFinite(bucket.resetTimeMs) ? bucket.resetTimeMs : null;
  const fraction = typeof bucket.remainingFraction === 'number' && Number.isFinite(bucket.remainingFraction)
    ? Math.max(0, Math.min(1, bucket.remainingFraction))
    : null;

  if (fraction != null && fraction >= UNTOUCHED_FRACTION_EPS) {
    return Math.round(sampledAtMs);
  }
  if (resetTimeMs != null) {
    if (resetTimeMs <= nowMs) {
      return resetTimeMs >= nowMs - winMs ? Math.round(resetTimeMs) : Math.round(nowMs - winMs);
    }
    const cand = resetTimeMs - winMs;
    if (cand <= nowMs + 60_000) {
      return Math.round(Math.max(nowMs - winMs, Math.min(nowMs, cand)));
    }
  }
  return Math.round(nowMs - winMs);
}

/**
 * Collect Powertools desktop quota samples + settings from `~/.gemini/antigravity/plugin_data/agy-powertools`.
 */
export function readPowertoolsQuotaSnapshot(desktopDir, nowMs = Date.now()) {
  const ptDir = join(desktopDir, 'plugin_data', 'agy-powertools');
  const installed = existsSync(ptDir);
  const settings = readJsonSafe(join(ptDir, 'settings.json'));
  const samples = readJsonSafe(join(ptDir, 'quota-samples.json'));
  const buckets = [];

  if (Array.isArray(samples)) {
    const latestByKey = new Map();
    for (const s of samples) {
      if (!s || s.active === false || typeof s.id !== 'string' || !Number.isFinite(s.resetTimeMs)) continue;
      if (s.resetTimeMs <= nowMs) continue;
      const bucketId = stripEmailPrefix(s.id);
      const pool = poolOfBucketId(bucketId);
      if (!pool) continue;
      const windowKind = windowKindOfBucketId(bucketId);
      const lastCp = Array.isArray(s.checkpoints) && s.checkpoints.length > 0
        ? s.checkpoints[s.checkpoints.length - 1]
        : null;
      const remainingFraction = typeof lastCp?.fraction === 'number' && Number.isFinite(lastCp.fraction)
        ? Math.max(0, Math.min(1, lastCp.fraction))
        : null;
      const sampledAtMs = Number(lastCp?.atMs || s.lastAt) || 0;
      const key = `${pool}:${windowKind}`;
      const prev = latestByKey.get(key);
      if (!prev || sampledAtMs > prev.sampledAtMs) {
        latestByKey.set(key, {
          pool,
          window: windowKind,
          bucketId,
          remainingFraction,
          resetTimeMs: s.resetTimeMs,
          sampledAtMs,
          source: 'powertools-quota-samples'
        });
      }
    }
    buckets.push(...latestByKey.values());
  }

  return { ptDir, installed, settings, buckets };
}

/**
 * Read optional live CLI statusline quota snapshot written by `~/.config/agy/statusline.py`.
 */
export function readCliQuotaState({ env = process.env, tempDir = tmpdir(), nowMs = Date.now(), maxAgeMs = 3600_000 } = {}) {
  const statePath = (typeof env.AGY_COST_QUOTA_STATE === 'string' && env.AGY_COST_QUOTA_STATE.trim())
    ? env.AGY_COST_QUOTA_STATE.trim()
    : join(tempDir, 'agy-cost-quota-state.json');
  const parsed = readJsonSafe(statePath);
  if (!parsed || !Array.isArray(parsed.buckets)) return [];
  const fileSampledMs = Number(parsed.sampledAtMs) || 0;
  if (fileSampledMs > 0 && nowMs - fileSampledMs > maxAgeMs) return [];

  const out = [];
  for (const b of parsed.buckets) {
    if (!b || typeof b !== 'object') continue;
    const pool = b.pool || poolOfBucketId(b.bucketId || '');
    const windowKind = windowKindOfBucketId(b.bucketId || '', b.window);
    if (!pool) continue;
    const sampledAtMs = Number(b.sampledAtMs) || fileSampledMs || nowMs;
    const remainingFraction = typeof b.remainingFraction === 'number' && Number.isFinite(b.remainingFraction)
      ? Math.max(0, Math.min(1, b.remainingFraction))
      : null;
    const resetTimeMs = Number.isFinite(Number(b.resetTimeMs)) ? Number(b.resetTimeMs) : null;
    out.push({
      pool,
      window: windowKind,
      bucketId: String(b.bucketId || `${pool}-${windowKind}`),
      remainingFraction,
      resetTimeMs,
      sampledAtMs,
      source: 'agy-cli-statusline'
    });
  }
  return out;
}

/**
 * Merge local CLI & Desktop quota buckets, picking the freshest observation per `(pool, window)`.
 */
export function collectSharedQuotaSnapshot({ desktopDir, home = homedir(), env = process.env, tempDir = tmpdir(), nowMs = Date.now() } = {}) {
  const resolvedDesktop = desktopDir || join(home, '.gemini', 'antigravity');
  const pt = readPowertoolsQuotaSnapshot(resolvedDesktop, nowMs);
  const cliBuckets = readCliQuotaState({ env, tempDir, nowMs });

  const merged = new Map();
  for (const b of [...pt.buckets, ...cliBuckets]) {
    const key = `${b.pool}:${b.window}`;
    const prev = merged.get(key);
    const bScore = (b.sampledAtMs || 0) + (b.remainingFraction != null ? 1 : 0);
    const pScore = prev ? ((prev.sampledAtMs || 0) + (prev.remainingFraction != null ? 1 : 0)) : -1;
    if (!prev || bScore > pScore) merged.set(key, b);
  }

  const buckets = [...merged.values()]
    .map(b => {
      const cycleStartMs = resolveCycleStartFromBucket(b, nowMs);
      const rem = b.remainingFraction;
      return {
        pool: b.pool,
        window: b.window,
        bucketId: b.bucketId,
        remainingFraction: rem,
        remainingPercent: rem == null ? null : Number((rem * 100).toFixed(2)),
        usedPercent: rem == null ? null : Number(((1 - rem) * 100).toFixed(2)),
        cycleStartMs,
        resetTimeMs: b.resetTimeMs,
        sampledAtMs: b.sampledAtMs || null,
        source: b.source
      };
    })
    .sort((a, b) => a.pool.localeCompare(b.pool) || a.window.localeCompare(b.window));

  const poolStarts = new Map();
  let newestSampleMs = 0;
  let primarySource = null;
  for (const b of buckets) {
    if (b.sampledAtMs && b.sampledAtMs > newestSampleMs) {
      newestSampleMs = b.sampledAtMs;
      primarySource = b.source;
    }
    const existing = poolStarts.get(b.pool) || { s5h: null, sWeek: null };
    if (b.window === '5h' && Number.isFinite(b.cycleStartMs)) existing.s5h = b.cycleStartMs;
    if (b.window === 'weekly' && Number.isFinite(b.cycleStartMs)) existing.sWeek = b.cycleStartMs;
    poolStarts.set(b.pool, existing);
  }

  return {
    ptDir: pt.ptDir,
    ptInstalled: pt.installed,
    ptSettings: pt.settings,
    buckets,
    poolStarts,
    sampledAtMs: newestSampleMs || null,
    source: primarySource
  };
}
