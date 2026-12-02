#!/usr/bin/env node
/**
 * Interactive Desktop/CLI cost query, official manual reset logger & two-person bill-splitting helper.
 * Shares refresh anchors & official reset ledger with the Antigravity UI plugin `agy-cost`.
 */
import { createInterface } from 'node:readline';
import { stdin as input, stdout as output } from 'node:process';
import { homedir } from 'node:os';
import { main as runCli } from './cli.mjs';
import {
  calibrateRefreshSchedule,
  defaultPluginDataDir,
  fmtLocalTime,
  recordOfficialReset,
  resolveRefreshCycle
} from './lib/cycle-state.mjs';
import { loadPricingAndFx } from './lib/dashboard-engine.mjs';
import {
  collectUsageEvents,
  parseTimeBound,
  resolveTargets,
  resolveWindow,
  summarizeWindow
} from './lib/usage-core.mjs';

function computeLocalCost(mode, { from = '', to = '', source = 'desktop' } = {}) {
  const nowMs = Date.now();
  const home = homedir();
  const env = process.env;
  const targets = resolveTargets(source, { home, env });
  const desktopDir = resolveTargets('desktop', { home, env })[0].dir;
  const dataDir = defaultPluginDataDir(desktopDir, home);
  const { rates, cnyRate } = loadPricingAndFx(dataDir, { home, env });

  if (mode === 'cycle' || mode === 'prev_cycle' || mode === 'cycle5h') {
    const wk = mode === 'cycle5h' ? '5h' : 'weekly';
    const cycle = resolveRefreshCycle(wk, desktopDir, dataDir, nowMs, null, { persistCache: false, env });
    const isPrev = mode === 'prev_cycle';
    const startMs = isPrev ? cycle.prevWindow.startMs : cycle.startMs;
    const endMs = isPrev ? cycle.prevWindow.endMs : nowMs;
    const { events } = collectUsageEvents(targets, { minTimestampMs: Math.max(0, startMs), maxTimestampMs: endMs });
    const summary = summarizeWindow(events, startMs, endMs, rates, {
      pricingMode: 'standard',
      timeField: cycle.hasAnchor ? 'billedAt' : 'timestampMs',
      poolStarts: isPrev ? null : cycle.poolStarts,
      poolRanges: isPrev ? cycle.prevWindow.poolRanges : null,
      windowKind: wk,
      hasArgonPool: cycle.hasArgonPool
    });
    const label = mode === 'cycle5h'
      ? '本轮 5h 刷新'
      : isPrev
        ? (cycle.activeResets.length > 0 ? '官方重置前本轮（上一分段）' : '上一周刷新周期')
        : '本轮周刷新';
    return { label, cycleDesc: cycle.sourceDesc, summary, cnyRate };
  }

  if (mode === 'custom') {
    const startMs = from ? parseTimeBound(from, { nowMs, isEnd: false }) : 0;
    const endMs = to ? parseTimeBound(to, { nowMs, isEnd: true }) : nowMs;
    if (startMs > endMs) throw new Error('起始时间不能晚于结束时间');
    const { events } = collectUsageEvents(targets, { minTimestampMs: startMs, maxTimestampMs: endMs });
    const summary = summarizeWindow(events, startMs, endMs, rates, { pricingMode: 'standard' });
    return { label: '指定时间段', cycleDesc: '', summary, cnyRate };
  }

  const win = resolveWindow(mode, { nowMs });
  const { events } = collectUsageEvents(targets, { minTimestampMs: win.startMs, maxTimestampMs: win.endMs });
  const summary = summarizeWindow(events, win.startMs, win.endMs, rates, { pricingMode: 'standard' });
  return { label: win.label, cycleDesc: '', summary, cnyRate };
}

function createPrompter() {
  const rl = createInterface({ input, output });
  const queue = [];
  const waiters = [];
  let closed = false;

  rl.on('line', line => {
    if (waiters.length > 0) waiters.shift()(line);
    else queue.push(line);
  });
  rl.on('close', () => {
    closed = true;
    while (waiters.length > 0) waiters.shift()(null);
  });

  return {
    async question(prompt) {
      output.write(prompt);
      if (queue.length > 0) {
        const next = queue.shift();
        if (!input.isTTY) output.write(`${next}\n`);
        return next;
      }
      if (closed) return null;
      return new Promise(resolve => waiters.push(resolve));
    },
    close() {
      rl.close();
    }
  };
}

async function runResetOrCalibrate(rl) {
  const home = homedir();
  const desktopDir = resolveTargets('desktop', { home, env: process.env })[0].dir;
  const dataDir = defaultPluginDataDir(desktopDir, home);
  const nowMs = Date.now();

  console.log('\n--- 官方手动重置登记 / 刷新时间校准（与 Antigravity 插件实时同步） ---');
  console.log('  1. 登记一次官方手动重置（立即从重置时刻重新起算）');
  console.log('  2. 校准周刷新时间（按 Antigravity 显示的下次刷新时间或倒计时）');
  console.log('  3. 恢复自动同步 / 缓存刷新时间');
  const rawSub = await rl.question('请选择 [1-3]: ');
  if (rawSub === null) return;
  const sub = rawSub.trim();

  if (sub === '1') {
    const rawAt = await rl.question('官方重置生效时间（留空=现在，例 12-03 10:00 或 2026-12-03 10:00）: ');
    if (rawAt === null) return;
    const at = rawAt.trim();
    const rawScope = await rl.question('受影响模型池: 1=全部  2=仅Gemini  3=仅Claude/GPT [默认1]: ');
    if (rawScope === null) return;
    const scope = rawScope.trim() === '2' ? 'gemini' : rawScope.trim() === '3' ? 'claude' : 'all';
    const rawEff = await rl.question('对下次刷新时间影响: 1=原刷新不变  2=自重置起重算7天  3=指定新刷新时间 [默认1]: ');
    if (rawEff === null) return;
    const scheduleEffect = rawEff.trim() === '2' ? 'shift7d' : rawEff.trim() === '3' ? 'customNext' : 'keep';
    let newNextReset = '';
    let newResetCountdown = '';
    if (scheduleEffect === 'customNext') {
      const rawNext = await rl.question('新的下次刷新时间或倒计时（例 2026-12-10 10:00 或 6天 23小时）: ');
      if (rawNext === null) return;
      const s = rawNext.trim();
      if (/[天日小时分dhm]/i.test(s) && !/^\d{4}[-/]/.test(s)) newResetCountdown = s;
      else newNextReset = s;
    }
    const rawNote = await rl.question('备注（可留空，默认「官方手动重置」）: ');
    if (rawNote === null) return;
    const { event } = recordOfficialReset(dataDir, {
      at,
      scope,
      windowKind: 'weekly',
      scheduleEffect,
      newNextReset,
      newResetCountdown,
      note: rawNote.trim() || '官方手动重置',
      nowMs
    });
    console.log(`已登记官方手动重置：${fmtLocalTime(event.atMs)}（范围: ${scope}），桌面插件与 CLI 已同步生效。`);
  } else if (sub === '2') {
    const rawScope = await rl.question('校准对象: 1=全部统一刷新  2=仅Gemini池  3=仅Claude/GPT池 [默认1]: ');
    if (rawScope === null) return;
    const scope = rawScope.trim() === '2' ? 'gemini' : rawScope.trim() === '3' ? 'claude' : 'all';
    const rawVal = await rl.question('请输入下次刷新时间或距刷新倒计时（例 2026-12-08 14:04 或 5天 16小时）: ');
    if (rawVal === null) return;
    const s = rawVal.trim();
    const isCountdown = /[天日小时分dhm]/i.test(s) && !/^\d{4}[-/]/.test(s);
    const prefs = calibrateRefreshSchedule(dataDir, {
      windowKind: 'weekly',
      scope,
      inputMode: isCountdown ? 'countdown' : 'nextReset',
      value: s,
      mode: 'manual',
      nowMs
    });
    const savedAnchor = prefs.weeklyAnchors?.[scope] || prefs.weeklyAnchors?.all;
    console.log(`已校准下次刷新时间为：${fmtLocalTime(savedAnchor?.resetTimeMs)}（范围: ${scope}），后续将按 7 天自动续推。`);
  } else if (sub === '3') {
    calibrateRefreshSchedule(dataDir, { windowKind: 'weekly', scope: 'all', clear: true, nowMs });
    console.log('已清除手动校准，恢复自动同步 / 缓存刷新时间。');
  }
}

async function runBillSplit(rl, source) {
  console.log('\n--- 两人实际账单分摊换算（按等效美元 $ 占比） ---');
  console.log('选择本机统计范围:');
  console.log('  1. 本轮周刷新（按刷新时间起算，含官方手动重置）');
  console.log('  2. 上一刷新周期 / 官方重置前分段');
  console.log('  3. 今天总计');
  console.log('  4. 自定义起止时间（精确到分钟）');
  const rawChoice = await rl.question('请选择 [1-4，默认 1]: ');
  if (rawChoice === null) return;
  const choice = rawChoice.trim() || '1';

  let res;
  if (choice === '1') res = computeLocalCost('cycle', { source });
  else if (choice === '2') res = computeLocalCost('prev_cycle', { source });
  else if (choice === '3') res = computeLocalCost('today', { source });
  else if (choice === '4') {
    const rawFrom = await rl.question('起始时间（例 14:00 或 2026-12-01 14:04）: ');
    if (rawFrom === null) return;
    const rawTo = await rl.question('结束时间（留空表示现在，例 17:00 或 2026-12-02 20:00）: ');
    if (rawTo === null) return;
    res = computeLocalCost('custom', { from: rawFrom.trim(), to: rawTo.trim(), source });
  } else {
    console.log('无效选项，已返回主菜单。');
    return;
  }

  const mineUsd = res.summary.costUsd;
  console.log(
    `\n本机 (${res.label} [${fmtLocalTime(res.summary.startMs)} ~ ${fmtLocalTime(res.summary.endMs)}]): ` +
    `${res.summary.requests} 次请求 | 等效 $${mineUsd.toFixed(2)}`
  );
  if (res.cycleDesc) console.log(`刷新周期明细: ${res.cycleDesc}`);

  const peerInput = await rl.question('请输入对方 agy-cost 显示的等效美元金额（纯数字，如 48.50）: ');
  if (peerInput === null) return;
  const peerUsd = Number(peerInput.trim().replace(/^\$/, ''));
  if (!Number.isFinite(peerUsd) || peerUsd < 0) {
    console.log('错误: 对方金额必须是 >= 0 的数字。');
    return;
  }

  const totalUsd = mineUsd + peerUsd;
  if (totalUsd <= 0) {
    console.log('两人等效总金额为 $0，无需分摊。');
    return;
  }

  const myShare = mineUsd / totalUsd;
  const peerShare = peerUsd / totalUsd;

  const billInput = await rl.question('请输入本期实际支付总金额（如 200 表示 ¥200，可留空仅看占比）: ');
  if (billInput === null) return;
  const billRaw = billInput.trim();
  const billClean = billRaw.replace(/^[¥$￥]/, '');
  const unit = billRaw.startsWith('$') ? '$' : '¥';
  const actualBill = billClean !== '' ? Number(billClean) : NaN;

  console.log('\n================ 分摊结果（可直接复制发给对方） ================');
  console.log(`统计周期: ${res.label} [${fmtLocalTime(res.summary.startMs)} ~ ${fmtLocalTime(res.summary.endMs)}]`);
  if (res.cycleDesc) console.log(`刷新时间: ${res.cycleDesc}`);
  console.log(`计价口径: agy-cost / standard（美元等效金额）`);
  console.log(`本机 (${source}): $${mineUsd.toFixed(2)} (${(myShare * 100).toFixed(2)}%)`);
  console.log(`对方:          $${peerUsd.toFixed(2)} (${(peerShare * 100).toFixed(2)}%)`);
  console.log(`合计等效:      $${totalUsd.toFixed(2)}`);
  if (Number.isFinite(actualBill) && actualBill > 0) {
    console.log(`实际总账单:    ${unit}${actualBill.toFixed(2)}`);
    console.log(`本机应付:      ${unit}${(actualBill * myShare).toFixed(2)}`);
    console.log(`对方应付:      ${unit}${(actualBill * peerShare).toFixed(2)}`);
  }
  console.log('===============================================================');
}

async function interactive() {
  const rl = createPrompter();
  let source = process.platform === 'win32' ? 'desktop' : 'both';

  try {
    while (true) {
      const sourceText = source === 'desktop' ? '仅桌面端' : source === 'both' ? '桌面端+CLI' : '仅CLI';
      console.log('\n====================================================');
      console.log(`  Antigravity 费用对账工具 [按刷新时间起算 | ${sourceText}]`);
      console.log('====================================================');
      console.log('  1. 本轮周刷新用量（按刷新时间与官方重置起算）');
      console.log('  2. 本轮 5h 刷新 + 今天总计');
      console.log('  3. 上一刷新周期 / 官方重置前分段');
      console.log('  4. 今天 / 昨天总计（附按会话明细）');
      console.log('  5. 自定义精确时间段查询（支持小时:分钟）');
      console.log('  6. 登记官方手动重置 / 校准刷新时间');
      console.log('  7. 两人实际账单分摊换算（按等效 $ 占比）');
      console.log('  8. 切换统计来源（仅桌面端 / 桌面端+CLI / 仅CLI）');
      console.log('  0. 退出');

      const rawAns = await rl.question('\n请输入编号 [0-8]: ');
      if (rawAns === null) break;
      const ans = rawAns.trim();
      const srcFlag = source === 'desktop' ? '--desktop' : source === 'both' ? '--both' : '--cli';

      try {
        if (ans === '0' || ans.toLowerCase() === 'q') {
          break;
        } else if (ans === '1') {
          await runCli(['--cycle', srcFlag]);
        } else if (ans === '2') {
          await runCli([srcFlag]);
        } else if (ans === '3') {
          await runCli(['--prev-cycle', srcFlag]);
        } else if (ans === '4') {
          const rawSub = await rl.question('选择范围: 1=今天  2=昨天 [默认1]: ');
          if (rawSub === null) break;
          await runCli([rawSub.trim() === '2' ? '--yesterday' : '--today', '--sessions', srcFlag]);
        } else if (ans === '5') {
          const rawFrom = await rl.question('起始时间（例 14:00 或 12-01 14:04 或 2026-12-01 14:04）: ');
          if (rawFrom === null) break;
          const rawTo = await rl.question('结束时间（留空表示现在，例 17:00 或 2026-12-02 20:00）: ');
          if (rawTo === null) break;
          const rawSess = await rl.question('是否附按会话明细? [y/N]: ');
          if (rawSess === null) break;
          const args = [srcFlag];
          if (rawFrom.trim()) args.push('--from', rawFrom.trim());
          if (rawTo.trim()) args.push('--to', rawTo.trim());
          if (rawSess.trim().toLowerCase() === 'y') args.push('--sessions');
          await runCli(args);
        } else if (ans === '6') {
          await runResetOrCalibrate(rl);
        } else if (ans === '7') {
          await runBillSplit(rl, source);
        } else if (ans === '8') {
          source = source === 'desktop' ? 'both' : source === 'both' ? 'cli' : 'desktop';
          console.log(`已切换来源为: ${source === 'desktop' ? '仅桌面端' : source === 'both' ? '桌面端+CLI' : '仅CLI'}`);
        } else {
          console.log('请输入 0 到 8 之间的数字。');
        }
      } catch (err) {
        console.error(`执行失败: ${err?.message || String(err)}`);
      }
    }
  } finally {
    rl.close();
  }
}

interactive().catch(err => {
  console.error(`错误: ${err?.message || String(err)}`);
  process.exitCode = 1;
});
