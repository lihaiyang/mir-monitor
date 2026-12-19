# mir-monitor

MIR 插件：站点 / 服务巡检。按每个监控项自己的间隔轮询 HTTP 接口，判定状态码与正文，**只在状态变化时**通过事件通知 Mirai（异常 / 恢复各一次），附侧栏面板与 MCP 工具。

## 功能

- **监控项**：`{ id, name, url, method=GET, expect:{kind, value}, intervalMin, enabled, headers? }`
- **判定方式**（`expect.kind`）
  | kind | value 示例 | 通过条件 |
  |---|---|---|
  | `status` | `200` / `2xx` / `200-299` / `200,204` | 响应状态码命中 |
  | `contains` | `服务正常` | 2xx 且正文包含该文本 |
  | `notContains` | `maintenance` | 2xx 且正文不出现该文本 |
  | `regex` | `ok-\d+` | 2xx 且正文匹配正则 |
- **失败原因**（`lastReason`）：`超时（15000ms 未响应）` / `非 2xx：HTTP 503` / `状态码不匹配：…` / `文本不匹配：…` / `请求失败：…`
- **只在状态变化时投递**：`unknown|ok → fail` 发 `monitor.alert`（`priority: high`），`fail → ok` 发 `monitor.recovered`（`priority: normal`）；同一状态持续时不重复告警，也不会因为单调反复而重复投递。
- **调度**：一个 `setInterval` tick（默认 15s）+ 到期判断，每个监控项按自己的 `intervalMin`（1–1440 分钟）决定是否到期；插件启动时立即全量巡检一次。
- **网络**：Node 内置 `fetch`（Node 18+），单次请求 15s 超时（`AbortController`）。

## 事件负载

`ctx.assistant.emitEvent` 提交的载荷：

```json
{
  "source": "plugin:mir-monitor",
  "eventType": "monitor.alert",
  "title": "监控异常：Example",
  "body": "【Example】\n地址：https://example.com/\n原因：状态码不匹配：期望 2xx，实际 503\n时间：2026-12-20T10:00:00.000Z",
  "dedupeKey": "m-1a2b3c4d:fail:2026-12-20T10:00:00.000Z",
  "priority": "high",
  "payload": { "monitorId": "m-1a2b3c4d", "status": "fail", "reason": "…", "httpStatus": 503, "checkedAt": "…" }
}
```

`dedupeKey` 形如 `<id>:<state>:<lastChangeISO>`，一次状态跃迁一个键。

## 面板

左栏入口「Monitor」（🛰）。顶部一行填 `名称 / URL / 判定方式 / 判定值 / 间隔` 回车即添加；列表紧凑单行显示状态（`正常` / `异常` / `未检查`）、名称、URL、判定条件、间隔、最近检查时间、失败原因，带「立即检查 / 停用 / 删除」；次行可改默认间隔（新监控项的默认值）。

## MCP 工具

| 工具 | 说明 |
|---|---|
| `monitor_list` | 列出全部监控项与最近一次检查结果（自定义请求头的值掩码为 `***`） |
| `monitor_check_now` | 立即探测指定 `id`（或不传则全部）并返回结果；**只读探测**，不写入告警状态、不触发告警事件 |

## 数据

- 单文件 `<userData>/plugin-data/mir-monitor/monitors.json`（原子写入，权限 `0600`），含设置与监控项配置 + 最近状态。
- MCP Server 通过 `MIR_MONITOR_DATA_DIR` 读取同一目录（MIR 启动时注入）。

## 开发

```bash
npm install
npm run check   # node --check 语法检查
npm test        # node:test 单测（注入 fetch，不联网）
npm run build   # Vite lib 构建 renderer(main.js/mir.css) + esbuild 构建 main-main.js / mcp-server.js
```

构建产物（`main.js` / `main-main.js` / `mcp-server.js` / `mir.css` 及 `.map`）不入库，由 `npm run build` 生成。
