/**
 * Read-only quota state aggregator reading Antigravity CLI statusline snapshots
 * and Desktop `agy-powertools` accounts/quota-samples/settings without leaking email PII.
 */
import { closeSync, constants as fsConstants, existsSync, fstatSync, openSync, readFileSync, readSync } from 'node:fs';
import { homedir, platform as osPlatform, tmpdir } from 'node:os';
import { join } from 'node:path';
import { recentOfficialQuota } from './official-quota.mjs';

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
  if (win) return '';
  const clean = stripEmailPrefix(id);
  if (/weekly|7d|week/i.test(clean)) return 'weekly';
  return /(?:^|[^a-z0-9])5h(?:$|[^a-z0-9])/i.test(clean) ? '5h' : '';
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
 * Resolve account scope locally before dropping account identifiers.
 * inside `~/.gemini/antigravity/plugin_data/agy-powertools`.
 */
export function readPowertoolsQuotaSnapshot(desktopDir, nowMs = Date.now()) {
  const ptDir = join(desktopDir, 'plugin_data', 'agy-powertools');
  const installed = existsSync(ptDir);
  const settings = readJsonSafe(join(ptDir, 'settings.json'));
  const accountsData = readJsonSafe(join(ptDir, 'accounts.json'));
  const history = readJsonSafe(join(ptDir, 'quota-samples.json'));
  const snapshots = readJsonSafe(join(ptDir, 'quota-snapshots.json'));
  const latestByKey = new Map();
  const rawBuckets = [];

  // 1. Parse `accounts.json` (active account groups & protobuf/normalized buckets)
  const accountList = Array.isArray(accountsData?.accounts) ? accountsData.accounts : [];
  const activeAccount = accountsData?.activeId ? accountList.find(a => a?.id === accountsData.activeId)
    : accountList.length === 1 ? accountList[0] : null;
  const normalize = value => safeStr(value).trim().toLowerCase();
  const owner = s => normalize(s?.email || (safeStr(s?.id).includes('::') ? s.id.split('::')[0]
    : safeStr(s?.bucketId).includes('::') ? s.bucketId.split('::')[0] : ''));
  const offline = Object.entries(snapshots || {}).map(([id, s]) => ({ ...s, email: s?.email || id }));
  const entries = Array.isArray(history) ? history.filter(s => s && typeof s === 'object') : [];
  const scopes = new Set([...accountList, ...offline, ...entries].map(owner).filter(Boolean));
  const scope = normalize(activeAccount?.email) || (!accountList.length && scopes.size === 1 ? [...scopes][0] : '');
  const multi = accountList.length > 1 || scopes.size > 1;
  const ambiguous = Boolean((accountsData?.activeId && !activeAccount) || (multi && !scope) || activeAccount?.disabled ||
    (existsSync(join(ptDir, 'accounts.json')) && !Array.isArray(accountsData?.accounts)));
  const belongs = s => !ambiguous && (owner(s) ? owner(s) === scope : !multi && !scopes.size);
  const samples = entries.filter(belongs).map(s => ({
    id: stripEmailPrefix(safeStr(s.id) || safeStr(s.bucketId)), active: s.active,
    lastAt: s.lastAt, resetTimeMs: s.resetTimeMs,
    checkpoints: Array.isArray(s.checkpoints) ? s.checkpoints.map(p => ({ atMs: p?.atMs, fraction: p?.fraction })) : []
  }));
  const sources = offline.filter(belongs).map(s => ({ groups: Array.isArray(s.groups) ? s.groups : [{ buckets: s.buckets }],
    at: parseTimestampMs(s.observedAt), source: 'powertools-snapshots' }));
  if (activeAccount && !ambiguous) sources.push({ groups: activeAccount.groups,
    at: firstValidTimestampMs(activeAccount.quotaObservedAtMs, activeAccount.syncedAtMs, activeAccount.updatedAt), source: 'powertools-accounts' });
  for (const { groups, at: accountTs, source } of sources) {
    for (const group of Array.isArray(groups) ? groups : []) {
      if (!group || typeof group !== 'object') continue;
      const displayName = safeStr(group.displayName);
      for (const bucket of Array.isArray(group.buckets) ? group.buckets : []) {
        if (!bucket || typeof bucket !== 'object' || bucket.disabled === true) continue;
        const rawId = (safeStr(bucket.bucketId) || safeStr(bucket.id)).trim();
        if (rawId.includes('::') && normalize(rawId.split('::')[0]) !== scope) continue;
        const combinedKey = `${displayName} ${rawId}`.trim();
        const bucketId = stripEmailPrefix(rawId || combinedKey);
        const explicitPool = (safeStr(bucket.modelPool) || safeStr(bucket.pool)).trim().toLowerCase();
        const pool = VALID_QUOTA_POOLS.has(explicitPool) ? explicitPool : poolOfBucketId(combinedKey);
        if (!pool || !VALID_QUOTA_POOLS.has(pool)) continue;
        const windowKind = windowKindOfBucketId(combinedKey, safeStr(bucket.windowKind) || safeStr(bucket.window));
        if (!windowKind) continue;
        const remainingFraction = normalizeFractionFromEntry(bucket.remainingFraction != null ? { remainingFraction: bucket.remainingFraction } : bucket);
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
          source
        };
        rawBuckets.push(entry);
        mergePowertoolsBucket(latestByKey, entry);
      }
    }
  }

  // 2. Parse `quota-samples.json` (supports both `id` & `bucketId`, `checkpoints` & top-level `remainingFraction`)
  if (entries.length) {
    for (const s of entries) {
      if (!s || !belongs(s) || s.active === false) continue;
      const rawKey = typeof s.bucketId === 'string' && s.bucketId.trim()
        ? s.bucketId
        : (typeof s.id === 'string' ? s.id : '');
      if (!rawKey) continue;
      const bucketId = stripEmailPrefix(rawKey);
      const explicitPool = (safeStr(s.modelPool) || safeStr(s.pool)).trim().toLowerCase();
      const pool = VALID_QUOTA_POOLS.has(explicitPool) ? explicitPool : poolOfBucketId(bucketId);
      if (!pool || !VALID_QUOTA_POOLS.has(pool)) continue;
      const windowKind = windowKindOfBucketId(bucketId, safeStr(s.windowKind) || safeStr(s.window));
      if (!windowKind) continue;
      const points = [Array.isArray(s.curve) && s.curve.at(-1), s.pendingCheckpoint, Array.isArray(s.checkpoints) && s.checkpoints.at(-1)]
        .filter(p => p && Number.isFinite(p.atMs) && p.atMs <= nowMs + 120_000 && normalizeFractionFromEntry(p) !== null)
        .sort((a, b) => b.atMs - a.atMs);
      const point = points[0];
      const remainingFraction = normalizeFractionFromEntry(point ?? s);
      const sampledAtMs = firstValidTimestampMs(point?.atMs, s.lastAt, s.updatedAt, s.sampledAtMs) ?? 0;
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

  return { ptDir, installed, settings, buckets: [...latestByKey.values()], rawBuckets, ambiguous, samples };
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

  const observations = [];
  for (const item of candidates) {
    const data = item.trusted ? readJsonSafe(item.path) : readSafeBridgeJson(item.path, { platform });
    if (data && Array.isArray(data.buckets)) {
      const fileSampledMs = safeNum(data.sampledAtMs) || 0;
      if (fileSampledMs > 0 && nowMs - fileSampledMs > maxAgeMs) continue;
      for (const b of data.buckets) observations.push({ b, fileSampledMs });
    }
  }
  const out = [];
  for (const { b, fileSampledMs } of observations) {
    if (!b || typeof b !== 'object' || b.disabled) continue;
    const bucketIdStr = stripEmailPrefix(safeStr(b.bucketId) || safeStr(b.id));
    const rawPool = typeof b.pool === 'string' ? b.pool.trim().toLowerCase() : '';
    const pool = VALID_QUOTA_POOLS.has(rawPool) ? rawPool : poolOfBucketId(bucketIdStr);
    const windowKind = windowKindOfBucketId(bucketIdStr, typeof b.window === 'string' ? b.window : '');
    if (!pool || !VALID_QUOTA_POOLS.has(pool)) continue;
    const sampledAtMs = safeNum(b.sampledAtMs) || fileSampledMs;
    if (!windowKind || sampledAtMs <= 0 || nowMs - sampledAtMs > maxAgeMs || sampledAtMs > nowMs + 120_000) continue;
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
export function collectSharedQuotaSnapshot({ desktopDir, home = homedir(), env = process.env, tempDir = tmpdir(), platform = osPlatform(), nowMs = Date.now(), source = 'both', official } = {}) {
  const resolvedDesktop = desktopDir || join(home, '.gemini', 'antigravity');
  const queried = source === 'desktop' ? null : official ?? (!env.AGY_COST_QUOTA_STATE && env.AGY_COST_CLI_USAGE !== '0'
    ? recentOfficialQuota({ home, env, platform, nowMs }) : null);
  const authoritative = queried?.status === 'ok';
  const pt = source === 'cli' || authoritative ? { installed: false, rawBuckets: [], samples: [] } : readPowertoolsQuotaSnapshot(resolvedDesktop, nowMs);
  const cliBuckets = source === 'desktop' || authoritative ? [] : readCliQuotaState({ env, tempDir, platform, nowMs, maxAgeMs: Infinity });
  // A successful official query is authoritative, including absent or count-only windows.
  const allRaw = authoritative ? queried.buckets : [...pt.rawBuckets, ...cliBuckets];

  const merged = new Map();
  for (const b of allRaw) {
    if (!b?.sampledAtMs || b.sampledAtMs > nowMs + 120_000 ||
        nowMs - b.sampledAtMs > (b.source.startsWith('agy-cli') ? 3600_000 : 7200_000) ||
        (b.resetTimeMs > 0 && b.resetTimeMs <= nowMs)) continue;
    mergePowertoolsBucket(merged, b);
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
    ambiguous: Boolean(pt.ambiguous),
    history: pt.samples,
    officialStatus: queried?.status,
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
