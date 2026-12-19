import { MonitorStore } from '../shared/store.js';
import { MonitorService } from '../shared/monitor-service.js';
import { pluginDataDirFor } from '../shared/paths.js';

let active = null;

function wrap(fn) {
  return async (...args) => {
    try {
      const data = await fn(...args);
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: err?.message || String(err) };
    }
  };
}

export async function activate(ctx) {
  const dataDir = pluginDataDirFor(ctx?.paths?.userData);
  const store = new MonitorStore(dataDir);
  await store.load();

  const service = new MonitorService({
    store,
    emit: (event) => ctx.assistant.emitEvent(event),
    logger: ctx.logger
  });

  active = { store, service, ctx, dataDir };

  const pushState = () => {
    try {
      ctx.ipc.send('monitor:changed', service.getState());
    } catch {
      // renderer may be gone
    }
  };

  ctx.ipc.registerHandler(
    'monitor:state',
    wrap(async () => service.getState())
  );

  ctx.ipc.registerHandler(
    'monitor:add',
    wrap(async (input) => {
      const monitor = await store.addMonitor(input || {});
      pushState();
      return { monitor };
    })
  );

  ctx.ipc.registerHandler(
    'monitor:update',
    wrap(async (params = {}) => {
      const monitor = await store.updateMonitor(params.id, params.patch || params);
      pushState();
      return { monitor };
    })
  );

  ctx.ipc.registerHandler(
    'monitor:remove',
    wrap(async (id) => {
      const res = await store.removeMonitor(id);
      pushState();
      return res;
    })
  );

  ctx.ipc.registerHandler(
    'monitor:checkNow',
    wrap(async (id) => {
      const res = await service.checkNow(id);
      pushState();
      return res;
    })
  );

  ctx.ipc.registerHandler(
    'monitor:checkAll',
    wrap(async () => {
      const ids = store.monitors.map((m) => m.id);
      const results = [];
      for (const id of ids) {
        results.push(await service.checkNow(id));
      }
      pushState();
      return { results };
    })
  );

  ctx.ipc.registerHandler(
    'monitor:settings',
    wrap(async (patch = {}) => {
      const settings = await store.saveSettings(patch || {});
      pushState();
      return { settings };
    })
  );

  // Startup sweep runs once, then a single interval tick drives every monitor.
  service.start().catch((err) => {
    ctx.logger?.warn?.(`[mir-monitor] 启动巡检失败：${err?.message || err}`);
  });

  ctx.logger?.info?.(`mir-monitor main plugin activated (dataDir=${dataDir})`);
}

export async function deactivate() {
  if (active?.service) {
    try {
      active.service.stop();
    } catch {
      // ignore
    }
  }
  active = null;
}
