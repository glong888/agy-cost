#!/usr/bin/env node
/**
 * Read-only local usage, API-equivalent cost, statusline HUD cache,
 * and team quota sync CLI for Antigravity CLI (`agy`) and Desktop.
 */
import { createInterface } from 'node:readline/promises';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { atomicWriteJson } from './lib/atomic-fs.mjs';
import {
  createExchangeRateStore,
  createPricingStore,
  DEFAULT_CNY_RATE
} from './lib/pricing.mjs';
import {
  installUploadSchedule,
  scheduleStatus,
  uninstallUploadSchedule
} from './lib/scheduler.mjs';
import {
  DEFAULT_LOOKBACK_DAYS,
  DEFAULT_UPLOAD_INTERVAL_SEC,
  defaultDeviceIdentity,
  detectUploadProtocol,
  extractServerOrigin,
  isLoopbackHostname,
  maskToken,
  normalizeUploadServerUrl,
  readSyncConfig,
  readUploadState,
  resolveCacheDir,
  saveSyncConfig,
  syncConfigPath
} from './lib/sync-config.mjs';
import { DEFAULT_GITHUB_REPO, runSelfUpdate } from './lib/updater.mjs';
import { installAntigravityPlugin } from './install-plugin.mjs';
import {
  defaultPluginDataDir,
  resolveRefreshCycle
} from './lib/cycle-state.mjs';
import {
  buildUploadReport,
  runUploadDaemon,
  uploadTeamQuotaReport
} from './lib/uploader.mjs';
import {
  bumpSyncConfigEpoch,
  cleanupVerifiedLegacyTask,
  runWorkbenchSyncNow,
  saveSyncConfigLocked,
  snapshotSyncConfigVersion,
  withSyncConfigLock
} from './lib/workbench-sync.mjs';
import {
  collectUsageEvents,
  parsePoolStartsSpec,
  parseTimeBound,
  quotaPoolOfModel,
  resolveTargets,
  resolveWindow,
  summarizeWindow
} from './lib/usage-core.mjs';

export {
  collectUsageEvents,
  parsePoolStartsSpec,
  parseTimeBound,
  quotaPoolOfModel,
  resolveTargets,
  resolveWindow,
  summarizeWindow
};

const ROOT_DIR = dirname(fileURLToPath(import.meta.url));
export const CLI_VERSION = (() => {
  try {
    return JSON.parse(readFileSync(join(ROOT_DIR, 'package.json'), 'utf8')).version || '1.1.0';
  } catch {
    return '1.1.0';
  }
})();

const HELP_TEXT = `agy-cost v${CLI_VERSION} — Antigravity CLI & Desktop 用量统计与团队额度同步

用法:
  agy-cost [选项]

默认行为（不传时间参数）:
  同时显示「最近 5 小时」与「今天 00:00 至今」两段汇总及今日模型明细

时间范围选项（本地时区，周/5h 刷新统计均按真实刷新时间与官方重置起算）:
  --cycle, --weekly-quota 本轮周刷新周期（按分池刷新时间与官方手动重置起算，不按周一起算）
  --5h-cycle             本轮 5h 刷新周期（按 5h 刷新时间与官方手动重置起算）
  --prev-cycle           上一刷新周期（若本轮发生官方手动重置，自动显示重置前分段）
  --reset-at <时间>      临时指定官方手动重置时间（例: "12-03 10:00"，配合 --cycle 使用）
  --5h                   最近 5 小时（滚动）
  --24h                  最近 24 小时
  --today                今天 00:00 至今
  --yesterday            昨天 00:00 至今日 00:00
  --7d                   最近 7 天（滚动）
  --week                 自然周（周一 00:00 至今，仅兼容旧用法）
  --month                本月 1 日 00:00 至今
  --all                  全部历史记录
  --from <时间>          起始时间，例: "14:00"、"12-02 14:00"、"2026-12-02 14:00"
  --to <时间>            结束时间（缺省为当前时间）

来源与计价选项:
  --sessions             附加按会话（含子代理）明细拆分
  --desktop              改扫桌面端目录 (~/.gemini/antigravity)
  --both                 同时统计 CLI 与桌面端并区分来源
  --source <来源>        指定来源: cli | desktop | both
  --pricing <模式>       standard（默认，同 agy-powertools）| promo
  --refresh-fx           联网刷新实时美元/人民币汇率缓存
  --refresh-pricing      联网刷新官方 API 价表缓存
  --hud <文件路径>       写入状态栏轻量缓存 JSON 并退出
  --start5h <毫秒>       指定本轮 5h 周期起始时间戳
  --startWeek <毫秒>     指定本轮周周期起始时间戳
  --pools <配置>         分模型池周期起点 (pool=s5h,sw;...)

团队额度上报与定时任务:
  --setup-upload         配置团队服务器上报参数（支持交互隐藏粘贴密钥，默认自动适配 AI Workbench）
  --set-server <URL>     仅切换上报地址（跨站点须配 --token；本机隧道迁 HTTPS 可配 --keep-token 显式沿用原密钥）
  --keep-token           配合 --set-server 从本机回环隧道切到公网 HTTPS 时显式确认沿用原密钥
  --server <URL>         配合 --setup-upload 设置站点根地址或完整接口地址
  --token <密钥>         配合 --setup-upload 设置 Bearer Token（也支持 AGY_COST_TOKEN 或 --token-stdin）
  --token-stdin          从标准输入读取 Bearer Token（避免密钥出现在命令行历史）
  --protocol <协议>      上报协议: ai-workbench（默认自动识别）| generic
  --member <名称>        generic 协议下设置成员名（ai-workbench 模式由个人密钥自动绑定成员）
  --device <名称>        配合 --setup-upload 自定义设备标识
  --days <天数>          ai-workbench 模式回溯补传天数（默认 ${DEFAULT_LOOKBACK_DAYS} 天，范围 1~30）
  --interval <秒>        上报间隔秒数（默认 ${DEFAULT_UPLOAD_INTERVAL_SEC} 秒，范围 30~86400）
  --upload               查询官方额度并上传用量（--dry-run 仅读本地缓存，--force 强制刷新）
  --dry-run              仅预览上传 JSON 载荷，不发起网络请求
  --force                忽略短时去重缓存，强制上传一次
  -q, --quiet            静默模式（定时任务断网或 SSH 隧道未开时静默跳过，退出码 0）
  --daemon               前台守护循环定时上报
  --install-schedule     注册系统后台定时上报（systemd / launchd / Windows 静默计划任务）
  --uninstall-schedule   卸载系统后台定时上报
  --schedule-status      查看本地上报配置、最近上传状态与系统定时任务状态

更新与桌面插件:
  --install-plugin       安装或同步 Antigravity 桌面端 UI 插件 (~/.gemini/config/plugins/agy-cost)
  --update               从 GitHub (${DEFAULT_GITHUB_REPO}) 拉取最新版本（保护本地未提交改动与配置）
  --json                 输出 JSON
  -V, --version          显示版本号
  -h, --help             显示帮助
`;

export function parseCliArgs(argv, env = null) {
  const envDefault = String(env?.AGY_COST_DEFAULT_SOURCE || '').trim().toLowerCase();
  const initialSource = ['cli', 'desktop', 'both'].includes(envDefault) ? envDefault : 'cli';
  const opts = {
    preset: '',
    from: '',
    to: '',
    resetAt: '',
    hudPath: '',
    start5hMs: null,
    startWeekMs: null,
    poolsSpec: '',
    sessions: false,
    source: initialSource,
    sourceExplicit: false,
    pricingMode: 'standard',
    pricingExplicit: false,
    refreshFx: false,
    refreshPricing: false,
    setupUpload: false,
    setServerUrl: '',
    keepToken: false,
    upload: false,
    dryRun: false,
    force: false,
    quiet: false,
    daemon: false,
    installSchedule: false,
    uninstallSchedule: false,
    scheduleStatus: false,
    installPlugin: false,
    update: false,
    serverUrl: '',
    protocol: '',
    token: '',
    tokenStdin: false,
    member: '',
    device: '',
    lookbackDays: null,
    intervalSec: null,
    json: false,
    version: false,
    help: false
  };

  const parseEpochArg = (raw, flag) => {
    const n = Number(raw);
    if (!Number.isFinite(n) || n < 0) throw new Error(`无效 ${flag} 时间戳: ${raw}`);
    return n;
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '-h' || arg === '--help') {
      opts.help = true;
    } else if (arg === '-V' || arg === '--version') {
      opts.version = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg === '--sessions') {
      opts.sessions = true;
    } else if (arg === '--refresh-fx') {
      opts.refreshFx = true;
    } else if (arg === '--refresh-pricing') {
      opts.refreshPricing = true;
    } else if (arg === '--desktop') {
      opts.source = 'desktop';
      opts.sourceExplicit = true;
    } else if (arg === '--both') {
      opts.source = 'both';
      opts.sourceExplicit = true;
    } else if (arg === '--cli') {
      opts.source = 'cli';
      opts.sourceExplicit = true;
    } else if (arg === '--setup-upload') {
      opts.setupUpload = true;
    } else if (arg === '--set-server' && i + 1 < argv.length) {
      opts.setServerUrl = argv[++i].trim();
    } else if (arg.startsWith('--set-server=')) {
      opts.setServerUrl = arg.slice(13).trim();
    } else if (arg === '--keep-token') {
      opts.keepToken = true;
    } else if (arg === '--upload') {
      opts.upload = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--quiet' || arg === '-q') {
      opts.quiet = true;
    } else if (arg === '--token-stdin') {
      opts.tokenStdin = true;
    } else if (arg === '--daemon') {
      opts.daemon = true;
    } else if (arg === '--install-schedule') {
      opts.installSchedule = true;
    } else if (arg === '--uninstall-schedule') {
      opts.uninstallSchedule = true;
    } else if (arg === '--schedule-status') {
      opts.scheduleStatus = true;
    } else if (arg === '--install-plugin') {
      opts.installPlugin = true;
    } else if (arg === '--update') {
      opts.update = true;
    } else if (arg === '--cycle' || arg === '--weekly-quota') {
      opts.preset = 'cycle';
    } else if (arg === '--5h-cycle') {
      opts.preset = 'cycle5h';
    } else if (arg === '--prev-cycle') {
      opts.preset = 'prev_cycle';
    } else if (arg === '--reset-at' && i + 1 < argv.length) {
      opts.resetAt = argv[++i];
    } else if (arg.startsWith('--reset-at=')) {
      opts.resetAt = arg.slice(11);
    } else if (['--5h', '--24h', '--today', '--yesterday', '--7d', '--week', '--month', '--all'].includes(arg)) {
      opts.preset = arg.slice(2);
    } else if (arg === '--hud' && i + 1 < argv.length) {
      opts.hudPath = argv[++i];
    } else if (arg.startsWith('--hud=')) {
      opts.hudPath = arg.slice(6);
    } else if (arg === '--start5h' && i + 1 < argv.length) {
      opts.start5hMs = parseEpochArg(argv[++i], '--start5h');
    } else if (arg.startsWith('--start5h=')) {
      opts.start5hMs = parseEpochArg(arg.slice(10), '--start5h');
    } else if (arg === '--startWeek' && i + 1 < argv.length) {
      opts.startWeekMs = parseEpochArg(argv[++i], '--startWeek');
    } else if (arg.startsWith('--startWeek=')) {
      opts.startWeekMs = parseEpochArg(arg.slice(12), '--startWeek');
    } else if (arg === '--pools' && i + 1 < argv.length) {
      opts.poolsSpec = argv[++i];
    } else if (arg.startsWith('--pools=')) {
      opts.poolsSpec = arg.slice(8);
    } else if (arg === '--from' && i + 1 < argv.length) {
      opts.from = argv[++i];
    } else if (arg.startsWith('--from=')) {
      opts.from = arg.slice(7);
    } else if (arg === '--to' && i + 1 < argv.length) {
      opts.to = argv[++i];
    } else if (arg.startsWith('--to=')) {
      opts.to = arg.slice(5);
    } else if (arg === '--source' && i + 1 < argv.length) {
      opts.source = argv[++i].trim().toLowerCase();
      opts.sourceExplicit = true;
    } else if (arg.startsWith('--source=')) {
      opts.source = arg.slice(9).trim().toLowerCase();
      opts.sourceExplicit = true;
    } else if (arg === '--pricing' && i + 1 < argv.length) {
      opts.pricingMode = argv[++i].trim().toLowerCase();
      opts.pricingExplicit = true;
    } else if (arg.startsWith('--pricing=')) {
      opts.pricingMode = arg.slice(10).trim().toLowerCase();
      opts.pricingExplicit = true;
    } else if (arg === '--server' && i + 1 < argv.length) {
      opts.serverUrl = argv[++i].trim();
    } else if (arg.startsWith('--server=')) {
      opts.serverUrl = arg.slice(9).trim();
    } else if (arg === '--protocol' && i + 1 < argv.length) {
      opts.protocol = argv[++i].trim().toLowerCase();
    } else if (arg.startsWith('--protocol=')) {
      opts.protocol = arg.slice(11).trim().toLowerCase();
    } else if (arg === '--token' && i + 1 < argv.length) {
      opts.token = argv[++i].trim();
    } else if (arg.startsWith('--token=')) {
      opts.token = arg.slice(8).trim();
    } else if (arg === '--member' && i + 1 < argv.length) {
      opts.member = argv[++i].trim();
    } else if (arg.startsWith('--member=')) {
      opts.member = arg.slice(9).trim();
    } else if (arg === '--device' && i + 1 < argv.length) {
      opts.device = argv[++i].trim();
    } else if (arg.startsWith('--device=')) {
      opts.device = arg.slice(9).trim();
    } else if (arg === '--days' && i + 1 < argv.length) {
      opts.lookbackDays = Number(argv[++i]);
    } else if (arg.startsWith('--days=')) {
      opts.lookbackDays = Number(arg.slice(7));
    } else if (arg === '--interval' && i + 1 < argv.length) {
      opts.intervalSec = Number(argv[++i]);
    } else if (arg.startsWith('--interval=')) {
      opts.intervalSec = Number(arg.slice(11));
    } else {
      throw new Error(`未知参数: ${arg}（运行 agy-cost --help 查看用法）`);
    }
  }

  if (!['cli', 'desktop', 'both'].includes(opts.source)) {
    throw new Error(`无效 --source 来源: ${opts.source}（仅支持 cli / desktop / both）`);
  }
  if (opts.pricingMode !== 'promo' && opts.pricingMode !== 'standard') {
    throw new Error(`无效 --pricing 模式: ${opts.pricingMode}（仅支持 standard / promo）`);
  }
  if (opts.protocol && opts.protocol !== 'ai-workbench' && opts.protocol !== 'generic') {
    throw new Error(`无效 --protocol 协议: ${opts.protocol}（仅支持 ai-workbench / generic）`);
  }
  return opts;
}

function displayWidth(str) {
  let w = 0;
  for (const ch of String(str || '')) {
    const cp = ch.codePointAt(0);
    w += (cp >= 0x1100 && (
      cp <= 0x115f || cp === 0x2329 || cp === 0x232a ||
      (cp >= 0x2e80 && cp <= 0xa4cf && cp !== 0x303f) ||
      (cp >= 0xac00 && cp <= 0xd7a3) ||
      (cp >= 0xf900 && cp <= 0xfaff) ||
      (cp >= 0xfe10 && cp <= 0xfe6f) ||
      (cp >= 0xff00 && cp <= 0xff60) ||
      (cp >= 0xffe0 && cp <= 0xffe6) ||
      (cp >= 0x20000 && cp <= 0x3fffd)
    )) ? 2 : 1;
  }
  return w;
}

function truncateDisplay(str, maxWidth) {
  let w = 0;
  let out = '';
  for (const ch of String(str || '')) {
    const cw = displayWidth(ch);
    if (w + cw > maxWidth - 1 && out) return out + '…';
    out += ch;
    w += cw;
  }
  return out;
}

function padDisplay(str, targetWidth) {
  const s = String(str || '');
  const pad = targetWidth - displayWidth(s);
  return pad > 0 ? s + ' '.repeat(pad) : s;
}

function fmtLocalTime(ms) {
  const d = new Date(ms);
  const pad = n => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function fmtTok(n) {
  if (!n) return '0';
  if (n >= 1e6) return `${(n / 1e6).toFixed(2)}M`;
  if (n >= 1e3) return `${(n / 1e3).toFixed(1)}K`;
  return String(n);
}

function fmtMoneyPair(usd, cnyRate) {
  const cny = usd * cnyRate;
  return `$${usd.toFixed(usd < 0.01 && usd > 0 ? 4 : 2)} (¥${cny.toFixed(2)})`;
}

function printSummaryBlock(title, summary, cnyRate, { showModels = true, showSessions = false, showSources = false } = {}) {
  const hitStr = summary.cacheHitPercent == null ? '-' : `${summary.cacheHitPercent.toFixed(1)}%`;
  console.log(`\n=== ${title} [${fmtLocalTime(summary.startMs)} ~ ${fmtLocalTime(summary.endMs)}] ===`);
  console.log(
    `请求: ${summary.requests} 次 | 总 Token: ${fmtTok(summary.totalTokens)} ` +
    `(新输入 ${fmtTok(summary.inputTokens)} / 缓存命中 ${fmtTok(summary.cacheReadTokens)} [${hitStr}] / 输出 ${fmtTok(summary.outputTokens)})`
  );
  console.log(`等效费用: ${fmtMoneyPair(summary.costUsd, cnyRate)}`);
  if (summary.unpricedRequests > 0) {
    console.log(`注意: 有 ${summary.unpricedRequests} 条请求为未定价模型，未计入金额`);
  }

  if (showSources && summary.sources.length > 1) {
    console.log('\n按来源:');
    for (const s of summary.sources) {
      const label = s.source === 'desktop' ? '桌面端' : 'CLI (agy)';
      console.log(`  - ${padDisplay(label, 12)} ${String(s.requests).padStart(5)} 次 | ${fmtTok(s.totalTokens).padStart(8)} tok | ${fmtMoneyPair(s.costUsd, cnyRate)}`);
    }
  }

  if (showModels && summary.models.length > 0) {
    console.log('\n按模型:');
    for (const m of summary.models) {
      const mTok = m.inputTokens + m.cacheReadTokens + m.outputTokens;
      console.log(
        `  - ${padDisplay(m.model, 28)} ${String(m.requests).padStart(5)} 次 | ${fmtTok(mTok).padStart(8)} tok | ${fmtMoneyPair(m.costUsd, cnyRate)}`
      );
    }
  }

  if (showSessions && summary.sessions.length > 0) {
    console.log('\n按会话:');
    for (const s of summary.sessions) {
      const sTok = s.inputTokens + s.cacheReadTokens + s.outputTokens;
      const tag = s.isSubagent ? '[子Agent] ' : '';
      const rawTitle = (s.title || '(无标题)').replace(/\s+/g, ' ');
      const titleCol = truncateDisplay(`${tag}${rawTitle}`, 38);
      console.log(
        `  - ${s.conversationId.slice(0, 8)} ${padDisplay(titleCol, 38)} ${String(s.requests).padStart(4)} 次 | ${fmtTok(sTok).padStart(8)} | ${fmtMoneyPair(s.costUsd, cnyRate)}`
      );
    }
  }
}

async function readHiddenToken(promptText) {
  if (!process.stdin.isTTY) {
    const chunks = [];
    for await (const chunk of process.stdin) chunks.push(chunk);
    return Buffer.concat(chunks).toString('utf8').trim();
  }
  process.stderr.write(promptText);
  return new Promise((resolveToken, rejectToken) => {
    const stdin = process.stdin;
    let buf = '';
    const cleanup = () => {
      try { stdin.setRawMode(false); } catch {}
      stdin.pause();
      stdin.removeListener('data', onData);
    };
    const onData = chunk => {
      const text = chunk.toString('utf8');
      for (const ch of text) {
        if (ch === '\u0003') {
          cleanup();
          process.stderr.write('\n');
          rejectToken(new Error('已取消输入'));
          return;
        }
        if (ch === '\r' || ch === '\n') {
          cleanup();
          process.stderr.write('\n');
          resolveToken(buf.trim());
          return;
        }
        if (ch === '\u007f' || ch === '\b') {
          buf = buf.slice(0, -1);
        } else {
          buf += ch;
        }
      }
    };
    stdin.setRawMode(true);
    stdin.resume();
    stdin.on('data', onData);
  });
}

function canReuseExistingToken(existing, nextServerUrl, { nextProtocol = '', allowTunnelSwitch = false } = {}) {
  if (!existing?.token) return false;
  let oldUrl;
  let newUrl;
  try {
    oldUrl = new URL(String(existing.serverUrl || '').trim());
    newUrl = new URL(String(nextServerUrl || '').trim());
  } catch {
    return false;
  }
  if (oldUrl.origin === newUrl.origin) return true;
  if (!allowTunnelSwitch) return false;
  // Strictly allow SSH loopback tunnel (http://127.0.0.1 / localhost / [::1]) -> https:// domain
  // ONLY inside explicit `--set-server` when staying on `ai-workbench` protocol.
  return (
    existing.protocol === 'ai-workbench' &&
    nextProtocol === 'ai-workbench' &&
    oldUrl.protocol === 'http:' &&
    isLoopbackHostname(oldUrl.hostname) &&
    newUrl.protocol === 'https:'
  );
}

async function handleSetupUpload(opts, configOptions) {
  const initialVer = snapshotSyncConfigVersion(configOptions);
  const existing = (() => {
    try { return readSyncConfig(configOptions); } catch { return null; }
  })();

  let serverUrl = opts.serverUrl || existing?.serverUrl || '';
  const explicitToken = String(opts.token || configOptions.env?.AGY_COST_TOKEN || '').trim();
  let token = explicitToken || (canReuseExistingToken(existing, serverUrl) ? existing.token : '');
  let memberName = opts.member || existing?.memberName || '';
  let deviceName = opts.device || existing?.deviceName || '';
  let source = opts.sourceExplicit ? opts.source : (existing?.source || 'both');
  let pricingMode = opts.pricingExplicit ? opts.pricingMode : (existing?.pricingMode || 'standard');
  let intervalSec = opts.intervalSec != null ? opts.intervalSec : (existing?.intervalSec ?? DEFAULT_UPLOAD_INTERVAL_SEC);
  let lookbackDays = opts.lookbackDays != null ? opts.lookbackDays : (existing?.lookbackDays ?? DEFAULT_LOOKBACK_DAYS);
  const explicitProtocol = opts.protocol || '';

  if (opts.tokenStdin) {
    const piped = await readHiddenToken('');
    if (piped) token = piped;
  }

  let protocol = detectUploadProtocol({
    protocol: explicitProtocol,
    serverUrl,
    token
  });
  const missingRequired = !serverUrl
    || (protocol === 'ai-workbench' && !token)
    || (protocol === 'generic' && !memberName);
  const interactive = process.stdin.isTTY && !opts.tokenStdin && (missingRequired || (!opts.serverUrl && !opts.token && !opts.member));

  if (interactive) {
    if (!opts.serverUrl) {
      const rlUrl = createInterface({ input: process.stdin, output: process.stdout });
      try {
        serverUrl = (await rlUrl.question(
          `网站/上报地址（例 https://你的域名 或 http://127.0.0.1:13100）${serverUrl ? ` [${serverUrl}]` : ''}: `
        )).trim() || serverUrl;
      } finally {
        rlUrl.close();
      }
      if (!explicitToken && !canReuseExistingToken(existing, serverUrl)) {
        token = '';
      }
    }

    protocol = detectUploadProtocol({ protocol: explicitProtocol, serverUrl, token });

    if (!explicitToken) {
      const promptMsg = protocol === 'ai-workbench'
        ? `个人上传密钥 (aiw_sq_...，输入不回显${token ? `，直接回车沿用 ${maskToken(token)}` : ''}): `
        : `Bearer Token (输入不回显${token ? `，直接回车沿用 ${maskToken(token)}` : '，可空'}): `;
      const entered = await readHiddenToken(promptMsg);
      if (entered) token = entered;
    }

    protocol = detectUploadProtocol({ protocol: explicitProtocol, serverUrl, token });

    const rlRest = createInterface({ input: process.stdin, output: process.stdout });
    try {
      if (protocol === 'generic' && !opts.member) {
        memberName = (await rlRest.question(`成员名称（例 long / partner）${memberName ? ` [${memberName}]` : ''}: `)).trim() || memberName;
      }
      if (!opts.device) {
        deviceName = (await rlRest.question(`设备标识${deviceName ? ` [${deviceName}]` : ' (回车用默认主机名)'}: `)).trim() || deviceName;
      }
      if (!opts.sourceExplicit) {
        source = ((await rlRest.question(`统计来源 cli/desktop/both [${source}]: `)).trim() || source).toLowerCase();
      }
      if (opts.intervalSec == null) {
        const rawInt = (await rlRest.question(`定时上报间隔秒数 [${intervalSec}]: `)).trim();
        if (rawInt) intervalSec = Number(rawInt);
      }
    } finally {
      rlRest.close();
    }
  }

  const saved = await saveSyncConfigLocked({
    protocol: explicitProtocol || protocol,
    serverUrl,
    token,
    memberName,
    deviceName,
    source,
    pricingMode,
    intervalSec,
    lookbackDays
  }, configOptions, { expectedDigest: initialVer.digest, expectedEpoch: initialVer.epoch });

  console.log(`已保存团队上报配置 -> ${saved.path}`);
  console.log(`  协议: ${saved.config.protocol} | 目标: ${saved.config.serverUrl}`);
  if (saved.config.protocol === 'ai-workbench') {
    console.log(`  设备: ${saved.config.deviceId} | 来源: ${saved.config.source} | 回溯: ${saved.config.lookbackDays} 天 | 间隔: ${saved.config.intervalSec}s | 密钥: ${maskToken(saved.config.token)}`);
  } else {
    console.log(`  成员: ${saved.config.memberName} (${saved.config.memberId}) | 设备: ${saved.config.deviceName} (${saved.config.deviceId})`);
    console.log(`  来源: ${saved.config.source} | 计价: ${saved.config.pricingMode} | 间隔: ${saved.config.intervalSec}s | Token: ${maskToken(saved.config.token)}`);
  }
  console.log('\n下一步:');
  console.log('  1. 测试预览载荷: agy-cost --upload --dry-run');
  console.log('  2. 立即上传一次: agy-cost --upload');
  console.log('  3. 开启后台定时: agy-cost --install-schedule  (或常驻运行 agy-cost --daemon)');
  return saved;
}

export async function main(argv = process.argv.slice(2), { home = homedir(), env = process.env, platform = process.platform, nowMs = Date.now() } = {}) {
  const opts = parseCliArgs(argv, env);
  if (opts.version) {
    console.log(`agy-cost v${CLI_VERSION}`);
    return;
  }
  if (opts.help) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  const configOptions = { home, env, platform };

  if (opts.installPlugin) {
    const res = installAntigravityPlugin({ rootDir: ROOT_DIR, home, env, platform });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else {
      console.log(`已安装 / 同步 Antigravity 插件 -> ${res.destDir}`);
      console.log(`MCP 运行时: ${res.nodeCommand}${res.electronRunAsNode ? ' (ELECTRON_RUN_AS_NODE=1)' : ''}`);
      if (res.legacyCleanup?.removed && res.legacyCleanup.detail) {
        console.log(res.legacyCleanup.detail);
      }
      console.log('打开方式: Antigravity 左侧栏「费用对账」-> 顶部「同步到爱之家」粘贴密钥即可自动同步。');
    }
    return res;
  }

  if (opts.update) {
    const res = await runSelfUpdate({ rootDir: ROOT_DIR });
    const installedPluginDir = join(home, '.gemini', 'config', 'plugins', 'agy-cost');
    if (res.status === 'updated' && existsSync(installedPluginDir) && existsSync(join(ROOT_DIR, 'plugin', 'plugin.json'))) {
      try {
        installAntigravityPlugin({ rootDir: ROOT_DIR, home, env, platform });
        res.pluginSynced = true;
      } catch {}
    }
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.status === 'up-to-date') {
      console.log(`已是最新版本 (${res.commit})`);
    } else if (res.status === 'updated') {
      console.log(`更新成功 (${res.mode}): ${res.from} -> ${res.to}`);
      for (const line of res.changes || []) console.log(`  ${line}`);
      if (res.pluginSynced) console.log(`已自动同步更新 Antigravity 桌面插件 -> ${installedPluginDir}`);
      if (res.note) console.log(res.note);
    } else {
      console.log(res.message);
      if (res.dirtyFiles?.length) {
        for (const f of res.dirtyFiles) console.log(`  M ${f}`);
      }
      process.exitCode = 2;
    }
    return res;
  }

  if (opts.setupUpload) {
    return await handleSetupUpload(opts, configOptions);
  }

  if (opts.setServerUrl) {
    // Perform read-validate-write atomically inside sync-config.lock using the pinned verified config directory.
    const saved = await withSyncConfigLock(configOptions, pinnedConfigOptions => {
      const existing = readSyncConfig(pinnedConfigOptions);
      if (!existing) {
        throw new Error('尚未配置上报参数，请先运行: agy-cost --setup-upload --server <URL>');
      }
      const nextProtocol = opts.protocol || existing.protocol;
      const normalizedNext = normalizeUploadServerUrl(opts.setServerUrl, nextProtocol);
      const explicitTok = String(opts.token || pinnedConfigOptions.env?.AGY_COST_TOKEN || '').trim();
      if (!explicitTok && existing.token && !canReuseExistingToken(existing, normalizedNext, { nextProtocol, allowTunnelSwitch: Boolean(opts.keepToken) })) {
        throw new Error('更换不同站点地址时默认不沿用原密钥；请传入 --token 新密钥（若确认是从本机回环 SSH 隧道迁至同一站点的 HTTPS 域名，可加 --keep-token 显式授权沿用原密钥）。');
      }
      const nextToken = explicitTok || existing.token;
      const res = saveSyncConfig({
        ...existing,
        protocol: nextProtocol,
        serverUrl: normalizedNext,
        token: nextToken
      }, pinnedConfigOptions);
      bumpSyncConfigEpoch(pinnedConfigOptions);
      return res;
    });
    console.log(`上报地址已更新 -> ${saved.config.serverUrl} (协议: ${saved.config.protocol}，原密钥与定时任务已保留)`);
    console.log('可运行 agy-cost --upload 立即验证连通性。');
    return saved;
  }

  if (opts.scheduleStatus) {
    let cfg = null;
    try { cfg = readSyncConfig(configOptions); } catch (e) { cfg = { error: e.message }; }
    const state = readUploadState(configOptions);
    const sched = scheduleStatus(configOptions);
    if (opts.json) {
      console.log(JSON.stringify({
        configPath: syncConfigPath(configOptions),
        config: cfg ? { ...cfg, token: cfg.token ? maskToken(cfg.token) : '' } : null,
        uploadState: state,
        schedule: sched
      }, null, 2));
    } else {
      console.log(`配置文件: ${syncConfigPath(configOptions)}`);
      if (!cfg) console.log('上报配置: 未配置（运行 agy-cost --setup-upload 配置）');
      else if (cfg.error) console.log(`上报配置异常: ${cfg.error}`);
      else if (cfg.protocol === 'ai-workbench') {
        console.log(`上报配置: protocol=ai-workbench, device=${cfg.deviceId}, source=${cfg.source}, days=${cfg.lookbackDays}, interval=${cfg.intervalSec}s, autoSync=${cfg.autoSync !== false}`);
        console.log(`目标地址: ${cfg.serverUrl} | 密钥: ${maskToken(cfg.token)}${cfg.tokenProtected ? ' (DPAPI)' : ''}`);
      } else {
        console.log(`上报配置: protocol=${cfg.protocol}, member=${cfg.memberName} (${cfg.memberId}), device=${cfg.deviceName}, source=${cfg.source}, interval=${cfg.intervalSec}s`);
        console.log(`目标地址: ${cfg.serverUrl} | Token: ${maskToken(cfg.token)}`);
      }
      if (state.lastUploadedAtMs) {
        console.log(`最近上传: ${fmtLocalTime(state.lastUploadedAtMs)} | 状态: ${state.lastStatus}${state.lastError ? ` (${state.lastError})` : ''}`);
        if (state.lastCollection) {
          const c = state.lastCollection;
          console.log(`采集: usage=${c.usage}, CLI=${c.cli}, 5h=${c['5h']}, weekly=${c.weekly}`);
          for (const w of state.lastWindows || []) console.log(`${w.windowKind} ${w.remainingPercent}% ${w.source} ${w.observedAt} ${w.status}`);
          if (state.legacyServer) console.log('网站仅支持旧协议，请升级网站以启用逐窗口确认。');
        }
      } else if (state.lastAttemptAtMs && state.lastError) {
        console.log(`最近尝试: ${fmtLocalTime(state.lastAttemptAtMs)} | 状态: ${state.lastStatus} (${state.lastError})`);
      } else {
        console.log('最近上传: 尚无记录');
      }
      const upgradeHint = sched.needsUpgrade ? '（检测到旧版任务路径/引擎，建议运行 agy-cost --install-schedule 原地升级为无窗私密任务）' : '';
      console.log(`后台定时 (${sched.kind}${sched.engine ? ` / ${sched.engine}` : ''}): ${sched.installed ? (sched.active ? '已启用运行中' : '已写入但未激活') : '未安装'}${upgradeHint}`);
    }
    return;
  }

  if (opts.uninstallSchedule) {
    const res = uninstallUploadSchedule(configOptions);
    console.log(res.detail);
    return res;
  }

  if (opts.installSchedule) {
    const cfg = readSyncConfig(configOptions);
    if (!cfg && !opts.dryRun) {
      throw new Error('请先配置上报参数: agy-cost --setup-upload --server <URL>');
    }
    const res = installUploadSchedule({
      ...configOptions,
      nodeBin: process.execPath,
      cliPath: fileURLToPath(import.meta.url),
      intervalSec: opts.intervalSec || cfg?.intervalSec || DEFAULT_UPLOAD_INTERVAL_SEC
    });
    console.log(res.detail);
    if (res.ok) {
      const legacy = await cleanupVerifiedLegacyTask(configOptions);
      if (legacy.removed && legacy.detail) console.log(legacy.detail);
      else if (legacy.error && legacy.detail) console.warn(`警告: ${legacy.detail}`);
      else if (!legacy.verified && legacy.isAiw) {
        console.log('提示: 同站旧任务暂时保留。新版网站确认 Gemini 双窗口生效或连续两次确认官方仅返回周额度后再迁移。');
      }
    } else {
      process.exitCode = 1;
    }
    return res;
  }

  const cacheDir = resolveCacheDir(configOptions);
  const desktopRootDir = resolveTargets('desktop', { home, env })[0].dir;
  const pluginDataDir = defaultPluginDataDir(desktopRootDir, home);
  const desktopFxDir = join(desktopRootDir, 'plugin_data', 'agy-powertools');
  const pricingStore = createPricingStore(cacheDir, { home, env });
  const pricingPluginStore = createPricingStore(pluginDataDir, { home, env });
  const pricingDesktopStore = createPricingStore(desktopFxDir, { home, env });
  let pricingData = pricingStore.get();
  if (opts.refreshPricing) {
    pricingData = await pricingStore.refresh();
  } else if (pricingData.status !== 'live') {
    const pluginPricing = pricingPluginStore.get();
    if (pluginPricing.status === 'live') pricingData = pluginPricing;
    else {
      const deskPricing = pricingDesktopStore.get();
      if (deskPricing.status === 'live') pricingData = deskPricing;
    }
  }
  const rates = pricingData.rates;

  if (opts.upload || opts.daemon) {
    let cfg = readSyncConfig(configOptions);
    const daemonOverrides = {
      ...(opts.protocol ? { protocol: opts.protocol } : {}),
      ...(opts.sourceExplicit ? { source: opts.source } : {}),
      ...(opts.pricingExplicit ? { pricingMode: opts.pricingMode } : {}),
      ...(opts.intervalSec ? { intervalSec: opts.intervalSec } : {}),
      ...(opts.lookbackDays ? { lookbackDays: opts.lookbackDays } : {}),
      ...(opts.member ? { memberName: opts.member } : {}),
      ...(opts.device ? { deviceId: opts.device, deviceName: opts.device } : {})
    };
    if (!cfg && opts.upload && opts.dryRun) {
      const defDev = defaultDeviceIdentity({ platform });
      const previewUrl = opts.serverUrl || 'http://127.0.0.1:13100/api/shared-quota/report';
      const previewProtocol = detectUploadProtocol({
        protocol: opts.protocol,
        serverUrl: previewUrl,
        token: opts.token
      });
      cfg = {
        version: 1,
        protocol: previewProtocol,
        serverUrl: previewUrl,
        token: opts.token || '',
        memberId: opts.member || 'preview',
        memberName: opts.member || 'preview',
        deviceId: opts.device || defDev.id,
        deviceName: opts.device || defDev.name,
        source: opts.sourceExplicit ? opts.source : 'both',
        pricingMode: opts.pricingMode,
        intervalSec: opts.intervalSec || DEFAULT_UPLOAD_INTERVAL_SEC,
        heartbeatSec: 1800,
        lookbackDays: opts.lookbackDays || DEFAULT_LOOKBACK_DAYS
      };
    } else if (!cfg) {
      if (opts.quiet) return { status: 'unconfigured-skipped' };
      throw new Error('未找到上报配置，请先运行: agy-cost --setup-upload --server <URL>');
    } else {
      cfg = { ...cfg, ...daemonOverrides };
    }

    if (opts.daemon) {
      await runUploadDaemon({
        config: cfg,
        cliVersion: CLI_VERSION,
        configOptions,
        watchDiskConfig: true,
        syncWorkbench: runWorkbenchSyncNow,
        configOverrides: daemonOverrides
      });
      return;
    }

    if (!opts.dryRun && cfg.protocol === 'ai-workbench') {
      const result = await runWorkbenchSyncNow({ ...configOptions, cli: true, nowMs, overrides: daemonOverrides,
        manual: !opts.quiet || opts.force, force: opts.force, quiet: opts.quiet });
      if (opts.json) console.log(JSON.stringify(result, null, 2));
      else if (!opts.quiet) {
        if (result.status === 'uploaded') {
          const c = result.uploadState.lastCollection;
          console.log(`上报成功 (HTTP ${result.httpStatus})：入库 ${result.bucketsStored} 桶，更新 ${result.quotaUpdated} 项额度。用量 ${c.usage}，CLI ${c.cli}，5h ${c['5h']}，周 ${c.weekly}`);
          if (result.uploadState.legacyServer) console.log('网站使用旧协议，仅上传用量和本次实时查询的有效额度。');
        } else console.log(`本次未上传：${result.status}`);
      }
      if (result.status === 'error') process.exitCode = 1;
      return result;
    }
    const built = buildUploadReport({
      config: cfg,
      cliVersion: CLI_VERSION,
      nowMs,
      home,
      env,
      platform,
      start5hMs: opts.start5hMs,
      startWeekMs: opts.startWeekMs,
      lookbackDays: opts.lookbackDays,
      ratesOverride: rates
    });
    const { report, scanStats } = built;
    const res = await uploadTeamQuotaReport({
      config: cfg,
      report,
      cliVersion: CLI_VERSION,
      dryRun: opts.dryRun,
      force: opts.force,
      quiet: opts.quiet,
      nowMs,
      configOptions
    });
    if (opts.json || opts.dryRun) {
      console.log(JSON.stringify(res.status === 'dry-run' ? res.payload : { ...res, scanStats }, null, 2));
    } else if (opts.quiet) {
      return res;
    } else if (res.status === 'offline-skipped') {
      console.log(`跳过上报（服务器暂不可达）: ${res.error}`);
    } else if (res.status === 'skipped-unchanged') {
      console.log(`跳过上报（用量未变化且在心跳间隔内），周=$${report.windows.weekly.costUsd.toFixed(2)}`);
    } else {
      console.log(
        `上报成功 (HTTP ${res.httpStatus}): member=${report.member.name} | 周=$${report.windows.weekly.costUsd.toFixed(2)} ` +
        `(${report.windows.weekly.requests} 次) | 5h=$${report.windows.fiveHour.costUsd.toFixed(2)}`
      );
    }
    return res;
  }

  const fxStoreLocal = createExchangeRateStore(cacheDir, { home, env });
  const fxStorePlugin = createExchangeRateStore(pluginDataDir, { home, env });
  const fxStoreDesktop = createExchangeRateStore(desktopFxDir, { home, env });
  let cnyEntry = fxStoreLocal.get('CNY');
  if (cnyEntry.source === 'fallback') {
    const plug = fxStorePlugin.get('CNY');
    if (plug.source !== 'fallback') cnyEntry = plug;
    else {
      const desk = fxStoreDesktop.get('CNY');
      if (desk.source !== 'fallback') cnyEntry = desk;
    }
  }
  if (opts.refreshFx) {
    cnyEntry = await fxStoreLocal.refresh({ force: true, currency: 'CNY' });
  }
  const cnyRate = Number.isFinite(cnyEntry?.rate) ? cnyEntry.rate : DEFAULT_CNY_RATE;

  const targets = resolveTargets(opts.source, { home, env });
  const desktopDir = desktopRootDir;
  const adHocResetMs = opts.resetAt ? parseTimeBound(opts.resetAt, { nowMs, isEnd: false }) : null;

  if (opts.hudPath) {
    const s5h = Number.isFinite(opts.start5hMs) ? opts.start5hMs : (nowMs - 5 * 3600_000);
    const sWeek = Number.isFinite(opts.startWeekMs) ? opts.startWeekMs : (nowMs - 7 * 86400_000);
    const poolStarts = parsePoolStartsSpec(opts.poolsSpec);
    const hasArgonPool = poolStarts.has('argon');
    const d0 = new Date(nowMs);
    d0.setHours(0, 0, 0, 0);
    const sToday = d0.getTime();
    let minTs = Math.min(s5h, sWeek, sToday);
    for (const ps of poolStarts.values()) {
      if (Number.isFinite(ps.s5h)) minTs = Math.min(minTs, ps.s5h);
      if (Number.isFinite(ps.sWeek)) minTs = Math.min(minTs, ps.sWeek);
    }
    const { events, scanStats } = collectUsageEvents(targets, { minTimestampMs: minTs, maxTimestampMs: nowMs });
    const sum5h = summarizeWindow(events, s5h, nowMs, rates, {
      pricingMode: opts.pricingMode,
      timeField: 'billedAt',
      poolStarts,
      windowKind: '5h',
      hasArgonPool
    });
    const sumWeek = summarizeWindow(events, sWeek, nowMs, rates, {
      pricingMode: opts.pricingMode,
      timeField: 'billedAt',
      poolStarts,
      windowKind: 'weekly',
      hasArgonPool
    });
    const sumToday = summarizeWindow(events, sToday, nowMs, rates, { pricingMode: opts.pricingMode });
    const poolSummary = {};
    const poolKeys = new Set(['gemini', 'claude', ...poolStarts.keys()]);
    for (const pk of poolKeys) {
      const pEvents = events.filter(ev => quotaPoolOfModel(ev.model, hasArgonPool) === pk);
      const pStart = poolStarts.get(pk);
      const p5 = summarizeWindow(pEvents, pStart?.s5h ?? s5h, nowMs, rates, {
        pricingMode: opts.pricingMode,
        timeField: 'billedAt'
      });
      const pw = summarizeWindow(pEvents, pStart?.sWeek ?? sWeek, nowMs, rates, {
        pricingMode: opts.pricingMode,
        timeField: 'billedAt'
      });
      poolSummary[pk] = {
        usd5h: p5.costUsd,
        req5h: p5.requests,
        tok5h: p5.totalTokens,
        usdWeek: pw.costUsd,
        reqWeek: pw.requests,
        tokWeek: pw.totalTokens
      };
    }
    const hudPayload = {
      ts: nowMs / 1000,
      pricingMode: opts.pricingMode,
      s5h,
      sweek: sWeek,
      stoday: sToday,
      cnyRate,
      usd5h: sum5h.costUsd,
      req5h: sum5h.requests,
      tok5h: sum5h.totalTokens,
      usdWeek: sumWeek.costUsd,
      reqWeek: sumWeek.requests,
      tokWeek: sumWeek.totalTokens,
      usdToday: sumToday.costUsd,
      reqToday: sumToday.requests,
      tokToday: sumToday.totalTokens,
      pools: poolSummary,
      scannedDbs: scanStats.scannedDbs,
      totalDbs: scanStats.totalDbs
    };
    atomicWriteJson(opts.hudPath, hudPayload, { pretty: false, mode: 0o600 });
    return hudPayload;
  }

  const hasExplicitRange = Boolean(opts.preset || opts.from || opts.to);

  if (!hasExplicitRange) {
    const cycle5h = resolveRefreshCycle('5h', desktopDir, pluginDataDir, nowMs, null, {
      home, source: opts.source,
      adHocResetMs,
      persistCache: false,
      env
    });
    const winToday = resolveWindow('today', { nowMs });
    const minTs = Math.min(cycle5h.startMs, winToday.startMs);
    const { events, summaryMeta, scanStats } = collectUsageEvents(targets, {
      minTimestampMs: minTs,
      maxTimestampMs: nowMs
    });
    const sum5h = summarizeWindow(events, cycle5h.startMs, nowMs, rates, {
      pricingMode: opts.pricingMode,
      summaryMeta,
      timeField: cycle5h.hasAnchor ? 'billedAt' : 'timestampMs',
      poolStarts: cycle5h.poolStarts,
      windowKind: '5h',
      hasArgonPool: cycle5h.hasArgonPool
    });
    const sumToday = summarizeWindow(events, winToday.startMs, winToday.endMs, rates, { pricingMode: opts.pricingMode, summaryMeta });

    if (opts.json) {
      console.log(JSON.stringify({ source: opts.source, cnyRate, fxSource: cnyEntry.source, cycle5hSource: cycle5h.sourceDesc, scanStats, last5h: sum5h, today: sumToday }, null, 2));
      return;
    }

    const title5h = cycle5h.hasAnchor ? `本轮 5h 刷新 (${cycle5h.sourceDesc})` : '最近 5 小时';
    printSummaryBlock(title5h, sum5h, cnyRate, { showModels: sum5h.requests > 0, showSessions: false, showSources: opts.source === 'both' });
    printSummaryBlock('今天总计', sumToday, cnyRate, { showModels: true, showSessions: opts.sessions, showSources: opts.source === 'both' });
    console.log(`\n扫描数据库: ${scanStats.scannedDbs}/${scanStats.totalDbs} (跳过更早冷库 ${scanStats.skippedColdDbs}) | 汇率: ${cnyRate} (${cnyEntry.source}) | 计价: ${opts.pricingMode}`);
    return;
  }

  if ((opts.preset === 'cycle' || opts.preset === 'cycle5h' || opts.preset === 'prev_cycle') && !opts.from && !opts.to) {
    const wk = opts.preset === 'cycle5h' ? '5h' : 'weekly';
    const cycle = resolveRefreshCycle(wk, desktopDir, pluginDataDir, nowMs, null, {
      home, source: opts.source,
      adHocResetMs,
      persistCache: false,
      env
    });
    const isPrev = opts.preset === 'prev_cycle';
    const rangeStart = isPrev ? cycle.prevWindow.startMs : cycle.startMs;
    const rangeEnd = isPrev ? cycle.prevWindow.endMs : nowMs;
    const label = opts.preset === 'cycle5h'
      ? (cycle.hasAnchor ? '本轮 5h 刷新用量' : '最近 5 小时')
      : isPrev
        ? (cycle.activeResets.length > 0 ? '官方重置前本轮用量（上一分段）' : '上一周刷新周期用量')
        : '本轮周刷新用量';

    const { events, summaryMeta, scanStats } = collectUsageEvents(targets, {
      minTimestampMs: Math.max(0, rangeStart),
      maxTimestampMs: rangeEnd
    });
    const summary = summarizeWindow(events, rangeStart, rangeEnd, rates, {
      pricingMode: opts.pricingMode,
      summaryMeta,
      timeField: cycle.hasAnchor ? 'billedAt' : 'timestampMs',
      poolStarts: isPrev ? null : cycle.poolStarts,
      poolRanges: isPrev ? cycle.prevWindow.poolRanges : null,
      windowKind: wk,
      hasArgonPool: cycle.hasArgonPool
    });

    const cycleDesc = isPrev
      ? `${cycle.prevWindow.reason || '上一刷新周期'} (${cycle.sourceDesc})`
      : cycle.sourceDesc;

    if (opts.json) {
      console.log(JSON.stringify({ label, source: opts.source, cycleSource: cycleDesc, cnyRate, fxSource: cnyEntry.source, scanStats, summary }, null, 2));
      return;
    }

    console.log(`刷新周期来源: ${cycleDesc}`);
    printSummaryBlock(label, summary, cnyRate, { showModels: true, showSessions: opts.sessions, showSources: opts.source === 'both' });
    console.log(`\n扫描数据库: ${scanStats.scannedDbs}/${scanStats.totalDbs} (跳过更早冷库 ${scanStats.skippedColdDbs}) | 汇率: ${cnyRate} (${cnyEntry.source}) | 计价: ${opts.pricingMode}`);
    return;
  }

  const win = resolveWindow(opts.preset, { nowMs, from: opts.from, to: opts.to });
  const { events, summaryMeta, scanStats } = collectUsageEvents(targets, {
    minTimestampMs: win.startMs,
    maxTimestampMs: win.endMs
  });
  const summary = summarizeWindow(events, win.startMs, win.endMs, rates, { pricingMode: opts.pricingMode, summaryMeta });

  if (opts.json) {
    console.log(JSON.stringify({ label: win.label, source: opts.source, cnyRate, fxSource: cnyEntry.source, scanStats, summary }, null, 2));
    return;
  }

  printSummaryBlock(win.label, summary, cnyRate, { showModels: true, showSessions: opts.sessions, showSources: opts.source === 'both' });
  console.log(`\n扫描数据库: ${scanStats.scannedDbs}/${scanStats.totalDbs} (跳过更早冷库 ${scanStats.skippedColdDbs}) | 汇率: ${cnyRate} (${cnyEntry.source}) | 计价: ${opts.pricingMode}`);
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
  main().catch(err => {
    console.error(`错误: ${err?.message || String(err)}`);
    process.exitCode = 1;
  });
}
