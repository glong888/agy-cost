import { readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import {
  calibrateRefreshSchedule,
  configureWorkbenchSync,
  createPluginBackgroundSyncLoop,
  deleteOfficialReset,
  disconnectWorkbenchSync,
  formatTextSummary,
  getWorkbenchSyncStatus,
  queryDashboard,
  recordOfficialReset,
  refreshRates,
  sanitizeErrorMessage,
  savePreferences
} from './engine.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');
const APP_URI = 'ui://agy-cost/app.html';
const APP_MIME_TYPE = 'text/html;profile=mcp-app';

function resolveDataDir() {
  for (let i = 0; i < process.argv.length; i++) {
    const arg = process.argv[i];
    if (arg === '--data-dir' && i + 1 < process.argv.length) return process.argv[i + 1];
    if (arg.startsWith('--data-dir=')) return arg.slice(11);
  }
  const envDir = (process.env.PLUGIN_DATA || process.env.AGY_COST_DATA_DIR || '').trim();
  if (envDir) return envDir;
  return join(homedir(), '.gemini', 'antigravity', 'plugin_data', 'agy-cost');
}

function readAppHtml() {
  const override = (process.env.AGY_COST_APP_HTML || '').trim();
  const target = override || join(PLUGIN_ROOT, 'ui', 'app.html');
  return readFileSync(target, 'utf8');
}

const DATA_DIR = resolveDataDir();
const bgSync = createPluginBackgroundSyncLoop();

const server = new McpServer(
  { name: 'agy-cost_tracker', version: '1.3.0' },
  { capabilities: { tools: {}, resources: {} } }
);

server.registerResource(
  'Agy Cost Dashboard',
  APP_URI,
  {
    description: 'Antigravity 桌面端与 CLI 本地费用统计、按刷新时间/官方手动重置周期对账与两人分摊界面',
    mimeType: APP_MIME_TYPE,
    _meta: {
      ui: {
        prefersBorder: false
      }
    }
  },
  async () => ({
    contents: [
      {
        uri: APP_URI,
        mimeType: APP_MIME_TYPE,
        text: readAppHtml(),
        _meta: {
          ui: {
            prefersBorder: false
          }
        }
      }
    ]
  })
);

const queryInputShape = {
  preset: z
    .enum(['cycle', 'cycle5h', 'prev_cycle', '5h', '24h', 'today', 'yesterday', '7d', 'week', 'month', 'all', 'custom'])
    .optional()
    .describe('预设时间范围：cycle(本轮周刷新，按刷新时间起算，含官方手动重置) / cycle5h(本轮5h刷新) / prev_cycle(上一刷新周期或官方重置前一段) / today / yesterday / 24h / month / all / custom'),
  from: z
    .string()
    .optional()
    .describe('自定义起始时间（本地时区），如 "14:00"、"2026-12-01 14:04" 或 "2026-12-02T14:00"'),
  to: z
    .string()
    .optional()
    .describe('自定义结束时间（本地时区，留空表示当前时间），如 "17:00" 或 "2026-12-02 17:00"'),
  source: z
    .enum(['desktop', 'both', 'cli'])
    .optional()
    .describe('数据来源：desktop(默认桌面端) / both(桌面端+CLI) / cli(仅CLI)'),
  pricingMode: z
    .enum(['standard', 'promo'])
    .optional()
    .describe('计价口径：standard(默认，与 agy-cost / agy-powertools 一致) 或 promo')
};

server.registerTool(
  'open_cost_dashboard',
  {
    title: '费用对账 (Agy Cost)',
    description:
      '打开 Antigravity 本地费用统计与两人账单分摊界面（与 agy-cost 同源计价），按真实配额刷新时间起算（不按自然周一起算），支持分模型池刷新时间校准、官方手动重置登记与重置前/后分段对账。所有参数均为可选。',
    inputSchema: queryInputShape,
    _meta: {
      ui: {
        resourceUri: APP_URI
      },
      'com.google.antigravity/ui': {
        entrypoints: [
          { type: 'global', title: '费用对账' },
          { type: 'aux_pane', title: '费用对账' }
        ]
      }
    }
  },
  async (args = {}) => {
    try {
      const dashboard = queryDashboard({
        preset: args?.preset,
        from: args?.from || '',
        to: args?.to || '',
        source: args?.source,
        pricingMode: args?.pricingMode,
        dataDir: DATA_DIR,
        runtimeState: bgSync.getRuntimeState()
      });
      return {
        content: [{ type: 'text', text: formatTextSummary(dashboard) }],
        structuredContent: dashboard
      };
    } catch (err) {
      const msg = err?.message || String(err);
      return {
        isError: true,
        content: [{ type: 'text', text: `查询失败: ${msg}` }]
      };
    }
  }
);

server.registerTool(
  'query_usage_data',
  {
    title: '查询用量统计',
    description: '供前端面板按刷新周期、时间范围、数据来源和计价口径实时刷新用量数据。',
    inputSchema: queryInputShape,
    _meta: {
      ui: {
        visibility: ['app']
      }
    }
  },
  async (args = {}) => {
    try {
      const dashboard = queryDashboard({
        preset: args?.preset,
        from: args?.from || '',
        to: args?.to || '',
        source: args?.source,
        pricingMode: args?.pricingMode,
        dataDir: DATA_DIR,
        runtimeState: bgSync.getRuntimeState()
      });
      return {
        content: [{ type: 'text', text: formatTextSummary(dashboard) }],
        structuredContent: dashboard
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: `查询失败: ${err?.message || String(err)}` }]
      };
    }
  }
);

server.registerTool(
  'calibrate_refresh_schedule',
  {
    title: '校准配额刷新时间',
    description: '供前端面板校准周刷新或 5h 刷新时间（支持录入下次刷新时间、距刷新倒计时或本轮起始时间，支持分模型池或统一刷新）。',
    inputSchema: {
      windowKind: z.enum(['weekly', '5h']).optional(),
      scope: z.enum(['all', 'gemini', 'claude', 'argon']).optional(),
      inputMode: z.enum(['nextReset', 'countdown', 'cycleStart']).optional(),
      value: z.string().optional(),
      mode: z.enum(['auto', 'manual']).optional(),
      clear: z.boolean().optional()
    },
    _meta: {
      ui: {
        visibility: ['app']
      }
    }
  },
  async (args = {}) => {
    try {
      const prefs = calibrateRefreshSchedule(DATA_DIR, args || {});
      return {
        content: [{ type: 'text', text: '刷新时间已校准' }],
        structuredContent: { ok: true, prefs }
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: `校准失败: ${err?.message || String(err)}` }]
      };
    }
  }
);

server.registerTool(
  'record_official_reset',
  {
    title: '登记官方手动重置',
    description: '供前端面板登记一次官方手动重置事件（支持指定重置生效时间、受影响的模型池范围、周/5h 类型以及是否重算下次刷新时间）。',
    inputSchema: {
      at: z.string().optional(),
      atMs: z.number().optional(),
      scope: z.enum(['all', 'gemini', 'claude', 'argon']).optional(),
      windowKind: z.enum(['weekly', '5h', 'both']).optional(),
      scheduleEffect: z.enum(['keep', 'shift7d', 'customNext']).optional(),
      newNextReset: z.string().optional(),
      newResetCountdown: z.string().optional(),
      note: z.string().optional()
    },
    _meta: {
      ui: {
        visibility: ['app']
      }
    }
  },
  async (args = {}) => {
    try {
      const res = recordOfficialReset(DATA_DIR, args || {});
      return {
        content: [{ type: 'text', text: '已登记官方手动重置' }],
        structuredContent: { ok: true, ...res }
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: `登记失败: ${err?.message || String(err)}` }]
      };
    }
  }
);

server.registerTool(
  'delete_official_reset',
  {
    title: '撤销官方手动重置记录',
    description: '供前端面板删除一条已登记的官方手动重置记录。',
    inputSchema: {
      id: z.string()
    },
    _meta: {
      ui: {
        visibility: ['app']
      }
    }
  },
  async (args = {}) => {
    try {
      const res = deleteOfficialReset(DATA_DIR, args?.id);
      return {
        content: [{ type: 'text', text: res.deleted ? '已撤销官方重置记录' : '未找到对应记录' }],
        structuredContent: { ok: true, ...res }
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: `删除失败: ${err?.message || String(err)}` }]
      };
    }
  }
);

server.registerTool(
  'save_cost_preferences',
  {
    title: '保存对账偏好设置',
    description: '供前端面板持久化保存默认筛选条件与分摊计算器上次输入。',
    inputSchema: {
      defaultPreset: z.enum(['cycle', 'cycle5h', 'prev_cycle', '5h', '24h', 'today', 'yesterday', '7d', 'month', 'all', 'custom']).optional(),
      defaultSource: z.enum(['desktop', 'both', 'cli']).optional(),
      defaultPricingMode: z.enum(['standard', 'promo']).optional(),
      scheduleMode: z.enum(['auto', 'manual']).optional(),
      peerUsd: z.string().optional(),
      actualBill: z.string().optional(),
      billCurrency: z.enum(['CNY', 'USD']).optional()
    },
    _meta: {
      ui: {
        visibility: ['app']
      }
    }
  },
  async (args = {}) => {
    try {
      const prefs = savePreferences(DATA_DIR, args || {});
      return {
        content: [{ type: 'text', text: '偏好设置已保存' }],
        structuredContent: { ok: true, prefs }
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: `保存失败: ${err?.message || String(err)}` }]
      };
    }
  }
);

server.registerTool(
  'refresh_rates',
  {
    title: '刷新汇率与官方价表',
    description: '供前端面板手动联网刷新美元/人民币汇率或官方 API 价表缓存。',
    inputSchema: {
      fx: z.boolean().optional(),
      pricing: z.boolean().optional()
    },
    _meta: {
      ui: {
        visibility: ['app']
      }
    }
  },
  async (args = {}) => {
    try {
      const res = await refreshRates(DATA_DIR, {
        fx: args?.fx !== false,
        pricing: Boolean(args?.pricing)
      });
      return {
        content: [{ type: 'text', text: JSON.stringify(res) }],
        structuredContent: res
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: `刷新失败: ${err?.message || String(err)}` }]
      };
    }
  }
);

server.registerTool(
  'get_workbench_sync_status',
  {
    title: '获取爱之家同步状态',
    description: '供前端面板读取当前 AI Workbench 配对状态与插件后台同步状态（不含原始密钥）。',
    inputSchema: {},
    _meta: {
      ui: {
        visibility: ['app']
      }
    }
  },
  async () => {
    try {
      const status = getWorkbenchSyncStatus({ runtimeState: bgSync.getRuntimeState() });
      return {
        content: [{ type: 'text', text: status.configured ? `已接入 ${status.serverOrigin}` : '尚未接入爱之家' }],
        structuredContent: { ok: true, status }
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: `读取同步状态失败: ${err?.message || String(err)}` }]
      };
    }
  }
);

server.registerTool(
  'save_workbench_sync',
  {
    title: '保存并验证爱之家同步配置',
    description: '供前端面板保存 AI Workbench 站址与个人上传密钥（Windows 自动 DPAPI 加密），验证连通后立即上报一次并开启插件内置每 5 分钟后台静默同步。',
    inputSchema: {
      serverUrl: z.string().optional(),
      token: z.string().optional(),
      source: z.enum(['both', 'desktop', 'cli']).optional(),
      deviceId: z.string().optional(),
      autoSync: z.boolean().optional(),
      disconnect: z.boolean().optional()
    },
    _meta: {
      ui: {
        visibility: ['app']
      }
    }
  },
  async (args = {}) => {
    try {
      if (args?.disconnect) {
        const res = await disconnectWorkbenchSync();
        const status = getWorkbenchSyncStatus({ runtimeState: bgSync.getRuntimeState() });
        return {
          content: [{ type: 'text', text: '已解绑爱之家自动同步' }],
          structuredContent: { ok: true, deleted: res.deleted, status }
        };
      }
      const res = await configureWorkbenchSync({
        serverUrl: args?.serverUrl,
        token: args?.token,
        source: args?.source,
        deviceId: args?.deviceId,
        autoSync: args?.autoSync,
        signal: bgSync.signal,
        testAndUpload: true,
        cleanupLegacy: true
      });
      const status = getWorkbenchSyncStatus({ runtimeState: bgSync.getRuntimeState() });
      const legacyNote = res.legacyCleanup?.removed
        ? `；${res.legacyCleanup.detail}`
        : (res.legacyCleanup?.error ? `（提示：${res.legacyCleanup.detail}）` : '');
      return {
        content: [{
          type: 'text',
          text: `已验证并同步至 ${status.serverOrigin}（上报 ${res.bucketsStored} 条用量桶、${res.quotaUpdated} 项额度快照）${legacyNote}`
        }],
        structuredContent: {
          ok: true,
          uploaded: res.uploaded,
          bucketsStored: res.bucketsStored,
          quotaUpdated: res.quotaUpdated,
          legacyCleanup: res.legacyCleanup,
          status
        }
      };
    } catch (err) {
      return {
        isError: true,
        content: [{ type: 'text', text: sanitizeErrorMessage(err?.message || String(err)) }]
      };
    }
  }
);

server.registerTool(
  'sync_workbench_now',
  {
    title: '立即同步至爱之家',
    description: '供前端面板手动立即执行一次 AI Workbench 额度与 15 分钟用量上报。',
    inputSchema: {},
    _meta: {
      ui: {
        visibility: ['app']
      }
    }
  },
  async () => {
    try {
      const res = await bgSync.tick({ force: true, quiet: false });
      const status = getWorkbenchSyncStatus({ runtimeState: bgSync.getRuntimeState() });
      if (!res?.ok) {
        return {
          isError: true,
          content: [{ type: 'text', text: sanitizeErrorMessage(res?.error || '同步未能完成，请重试') }],
          structuredContent: { ok: false, result: res, status }
        };
      }
      return {
        content: [{
          type: 'text',
          text: `同步成功：上传 ${res.bucketsStored ?? 0} 条用量桶、${res.quotaUpdated ?? 0} 项额度快照`
        }],
        structuredContent: {
          ok: true,
          result: res,
          status
        }
      };
    } catch (err) {
      const status = getWorkbenchSyncStatus({ runtimeState: bgSync.getRuntimeState() });
      return {
        isError: true,
        content: [{ type: 'text', text: sanitizeErrorMessage(err?.message || String(err)) }],
        structuredContent: { ok: false, status }
      };
    }
  }
);

const transport = new StdioServerTransport();
await server.connect(transport);
bgSync.start();

let shuttingDown = false;
function shutdown(exitCode = 0) {
  if (shuttingDown) return;
  shuttingDown = true;
  const forceExit = setTimeout(() => {
    process.exit(exitCode);
  }, 600);
  if (typeof forceExit.unref === 'function') forceExit.unref();
  Promise.resolve()
    .then(() => bgSync.stopAndDrain(350))
    .then(() => server.close())
    .catch(() => {})
    .finally(() => {
      clearTimeout(forceExit);
      process.exit(exitCode);
    });
}

transport.onclose = () => shutdown(0);
process.on('SIGINT', () => shutdown(0));
process.on('SIGTERM', () => shutdown(0));
process.stdin.on('end', () => shutdown(0));
process.stdin.on('close', () => shutdown(0));
