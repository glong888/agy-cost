/**
 * Safe self-update from the public GitHub repository (`glong888/agy-cost`).
 * Supports git clones (`git pull --ff-only`, aborting cleanly on dirty working trees)
 * as well as archive upgrades for zip-extracted installations without overwriting local user config.
 */
import { execFileSync } from 'node:child_process';
import {
  chmodSync,
  cpSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createProxyFetcher } from './proxy.mjs';

export const DEFAULT_GITHUB_REPO = 'glong888/agy-cost';
export const DEFAULT_BRANCH = 'main';

const MANAGED_FILES = [
  'cli.mjs',
  'check.mjs',
  'interactive.mjs',
  'install-plugin.mjs',
  'check.sh',
  'check-win.bat',
  'query-win.bat',
  'install.sh',
  'install-win.bat',
  'package.json',
  'LICENSE',
  'README.md',
  'README.txt',
  '.gitignore'
];
const MANAGED_DIRS = ['lib', 'docs', 'tests', 'plugin'];
const EXECUTABLE_FILES = ['cli.mjs', 'check.mjs', 'interactive.mjs', 'install-plugin.mjs', 'check.sh', 'install.sh'];

function ensureExecutableModes(rootDir) {
  if (process.platform === 'win32') return;
  for (const name of EXECUTABLE_FILES) {
    const fp = join(rootDir, name);
    try {
      if (existsSync(fp)) chmodSync(fp, 0o755);
    } catch {}
  }
}

function readPackageVersion(rootDir) {
  try {
    return JSON.parse(readFileSync(join(rootDir, 'package.json'), 'utf8')).version || 'unknown';
  } catch {
    return 'unknown';
  }
}

export async function runSelfUpdate({
  rootDir,
  repo = DEFAULT_GITHUB_REPO,
  branch = DEFAULT_BRANCH,
  execFn = execFileSync,
  fetcher = null
} = {}) {
  const isGit = existsSync(join(rootDir, '.git'));

  if (isGit) {
    const runGit = args => execFn('git', args, { cwd: rootDir, encoding: 'utf8', stdio: 'pipe' }).trim();
    const status = runGit(['status', '--porcelain']);
    if (status) {
      return {
        status: 'dirty',
        dirtyFiles: status.split('\n').filter(Boolean),
        message: '本地仓库存在未提交改动，已中止自动拉取以保护你的代码。可先提交后合并:\n  git add -A && git commit -m "local changes" && git pull --rebase && git push'
      };
    }

    const oldHead = runGit(['rev-parse', 'HEAD']);
    runGit(['fetch', 'origin', branch]);
    const remoteHead = runGit(['rev-parse', `origin/${branch}`]);
    if (oldHead === remoteHead) {
      return { status: 'up-to-date', mode: 'git', commit: oldHead.slice(0, 7) };
    }

    try {
      runGit(['pull', '--ff-only', 'origin', branch]);
    } catch {
      return {
        status: 'diverged',
        localCommit: oldHead.slice(0, 7),
        remoteCommit: remoteHead.slice(0, 7),
        message: `本地提交与远端存在分叉，请手动变基合并:\n  git pull --rebase origin ${branch}`
      };
    }

    const newHead = runGit(['rev-parse', 'HEAD']);
    const changes = runGit(['log', '--oneline', `${oldHead}..${newHead}`]);
    ensureExecutableModes(rootDir);
    return {
      status: 'updated',
      mode: 'git',
      from: oldHead.slice(0, 7),
      to: newHead.slice(0, 7),
      version: readPackageVersion(rootDir),
      changes: changes ? changes.split('\n') : []
    };
  }

  // Archive fallback for zip-extracted folders (Windows 10+, macOS, Linux all include `tar`).
  const oldVersion = readPackageVersion(rootDir);
  const doFetch = fetcher || createProxyFetcher();
  const url = `https://codeload.github.com/${repo}/tar.gz/refs/heads/${branch}`;
  const res = await doFetch(url, { signal: AbortSignal.timeout(25_000), timeoutMs: 25_000 });
  if (!res?.ok) {
    throw new Error(`下载 GitHub 更新包失败 (HTTP ${res?.status || 'network'}): ${url}`);
  }
  const buf = Buffer.from(await res.arrayBuffer());
  const tmpDir = mkdtempSync(join(tmpdir(), 'agy-cost-update-'));
  try {
    const tgzPath = join(tmpDir, 'repo.tar.gz');
    const extractDir = join(tmpDir, 'extracted');
    writeFileSync(tgzPath, buf);
    mkdirSync(extractDir, { recursive: true });
    execFn('tar', ['-xzf', tgzPath, '--strip-components=1', '-C', extractDir], { stdio: 'pipe' });

    if (!existsSync(join(extractDir, 'cli.mjs')) || !existsSync(join(extractDir, 'lib'))) {
      throw new Error('更新包结构异常，已取消覆盖');
    }

    for (const file of MANAGED_FILES) {
      const src = join(extractDir, file);
      if (existsSync(src)) cpSync(src, join(rootDir, file), { force: true });
    }
    for (const dir of MANAGED_DIRS) {
      const src = join(extractDir, dir);
      if (existsSync(src)) cpSync(src, join(rootDir, dir), { recursive: true, force: true });
    }
    ensureExecutableModes(rootDir);
    return {
      status: 'updated',
      mode: 'tarball',
      from: oldVersion,
      to: readPackageVersion(rootDir),
      note: `如后续需要直接向 GitHub 推送修改，建议使用 git clone https://github.com/${repo}.git 安装。`
    };
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }
}
