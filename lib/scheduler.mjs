/**
 * Cross-platform background schedule registration (`systemd --user`, macOS `launchd`,
 * and Windows 3-tier zero-popup Task Scheduler via `win-scheduler.ps1`).
 * Uses per-user directories only (no sudo / admin elevation required).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { localUsageProxy } from './official-quota.mjs';
import {
  extractServerOrigin,
  readLegacyAgyQuotaSyncMeta,
  resolveCacheDir,
  resolveConfigDir,
  resolveSchedulerDir,
  sanitizeErrorMessage,
  windowsPowerShellExe
} from './sync-config.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const WIN_SCHEDULER_SCRIPT = join(__dirname, 'win-scheduler.ps1');

export const SYSTEMD_SERVICE_NAME = 'agy-cost-upload.service';
export const SYSTEMD_TIMER_NAME = 'agy-cost-upload.timer';
export const LEGACY_AIW_SYSTEMD_SERVICE = 'aiw-agy-quota-sync.service';
export const LEGACY_AIW_SYSTEMD_TIMER = 'aiw-agy-quota-sync.timer';
export const LAUNCHD_LABEL = 'io.github.glong888.agy-cost-upload';
export const WINDOWS_TASK_NAME = 'AgyCostUpload';
export const LEGACY_AIW_WINDOWS_TASK_NAME = 'AIWorkbenchAgyQuotaSync';

function xmlEscape(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function systemdEscapeArg(str) {
  return `"${String(str || '').replace(/%/g, '%%').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function parseHelperJson(raw) {
  const txt = String(raw || '').trim();
  if (!txt) return null;
  try {
    return JSON.parse(txt);
  } catch {
    return null;
  }
}

export function buildSchedulePlan({
  platform = process.platform,
  nodeBin = process.execPath,
  cliPath,
  intervalSec = 300,
  home = homedir(),
  env = process.env,
  electronRunAsNode = Boolean(process.versions?.electron)
} = {}) {
  const interval = Math.max(30, Math.round(Number(intervalSec) || 300));
  const cfgDir = resolveConfigDir({ home, env, platform });
  const cacheDir = resolveCacheDir({ home, env, platform });
  const schedulerDir = resolveSchedulerDir({ home, env, platform });
  const quotaEnv = ['AGY_COST_QUOTA_STATE', 'AGY_COST_AGY_BIN', 'AGY_COST_CLI_USAGE']
    .filter(key => env[key] && !/[\r\n]/.test(env[key])).map(key => [key, env[key]]);
  const proxy = localUsageProxy(env);
  if (proxy) quotaEnv.push(['AGY_COST_LOCAL_HTTPS_PROXY', proxy]);

  if (platform === 'linux') {
    const unitDir = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'systemd', 'user');
    const servicePath = join(unitDir, SYSTEMD_SERVICE_NAME);
    const timerPath = join(unitDir, SYSTEMD_TIMER_NAME);
    const envLines = quotaEnv.map(([key, value]) => `Environment=${systemdEscapeArg(`${key}=${value}`)}`);
    if (env.AGY_COST_CONFIG_DIR) envLines.push(`Environment=${systemdEscapeArg(`AGY_COST_CONFIG_DIR=${cfgDir}`)}`);
    if (env.AGY_COST_CACHE_DIR) envLines.push(`Environment=${systemdEscapeArg(`AGY_COST_CACHE_DIR=${cacheDir}`)}`);
    const serviceContent = [
      '[Unit]',
      'Description=Upload local Antigravity usage spend to team server',
      '',
      '[Service]',
      'Type=oneshot',
      ...envLines,
      `ExecStart=${systemdEscapeArg(nodeBin)} ${systemdEscapeArg(cliPath)} --upload --quiet`,
      ''
    ].join('\n');
    const timerContent = [
      '[Unit]',
      'Description=Periodic Antigravity usage upload timer',
      '',
      '[Timer]',
      'OnBootSec=30s',
      `OnUnitActiveSec=${interval}s`,
      'AccuracySec=5s',
      'Persistent=true',
      '',
      '[Install]',
      'WantedBy=timers.target',
      ''
    ].join('\n');
    return {
      platform,
      kind: 'systemd-user',
      files: [
        { path: servicePath, content: serviceContent },
        { path: timerPath, content: timerContent }
      ],
      cronLine: `*/${Math.max(1, Math.round(interval / 60))} * * * * "${nodeBin}" "${cliPath}" --upload --quiet >/dev/null 2>&1`
    };
  }

  if (platform === 'darwin') {
    const agentsDir = join(home, 'Library', 'LaunchAgents');
    const plistPath = join(agentsDir, `${LAUNCHD_LABEL}.plist`);
    const logOut = join(cacheDir, 'upload.log');
    const customEnvEntries = quotaEnv.flatMap(([key, value]) => [`    <key>${key}</key>`, `    <string>${xmlEscape(value)}</string>`]);
    if (env.AGY_COST_CONFIG_DIR) {
      customEnvEntries.push(`    <key>AGY_COST_CONFIG_DIR</key>`, `    <string>${xmlEscape(cfgDir)}</string>`);
    }
    if (env.AGY_COST_CACHE_DIR) {
      customEnvEntries.push(`    <key>AGY_COST_CACHE_DIR</key>`, `    <string>${xmlEscape(cacheDir)}</string>`);
    }
    const envBlock = customEnvEntries.length > 0
      ? ['  <key>EnvironmentVariables</key>', '  <dict>', ...customEnvEntries, '  </dict>']
      : [];
    const plistContent = [
      '<?xml version="1.0" encoding="UTF-8"?>',
      '<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">',
      '<plist version="1.0">',
      '<dict>',
      '  <key>Label</key>',
      `  <string>${LAUNCHD_LABEL}</string>`,
      '  <key>ProgramArguments</key>',
      '  <array>',
      `    <string>${xmlEscape(nodeBin)}</string>`,
      `    <string>${xmlEscape(cliPath)}</string>`,
      '    <string>--upload</string>',
      '    <string>--quiet</string>',
      '  </array>',
      ...envBlock,
      `  <key>StartInterval</key>`,
      `  <integer>${interval}</integer>`,
      '  <key>RunAtLoad</key>',
      '  <true/>',
      '  <key>StandardOutPath</key>',
      `  <string>${xmlEscape(logOut)}</string>`,
      '  <key>StandardErrorPath</key>',
      `  <string>${xmlEscape(logOut)}</string>`,
      '</dict>',
      '</plist>',
      ''
    ].join('\n');
    return {
      platform,
      kind: 'launchd',
      plistPath,
      files: [{ path: plistPath, content: plistContent }]
    };
  }

  if (platform === 'win32') {
    const minutes = Math.max(1, Math.round(interval / 60));
    return {
      platform,
      kind: 'schtasks',
      engineMode: '3-tier-zero-popup',
      taskName: WINDOWS_TASK_NAME,
      schedulerDir,
      configDir: cfgDir,
      cacheDir,
      nodeBin,
      cliPath,
      electronRunAsNode: Boolean(electronRunAsNode),
      minutes,
      helperScript: WIN_SCHEDULER_SCRIPT,
      quotaEnv,
      // Windows launchers are generated atomically under the exclusive lock inside win-scheduler.ps1.
      files: []
    };
  }

  throw new Error(`暂不支持在当前系统自动安装定时任务: ${platform}`);
}

export function installUploadSchedule({
  platform = process.platform,
  nodeBin = process.execPath,
  cliPath,
  intervalSec = 300,
  home = homedir(),
  env = process.env,
  execFn = execFileSync,
  electronRunAsNode = Boolean(process.versions?.electron)
} = {}) {
  const plan = buildSchedulePlan({ platform, nodeBin, cliPath, intervalSec, home, env, electronRunAsNode });
  const cacheDir = resolveCacheDir({ home, env, platform });
  mkdirSync(cacheDir, { recursive: true });
  for (const f of plan.files) {
    mkdirSync(join(f.path, '..'), { recursive: true });
    writeFileSync(f.path, f.content, 'utf8');
  }

  if (plan.kind === 'systemd-user') {
    try {
      execFn('systemctl', ['--user', 'daemon-reload'], { stdio: 'pipe' });
      execFn('systemctl', ['--user', 'enable', '--now', SYSTEMD_TIMER_NAME], { stdio: 'pipe' });
      return { ok: true, kind: plan.kind, active: true, detail: `已启用 systemd 用户定时器 ${SYSTEMD_TIMER_NAME}` };
    } catch (err) {
      return {
        ok: false,
        kind: plan.kind,
        active: false,
        detail: `已写入 unit 文件，但 systemctl --user 未激活 (${err?.message || err})。也可使用 crontab:\n  ${plan.cronLine}`
      };
    }
  }

  if (plan.kind === 'launchd') {
    try { execFn('launchctl', ['unload', '-w', plan.plistPath], { stdio: 'pipe' }); } catch {}
    execFn('launchctl', ['load', '-w', plan.plistPath], { stdio: 'pipe' });
    return { ok: true, kind: plan.kind, active: true, detail: `已加载 launchd 定时任务 ${plan.plistPath}` };
  }

  if (plan.kind === 'schtasks') {
    const ps = windowsPowerShellExe(env);
    const args = [
      '-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
      '-ExecutionPolicy', 'Bypass',
      '-File', plan.helperScript,
      '-Action', 'install',
      '-TaskName', plan.taskName,
      '-SchedulerDir', plan.schedulerDir,
      '-NodeBin', plan.nodeBin,
      '-CliPath', plan.cliPath,
      '-ConfigDir', plan.configDir,
      '-CacheDir', plan.cacheDir,
      '-IntervalMinutes', String(plan.minutes)
    ];
    if (plan.electronRunAsNode) args.push('-ElectronRunAsNode');
    for (const [key, value] of plan.quotaEnv) args.push(`-${key}`, value);
    const out = execFn(ps, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    const parsed = parseHelperJson(out);
    if (!parsed?.ok) {
      throw new Error('Windows 无窗计划任务注册未返回成功回执');
    }
    const engineLabel = parsed.engine || '3-tier-zero-popup';
    return {
      ok: true,
      kind: plan.kind,
      engine: engineLabel,
      active: true,
      detail: `已注册 Windows 无窗后台计划任务 "${plan.taskName}"（每 ${plan.minutes} 分钟，引擎: ${engineLabel}）`
    };
  }
}

export function uninstallUploadSchedule({
  platform = process.platform,
  home = homedir(),
  env = process.env,
  execFn = execFileSync
} = {}) {
  const plan = buildSchedulePlan({ platform, cliPath: 'cli.mjs', home, env });
  if (plan.kind === 'systemd-user') {
    try { execFn('systemctl', ['--user', 'disable', '--now', SYSTEMD_TIMER_NAME], { stdio: 'pipe' }); } catch {}
    for (const f of plan.files) rmSync(f.path, { force: true });
    try { execFn('systemctl', ['--user', 'daemon-reload'], { stdio: 'pipe' }); } catch {}
    return { ok: true, detail: `已卸载 ${SYSTEMD_TIMER_NAME}` };
  }
  if (plan.kind === 'launchd') {
    try { execFn('launchctl', ['unload', '-w', plan.plistPath], { stdio: 'pipe' }); } catch {}
    rmSync(plan.plistPath, { force: true });
    return { ok: true, detail: `已卸载 ${LAUNCHD_LABEL}` };
  }
  if (plan.kind === 'schtasks') {
    const ps = windowsPowerShellExe(env);
    const out = execFn(
      ps,
      [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
        '-ExecutionPolicy', 'Bypass',
        '-File', plan.helperScript,
        '-Action', 'uninstall',
        '-TaskName', plan.taskName,
        '-SchedulerDir', plan.schedulerDir
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );
    const parsed = parseHelperJson(out);
    if (!parsed?.ok) {
      throw new Error(`卸载计划任务 "${plan.taskName}" 失败`);
    }
    return { ok: true, removed: Boolean(parsed.removed), detail: `已移除计划任务 "${plan.taskName}"` };
  }
}

export function scheduleStatus({
  platform = process.platform,
  home = homedir(),
  env = process.env,
  execFn = execFileSync
} = {}) {
  const plan = buildSchedulePlan({ platform, cliPath: 'cli.mjs', home, env });
  if (plan.kind === 'systemd-user') {
    const filesExist = plan.files.every(f => existsSync(f.path));
    let active = false;
    try {
      const out = execFn('systemctl', ['--user', 'is-active', SYSTEMD_TIMER_NAME], { encoding: 'utf8', stdio: 'pipe' }).trim();
      active = out === 'active';
    } catch {}
    return { kind: plan.kind, installed: filesExist, active };
  }
  if (plan.kind === 'launchd') {
    return { kind: plan.kind, installed: existsSync(plan.plistPath), active: existsSync(plan.plistPath) };
  }
  if (plan.kind === 'schtasks') {
    const ps = windowsPowerShellExe(env);
    const out = execFn(
      ps,
      [
        '-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
        '-ExecutionPolicy', 'Bypass',
        '-File', plan.helperScript,
        '-Action', 'status',
        '-TaskName', plan.taskName,
        '-SchedulerDir', plan.schedulerDir
      ],
      { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true }
    );
    const parsed = parseHelperJson(out);
    if (parsed && typeof parsed.installed === 'boolean') {
      return {
        kind: plan.kind,
        installed: parsed.installed,
        active: Boolean(parsed.active),
        engine: parsed.engine || '',
        needsUpgrade: Boolean(parsed.needsUpgrade)
      };
    }
    throw new Error(`无法查询 Windows 计划任务 "${plan.taskName}" 状态`);
  }
  return { kind: platform, installed: false, active: false };
}

/**
 * Remove legacy `ai-workbench` `agy-quota-sync` scheduled tasks (`AIWorkbenchAgyQuotaSync` on Windows,
 * `aiw-agy-quota-sync.timer` on Linux) after the replacement sync path is verified & active.
 * When `targetOrigin` is specified, only removes the legacy task if the legacy config points to the
 * SAME workbench origin (avoiding disrupting a legacy task syncing to a different self-hosted site).
 */
export function cleanupLegacyAgyQuotaSync({
  platform = process.platform,
  home = homedir(),
  env = process.env,
  targetOrigin = '',
  force = false,
  execFn = execFileSync
} = {}) {
  if (force !== true) {
    const expectedOrigin = targetOrigin ? extractServerOrigin(targetOrigin) : '';
    if (!expectedOrigin) {
      return { removed: false, skippedDifferentOrigin: false, error: null, detail: '' };
    }
    const legacyMeta = readLegacyAgyQuotaSyncMeta({ home, env, platform });
    if (!legacyMeta?.origin) {
      return { removed: false, skippedDifferentOrigin: false, error: null, detail: '' };
    }
    if (legacyMeta.origin !== expectedOrigin) {
      return {
        removed: false,
        skippedDifferentOrigin: true,
        error: null,
        detail: `检测到旧版同步任务指向其他站点（${legacyMeta.origin}），已保留未自动清理`
      };
    }
  }
  if (platform === 'win32') {
    const ps = windowsPowerShellExe(env);
    try {
      const out = execFn(
        ps,
        [
          '-NoLogo', '-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden',
          '-ExecutionPolicy', 'Bypass',
          '-File', WIN_SCHEDULER_SCRIPT,
          '-Action', 'cleanup-legacy'
        ],
        { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true, timeout: 15_000 }
      );
      const parsed = parseHelperJson(out);
      if (!parsed?.ok) {
        return { removed: false, error: '旧任务清理未返回有效回执', detail: '旧任务清理未返回有效回执，请手动检查计划任务 AIWorkbenchAgyQuotaSync' };
      }
      if (parsed.removed) {
        return { removed: true, error: null, detail: `已自动卸载旧版计划任务 "${LEGACY_AIW_WINDOWS_TASK_NAME}"（防双跑）` };
      }
      return { removed: false, error: null, detail: '' };
    } catch (err) {
      const msg = sanitizeErrorMessage(err?.stderr?.toString?.() || err?.message || String(err));
      return { removed: false, error: msg, detail: `旧版计划任务 "${LEGACY_AIW_WINDOWS_TASK_NAME}" 检查/清理失败：${msg}` };
    }
  }

  if (platform === 'linux') {
    const unitDir = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'systemd', 'user');
    const timerPath = join(unitDir, LEGACY_AIW_SYSTEMD_TIMER);
    const servicePath = join(unitDir, LEGACY_AIW_SYSTEMD_SERVICE);
    const hadFiles = existsSync(timerPath) || existsSync(servicePath);
    if (!hadFiles) return { removed: false, error: null, detail: '' };
    try {
      execFn('systemctl', ['--user', 'disable', '--now', LEGACY_AIW_SYSTEMD_TIMER], { stdio: 'pipe', timeout: 15_000 });
    } catch (err) {
      const isTimeout = err?.code === 'ETIMEDOUT' || err?.killed === true;
      if (isTimeout) {
        const msg = sanitizeErrorMessage(err?.message || 'systemctl disable 超时');
        return { removed: false, error: msg, detail: `停用旧版定时器 "${LEGACY_AIW_SYSTEMD_TIMER}" 超时：${msg}` };
      }
      // Fail closed: ONLY continue deleting unit files if `systemctl is-active` explicitly reports inactive/dead/failed.
      let confirmedInactive = false;
      try {
        const activeOut = execFn('systemctl', ['--user', 'is-active', LEGACY_AIW_SYSTEMD_TIMER], { encoding: 'utf8', stdio: 'pipe', timeout: 5_000 }).trim();
        confirmedInactive = ['inactive', 'dead', 'failed'].includes(activeOut);
      } catch (checkErr) {
        const outStr = String(checkErr?.stdout || '').trim();
        confirmedInactive = !checkErr?.killed && checkErr?.code !== 'ETIMEDOUT' && ['inactive', 'dead', 'failed'].includes(outStr);
      }
      if (!confirmedInactive) {
        const msg = sanitizeErrorMessage(err?.stderr?.toString?.() || err?.message || '无法确认旧版定时器已停用');
        return { removed: false, error: msg, detail: `无法确认旧版定时器 "${LEGACY_AIW_SYSTEMD_TIMER}" 已停用，已中止删除 unit 文件：${msg}` };
      }
    }
    try {
      rmSync(timerPath, { force: true });
      rmSync(servicePath, { force: true });
      try { execFn('systemctl', ['--user', 'daemon-reload'], { stdio: 'pipe', timeout: 15_000 }); } catch {}
      return { removed: true, error: null, detail: `已自动停用并清理旧版定时器 "${LEGACY_AIW_SYSTEMD_TIMER}"（防双跑）` };
    } catch (err) {
      const msg = sanitizeErrorMessage(err?.message || String(err));
      return { removed: false, error: msg, detail: `旧版定时器 "${LEGACY_AIW_SYSTEMD_TIMER}" 清理失败：${msg}` };
    }
  }

  return { removed: false, error: null, detail: '' };
}
