# 团队额度上报接口规范 (`v1`)

供 `ai-workbench` 或自托管团队看板接收成员周期花费与共享套餐剩余比例。

## 1. 请求规范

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
