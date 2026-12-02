#!/usr/bin/env node
/**
 * Cross-platform Antigravity Desktop UI plugin installer/syncer for `agy-cost`.
 * Copies the prebuilt MCP App (`plugin/`) and shared `lib/` into `~/.gemini/config/plugins/agy-cost`
 * without requiring npm install or touching user preferences (`prefs.json` / `sync.json`).
 */
import { cpSync, existsSync, mkdirSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = dirname(fileURLToPath(import.meta.url));

export function installAntigravityPlugin({ rootDir = ROOT_DIR, home = homedir() } = {}) {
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
  cpSync(join(srcPluginDir, 'mcp_config.json'), join(destDir, 'mcp_config.json'), { force: true });

  return { ok: true, destDir };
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
    const res = installAntigravityPlugin();
    console.log(`已安装 / 同步 Antigravity 桌面端插件 -> ${res.destDir}`);
    console.log('打开方式: Antigravity 左侧栏「费用对账」或右侧面板「+ -> 费用对账」。');
  } catch (err) {
    console.error(`插件安装失败: ${err?.message || String(err)}`);
    process.exitCode = 1;
  }
}
