---
name: agy-cost
description: Open the Agy Cost usage & bill-splitting dashboard or query Antigravity Desktop/CLI token usage and USD equivalent cost for any time range using the exact agy-cost pricing engine.
---

# Agy Cost 对账技能

当用户询问本机 Antigravity 桌面端或 CLI 的 Token 用量、美元/人民币等效花费、精确时间段消耗或两人账单分摊时，调用 `agy-cost_tracker` MCP 服务器的 `open_cost_dashboard` 工具。

## 用法指南

- 默认无参数调用 `open_cost_dashboard({})` 会打开交互式对账界面（按各模型池真实刷新时间展示本轮周刷新、本轮 5h 刷新、今天总计，支持登记官方手动重置与两人分摊计算）。
- 查询特定预设周期：传入 `preset`（`cycle` 本轮周刷新 / `cycle5h` 本轮 5h 刷新 / `prev_cycle` 上一周期或重置前分段 / `today` / `yesterday` / `24h` / `month` / `all`）。
- 查询精确到分钟的区间：传入 `from` 与 `to`（本地时间，如 `"14:00"`、`"2026-12-01 14:04"`）。
- 切换统计范围：默认 `source: "desktop"`，需要合并 CLI 时传 `"both"`，仅查 CLI 时传 `"cli"`。
