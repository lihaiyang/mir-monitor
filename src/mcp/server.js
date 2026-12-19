import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { homedir } from 'node:os';
import { MonitorStore, maskMonitorForMcp } from '../shared/store.js';
import { resolveMonitorDataDir } from '../shared/paths.js';
import { runCheck } from '../shared/checks.js';

function textResult(data) {
  return {
    content: [{ type: 'text', text: JSON.stringify(data, null, 2) }]
  };
}

function errorResult(err) {
  return {
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ ok: false, error: err?.message || String(err) }, null, 2) }]
  };
}

export function createMonitorMcpServer({ dataDir, store: customStore, fetchImpl, timeoutMs } = {}) {
  const store = customStore || new MonitorStore(resolveMonitorDataDir({ env: process.env, home: homedir(), dataDir }));

  const server = new McpServer({
    name: 'mir-monitor',
    version: '0.1.0'
  });

  server.tool(
    'monitor_list',
    '列出 mir-monitor 插件的全部站点/服务监控项：名称、URL、请求方法、判定条件（status/contains/notContains/regex）、轮询间隔、启用状态，以及最近一次检查的结果（ok/fail、失败原因、HTTP 状态码、检查时间）。自定义请求头的值会被掩码为 ***。',
    {},
    async () => {
      try {
        await store.ensureLoaded();
        const state = store.state;
        return textResult({
          ok: true,
          dataDir: store.directory,
          count: state.monitors.length,
          settings: state.settings,
          monitors: state.monitors.map((m) => maskMonitorForMcp(m, state.settings))
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  server.tool(
    'monitor_check_now',
    '立即对指定监控项（不传 id 则全部）发起一次实时 HTTP 探测并返回判定结果（ok/fail + 失败原因 + HTTP 状态码 + 耗时）。这是一次只读探测：不修改已记录的告警状态，也不会触发告警事件——落状态与投递告警由 MIR 主进程的定时巡检负责。',
    {
      id: z.string().optional().describe('可选：监控项 id；不传则依次探测全部监控项')
    },
    async ({ id }) => {
      try {
        await store.ensureLoaded();
        const targets = id ? [store.getMonitor(id)].filter(Boolean) : store.monitors;
        if (id && !targets.length) throw new Error(`监控项不存在：${id}`);
        const results = [];
        for (const monitor of targets) {
          const result = await runCheck(monitor, { fetchImpl, timeoutMs });
          results.push({
            id: monitor.id,
            name: monitor.name,
            url: monitor.url,
            expect: monitor.expect,
            status: result.status,
            reason: result.reason,
            httpStatus: result.httpStatus,
            durationMs: result.durationMs,
            checkedAt: result.checkedAt,
            lastRecordedStatus: monitor.lastStatus || 'unknown'
          });
        }
        return textResult({
          ok: true,
          count: results.length,
          results,
          note: '只读探测，未写入告警状态'
        });
      } catch (err) {
        return errorResult(err);
      }
    }
  );

  return { server, store };
}

async function main() {
  const argDir = process.argv.find((arg) => arg.startsWith('--data-dir='))?.slice('--data-dir='.length);
  const { server } = createMonitorMcpServer(argDir ? { dataDir: argDir } : {});
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

const isEntry = (() => {
  try {
    const argv1 = process.argv[1] || '';
    return argv1.endsWith('mcp-server.js') || argv1.endsWith('server.js');
  } catch {
    return false;
  }
})();

if (isEntry) {
  main().catch((err) => {
    console.error('[mir-monitor-mcp] Fatal error:', err);
    process.exit(1);
  });
}
