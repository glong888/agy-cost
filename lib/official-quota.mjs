// agy 1.5.22+ exposes the account's actual windows without starting a chat.
import { execFile } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, isAbsolute, join } from 'node:path';
import { promisify } from 'node:util';
import { atomicWriteJson } from './atomic-fs.mjs';
import { isLoopbackHostname, resolveCacheDir } from './sync-config.mjs';

// Launchers often run outside the login shell. Persist only a local listener,
// never a proxy password, a remote proxy URL, or the rest of the environment.
export function localUsageProxy(env) {
  try {
    const url = new URL(env.HTTPS_PROXY || env.https_proxy || env.AGY_COST_LOCAL_HTTPS_PROXY);
    if (['http:', 'https:', 'socks5:'].includes(url.protocol) && isLoopbackHostname(url.hostname) &&
        url.port && !url.username && !url.password && !url.search && !url.hash && (!url.pathname || url.pathname === '/')) {
      return `${url.protocol}//${url.host}`;
    }
  } catch { /* No usable loopback proxy. */ }
  return '';
}

function resolveAgy(home, env, platform) {
  const name = platform === 'win32' ? 'agy.exe' : 'agy';
  if (env.AGY_COST_AGY_BIN) return isAbsolute(env.AGY_COST_AGY_BIN) ? env.AGY_COST_AGY_BIN : null;
  const dirs = (env.PATH || env.Path || '').split(delimiter).filter(isAbsolute);
  dirs.push(join(home, '.local', 'bin'), join(home, '.agy', 'bin'));
  if (platform === 'win32' && env.LOCALAPPDATA) dirs.push(join(env.LOCALAPPDATA, 'Programs', 'agy'));
  return dirs.map(dir => join(dir, name)).find(path => existsSync(path));
}

function cachePath(opts) {
  return join(resolveCacheDir(opts), 'official-quota.json');
}

export function recentOfficialQuota(opts) {
  try {
    const data = JSON.parse(readFileSync(cachePath(opts), 'utf8'));
    const age = opts.nowMs - data.sampledAtMs;
    if (age >= 0 && age < 300_000 && data.status === 'ok' && Array.isArray(data.buckets) &&
        data.buckets.every(b => b?.source === 'agy-cli-usage' && b.sampledAtMs === data.sampledAtMs &&
          ['gemini', 'argon'].includes(b.pool) && ['weekly', '5h'].includes(b.window) &&
          (b.remainingFraction === null || Number.isFinite(b.remainingFraction)))) return data;
  } catch { /* No successful local observation yet. */ }
  return null;
}

export async function queryOfficialQuota({ home = homedir(), env = process.env, platform = process.platform,
  nowMs = Date.now(), signal, run = promisify(execFile), timeoutMs = 30_000, source = 'both', force = false,
  cache = true } = {}) {
  if (source === 'desktop' || env.AGY_COST_QUOTA_STATE || env.AGY_COST_CLI_USAGE === '0') return { status: 'disabled' };
  const bin = resolveAgy(home, env, platform);
  if (!bin) return { status: 'unavailable' };
  const opts = { home, env, platform, nowMs };
  const recent = cache && !force && recentOfficialQuota(opts);
  if (recent && nowMs - recent.sampledAtMs < 60_000) return recent;
  try {
    const proxy = !env.HTTPS_PROXY && !env.https_proxy && localUsageProxy(env);
    const { stdout } = await run(bin, ['usage', '--json'], {
      cwd: home, env: proxy ? { ...env, HTTPS_PROXY: proxy } : env,
      windowsHide: true, timeout: timeoutMs, killSignal: 'SIGKILL',
      maxBuffer: 1024 * 1024, signal: signal ?? undefined, encoding: 'utf8'
    });
    const { command } = JSON.parse(stdout);
    if (command?.name !== 'usage' || !Array.isArray(command.data?.groups)) return { status: 'failed' };
    const buckets = [];
    for (const group of command.data.groups) {
      for (const b of Array.isArray(group?.buckets) ? group.buckets : []) {
        if (!b || b.disabled) continue;
        const key = `${group.name || ''} ${b.id || ''}`;
        const pool = /argon/i.test(key) ? 'argon' : /gemini/i.test(key) ? 'gemini' : null;
        if (!pool || !['5h', 'weekly'].includes(b.window)) continue;
        const fraction = b.remaining_fraction;
        const reset = b.reset_time ? Date.parse(b.reset_time)
          : Number.isFinite(b.reset_in_seconds) && b.reset_in_seconds > 0 ? nowMs + b.reset_in_seconds * 1000 : 0;
        buckets.push({ pool, window: b.window, bucketId: `${pool}-${b.window}`,
          remainingFraction: Number.isFinite(fraction) && fraction >= 0 && fraction <= 1 ? fraction : null,
          resetTimeMs: Number.isFinite(reset) ? reset : null, sampledAtMs: nowMs, source: 'agy-cli-usage' });
      }
    }
    const result = { status: 'ok', sampledAtMs: nowMs, buckets };
    if (cache) {
      try { atomicWriteJson(cachePath(opts), result, { mode: 0o600, dirMode: 0o700 }); } catch { /* Optional cache. */ }
    }
    return result;
  } catch (err) {
    if (signal?.aborted) throw err;
    // Command errors can include private output. Only report a bounded diagnostic.
    return { status: err?.code === 'ENOENT' ? 'unavailable' : 'failed' };
  }
}
