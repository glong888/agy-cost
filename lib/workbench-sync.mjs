/**
 * Built-in AI Workbench sync controller for the Antigravity Desktop/CLI MCP plugin.
 * Enables zero-CLI pairing (paste `aiw_sq_...` in plugin UI) and in-process 5-minute
 * silent background syncing with cross-process lockfile deduplication, CAS config commit,
 * and zero console popups.
 */
import { spawn } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { closeSync, constants as fsConstants, existsSync, fstatSync, lstatSync, mkdirSync, openSync, readFileSync, readlinkSync, realpathSync, writeFileSync } from 'node:fs';
import net from 'node:net';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import {
  DEFAULT_UPLOAD_INTERVAL_SEC,
  DEFAULT_WORKBENCH_URL,
  defaultDeviceIdentity,
  deleteSyncConfig,
  extractServerOrigin,
  maskToken,
  normalizeUploadServerUrl,
  readLegacyAgyQuotaSyncMeta,
  readRawSyncConfigDigest,
  readSyncConfig,
  readUploadState,
  resolvePosixDirPath,
  sanitizeErrorMessage,
  saveSyncConfig,
  saveUploadState,
  syncConfigPath,
  validateSyncConfig
} from './sync-config.mjs';
import { cleanupLegacyAgyQuotaSync } from './scheduler.mjs';
import { prepareUploadReport, computeUploadConfigHash, uploadTeamQuotaReport } from './uploader.mjs';

export { DEFAULT_WORKBENCH_URL };

// Darwin (macOS) atomic open(2) exclusive flock flag (`<sys/fcntl.h>` ABI constant 0x00000020).
const DARWIN_O_EXLOCK = fsConstants.O_EXLOCK ?? 0x20;
const LINUX_FLOCK_BUSY_CODE = 11;

function sleep(ms) {
  return new Promise(resolve => setTimeout(resolve, ms));
}

function resolveTrustedSystemBin(candidates) {
  for (const p of candidates) {
    try {
      if (existsSync(p)) return p;
    } catch {}
  }
  return null;
}

function configLockDir(cfgOpts) {
  // Preserve raw uncollapsed AGY_COST_CONFIG_DIR (avoid path.resolve / path.join folding `..`
  // before symlinks) so POSIX symlink-before-`..` paths are walked in exact kernel namei order.
  const rawOverride = typeof cfgOpts?.env?.AGY_COST_CONFIG_DIR === 'string' ? cfgOpts.env.AGY_COST_CONFIG_DIR.trim() : '';
  if (rawOverride) return rawOverride;
  return dirname(syncConfigPath(cfgOpts));
}

function syncConfigLockPath(cfgOpts) {
  return join(configLockDir(cfgOpts), 'sync-config.lock');
}

function uploadLockPath(cfgOpts) {
  return join(configLockDir(cfgOpts), 'upload.lock');
}

function readConfigEpoch(cfgOpts) {
  const epochPath = join(configLockDir(cfgOpts), 'sync-config-epoch.txt');
  try {
    return readFileSync(epochPath, 'utf8').trim();
  } catch {
    return '';
  }
}

function bumpConfigEpoch(cfgOpts) {
  const epochPath = join(configLockDir(cfgOpts), 'sync-config-epoch.txt');
  mkdirSync(dirname(epochPath), { recursive: true, mode: 0o700 });
  const next = `${Date.now()}-${randomUUID()}`;
  writeFileSync(epochPath, next, { encoding: 'utf8', mode: 0o600 });
  return next;
}

/**
 * Acquire a single mandatory OS-kernel-released cross-process exclusive lock per host OS.
 * `sync-config.lock` and `upload.lock` are newly introduced in v1.3.0 (no v1.2.x process uses them).
 * Every v1.3.0+ process on the same host OS MUST use the same kernel lock mechanism with NO
 * cross-mechanism fallback (fail-closed if the kernel primitive is unavailable):
 * - Linux (`linux`): kernel `flock(2)` on a `0o600` regular file inside a verified user-owned
 *   non-group/world-writable config directory. Opens the file directly with `O_NOFOLLOW` + `fstat`
 *   validation and passes the opened descriptor (`stdio[3]`) to trusted `/usr/bin/flock -n -E 11 3`
 *   (no path reopen / no TOCTOU / no long-lived child process). Because `flock(2)` binds to the
 *   kernel open file description, the parent process holds the lock on `fd` directly until
 *   synchronous `closeSync(fd)` or kernel cleanup on process exit/SIGKILL.
 * - macOS (`darwin`): atomic `open(2)` exclusive `flock` (`O_RDWR | O_CREAT | O_EXLOCK | O_NONBLOCK
 *   | O_NOFOLLOW`, `EAGAIN`/`EWOULDBLOCK`/`EBUSY` when busy) on a verified user-private config
 *   directory and regular file inode, released immediately on `closeSync(fd)` or SIGKILL.
 * - Windows (`win32`): exclusive user-only named pipe (`\\.\pipe\agy-cost-lock-<sha256>`) over
 *   a case-normalized canonical path (`EADDRINUSE`/`EACCES` when busy), released automatically by
 *   the Windows kernel on process exit or termination.
 */
function canonicalizeLockPath(lockPath, hostPlatform = process.platform, { lstatFn = lstatSync, readlinkFn = readlinkSync, mkdirFn = mkdirSync } = {}) {
  const rawDir = dirname(String(lockPath || ''));
  const fileName = basename(String(lockPath || ''));
  if (hostPlatform === 'linux' || hostPlatform === 'darwin') {
    const verifiedDir = resolvePosixDirPath(rawDir, { lstatFn, readlinkFn, mkdirFn, createMissing: true, verifyPrivate: true });
    return join(verifiedDir, fileName);
  }
  const abs = resolve(lockPath);
  const dir = dirname(abs);
  mkdirFn(dir, { recursive: true, mode: 0o700 });
  let canonicalDir = dir;
  try {
    canonicalDir = realpathSync(dir);
  } catch {
    canonicalDir = dir;
  }
  const full = join(canonicalDir, basename(abs));
  return hostPlatform === 'win32' ? full.toLowerCase() : full;
}

function pinConfigDir(cfgOpts, hostPlatform = process.platform) {
  const rawDir = configLockDir(cfgOpts);
  let verifiedDir;
  if (hostPlatform === 'linux' || hostPlatform === 'darwin') {
    verifiedDir = resolvePosixDirPath(rawDir, { createMissing: true, verifyPrivate: true });
  } else {
    verifiedDir = dirname(canonicalizeLockPath(join(rawDir, 'sync-config.lock'), hostPlatform));
  }
  return {
    verifiedDir,
    pinnedCfgOpts: {
      ...cfgOpts,
      env: { ...(cfgOpts.env || process.env), AGY_COST_CONFIG_DIR: verifiedDir }
    }
  };
}

function verifyPrivatePosixLockFd(fd, lockPath, { fstatFn = fstatSync } = {}) {
  const st = fstatFn(fd);
  if (!st.isFile()) {
    throw new Error(`锁路径不是普通文件，拒绝获取同步锁: ${lockPath}`);
  }
  if (typeof process.getuid === 'function' && typeof st.uid === 'number' && st.uid !== process.getuid()) {
    throw new Error(`锁文件不属于当前用户，拒绝获取同步锁: ${lockPath}`);
  }
  if ((st.mode & 0o022) !== 0) {
    throw new Error(`锁文件权限过宽（组或其他用户可写），拒绝获取同步锁: ${lockPath}`);
  }
}

export function ipcLockEndpoint(lockPath, hostPlatform = process.platform) {
  if (hostPlatform !== 'win32') return null;
  const canonical = canonicalizeLockPath(lockPath, hostPlatform);
  const key = createHash('sha256').update(canonical).digest('hex').slice(0, 28);
  return `\\\\.\\pipe\\agy-cost-lock-${key}`;
}

function tryAcquireLinuxFlock(
  lockPath,
  { spawnFn = spawn, openFn = openSync, closeFn = closeSync, lstatFn = lstatSync, readlinkFn = readlinkSync, fstatFn = fstatSync, flockBin = null } = {}
) {
  const resolvedFlock = flockBin ?? resolveTrustedSystemBin(['/usr/bin/flock', '/bin/flock']);
  if (!resolvedFlock) {
    return Promise.resolve({
      status: 'error',
      error: new Error('未找到系统 /usr/bin/flock，无法获取受用户目录隔离保护的内核文件锁')
    });
  }

  let fd;
  try {
    const canonical = canonicalizeLockPath(lockPath, 'linux', { lstatFn, readlinkFn });
    fd = openFn(canonical, fsConstants.O_RDWR | fsConstants.O_CREAT | (fsConstants.O_NOFOLLOW || 0), 0o600);
    verifyPrivatePosixLockFd(fd, canonical, { fstatFn });
  } catch (err) {
    if (fd !== undefined) {
      try { closeFn(fd); } catch {}
    }
    return Promise.resolve({ status: 'error', error: err });
  }

  return new Promise(resolveLock => {
    let child;
    try {
      // Lock the exact open file description via inherited fd 3 (no path reopen, no TOCTOU, no background helper).
      child = spawnFn(resolvedFlock, ['-n', '-E', String(LINUX_FLOCK_BUSY_CODE), '3'], {
        stdio: ['ignore', 'ignore', 'pipe', fd]
      });
    } catch (err) {
      try { closeFn(fd); } catch {}
      resolveLock({ status: 'error', error: err });
      return;
    }

    let settled = false;
    let errBuf = '';
    const finish = val => {
      if (settled) return;
      settled = true;
      resolveLock(val);
    };

    child.stderr?.on?.('data', chunk => {
      if (errBuf.length < 512) errBuf += String(chunk || '');
    });
    child.once('error', err => {
      try { closeFn(fd); } catch {}
      finish({ status: 'error', error: err });
    });
    child.once('exit', (code, sig) => {
      if (settled) return;
      if (code === 0) {
        let released = false;
        finish({
          status: 'acquired',
          handle: {
            async release() {
              if (released) return;
              released = true;
              try { closeFn(fd); } catch {}
            }
          }
        });
      } else if (code === LINUX_FLOCK_BUSY_CODE) {
        try { closeFn(fd); } catch {}
        finish({ status: 'busy' });
      } else {
        try { closeFn(fd); } catch {}
        const detail = errBuf.trim() || `exit ${code ?? sig ?? 'unknown'}`;
        finish({ status: 'error', error: new Error(`flock 失败 (${detail})`) });
      }
    });
  });
}

function tryAcquireWin32PipeLock(endpoint, { createServerFn = net.createServer } = {}) {
  return new Promise(resolveLock => {
    let server;
    try {
      server = createServerFn(sock => {
        try { sock.destroy(); } catch {}
      });
    } catch (err) {
      resolveLock({ status: 'error', error: err });
      return;
    }
    let settled = false;
    const finish = val => {
      if (settled) return;
      settled = true;
      resolveLock(val);
    };
    server.once('error', err => {
      try { server.close(); } catch {}
      if (err?.code === 'EADDRINUSE' || err?.code === 'EACCES') {
        finish({ status: 'busy' });
      } else {
        finish({ status: 'error', error: err });
      }
    });
    server.once('listening', () => {
      if (typeof server.unref === 'function') server.unref();
      let released = false;
      finish({
        status: 'acquired',
        handle: {
          async release() {
            if (released) return;
            released = true;
            try { server.close(); } catch {}
          }
        }
      });
    });
    try {
      server.listen({ path: endpoint, exclusive: true, readableAll: false, writableAll: false });
    } catch (err) {
      try { server.close(); } catch {}
      finish({ status: 'error', error: err });
    }
  });
}

function tryAcquireDarwinFdLock(
  lockPath,
  { openFn = openSync, closeFn = closeSync, lstatFn = lstatSync, readlinkFn = readlinkSync, fstatFn = fstatSync } = {}
) {
  const flags =
    fsConstants.O_RDWR |
    fsConstants.O_CREAT |
    DARWIN_O_EXLOCK |
    fsConstants.O_NONBLOCK |
    (fsConstants.O_NOFOLLOW || 0) |
    (fsConstants.O_CLOEXEC || 0);
  let fd;
  try {
    const canonical = canonicalizeLockPath(lockPath, 'darwin', { lstatFn, readlinkFn });
    fd = openFn(canonical, flags, 0o600);
    verifyPrivatePosixLockFd(fd, canonical, { fstatFn });
    let released = false;
    return {
      status: 'acquired',
      handle: {
        async release() {
          if (released) return;
          released = true;
          try { closeFn(fd); } catch {}
        }
      }
    };
  } catch (err) {
    if (fd !== undefined) {
      try { closeFn(fd); } catch {}
    }
    if (err?.code === 'EAGAIN' || err?.code === 'EWOULDBLOCK' || err?.code === 'EBUSY') {
      return { status: 'busy' };
    }
    return { status: 'error', error: err };
  }
}

export async function tryAcquireProcessLockOnce(
  lockPath,
  {
    hostPlatform = process.platform,
    createServerFn = net.createServer,
    spawnFn = spawn,
    openFn = openSync,
    closeFn = closeSync,
    lstatFn = lstatSync,
    readlinkFn = readlinkSync,
    fstatFn = fstatSync,
    flockBin = null
  } = {}
) {
  let result;
  if (hostPlatform === 'linux') {
    result = await tryAcquireLinuxFlock(lockPath, { spawnFn, openFn, closeFn, lstatFn, readlinkFn, fstatFn, flockBin });
  } else if (hostPlatform === 'win32') {
    const endpoint = ipcLockEndpoint(lockPath, 'win32');
    result = await tryAcquireWin32PipeLock(endpoint, { createServerFn });
  } else if (hostPlatform === 'darwin') {
    result = tryAcquireDarwinFdLock(lockPath, { openFn, closeFn, lstatFn, readlinkFn, fstatFn });
  } else {
    throw new Error(`当前平台 (${hostPlatform}) 不支持受内核保护的跨进程同步锁，已中止操作。`);
  }

  if (result.status === 'acquired') return result.handle;
  if (result.status === 'busy') return null;
  const code = result.error?.code ? ` (${result.error.code})` : '';
  throw new Error(`无法获取跨进程同步锁${code}：${sanitizeErrorMessage(result.error?.message || String(result.error || 'unknown error'))}`);
}

export async function withSyncConfigLock(cfgOpts, fn, { waitMs = 3000 } = {}) {
  const { pinnedCfgOpts } = pinConfigDir(cfgOpts);
  const cfgLock = await acquireProcessLockWithWait(syncConfigLockPath(pinnedCfgOpts), { waitMs });
  if (!cfgLock) {
    throw new Error('其他窗口正在修改同步配置，请稍后重试。');
  }
  try {
    return await fn(pinnedCfgOpts);
  } finally {
    await cfgLock.release();
  }
}

async function acquireProcessLockWithWait(lockPath, { waitMs = 3000 } = {}) {
  const deadline = Date.now() + waitMs;
  while (true) {
    const handle = await tryAcquireProcessLockOnce(lockPath);
    if (handle) return handle;
    if (Date.now() >= deadline) return null;
    await sleep(40);
  }
}

function toSafeCount(val, fallback = 0) {
  return typeof val === 'number' && Number.isSafeInteger(val) && val >= 0 ? val : fallback;
}

export function getWorkbenchSyncStatus({
  home = homedir(),
  env = process.env,
  platform = process.platform,
  runtimeState = null
} = {}) {
  const cfgOpts = { home, env, platform };
  let cfg = null;
  let configError = '';
  try {
    cfg = readSyncConfig(cfgOpts);
  } catch (err) {
    configError = sanitizeErrorMessage(err?.message || String(err));
  }
  const state = readUploadState(cfgOpts);
  const st = cfg && state.lastConfigHash === computeUploadConfigHash(cfg) ? state : {};
  const defDev = defaultDeviceIdentity({ platform });
  const legacyMeta = !cfg ? readLegacyAgyQuotaSyncMeta(cfgOpts) : null;
  const isAiw = cfg?.protocol === 'ai-workbench';
  // Expose ONLY sanitized origin (protocol + host), never raw serverUrl that could hold generic creds/query tokens.
  const safeOrigin = cfg
    ? (extractServerOrigin(cfg.serverUrl) || DEFAULT_WORKBENCH_URL)
    : (legacyMeta?.origin || DEFAULT_WORKBENCH_URL);
  const effectiveDeviceId = cfg?.deviceId || legacyMeta?.deviceId || defDev.id;

  return {
    configured: Boolean(cfg && isAiw && cfg.token),
    protocol: cfg?.protocol || null,
    defaultServerOrigin: legacyMeta?.origin || DEFAULT_WORKBENCH_URL,
    serverOrigin: safeOrigin,
    legacyDeviceId: legacyMeta?.deviceId || null,
    tokenMasked: cfg?.token ? maskToken(cfg.token) : '',
    tokenProtected: Boolean(cfg?.tokenProtected),
    deviceId: effectiveDeviceId,
    source: cfg?.source || 'both',
    intervalSec: cfg?.intervalSec || DEFAULT_UPLOAD_INTERVAL_SEC,
    lookbackDays: cfg?.lookbackDays || 8,
    autoSync: cfg ? cfg.autoSync !== false : true,
    configError: configError || null,
    lastStatus: st.lastStatus || null,
    lastUploadedAtMs: Number.isFinite(Number(st.lastUploadedAtMs)) ? Number(st.lastUploadedAtMs) : null,
    lastAttemptAtMs: Number.isFinite(Number(st.lastAttemptAtMs)) ? Number(st.lastAttemptAtMs) : null,
    lastBucketsStored: Number.isSafeInteger(st.lastBucketsStored) && st.lastBucketsStored >= 0 ? st.lastBucketsStored : null,
    lastQuotaUpdated: Number.isSafeInteger(st.lastQuotaUpdated) && st.lastQuotaUpdated >= 0 ? st.lastQuotaUpdated : null,
    collection: st.lastCollection ?? null,
    windows: st.lastWindows ?? [],
    legacyPending: Boolean(st.legacyCleanupPending),
    legacyServer: Boolean(st.legacyServer),
    lastError: st.lastError ? sanitizeErrorMessage(st.lastError) : null,
    pluginTimerActive: Boolean(runtimeState?.timerActive),
    syncing: Boolean(runtimeState?.syncing),
    nextSyncAtMs: Number.isFinite(Number(runtimeState?.nextSyncAtMs)) ? Number(runtimeState.nextSyncAtMs) : null
  };
}

export async function configureWorkbenchSync({
  serverUrl = DEFAULT_WORKBENCH_URL,
  token = '',
  source = '',
  deviceId = '',
  autoSync = true,
  intervalSec = null,
  testAndUpload = true,
  cleanupLegacy = true,
  fetcher = null,
  signal = null,
  nowMs = Date.now(),
  home = homedir(),
  env = process.env,
  platform = process.platform,
  tempDir = tmpdir(),
  protectToken = undefined,
  unprotectToken = undefined,
  skipAcl = false,
  execFn = undefined
} = {}) {
  const { pinnedCfgOpts: cfgOpts } = pinConfigDir({ home, env, platform, protectToken, unprotectToken, skipAcl });
  const initialDigest = readRawSyncConfigDigest(cfgOpts);
  const initialEpoch = readConfigEpoch(cfgOpts);
  let existing = null;
  try {
    existing = readSyncConfig(cfgOpts);
  } catch {
    existing = null;
  }

  const rawServer = String(serverUrl || '').trim() || (existing ? extractServerOrigin(existing.serverUrl) : '') || DEFAULT_WORKBENCH_URL;
  const normalizedTargetUrl = normalizeUploadServerUrl(rawServer, 'ai-workbench');
  const nextOrigin = extractServerOrigin(normalizedTargetUrl);
  const existingOrigin = existing?.protocol === 'ai-workbench' ? extractServerOrigin(existing.serverUrl) : '';

  const trimmedToken = String(token || '').trim();
  let effectiveToken = trimmedToken;
  if (!effectiveToken) {
    if (existing?.protocol === 'ai-workbench' && existing.token) {
      // Security: NEVER send a saved token to a different origin if the user changed serverUrl!
      if (!existingOrigin || existingOrigin !== nextOrigin) {
        throw new Error('更换同步站点地址时必须重新输入新站点的个人上传密钥（aiw_sq_...），防止旧密钥发送到新站点。');
      }
      effectiveToken = existing.token;
    }
  }

  const defDev = defaultDeviceIdentity({ platform });
  const legacyMeta = !existing ? readLegacyAgyQuotaSyncMeta(cfgOpts) : null;
  const effectiveSource = source || existing?.source || 'both';
  const legacyDeviceForSameOrigin = (legacyMeta?.deviceId && (!legacyMeta.origin || legacyMeta.origin === nextOrigin))
    ? legacyMeta.deviceId
    : '';
  const effectiveDeviceId = String(deviceId || '').trim() || existing?.deviceId || legacyDeviceForSameOrigin || defDev.id;
  const effectiveInterval = intervalSec != null ? Number(intervalSec) : (existing?.intervalSec || DEFAULT_UPLOAD_INTERVAL_SEC);

  const candidate = validateSyncConfig({
    protocol: 'ai-workbench',
    serverUrl: normalizedTargetUrl,
    token: effectiveToken,
    deviceId: effectiveDeviceId,
    deviceName: existing?.deviceName || defDev.name,
    source: effectiveSource,
    pricingMode: 'standard',
    intervalSec: effectiveInterval,
    lookbackDays: existing?.lookbackDays || 8,
    autoSync: autoSync !== false
  });

  let uploadResult = null;
  let bucketsCount = 0;
  let quotaCount = 0;
  if (testAndUpload) {
    const built = await prepareUploadReport({
      config: candidate,
      signal,
      force: true,
      nowMs,
      home,
      env,
      tempDir,
      platform
    });
    bucketsCount = built.report.buckets.length;
    quotaCount = built.report.quota.length;
    // Do NOT persist upload-state.json before config CAS commit succeeds, avoiding state pollution on abort.
    uploadResult = await uploadTeamQuotaReport({
      config: candidate,
      report: built.report,
      force: true,
      quiet: false,
      persistState: false,
      nowMs,
      signal,
      configOptions: cfgOpts,
      fetcher
    });
  }

  // Acquire config commit lock and verify config/epoch was not concurrently disconnected/modified during validation.
  const cfgLockPath = syncConfigLockPath(cfgOpts);
  const cfgLock = await acquireProcessLockWithWait(cfgLockPath, { waitMs: 3000 });
  if (!cfgLock) {
    throw new Error('其他窗口正在修改同步配置，请稍后重试。');
  }
  let saved;
  try {
    const currentDigest = readRawSyncConfigDigest(cfgOpts);
    const currentEpoch = readConfigEpoch(cfgOpts);
    if (currentDigest !== initialDigest || currentEpoch !== initialEpoch) {
      throw new Error('同步配置在验证期间已被其他窗口修改或解绑，已中止覆盖保存，请重新操作。');
    }
    saved = saveSyncConfig(candidate, cfgOpts);
    bumpConfigEpoch(cfgOpts);
    if (uploadResult?.uploadState) {
      uploadResult.uploadState.legacyCleanupPending = Boolean(cleanupLegacy && readLegacyAgyQuotaSyncMeta(cfgOpts)?.origin === nextOrigin);
      saveUploadState(uploadResult.uploadState, cfgOpts);
    }
  } finally {
    await cfgLock.release();
  }

  let legacyCleanup = { removed: false, error: null, detail: '' };
  if (uploadResult?.uploadState?.legacyCleanupPending && uploadResult.uploadState.lastGeminiQuotaVerified && candidate.autoSync) {
    legacyCleanup = await cleanupVerifiedLegacyTask({ ...cfgOpts, execFn });
  }

  return {
    ok: true,
    savedPath: saved.path,
    uploaded: uploadResult?.status === 'uploaded',
    bucketsStored: toSafeCount(uploadResult?.bucketsStored, bucketsCount),
    quotaUpdated: toSafeCount(uploadResult?.quotaUpdated, quotaCount),
    legacyCleanup,
    status: getWorkbenchSyncStatus({ home, env, platform })
  };
}

export async function runWorkbenchSyncNow({
  force = true,
  quiet = false,
  fetcher = null,
  signal = null,
  nowMs = Date.now(),
  home = homedir(),
  env = process.env,
  platform = process.platform,
  tempDir = tmpdir(),
  unprotectToken = undefined,
  execFn,
  overrides = {},
  manual = force,
  cli = false
} = {}) {
  let cfgOpts;
  try {
    cfgOpts = pinConfigDir({ home, env, platform, unprotectToken }).pinnedCfgOpts;
  } catch (err) {
    if (quiet) return { ok: false, status: 'error', skipped: true, error: sanitizeErrorMessage(err?.message || String(err)) };
    throw err;
  }
  const cfg = readSyncConfig(cfgOpts);
  if (!cfg || cfg.protocol !== 'ai-workbench' || !cfg.token) {
    if (quiet) return { ok: false, status: 'unconfigured', skipped: true };
    throw new Error('尚未接入爱之家，请先粘贴个人上传密钥（aiw_sq_...）完成配对。');
  }
  if (!manual && cfg.autoSync === false) {
    return { ok: true, status: 'paused', skipped: true };
  }

  const upLockPath = uploadLockPath(cfgOpts);
  let lockHandle = null;
  try {
    lockHandle = force
      ? await acquireProcessLockWithWait(upLockPath, { waitMs: 4000 })
      : await tryAcquireProcessLockOnce(upLockPath);
  } catch (err) {
    if (quiet) return { ok: false, status: 'error', skipped: true, error: sanitizeErrorMessage(err?.message || String(err)) };
    throw err;
  }

  if (!lockHandle) {
    if (quiet) return { ok: true, status: 'skipped-locked', skipped: true };
    throw new Error('另一个 Antigravity 窗口正在执行同步，请稍后重试。');
  }

  try {
    // Re-read config & upload state under the cross-process lock to eliminate races between windows.
    const expectedConfigDigest = readRawSyncConfigDigest(cfgOpts);
    const disk = readSyncConfig(cfgOpts);
    const lockedCfg = disk && { ...disk, ...overrides };
    if (!lockedCfg || lockedCfg.protocol !== 'ai-workbench' || !lockedCfg.token) {
      if (quiet) return { ok: false, status: 'unconfigured', skipped: true };
      throw new Error('尚未接入爱之家，请先粘贴个人上传密钥（aiw_sq_...）完成配对。');
    }
    if (!manual) {
      if (lockedCfg.autoSync === false) {
        return { ok: true, status: 'paused', skipped: true };
      }
      const st = readUploadState(cfgOpts);
      const minCrossWindowMs = Math.max(60_000, Math.round((lockedCfg.intervalSec || DEFAULT_UPLOAD_INTERVAL_SEC) * 1000 * 0.85));
      const elapsed = nowMs - (Number(st.lastUploadedAtMs) || 0);
      if (st.lastConfigHash === computeUploadConfigHash(lockedCfg) && st.lastStatus === 'ok' && elapsed >= 0 && elapsed < minCrossWindowMs) {
        return { ok: true, status: 'skipped-recent', skipped: true, lastUploadedAtMs: st.lastUploadedAtMs };
      }
    }

    const built = await prepareUploadReport({
      config: lockedCfg,
      signal,
      force,
      nowMs,
      home,
      env,
      tempDir,
      platform
    });
    const res = await uploadTeamQuotaReport({
      config: lockedCfg,
      report: built.report,
      force,
      quiet,
      nowMs,
      signal,
      expectedConfigDigest,
      configOptions: cfgOpts,
      fetcher
    });
    if (res.uploadState?.legacyCleanupPending && res.uploadState.lastGeminiQuotaVerified && lockedCfg.autoSync) {
      await cleanupVerifiedLegacyTask({ ...cfgOpts, execFn });
    }
    if (cli) return { ...res, scanStats: built.scanStats };
    return {
      ok: res.status === 'uploaded' || res.status === 'skipped-unchanged',
      status: res.status,
      bucketsStored: toSafeCount(res.bucketsStored),
      quotaUpdated: toSafeCount(res.quotaUpdated),
      error: res.error ? sanitizeErrorMessage(res.error) : null
    };
  } finally {
    await lockHandle.release();
  }
}

export async function saveSyncConfigLocked(config, cfgOpts = {}, { expectedDigest = null, expectedEpoch = null } = {}) {
  return withSyncConfigLock(cfgOpts, pinnedCfgOpts => {
    if (expectedDigest !== null && readRawSyncConfigDigest(pinnedCfgOpts) !== expectedDigest) {
      throw new Error('同步配置在操作期间已被其他进程修改或解绑，已中止保存，请重试。');
    }
    if (expectedEpoch !== null && readConfigEpoch(pinnedCfgOpts) !== expectedEpoch) {
      throw new Error('同步配置在操作期间已被其他进程修改或解绑，已中止保存，请重试。');
    }
    const saved = saveSyncConfig(config, pinnedCfgOpts);
    bumpConfigEpoch(pinnedCfgOpts);
    return saved;
  });
}

export function bumpSyncConfigEpoch(cfgOpts = {}) {
  const { pinnedCfgOpts } = pinConfigDir(cfgOpts);
  return bumpConfigEpoch(pinnedCfgOpts);
}

export function snapshotSyncConfigVersion(cfgOpts = {}) {
  const { pinnedCfgOpts } = pinConfigDir(cfgOpts);
  return {
    digest: readRawSyncConfigDigest(pinnedCfgOpts),
    epoch: readConfigEpoch(pinnedCfgOpts)
  };
}

export async function cleanupVerifiedLegacyTask({
  home = homedir(),
  env = process.env,
  platform = process.platform,
  execFn = undefined
} = {}) {
  const rawCfgOpts = { home, env, platform };
  let cfgOpts;
  let cfgLock = null;
  try {
    cfgOpts = pinConfigDir(rawCfgOpts).pinnedCfgOpts;
    cfgLock = await acquireProcessLockWithWait(syncConfigLockPath(cfgOpts), { waitMs: 3000 });
  } catch (err) {
    return {
      verified: false,
      removed: false,
      error: sanitizeErrorMessage(err?.message || String(err)),
      detail: '无法获取配置锁，跳过旧任务自动清理'
    };
  }
  if (!cfgLock) {
    return { verified: false, removed: false, error: '无法获取配置锁，跳过旧任务自动清理', detail: '其他窗口正在修改同步配置，跳过旧任务自动清理' };
  }
  try {
    let freshCfg = null;
    try { freshCfg = readSyncConfig(cfgOpts); } catch { freshCfg = null; }
    const st = readUploadState(cfgOpts);
    const expectedHash = freshCfg ? computeUploadConfigHash(freshCfg) : '';
    const verified = Boolean(
      freshCfg?.protocol === 'ai-workbench' &&
      freshCfg.autoSync !== false &&
      st.lastStatus === 'ok' &&
      st.lastProtocol === 'ai-workbench' &&
      st.lastGeminiQuotaVerified === true &&
      st.lastWindows?.length && st.lastWindows.every(w => ['active', 'unchanged'].includes(w.status) &&
        Date.parse(w.resetAt) > Date.now() && Date.now() - Date.parse(w.observedAt) < 7200_000) &&
      expectedHash &&
      st.lastConfigHash === expectedHash
    );
    if (!verified) {
      return { verified: false, isAiw: freshCfg?.protocol === 'ai-workbench', removed: false, error: null, detail: '' };
    }
    const res = cleanupLegacyAgyQuotaSync({
      platform,
      home,
      env,
      targetOrigin: extractServerOrigin(freshCfg.serverUrl),
      ...(execFn ? { execFn } : {})
    });
    if (!res.error && st.legacyCleanupPending) saveUploadState({ ...st, legacyCleanupPending: false }, cfgOpts);
    return { verified: true, isAiw: true, ...res };
  } finally {
    await cfgLock.release();
  }
}

export async function disconnectWorkbenchSync({
  home = homedir(),
  env = process.env,
  platform = process.platform
} = {}) {
  const { pinnedCfgOpts: cfgOpts } = pinConfigDir({ home, env, platform });
  const cfgLock = await acquireProcessLockWithWait(syncConfigLockPath(cfgOpts), { waitMs: 3000 });
  if (!cfgLock) {
    throw new Error('其他窗口正在修改同步配置，请稍后重试解绑。');
  }
  try {
    const res = deleteSyncConfig(cfgOpts);
    // Always bump epoch even if config file did not exist yet, blocking in-flight first-time pairing commits.
    bumpConfigEpoch(cfgOpts);
    return {
      ok: true,
      deleted: res.deleted,
      status: getWorkbenchSyncStatus({ home, env, platform })
    };
  } finally {
    await cfgLock.release();
  }
}

/**
 * In-process background sync loop for the Antigravity MCP server.
 * Runs silently inside the Node MCP process without OS scheduled tasks or console windows.
 */
export function createPluginBackgroundSyncLoop({
  home = homedir(),
  env = process.env,
  platform = process.platform,
  tempDir = tmpdir(),
  fetcher = null,
  initialDelayMs = 8_000,
  tickIntervalMs = 60_000
} = {}) {
  let started = false;
  let stopped = false;
  let syncing = false;
  let initialTimer = null;
  let intervalTimer = null;
  let inFlight = null;
  let nextSyncAtMs = null;
  const loopAbort = new AbortController();

  function computeNextSyncAtMs() {
    try {
      const cfg = readSyncConfig({ home, env, platform });
      if (!cfg || cfg.protocol !== 'ai-workbench' || !cfg.token || cfg.autoSync === false) return null;
      const st = readUploadState({ home, env, platform });
      const base = Number.isFinite(Number(st.lastUploadedAtMs)) ? Number(st.lastUploadedAtMs) : Date.now();
      return base + (cfg.intervalSec || DEFAULT_UPLOAD_INTERVAL_SEC) * 1000;
    } catch {
      return null;
    }
  }

  async function tick({ force = false, quiet = true } = {}) {
    if (stopped) return { ok: false, status: 'stopped', skipped: true };
    if (inFlight) {
      if (!force) return inFlight;
      // For manual forced sync, wait for any in-flight background tick to finish, then execute a fresh forced run.
      await inFlight.catch(() => {});
      if (stopped) return { ok: false, status: 'stopped', skipped: true };
    }
    syncing = true;
    const run = (async () => {
      try {
        const res = await runWorkbenchSyncNow({
          force,
          quiet,
          fetcher,
          signal: loopAbort.signal,
          home,
          env,
          platform,
          tempDir
        });
        nextSyncAtMs = computeNextSyncAtMs();
        return res;
      } catch (err) {
        nextSyncAtMs = computeNextSyncAtMs();
        if (!quiet) throw err;
        return { ok: false, status: 'error', error: sanitizeErrorMessage(err?.message || String(err)) };
      } finally {
        syncing = false;
        if (inFlight === run) inFlight = null;
      }
    })();
    inFlight = run;
    return run;
  }

  function start() {
    if (started || stopped) return;
    started = true;
    nextSyncAtMs = computeNextSyncAtMs();
    const jitter = Math.floor(Math.random() * 4_000);
    initialTimer = setTimeout(() => {
      void tick({ force: false, quiet: true });
    }, Math.max(0, initialDelayMs) + jitter);
    if (typeof initialTimer.unref === 'function') initialTimer.unref();

    intervalTimer = setInterval(() => {
      void tick({ force: false, quiet: true });
    }, Math.max(1_000, tickIntervalMs));
    if (typeof intervalTimer.unref === 'function') intervalTimer.unref();
  }

  function stop() {
    if (stopped) return;
    stopped = true;
    if (initialTimer) clearTimeout(initialTimer);
    if (intervalTimer) clearInterval(intervalTimer);
    initialTimer = null;
    intervalTimer = null;
    try { loopAbort.abort(new Error('插件正在退出')); } catch {}
  }

  async function stopAndDrain(timeoutMs = 350) {
    stop();
    if (!inFlight) return;
    await Promise.race([
      inFlight.catch(() => {}),
      new Promise(resolve => {
        const t = setTimeout(resolve, timeoutMs);
        if (typeof t.unref === 'function') t.unref();
      })
    ]);
  }

  function getRuntimeState() {
    return {
      timerActive: started && !stopped,
      syncing,
      nextSyncAtMs: computeNextSyncAtMs() ?? nextSyncAtMs
    };
  }

  return {
    start,
    stop,
    stopAndDrain,
    signal: loopAbort.signal,
    tick,
    getRuntimeState
  };
}
