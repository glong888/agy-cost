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
export const VALID_SOURCES = new Set(['cli', 'desktop', 'both']);
export const VALID_PRICING_MODES = new Set(['standard', 'promo']);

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
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  if (cleaned) return cleaned;
  const src = String(raw || '').trim();
  if (!src) return fallback;
  return `${fallback}-${createHash('sha256').update(src).digest('hex').slice(0, 8)}`;
}

export function defaultDeviceIdentity({ platform = process.platform } = {}) {
  const host = String(hostname() || 'host').trim();
  const id = normalizeSlug(`${host}-${platform}`, `device-${platform}`);
  return { id, name: host || id };
}

export function maskToken(token) {
  const raw = String(token || '').trim();
  if (!raw) return '(未设置)';
  if (raw.length <= 10) return `${raw.slice(0, 2)}***${raw.slice(-2)}`;
  return `${raw.slice(0, 6)}...${raw.slice(-4)}`;
}

export function validateSyncConfig(raw = {}) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    throw new Error('上报配置必须是 JSON 对象');
  }
  const urlStr = String(raw.serverUrl || '').trim();
  if (!urlStr) throw new Error('必须配置 --server 上报接口地址');
  let parsedUrl;
  try {
    parsedUrl = new URL(urlStr);
  } catch {
    throw new Error(`无效上报 URL: ${urlStr}`);
  }
  if (parsedUrl.protocol !== 'http:' && parsedUrl.protocol !== 'https:') {
    throw new Error(`仅支持 http/https 上报地址: ${urlStr}`);
  }

  const memberName = String(raw.memberName || raw.member || '').trim();
  if (!memberName) throw new Error('必须配置 --member 成员名称');
  const memberId = String(raw.memberId || '').trim() || normalizeSlug(memberName, 'member');

  const defDev = defaultDeviceIdentity();
  const deviceName = String(raw.deviceName || raw.device || defDev.name).trim() || defDev.name;
  const deviceId = String(raw.deviceId || '').trim() || normalizeSlug(deviceName, defDev.id);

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

  return {
    version: 1,
    serverUrl: parsedUrl.toString(),
    token: String(raw.token || '').trim(),
    memberId,
    memberName,
    deviceId,
    deviceName,
    source,
    pricingMode,
    intervalSec: Math.round(intervalSec),
    heartbeatSec: Math.round(heartbeatSec),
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
