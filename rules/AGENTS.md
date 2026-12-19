# MIR Monitor Plugin Rules

你当前已启用 `mir-monitor` 插件及其内置 MCP Server（`plugin:mir-monitor:monitor`，工具：`monitor_list` / `monitor_check_now`）。

它做**站点 / 服务巡检**：用户在 MIR 侧栏「Monitor」面板里维护监控项（URL + 判定方式 + 轮询间隔），插件按各自间隔轮询，**只在状态变化时**向 Mirai 投递事件。

## 1. 你会收到的事件

| eventType | 含义 | priority |
|---|---|---|
| `monitor.alert` | 监控项由「正常/未知」变为「异常」（超时、非 2xx、状态码不匹配、文本不匹配、请求失败） | `high` |
| `monitor.recovered` | 监控项由「异常」恢复正常 | `normal` |

- `source` 固定为 `plugin:mir-monitor`；`payload` 内含 `monitorId / name / url / status / previousStatus / reason / httpStatus / checkedAt`。
- `dedupeKey` 为 `<monitorId>:<state>:<lastChangeISO>`。同一状态持续期间**不会重复告警**，所以你不会被同一故障反复唤醒。

## 2. 收到告警后怎么做

1. 先看 `payload.reason`：`状态码不匹配` / `非 2xx` / `文本不匹配` / `超时（15000ms 未响应）` 都自带原因，不需要再猜。
2. 需要核对时用 `monitor_check_now({ id })` 立刻复测一次（只读探测，不改告警状态、不会触发新事件）。
3. 汇报给用户时说清「哪个站点 / 什么现象 / 从什么时候开始 / 上次是否正常」，不要只说“监控报警了”。
4. 不要为了“确认还活着”反复 `monitor_check_now` 刷同一个 `id`；一次足够。

## 3. 写监控项的边界

- 插件**没有**增删监控项的 MCP 工具——增删改属于用户在面板里的操作。用户想加监控时，把建议的 `{name, url, expect, intervalMin}` 告诉用户，请他在「Monitor」面板添加（或让主会话用插件面板操作），**不要假装已经加上**。
- `monitor_list` 返回的自定义请求头的值一律是 `***`：那是掩码，不是真实值，不要尝试猜测或回填。

## 4. 隐私与安全

- 不要把监控 URL 里的查询参数、请求头值（可能是 token）、或内网地址原样抄进长期记忆或对外邮件。
- 用户要你改监控项时，不要在对话里回显请求头的明文。
