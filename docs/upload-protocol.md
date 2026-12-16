# 团队额度上报接口规范

`agy-cost` 支持两种上报协议（默认自动识别）：

1. **`ai-workbench` 协议（默认推荐）**：对接 AI Workbench `POST <origin>/api/shared-quota/report`，按 **15 分钟时间桶 + 个人专属密钥** 上报，支持断网 8 天自动补传、服务端按真实周期动态切片与历史归档。
2. **`generic` 协议（通用 Webhook）**：对接自定义看板，按周期汇总快照上报。

---

## 一、AI Workbench 协议 (`protocol: "ai-workbench"`)

### 1. 请求规范

- **Method**: `POST <origin>/api/shared-quota/report`（配置时只填站点根地址 `https://example.com` 或 `http://127.0.0.1:13100` 会自动补全路径）
- **传输安全**: 仅允许 `https://` 或本机回环 `http://127.0.0.1` / `localhost` / `[::1]`
- **Headers**:
  - `Content-Type: application/json`
  - `Authorization: Bearer aiw_sq_<43位个人密钥>`（服务端按密钥哈希绑定 `(pool_id, user_id)`，无需客户端自报成员名）
  - `User-Agent: agy-cost/<cliVersion>`

### 2. 请求体 JSON 结构（严格模式，不含额外键）

```json
{
  "version": 1,
  "deviceId": "linux-workstation",
  "sampledAt": "2026-12-04T02:30:00.000Z",
  "collection": { "usage": "ok", "cli": "ok", "5h": "observed", "weekly": "observed" },
  "quota": [
    {
      "modelPool": "gemini",
      "windowKind": "5h",
      "remainingPercent": 80.13,
      "observedAt": "2026-12-04T02:29:55.000Z",
      "source": "agy-cli-usage",
      "resetEstimated": false,
      "resetAt": "2026-12-04T05:02:23.000Z"
    },
    {
      "modelPool": "gemini",
      "windowKind": "weekly",
      "remainingPercent": 44.0,
      "observedAt": "2026-12-04T02:29:55.000Z",
      "source": "agy-cli-usage",
      "resetEstimated": false,
      "resetAt": "2026-12-08T06:04:40.000Z"
    }
  ],
  "buckets": [
    {
      "bucketStartMs": 1796350500000,
      "modelPool": "gemini",
      "model": "Gemini 4 Carbon (High)",
      "requests": 12,
      "inputTokens": 120000,
      "cacheReadTokens": 800000,
      "outputTokens": 15000,
      "costUsd": 1.234567
    }
  ]
}
```

### 3. 关键约束

- **`buckets`**：按 `billedAt = timestampMs + durationMs` 向下取整到 15 分钟边界（`bucketStartMs % 900000 === 0`），按 `(bucketStartMs, modelPool, model)` 聚合最近 8 天（可配 `--days 1..30`），最多 1500 桶、载荷不超过 500 KB；服务端按统一正式标准价 (`standard`) 重算并幂等 `UPSERT`。
- **`quota`**：官方 `agy usage --json` 成功时以查询结果为准。备用数据来自 CLI 状态栏（最多 60 分钟）和 PowerTools 当前账号的 `accounts.json`、`quota-snapshots.json`、`quota-samples.json`（最多 120 分钟）。拒绝无采样时间、过期、未知周期或非百分比的数据。100% 且没有倒计时时仅估算窗口截止点，标记 `resetEstimated=true`。
- **`observedAt`** 保留每个额度窗口的观测时间，报告的 `sampledAt` 用于用量和心跳。`collection` 只携带状态枚举，`usage=partial` 时跳过用量替换。网站按窗口返回 `quotaResults`，`active` 表示已更新，`unchanged` 表示仍生效，`archived` 和 `ignored` 均不能用于迁移确认。
- **兼容性**：网站仍接受旧版 v1。遇到旧站明确拒绝新格式时，仅重试一次旧格式，保留用量和本次官方实时查询且重置时间明确的窗口，旧站回执不能用于迁移确认。
- **心跳策略**：每 5 分钟定时上报均会向服务端同步（仅保留 60 秒防连点保护），保证成员在线状态持续处于「已同步」。

---

## 二、通用 Webhook 协议 (`protocol: "generic"`)

通过 `--protocol generic`（或配置自定义路径且非 `aiw_sq_` 密钥）启用。

### 1. 请求规范

- **Method**: `POST <serverUrl>`
- **Headers**:
  - `Content-Type: application/json`
  - `Authorization: Bearer <token>`（当配置了 `token` 时发送）
  - `X-Event-Id: <uuid>`（同 `body.eventId`，可用于幂等去重）
  - `User-Agent: agy-cost/<cliVersion>`

## 2. 请求体 JSON 结构

```json
{
  "version": 1,
  "provider": "antigravity",
  "eventId": "550e8400-e29b-41d4-a716-446655440000",
  "sampledAt": "2026-12-02T13:05:00.000Z",
  "cliVersion": "1.1.0",
  "pricingMode": "standard",
  "member": {
    "id": "long",
    "name": "long"
  },
  "device": {
    "id": "arch-linux-cli",
    "name": "arch-linux",
    "platform": "linux",
    "source": "both"
  },
  "windows": {
    "weekly": {
      "cycleStartMs": 1796105080000,
      "cycleStartAt": "2026-12-01T06:04:40.000Z",
      "cycleSource": "powertools-quota-samples",
      "endMs": 1796216700000,
      "requests": 548,
      "pricedRequests": 548,
      "unpricedRequests": 0,
      "inputTokens": 7210000,
      "cacheReadTokens": 109850000,
      "outputTokens": 1050000,
      "totalTokens": 118110000,
      "costUsd": 49.11,
      "pools": {
        "gemini": {
          "costUsd": 49.11,
          "requests": 548,
          "totalTokens": 118110000,
          "cycleStartMs": 1796105080000,
          "resetTimeMs": 1796709880000
        },
        "claude": {
          "costUsd": 0,
          "requests": 0,
          "totalTokens": 0,
          "cycleStartMs": null,
          "resetTimeMs": null
        }
      },
      "bySource": {
        "cli": { "costUsd": 49.11, "requests": 548, "totalTokens": 118110000 },
        "desktop": { "costUsd": 0, "requests": 0, "totalTokens": 0 }
      }
    },
    "fiveHour": {
      "cycleStartMs": 1796210541000,
      "cycleStartAt": "2026-12-02T11:22:21.000Z",
      "cycleSource": "agy-cli-statusline",
      "endMs": 1796216700000,
      "requests": 394,
      "costUsd": 27.55,
      "pools": { "...": "..." }
    },
    "today": {
      "cycleStartMs": 1796140800000,
      "cycleStartAt": "2026-12-01T16:00:00.000Z",
      "endMs": 1796216700000,
      "requests": 529,
      "costUsd": 46.69,
      "totalTokens": 116060000
    }
  },
  "sharedQuota": {
    "source": "powertools-quota-samples",
    "sampledAt": "2026-12-02T13:04:12.000Z",
    "buckets": [
      {
        "pool": "gemini",
        "window": "weekly",
        "bucketId": "gemini-weekly",
        "remainingFraction": 0.68,
        "remainingPercent": 68,
        "usedPercent": 32,
        "resetTimeMs": 1796709880000,
        "resetAt": "2026-12-08T06:04:40.000Z"
      }
    ]
  }
}
```

## 3. 服务端聚合与比例分摊建议

1. **按成员+设备+池+周期主键覆盖最新快照**：
   - 主键建议 `(member.id, device.id, pool, cycleStartMs)`，这样同一个成员同时开台式机桌面端与笔记本 CLI 不会相互覆盖，不同周期也不会串账；当 `device.source === "both"` 时同机同时包含桌面端与 CLI。
2. **取共享套餐最新剩余比例**：
   - 从 `sharedQuota.buckets`（或服务端直连/人工监控来源）按 `(pool, window)` 取 `sampledAt` 最新的 `usedPercent = (1 - remainingFraction) * 100`。
3. **计算各成员占比与实际扣除额度**：
   - 同周期各成员总花费：$C_{\text{team}} = \sum_i \text{costUsd}_i$（按 `pricingMode === "standard"`）。
   - 若 $C_{\text{team}} > 0$ 且总已用额度百分比为 $P_{\text{used}}$：
     $$\text{成员 } i \text{ 分摊消耗占比} = P_{\text{used}} \times \frac{\text{costUsd}_i}{C_{\text{team}}}$$
4. **验证载荷**：
   - 本地可随时运行 `agy-cost --upload --dry-run` 直接输出上述完整 JSON 供联调。
