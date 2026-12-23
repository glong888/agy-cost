#!/usr/bin/env node
/**
 * Cross-platform Antigravity Desktop / CLI UI plugin installer & syncer for `agy-cost`.
 * - Copies the prebuilt MCP App (`plugin/`) and shared `lib/` into `~/.gemini/config/plugins/agy-cost`
 *   without requiring npm install or touching user preferences (`prefs.json` / `sync.json`).
 * - Resolves and atomically writes the verified Node.js / Antigravity `agy-node` runtime into `mcp_config.json`.
 * - Atomically stages zip-extracted installs into a stable app directory (`--stage-app`) so users can
 *   safely delete the downloaded zip folder without breaking CLI commands.
 * - Preserves any active legacy `agy-quota-sync` scheduled task until the new plugin pairing succeeds
 *   (legacy cleanup happens after first verified upload in `configureWorkbenchSync` or `--install-schedule`).
 */
import { randomUUID } from 'node:crypto';
import { cpSync, existsSync, mkdirSync, readFileSync, realpathSync, renameSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson } from './lib/atomic-fs.mjs';
import { localUsageProxy } from './lib/official-quota.mjs';

const ROOT_DIR = dirname(fileURLToPath(import.meta.url));
const APP_STAGE_FILES = [
  'cli.mjs', 'check.mjs', 'interactive.mjs', 'install-plugin.mjs',
  'install-win.bat', 'check-win.bat', 'query-win.bat', 'install.sh', 'check.sh',
  'package.json', 'LICENSE', 'README.md'
];
const APP_STAGE_DIRS = ['lib', 'docs'];
const PLUGIN_SUBDIRS = ['server', 'ui', 'assets', 'skills'];
const REQUIRED_STAGED_FILES = [
  'cli.mjs',
  'check.mjs',
  'interactive.mjs',
  'install-plugin.mjs',
  'package.json',
  join('lib', 'dashboard-engine.mjs'),
  join('lib', 'official-quota.mjs'),
  join('lib', 'workbench-sync.mjs'),
  join('lib', 'scheduler.mjs'),
  join('plugin', 'plugin.json'),
  join('plugin', 'mcp_config.json'),
  join('plugin', 'server', 'engine.mjs'),
  join('plugin', 'server', 'mcp-server.mjs'),
  join('plugin', 'ui', 'app.html'),
  join('plugin', 'assets', 'logo.svg'),
  join('plugin', 'skills', 'agy-cost', 'SKILL.md')
];

export function stageStandaloneApp({ rootDir = ROOT_DIR, targetDir } = {}) {
  if (!targetDir) throw new Error('targetDir is required');
  const srcRoot = resolve(rootDir);
  const dstRoot = resolve(targetDir);
  if (process.platform === 'win32' ? srcRoot.toLowerCase() === dstRoot.toLowerCase() : srcRoot === dstRoot) {
    return { staged: false, appDir: dstRoot };
  }

  const parentDir = dirname(dstRoot);
  const name = basename(dstRoot);
  mkdirSync(parentDir, { recursive: true });

  const suffix = `${process.pid}-${randomUUID().slice(0, 8)}`;
  const stagingDir = join(parentDir, `.${name}.staging-${suffix}`);
  const backupDir = join(parentDir, `.${name}.old-${suffix}`);
  let movedOld = false;
  let swappedNew = false;

  try {
    mkdirSync(stagingDir, { recursive: true });
    for (const f of APP_STAGE_FILES) {
      const src = join(srcRoot, f);
      if (existsSync(src)) cpSync(src, join(stagingDir, f), { force: true });
    }
    for (const d of APP_STAGE_DIRS) {
      const src = join(srcRoot, d);
      if (existsSync(src)) cpSync(src, join(stagingDir, d), { recursive: true, force: true });
    }
    const srcPlugin = join(srcRoot, 'plugin');
    const dstPlugin = join(stagingDir, 'plugin');
    if (existsSync(srcPlugin)) {
      mkdirSync(dstPlugin, { recursive: true });
      for (const f of ['plugin.json', 'mcp_config.json']) {
        const src = join(srcPlugin, f);
        if (existsSync(src)) cpSync(src, join(dstPlugin, f), { force: true });
      }
      for (const d of PLUGIN_SUBDIRS) {
        const src = join(srcPlugin, d);
        if (existsSync(src)) cpSync(src, join(dstPlugin, d), { recursive: true, force: true });
      }
    }

    // Validate staging completeness & parseable MCP template BEFORE touching any existing installation
    for (const reqFile of REQUIRED_STAGED_FILES) {
      if (!existsSync(join(stagingDir, reqFile))) {
        throw new Error(`安装包不完整，缺少必需文件: ${reqFile}`);
      }
    }
    JSON.parse(readFileSync(join(stagingDir, 'plugin', 'mcp_config.json'), 'utf8'));

    if (existsSync(dstRoot)) {
      renameSync(dstRoot, backupDir);
      movedOld = true;
    }
    renameSync(stagingDir, dstRoot);
    swappedNew = true;

    if (movedOld) {
      try { rmSync(backupDir, { recursive: true, force: true }); } catch {}
    }
    return { staged: true, appDir: dstRoot };
  } catch (err) {
    if (movedOld && !swappedNew && existsSync(backupDir) && !existsSync(dstRoot)) {
      try { renameSync(backupDir, dstRoot); } catch {}
    }
    throw err;
  } finally {
    if (!swappedNew) {
      try { rmSync(stagingDir, { recursive: true, force: true }); } catch {}
    }
  }
}

export function buildInstalledMcpConfig(templateConfig, {
  nodeBin = process.execPath,
  env = process.env,
  electronRunAsNode = Boolean(process.versions?.electron)
} = {}) {
  const parsed = templateConfig && typeof templateConfig === 'object'
    ? JSON.parse(JSON.stringify(templateConfig))
    : { mcpServers: {} };
  if (!parsed.mcpServers || typeof parsed.mcpServers !== 'object') {
    parsed.mcpServers = {};
  }
  const tracker = parsed.mcpServers.tracker && typeof parsed.mcpServers.tracker === 'object'
    ? parsed.mcpServers.tracker
    : {
        args: [
          '--no-warnings=ExperimentalWarning',
          '${PLUGIN_ROOT}/server/mcp-server.mjs',
          '--data-dir=${PLUGIN_DATA}'
        ]
      };
  const resolvedCommand = String(nodeBin || 'node').trim() || 'node';
  tracker.command = resolvedCommand;
  const proxy = localUsageProxy(env);
  if (proxy) tracker.env = { ...tracker.env, AGY_COST_LOCAL_HTTPS_PROXY: proxy };
  if (electronRunAsNode) {
    tracker.env = { ...(tracker.env || {}), ELECTRON_RUN_AS_NODE: '1' };
  }
  parsed.mcpServers.tracker = tracker;
  return parsed;
}

export function installAntigravityPlugin({
  rootDir = ROOT_DIR,
  home = homedir(),
  env = process.env,
  nodeBin = process.execPath,
  electronRunAsNode = Boolean(process.versions?.electron)
} = {}) {
  const srcPluginDir = join(rootDir, 'plugin');
  const srcLibDir = join(rootDir, 'lib');
  if (!existsSync(join(srcPluginDir, 'plugin.json')) || !existsSync(join(srcPluginDir, 'ui', 'app.html'))) {
    throw new Error(`未找到插件构建产物: ${srcPluginDir}`);
  }

  const destDir = join(home, '.gemini', 'config', 'plugins', 'agy-cost');
  mkdirSync(join(destDir, 'server'), { recursive: true });
  mkdirSync(join(destDir, 'ui'), { recursive: true });
  mkdirSync(join(destDir, 'lib'), { recursive: true });
  mkdirSync(join(destDir, 'assets'), { recursive: true });
  mkdirSync(join(destDir, 'skills', 'agy-cost'), { recursive: true });

  cpSync(srcLibDir, join(destDir, 'lib'), { recursive: true, force: true });
  cpSync(join(srcPluginDir, 'server'), join(destDir, 'server'), { recursive: true, force: true });
  cpSync(join(srcPluginDir, 'ui'), join(destDir, 'ui'), { recursive: true, force: true });
  cpSync(join(srcPluginDir, 'assets'), join(destDir, 'assets'), { recursive: true, force: true });
  cpSync(join(srcPluginDir, 'skills'), join(destDir, 'skills'), { recursive: true, force: true });
  cpSync(join(srcPluginDir, 'plugin.json'), join(destDir, 'plugin.json'), { force: true });

  const templateMcp = JSON.parse(readFileSync(join(srcPluginDir, 'mcp_config.json'), 'utf8'));
  const installedMcp = buildInstalledMcpConfig(templateMcp, { nodeBin, electronRunAsNode, env });
  // Atomic replacement prevents Antigravity from reading truncated/partial mcp_config.json during reinstalls.
  atomicWriteJson(join(destDir, 'mcp_config.json'), installedMcp, { pretty: true });

  return {
    ok: true,
    destDir,
    nodeCommand: installedMcp.mcpServers.tracker.command,
    electronRunAsNode: Boolean(electronRunAsNode),
    legacyCleanup: { removed: false, error: null, detail: '' }
  };
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    const a = resolve(realpathSync(process.argv[1]));
    const b = resolve(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
})();

if (isEntrypoint) {
  try {
    const stageOnly = process.argv.includes('--stage-only');
    const stageIdx = process.argv.indexOf('--stage-app');
    const stageTarget = stageIdx >= 0 && process.argv[stageIdx + 1] ? process.argv[stageIdx + 1] : '';
    let effectiveRoot = ROOT_DIR;
    if (stageTarget) {
      const staged = stageStandaloneApp({ rootDir: ROOT_DIR, targetDir: stageTarget });
      effectiveRoot = staged.appDir;
      if (staged.staged) {
        console.log(`已部署运行文件到固定目录 -> ${staged.appDir}（安装完成后可放心删除下载包）`);
      }
    }
    if (!stageOnly) {
      const res = installAntigravityPlugin({ rootDir: effectiveRoot });
      console.log(`已安装 / 同步 Antigravity 插件 -> ${res.destDir}`);
      console.log(`MCP 运行时: ${res.nodeCommand}${res.electronRunAsNode ? ' (ELECTRON_RUN_AS_NODE=1)' : ''}`);
      console.log('打开或重启 Antigravity，在「费用对账」顶部粘贴爱之家个人密钥。请核对 agy CLI 已登录同一账号，或选择仅桌面端使用 PowerTools 快照。');
    }
  } catch (err) {
    console.error(`插件安装失败: ${err?.message || String(err)}`);
    process.exitCode = 1;
  }
}
