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
  DEFAULT_UPLOAD_INTERVAL_SEC,
  maskToken,
  readSyncConfig,
  readUploadState,
  resolveCacheDir,
  saveSyncConfig,
  syncConfigPath
} from './lib/sync-config.mjs';
import { DEFAULT_GITHUB_REPO, runSelfUpdate } from './lib/updater.mjs';
import {
  buildTeamQuotaReport,
  runUploadDaemon,
  uploadTeamQuotaReport
} from './lib/uploader.mjs';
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

时间范围选项（本地时区）:
  --5h                   最近 5 小时
  --24h                  最近 24 小时
  --today                今天 00:00 至今
  --yesterday            昨天 00:00 至今日 00:00
  --7d                   最近 7 天
  --week                 本周一 00:00 至今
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
  --setup-upload         配置团队服务器上报参数（支持交互或配 --server/--token/--member）
  --server <URL>         配合 --setup-upload 设置上报接口地址
  --token <密钥>         配合 --setup-upload 设置 Bearer Token
  --member <名称>        配合 --setup-upload 设置成员名（例如 long / partner）
  --device <名称>        配合 --setup-upload 自定义设备名
  --interval <秒>        上报间隔秒数（默认 ${DEFAULT_UPLOAD_INTERVAL_SEC} 秒，范围 30~86400）
  --upload               立即计算并上传本机团队用量快照（可配 --dry-run / --force）
  --dry-run              仅预览上传 JSON 载荷，不发起网络请求
  --force                忽略无变化去重缓存，强制上传一次
  --daemon               前台守护循环定时上报
  --install-schedule     注册系统后台定时上报（systemd / launchd / Windows 计划任务）
  --uninstall-schedule   卸载系统后台定时上报
  --schedule-status      查看本地上报配置、最近上传状态与系统定时任务状态

更新与信息:
  --update               从 GitHub (${DEFAULT_GITHUB_REPO}) 拉取最新版本（保护本地未提交改动与配置）
  --json                 输出 JSON
  -V, --version          显示版本号
  -h, --help             显示帮助
`;

export function parseCliArgs(argv) {
  const opts = {
    preset: '',
    from: '',
    to: '',
    hudPath: '',
    start5hMs: null,
    startWeekMs: null,
    poolsSpec: '',
    sessions: false,
    source: 'cli',
    sourceExplicit: false,
    pricingMode: 'standard',
    pricingExplicit: false,
    refreshFx: false,
    refreshPricing: false,
    setupUpload: false,
    upload: false,
    dryRun: false,
    force: false,
    daemon: false,
    installSchedule: false,
    uninstallSchedule: false,
    scheduleStatus: false,
    update: false,
    serverUrl: '',
    token: '',
    member: '',
    device: '',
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
    } else if (arg === '--upload') {
      opts.upload = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--force') {
      opts.force = true;
    } else if (arg === '--daemon') {
      opts.daemon = true;
    } else if (arg === '--install-schedule') {
      opts.installSchedule = true;
    } else if (arg === '--uninstall-schedule') {
      opts.uninstallSchedule = true;
    } else if (arg === '--schedule-status') {
      opts.scheduleStatus = true;
    } else if (arg === '--update') {
      opts.update = true;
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

async function handleSetupUpload(opts, configOptions) {
  const existing = (() => {
    try { return readSyncConfig(configOptions); } catch { return null; }
  })();

  let serverUrl = opts.serverUrl || existing?.serverUrl || '';
  let token = opts.token || existing?.token || '';
  let memberName = opts.member || existing?.memberName || '';
  let deviceName = opts.device || existing?.deviceName || '';
  let source = opts.sourceExplicit ? opts.source : (existing?.source || 'both');
  let pricingMode = opts.pricingExplicit ? opts.pricingMode : (existing?.pricingMode || 'standard');
  let intervalSec = opts.intervalSec != null ? opts.intervalSec : (existing?.intervalSec ?? DEFAULT_UPLOAD_INTERVAL_SEC);

  const missingRequired = !serverUrl || !memberName;
  if (missingRequired && process.stdin.isTTY) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    try {
      serverUrl = (await rl.question(`上报接口 URL${serverUrl ? ` [${serverUrl}]` : ''}: `)).trim() || serverUrl;
      token = (await rl.question(`Bearer Token${token ? ` [${maskToken(token)}]` : ' (可空)'}: `)).trim() || token;
      memberName = (await rl.question(`成员名称（例 long / partner）${memberName ? ` [${memberName}]` : ''}: `)).trim() || memberName;
      deviceName = (await rl.question(`设备名称${deviceName ? ` [${deviceName}]` : ' (回车用主机名)'}: `)).trim() || deviceName;
      source = ((await rl.question(`统计来源 cli/desktop/both [${source}]: `)).trim() || source).toLowerCase();
      const rawInt = (await rl.question(`定时上报间隔秒数 [${intervalSec}]: `)).trim();
      if (rawInt) intervalSec = Number(rawInt);
    } finally {
      rl.close();
    }
  }

  const saved = saveSyncConfig({
    serverUrl,
    token,
    memberName,
    deviceName,
    source,
    pricingMode,
    intervalSec
  }, configOptions);

  console.log(`已保存团队上报配置 -> ${saved.path}`);
  console.log(`  成员: ${saved.config.memberName} (${saved.config.memberId}) | 设备: ${saved.config.deviceName} (${saved.config.deviceId})`);
  console.log(`  来源: ${saved.config.source} | 计价: ${saved.config.pricingMode} | 间隔: ${saved.config.intervalSec}s | Token: ${maskToken(saved.config.token)}`);
  console.log('\n下一步:');
  console.log('  1. 测试预览载荷: agy-cost --upload --dry-run');
  console.log('  2. 立即上传一次: agy-cost --upload');
  console.log('  3. 开启后台定时: agy-cost --install-schedule  (或常驻运行 agy-cost --daemon)');
  return saved;
}

export async function main(argv = process.argv.slice(2), { home = homedir(), env = process.env, platform = process.platform, nowMs = Date.now() } = {}) {
  const opts = parseCliArgs(argv);
  if (opts.version) {
    console.log(`agy-cost v${CLI_VERSION}`);
    return;
  }
  if (opts.help) {
    process.stdout.write(HELP_TEXT);
    return;
  }

  const configOptions = { home, env, platform };

  if (opts.update) {
    const res = await runSelfUpdate({ rootDir: ROOT_DIR });
    if (opts.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.status === 'up-to-date') {
      console.log(`已是最新版本 (${res.commit})`);
    } else if (res.status === 'updated') {
      console.log(`更新成功 (${res.mode}): ${res.from} -> ${res.to}`);
      for (const line of res.changes || []) console.log(`  ${line}`);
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
      else {
        console.log(`上报配置: member=${cfg.memberName} (${cfg.memberId}), device=${cfg.deviceName}, source=${cfg.source}, interval=${cfg.intervalSec}s`);
        console.log(`目标地址: ${cfg.serverUrl} | Token: ${maskToken(cfg.token)}`);
      }
      if (state.lastUploadedAtMs) {
        console.log(`最近上传: ${fmtLocalTime(state.lastUploadedAtMs)} | 状态: ${state.lastStatus}${state.lastError ? ` (${state.lastError})` : ''}`);
      } else {
        console.log('最近上传: 尚无记录');
      }
      console.log(`后台定时 (${sched.kind}): ${sched.installed ? (sched.active ? '已启用运行中' : '已写入但未激活') : '未安装'}`);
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
      throw new Error('请先配置上报参数: agy-cost --setup-upload --server <URL> --member <名称>');
    }
    const res = installUploadSchedule({
      ...configOptions,
      nodeBin: process.execPath,
      cliPath: fileURLToPath(import.meta.url),
      intervalSec: opts.intervalSec || cfg?.intervalSec || DEFAULT_UPLOAD_INTERVAL_SEC
    });
    console.log(res.detail);
    if (!res.ok) process.exitCode = 1;
    return res;
  }

  const cacheDir = resolveCacheDir(configOptions);
  const desktopFxDir = join(resolveTargets('desktop', { home, env })[0].dir, 'plugin_data', 'agy-powertools');
  const pricingStore = createPricingStore(cacheDir, { home, env });
  const pricingDesktopStore = createPricingStore(desktopFxDir, { home, env });
  let pricingData = pricingStore.get();
  if (opts.refreshPricing) {
    pricingData = await pricingStore.refresh();
  } else if (pricingData.status !== 'live') {
    const deskPricing = pricingDesktopStore.get();
    if (deskPricing.status === 'live') pricingData = deskPricing;
  }
  const rates = pricingData.rates;

  if (opts.upload || opts.daemon) {
    let cfg = readSyncConfig(configOptions);
    if (!cfg && opts.upload && opts.dryRun) {
      cfg = {
        version: 1,
        serverUrl: opts.serverUrl || 'http://127.0.0.1:3100/api/team-quota/antigravity',
        token: opts.token || '',
        memberId: opts.member || 'preview',
        memberName: opts.member || 'preview',
        deviceId: opts.device || 'preview-device',
        deviceName: opts.device || 'preview-device',
        source: opts.sourceExplicit ? opts.source : 'both',
        pricingMode: opts.pricingMode,
        intervalSec: opts.intervalSec || DEFAULT_UPLOAD_INTERVAL_SEC,
        heartbeatSec: 1800
      };
    } else if (!cfg) {
      throw new Error('未找到上报配置，请先运行: agy-cost --setup-upload --server <URL> --member <名称>');
    } else {
      cfg = {
        ...cfg,
        ...(opts.sourceExplicit ? { source: opts.source } : {}),
        ...(opts.pricingExplicit ? { pricingMode: opts.pricingMode } : {}),
        ...(opts.intervalSec ? { intervalSec: opts.intervalSec } : {}),
        ...(opts.member ? { memberName: opts.member } : {}),
        ...(opts.device ? { deviceName: opts.device } : {})
      };
    }

    if (opts.daemon) {
      await runUploadDaemon({ config: cfg, cliVersion: CLI_VERSION, configOptions });
      return;
    }

    const { report, scanStats } = buildTeamQuotaReport({
      config: cfg,
      cliVersion: CLI_VERSION,
      nowMs,
      home,
      env,
      platform,
      start5hMs: opts.start5hMs,
      startWeekMs: opts.startWeekMs,
      ratesOverride: rates
    });
    const res = await uploadTeamQuotaReport({
      config: cfg,
      report,
      dryRun: opts.dryRun,
      force: opts.force,
      nowMs,
      configOptions
    });
    if (opts.json || opts.dryRun) {
      console.log(JSON.stringify(res.status === 'dry-run' ? res.payload : { ...res, scanStats }, null, 2));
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
  const fxStoreDesktop = createExchangeRateStore(desktopFxDir, { home, env });
  let cnyEntry = fxStoreLocal.get('CNY');
  if (cnyEntry.source === 'fallback') {
    const desk = fxStoreDesktop.get('CNY');
    if (desk.source !== 'fallback') cnyEntry = desk;
  }
  if (opts.refreshFx) {
    cnyEntry = await fxStoreLocal.refresh({ force: true, currency: 'CNY' });
  }
  const cnyRate = Number.isFinite(cnyEntry?.rate) ? cnyEntry.rate : DEFAULT_CNY_RATE;

  const targets = resolveTargets(opts.source, { home, env });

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
    const win5h = resolveWindow('5h', { nowMs });
    const winToday = resolveWindow('today', { nowMs });
    const minTs = Math.min(win5h.startMs, winToday.startMs);
    const { events, summaryMeta, scanStats } = collectUsageEvents(targets, {
      minTimestampMs: minTs,
      maxTimestampMs: nowMs
    });
    const sum5h = summarizeWindow(events, win5h.startMs, win5h.endMs, rates, { pricingMode: opts.pricingMode, summaryMeta });
    const sumToday = summarizeWindow(events, winToday.startMs, winToday.endMs, rates, { pricingMode: opts.pricingMode, summaryMeta });

    if (opts.json) {
      console.log(JSON.stringify({ cnyRate, fxSource: cnyEntry.source, scanStats, last5h: sum5h, today: sumToday }, null, 2));
      return;
    }

    printSummaryBlock('最近 5 小时', sum5h, cnyRate, { showModels: sum5h.requests > 0, showSessions: false, showSources: opts.source === 'both' });
    printSummaryBlock('今天总计', sumToday, cnyRate, { showModels: true, showSessions: opts.sessions, showSources: opts.source === 'both' });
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
    console.log(JSON.stringify({ label: win.label, cnyRate, fxSource: cnyEntry.source, scanStats, summary }, null, 2));
    return;
  }

  printSummaryBlock(win.label, summary, cnyRate, { showModels: true, showSessions: opts.sessions, showSources: opts.source === 'both' });
  console.log(`\n扫描数据库: ${scanStats.scannedDbs}/${scanStats.totalDbs} (跳过更早冷库 ${scanStats.skippedColdDbs}) | 汇率: ${cnyRate} (${cnyEntry.source}) | 计价: ${opts.pricingMode}`);
}

const isEntrypoint = (() => {
  if (!process.argv[1]) return false;
  try {
    return resolve(realpathSync(process.argv[1])) === resolve(fileURLToPath(import.meta.url));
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
