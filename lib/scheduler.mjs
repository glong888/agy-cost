/**
 * Cross-platform background schedule registration (`systemd --user`, macOS `launchd`, Windows `schtasks`).
 * Uses per-user directories only (no sudo / admin elevation required).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { resolveCacheDir, resolveConfigDir } from './sync-config.mjs';

export const SYSTEMD_SERVICE_NAME = 'agy-cost-upload.service';
export const SYSTEMD_TIMER_NAME = 'agy-cost-upload.timer';
export const LAUNCHD_LABEL = 'io.github.glong888.agy-cost-upload';
export const WINDOWS_TASK_NAME = 'AgyCostUpload';

function xmlEscape(str) {
  return String(str || '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function systemdEscapeArg(str) {
  return `"${String(str || '').replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function buildSchedulePlan({
  platform = process.platform,
  nodeBin = process.execPath,
  cliPath,
  intervalSec = 300,
  home = homedir(),
  env = process.env
} = {}) {
  const interval = Math.max(30, Math.round(Number(intervalSec) || 300));
  const cfgDir = resolveConfigDir({ home, env, platform });
  const cacheDir = resolveCacheDir({ home, env, platform });

  if (platform === 'linux') {
    const unitDir = join(env.XDG_CONFIG_HOME || join(home, '.config'), 'systemd', 'user');
    const servicePath = join(unitDir, SYSTEMD_SERVICE_NAME);
    const timerPath = join(unitDir, SYSTEMD_TIMER_NAME);
    const serviceContent = [
      '[Unit]',
      'Description=Upload local Antigravity usage spend to team server',
      '',
      '[Service]',
      'Type=oneshot',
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
    const ps1Path = join(cfgDir, 'upload-hidden.ps1');
    const legacyVbsPath = join(cfgDir, 'upload-hidden.vbs');
    const escPs = str => String(str || '').replace(/'/g, "''");
    const ps1Content = '\uFEFF' + [
      "$ErrorActionPreference = 'SilentlyContinue'",
      `& '${escPs(nodeBin)}' '${escPs(cliPath)}' --upload --quiet`,
      ''
    ].join('\r\n');
    return {
      platform,
      kind: 'schtasks',
      taskName: WINDOWS_TASK_NAME,
      minutes,
      ps1Path,
      legacyVbsPath,
      files: [{ path: ps1Path, content: ps1Content }]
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
  execFn = execFileSync
} = {}) {
  const plan = buildSchedulePlan({ platform, nodeBin, cliPath, intervalSec, home, env });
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
    rmSync(plan.legacyVbsPath, { force: true });
    execFn('schtasks', [
      '/Create', '/F',
      '/SC', 'MINUTE',
      '/MO', String(plan.minutes),
      '/TN', plan.taskName,
      '/TR', `powershell.exe -NoProfile -WindowStyle Hidden -ExecutionPolicy Bypass -File "${plan.ps1Path}"`
    ], { stdio: 'pipe' });
    return { ok: true, kind: plan.kind, active: true, detail: `已注册 Windows 静默计划任务 "${plan.taskName}" (每 ${plan.minutes} 分钟)` };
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
    try { execFn('schtasks', ['/Delete', '/TN', plan.taskName, '/F'], { stdio: 'pipe' }); } catch {}
    rmSync(plan.ps1Path, { force: true });
    rmSync(plan.legacyVbsPath, { force: true });
    return { ok: true, detail: `已移除计划任务 "${plan.taskName}"` };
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
    let active = false;
    try {
      execFn('schtasks', ['/Query', '/TN', plan.taskName], { stdio: 'pipe' });
      active = true;
    } catch {}
    return { kind: plan.kind, installed: active, active };
  }
  return { kind: platform, installed: false, active: false };
}
