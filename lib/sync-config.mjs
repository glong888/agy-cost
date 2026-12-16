/**
 * Local upload/sync configuration and upload state persistence.
 * Stored strictly in the user's config/cache directory outside the git repository.
 * On Windows, Bearer tokens are encrypted at rest via CurrentUser DPAPI and
 * config files are written inside a user-only ACL staging directory using trusted System32 binaries.
 */
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { existsSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { atomicWriteJson } from './atomic-fs.mjs';

export const DEFAULT_WORKBENCH_URL = 'https://ai.ximulong.cn';
export const DEFAULT_UPLOAD_INTERVAL_SEC = 300;
export const DEFAULT_HEARTBEAT_SEC = 1800;
export const DEFAULT_LOOKBACK_DAYS = 8;
export const AIW_REPORT_PATH = '/api/shared-quota/report';
export const AIW_TOKEN_RE = /^aiw_sq_[A-Za-z0-9_-]{43}$/;
export const AIW_DEVICE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const VALID_SOURCES = new Set(['cli', 'desktop', 'both']);
export const VALID_PRICING_MODES = new Set(['standard', 'promo']);
export const VALID_PROTOCOLS = new Set(['ai-workbench', 'generic']);

// Content-addressed in-memory decrypted config cache keyed by `${filePath}:${sha256(rawBytes)}`,
// eliminating cross-process mtime races while avoiding repeated DPAPI spawns on idle 5-minute ticks.
const decryptedConfigCache = new Map();
const MAX_DECRYPT_CACHE_ENTRIES = 32;

export function sanitizeErrorMessage(raw) {
  return String(raw || '')
    .replace(/aiw_sq_[A-Za-z0-9_-]+/g, 'aiw_sq_[REDACTED]')
    .replace(/Bearer\s+\S+/gi, 'Bearer [REDACTED]')
    .slice(0, 260);
}

export function isLoopbackHostname(host = '') {
  const h = String(host || '').trim().toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

/**
 * Walk a POSIX directory path component-by-component in kernel `namei` order so symlinks
 * are expanded BEFORE `..` is applied (unlike `path.resolve` string-folding).
 * When `verifyPrivate` is true, enforces top-down ownership/permission invariants on every
 * ancestor, symlink hop, and the leaf directory, creating missing segments strictly one at a time.
 */
export function resolvePosixDirPath(
  rawDir,
  {
    lstatFn = lstatSync,
    readlinkFn = readlinkSync,
    mkdirFn = mkdirSync,
    createMissing = false,
    verifyPrivate = false,
    maxHops = 20
  } = {}
) {
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  if (verifyPrivate) {
    const rootSt = lstatFn('/');
    if (!rootSt.isDirectory()) {
      throw new Error('根目录异常，拒绝获取同步锁');
    }
  }
  const rawStr = String(rawDir || '');
  const queue = (rawStr.startsWith('/')
    ? rawStr.split('/')
    : [...process.cwd().split('/'), ...rawStr.split('/')]
  ).filter(Boolean);

  let prefix = '/';
  let hops = 0;
  let seenMissing = false;

  while (queue.length > 0) {
    const seg = queue.shift();
    if (seg === '.') continue;
    if (seg === '..') {
      prefix = dirname(prefix);
      continue;
    }

    const next = join(prefix, seg);
    if (seenMissing) {
      prefix = next;
      continue;
    }

    let st;
    try {
      st = lstatFn(next);
    } catch (err) {
      if (err?.code === 'ENOENT') {
        if (queue.includes('..')) {
          throw new Error(`配置目录路径在不存在的目录后包含 ".."，请使用明确的目标路径: ${next}`);
        }
        if (createMissing) {
          try {
            mkdirFn(next, { mode: 0o700 });
          } catch (mkErr) {
            if (mkErr?.code !== 'EEXIST') throw mkErr;
          }
          st = lstatFn(next);
          if (verifyPrivate && st.isSymbolicLink()) {
            throw new Error(`创建配置目录时检测到并发符号链接组件，拒绝获取同步锁: ${next}`);
          }
        } else {
          // Remaining queue has no `..`, so no existing symlink can exist beneath this missing directory.
          seenMissing = true;
          prefix = next;
          continue;
        }
      } else {
        throw err;
      }
    }

    if (st.isSymbolicLink()) {
      if (verifyPrivate && uid !== null && typeof st.uid === 'number' && st.uid !== uid && st.uid !== 0) {
        throw new Error(`配置路径包含不受信任的符号链接组件，拒绝获取同步锁: ${next}`);
      }
      hops += 1;
      if (hops > maxHops) {
        throw new Error(`配置路径符号链接层级过深，拒绝获取同步锁: ${next}`);
      }
      const target = String(readlinkFn(next) || '');
      const targetParts = target.split('/').filter(Boolean);
      if (target.startsWith('/')) {
        prefix = '/';
      }
      queue.unshift(...targetParts);
      continue;
    }

    if (verifyPrivate) {
      if (!st.isDirectory()) {
        throw new Error(`配置路径包含非目录组件，拒绝获取同步锁: ${next}`);
      }
      const writableByOthers = (st.mode & 0o022) !== 0;
      const hasSticky = (st.mode & 0o1000) !== 0;
      if (uid !== null && typeof st.uid === 'number' && st.uid !== uid && st.uid !== 0) {
        throw new Error(`配置目录的祖先目录不属于当前用户或 root，拒绝获取同步锁: ${next}`);
      }
      if (writableByOthers && !hasSticky) {
        const label = queue.length === 0 ? '配置目录权限过宽（组或其他用户可写）' : '配置目录的祖先目录权限过宽且未设置 sticky 位';
        throw new Error(`${label}，拒绝获取同步锁: ${next}`);
      }
    }
    prefix = next;
  }

  if (verifyPrivate) {
    const leafSt = lstatFn(prefix);
    if (!leafSt.isDirectory()) {
      throw new Error(`配置目录不是有效目录，拒绝获取同步锁: ${prefix}`);
    }
    if (uid !== null && typeof leafSt.uid === 'number' && leafSt.uid !== uid) {
      throw new Error(`配置目录不属于当前用户，拒绝获取同步锁: ${prefix}`);
    }
    if ((leafSt.mode & 0o022) !== 0) {
      throw new Error(`配置目录权限过宽（组或其他用户可写），拒绝获取同步锁: ${prefix}`);
    }
  }
  return prefix;
}

export function resolveConfigDir({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  const usePosixNamei = platform !== 'win32' && process.platform !== 'win32';
  if (typeof env.AGY_COST_CONFIG_DIR === 'string' && env.AGY_COST_CONFIG_DIR.trim()) {
    const raw = env.AGY_COST_CONFIG_DIR.trim();
    return usePosixNamei ? resolvePosixDirPath(raw, { createMissing: false, verifyPrivate: false }) : resolve(raw);
  }
  if (platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
    return join(appData, 'agy-cost');
  }
  const xdgConfig = env.XDG_CONFIG_HOME || `${String(home).replace(/\/+$/, '')}/.config`;
  const raw = `${String(xdgConfig).replace(/\/+$/, '')}/agy-cost`;
  return usePosixNamei ? resolvePosixDirPath(raw, { createMissing: false, verifyPrivate: false }) : join(xdgConfig, 'agy-cost');
}

export function resolveCacheDir({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  if (typeof env.AGY_COST_CACHE_DIR === 'string' && env.AGY_COST_CACHE_DIR.trim()) {
    return resolve(env.AGY_COST_CACHE_DIR.trim());
  }
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    return join(localAppData, 'agy-cost', 'cache');
  }
  const xdgData = env.XDG_DATA_HOME || join(home, '.local', 'share');
  const dataRoot = join(xdgData, 'agy-cost');
  if (lstatSync(dataRoot, { throwIfNoEntry: false })?.isSymbolicLink()) return join(xdgData, 'agy-cost-runtime', 'cache');
  return join(dataRoot, 'cache');
}

/**
 * Dedicated per-user directory for Windows scheduled task launchers, intentionally decoupled from
 * user-overridable `AGY_COST_CONFIG_DIR` so task launchers cannot be redirected into a shared folder.
 */
export function resolveSchedulerDir({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  if (platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || join(home, 'AppData', 'Local');
    return join(localAppData, 'agy-cost', 'scheduler');
  }
  return resolveConfigDir({ home, env, platform });
}

export function syncConfigPath(options = {}) {
  return join(resolveConfigDir(options), 'sync.json');
}

export function uploadStatePath(options = {}) {
  return join(resolveCacheDir(options), 'upload-state.json');
}

export function readRawSyncConfigDigest(options = {}) {
  const filePath = resolve(syncConfigPath(options));
  try {
    const bytes = readFileSync(filePath);
    return createHash('sha256').update(bytes).digest('hex');
  } catch (err) {
    if (err?.code === 'ENOENT') return 'missing';
    throw err;
  }
}

export function normalizeSlug(raw, fallback = 'member') {
  const cleaned = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^[-_]+|[-_]+$/g, '')
    .slice(0, 48);
  if (cleaned) return cleaned;
  const src = String(raw || '').trim();
  if (!src) return fallback;
  return `${fallback}-${createHash('sha256').update(src).digest('hex').slice(0, 8)}`;
}

export function sanitizeDeviceId(raw, fallback = 'device') {
  const trimmed = String(raw || '').trim();
  if (AIW_DEVICE_RE.test(trimmed)) return trimmed;
  const slug = normalizeSlug(trimmed, fallback).replace(/^[^a-zA-Z0-9]+/, '');
  if (AIW_DEVICE_RE.test(slug)) return slug;
  const fb = String(fallback || 'device').replace(/[^a-zA-Z0-9._-]+/g, '-').replace(/^[^a-zA-Z0-9]+/, '') || 'device';
  const hash = createHash('sha256').update(trimmed || fb).digest('hex').slice(0, 8);
  return `${fb}-${hash}`.slice(0, 64);
}

export function defaultDeviceIdentity({ platform = process.platform } = {}) {
  const host = String(hostname() || 'host').trim();
  const hostSafe = host
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40) || 'host';
  const prefix = platform === 'win32' ? 'win' : platform === 'darwin' ? 'mac' : 'linux';
  const id = sanitizeDeviceId(`${prefix}-${hostSafe}`, `${prefix}-host`);
  return { id, name: host || id };
}

/**
 * Read non-secret metadata (`workbenchUrl`, `deviceId`) from a legacy `agy-quota-sync` config
 * if present on this machine. Never reads or returns any token fields.
 */
export function readLegacyAgyQuotaSyncMeta({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  const legacyPath = env.AIW_SHARED_QUOTA_CONFIG
    ? resolve(env.AIW_SHARED_QUOTA_CONFIG)
    : (platform === 'win32'
      ? join(env.LOCALAPPDATA || join(home, 'AppData', 'Local'), 'AI Workbench', 'agy-quota-sync', 'config.json')
      : join(env.XDG_CONFIG_HOME || join(home, '.config'), 'ai-workbench', 'agy-quota-sync.json'));
  if (!existsSync(legacyPath)) return null;
  try {
    const raw = JSON.parse(readFileSync(legacyPath, 'utf8'));
    if (!raw || typeof raw !== 'object') return null;
    const origin = extractServerOrigin(raw.workbenchUrl || '');
    const deviceId = typeof raw.deviceId === 'string' && AIW_DEVICE_RE.test(raw.deviceId.trim()) ? raw.deviceId.trim() : '';
    return { path: legacyPath, origin, deviceId };
  } catch {
    return null;
  }
}

export function detectUploadProtocol({ protocol = '', serverUrl = '', token = '' } = {}) {
  const explicit = String(protocol || '').trim().toLowerCase();
  if (explicit) {
    if (!VALID_PROTOCOLS.has(explicit)) {
      throw new Error(`无效上报协议 ${protocol}（仅支持 ai-workbench / generic）`);
    }
    return explicit;
  }
  const tok = String(token || '').trim();
  if (tok.startsWith('aiw_sq_')) return 'ai-workbench';
  const urlStr = String(serverUrl || '').trim();
  if (urlStr) {
    try {
      const parsed = new URL(urlStr);
      const cleanPath = parsed.pathname.replace(/\/+$/, '') || '/';
      if (cleanPath === '/' || cleanPath === AIW_REPORT_PATH) {
        return 'ai-workbench';
      }
    } catch { /* Validated below. */ }
  }
  return 'generic';
}

export function normalizeUploadServerUrl(rawUrl, protocol = 'ai-workbench') {
  const urlStr = String(rawUrl || '').trim();
  if (!urlStr) throw new Error('必须配置 --server 上报接口地址');
  let parsed;
  try {
    parsed = new URL(urlStr);
  } catch {
    throw new Error(`无效上报 URL: ${urlStr}`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`仅支持 http/https 上报地址: ${urlStr}`);
  }
  if (protocol === 'ai-workbench') {
    if (parsed.username || parsed.password) {
      throw new Error('ai-workbench 上报地址不能包含认证信息');
    }
    if (parsed.search || parsed.hash) {
      throw new Error('ai-workbench 上报地址不能包含查询参数或锚点');
    }
    if (parsed.protocol !== 'https:' && !isLoopbackHostname(parsed.hostname)) {
      throw new Error('为保护上传密钥，ai-workbench 模式仅允许 https:// 地址或本机 http://127.0.0.1 / localhost 隧道地址');
    }
    const cleanPath = parsed.pathname.replace(/\/+$/, '') || '/';
    if (cleanPath !== '/' && cleanPath !== AIW_REPORT_PATH) {
      throw new Error(`ai-workbench 上报地址请填站点根地址（如 https://ai.ximulong.cn）或 ${AIW_REPORT_PATH}`);
    }
    return `${parsed.origin}${AIW_REPORT_PATH}`;
  }
  return parsed.toString();
}

export function extractServerOrigin(serverUrl = '') {
  try {
    const parsed = new URL(String(serverUrl || '').trim());
    if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') return '';
    return parsed.origin;
  } catch {
    return '';
  }
}

export function maskToken(token) {
  const raw = String(token || '').trim();
  if (!raw) return '(未设置)';
  if (raw.length <= 10) return `${raw.slice(0, 2)}***${raw.slice(-2)}`;
  return `${raw.slice(0, 6)}...${raw.slice(-4)}`;
}

// Explicit Windows PowerShell 5.1 security module import prevents inherited PS 7 PSModulePath
// from breaking ConvertTo-SecureString / ConvertFrom-SecureString.
const PS_DESKTOP_SECURITY_IMPORT =
  "if (-not $PSVersionTable.ContainsKey('PSEdition') -or $PSVersionTable.PSEdition -eq 'Desktop') { " +
  "$expectedBase = [IO.Path]::GetFullPath((Join-Path $PSHOME 'Modules\\Microsoft.PowerShell.Security')).TrimEnd('\\'); " +
  "$loaded = Get-Module -Name Microsoft.PowerShell.Security; " +
  "$ok = $false; foreach ($m in @($loaded)) { if ($m.ModuleBase -and [IO.Path]::GetFullPath($m.ModuleBase).TrimEnd('\\') -ieq $expectedBase) { $ok = $true } }; " +
  "if (-not $ok) { Import-Module -Name (Join-Path $expectedBase 'Microsoft.PowerShell.Security.psd1') -Global -Force -ErrorAction Stop } }; ";

export function windowsSystemExe(name, env = process.env) {
  const sysRoot = env.SystemRoot || env.WINDIR || 'C:\\Windows';
  return join(sysRoot, 'System32', name);
}

export function windowsPowerShellExe(env = process.env) {
  const sysRoot = env.SystemRoot || env.WINDIR || 'C:\\Windows';
  return join(sysRoot, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
}

function currentWindowsUserSid(env = process.env) {
  const ps = windowsPowerShellExe(env);
  return execFileSync(
    ps,
    ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', '[System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value'],
    { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
  ).trim();
}

export function protectWindowsToken(plainToken, { env = process.env } = {}) {
  const ps = windowsPowerShellExe(env);
  const cmd =
    PS_DESKTOP_SECURITY_IMPORT +
    "$p = [Console]::In.ReadToEnd().Trim(); if (-not $p) { exit 1 }; $s = ConvertTo-SecureString -String $p -AsPlainText -Force; [Console]::Out.Write((ConvertFrom-SecureString $s))";
  const out = execFileSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', cmd], {
    input: String(plainToken || ''),
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  }).trim();
  if (!out) throw new Error('Windows DPAPI 加密上传密钥失败');
  return out;
}

export function unprotectWindowsToken(protectedToken, { env = process.env } = {}) {
  const ps = windowsPowerShellExe(env);
  const cmd =
    PS_DESKTOP_SECURITY_IMPORT +
    "$c = [Console]::In.ReadToEnd().Trim(); if (-not $c) { exit 1 }; $s = ConvertTo-SecureString $c; $b = [System.Runtime.InteropServices.Marshal]::SecureStringToBSTR($s); try { [Console]::Out.Write([System.Runtime.InteropServices.Marshal]::PtrToStringBSTR($b)) } finally { [System.Runtime.InteropServices.Marshal]::ZeroFreeBSTR($b) }";
  const out = execFileSync(ps, ['-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-Command', cmd], {
    input: String(protectedToken || ''),
    encoding: 'utf8',
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true
  }).trim();
  if (!out) throw new Error('Windows DPAPI 解密上传密钥失败');
  return out;
}

function lockWindowsDir(dirPath, env = process.env) {
  const sid = currentWindowsUserSid(env);
  if (!sid) throw new Error('无法获取当前 Windows 账户 SID，无法收紧配置目录权限');
  execFileSync(windowsSystemExe('icacls.exe', env), [dirPath, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, '*S-1-5-18:(OI)(CI)F'], {
    stdio: ['ignore', 'ignore', 'ignore'],
    windowsHide: true
  });
}

function lockWindowsFile(filePath, env = process.env) {
  const sid = currentWindowsUserSid(env);
  if (!sid) throw new Error('无法获取当前 Windows 账户 SID，无法收紧配置文件权限');
  execFileSync(windowsSystemExe('icacls.exe', env), [filePath, '/inheritance:r', '/grant:r', `*${sid}:F`, '*S-1-5-18:F'], {
    stdio: ['ignore', 'ignore', 'ignore'],
    windowsHide: true
  });
}

function writeProtectedWindowsJson(filePath, data, { env = process.env, skipAcl = false } = {}) {
  const dir = dirname(filePath);
  mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (skipAcl) {
    atomicWriteJson(filePath, data, { pretty: true, mode: 0o600, dirMode: 0o700 });
    return;
  }
  const stageDir = join(dir, `.agy-stage-${process.pid}-${randomUUID()}`);
  mkdirSync(stageDir, { mode: 0o700 });
  try {
    lockWindowsDir(stageDir, env);
    const stagedFile = join(stageDir, 'payload.json');
    atomicWriteJson(stagedFile, data, { pretty: true, mode: 0o600, dirMode: 0o700 });
    lockWindowsFile(stagedFile, env);
    const deadline = Date.now() + 1500;
    for (let attempt = 0; ; attempt++) {
      try {
        renameSync(stagedFile, filePath);
        break;
      } catch (err) {
        if (!['EPERM', 'EBUSY', 'EACCES'].includes(err?.code) || Date.now() >= deadline) throw err;
        const waitUntil = Date.now() + Math.min(80, 15 * (attempt + 1));
        while (Date.now() < waitUntil) { /* bounded retry */ }
      }
    }
  } finally {
    try { rmSync(stageDir, { recursive: true, force: true }); } catch {}
  }
}

export function validateSyncConfig(raw = {}, { allowEmptyToken = false } = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('上报配置必须是 JSON 对象');
  }

  const token = String(raw.token || '').trim();
  const protocol = detectUploadProtocol({
    protocol: raw.protocol,
    serverUrl: raw.serverUrl,
    token
  });
  const serverUrl = normalizeUploadServerUrl(raw.serverUrl, protocol);

  if (protocol === 'ai-workbench') {
    if (!token && !allowEmptyToken) {
      throw new Error('ai-workbench 模式必须配置个人上传密钥（在网页端「账户与用量 → Gemini 额度」生成 aiw_sq_...）');
    }
    if (token && !AIW_TOKEN_RE.test(token)) {
      throw new Error('ai-workbench 上传密钥格式无效，应以 aiw_sq_ 开头（共 50 位，请从网页端重新复制）');
    }
  }

  const memberName = String(raw.memberName || raw.member || '').trim();
  if (protocol === 'generic' && !memberName) {
    throw new Error('必须配置 --member 成员名称');
  }
  const memberId = memberName
    ? (String(raw.memberId || '').trim() || normalizeSlug(memberName, 'member'))
    : String(raw.memberId || '').trim();

  const defDev = defaultDeviceIdentity();
  const deviceName = String(raw.deviceName || raw.device || defDev.name).trim() || defDev.name;
  const deviceId = sanitizeDeviceId(raw.deviceId || raw.device || deviceName, defDev.id);

  const source = String(raw.source || 'both').trim().toLowerCase();
  if (!VALID_SOURCES.has(source)) {
    throw new Error(`无效来源 ${source}（仅支持 cli / desktop / both）`);
  }

  const pricingMode = String(raw.pricingMode || 'standard').trim().toLowerCase();
  if (!VALID_PRICING_MODES.has(pricingMode)) {
    throw new Error(`无效计价模式 ${pricingMode}（仅支持 standard / promo）`);
  }

  const intervalSec = raw.intervalSec == null ? DEFAULT_UPLOAD_INTERVAL_SEC : Number(raw.intervalSec);
  if (!Number.isFinite(intervalSec) || intervalSec < 30 || intervalSec > 86400) {
    throw new Error(`无效上报间隔 ${raw.intervalSec}（须在 30~86400 秒之间）`);
  }

  const heartbeatSec = raw.heartbeatSec == null ? DEFAULT_HEARTBEAT_SEC : Number(raw.heartbeatSec);
  if (!Number.isFinite(heartbeatSec) || heartbeatSec < intervalSec || heartbeatSec > 86400 * 7) {
    throw new Error(`无效心跳间隔 ${raw.heartbeatSec}`);
  }

  const lookbackDays = raw.lookbackDays == null ? DEFAULT_LOOKBACK_DAYS : Number(raw.lookbackDays);
  if (!Number.isFinite(lookbackDays) || lookbackDays < 1 || lookbackDays > 30) {
    throw new Error(`无效回溯天数 ${raw.lookbackDays}（须在 1~30 天之间）`);
  }

  const autoSync = raw.autoSync === false ? false : true;

  return {
    version: 1,
    protocol,
    serverUrl,
    token,
    tokenProtected: Boolean(raw.tokenProtected),
    autoSync,
    memberId,
    memberName,
    deviceId,
    deviceName,
    source,
    pricingMode,
    intervalSec: Math.round(intervalSec),
    heartbeatSec: Math.round(heartbeatSec),
    lookbackDays: Math.round(lookbackDays),
    updatedAt: raw.updatedAt || new Date().toISOString()
  };
}

export function clearSyncConfigCache(filePath = '') {
  if (!filePath) {
    decryptedConfigCache.clear();
    return;
  }
  const prefix = `${resolve(filePath)}:`;
  for (const k of decryptedConfigCache.keys()) {
    if (k.startsWith(prefix)) decryptedConfigCache.delete(k);
  }
}

export function readSyncConfig(options = {}) {
  const filePath = resolve(syncConfigPath(options));
  if (!existsSync(filePath)) {
    clearSyncConfigCache(filePath);
    return null;
  }
  const rawBytes = readFileSync(filePath);
  const digest = createHash('sha256').update(rawBytes).digest('hex');
  const cacheKey = `${filePath}:${digest}`;
  const useCustomCrypto = typeof options.unprotectToken === 'function';
  if (!useCustomCrypto && decryptedConfigCache.has(cacheKey)) {
    return { ...decryptedConfigCache.get(cacheKey) };
  }

  const raw = JSON.parse(rawBytes.toString('utf8'));
  const targetPlatform = options.platform ?? process.platform;
  let plainToken = String(raw?.token || '').trim();
  let tokenProtected = false;
  if (raw?.tokenEncrypted) {
    const unprotect = options.unprotectToken || (targetPlatform === 'win32'
      ? (cipher => unprotectWindowsToken(cipher, { env: options.env }))
      : null);
    if (!unprotect) {
      throw new Error('配置中的密钥已使用 Windows DPAPI 加密，当前系统无法解密');
    }
    plainToken = String(unprotect(raw.tokenEncrypted) || '').trim();
    tokenProtected = true;
  }
  const validated = validateSyncConfig({ ...raw, token: plainToken, tokenProtected });
  if (!useCustomCrypto) {
    clearSyncConfigCache(filePath);
    if (decryptedConfigCache.size >= MAX_DECRYPT_CACHE_ENTRIES) {
      decryptedConfigCache.clear();
    }
    decryptedConfigCache.set(cacheKey, { ...validated });
  }
  return validated;
}

export function saveSyncConfig(config, options = {}) {
  const targetPlatform = options.platform ?? process.platform;
  const validated = validateSyncConfig({ ...config, updatedAt: new Date().toISOString() });
  const filePath = resolve(syncConfigPath(options));
  const useWindowsProtection = targetPlatform === 'win32';

  let diskPayload = { ...validated };
  delete diskPayload.tokenProtected;

  if (useWindowsProtection) {
    const protect = options.protectToken || (plain => protectWindowsToken(plain, { env: options.env }));
    if (validated.token) {
      diskPayload.tokenEncrypted = protect(validated.token);
      delete diskPayload.token;
      validated.tokenProtected = true;
    } else {
      delete diskPayload.tokenEncrypted;
      validated.tokenProtected = false;
    }
    writeProtectedWindowsJson(filePath, diskPayload, {
      env: options.env,
      skipAcl: Boolean(options.skipAcl || typeof options.protectToken === 'function')
    });
  } else {
    delete diskPayload.tokenEncrypted;
    validated.tokenProtected = false;
    atomicWriteJson(filePath, diskPayload, { pretty: true, mode: 0o600, dirMode: 0o700 });
  }

  // Always invalidate cache on write instead of caching via a racy post-write stat.
  clearSyncConfigCache(filePath);
  return { path: filePath, config: validated };
}

export function deleteSyncConfig(options = {}) {
  const filePath = resolve(syncConfigPath(options));
  clearSyncConfigCache(filePath);
  if (!existsSync(filePath)) return { deleted: false, path: filePath };
  rmSync(filePath, { force: true });
  return { deleted: true, path: filePath };
}

export function readUploadState(options = {}) {
  const filePath = uploadStatePath(options);
  try {
    if (!existsSync(filePath)) return {};
    const parsed = JSON.parse(readFileSync(filePath, 'utf8'));
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch {
    return {};
  }
}

export function saveUploadState(state, options = {}) {
  const filePath = uploadStatePath(options);
  const safeState = state && typeof state === 'object'
    ? {
        ...state,
        ...(state.lastError ? { lastError: sanitizeErrorMessage(state.lastError) } : {})
      }
    : {};
  atomicWriteJson(filePath, safeState, { pretty: true, mode: 0o600, dirMode: 0o700 });
}
