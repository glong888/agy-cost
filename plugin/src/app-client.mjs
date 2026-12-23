import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables
} from '@modelcontextprotocol/ext-apps/app-with-deps';

// All weekly & 5h views are strictly anchored to quota refresh times (never Monday 00:00).
const PRESETS = [
  { id: 'cycle', label: '本轮周刷新' },
  { id: 'cycle5h', label: '本轮 5h 刷新' },
  { id: 'prev_cycle', label: '上一刷新周期' },
  { id: 'today', label: '今天' },
  { id: 'yesterday', label: '昨天' },
  { id: '24h', label: '最近 24h' },
  { id: 'month', label: '本月' },
  { id: 'all', label: '全部' },
  { id: 'custom', label: '自定义时段' }
];

const state = {
  data: null,
  loading: true,
  refreshingRates: false,
  savingAction: false,
  error: '',
  tab: 'models',
  sessionFilter: '',
  customFrom: '',
  customTo: '',
  // Active inline drawer: '' | 'reset' | 'calibrate' | 'history'
  openDrawer: '',
  // Official manual reset form state
  resetAt: '',
  resetScope: 'all',
  resetWindowKind: 'weekly',
  resetScheduleEffect: 'keep',
  resetNewNext: '',
  resetNewCountdown: '',
  resetNote: '',
  // Refresh schedule calibration form state
  calWindowKind: 'weekly',
  calScope: 'gemini',
  calInputMode: 'nextReset', // 'nextReset' | 'countdown' | 'cycleStart'
  calValue: '',
  // Two-person bill splitter state
  peerUsd: '',
  actualBill: '',
  billCurrency: 'CNY',
  copyFeedback: '',
  showCopyFallback: false,
  // AI Workbench built-in zero-popup sync state
  wbFormOpen: false,
  wbServerUrl: 'https://ai.ximulong.cn',
  wbToken: '',
  wbSource: 'both',
  wbDeviceId: '',
  wbAutoSync: true,
  wbConfirmedOrigin: '',
  wbBusy: false,
  wbFeedback: '',
  wbFeedbackType: '',
  wbConfirmDisconnect: false,
  inFlight: 0
};

let saveTimer = null;
let fallbackTimer = null;

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');
}

function pad2(n) {
  return String(n).padStart(2, '0');
}

function fmtLocal(ms) {
  if (!Number.isFinite(ms)) return '-';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function fmtShortTime(ms) {
  if (!Number.isFinite(ms)) return '-';
  const d = new Date(ms);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function fmtClock(ms) {
  if (!Number.isFinite(ms)) return '-';
  const d = new Date(ms);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function toDatetimeLocalValue(ms) {
  if (!Number.isFinite(ms)) return '';
  const d = new Date(ms);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

function fmtTok(n) {
  const v = Number(n) || 0;
  if (v === 0) return '0';
  if (v >= 1e9) return `${(v / 1e9).toFixed(2)}B`;
  if (v >= 1e6) return `${(v / 1e6).toFixed(2)}M`;
  if (v >= 1e3) return `${(v / 1e3).toFixed(1)}K`;
  return String(v);
}

function fmtUsd(v) {
  const n = Number(v) || 0;
  return `$${n.toFixed(n > 0 && n < 0.01 ? 4 : 2)}`;
}

function fmtCny(v) {
  const n = Number(v) || 0;
  return `¥${n.toFixed(n > 0 && n < 0.01 ? 4 : 2)}`;
}

function fmtPercent(v) {
  if (v == null || !Number.isFinite(Number(v))) return '-';
  return `${Number(v).toFixed(1)}%`;
}

function poolBadgeText(pool) {
  if (pool === 'gemini') return 'Gemini';
  if (pool === 'claude') return 'Claude / GPT';
  if (pool === 'argon') return 'Argon';
  if (pool === 'all') return '全部模型池';
  return '其他';
}

function poolOriginTag(poolObj) {
  if (poolObj.resetApplied) {
    return { cls: 'pill-warn', text: poolObj.resetApplied.source === 'auto' ? '自动检出提前重置' : '官方手动重置' };
  }
  if (poolObj.rolledCount > 0) {
    return { cls: 'pill-warn', text: '按锚点自动续推' };
  }
  if (poolObj.origin === 'manual') {
    return { cls: 'pill-ok', text: '已校准刷新点' };
  }
  if (poolObj.origin === 'live') {
    return { cls: 'pill-ok', text: '实时刷新同步' };
  }
  return { cls: 'pill-muted', text: '已缓存刷新点' };
}

function resetEffectLabel(ev) {
  if (ev.scheduleEffect === 'shift7d') return '重算 7 天周期';
  if (ev.scheduleEffect === 'customNext') {
    return ev.newResetTimeMs ? `新刷新 ${fmtShortTime(ev.newResetTimeMs)}` : '指定新刷新时间';
  }
  return '原刷新时间不变';
}

function windowKindLabel(wk) {
  if (wk === '5h') return '5h 限额';
  if (wk === 'both') return '周 + 5h';
  return '周限额';
}

function prefillCalibrationValue() {
  const d = state.data;
  if (!d?.cycleInfo) return;
  const info = state.calWindowKind === '5h' ? d.cycleInfo.fiveHour : d.cycleInfo.weekly;
  const matchedPool = (info?.pools || []).find(p => p.pool === state.calScope) || (info?.pools || [])[0];
  if (state.calInputMode === 'countdown') {
    state.calValue = matchedPool?.countdownText || (state.calWindowKind === '5h' ? '4小时 30分' : '6天 23小时');
  } else if (state.calInputMode === 'cycleStart') {
    state.calValue = toDatetimeLocalValue(matchedPool?.startMs || Date.now());
  } else {
    state.calValue = toDatetimeLocalValue(
      matchedPool?.resetTimeMs || (Date.now() + (state.calWindowKind === '5h' ? 5 * 3600_000 : 7 * 86400_000))
    );
  }
}

function applyDashboardData(payload, { hydratePrefs = false } = {}) {
  if (!payload || !payload.active) return;
  state.data = payload;
  state.loading = false;
  state.error = '';

  if (payload.active.preset === 'custom') {
    if (payload.active.from && !state.customFrom) {
      state.customFrom = payload.active.from.includes('T')
        ? payload.active.from.slice(0, 16)
        : toDatetimeLocalValue(payload.active.startMs);
    }
    if (payload.active.to && !state.customTo) {
      state.customTo = payload.active.to.includes('T')
        ? payload.active.to.slice(0, 16)
        : toDatetimeLocalValue(payload.active.endMs);
    }
  }

  if (hydratePrefs && payload.prefs) {
    state.peerUsd = payload.prefs.peerUsd ?? '';
    state.actualBill = payload.prefs.actualBill ?? '';
    state.billCurrency = payload.prefs.billCurrency === 'USD' ? 'USD' : 'CNY';
  }

  if (payload.workbenchSync) {
    hydrateWorkbenchForm(payload.workbenchSync, { force: hydratePrefs });
  }

  if (!state.resetAt) {
    state.resetAt = toDatetimeLocalValue(Date.now());
  }
  if (!state.calValue) {
    prefillCalibrationValue();
  }

  render();
}

function hydrateWorkbenchForm(wb, { force = false } = {}) {
  if (!wb) return;
  if (force || !state.wbFormOpen) {
    const nextUrl = wb.serverOrigin || wb.defaultServerOrigin || 'https://ai.ximulong.cn';
    if (nextUrl !== state.wbServerUrl) state.wbConfirmedOrigin = '';
    state.wbServerUrl = nextUrl;
    state.wbSource = wb.source || 'both';
    state.wbDeviceId = wb.deviceId || '';
    state.wbAutoSync = wb.autoSync !== false;
  }
}

const app = new App({ name: 'Agy Cost', version: '1.4.0' }, {});

app.ontoolinput = () => {
  if (!state.data) {
    state.loading = true;
    render();
  }
};

app.ontoolresult = result => {
  if (fallbackTimer) {
    clearTimeout(fallbackTimer);
    fallbackTimer = null;
  }
  if (result?.isError) {
    const text = result.content?.find(c => c.type === 'text')?.text || '加载失败';
    state.loading = false;
    state.error = text;
    render();
    return;
  }
  if (result?.structuredContent?.active) {
    applyDashboardData(result.structuredContent, { hydratePrefs: !state.data });
  }
};

app.ontoolcancelled = () => {
  state.loading = false;
  render();
};

app.onhostcontextchanged = ctx => {
  if (ctx?.theme) applyDocumentTheme(ctx.theme);
  if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);
};

async function fetchDashboard(params = {}) {
  state.loading = true;
  state.error = '';
  state.inFlight++;
  render();
  try {
    const res = await app.callServerTool({
      name: 'query_usage_data',
      arguments: params
    });
    if (res?.isError) {
      state.error = res.content?.find(c => c.type === 'text')?.text || '查询失败';
    } else if (res?.structuredContent?.active) {
      applyDashboardData(res.structuredContent, { hydratePrefs: !state.data });
    }
  } catch (err) {
    state.error = `请求失败: ${err?.message || String(err)}`;
  } finally {
    state.inFlight = Math.max(0, state.inFlight - 1);
    state.loading = false;
    render();
  }
}

function persistPrefs(patch) {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = setTimeout(async () => {
    try {
      await app.callServerTool({
        name: 'save_cost_preferences',
        arguments: patch
      });
    } catch {}
  }, 350);
}

function buildSplitComputation() {
  const d = state.data;
  const active = d?.active;
  if (!active) return null;
  const mineUsd = Number(active.costUsd) || 0;
  const peerNum = state.peerUsd.trim() !== '' ? Number(state.peerUsd.trim().replace(/^\$/, '')) : NaN;
  const billRaw = state.actualBill.trim();
  const billNum = billRaw !== '' ? Number(billRaw.replace(/^[¥$￥]/, '')) : NaN;
  const hasPeer = Number.isFinite(peerNum) && peerNum >= 0;
  const totalUsd = hasPeer ? mineUsd + peerNum : mineUsd;
  const myShare = hasPeer && totalUsd > 0 ? mineUsd / totalUsd : null;
  const peerShare = hasPeer && totalUsd > 0 ? peerNum / totalUsd : null;
  const hasBill = Number.isFinite(billNum) && billNum > 0;
  const sym = state.billCurrency === 'USD' ? '$' : '¥';
  const myPay = hasBill && myShare != null ? billNum * myShare : null;
  const peerPay = hasBill && peerShare != null ? billNum * peerShare : null;

  const lines = [`【Antigravity 费用对账】`];
  if (active.preset === 'cycle' && d?.cycleInfo?.weekly?.pools?.length) {
    lines.push(`统计周期：${active.label}（按各模型池刷新时间起算）`);
    for (const p of d.cycleInfo.weekly.pools) {
      const rstText = p.resetApplied ? ` [官方重置 ${fmtShortTime(p.resetApplied.atMs)}]` : '';
      lines.push(`  - ${p.label}：${fmtLocal(p.startMs)} ~ 现在（下次刷新 ${fmtShortTime(p.resetTimeMs)}）| ${fmtUsd(p.costUsd)}${rstText}`);
    }
  } else if (active.preset === 'prev_cycle' && d?.cycleInfo?.weekly?.prevPools?.length) {
    lines.push(`统计周期：${active.label}（${d.cycleInfo.weekly.prevReason || '上一刷新分段'}）`);
    for (const p of d.cycleInfo.weekly.prevPools) {
      lines.push(`  - ${p.label}：${fmtLocal(p.displayStartMs)} ~ ${fmtLocal(p.displayEndMs)} | ${fmtUsd(p.costUsd)}`);
    }
  } else {
    lines.push(`统计周期：${active.label} (${fmtLocal(active.startMs)} ~ ${fmtLocal(active.endMs)})`);
  }
  lines.push(`计价口径：agy-cost / ${d?.meta?.pricingMode || 'standard'}（按等效美元占比分摊）`);
  lines.push(`本机 (桌面端)：${fmtUsd(mineUsd)}${myShare != null ? ` (${(myShare * 100).toFixed(2)}%)` : ''}`);
  if (hasPeer) {
    lines.push(`对方：${fmtUsd(peerNum)}${peerShare != null ? ` (${(peerShare * 100).toFixed(2)}%)` : ''}`);
    lines.push(`等效合计：${fmtUsd(totalUsd)}`);
  }
  if (hasBill && myPay != null && peerPay != null) {
    lines.push(`实际总账单：${sym}${billNum.toFixed(2)}`);
    lines.push(`本机应付：${sym}${myPay.toFixed(2)}`);
    lines.push(`对方应付：${sym}${peerPay.toFixed(2)}`);
  }

  return {
    mineUsd,
    peerNum,
    hasPeer,
    totalUsd,
    myShare,
    peerShare,
    billNum,
    hasBill,
    sym,
    myPay,
    peerPay,
    summaryText: lines.join('\n')
  };
}

function updateSplitDomOnly() {
  const resultEl = document.getElementById('split-result');
  if (!resultEl) return;
  resultEl.innerHTML = renderSplitResultHtml(buildSplitComputation());
  bindSplitCopyButton();
}

function renderSplitResultHtml(calc) {
  if (!calc) return '';
  if (!calc.hasPeer) {
    return `<div class="split-hint">输入对方 <code>agy-cost</code> 在相同刷新周期下显示的等效美元金额（例如 <code>48.50</code>），即可自动计算占比与各自应付金额。</div>`;
  }
  if (calc.totalUsd <= 0) {
    return `<div class="split-hint">两人等效合计为 $0.00，无需分摊。</div>`;
  }
  const myPct = (calc.myShare * 100).toFixed(2);
  const peerPct = (calc.peerShare * 100).toFixed(2);
  return `
    <div class="share-bar-wrap">
      <div class="share-labels">
        <span>本机 <strong>${fmtUsd(calc.mineUsd)}</strong> (${myPct}%)</span>
        <span>对方 <strong>${fmtUsd(calc.peerNum)}</strong> (${peerPct}%)</span>
      </div>
      <div class="share-bar">
        <div class="share-bar-me" style="width:${Math.max(2, Math.min(98, calc.myShare * 100)).toFixed(1)}%"></div>
      </div>
    </div>
    <div class="split-cards">
      <div class="split-card">
        <div class="split-card-label">等效合计</div>
        <div class="split-card-value">${fmtUsd(calc.totalUsd)}</div>
      </div>
      <div class="split-card accent">
        <div class="split-card-label">本机应付${calc.hasBill ? '' : '（待填总账单）'}</div>
        <div class="split-card-value">${calc.myPay != null ? `${calc.sym}${calc.myPay.toFixed(2)}` : `${myPct}%`}</div>
      </div>
      <div class="split-card">
        <div class="split-card-label">对方应付${calc.hasBill ? '' : '（待填总账单）'}</div>
        <div class="split-card-value">${calc.peerPay != null ? `${calc.sym}${calc.peerPay.toFixed(2)}` : `${peerPct}%`}</div>
      </div>
    </div>
    <div class="split-actions">
      <button type="button" class="btn btn-primary" id="btn-copy-split">复制对账文案</button>
      ${state.copyFeedback ? `<span class="copy-toast">${esc(state.copyFeedback)}</span>` : ''}
    </div>
    ${state.showCopyFallback ? `<textarea class="copy-fallback" id="copy-fallback-box" readonly rows="8">${esc(calc.summaryText)}</textarea>` : ''}
  `;
}

function bindSplitCopyButton() {
  const btn = document.getElementById('btn-copy-split');
  if (!btn) return;
  btn.addEventListener('click', async () => {
    const calc = buildSplitComputation();
    if (!calc) return;
    let copied = false;
    try {
      if (navigator.clipboard?.writeText) {
        await navigator.clipboard.writeText(calc.summaryText);
        copied = true;
      }
    } catch {}
    if (!copied) {
      try {
        const ta = document.createElement('textarea');
        ta.value = calc.summaryText;
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.focus();
        ta.select();
        copied = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch {}
    }
    if (copied) {
      state.copyFeedback = '已复制到剪贴板';
      state.showCopyFallback = false;
    } else {
      state.copyFeedback = '已展开文案框，按 Ctrl+C 复制';
      state.showCopyFallback = true;
    }
    updateSplitDomOnly();
    const fb = document.getElementById('copy-fallback-box');
    if (fb) {
      fb.focus();
      fb.select();
    }
    if (copied) {
      setTimeout(() => {
        state.copyFeedback = '';
        updateSplitDomOnly();
      }, 2500);
    }
  });
}

function renderPoolCards(cycleInfo, activePreset) {
  let pools = [];
  let isPrev = false;
  if (activePreset === 'cycle') {
    pools = cycleInfo?.weekly?.pools || [];
  } else if (activePreset === 'prev_cycle') {
    pools = cycleInfo?.weekly?.prevPools || [];
    isPrev = true;
  } else if (activePreset === 'cycle5h') {
    pools = cycleInfo?.fiveHour?.pools || [];
  } else {
    return '';
  }

  if (!pools.length) {
    return `
      <div class="notice-banner">
        <span>暂未检测到当前周期的刷新时间点，临时按滚动窗口展示。你可以点击「校准刷新时间」录入 Antigravity 显示的下次刷新时间或倒计时。</span>
      </div>
    `;
  }

  return `
    <div class="pool-grid">
      ${pools.map(p => {
        const tag = isPrev
          ? { cls: 'pill-muted', text: p.prevReason || '上一分段' }
          : poolOriginTag(p);
        const hasReset = !isPrev && Boolean(p.resetApplied);
        return `
          <div class="pool-card ${hasReset ? 'has-reset' : ''}">
            <div class="pool-head">
              <div class="pool-title">
                <span>${esc(p.label)} 池</span>
                <span class="pill-tag ${tag.cls}">${esc(tag.text)}</span>
              </div>
              <div class="pool-cost">${fmtUsd(p.costUsd)}</div>
            </div>
            <div class="pool-times">
              <span>起算 <strong>${fmtShortTime(p.displayStartMs)}</strong></span>
              <span>|</span>
              ${isPrev
                ? `<span>截止 <strong>${fmtShortTime(p.displayEndMs)}</strong></span>`
                : `<span>下次刷新 <strong>${fmtShortTime(p.resetTimeMs)}</strong> (${esc(p.countdownText)})</span>`}
            </div>
            <div class="pool-times">
              <span>${fmtCny(p.costCny)} | ${p.requests} 次请求 | ${fmtTok(p.totalTokens)} tok</span>
            </div>
            ${hasReset ? `<div class="pool-reset-note">官方重置生效于 ${fmtLocal(p.resetApplied.atMs)}${p.resetApplied.note ? `（${esc(p.resetApplied.note)}）` : ''}</div>` : ''}
          </div>
        `;
      }).join('')}
    </div>
  `;
}

function renderOfficialResetDrawer() {
  return `
    <div class="drawer drawer-warn">
      <div class="drawer-head">
        <div class="drawer-title">登记官方手动重置（立即从重置时刻重新起算）</div>
        <button type="button" class="btn btn-ghost btn-sm" data-close-drawer>关闭</button>
      </div>
      <div class="muted xs">
        当官方提前手动重置额度（如故障补偿、版本发布或额外重置）时，在此登记重置时间。系统会立即从重置时刻起重新统计「本轮刷新」，并自动把重置前的消耗归档到「上一刷新周期」，方便两边核对或合并分摊。
      </div>
      <div class="form-grid">
        <div class="field">
          <label for="input-reset-at">官方重置生效时间</label>
          <div class="input-group">
            <input type="datetime-local" id="input-reset-at" class="input" value="${esc(state.resetAt)}" />
            <button type="button" class="btn btn-sm" id="btn-reset-now">现在</button>
          </div>
        </div>
        <div class="field">
          <label for="select-reset-scope">受影响的模型池</label>
          <select id="select-reset-scope" class="input">
            <option value="all" ${state.resetScope === 'all' ? 'selected' : ''}>全部模型池（Gemini + Claude / GPT）</option>
            <option value="gemini" ${state.resetScope === 'gemini' ? 'selected' : ''}>仅 Gemini 池</option>
            <option value="claude" ${state.resetScope === 'claude' ? 'selected' : ''}>仅 Claude / GPT 池</option>
            <option value="argon" ${state.resetScope === 'argon' ? 'selected' : ''}>仅 Argon 池</option>
          </select>
        </div>
        <div class="field">
          <label for="select-reset-wk">重置周期类型</label>
          <select id="select-reset-wk" class="input">
            <option value="weekly" ${state.resetWindowKind === 'weekly' ? 'selected' : ''}>周限额刷新周期（默认）</option>
            <option value="both" ${state.resetWindowKind === 'both' ? 'selected' : ''}>周限额 + 5h 限额同时重置</option>
            <option value="5h" ${state.resetWindowKind === '5h' ? 'selected' : ''}>仅 5h 限额</option>
          </select>
        </div>
      </div>
      <div class="form-grid">
        <div class="field">
          <label for="select-reset-effect">对「下次常规刷新时间」的影响</label>
          <select id="select-reset-effect" class="input">
            <option value="keep" ${state.resetScheduleEffect === 'keep' ? 'selected' : ''}>保持原刷新时间不变（仅清空当前已用）</option>
            <option value="shift7d" ${state.resetScheduleEffect === 'shift7d' ? 'selected' : ''}>自重置起重新算 7 天（或 5h）新周期</option>
            <option value="customNext" ${state.resetScheduleEffect === 'customNext' ? 'selected' : ''}>手动指定新的下次刷新时间</option>
          </select>
        </div>
        <div class="field">
          <label for="input-reset-note">备注（可选，会写入对账记录）</label>
          <input type="text" id="input-reset-note" class="input" placeholder="如：官方补偿手动重置额度" value="${esc(state.resetNote)}" />
        </div>
      </div>
      ${state.resetScheduleEffect === 'customNext' ? `
        <div class="form-grid">
          <div class="field">
            <label for="input-reset-new-next">新的下次刷新时间（与倒计时二选一）</label>
            <input type="datetime-local" id="input-reset-new-next" class="input" value="${esc(state.resetNewNext)}" />
          </div>
          <div class="field">
            <label for="input-reset-new-cd">或填距新刷新倒计时（如 6天 23小时）</label>
            <input type="text" id="input-reset-new-cd" class="input" placeholder="例: 6天 23小时 或 6d 23h" value="${esc(state.resetNewCountdown)}" />
          </div>
        </div>
      ` : ''}
      <div class="drawer-actions">
        <button type="button" class="btn btn-primary" id="btn-submit-reset" ${state.savingAction ? 'disabled' : ''}>
          ${state.savingAction ? '保存中...' : '确认登记官方重置'}
        </button>
        <button type="button" class="btn" data-close-drawer>取消</button>
      </div>
    </div>
  `;
}

function renderCalibrateDrawer() {
  const isCountdown = state.calInputMode === 'countdown';
  const placeholder = state.calWindowKind === '5h'
    ? '例: 3小时 20分 或 3h 20m'
    : '例: 5天 16小时 或 5d 16h';
  const labelText = state.calInputMode === 'countdown'
    ? 'Antigravity 显示的距下次刷新倒计时'
    : state.calInputMode === 'cycleStart'
      ? '本轮刷新起始时间（自动加 7 天 / 5h 得出下次刷新）'
      : 'Antigravity 显示的下次刷新时间（自动倒推本轮起点）';

  return `
    <div class="drawer">
      <div class="drawer-head">
        <div class="drawer-title">校准配额刷新时间（关闭 Powertools 后也可精准按刷新点续推）</div>
        <button type="button" class="btn btn-ghost btn-sm" data-close-drawer>关闭</button>
      </div>
      <div class="muted xs">
        不需要从周一开始算。对照 Antigravity 客户端里的额度刷新倒计时或下次刷新时间填一次，到期后会自动按 7 天续推。支持按 Gemini 与 Claude / GPT 分池独立校准，或设为统一刷新时间。
      </div>
      <div class="form-grid">
        <div class="field">
          <label for="select-cal-wk">校准目标周期</label>
          <select id="select-cal-wk" class="input">
            <option value="weekly" ${state.calWindowKind === 'weekly' ? 'selected' : ''}>周刷新周期（7 天）</option>
            <option value="5h" ${state.calWindowKind === '5h' ? 'selected' : ''}>5 小时刷新周期（5h）</option>
          </select>
        </div>
        <div class="field">
          <label for="select-cal-scope">适用模型池</label>
          <select id="select-cal-scope" class="input">
            <option value="gemini" ${state.calScope === 'gemini' ? 'selected' : ''}>仅 Gemini 池</option>
            <option value="claude" ${state.calScope === 'claude' ? 'selected' : ''}>仅 Claude / GPT 池</option>
            <option value="all" ${state.calScope === 'all' ? 'selected' : ''}>全部模型池（统一按同一刷新时间）</option>
            <option value="argon" ${state.calScope === 'argon' ? 'selected' : ''}>仅 Argon 池</option>
          </select>
        </div>
        <div class="field">
          <label>录入方式</label>
          <div class="seg" style="width:100%">
            <button type="button" class="seg-btn ${state.calInputMode === 'nextReset' ? 'active' : ''}" data-cal-mode="nextReset" style="flex:1">下次刷新</button>
            <button type="button" class="seg-btn ${state.calInputMode === 'countdown' ? 'active' : ''}" data-cal-mode="countdown" style="flex:1">倒计时</button>
            <button type="button" class="seg-btn ${state.calInputMode === 'cycleStart' ? 'active' : ''}" data-cal-mode="cycleStart" style="flex:1">本轮起点</button>
          </div>
        </div>
      </div>
      <div class="field">
        <label for="input-cal-value">${labelText}</label>
        ${isCountdown
          ? `<input type="text" id="input-cal-value" class="input" placeholder="${placeholder}" value="${esc(state.calValue)}" />`
          : `<input type="datetime-local" id="input-cal-value" class="input" value="${esc(state.calValue)}" />`}
      </div>
      <div class="drawer-actions">
        <button type="button" class="btn btn-primary" id="btn-submit-cal" ${state.savingAction ? 'disabled' : ''}>
          ${state.savingAction ? '保存中...' : '保存刷新时间'}
        </button>
        <button type="button" class="btn" id="btn-clear-cal" ${state.savingAction ? 'disabled' : ''}>恢复自动同步 / 缓存</button>
        <button type="button" class="btn btn-ghost" data-close-drawer>取消</button>
      </div>
    </div>
  `;
}

function renderHistoryDrawer(cycleInfo, activePreset) {
  const segments = cycleInfo?.segments || [];
  const resetEvents = cycleInfo?.resetEvents || [];
  return `
    <div class="drawer">
      <div class="drawer-head">
        <div class="drawer-title">刷新周期分段与官方手动重置记录</div>
        <button type="button" class="btn btn-ghost btn-sm" data-close-drawer>关闭</button>
      </div>
      <div class="muted xs">点击任意周期分段即可直接查看明细并带入下方两人账单分摊计算器：</div>
      <div class="segment-list">
        ${segments.map(seg => `
          <button type="button" class="segment-item ${seg.preset === activePreset && seg.preset !== 'custom' ? 'active' : ''}" data-seg-id="${esc(seg.id)}" data-seg-preset="${esc(seg.preset)}" data-seg-start="${seg.startMs}" data-seg-end="${seg.endMs}">
            <div class="segment-main">
              <div class="segment-title">
                <span>${esc(seg.label)}</span>
                <span class="pill-tag ${seg.id === 'current' ? 'pill-ok' : 'pill-muted'}">${esc(seg.tag)}</span>
              </div>
              <div class="muted xs mono">${fmtLocal(seg.startMs)} ~ ${fmtLocal(seg.endMs)}</div>
            </div>
            <div class="segment-right">
              <div class="strong">${fmtUsd(seg.costUsd)}</div>
              <div class="muted xs">${fmtCny(seg.costCny)} | ${seg.requests} 次</div>
            </div>
          </button>
        `).join('')}
      </div>
      <div style="border-top:1px solid var(--border-soft);padding-top:8px">
        <div class="drawer-head" style="margin-bottom:6px">
          <span class="strong small">已登记的官方手动重置 (${resetEvents.length})</span>
          <button type="button" class="btn btn-warn btn-sm" id="btn-open-reset-from-history">+ 新增官方重置</button>
        </div>
        ${resetEvents.length === 0
          ? `<div class="muted xs">暂无手动登记记录。如遇到官方提前重置额度，点击上方「登记官方手动重置」即可自动分段。</div>`
          : `<div class="reset-log-list">
              ${resetEvents.map(ev => `
                <div class="reset-log-item">
                  <div>
                    <span class="strong mono">${fmtLocal(ev.atMs)}</span>
                    <span class="pill-tag pill-warn" style="margin-left:6px">${esc(poolBadgeText(ev.scope))}</span>
                    <span class="pill-tag pill-muted" style="margin-left:4px">${esc(windowKindLabel(ev.windowKind))}</span>
                    <span class="muted xs" style="margin-left:6px">${esc(resetEffectLabel(ev))}${ev.note ? ` | ${esc(ev.note)}` : ''}</span>
                  </div>
                  <button type="button" class="btn btn-danger-ghost btn-sm" data-delete-reset="${esc(ev.id)}">撤销</button>
                </div>
              `).join('')}
            </div>`}
      </div>
    </div>
  `;
}

function renderModelsTable(models, cnyRate, totalCost) {
  if (!models?.length) {
    return `<div class="empty-state">当前时间段内没有请求记录</div>`;
  }
  const rows = models.map(m => {
    const pct = totalCost > 0 ? (m.costUsd / totalCost) * 100 : 0;
    return `
      <tr>
        <td class="col-name">
          <div class="model-name">
            <span>${esc(m.model)}</span>
            ${m.pool && m.pool !== 'other' ? `<span class="badge-sub">${esc(poolBadgeText(m.pool))}</span>` : ''}
          </div>
          <div class="mini-bar"><span style="width:${Math.max(1, Math.min(100, pct)).toFixed(1)}%"></span></div>
        </td>
        <td class="num">${m.requests}</td>
        <td class="num">${fmtTok(m.totalTokens)}</td>
        <td class="num">${fmtPercent(m.cacheHitPercent)}</td>
        <td class="num strong">${fmtUsd(m.costUsd)}</td>
        <td class="num muted">${fmtCny(m.costUsd * cnyRate)}</td>
        <td class="num muted">${pct.toFixed(1)}%</td>
      </tr>
    `;
  }).join('');

  return `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>模型</th>
            <th class="num">请求</th>
            <th class="num">总 Token</th>
            <th class="num">缓存命中</th>
            <th class="num">等效 USD</th>
            <th class="num">折合 CNY</th>
            <th class="num">费用占比</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;
}

function renderSessionsTable(sessions, totalSessions, cnyRate) {
  const q = state.sessionFilter.trim().toLowerCase();
  const list = (sessions || []).filter(s => {
    if (!q) return true;
    return (s.title || '').toLowerCase().includes(q) || (s.conversationId || '').toLowerCase().includes(q);
  });

  const filterBar = `
    <div class="table-toolbar">
      <input type="text" class="input input-sm" id="session-filter" placeholder="按会话标题或 ID 筛选..." value="${esc(state.sessionFilter)}" />
      <span class="muted small">显示 ${list.length} / 共 ${totalSessions || 0} 个会话</span>
    </div>
  `;

  if (!list.length) {
    return `${filterBar}<div class="empty-state">没有匹配的会话记录</div>`;
  }

  const rows = list.map(s => `
    <tr>
      <td class="col-name">
        <div class="session-title">
          ${s.isSubagent ? `<span class="badge-sub">子Agent</span>` : ''}
          <span>${esc(s.title || '(无标题)')}</span>
        </div>
        <div class="muted xs">${esc(s.conversationId.slice(0, 8))} | ${s.source === 'desktop' ? '桌面端' : 'CLI'}</div>
      </td>
      <td class="num muted">${fmtShortTime(s.lastTs)}</td>
      <td class="num">${s.requests}</td>
      <td class="num">${fmtTok(s.totalTokens)}</td>
      <td class="num strong">${fmtUsd(s.costUsd)}</td>
      <td class="num muted">${fmtCny(s.costUsd * cnyRate)}</td>
    </tr>
  `).join('');

  return `
    ${filterBar}
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>会话</th>
            <th class="num">最后活跃</th>
            <th class="num">请求</th>
            <th class="num">总 Token</th>
            <th class="num">等效 USD</th>
            <th class="num">折合 CNY</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;
}

function renderSourcesTable(sources, cnyRate) {
  if (!sources?.length) {
    return `<div class="empty-state">当前时间段内没有来源记录</div>`;
  }
  const rows = sources.map(s => `
    <tr>
      <td>${s.source === 'desktop' ? 'Antigravity 桌面端 (Desktop)' : 'Antigravity CLI (agy)'}</td>
      <td class="num">${s.requests}</td>
      <td class="num">${fmtTok(s.totalTokens)}</td>
      <td class="num strong">${fmtUsd(s.costUsd)}</td>
      <td class="num muted">${fmtCny(s.costUsd * cnyRate)}</td>
    </tr>
  `).join('');

  return `
    <div class="table-wrap">
      <table>
        <thead>
          <tr>
            <th>数据来源</th>
            <th class="num">请求</th>
            <th class="num">总 Token</th>
            <th class="num">等效 USD</th>
            <th class="num">折合 CNY</th>
          </tr>
        </thead>
        <tbody>${rows}</tbody>
      </table>
    </div>
  `;
}

function renderSyncDetails(s) {
  const c = s.collection;
  if (!c) return '<p class="wb-meta">等待新版采集结果</p>';
  const labels = { 'agy-cli-usage': '官方 CLI', 'agy-cli-statusline': 'CLI 状态栏', 'powertools-accounts': 'PowerTools 账号',
    'powertools-snapshots': 'PowerTools 快照', 'powertools-quota-samples': 'PowerTools 采样' };
  const reasons = { unavailable: '未采集到额度', expired: '本地快照已过期', 'not-returned': '官方未返回该窗口',
    invalid: '缺少有效比例或重置时间', ambiguous: '请确认当前 PowerTools 账号' };
  const results = { active: '已生效', unchanged: '未变化', ignored: '网站未采用', archived: '仅归档', unknown: '网站未逐项确认' };
  const lines = ['5h', 'weekly'].map(kind => {
    const w = s.windows?.find(item => item.windowKind === kind);
    const detail = w ? `${w.remainingPercent}% · ${labels[w.source]} · ${fmtShortTime(Date.parse(w.observedAt))} 采集 · ${Date.parse(w.resetAt) <= Date.now() ? '已过重置时间' : results[w.status]}`
      : reasons[c[kind]] || '等待确认';
    return `<div class="wb-meta"><strong>${kind === '5h' ? '5 小时' : '周额度'}</strong><span>${esc(detail)}</span></div>`;
  });
  const notes = [c.usage === 'partial' && '用量读取不完整，网站保留上次统计', c.usage === 'empty' && '未发现可上报的本机用量',
    c.cli === 'failed' && '官方查询失败，请检查 agy 登录状态和网络', c.cli === 'unavailable' && '未找到 agy，可安装官方 CLI 1.5.22+ 并登录',
    s.legacyServer && '请升级网站以支持采样时间和逐窗口确认', s.legacyPending && '同站旧任务等待额度验证',
    s.autoSync && s.pluginTimerActive && s.nextSyncAtMs && `预计下次上报 ${fmtShortTime(s.nextSyncAtMs)}`];
  return lines.join('') + notes.filter(Boolean).map(n => `<p class="wb-meta">${esc(n)}</p>`).join('');
}

function renderWorkbenchSyncCard(wb) {
  const s = wb || {
    configured: false,
    defaultServerOrigin: 'https://ai.ximulong.cn',
    serverOrigin: 'https://ai.ximulong.cn',
    tokenMasked: '',
    deviceId: '',
    source: 'both',
    intervalSec: 300,
    autoSync: true,
    lastStatus: null,
    lastUploadedAtMs: null,
    lastBucketsStored: null,
    lastQuotaUpdated: null,
    lastError: null,
    pluginTimerActive: false
  };
  const showForm = !s.configured || state.wbFormOpen;
  let dotCls = 'idle';
  let statusBadge = '未配对';
  let badgeCls = 'pill-muted';

  if (s.configured) {
    if (s.lastStatus === 'error') {
      dotCls = 'err';
      statusBadge = '同步异常';
      badgeCls = 'pill-warn';
    } else if (!s.autoSync) {
      dotCls = 'warn';
      statusBadge = '已暂停自动同步';
      badgeCls = 'pill-warn';
    } else if (s.lastStatus === 'offline') {
      dotCls = 'warn';
      statusBadge = '离线待补传';
      badgeCls = 'pill-warn';
    } else if (!s.lastUploadedAtMs || !s.pluginTimerActive || Date.now() - s.lastUploadedAtMs > 2 * s.intervalSec * 1000) {
      dotCls = 'warn';
      statusBadge = s.lastUploadedAtMs ? '请检查后台上报' : '等待首次上报';
      badgeCls = 'pill-warn';
    } else if (s.collection?.usage === 'partial' || !s.windows?.some(w => ['active', 'unchanged'].includes(w.status) && Date.parse(w.resetAt) > Date.now())) {
      dotCls = 'warn';
      statusBadge = '网站已连接 · 请检查采集结果';
      badgeCls = 'pill-warn';
    } else {
      dotCls = 'ok';
      statusBadge = s.syncing ? '正在采集' : '网站已连接';
      badgeCls = 'pill-ok';
    }
  }

  const intervalMin = Math.max(1, Math.round((s.intervalSec || 300) / 60));
  const lastSyncText = s.lastUploadedAtMs
    ? `最近上报 ${fmtShortTime(s.lastUploadedAtMs)}${s.lastBucketsStored != null ? `（写入 ${s.lastBucketsStored} 桶，更新 ${s.lastQuotaUpdated ?? 0} 项额度）` : ''}`
    : '等待首次同步';
  const sourceLabel = s.source === 'desktop' ? '仅桌面端' : s.source === 'cli' ? '仅 CLI' : '桌面端+CLI';

  return `
    <section class="card wb-card ${s.configured ? 'connected' : ''}" aria-label="同步到爱之家">
      <div class="wb-head">
        <div class="wb-title-row">
          <span class="wb-dot ${dotCls}" aria-hidden="true"></span>
          <strong style="font-size:13.5px">同步到爱之家（AI Workbench）</strong>
          <span class="pill-tag ${badgeCls}">${esc(statusBadge)}</span>
          ${s.configured && s.tokenProtected ? `<span class="pill-tag">DPAPI 加密</span>` : ''}
        </div>
        <div class="wb-actions-right">
          ${s.configured ? `
            <button type="button" class="btn btn-sm btn-primary" id="btn-wb-sync-now" ${state.wbBusy ? 'disabled' : ''}>
              ${state.wbBusy ? '同步中...' : '采集并同步'}
            </button>
            <button type="button" class="btn btn-sm" id="btn-wb-toggle-form" ${state.wbBusy ? 'disabled' : ''}>
              ${state.wbFormOpen ? '收起配置' : '配置 / 更换密钥'}
            </button>
          ` : ''}
        </div>
      </div>

      ${s.configured ? `
        <div class="wb-meta">
          <span>站点：<span class="mono">${esc(s.serverOrigin)}</span></span>
          <span>设备：<span class="mono">${esc(s.deviceId || '-')}</span></span>
          <span>范围：${esc(sourceLabel)}</span>
          <span>密钥：<span class="mono">${esc(s.tokenMasked || '-')}</span></span>
          <span>${esc(lastSyncText)}</span>
        </div>
        ${renderSyncDetails(s)}
      ` : `
        <div class="wb-meta">
          <span>在网页端「账户与用量 → Gemini 额度」生成个人上传密钥（<code>aiw_sq_...</code>）粘贴到下方即可，全程在插件进程内每 ${intervalMin} 分钟零黑框静默上报，关闭 Antigravity 无新用量，下次打开自动补传最近 8 天。</span>
        </div>
      `}

      ${s.configError ? `<div class="wb-feedback err">配置读取异常：${esc(s.configError)}</div>` : ''}
      ${s.lastStatus === 'error' && s.lastError ? `<div class="wb-feedback err">最近一次上报失败：${esc(s.lastError)}</div>` : ''}
      ${state.wbFeedback ? `<div class="wb-feedback ${state.wbFeedbackType === 'err' ? 'err' : 'ok'}">${esc(state.wbFeedback)}</div>` : ''}

      ${showForm ? `
        <div class="wb-form">
          <div class="wb-grid">
            <div class="field">
              <label for="input-wb-server">爱之家站点地址（请核对与当前网页地址一致）</label>
              <input type="url" id="input-wb-server" class="input" placeholder="https://ai.ximulong.cn" value="${esc(state.wbServerUrl)}" />
            </div>
            <div class="field">
              <label for="input-wb-token">${s.configured ? '个人上传密钥（同站留空沿用原密钥，换站须重填）' : '个人上传密钥（aiw_sq_...）'}</label>
              <input type="password" id="input-wb-token" class="input" autocomplete="off" spellcheck="false" placeholder="${s.configured ? '如需更换密钥或切换站点，请粘贴新 aiw_sq_...' : '粘贴网站生成的 aiw_sq_... 密钥'}" value="${esc(state.wbToken)}" />
            </div>
          </div>
          <div class="wb-grid">
            <div class="field">
              <label for="select-wb-source">上报统计范围</label>
              <select id="select-wb-source" class="input">
                <option value="both" ${state.wbSource === 'both' ? 'selected' : ''}>桌面端 + CLI（推荐）</option>
                <option value="desktop" ${state.wbSource === 'desktop' ? 'selected' : ''}>仅 Antigravity 桌面端</option>
                <option value="cli" ${state.wbSource === 'cli' ? 'selected' : ''}>仅 Antigravity CLI</option>
              </select>
            </div>
            <div class="field">
              <label for="input-wb-device">本机设备标识${s.legacyDeviceId ? '（已自动沿用旧客户端标识防重算）' : '（从旧客户端迁移请保持同标识防 8 天重算）'}</label>
              <input type="text" id="input-wb-device" class="input" placeholder="自动识别主机名" value="${esc(state.wbDeviceId)}" />
            </div>
          </div>
          ${!s.configured ? `
            <label class="wb-check">
              <input type="checkbox" id="check-wb-confirm-origin" ${state.wbConfirmedOrigin && state.wbConfirmedOrigin === state.wbServerUrl.trim() ? 'checked' : ''} />
              <span>已确认目标站点 <span class="mono">${esc(state.wbServerUrl.trim() || 'https://ai.ximulong.cn')}</span> 与我登录的爱之家一致（自托管请先修改地址再勾选）</span>
            </label>
          ` : ''}
          <div class="wb-actions">
            <div class="wb-actions-left">
              <label class="wb-check">
                <input type="checkbox" id="check-wb-autosync" ${state.wbAutoSync ? 'checked' : ''} />
                <span>开启每 ${intervalMin} 分钟自动上报（含新版系统任务）</span>
              </label>
            </div>
            <div class="wb-actions-right">
              ${s.configured ? (state.wbConfirmDisconnect ? `
                <button type="button" class="btn btn-sm btn-warn" id="btn-wb-disconnect-confirm" ${state.wbBusy ? 'disabled' : ''}>确认解绑</button>
                <button type="button" class="btn btn-sm btn-ghost" id="btn-wb-disconnect-cancel" ${state.wbBusy ? 'disabled' : ''}>取消</button>
              ` : `
                <button type="button" class="btn btn-sm btn-ghost" id="btn-wb-disconnect" ${state.wbBusy ? 'disabled' : ''}>解绑</button>
              `) : ''}
              <button type="button" class="btn btn-sm btn-primary" id="btn-wb-save" ${state.wbBusy ? 'disabled' : ''}>
                ${state.wbBusy ? '正在验证并上报...' : (s.configured ? '保存并立即同步' : '验证并开启每 5 分钟自动同步')}
              </button>
            </div>
          </div>
          <div class="muted xs">
            请确认所选来源使用同一套餐。CLI 或双端模式优先通过 agy usage --json 查询，需登录 agy 1.5.22+。仅桌面端使用 PowerTools 快照。缺少额度时仍可同步本机用量。Windows 使用 DPAPI 保存上传密钥。
          </div>
        </div>
      ` : ''}
    </section>
  `;
}

function render() {
  const root = document.getElementById('root');
  if (!root) return;

  if (!state.data && state.loading) {
    root.innerHTML = `
      <div class="loading-shell">
        <div class="spinner"></div>
        <div class="muted">正在扫描 Antigravity 本地对话数据库...</div>
      </div>
    `;
    return;
  }

  if (!state.data && state.error) {
    root.innerHTML = `
      <div class="loading-shell">
        <div class="error-banner">${esc(state.error)}</div>
        <button type="button" class="btn btn-primary" id="btn-retry-init">重试</button>
      </div>
    `;
    document.getElementById('btn-retry-init')?.addEventListener('click', () => fetchDashboard({}));
    return;
  }

  const d = state.data;
  const active = d.active;
  const quick = d.quick;
  const meta = d.meta;
  const cycleInfo = d.cycleInfo;
  const cnyRate = meta.cnyRate;
  const isCustom = active.preset === 'custom';
  const splitCalc = buildSplitComputation();
  const resetCount = (cycleInfo?.resetEvents || []).length;

  const weeklyMetaLine = quick.cycle.resetTimeMs
    ? `下次刷新 ${fmtShortTime(quick.cycle.resetTimeMs)} (${quick.cycle.countdownText})`
    : '未校准周刷新点';
  const fiveHourMetaLine = quick.cycle5h.hasAnchor && quick.cycle5h.resetTimeMs
    ? `${fmtClock(quick.cycle5h.startMs)} 起 | ${fmtClock(quick.cycle5h.resetTimeMs)} 刷新 (${quick.cycle5h.countdownText})`
    : '未校准 5h 刷新点（滚动 5h）';

  root.innerHTML = `
    <div class="app">
      <header class="topbar">
        <div class="topbar-left">
          <div class="brand-title">Agy Cost 费用对账</div>
          <span class="pill-tag">按刷新时间起算 | ${esc(meta.pricingMode)}</span>
        </div>
        <div class="topbar-right">
          <div class="seg" role="group" aria-label="数据来源">
            <button type="button" class="seg-btn ${meta.source === 'desktop' ? 'active' : ''}" data-source="desktop">桌面端</button>
            <button type="button" class="seg-btn ${meta.source === 'both' ? 'active' : ''}" data-source="both">桌面+CLI</button>
            <button type="button" class="seg-btn ${meta.source === 'cli' ? 'active' : ''}" data-source="cli">CLI</button>
          </div>
          <div class="seg" role="group" aria-label="计价口径">
            <button type="button" class="seg-btn ${meta.pricingMode === 'standard' ? 'active' : ''}" data-pricing="standard">标准价</button>
            <button type="button" class="seg-btn ${meta.pricingMode === 'promo' ? 'active' : ''}" data-pricing="promo">优惠价</button>
          </div>
          <button type="button" class="btn" id="btn-refresh-rates" ${state.refreshingRates ? 'disabled' : ''}>
            ${state.refreshingRates ? '更新中...' : '更新汇率'}
          </button>
          <button type="button" class="btn btn-primary" id="btn-refresh" ${state.loading ? 'disabled' : ''}>
            ${state.loading ? '刷新中...' : '刷新'}
          </button>
        </div>
      </header>

      ${state.error ? `<div class="error-banner">${esc(state.error)}</div>` : ''}

      <section class="quick-grid">
        <button type="button" class="quick-card ${active.preset === 'cycle' ? 'active' : ''}" data-preset="cycle">
          <div class="quick-head">
            <span class="quick-label">本轮周刷新</span>
            ${quick.cycle.hasOfficialReset ? `<span class="pill-tag pill-warn">官方重置</span>` : ''}
          </div>
          <div class="quick-usd">${fmtUsd(quick.cycle.costUsd)}</div>
          <div class="quick-sub">${fmtCny(quick.cycle.costCny)} | ${quick.cycle.requests} 次</div>
          <div class="quick-meta">${esc(weeklyMetaLine)}</div>
        </button>
        <button type="button" class="quick-card ${active.preset === 'cycle5h' ? 'active' : ''}" data-preset="cycle5h">
          <div class="quick-head">
            <span class="quick-label">${quick.cycle5h.hasAnchor ? '本轮 5h 刷新' : '最近 5 小时'}</span>
            ${quick.cycle5h.hasOfficialReset ? `<span class="pill-tag pill-warn">官方重置</span>` : ''}
          </div>
          <div class="quick-usd">${fmtUsd(quick.cycle5h.costUsd)}</div>
          <div class="quick-sub">${fmtCny(quick.cycle5h.costCny)} | ${quick.cycle5h.requests} 次</div>
          <div class="quick-meta">${esc(fiveHourMetaLine)}</div>
        </button>
        <button type="button" class="quick-card ${active.preset === 'today' ? 'active' : ''}" data-preset="today">
          <div class="quick-head">
            <span class="quick-label">今天总计</span>
          </div>
          <div class="quick-usd">${fmtUsd(quick.today.costUsd)}</div>
          <div class="quick-sub">${fmtCny(quick.today.costCny)} | ${quick.today.requests} 次</div>
          <div class="quick-meta">今日 00:00 至今</div>
        </button>
      </section>

      ${renderWorkbenchSyncCard(d.workbenchSync)}

      <section class="card filter-card">
        <div class="preset-row">
          ${PRESETS.map(p => {
            const label = p.id === 'prev_cycle' && cycleInfo?.weekly?.activeResets?.length
              ? '重置前本轮'
              : p.label;
            return `<button type="button" class="chip ${active.preset === p.id ? 'active' : ''}" data-preset="${p.id}">${esc(label)}</button>`;
          }).join('')}
        </div>

        ${isCustom ? `
          <div class="custom-range">
            <div class="field">
              <label for="input-from">起始时间</label>
              <input type="datetime-local" id="input-from" class="input" value="${esc(state.customFrom)}" />
            </div>
            <div class="field">
              <label for="input-to">结束时间（留空=现在）</label>
              <input type="datetime-local" id="input-to" class="input" value="${esc(state.customTo)}" />
            </div>
            <div class="custom-actions">
              <button type="button" class="btn btn-primary" id="btn-run-custom">查询区间</button>
              <button type="button" class="btn btn-ghost" data-quick-range="today-afternoon">今天 14:00~17:00</button>
              <button type="button" class="btn btn-ghost" data-quick-range="today-work">今天 09:00~18:00</button>
              <button type="button" class="btn btn-ghost" data-quick-range="clear-to">结束=现在</button>
            </div>
          </div>
        ` : ''}

        <div class="cycle-strip">
          <div class="cycle-info-text">
            <span class="muted">当前统计：</span>
            <strong>${esc(active.label)}</strong>
            ${active.preset === 'cycle' && !cycleInfo?.weekly?.unified && (cycleInfo?.weekly?.pools?.length || 0) > 1
              ? `<span class="muted xs" style="margin-left:6px">（按各模型池独立刷新时间分别统计，不按周一起算）</span>`
              : `<span class="mono"> [${fmtLocal(active.startMs)} ~ ${fmtLocal(active.endMs)}]</span>`}
          </div>
          <div class="cycle-actions">
            <button type="button" class="btn btn-warn btn-sm" data-open-drawer="reset">
              ${state.openDrawer === 'reset' ? '收起官方重置' : '登记官方手动重置'}
            </button>
            <button type="button" class="btn btn-sm" data-open-drawer="calibrate">
              ${state.openDrawer === 'calibrate' ? '收起校准' : '校准刷新时间'}
            </button>
            <button type="button" class="btn btn-ghost btn-sm" data-open-drawer="history">
              周期分段 / 重置记录${resetCount > 0 ? ` (${resetCount})` : ''}
            </button>
          </div>
        </div>

        ${renderPoolCards(cycleInfo, active.preset)}

        ${state.openDrawer === 'reset' ? renderOfficialResetDrawer() : ''}
        ${state.openDrawer === 'calibrate' ? renderCalibrateDrawer() : ''}
        ${state.openDrawer === 'history' ? renderHistoryDrawer(cycleInfo, active.preset) : ''}
      </section>

      <section class="kpi-grid">
        <div class="kpi-card primary">
          <div class="kpi-label">等效美元 (USD | 对账基准)</div>
          <div class="kpi-value">${fmtUsd(active.costUsd)}</div>
          <div class="kpi-sub">${active.unpricedRequests > 0 ? `有 ${active.unpricedRequests} 条未定价请求` : `已计价 ${active.pricedRequests}/${active.requests} 条请求`}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">折合人民币 (CNY)</div>
          <div class="kpi-value">${fmtCny(active.costCny)}</div>
          <div class="kpi-sub">汇率 ${cnyRate.toFixed(2)} (${meta.fxSource === 'fallback' ? '默认 6.7' : '已缓存实时'})</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">请求次数 / 缓存命中</div>
          <div class="kpi-value">${active.requests} <span class="kpi-unit">次</span></div>
          <div class="kpi-sub">缓存命中率 ${fmtPercent(active.cacheHitPercent)}</div>
        </div>
        <div class="kpi-card">
          <div class="kpi-label">总 Token 消耗</div>
          <div class="kpi-value">${fmtTok(active.totalTokens)}</div>
          <div class="kpi-sub">新输入 ${fmtTok(active.inputTokens)} / 缓存 ${fmtTok(active.cacheReadTokens)} / 输出 ${fmtTok(active.outputTokens)}</div>
        </div>
      </section>

      <section class="card split-section">
        <div class="section-head">
          <div>
            <div class="section-title">两人实际账单分摊计算器</div>
            <div class="muted xs">统一按双方 standard 口径等效美元 ($) 占比折算实际账单；如遇官方手动重置，可在「周期分段」中自由选重置前、重置后或合并整周</div>
          </div>
          <span class="pill-tag">本机当前 ${fmtUsd(active.costUsd)}</span>
        </div>
        <div class="split-inputs">
          <div class="field">
            <label for="input-peer-usd">对方 agy-cost 等效美元 ($)</label>
            <input type="text" inputmode="decimal" id="input-peer-usd" class="input" placeholder="如 48.50" value="${esc(state.peerUsd)}" />
          </div>
          <div class="field">
            <label for="input-actual-bill">本期实际支付总账单（可选）</label>
            <div class="input-group">
              <select id="select-bill-cur" class="input select-cur" aria-label="账单币种">
                <option value="CNY" ${state.billCurrency === 'CNY' ? 'selected' : ''}>¥ CNY</option>
                <option value="USD" ${state.billCurrency === 'USD' ? 'selected' : ''}>$ USD</option>
              </select>
              <input type="text" inputmode="decimal" id="input-actual-bill" class="input" placeholder="如 200" value="${esc(state.actualBill)}" />
            </div>
          </div>
        </div>
        <div id="split-result">${renderSplitResultHtml(splitCalc)}</div>
      </section>

      <section class="card">
        <div class="tabs-bar">
          <button type="button" class="tab-btn ${state.tab === 'models' ? 'active' : ''}" data-tab="models">
            按模型明细 (${active.models.length})
          </button>
          <button type="button" class="tab-btn ${state.tab === 'sessions' ? 'active' : ''}" data-tab="sessions">
            按会话明细 (${active.totalSessions})
          </button>
          <button type="button" class="tab-btn ${state.tab === 'sources' ? 'active' : ''}" data-tab="sources">
            按来源 (${active.sources.length})
          </button>
        </div>
        <div id="tab-content">
          ${state.tab === 'models'
            ? renderModelsTable(active.models, cnyRate, active.costUsd)
            : state.tab === 'sessions'
              ? renderSessionsTable(active.sessions, active.totalSessions, cnyRate)
              : renderSourcesTable(active.sources, cnyRate)}
        </div>
      </section>

      <footer class="footer">
        <span>扫描库 ${meta.scanStats.scannedDbs}/${meta.scanStats.totalDbs}（跳过冷库 ${meta.scanStats.skippedColdDbs}）</span>
        <span>价表：${meta.pricingStatus === 'live' ? '官方在线缓存' : '内置基线'}</span>
        <span>更新时间：${fmtLocal(meta.generatedAtMs)}</span>
      </footer>
    </div>
  `;

  bindEvents();
}

function currentQueryParams(overrides = {}) {
  const meta = state.data?.meta || {};
  const active = state.data?.active || {};
  const preset = overrides.preset ?? active.preset ?? 'cycle';
  const params = {
    preset,
    source: overrides.source ?? meta.source ?? 'desktop',
    pricingMode: overrides.pricingMode ?? meta.pricingMode ?? 'standard'
  };
  if (preset === 'custom') {
    const f = overrides.from !== undefined ? overrides.from : state.customFrom;
    const t = overrides.to !== undefined ? overrides.to : state.customTo;
    if (f) params.from = f;
    if (t) params.to = t;
  }
  return params;
}

function bindEvents() {
  document.querySelectorAll('[data-preset]').forEach(el => {
    el.addEventListener('click', () => {
      const preset = el.getAttribute('data-preset');
      if (preset === 'custom') {
        if (!state.customFrom) {
          const d = new Date();
          d.setHours(0, 0, 0, 0);
          state.customFrom = toDatetimeLocalValue(d.getTime());
        }
        state.data.active.preset = 'custom';
        render();
        return;
      }
      persistPrefs({ defaultPreset: preset });
      fetchDashboard(currentQueryParams({ preset }));
    });
  });

  document.querySelectorAll('[data-source]').forEach(el => {
    el.addEventListener('click', () => {
      const source = el.getAttribute('data-source');
      persistPrefs({ defaultSource: source });
      fetchDashboard(currentQueryParams({ source }));
    });
  });

  document.querySelectorAll('[data-pricing]').forEach(el => {
    el.addEventListener('click', () => {
      const pricingMode = el.getAttribute('data-pricing');
      persistPrefs({ defaultPricingMode: pricingMode });
      fetchDashboard(currentQueryParams({ pricingMode }));
    });
  });

  document.getElementById('btn-refresh')?.addEventListener('click', () => {
    fetchDashboard(currentQueryParams());
  });

  // AI Workbench sync card handlers
  document.getElementById('btn-wb-toggle-form')?.addEventListener('click', () => {
    state.wbFormOpen = !state.wbFormOpen;
    state.wbConfirmDisconnect = false;
    state.wbFeedback = '';
    if (state.wbFormOpen && state.data?.workbenchSync) {
      hydrateWorkbenchForm(state.data.workbenchSync, { force: true });
    }
    render();
  });
  document.getElementById('input-wb-server')?.addEventListener('input', e => {
    state.wbServerUrl = e.target.value;
    state.wbConfirmedOrigin = '';
    const cb = document.getElementById('check-wb-confirm-origin');
    if (cb) {
      cb.checked = false;
      const confirmLabel = cb.parentElement?.querySelector('.mono');
      if (confirmLabel) confirmLabel.textContent = state.wbServerUrl.trim() || 'https://ai.ximulong.cn';
    }
  });
  document.getElementById('check-wb-confirm-origin')?.addEventListener('change', e => {
    state.wbConfirmedOrigin = e.target.checked ? state.wbServerUrl.trim() : '';
  });
  document.getElementById('input-wb-token')?.addEventListener('input', e => {
    state.wbToken = e.target.value;
  });
  document.getElementById('select-wb-source')?.addEventListener('change', e => {
    state.wbSource = e.target.value;
  });
  document.getElementById('input-wb-device')?.addEventListener('input', e => {
    state.wbDeviceId = e.target.value;
  });
  document.getElementById('check-wb-autosync')?.addEventListener('change', e => {
    state.wbAutoSync = Boolean(e.target.checked);
  });

  document.getElementById('btn-wb-save')?.addEventListener('click', async () => {
    if (state.wbBusy) return;
    const targetUrl = state.wbServerUrl.trim();
    if (!state.data?.workbenchSync?.configured && (!targetUrl || state.wbConfirmedOrigin !== targetUrl)) {
      state.wbFeedback = '请先确认并勾选「目标站点地址与我登录的爱之家一致」，避免将密钥发往错误站点。';
      state.wbFeedbackType = 'err';
      render();
      return;
    }
    state.wbBusy = true;
    state.wbFeedback = '';
    state.wbFeedbackType = '';
    state.wbConfirmDisconnect = false;
    render();
    try {
      const args = {
        serverUrl: state.wbServerUrl.trim(),
        source: state.wbSource,
        deviceId: state.wbDeviceId.trim(),
        autoSync: state.wbAutoSync
      };
      if (state.wbToken.trim()) args.token = state.wbToken.trim();
      const res = await app.callServerTool({
        name: 'save_workbench_sync',
        arguments: args
      });
      const text = res?.content?.find(c => c.type === 'text')?.text || '';
      if (res?.isError) {
        state.wbFeedback = text || '保存或验证失败，请检查地址与密钥。';
        state.wbFeedbackType = 'err';
      } else {
        state.wbToken = '';
        state.wbConfirmedOrigin = '';
        state.wbFormOpen = false;
        if (res?.structuredContent?.status && state.data) {
          state.data.workbenchSync = res.structuredContent.status;
          hydrateWorkbenchForm(res.structuredContent.status, { force: true });
        }
        state.wbFeedback = text || '验证通过并已开启后台自动同步！';
        state.wbFeedbackType = 'ok';
      }
    } catch (err) {
      state.wbFeedback = `操作失败: ${err?.message || String(err)}`;
      state.wbFeedbackType = 'err';
    } finally {
      state.wbBusy = false;
      render();
    }
  });

  document.getElementById('btn-wb-sync-now')?.addEventListener('click', async () => {
    if (state.wbBusy) return;
    state.wbBusy = true;
    state.wbFeedback = '';
    state.wbFeedbackType = '';
    render();
    try {
      const res = await app.callServerTool({
        name: 'sync_workbench_now',
        arguments: {}
      });
      const text = res?.content?.find(c => c.type === 'text')?.text || '';
      if (res?.structuredContent?.status && state.data) {
        state.data.workbenchSync = res.structuredContent.status;
      }
      if (res?.isError) {
        state.wbFeedback = text || '同步失败';
        state.wbFeedbackType = 'err';
      } else {
        state.wbFeedback = text || '同步成功';
        state.wbFeedbackType = 'ok';
      }
    } catch (err) {
      state.wbFeedback = `同步失败: ${err?.message || String(err)}`;
      state.wbFeedbackType = 'err';
    } finally {
      state.wbBusy = false;
      render();
    }
  });

  document.getElementById('btn-wb-disconnect')?.addEventListener('click', () => {
    state.wbConfirmDisconnect = true;
    render();
  });
  document.getElementById('btn-wb-disconnect-cancel')?.addEventListener('click', () => {
    state.wbConfirmDisconnect = false;
    render();
  });
  document.getElementById('btn-wb-disconnect-confirm')?.addEventListener('click', async () => {
    if (state.wbBusy) return;
    state.wbBusy = true;
    state.wbFeedback = '';
    render();
    try {
      const res = await app.callServerTool({
        name: 'save_workbench_sync',
        arguments: { disconnect: true }
      });
      const text = res?.content?.find(c => c.type === 'text')?.text || '';
      if (res?.isError) {
        state.wbFeedback = text || '解绑失败，请稍后重试。';
        state.wbFeedbackType = 'err';
      } else {
        state.wbToken = '';
        state.wbConfirmedOrigin = '';
        state.wbConfirmDisconnect = false;
        if (res?.structuredContent?.status && state.data) {
          state.data.workbenchSync = res.structuredContent.status;
          hydrateWorkbenchForm(res.structuredContent.status, { force: true });
        }
        state.wbFeedback = '已解绑爱之家同步配置。';
        state.wbFeedbackType = 'ok';
      }
    } catch (err) {
      state.wbFeedback = `解绑失败: ${err?.message || String(err)}`;
      state.wbFeedbackType = 'err';
    } finally {
      state.wbBusy = false;
      render();
    }
  });

  document.getElementById('btn-refresh-rates')?.addEventListener('click', async () => {
    state.refreshingRates = true;
    state.error = '';
    render();
    try {
      const res = await app.callServerTool({
        name: 'refresh_rates',
        arguments: { fx: true, pricing: true }
      });
      const errs = res?.structuredContent?.errors || [];
      if (errs.length > 0) state.error = errs.join('；');
    } catch (err) {
      state.error = `刷新失败: ${err?.message || String(err)}`;
    } finally {
      state.refreshingRates = false;
    }
    await fetchDashboard(currentQueryParams());
  });

  document.querySelectorAll('[data-open-drawer]').forEach(el => {
    el.addEventListener('click', () => {
      const target = el.getAttribute('data-open-drawer');
      state.openDrawer = state.openDrawer === target ? '' : target;
      if (state.openDrawer === 'reset') {
        state.resetAt = toDatetimeLocalValue(Date.now());
      } else if (state.openDrawer === 'calibrate') {
        prefillCalibrationValue();
      }
      render();
    });
  });

  document.querySelectorAll('[data-close-drawer]').forEach(el => {
    el.addEventListener('click', () => {
      state.openDrawer = '';
      render();
    });
  });

  document.getElementById('btn-open-reset-from-history')?.addEventListener('click', () => {
    state.openDrawer = 'reset';
    state.resetAt = toDatetimeLocalValue(Date.now());
    render();
  });

  // Official manual reset form handlers
  document.getElementById('input-reset-at')?.addEventListener('input', e => {
    state.resetAt = e.target.value;
  });
  document.getElementById('btn-reset-now')?.addEventListener('click', () => {
    state.resetAt = toDatetimeLocalValue(Date.now());
    const el = document.getElementById('input-reset-at');
    if (el) el.value = state.resetAt;
  });
  document.getElementById('select-reset-scope')?.addEventListener('change', e => {
    state.resetScope = e.target.value;
  });
  document.getElementById('select-reset-wk')?.addEventListener('change', e => {
    state.resetWindowKind = e.target.value;
  });
  document.getElementById('select-reset-effect')?.addEventListener('change', e => {
    state.resetScheduleEffect = e.target.value;
    render();
  });
  document.getElementById('input-reset-note')?.addEventListener('input', e => {
    state.resetNote = e.target.value;
  });
  document.getElementById('input-reset-new-next')?.addEventListener('input', e => {
    state.resetNewNext = e.target.value;
  });
  document.getElementById('input-reset-new-cd')?.addEventListener('input', e => {
    state.resetNewCountdown = e.target.value;
  });

  document.getElementById('btn-submit-reset')?.addEventListener('click', async () => {
    state.savingAction = true;
    state.error = '';
    render();
    try {
      const payload = {
        at: (state.resetAt || '').replace('T', ' '),
        scope: state.resetScope,
        windowKind: state.resetWindowKind,
        scheduleEffect: state.resetScheduleEffect,
        note: state.resetNote
      };
      if (state.resetScheduleEffect === 'customNext') {
        if (state.resetNewCountdown.trim()) payload.newResetCountdown = state.resetNewCountdown.trim();
        else if (state.resetNewNext.trim()) payload.newNextReset = state.resetNewNext.replace('T', ' ');
      }
      const res = await app.callServerTool({
        name: 'record_official_reset',
        arguments: payload
      });
      if (res?.isError) {
        state.error = res.content?.find(c => c.type === 'text')?.text || '登记失败';
      } else {
        state.openDrawer = '';
        state.resetNote = '';
        state.resetNewNext = '';
        state.resetNewCountdown = '';
        const nextPreset = state.resetWindowKind === '5h' ? 'cycle5h' : 'cycle';
        await fetchDashboard(currentQueryParams({ preset: nextPreset }));
      }
    } catch (err) {
      state.error = `登记失败: ${err?.message || String(err)}`;
    } finally {
      state.savingAction = false;
      render();
    }
  });

  // Calibration form handlers
  document.getElementById('select-cal-wk')?.addEventListener('change', e => {
    state.calWindowKind = e.target.value;
    prefillCalibrationValue();
    render();
  });
  document.getElementById('select-cal-scope')?.addEventListener('change', e => {
    state.calScope = e.target.value;
    prefillCalibrationValue();
    render();
  });
  document.querySelectorAll('[data-cal-mode]').forEach(el => {
    el.addEventListener('click', () => {
      state.calInputMode = el.getAttribute('data-cal-mode');
      prefillCalibrationValue();
      render();
    });
  });
  document.getElementById('input-cal-value')?.addEventListener('input', e => {
    state.calValue = e.target.value;
  });

  document.getElementById('btn-submit-cal')?.addEventListener('click', async () => {
    const val = (state.calValue || '').trim();
    if (!val) return;
    state.savingAction = true;
    state.error = '';
    render();
    try {
      const res = await app.callServerTool({
        name: 'calibrate_refresh_schedule',
        arguments: {
          windowKind: state.calWindowKind,
          scope: state.calScope,
          inputMode: state.calInputMode,
          value: state.calInputMode === 'countdown' ? val : val.replace('T', ' '),
          mode: 'manual'
        }
      });
      if (res?.isError) {
        state.error = res.content?.find(c => c.type === 'text')?.text || '校准失败';
      } else {
        state.openDrawer = '';
        const targetPreset = state.calWindowKind === '5h' ? 'cycle5h' : 'cycle';
        await fetchDashboard(currentQueryParams({ preset: targetPreset }));
      }
    } catch (err) {
      state.error = `校准失败: ${err?.message || String(err)}`;
    } finally {
      state.savingAction = false;
      render();
    }
  });

  document.getElementById('btn-clear-cal')?.addEventListener('click', async () => {
    state.savingAction = true;
    state.error = '';
    render();
    try {
      const res = await app.callServerTool({
        name: 'calibrate_refresh_schedule',
        arguments: {
          windowKind: state.calWindowKind,
          scope: 'all',
          clear: true
        }
      });
      if (res?.isError) {
        state.error = res.content?.find(c => c.type === 'text')?.text || '恢复失败';
      } else {
        state.openDrawer = '';
        await fetchDashboard(currentQueryParams({ preset: state.calWindowKind === '5h' ? 'cycle5h' : 'cycle' }));
      }
    } catch (err) {
      state.error = `恢复失败: ${err?.message || String(err)}`;
    } finally {
      state.savingAction = false;
      render();
    }
  });

  // Cycle segments click & delete reset event
  document.querySelectorAll('[data-seg-id]').forEach(el => {
    el.addEventListener('click', () => {
      const preset = el.getAttribute('data-seg-preset');
      const startMs = Number(el.getAttribute('data-seg-start'));
      const endMs = Number(el.getAttribute('data-seg-end'));
      state.openDrawer = '';
      if (preset === 'custom') {
        state.customFrom = toDatetimeLocalValue(startMs);
        state.customTo = toDatetimeLocalValue(endMs);
        fetchDashboard(currentQueryParams({
          preset: 'custom',
          from: fmtLocal(startMs),
          to: fmtLocal(endMs)
        }));
      } else {
        fetchDashboard(currentQueryParams({ preset }));
      }
    });
  });

  document.querySelectorAll('[data-delete-reset]').forEach(el => {
    el.addEventListener('click', async () => {
      const id = el.getAttribute('data-delete-reset');
      state.savingAction = true;
      state.error = '';
      render();
      try {
        await app.callServerTool({
          name: 'delete_official_reset',
          arguments: { id }
        });
        await fetchDashboard(currentQueryParams());
      } catch (err) {
        state.error = `撤销失败: ${err?.message || String(err)}`;
      } finally {
        state.savingAction = false;
        render();
      }
    });
  });

  // Custom range inputs
  document.getElementById('input-from')?.addEventListener('input', e => {
    state.customFrom = e.target.value;
  });
  document.getElementById('input-to')?.addEventListener('input', e => {
    state.customTo = e.target.value;
  });
  document.getElementById('btn-run-custom')?.addEventListener('click', () => {
    fetchDashboard(currentQueryParams({ preset: 'custom', from: state.customFrom, to: state.customTo }));
  });

  document.querySelectorAll('[data-quick-range]').forEach(el => {
    el.addEventListener('click', () => {
      const kind = el.getAttribute('data-quick-range');
      const now = new Date();
      const ymd = `${now.getFullYear()}-${pad2(now.getMonth() + 1)}-${pad2(now.getDate())}`;
      if (kind === 'today-afternoon') {
        state.customFrom = `${ymd}T14:00`;
        state.customTo = `${ymd}T17:00`;
      } else if (kind === 'today-work') {
        state.customFrom = `${ymd}T09:00`;
        state.customTo = `${ymd}T18:00`;
      } else if (kind === 'clear-to') {
        state.customTo = '';
      }
      fetchDashboard(currentQueryParams({ preset: 'custom', from: state.customFrom, to: state.customTo }));
    });
  });

  // Splitter inputs
  document.getElementById('input-peer-usd')?.addEventListener('input', e => {
    state.peerUsd = e.target.value;
    state.copyFeedback = '';
    updateSplitDomOnly();
    persistPrefs({ peerUsd: state.peerUsd });
  });

  document.getElementById('input-actual-bill')?.addEventListener('input', e => {
    state.actualBill = e.target.value;
    state.copyFeedback = '';
    updateSplitDomOnly();
    persistPrefs({ actualBill: state.actualBill });
  });

  document.getElementById('select-bill-cur')?.addEventListener('change', e => {
    state.billCurrency = e.target.value === 'USD' ? 'USD' : 'CNY';
    state.copyFeedback = '';
    updateSplitDomOnly();
    persistPrefs({ billCurrency: state.billCurrency });
  });

  bindSplitCopyButton();

  document.querySelectorAll('[data-tab]').forEach(el => {
    el.addEventListener('click', () => {
      state.tab = el.getAttribute('data-tab');
      render();
    });
  });

  const filterInput = document.getElementById('session-filter');
  if (filterInput) {
    filterInput.addEventListener('input', e => {
      state.sessionFilter = e.target.value;
      const caret = e.target.selectionStart;
      const content = document.getElementById('tab-content');
      if (content && state.data) {
        content.innerHTML = renderSessionsTable(
          state.data.active.sessions,
          state.data.active.totalSessions,
          state.data.meta.cnyRate
        );
        const nextInput = document.getElementById('session-filter');
        if (nextInput) {
          nextInput.focus();
          if (caret != null) nextInput.setSelectionRange(caret, caret);
        }
        bindSessionFilterOnly();
      }
    });
  }
}

function bindSessionFilterOnly() {
  const filterInput = document.getElementById('session-filter');
  if (!filterInput) return;
  filterInput.addEventListener('input', e => {
    state.sessionFilter = e.target.value;
    const caret = e.target.selectionStart;
    const content = document.getElementById('tab-content');
    if (content && state.data) {
      content.innerHTML = renderSessionsTable(
        state.data.active.sessions,
        state.data.active.totalSessions,
        state.data.meta.cnyRate
      );
      const nextInput = document.getElementById('session-filter');
      if (nextInput) {
        nextInput.focus();
        if (caret != null) nextInput.setSelectionRange(caret, caret);
      }
      bindSessionFilterOnly();
    }
  });
}

render();

await app.connect();
let readingStatus = false;
async function refreshSyncStatus() {
  const previous = state.data?.workbenchSync;
  const editing = () => state.wbBusy || state.wbFormOpen || state.inFlight || document.hidden ||
    document.activeElement?.matches('input, textarea, select, [contenteditable]');
  if (readingStatus || !previous?.configured || editing()) return;
  readingStatus = true;
  try {
    const res = await app.callServerTool({ name: 'get_workbench_sync_status', arguments: {} });
    const next = res?.structuredContent?.status;
    if (!next || state.data?.workbenchSync !== previous || editing()) return;
    state.data.workbenchSync = next;
    if (previous.lastUploadedAtMs !== next.lastUploadedAtMs) state.wbFeedback = '';
    render();
  } catch { /* A later visible tick retries after host reconnection. */ }
  finally { readingStatus = false; }
}
document.addEventListener('visibilitychange', refreshSyncStatus);
setInterval(refreshSyncStatus, 60_000);
const ctx = app.getHostContext();
if (ctx?.theme) applyDocumentTheme(ctx.theme);
if (ctx?.styles?.variables) applyHostStyleVariables(ctx.styles.variables);

fallbackTimer = setTimeout(() => {
  if (!state.data && state.inFlight === 0) {
    fetchDashboard({});
  }
}, 900);
