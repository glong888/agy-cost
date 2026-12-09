/**
 * Read-only quota state aggregator reading Antigravity CLI statusline snapshots
 * and Desktop `agy-powertools` accounts/quota-samples/settings without leaking email PII.
 */
import { closeSync, constants as fsConstants, existsSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { homedir, platform as osPlatform, tmpdir } from 'node:os';
import { join } from 'node:path';

export const FIVE_HOURS_MS = 5 * 3600_000;
export const SEVEN_DAYS_MS = 7 * 86400_000;
const UNTOUCHED_FRACTION_EPS = 0.9995;
const MAX_BRIDGE_JSON_BYTES = 2 * 1024 * 1024;
const VALID_QUOTA_POOLS = new Set(['claude', 'gemini', 'argon']);

function safeStr(val) {
  return typeof val === 'string' ? val : '';
}

function safeNum(val) {
  if (typeof val === 'number') return Number.isFinite(val) ? val : null;
  if (typeof val === 'string') {
    const trimmed = val.trim();
    if (!trimmed) return null;
    const n = Number(trimmed);
    return Number.isFinite(n) ? n : null;
  }
  return null;
}

function readJsonSafe(filePath) {
  try {
    if (!existsSync(filePath)) return null;
    return JSON.parse(readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

export function readSafeBridgeJson(filePath, { platform = osPlatform() } = {}) {
  // On Windows, Node.js openSync lacks atomic no-follow/reparse-point open semantics;
  // do not read untrusted temp bridge files on Windows (Windows Desktop uses agy-powertools
  // accounts.json/quota-samples.json, or users may set explicit AGY_COST_QUOTA_STATE).
  if (platform === 'win32' || process.platform === 'win32') return null;
  let fd;
  try {
    const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0);
    fd = openSync(filePath, flags);
    const st = fstatSync(fd, { bigint: true });
    if (!st.isFile() || st.size > BigInt(MAX_BRIDGE_JSON_BYTES)) return null;
    if (typeof process.getuid === 'function' && Number(st.uid) !== process.getuid()) return null;
    if ((Number(st.mode) & 0o022) !== 0) return null;
    const chunks = [];
    let total = 0;
    const buf = Buffer.allocUnsafe(65536);
    while (true) {
      const remaining = MAX_BRIDGE_JSON_BYTES - total + 1;
      const toRead = Math.min(buf.length, remaining);
      const n = readSync(fd, buf, 0, toRead, null);
      if (n <= 0) break;
      total += n;
      if (total > MAX_BRIDGE_JSON_BYTES) return null;
      chunks.push(Buffer.from(buf.subarray(0, n)));
    }
    return JSON.parse(Buffer.concat(chunks, total).toString('utf8'));
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try { closeSync(fd); } catch {}
    }
  }
}

export function parseTimestampMs(value) {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value < 1e12 ? value * 1000 : value;
  }
  if (typeof value === 'string' && value.trim()) {
    const trimmed = value.trim();
    if (/^[+-]?\d+(?:\.\d+)?$/.test(trimmed)) {
      const num = safeNum(trimmed);
      if (num === null || num <= 0) return null;
      return num < 1e12 ? num * 1000 : num;
    }
    const parsed = Date.parse(trimmed);
    if (Number.isFinite(parsed) && parsed > 0) return parsed;
  }
  if (value && typeof value === 'object' && value.seconds !== undefined && value.seconds !== null) {
    const seconds = safeNum(value.seconds);
    if (seconds !== null && seconds > 0) {
      const nanos = safeNum(value.nanos);
      return seconds * 1000 + (nanos !== null ? Math.floor(nanos / 1_000_000) : 0);
    }
  }
  return null;
}

function firstValidTimestampMs(...values) {
  for (const v of values) {
    const ms = parseTimestampMs(v);
    if (ms !== null) return ms;
  }
  return null;
}

export function normalizeFractionFromEntry(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (typeof raw.remainingPercent === 'number' && Number.isFinite(raw.remainingPercent)) {
    return Math.max(0, Math.min(1, raw.remainingPercent / 100));
  }
  if (typeof raw.remaining_pct === 'number' && Number.isFinite(raw.remaining_pct)) {
    return Math.max(0, Math.min(1, raw.remaining_pct / 100));
  }
  const protoFrac = raw.remaining?.case === 'remainingFraction' ? raw.remaining.value : undefined;
  const frac = protoFrac ?? raw.remaining_fraction ?? raw.remainingFraction ?? raw.fraction ?? raw.lastRemainingFraction;
  if (typeof frac === 'number' && Number.isFinite(frac)) {
    return Math.max(0, Math.min(1, frac > 1 ? frac / 100 : frac));
  }
  const rem = raw.remaining ?? raw.lastRemaining;
  if (typeof rem === 'number' && Number.isFinite(rem) && rem >= 0 && rem <= 100) {
    return Math.max(0, Math.min(1, rem > 1 ? rem / 100 : rem));
  }
  if (Array.isArray(raw.checkpoints) && raw.checkpoints.length > 0) {
    const lastCp = raw.checkpoints[raw.checkpoints.length - 1];
    if (typeof lastCp?.fraction === 'number' && Number.isFinite(lastCp.fraction)) {
      return Math.max(0, Math.min(1, lastCp.fraction > 1 ? lastCp.fraction / 100 : lastCp.fraction));
    }
  }
  return null;
}

export function stripEmailPrefix(bucketId = '') {
  const s = safeStr(bucketId).trim();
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
  const win = safeStr(explicitWindow).trim().toLowerCase();
  if (win === 'weekly' || win === 'week' || win === '7d') return 'weekly';
  if (win === '5h') return '5h';
  const clean = stripEmailPrefix(id);
  if (/weekly|7d|week/i.test(clean)) return 'weekly';
  return '5h';
}

export function resolveCycleStartFromBucket(bucket, nowMs = Date.now()) {
  if (!bucket) return null;
  const winMs = bucket.window === 'weekly' ? SEVEN_DAYS_MS : FIVE_HOURS_MS;
  const sampledAtMs = Number.isFinite(bucket.sampledAtMs) ? bucket.sampledAtMs : nowMs;
  const resetTimeMs = Number.isFinite(bucket.resetTimeMs) && bucket.resetTimeMs > 0 ? bucket.resetTimeMs : null;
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

function mergePowertoolsBucket(latestByKey, candidate) {
  if (!candidate) return;
  const key = `${candidate.pool}:${candidate.window}`;
  const prev = latestByKey.get(key);
  if (!prev) {
    latestByKey.set(key, candidate);
    return;
  }
  const cTs = candidate.sampledAtMs || 0;
  const pTs = prev.sampledAtMs || 0;
  if (cTs > pTs) {
    latestByKey.set(key, candidate);
    return;
  }
  if (cTs === pTs) {
    const cHasFrac = candidate.remainingFraction != null;
    const pHasFrac = prev.remainingFraction != null;
    if (cHasFrac && !pHasFrac) {
      latestByKey.set(key, candidate);
    } else if (cHasFrac && pHasFrac && candidate.remainingFraction < prev.remainingFraction) {
      latestByKey.set(key, candidate);
    }
  }
}

/**
 * Collect Powertools desktop quota snapshots from BOTH `accounts.json` and `quota-samples.json`
 * inside `~/.gemini/antigravity/plugin_data/agy-powertools`.
 */
export function readPowertoolsQuotaSnapshot(desktopDir, nowMs = Date.now()) {
  const ptDir = join(desktopDir, 'plugin_data', 'agy-powertools');
  const installed = existsSync(ptDir);
  const settings = readJsonSafe(join(ptDir, 'settings.json'));
  const accountsData = readJsonSafe(join(ptDir, 'accounts.json'));
  const samples = readJsonSafe(join(ptDir, 'quota-samples.json'));
  const latestByKey = new Map();
  const rawBuckets = [];

  // 1. Parse `accounts.json` (active account groups & protobuf/normalized buckets)
  const accountList = Array.isArray(accountsData?.accounts) ? accountsData.accounts : [];
  const activeAccount =
    (accountsData?.activeId ? accountList.find(a => a?.id === accountsData.activeId) : null) ||
    accountList
      .filter(a => Array.isArray(a?.groups) && a.groups.length > 0)
      .sort((a, b) => (safeNum(b?.syncedAtMs) || 0) - (safeNum(a?.syncedAtMs) || 0))[0] ||
    null;

  if (activeAccount && Array.isArray(activeAccount.groups)) {
    const accountTs = firstValidTimestampMs(activeAccount.syncedAtMs, activeAccount.updatedAt) ?? 0;
    for (const group of activeAccount.groups) {
      if (!group || typeof group !== 'object') continue;
      const displayName = safeStr(group.displayName);
      for (const bucket of Array.isArray(group.buckets) ? group.buckets : []) {
        if (!bucket || typeof bucket !== 'object' || bucket.disabled === true) continue;
        const rawId = (safeStr(bucket.bucketId) || safeStr(bucket.id)).trim();
        const combinedKey = `${displayName} ${rawId}`.trim();
        const bucketId = stripEmailPrefix(rawId || combinedKey);
        const explicitPool = (safeStr(bucket.modelPool) || safeStr(bucket.pool)).trim().toLowerCase();
        const pool = VALID_QUOTA_POOLS.has(explicitPool) ? explicitPool : poolOfBucketId(combinedKey);
        if (!pool || !VALID_QUOTA_POOLS.has(pool)) continue;
        const windowKind = windowKindOfBucketId(combinedKey, safeStr(bucket.windowKind) || safeStr(bucket.window));
        const remainingFraction = normalizeFractionFromEntry(bucket);
        const sampledAtMs = firstValidTimestampMs(bucket.sampledAtMs, bucket.sampledAt, bucket.updatedAt, bucket.lastAt) ?? accountTs;
        let resetTimeMs = firstValidTimestampMs(bucket.resetTimeMs, bucket.resetTime, bucket.resetAt, bucket.reset_time);
        if (resetTimeMs == null && typeof bucket.reset_in_seconds === 'number' && Number.isFinite(bucket.reset_in_seconds) && bucket.reset_in_seconds > 0 && sampledAtMs > 0) {
          resetTimeMs = sampledAtMs + bucket.reset_in_seconds * 1000;
        }
        const isUntouchedFull = remainingFraction != null && remainingFraction >= UNTOUCHED_FRACTION_EPS;
        if (resetTimeMs != null && resetTimeMs > 0) {
          if (resetTimeMs <= nowMs) continue;
        } else if (!isUntouchedFull) {
          continue;
        }
        const entry = {
          pool,
          window: windowKind,
          bucketId: bucketId || `${pool}-${windowKind}`,
          remainingFraction,
          resetTimeMs: resetTimeMs ?? 0,
          sampledAtMs,
          source: 'powertools-accounts'
        };
        rawBuckets.push(entry);
        mergePowertoolsBucket(latestByKey, entry);
      }
    }
  }

  // 2. Parse `quota-samples.json` (supports both `id` & `bucketId`, `checkpoints` & top-level `remainingFraction`)
  if (Array.isArray(samples)) {
    for (const s of samples) {
      if (!s || s.active === false) continue;
      const rawKey = typeof s.bucketId === 'string' && s.bucketId.trim()
        ? s.bucketId
        : (typeof s.id === 'string' ? s.id : '');
      if (!rawKey) continue;
      const bucketId = stripEmailPrefix(rawKey);
      const explicitPool = (safeStr(s.modelPool) || safeStr(s.pool)).trim().toLowerCase();
      const pool = VALID_QUOTA_POOLS.has(explicitPool) ? explicitPool : poolOfBucketId(bucketId);
      if (!pool || !VALID_QUOTA_POOLS.has(pool)) continue;
      const windowKind = windowKindOfBucketId(bucketId, safeStr(s.windowKind) || safeStr(s.window));
      const lastCp = Array.isArray(s.checkpoints) && s.checkpoints.length > 0
        ? s.checkpoints[s.checkpoints.length - 1]
        : null;
      const remainingFraction = normalizeFractionFromEntry(lastCp ?? s) ?? normalizeFractionFromEntry(s);
      const sampledAtMs = firstValidTimestampMs(lastCp?.atMs, s.lastAt, s.updatedAt, s.sampledAtMs) ?? 0;
      const resetTimeMs = firstValidTimestampMs(s.resetTimeMs, s.resetTime, s.resetAt);
      const isUntouchedFull = remainingFraction != null && remainingFraction >= UNTOUCHED_FRACTION_EPS;
      if (resetTimeMs != null && resetTimeMs > 0) {
        if (resetTimeMs <= nowMs) continue;
      } else if (!isUntouchedFull) {
        continue;
      }
      const entry = {
        pool,
        window: windowKind,
        bucketId,
        remainingFraction,
        resetTimeMs: resetTimeMs ?? 0,
        sampledAtMs,
        source: 'powertools-quota-samples'
      };
      rawBuckets.push(entry);
      mergePowertoolsBucket(latestByKey, entry);
    }
  }

  return { ptDir, installed, settings, buckets: [...latestByKey.values()], rawBuckets };
}

/**
 * Read optional live CLI statusline quota snapshot written by `~/.config/agy/statusline.py`.
 */
export function readCliQuotaState({ env = process.env, tempDir = tmpdir(), platform = osPlatform(), nowMs = Date.now(), maxAgeMs = 3600_000 } = {}) {
  const explicit = typeof env.AGY_COST_QUOTA_STATE === 'string' && env.AGY_COST_QUOTA_STATE.trim()
    ? env.AGY_COST_QUOTA_STATE.trim()
    : '';
  const candidates = explicit
    ? [{ path: explicit, trusted: true }]
    : [
        ...(platform !== 'win32' && env.XDG_RUNTIME_DIR
          ? [{ path: join(env.XDG_RUNTIME_DIR, 'agy-cost-quota-state.json'), trusted: false }]
          : []),
        { path: join(tempDir, 'agy-cost-quota-state.json'), trusted: false }
      ];

  let parsed = null;
  for (const item of candidates) {
    const data = item.trusted ? readJsonSafe(item.path) : readSafeBridgeJson(item.path, { platform });
    if (data && Array.isArray(data.buckets)) {
      const fileSampledMs = safeNum(data.sampledAtMs) || 0;
      if (fileSampledMs > 0 && nowMs - fileSampledMs > maxAgeMs) continue;
      parsed = data;
      break;
    }
  }
  if (!parsed) return [];
  const fileSampledMs = safeNum(parsed.sampledAtMs) || 0;

  const out = [];
  for (const b of parsed.buckets) {
    if (!b || typeof b !== 'object') continue;
    const bucketIdStr = typeof b.bucketId === 'string' ? b.bucketId : '';
    const rawPool = typeof b.pool === 'string' ? b.pool.trim().toLowerCase() : '';
    const pool = VALID_QUOTA_POOLS.has(rawPool) ? rawPool : poolOfBucketId(bucketIdStr);
    const windowKind = windowKindOfBucketId(bucketIdStr, typeof b.window === 'string' ? b.window : '');
    if (!pool || !VALID_QUOTA_POOLS.has(pool)) continue;
    const sampledAtMs = safeNum(b.sampledAtMs) || fileSampledMs || nowMs;
    const remainingFraction = normalizeFractionFromEntry(b);
    const resetTimeMs = safeNum(b.resetTimeMs);
    out.push({
      pool,
      window: windowKind,
      bucketId: bucketIdStr || `${pool}-${windowKind}`,
      remainingFraction,
      resetTimeMs,
      sampledAtMs,
      source: 'agy-cli-statusline'
    });
  }
  return out;
}

function formatQuotaBucket(b, nowMs) {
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
}

/**
 * Merge local CLI & Desktop quota buckets, picking the freshest observation per `(pool, window)`.
 * Also preserves `rawCandidates` from all sources so callers with stricter filters (e.g. AI Workbench upload)
 * can filter valid records before deduplicating per `(pool, window)`.
 */
export function collectSharedQuotaSnapshot({ desktopDir, home = homedir(), env = process.env, tempDir = tmpdir(), platform = osPlatform(), nowMs = Date.now() } = {}) {
  const resolvedDesktop = desktopDir || join(home, '.gemini', 'antigravity');
  const pt = readPowertoolsQuotaSnapshot(resolvedDesktop, nowMs);
  const cliBuckets = readCliQuotaState({ env, tempDir, platform, nowMs });
  const allRaw = [...(pt.rawBuckets || pt.buckets), ...cliBuckets];

  const merged = new Map();
  for (const b of allRaw) {
    const key = `${b.pool}:${b.window}`;
    const prev = merged.get(key);
    const bScore = (b.sampledAtMs || 0) + (b.remainingFraction != null ? 1 : 0);
    const pScore = prev ? ((prev.sampledAtMs || 0) + (prev.remainingFraction != null ? 1 : 0)) : -1;
    if (!prev || bScore > pScore) merged.set(key, b);
  }

  const rawCandidates = allRaw.map(b => formatQuotaBucket(b, nowMs));
  const buckets = [...merged.values()]
    .map(b => formatQuotaBucket(b, nowMs))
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
    rawCandidates,
    poolStarts,
    sampledAtMs: newestSampleMs || null,
    source: primarySource
  };
}
