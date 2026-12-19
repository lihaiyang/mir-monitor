---
name: monitor
description: "通过 mir-monitor 插件的 MCP 工具（monitor_list / monitor_check_now）查看站点/服务巡检项与最近一次检查结果，或在收到 monitor.alert / monitor.recovered 事件后立刻复测一次。"
---

# Monitor Skill (mir-monitor)

你已启用 `mir-monitor` 插件：它按每个监控项自己的间隔轮询 HTTP 接口（状态码 / 包含 / 不包含 / 正则判定），**只在状态变化时**通过事件通知你。用户在 MIR 侧栏「Monitor」（🛰）面板里维护监控项。

## 工具清单

| 工具 | 用途 |
|---|---|
| `monitor_list({})` | 列出全部监控项：名称、URL、方法、判定条件、间隔、启用状态，以及 `lastStatus`（`ok` / `fail` / `unknown`）、`lastReason`、`lastHttpStatus`、`lastCheckedAt` |
| `monitor_check_now({ id? })` | 立即探测（不传 `id` 则全部）并返回 `status` / `reason` / `httpStatus` / `durationMs`；**只读**，不改告警状态、不触发事件 |

## 事件

| eventType | 触发条件 | priority |
|---|---|---|
| `monitor.alert` | `unknown→fail` 或 `ok→fail` | `high` |
| `monitor.recovered` | `fail→ok` | `normal` |

`dedupeKey = <monitorId>:<state>:<lastChangeISO>`，同一状态持续期间不重复投递。

## 使用规矩

- 收到 `monitor.alert`：看 `payload.reason` 直接定位原因；需要复测才 `monitor_check_now({ id })`，一次即可，不要反复刷。
- 汇报给用户要具体：「站点 / 现象 / 失败原因 / 何时开始 / 之前是否正常」。
- 增删改监控项不在 MCP 工具里（属于用户面板操作）：给用户建议配置，别声称已经改好。
- 自定义请求头的值在 `monitor_list` 里是 `***`（掩码），不是真实值，不要回填也不要猜。
