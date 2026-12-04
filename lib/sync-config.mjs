/**
 * Local upload/sync configuration and upload state persistence.
 * Stored strictly in the user's config/cache directory outside the git repository.
 */
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { homedir, hostname } from 'node:os';
import { join, resolve } from 'node:path';
import { atomicWriteJson } from './atomic-fs.mjs';

export const DEFAULT_UPLOAD_INTERVAL_SEC = 300;
export const DEFAULT_HEARTBEAT_SEC = 1800;
export const DEFAULT_LOOKBACK_DAYS = 8;
export const AIW_REPORT_PATH = '/api/shared-quota/report';
export const AIW_TOKEN_RE = /^aiw_sq_[A-Za-z0-9_-]{43}$/;
export const AIW_DEVICE_RE = /^[a-zA-Z0-9][a-zA-Z0-9._-]{0,63}$/;
export const VALID_SOURCES = new Set(['cli', 'desktop', 'both']);
export const VALID_PRICING_MODES = new Set(['standard', 'promo']);
export const VALID_PROTOCOLS = new Set(['ai-workbench', 'generic']);

export function isLoopbackHostname(host = '') {
  const h = String(host || '').trim().toLowerCase();
  return h === 'localhost' || h === '127.0.0.1' || h === '::1' || h === '[::1]';
}

export function resolveConfigDir({ home = homedir(), env = process.env, platform = process.platform } = {}) {
  if (typeof env.AGY_COST_CONFIG_DIR === 'string' && env.AGY_COST_CONFIG_DIR.trim()) {
    return resolve(env.AGY_COST_CONFIG_DIR.trim());
  }
  if (platform === 'win32') {
    const appData = env.APPDATA || join(home, 'AppData', 'Roaming');
    return join(appData, 'agy-cost');
  }
  const xdgConfig = env.XDG_CONFIG_HOME || join(home, '.config');
  return join(xdgConfig, 'agy-cost');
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
  return join(xdgData, 'agy-cost', 'cache');
}

export function syncConfigPath(options = {}) {
  return join(resolveConfigDir(options), 'sync.json');
}

export function uploadStatePath(options = {}) {
  return join(resolveCacheDir(options), 'upload-state.json');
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
  const prefix = platform === 'win32' ? 'win' : platform === 'darwin' ? 'mac' : 'linux';
  const id = sanitizeDeviceId(`${prefix}-${normalizeSlug(host, 'host')}`, `${prefix}-host`);
  return { id, name: host || id };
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
      throw new Error(`ai-workbench 上报地址请填站点根地址（如 https://example.com）或 ${AIW_REPORT_PATH}`);
    }
    return `${parsed.origin}${AIW_REPORT_PATH}`;
  }
  return parsed.toString();
}

export function maskToken(token) {
  const raw = String(token || '').trim();
  if (!raw) return '(未设置)';
  if (raw.length <= 10) return `${raw.slice(0, 2)}***${raw.slice(-2)}`;
  return `${raw.slice(0, 6)}...${raw.slice(-4)}`;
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
      throw new Error('ai-workbench 模式必须配置个人上传密钥（在网页端「账户与用量 → 共享额度」生成 aiw_sq_...）');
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

  return {
    version: 1,
    protocol,
    serverUrl,
    token,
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

export function readSyncConfig(options = {}) {
  const filePath = syncConfigPath(options);
  if (!existsSync(filePath)) return null;
  const raw = JSON.parse(readFileSync(filePath, 'utf8'));
  return validateSyncConfig(raw);
}

export function saveSyncConfig(config, options = {}) {
  const validated = validateSyncConfig({ ...config, updatedAt: new Date().toISOString() });
  const filePath = syncConfigPath(options);
  atomicWriteJson(filePath, validated, { pretty: true, mode: 0o600, dirMode: 0o700 });
  return { path: filePath, config: validated };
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
  atomicWriteJson(filePath, state, { pretty: true, mode: 0o600, dirMode: 0o700 });
}
